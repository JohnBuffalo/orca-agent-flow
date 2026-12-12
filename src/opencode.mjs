// Read-only OpenCode session data.
//
// This is the only file that knows the OpenCode SQLite layout. OpenCode does not
// publish this schema as a contract, so keep every table/column assumption here and
// degrade to an empty graph when a future version changes it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildGraph,
  cleanAgentTitle,
  keepLatestTurnRows,
  latestTurnStart,
  normalizePath,
  summarizeTurns,
  titleMatches,
  tokenSummary,
  toNumber
} from './core.mjs'

let databaseSyncPromise = null

async function databaseSync() {
  if (!databaseSyncPromise) {
    databaseSyncPromise = import('node:sqlite').then((module) => module.DatabaseSync)
  }
  return databaseSyncPromise
}

export function expandHome(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

export function defaultDbPath() {
  const candidates = []
  if (process.env.OPENCODE_DATA_HOME) {
    candidates.push(path.join(process.env.OPENCODE_DATA_HOME, 'opencode.db'))
  }
  candidates.push(path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db'))
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db'))
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'opencode', 'opencode.db'))
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]
}

function tableNames(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
  )
}

function columnNames(db, table) {
  return new Set(
    db
      .prepare(`PRAGMA table_info("${table}")`)
      .all()
      .map((row) => String(row.name))
  )
}

function pickSessionTable(tables) {
  if (tables.has('session_v2')) return 'session_v2'
  if (tables.has('session')) return 'session'
  return null
}

function turnSource(tables) {
  if (tables.has('session_message')) {
    return {
      table: 'session_message',
      select: 'session_id, type AS kind, time_created, time_updated, data',
      where: "type IN ('user', 'assistant')",
      order: 'session_id, seq, time_created'
    }
  }
  if (tables.has('message')) {
    return {
      table: 'message',
      select: "session_id, json_extract(data, '$.role') AS kind, time_created, time_updated, data",
      where: "json_extract(data, '$.role') IN ('user', 'assistant')",
      order: 'session_id, time_created'
    }
  }
  return null
}

function readTurnRows(db, source, sessionIds) {
  if (!source || sessionIds.length === 0) return []
  const placeholders = sessionIds.map(() => '?').join(',')
  try {
    return db
      .prepare(
        `SELECT ${source.select}
           FROM "${source.table}"
          WHERE session_id IN (${placeholders}) AND ${source.where}
          ORDER BY ${source.order}`
      )
      .all(...sessionIds)
  } catch {
    return []
  }
}

function readTurnStats(db, tables, sessionIds, { now = Date.now(), busy = new Set() } = {}) {
  if (sessionIds.length === 0) return new Map()
  const source = turnSource(tables)
  const rows = readTurnRows(db, source, sessionIds)

  // Older OpenCode databases keep messages in `message`; newer ones in
  // `session_message`. Some databases contain both, split by session age.
  const seen = new Set(rows.map((row) => row.session_id))
  if (tables.has('message') && source?.table !== 'message') {
    const missing = sessionIds.filter((id) => !seen.has(id))
    if (missing.length > 0) {
      rows.push(
        ...readTurnRows(
          db,
          {
            table: 'message',
            select:
              "session_id, json_extract(data, '$.role') AS kind, time_created, time_updated, data",
            where: "json_extract(data, '$.role') IN ('user', 'assistant')",
            order: 'session_id, time_created'
          },
          missing
        )
      )
    }
  }

  const grouped = new Map()
  for (const row of rows) {
    if (!grouped.has(row.session_id)) grouped.set(row.session_id, [])
    grouped.get(row.session_id).push(row)
  }

  const result = new Map()
  for (const [sessionId, sessionRows] of grouped) {
    let turnStart = 0
    let turnEnd = 0
    let lastTurnStart = 0
    const turns = []
    const close = () => {
      if (!turnStart) return
      const end = Math.max(turnEnd, turnStart)
      if (end > turnStart) turns.push({ start: turnStart, end })
      turnStart = 0
      turnEnd = 0
    }

    for (const row of sessionRows) {
      let data = {}
      try {
        data = JSON.parse(row.data)
      } catch {
        // keep row column timestamps
      }
      const time = data?.time && typeof data.time === 'object' ? data.time : {}
      if (row.kind === 'user') {
        close()
        turnStart = toNumber(time.created) || toNumber(row.time_created)
        lastTurnStart = turnStart
        turnEnd = 0
      } else if (row.kind === 'assistant' && turnStart) {
        const end =
          toNumber(time.completed) ||
          toNumber(time.streamed) ||
          toNumber(row.time_updated)
        if (end) turnEnd = Math.max(turnEnd, end)
      }
    }
    close()

    result.set(sessionId, {
      ...summarizeTurns(turns, { active: busy.has(sessionId), now }),
      latestTurnStart: lastTurnStart || latestTurnStart(turns)
    })
  }
  return result
}

function isBusy(row) {
  const busy = toNumber(row?.time_busy)
  const idle = toNumber(row?.time_idle)
  return Boolean(busy && (!idle || busy > idle))
}

function readRoots(db, table, columns, workspacePath) {
  const order = columns.has('time_busy')
    ? 'COALESCE(time_busy, 0) DESC, time_updated DESC'
    : columns.has('time_updated')
      ? 'time_updated DESC'
      : 'rowid DESC'

  const rows = db
    .prepare(`SELECT * FROM "${table}" WHERE parent_id IS NULL ORDER BY ${order} LIMIT 200`)
    .all()
    .filter((row) => !row.time_archived)

  const wanted = normalizePath(workspacePath)
  const exact = wanted ? rows.filter((row) => normalizePath(row.directory) === wanted) : rows
  if (exact.length > 0) return { rows: exact, warning: null }

  // Some OpenCode builds store a path without the Windows drive letter, or a
  // symlinked folder. A basename match is a useful fallback, but mark it.
  const base = path.basename(String(workspacePath ?? '').replace(/[\\/]+$/, '')).toLowerCase()
  if (base) {
    const byBase = rows.filter((row) => normalizePath(row.directory).endsWith(`/${base}`))
    if (byBase.length > 0) {
      return { rows: byBase, warning: `没有精确匹配 workspace 路径，按目录名 ${base} 匹配。` }
    }
  }

  return {
    rows: [],
    warning: `没有找到目录为 ${workspacePath || '(未知)'} 的 OpenCode 会话。`
  }
}

function chooseRoot(roots, orcaAgents, requestedRootId) {
  if (requestedRootId) {
    const requested = roots.find((row) => row.id === requestedRootId)
    if (requested) return requested
  }
  for (const agent of orcaAgents) {
    const match = roots.find((row) => titleMatches(agent?.title, row.title))
    if (match) return match
  }
  return roots.find(isBusy) ?? roots[0] ?? null
}

function readTree(db, table, rootId) {
  try {
    return db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM "${table}" WHERE id = ?
           UNION ALL
           SELECT child.id FROM "${table}" child JOIN tree parent ON child.parent_id = parent.id
         )
         SELECT * FROM "${table}" WHERE id IN (SELECT id FROM tree)`
      )
      .all(rootId)
  } catch {
    // A malformed parent chain should not hide the session. The pure graph builder
    // still filters unreachable rows.
    return db.prepare(`SELECT * FROM "${table}"`).all()
  }
}

function readTaskParts(db, tables, sessionIds) {
  if (!tables.has('part') || sessionIds.length === 0) return []
  const placeholders = sessionIds.map(() => '?').join(',')
  let rows = []
  try {
    rows = db
      .prepare(
        `SELECT session_id, time_created, time_updated, data
           FROM part
          WHERE session_id IN (${placeholders})
            AND json_extract(data, '$.type') = 'tool'
            AND json_extract(data, '$.tool') = 'task'`
      )
      .all(...sessionIds)
  } catch {
    return []
  }

  const parts = []
  for (const row of rows) {
    let data
    try {
      data = JSON.parse(row.data)
    } catch {
      continue
    }
    const state = data?.state ?? {}
    const metadata = state?.metadata ?? {}
    const childSessionId = String(metadata.sessionId ?? metadata.sessionID ?? metadata.session_id ?? '')
    if (!childSessionId) continue
    parts.push({
      parentSessionId: String(metadata.parentSessionId ?? metadata.parentSessionID ?? row.session_id ?? ''),
      childSessionId,
      title: String(state.title ?? data.title ?? '').trim(),
      status: String(state.status ?? ''),
      interrupted: metadata.interrupted === true,
      metadata,
      startedAt: toNumber(state.time?.start),
      endedAt: toNumber(state.time?.end),
      timeUpdated: toNumber(row.time_updated) || toNumber(row.time_created)
    })
  }
  return parts
}

function normalizedRoots(roots, selectedId) {
  return roots.map((row) => ({
    id: row.id,
    title: cleanAgentTitle(row.title) || 'Untitled session',
    updatedAt: toNumber(row.time_updated),
    busy: isBusy(row),
    current: row.id === selectedId
  }))
}

export async function discoverOpenCode({ dbPath, workspacePath, orcaAgents = [] }) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { roots: [], warnings: [`OpenCode 数据库不存在：${dbPath || '(未配置)'}`] }
  }
  const DatabaseSync = await databaseSync()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 1500')
    const tables = tableNames(db)
    const table = pickSessionTable(tables)
    if (!table) return { roots: [], warnings: ['OpenCode 数据库中找不到 session 表。'] }
    const columns = columnNames(db, table)
    const { rows, warning } = readRoots(db, table, columns, workspacePath)
    const roots = rows.map((row) => ({ ...row, title: cleanAgentTitle(row.title) || 'Untitled session' }))
    const selected = chooseRoot(roots, orcaAgents, null)
    return { roots: normalizedRoots(roots, selected?.id), warnings: [warning].filter(Boolean) }
  } finally {
    db.close()
  }
}

export async function loadOpenCode({
  dbPath,
  workspacePath,
  root,
  orcaAgents = [],
  maxNodes = 120,
  showAllAgents = false,
  now = Date.now()
}) {
  if (!root) {
    return {
      selectedRootId: null,
      graph: buildGraph({
        rootId: null,
        rows: [],
        workspace: { path: workspacePath },
        now,
        maxNodes,
        source: 'opencode'
      }),
      warnings: []
    }
  }
  const DatabaseSync = await databaseSync()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 1500')
    const tables = tableNames(db)
    const table = pickSessionTable(tables)
    if (!table) throw new Error('OpenCode 数据库中找不到 session 表。')

    let rows = readTree(db, table, root.id)
    const rootRow = rows.find((row) => row.id === root.id) ?? root
    const rootBusy = isBusy(rootRow)
    const rootTurns = readTurnStats(db, tables, [root.id], {
      now,
      busy: rootBusy ? new Set([root.id]) : new Set()
    })
    const since = showAllAgents ? 0 : rootTurns.get(root.id)?.latestTurnStart || 0
    rows = keepLatestTurnRows({ rows, rootId: root.id, since })
    if (rows.length > maxNodes) {
      const keptRoot = rows.find((row) => row.id === root.id)
      rows = [keptRoot, ...rows.filter((row) => row.id !== root.id)]
        .filter(Boolean)
        .slice(0, maxNodes)
    }
    const busy = new Set(rows.filter((row) => isBusy(row)).map((row) => row.id))
    const turns = readTurnStats(db, tables, rows.map((row) => row.id), { now, busy })
    rows = rows.map((row) => {
      const stats = turns.get(row.id) || {}
      return {
        ...row,
        last_turn_ms: stats.lastTurnMs || 0,
        total_execution_ms: stats.totalExecutionMs || 0,
        turn_count: stats.turnCount || 0
      }
    })
    const taskParts = readTaskParts(db, tables, rows.map((row) => row.id))
    const graph = buildGraph({
      rootId: root.id,
      rows,
      taskParts,
      orcaAgents,
      workspace: { path: workspacePath },
      now,
      maxNodes,
      source: 'opencode'
    })
    return { selectedRootId: root.id, graph, warnings: graph.warnings ?? [] }
  } finally {
    db.close()
  }
}

export async function summarizeOpenCodeRoot({ dbPath, rootId }) {
  if (!dbPath || !rootId || !fs.existsSync(dbPath)) return null
  const DatabaseSync = await databaseSync()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 1500')
    const tables = tableNames(db)
    const table = pickSessionTable(tables)
    if (!table) return null
    const row = db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(rootId)
    if (!row) return null
    const busy = new Set(isBusy(row) ? [rootId] : [])
    const turns = readTurnStats(db, tables, [rootId], { busy })
    const stats = turns.get(rootId) || {}
    return {
      tokens: tokenSummary(row),
      cost: toNumber(row.cost),
      lastTurnMs: stats.lastTurnMs || 0,
      totalExecutionMs: stats.totalExecutionMs || 0,
      turnCount: stats.turnCount || 0
    }
  } finally {
    db.close()
  }
}

// Kept for tests and for callers that want one round trip.
export async function readOpenCodeSnapshot(options) {
  const discovered = await discoverOpenCode(options)
  const selected = options.rootId
    ? discovered.roots.find((root) => root.id === options.rootId) ?? null
    : discovered.roots.find((root) => root.current) ?? discovered.roots[0] ?? null
  const loaded = await loadOpenCode({ ...options, root: selected })
  return {
    dbPath: options.dbPath,
    roots: discovered.roots,
    selectedRootId: loaded.selectedRootId,
    graph: { ...loaded.graph, warnings: [...discovered.warnings, ...(loaded.graph.warnings ?? [])] },
    warnings: [...discovered.warnings, ...(loaded.graph.warnings ?? [])]
  }
}
