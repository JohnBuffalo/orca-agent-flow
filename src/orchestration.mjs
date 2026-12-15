// Orca orchestration adapter.
//
// This reads the same state that `orca orchestration run-list`, `task-list`
// and `worker-list` expose. The tables live in Orca's orchestration.db, which
// is not a public contract, so keep every table/column assumption here and
// degrade to an empty graph when a future Orca changes it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildGraph,
  cleanTaskTitle,
  formatModel,
  matchOrcaAgent,
  normalizePath,
  normalizeTitle,
  toNumber
} from './core.mjs'

let databaseSyncPromise = null

async function databaseSync() {
  if (!databaseSyncPromise) {
    databaseSyncPromise = import('node:sqlite').then((module) => module.DatabaseSync)
  }
  return databaseSyncPromise
}

export function defaultOrchestrationDb() {
  const candidates = []
  if (process.env.ORCA_DATA_DIR) {
    candidates.push(path.join(process.env.ORCA_DATA_DIR, 'orchestration.db'))
  }
  if (process.platform === 'win32') {
    if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'orca', 'orchestration.db'))
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'orca', 'orchestration.db'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'orchestration.db')
    )
  } else {
    candidates.push(path.join(os.homedir(), '.config', 'orca', 'orchestration.db'))
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]
}

function millis(value) {
  if (!value) return 0
  if (typeof value === 'number') return value
  const text = String(value)
  const parsed = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : 0
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function firstLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

function worktreePath(value) {
  const text = String(value ?? '')
  if (!text) return ''
  return text.includes('::') ? text.slice(text.indexOf('::') + 2) : text
}

function agentSessionId(agent) {
  return String(agent?.sessionId ?? agent?.orcaSessionId ?? '')
}

function tableNames(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
  )
}

function readRun(db, tables, run) {
  const tasks = tables.has('tasks')
    ? db.prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY created_at, id').all(run.id)
    : []
  const dispatches = tables.has('dispatch_contexts')
    ? db
        .prepare(
          'SELECT * FROM dispatch_contexts WHERE run_id = ? ORDER BY COALESCE(dispatched_at, created_at), id'
        )
        .all(run.id)
    : []
  const workers = new Map()
  if (tables.has('worker_dispatches')) {
    for (const row of db.prepare('SELECT * FROM worker_dispatches').all()) {
      workers.set(row.dispatch_id, row)
    }
  }
  const resourceRows = tables.has('worker_terminal_resources')
    ? db.prepare('SELECT * FROM worker_terminal_resources').all()
    : []
  const gates = tables.has('decision_gates')
    ? db.prepare('SELECT * FROM decision_gates WHERE run_id = ?').all(run.id)
    : []
  return { tasks, dispatches, workers, resourceRows, gates }
}

function latestDispatches(dispatches) {
  const byTask = new Map()
  for (const dispatch of dispatches) {
    const previous = byTask.get(dispatch.task_id)
    const stamp = millis(dispatch.dispatched_at || dispatch.created_at)
    const previousStamp = previous
      ? millis(previous.dispatched_at || previous.created_at)
      : -1
    if (!previous || stamp >= previousStamp) byTask.set(dispatch.task_id, dispatch)
  }
  return byTask
}

function stateFor({ task, dispatch, worker, gate }) {
  if (gate?.status === 'pending') return 'waiting'
  const taskStatus = String(task?.status ?? '')
  const dispatchStatus = String(dispatch?.status ?? '')
  const workerState = String(worker?.state ?? '')

  if (taskStatus === 'completed' || dispatchStatus === 'completed' || workerState === 'succeeded') {
    return 'done'
  }
  if (
    taskStatus === 'failed' ||
    dispatchStatus === 'failed' ||
    dispatchStatus === 'circuit_broken' ||
    workerState === 'failed' ||
    workerState === 'abandoned'
  ) {
    return 'failed'
  }
  if (workerState === 'stopped' || workerState === 'stopping' || workerState === 'stop_unknown') {
    return 'interrupted'
  }
  if (
    taskStatus === 'dispatched' ||
    dispatchStatus === 'dispatched' ||
    workerState === 'starting' ||
    workerState === 'ready'
  ) {
    return 'working'
  }
  if (workerState === 'start_unknown') return 'waiting'
  if (
    taskStatus === 'pending' ||
    taskStatus === 'ready' ||
    taskStatus === 'blocked' ||
    dispatchStatus === 'pending'
  ) {
    return 'waiting'
  }
  return 'unknown'
}

function runState(states) {
  if (states.includes('working')) return 'working'
  if (states.includes('waiting')) return 'waiting'
  if (states.includes('failed')) return 'failed'
  if (states.length > 0 && states.every((state) => state === 'done')) return 'done'
  return 'unknown'
}

function runStates(data) {
  const latest = latestDispatches(data.dispatches)
  return data.tasks.map((task) => {
    const dispatch = latest.get(task.id) ?? null
    const worker = dispatch ? data.workers.get(dispatch.id) ?? null : null
    const gate = data.gates.find((item) => item.task_id === task.id && item.status === 'pending')
    return stateFor({ task, dispatch, worker, gate })
  })
}

function runTitle(run, data) {
  const objective = cleanTaskTitle(run.objective)
  if (objective && !/^legacy orchestration state/i.test(objective)) return objective.slice(0, 100)
  const firstTask = data.tasks[0]
  return (
    cleanTaskTitle(firstTask?.display_name || firstTask?.task_title) ||
    firstTask?.id ||
    run.id
  )
}

function runWorktrees(data) {
  const out = new Set()
  for (const dispatch of data.dispatches) {
    const worker = data.workers.get(dispatch.id)
    if (worker?.worktree_id) out.add(worktreePath(worker.worktree_id))
  }
  for (const resource of data.resourceRows) {
    if (resource.worktree_id) out.add(worktreePath(resource.worktree_id))
  }
  return [...out].filter(Boolean)
}

function runUpdatedAt(run, data) {
  let updated = millis(run.updated_at || run.created_at)
  for (const task of data.tasks) {
    updated = Math.max(updated, millis(task.completed_at), millis(task.created_at))
  }
  for (const dispatch of data.dispatches) {
    updated = Math.max(
      updated,
      millis(dispatch.completed_at),
      millis(dispatch.dispatched_at),
      millis(dispatch.created_at)
    )
  }
  for (const worker of data.workers.values()) {
    updated = Math.max(updated, millis(worker.updated_at))
  }
  return updated
}

async function withDb(dbPath, handler) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { missing: true, value: null }
  }
  const DatabaseSync = await databaseSync()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 1500')
    return { missing: false, value: handler(db) }
  } finally {
    db.close()
  }
}

export async function discoverOrchestration({ dbPath, workspacePath, orcaAgents = [] }) {
  const opened = await withDb(dbPath, (db) => {
    const tables = tableNames(db)
    if (!tables.has('runs')) return { runs: [] }
    const runs = db
      .prepare('SELECT * FROM runs ORDER BY updated_at DESC, created_at DESC LIMIT 50')
      .all()
      .filter((run) => !run.legacy)
    return { runs }
  })
  if (opened.missing) {
    return { roots: [], warnings: [`Orca orchestration 数据库不存在：${dbPath || '(未配置)'}`] }
  }
  const runs = opened.value?.runs ?? []
  if (runs.length === 0) {
    return { roots: [], warnings: ['没有找到 orchestration Run。'] }
  }

  const wanted = normalizePath(workspacePath)
  const roots = []
  let hadWorkspaceMismatch = false

  for (const run of runs) {
    const data = await withDb(dbPath, (db) => readRun(db, tableNames(db), run))
    if (!data.value) continue
    const runData = data.value
    const worktrees = runWorktrees(runData)
    if (wanted && worktrees.length > 0) {
      const matches = worktrees.some((item) => normalizePath(item) === wanted)
      if (!matches) {
        hadWorkspaceMismatch = true
        continue
      }
    }
    const coordinator = orcaAgents.find(
      (agent) => agentSessionId(agent) && agentSessionId(agent) === run.coordinator_orca_session_id
    )
    const state = runState(runStates(runData))
    roots.push({
      id: run.id,
      dbPath,
      title: runTitle(run, runData),
      updatedAt: runUpdatedAt(run, runData),
      startedAt: millis(run.created_at),
      busy: state === 'working',
      current: state === 'working',
      state,
      taskCount: runData.tasks.length,
      coordinatorAgent: coordinator?.agent || ''
    })
  }

  roots.sort((a, b) => b.updatedAt - a.updatedAt)
  if (roots.length === 0) {
    return {
      roots: [],
      warnings: [
        hadWorkspaceMismatch
          ? `没有找到 workspace ${workspacePath || '(未知)'} 的 orchestration Run。`
          : '没有找到 orchestration Run。'
      ]
    }
  }
  if (!roots.some((root) => root.current)) roots[0].current = true
  return { roots, warnings: [] }
}

const SOURCE_BY_AGENT = {
  opencode: 'opencode',
  opencode2: 'opencode',
  claude: 'claude',
  pi: 'pi',
  kiro: 'kiro'
}

function linkSession({ agent, task, sessionRoots }) {
  if (!Array.isArray(sessionRoots) || sessionRoots.length === 0) return null
  const kind = String(agent?.agent ?? '').toLowerCase()
  const source = SOURCE_BY_AGENT[kind] || ''
  const candidates = sessionRoots.filter(
    (root) => root && root.source !== 'orchestration' && (!source || root.source === source)
  )
  if (candidates.length === 0) return null

  if (agent) {
    const exactId = agentSessionId(agent)
    if (exactId) {
      const exact = candidates.find((root) => root.id === exactId)
      if (exact) return exact
    }
    for (const root of candidates) {
      const matched = matchOrcaAgent({
        agents: [agent],
        agentTypes: [kind],
        titles: [root.title],
        lastAssistant: root.lastAssistant || '',
        updatedAt: root.updatedAt
      })
      if (matched) return root
    }
  }

  const wanted = normalizeTitle(task.display_name || task.task_title)
  if (!wanted) return null
  return candidates.find((root) => normalizeTitle(root.title) === wanted) ?? null
}

function modelFromStartOptions(options) {
  const value = options?.model ?? options?.modelId ?? options?.modelID ?? ''
  if (!value) return ''
  if (typeof value === 'string') return value
  return formatModel(JSON.stringify(value))
}

export async function loadOrchestration({
  dbPath,
  workspacePath,
  root,
  orcaAgents = [],
  sessionRoots = [],
  summarizeRoot = null,
  maxNodes = 120,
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
        source: 'orchestration'
      }),
      warnings: []
    }
  }

  const opened = await withDb(dbPath, (db) => {
    const tables = tableNames(db)
    if (!tables.has('runs')) return null
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(root.id)
    return run ? { run, data: readRun(db, tables, run) } : null
  })
  if (opened.missing || !opened.value) {
    return {
      selectedRootId: null,
      graph: buildGraph({
        rootId: null,
        rows: [],
        workspace: { path: workspacePath },
        now,
        maxNodes,
        source: 'orchestration'
      }),
      warnings: [`Orca orchestration Run 不存在：${root.id}`]
    }
  }

  const { run, data } = opened.value
  const rootNodeId = `orc:run:${run.id}`
  const latest = latestDispatches(data.dispatches)
  const taskNodeIds = new Map()
  const dispatchToTask = new Map()
  for (const dispatch of data.dispatches) dispatchToTask.set(dispatch.id, dispatch.task_id)

  for (const task of data.tasks) {
    const dispatch = latest.get(task.id)
    taskNodeIds.set(task.id, dispatch ? `orc:${dispatch.id}` : `orc:task:${task.id}`)
  }

  const summaryCache = new Map()
  async function summaryFor(linkedRoot) {
    if (!linkedRoot || typeof summarizeRoot !== 'function') return null
    const key = linkedRoot.key || `${linkedRoot.source}:${linkedRoot.id}`
    if (!summaryCache.has(key)) {
      let summary = null
      try {
        summary = await summarizeRoot(linkedRoot)
      } catch {
        summary = null
      }
      summaryCache.set(key, summary)
    }
    return summaryCache.get(key)
  }

  const entries = []
  for (const task of data.tasks) {
    const dispatch = latest.get(task.id) ?? null
    const worker = dispatch ? data.workers.get(dispatch.id) ?? null : null
    const gate = data.gates.find((item) => item.task_id === task.id && item.status === 'pending')
    const state = stateFor({ task, dispatch, worker, gate })
    const orcaAgent = dispatch?.assignee_orca_session_id
      ? orcaAgents.find(
          (agent) => agentSessionId(agent) === dispatch.assignee_orca_session_id
        ) ?? null
      : null
    const startOptions = parseJson(worker?.start_options, {})
    const agent = orcaAgent?.agent || startOptions.agent || startOptions.agentId || 'worker'
    const linkedRoot = linkSession({ agent: orcaAgent, task, sessionRoots })
    const summary = await summaryFor(linkedRoot)
    const tokens = summary?.tokens ?? null
    const tokensKnown = Boolean(tokens && tokens.known !== false)

    let parentId = rootNodeId
    let edgeKind = 'run'
    if (dispatch?.creator_dispatch_id && dispatch.creator_dispatch_id !== dispatch.id) {
      const creatorTask = dispatchToTask.get(dispatch.creator_dispatch_id)
      if (creatorTask && creatorTask !== task.id) {
        const creatorNode = taskNodeIds.get(creatorTask)
        if (creatorNode) {
          parentId = creatorNode
          edgeKind = 'dispatch'
        }
      }
    }
    if (parentId === rootNodeId && task.parent_id) {
      const taskParent = taskNodeIds.get(task.parent_id)
      if (taskParent) {
        parentId = taskParent
        edgeKind = 'task'
      }
    }

    const created = millis(task.created_at)
    const updated = Math.max(
      millis(task.completed_at),
      millis(dispatch?.completed_at),
      millis(dispatch?.dispatched_at),
      millis(worker?.updated_at),
      created
    )
    entries.push({
      id: taskNodeIds.get(task.id),
      parent_id: parentId,
      title:
        cleanTaskTitle(task.display_name || task.task_title) ||
        firstLine(task.spec) ||
        'Task',
      agent: String(agent),
      source: 'orchestration',
      model: modelFromStartOptions(startOptions) || orcaAgent?.model || '',
      cost: toNumber(summary?.cost),
      tokens_input: toNumber(tokens?.input),
      tokens_output: toNumber(tokens?.output),
      tokens_reasoning: toNumber(tokens?.reasoning),
      tokens_cache_read: toNumber(tokens?.cacheRead),
      tokens_cache_write: toNumber(tokens?.cacheWrite),
      tokens_known: tokensKnown,
      last_turn_ms: toNumber(summary?.lastTurnMs),
      total_execution_ms: toNumber(summary?.totalExecutionMs),
      turn_count: toNumber(summary?.turnCount),
      state_hint: state,
      taskStatus: String(task.status ?? ''),
      edge_kind: edgeKind,
      session_key: linkedRoot?.key || '',
      time_created: created,
      time_updated: updated,
      time_busy: state === 'working' ? updated : 0,
      time_idle: state === 'done' ? updated : 0,
      idle_outcome:
        state === 'done'
          ? 'succeeded'
          : state === 'failed'
            ? 'failed'
            : state === 'interrupted'
              ? 'interrupted'
              : ''
    })
  }

  const state = runState(entries.map((entry) => entry.state_hint))
  const totalExecutionMs = entries.reduce(
    (sum, entry) => sum + toNumber(entry.total_execution_ms),
    0
  )
  const totalTurns = entries.reduce((sum, entry) => sum + toNumber(entry.turn_count), 0)
  const rootRow = {
    id: rootNodeId,
    parent_id: null,
    title: runTitle(run, data) || 'Orchestration run',
    agent: 'orca',
    source: 'orchestration',
    model: '',
    cost: 0,
    tokens_known: false,
    last_turn_ms: 0,
    total_execution_ms: totalExecutionMs,
    turn_count: totalTurns,
    state_hint: state,
    taskStatus: '',
    time_created: millis(run.created_at),
    time_updated: runUpdatedAt(run, data),
    time_busy: state === 'working' ? runUpdatedAt(run, data) : 0,
    time_idle: state === 'done' ? runUpdatedAt(run, data) : 0,
    idle_outcome: state === 'done' ? 'succeeded' : ''
  }

  const rows = [rootRow, ...entries.slice(0, Math.max(0, maxNodes - 1))]
  const graph = buildGraph({
    rootId: rootNodeId,
    rows,
    orcaAgents: [],
    workspace: { path: workspacePath },
    now,
    maxNodes,
    source: 'orchestration',
    emptyMessage: '这个 orchestration Run 还没有 Task。'
  })
  const warnings = []
  if (data.tasks.length === 0) warnings.push('这个 orchestration Run 还没有 Task。')
  if (data.tasks.length > maxNodes - 1) warnings.push(`节点超过 ${maxNodes} 个，已截断显示。`)
  return { selectedRootId: rootNodeId, graph, warnings }
}
