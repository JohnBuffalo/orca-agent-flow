// Read-only Kiro session adapter.
//
// Kiro (CLI and IDE share the same agent harness) stores each session under
// ~/.kiro/sessions/<workspace-hash>/<session-id>/ with a small session.json and
// a messages.jsonl event log. Subagents are separate session directories whose
// session.json carries parentSessionId / createdReason "subagent" and
// _meta.kiro.serverSession.ownerSessionId. The format is not a public contract;
// keep every assumption here and fail soft.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildGraph,
  cleanTaskTitle,
  keepLatestTurnRows,
  latestTurnStart,
  mapOrcaState,
  matchOrcaAgent,
  normalizePath,
  summarizeTurns,
  tokenSummary,
  toNumber
} from './core.mjs'

const MAX_FILES = 300
const MAX_READ = 64 * 1024 * 1024
const HEAD_BYTES = 96 * 1024
const TAIL_BYTES = 160 * 1024
const RECENT_MS = 5 * 60 * 1000
const BUSY_STATES = ['working', 'blocked', 'waiting']
const FAILURE_STOPS = new Set(['error', 'failed', 'max_tokens', 'refusal', 'max_turn_requests'])
const INTERRUPTED_STOPS = new Set(['cancelled', 'canceled', 'interrupted', 'aborted'])

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

export function defaultKiroDir() {
  const env = process.env.KIRO_HOME
  if (env && fs.existsSync(env)) return env
  return path.join(os.homedir(), '.kiro')
}

function resolveSessionsDir(value) {
  const dir = value ? expandHome(value) : defaultKiroDir()
  if (!dir) return path.join(defaultKiroDir(), 'sessions')
  if (path.basename(dir).toLowerCase() === 'sessions') return dir
  return path.join(dir, 'sessions')
}

export function workspaceHash(workspacePath) {
  const normalized = normalizePath(workspacePath)
  if (!normalized) return ''
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

function parseTime(value) {
  if (!value) return 0
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function readSessionMeta(dir) {
  const meta = readJson(path.join(dir, 'session.json'))
  return meta && typeof meta === 'object' ? meta : null
}

function sessionIdOf(meta, dir) {
  return String(meta?.id || path.basename(dir))
}

function serverSessionOf(meta) {
  const server = meta?._meta?.kiro?.serverSession
  return server && typeof server === 'object' ? server : {}
}

function isDelegatedSession(meta) {
  const role = String(serverSessionOf(meta).role ?? '').toLowerCase()
  return (
    String(meta?.createdReason ?? '').toLowerCase() === 'subagent' ||
    role === 'subagent' ||
    role === 'workflow-step'
  )
}

function delegationParentId(meta) {
  const server = serverSessionOf(meta)
  return (
    String(
      meta?.parentSessionId ||
        server.ownerSessionId ||
        meta?.rootConversationId ||
        ''
    )
  )
}

function workspacePathsOf(meta) {
  const paths = []
  if (Array.isArray(meta?.workspacePaths)) paths.push(...meta.workspacePaths)
  if (Array.isArray(meta?.rootPaths)) paths.push(...meta.rootPaths)
  return paths.filter((item) => typeof item === 'string' && item.trim())
}

function matchesWorkspace(meta, workspacePath, bucketName) {
  const wanted = normalizePath(workspacePath)
  if (!wanted) return true
  const paths = workspacePathsOf(meta)
  if (paths.length > 0) return paths.some((item) => normalizePath(item) === wanted)
  return Boolean(bucketName) && bucketName === workspaceHash(workspacePath)
}

function childDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return []
  }
}

function listSessionDirsInBucket(bucket) {
  const out = []
  for (const entry of childDirs(bucket)) {
    if (out.length >= MAX_FILES) break
    if (entry.name.startsWith('.')) continue
    const dir = path.join(bucket, entry.name)
    if (fs.existsSync(path.join(dir, 'session.json'))) {
      out.push(dir)
      continue
    }
    for (const nested of childDirs(dir)) {
      if (out.length >= MAX_FILES) break
      if (nested.name.startsWith('.')) continue
      const child = path.join(dir, nested.name)
      if (fs.existsSync(path.join(child, 'session.json'))) out.push(child)
    }
  }
  return out
}

function listBuckets(sessionsDir) {
  const out = []
  for (const entry of childDirs(sessionsDir)) {
    if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'cli') continue
    out.push({ name: entry.name, dir: path.join(sessionsDir, entry.name) })
  }
  return out
}

function workspaceBuckets(sessionsDir, workspacePath) {
  const hash = workspaceHash(workspacePath)
  if (hash) {
    const bucket = path.join(sessionsDir, hash)
    if (fs.existsSync(bucket)) {
      try {
        if (fs.statSync(bucket).isDirectory()) return [{ name: hash, dir: bucket }]
      } catch {
        // fall through to every bucket
      }
    }
  }
  return listBuckets(sessionsDir)
}

function readChunk(file, bytes, fromEnd) {
  const stat = fs.statSync(file)
  const length = Math.min(bytes, stat.size)
  if (length <= 0) return ''
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(file, 'r')
  try {
    fs.readSync(fd, buffer, 0, length, fromEnd ? stat.size - length : 0)
  } finally {
    fs.closeSync(fd)
  }
  return buffer.toString('utf8')
}

function parseLines(text, dropFirstPartial = false) {
  const lines = text.split(/\r?\n/)
  if (dropFirstPartial && lines.length > 0) lines.shift()
  const out = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // A chunk boundary can cut a line; ignore it.
    }
  }
  return out
}

function readEntries(file, full) {
  if (!fs.existsSync(file)) return []
  const stat = fs.statSync(file)
  if (stat.size <= 0) return []
  if (stat.size > MAX_READ) {
    if (full) throw new Error(`Kiro session too large: ${file}`)
    return []
  }
  if (full || stat.size <= HEAD_BYTES + TAIL_BYTES) {
    return parseLines(fs.readFileSync(file, 'utf8'))
  }
  const head = parseLines(readChunk(file, HEAD_BYTES, false))
  const tail = parseLines(readChunk(file, TAIL_BYTES, true), true)
  return [...head, ...tail]
}

function cleanPrompt(value) {
  const text = String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, 120) : ''
}

function cleanSubagentTitle(value) {
  return cleanTaskTitle(String(value ?? '').replace(/^subagent\s*[·:|-]\s*/i, ''))
}

function stripAgentPrefix(value, agentName) {
  const text = String(value ?? '').trim()
  const name = String(agentName ?? '').trim()
  if (!text || !name) return text
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`^${escaped}\\s*[:·|-]\\s*`, 'i'), '').trim()
}

function humanUserPayload(payload) {
  if (!payload || payload.type !== 'user') return false
  const kiroMeta = payload._meta?.kiro
  if (kiroMeta?.syntheticUserMessageReason || kiroMeta?.notification) return false
  const source = String(payload.source ?? '').toLowerCase()
  if (source === 'steer' || source === 'hook') return false
  if (payload.kind === 'system-notification' || payload.kind === 'workflow-progress') return false
  return true
}

function emptyTokens() {
  return {
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    tokens_known: false
  }
}

export function parseKiroSession(dir, { full = true, meta = null } = {}) {
  const sessionMeta = meta ?? readSessionMeta(dir) ?? {}
  const messagesFile = path.join(dir, 'messages.jsonl')
  const entries = readEntries(messagesFile, full)
  const stat = fs.existsSync(messagesFile) ? fs.statSync(messagesFile) : null
  const created = parseTime(sessionMeta.createdAt)
  const modified = parseTime(sessionMeta.lastModifiedAt)
  const parsed = {
    dir,
    file: path.join(dir, 'session.json'),
    messagesFile,
    id: sessionIdOf(sessionMeta, dir),
    title: typeof sessionMeta.title === 'string' ? cleanTaskTitle(sessionMeta.title) : '',
    cwd: workspacePathsOf(sessionMeta)[0] || '',
    model: typeof sessionMeta.modelId === 'string' ? sessionMeta.modelId : '',
    status: String(sessionMeta.status ?? '').toLowerCase(),
    parentSessionId: String(sessionMeta.parentSessionId ?? ''),
    createdReason: String(sessionMeta.createdReason ?? '').toLowerCase(),
    startedAt: created || stat?.mtimeMs || Date.now(),
    updatedAt: modified || stat?.mtimeMs || created || Date.now(),
    messages: 0,
    firstUser: '',
    lastAssistant: '',
    turns: [],
    lastTurnStart: 0,
    openTurnStart: 0,
    lastTurnStopReason: '',
    lastUsageStatus: '',
    lastEventType: '',
    pending: new Set(),
    creditSplitTotal: 0,
    hasCreditSplit: false,
    usageCredits: 0,
    credits: 0,
    jobStarts: new Map(),
    jobEnds: new Map(),
    subAgentStarts: new Map(),
    subAgentCompletes: new Map()
  }

  let turnStart = 0
  let turnEnd = 0
  let lastTurnStart = 0
  const closeTurn = () => {
    if (!turnStart) return
    if (turnEnd > turnStart) parsed.turns.push({ start: turnStart, end: turnEnd })
    turnStart = 0
    turnEnd = 0
  }
  const extendTurn = (ts) => {
    if (turnStart && ts) turnEnd = Math.max(turnEnd, ts)
  }

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const payload = entry.payload
    if (!payload || typeof payload !== 'object') continue
    const ts = parseTime(entry.timestamp)
    if (ts) {
      if (!parsed.startedAt || ts < parsed.startedAt) parsed.startedAt = ts
      if (ts > parsed.updatedAt) parsed.updatedAt = ts
    }
    parsed.messages += 1

    switch (payload.type) {
      case 'user': {
        if (humanUserPayload(payload)) {
          closeTurn()
          turnStart = ts || 0
          lastTurnStart = turnStart
          turnEnd = 0
          parsed.openTurnStart = 0
          parsed.lastEventType = 'user'
          const text = cleanPrompt(payload.content)
          if (text && !parsed.firstUser) parsed.firstUser = text
        }
        break
      }
      case 'assistant': {
        extendTurn(ts)
        parsed.lastEventType = 'assistant'
        if (payload.operationType !== 'Reasoning') {
          const text = cleanPrompt(payload.content)
          if (text && text !== '...') parsed.lastAssistant = text
        }
        break
      }
      case 'tool_call': {
        parsed.lastEventType = 'tool_call'
        break
      }
      case 'tool_result': {
        extendTurn(ts)
        parsed.lastEventType = 'tool_result'
        break
      }
      case 'turn_start': {
        parsed.lastEventType = 'turn_start'
        break
      }
      case 'turn_end': {
        extendTurn(ts)
        parsed.lastEventType = 'turn_end'
        parsed.lastTurnStopReason = String(payload.stopReason ?? '')
        break
      }
      case 'usage_summary': {
        extendTurn(ts)
        parsed.lastEventType = 'usage_summary'
        parsed.lastUsageStatus = String(payload.status ?? '')
        for (const item of Array.isArray(payload.promptTurnSummaries) ? payload.promptTurnSummaries : []) {
          parsed.usageCredits += toNumber(item?.usage)
        }
        break
      }
      case 'error': {
        parsed.lastEventType = 'error'
        break
      }
      case 'pending_interaction': {
        const key = String(payload.toolCallId || entry.id || '')
        if (key) parsed.pending.add(key)
        break
      }
      case 'interaction_resolved': {
        parsed.pending.delete(String(payload.toolCallId ?? ''))
        break
      }
      case 'sub_agent_start': {
        const id = String(payload.subSessionId ?? '')
        if (id) {
          parsed.subAgentStarts.set(id, {
            agentName: String(payload.subAgentName ?? ''),
            prompt: String(payload.prompt ?? ''),
            explanation: String(payload.explanation ?? '')
          })
        }
        break
      }
      case 'sub_agent_complete': {
        const id = String(payload.subSessionId ?? '')
        if (id) {
          parsed.subAgentCompletes.set(id, {
            status: String(payload.status ?? ''),
            stopReason: String(payload.stopReason ?? '')
          })
        }
        break
      }
      case 'session_metadata': {
        const value = payload.value
        if (payload.key === 'creditSplit' && value && typeof value === 'object') {
          parsed.hasCreditSplit = true
          parsed.creditSplitTotal =
            toNumber(value.main) + toNumber(value.delegated) + toNumber(value.auxiliary)
        } else if (payload.key === 'job' && value && typeof value === 'object') {
          const jobId = String(value.jobId ?? '')
          if (!jobId) break
          if (value.event === 'started') {
            const details = value.details && typeof value.details === 'object' ? value.details : {}
            parsed.jobStarts.set(jobId, {
              agentName: String(details.agentName ?? ''),
              kind: String(details.kind ?? ''),
              description: String(value.description ?? ''),
              executionId: String(value.executionId ?? '')
            })
          } else if (value.event === 'ended') {
            parsed.jobEnds.set(jobId, {
              status: String(value.status ?? ''),
              endedAt: toNumber(value.endedAt) || ts,
              durationMs: toNumber(value.durationMs)
            })
          }
        }
        break
      }
      default:
        break
    }
  }

  closeTurn()
  parsed.openTurnStart = turnStart
  parsed.lastTurnStart = lastTurnStart
  parsed.credits = parsed.hasCreditSplit ? parsed.creditSplitTotal : parsed.usageCredits
  if (parsed.updatedAt < parsed.startedAt) parsed.updatedAt = parsed.startedAt
  return parsed
}

export function inferKiroState(parsed, now = Date.now()) {
  const status = String(parsed?.status ?? '').toLowerCase()
  const pending = parsed?.pending instanceof Set && parsed.pending.size > 0
  if (status === 'waiting_on_user' || pending) return 'waiting'
  if (status === 'in_progress') return 'working'
  if (status === 'failed') return 'failed'

  const usage = String(parsed?.lastUsageStatus ?? '').toLowerCase()
  const stop = String(parsed?.lastTurnStopReason ?? '').toLowerCase()
  if (usage === 'failed') return 'failed'
  if (usage === 'aborted') return 'interrupted'
  if (FAILURE_STOPS.has(stop)) return 'failed'
  if (INTERRUPTED_STOPS.has(stop)) return 'interrupted'

  if (status === 'completed') return 'done'
  if (status === 'idle') return parsed?.messages > 0 ? 'done' : 'unknown'

  const recent = now - toNumber(parsed?.updatedAt) <= RECENT_MS
  if (parsed?.openTurnStart) return recent ? 'working' : 'waiting'
  if (parsed?.lastEventType === 'error') return 'failed'
  if (parsed?.messages > 0) return recent ? 'working' : 'done'
  return 'unknown'
}

function turnsFor(parsed, state, now) {
  const turns = Array.isArray(parsed.turns) ? [...parsed.turns] : []
  const active = state === 'working' || state === 'waiting'
  if (parsed.openTurnStart && active) turns.push({ start: parsed.openTurnStart, end: 0 })
  return summarizeTurns(turns, { active, now })
}

function findOrcaAgent(root, orcaAgents) {
  const candidates = (Array.isArray(orcaAgents) ? orcaAgents : []).filter(
    (agent) => String(agent?.agent ?? '').toLowerCase() === 'kiro'
  )
  if (candidates.length === 0) return null
  const exact = candidates.find((agent) => {
    const sessionId = String(agent?.sessionId ?? agent?.orcaSessionId ?? '')
    return Boolean(sessionId) && sessionId === root.id
  })
  if (exact) return exact
  return matchOrcaAgent({
    agents: candidates,
    agentTypes: ['kiro'],
    titles: [root.title],
    lastAssistant: root.lastAssistant || '',
    updatedAt: root.updatedAt
  })
}

function rootFromMeta({ dir, bucket, meta, orcaAgents }) {
  const id = sessionIdOf(meta, dir)
  const title = cleanTaskTitle(meta.title) || id
  let statMtime = 0
  try {
    statMtime = fs.statSync(path.join(dir, 'session.json')).mtimeMs
  } catch {
    // metadata was read a moment ago; keep timestamps soft
  }
  const startedAt = parseTime(meta.createdAt) || statMtime
  const updatedAt = parseTime(meta.lastModifiedAt) || statMtime || startedAt
  const root = {
    id,
    dir,
    bucket,
    file: path.join(dir, 'session.json'),
    title,
    updatedAt,
    startedAt,
    model: typeof meta.modelId === 'string' ? meta.modelId : '',
    lastAssistant: ''
  }
  const orcaAgent = findOrcaAgent(root, orcaAgents)
  const orcaState = String(orcaAgent?.state ?? '').toLowerCase()
  return {
    ...root,
    busy: BUSY_STATES.includes(orcaState),
    current: BUSY_STATES.includes(orcaState),
    orcaState,
    orcaTitle: orcaAgent?.title || ''
  }
}

function collectRoots({ sessionsDir, buckets, workspacePath, orcaAgents }) {
  const roots = []
  for (const bucket of buckets) {
    for (const dir of listSessionDirsInBucket(bucket.dir)) {
      if (roots.length >= MAX_FILES) break
      try {
        const meta = readSessionMeta(dir)
        if (!meta) continue
        if (isDelegatedSession(meta)) continue
        if (!matchesWorkspace(meta, workspacePath, bucket.name)) continue
        roots.push(rootFromMeta({ dir, bucket: bucket.dir, meta, orcaAgents }))
      } catch {
        // One unreadable session should not hide the others.
      }
    }
  }
  return roots
}

export async function discoverKiro({ kiroDir, workspacePath, orcaAgents = [] }) {
  const sessionsDir = resolveSessionsDir(kiroDir)
  if (!fs.existsSync(sessionsDir)) {
    return { roots: [], warnings: [`Kiro 会话目录不存在：${sessionsDir}`] }
  }

  const buckets = workspaceBuckets(sessionsDir, workspacePath)
  let roots = collectRoots({ sessionsDir, buckets, workspacePath, orcaAgents })
  if (roots.length === 0) {
    const all = listBuckets(sessionsDir)
    if (all.length !== buckets.length) {
      roots = collectRoots({ sessionsDir, buckets: all, workspacePath, orcaAgents })
    }
  }

  roots.sort((a, b) => b.updatedAt - a.updatedAt)
  if (roots.length === 0) {
    return {
      roots: [],
      warnings: [`没有找到 workspace ${workspacePath || '(未知)'} 的 Kiro 会话。`]
    }
  }
  if (!roots.some((root) => root.current)) roots[0].current = true
  return { roots, warnings: [] }
}

function collectDescendants({ rootDir, rootBucket, rootId }) {
  const dirs = listSessionDirsInBucket(rootBucket || path.dirname(rootDir))
  const candidates = new Map()
  for (const dir of dirs) {
    try {
      const meta = readSessionMeta(dir)
      if (!meta || !isDelegatedSession(meta)) continue
      const id = sessionIdOf(meta, dir)
      if (id === rootId) continue
      candidates.set(id, { id, dir, meta })
    } catch {
      // ignore unreadable child metadata
    }
  }

  const included = new Map()
  let changed = true
  while (changed) {
    changed = false
    for (const item of candidates.values()) {
      if (included.has(item.id)) continue
      const parentRef = delegationParentId(item.meta)
      const owner = String(serverSessionOf(item.meta).ownerSessionId ?? '')
      const rootRef = String(item.meta.rootConversationId ?? '')
      if (
        parentRef === rootId ||
        owner === rootId ||
        rootRef === rootId ||
        included.has(parentRef) ||
        included.has(owner)
      ) {
        included.set(item.id, item)
        changed = true
      }
    }
  }

  return [...included.values()].map((item) => {
    const parentRef = delegationParentId(item.meta)
    const owner = String(serverSessionOf(item.meta).ownerSessionId ?? '')
    let parentId = rootId
    if (parentRef === rootId || (parentRef !== item.id && included.has(parentRef))) parentId = parentRef
    else if (owner === rootId || (owner !== item.id && included.has(owner))) parentId = owner
    return { ...item, parentId }
  })
}

function rowStateTimes(parsed, state) {
  return {
    time_created: parsed.startedAt,
    time_updated: parsed.updatedAt,
    time_busy: state === 'working' ? parsed.updatedAt : 0,
    time_idle: state === 'done' ? parsed.updatedAt : 0,
    idle_outcome:
      state === 'done'
        ? 'succeeded'
        : state === 'failed'
          ? 'failed'
          : state === 'interrupted'
            ? 'interrupted'
            : ''
  }
}

export function summarizeKiroRoot(root) {
  const dir = root?.dir || (root?.file ? path.dirname(root.file) : '')
  if (!dir || !fs.existsSync(path.join(dir, 'session.json'))) return null
  const parsed = parseKiroSession(dir, { full: true })
  const state = mapOrcaState(root.orcaState) || inferKiroState(parsed)
  const turns = turnsFor(parsed, state, Date.now())
  return {
    tokens: tokenSummary({ tokens_known: false }),
    cost: 0,
    credits: parsed.credits,
    lastTurnMs: turns.lastTurnMs,
    totalExecutionMs: turns.totalExecutionMs,
    turnCount: turns.turnCount
  }
}

export async function loadKiro({
  kiroDir,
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
        source: 'kiro'
      }),
      warnings: []
    }
  }

  const rootDir = root.dir || path.dirname(root.file)
  const rootMeta = readSessionMeta(rootDir) ?? {}
  const parsed = parseKiroSession(rootDir, { full: true, meta: rootMeta })
  const rootId = parsed.id
  const mapped = mapOrcaState(root.orcaState)
  const rootState = mapped || inferKiroState(parsed, now)
  const rootTurns = turnsFor(parsed, rootState, now)

  const descendants = collectDescendants({
    rootDir,
    rootBucket: root.bucket || '',
    rootId
  })

  const childSessions = []
  for (const item of descendants) {
    try {
      const childParsed = parseKiroSession(item.dir, { full: true, meta: item.meta })
      childSessions.push({ ...item, parsed: childParsed })
    } catch {
      // one broken subagent session should not hide the rest
    }
  }

  const jobStarts = new Map()
  const jobEnds = new Map()
  const subAgentStarts = new Map()
  const subAgentCompletes = new Map()
  for (const source of [parsed, ...childSessions.map((item) => item.parsed)]) {
    for (const [id, value] of source.jobStarts) jobStarts.set(id, value)
    for (const [id, value] of source.jobEnds) jobEnds.set(id, value)
    for (const [id, value] of source.subAgentStarts) subAgentStarts.set(id, value)
    for (const [id, value] of source.subAgentCompletes) subAgentCompletes.set(id, value)
  }

  const rootTitle =
    cleanTaskTitle(parsed.title) ||
    cleanTaskTitle(root.title) ||
    cleanTaskTitle(root.orcaTitle) ||
    parsed.firstUser ||
    rootId

  const rows = [
    {
      id: rootId,
      parent_id: null,
      title: rootTitle,
      agent: 'kiro',
      source: 'kiro',
      model: parsed.model || rootMeta.modelId || '',
      credits: parsed.credits,
      ...emptyTokens(),
      last_turn_ms: rootTurns.lastTurnMs,
      total_execution_ms: rootTurns.totalExecutionMs,
      turn_count: rootTurns.turnCount,
      ...rowStateTimes(parsed, rootState),
      state_hint: rootState,
      orca_state: root.orcaState || ''
    }
  ]

  for (const item of childSessions) {
    const job = jobStarts.get(item.id) || null
    const jobEnd = jobEnds.get(item.id) || null
    const subStart = subAgentStarts.get(item.id) || null
    const subComplete = subAgentCompletes.get(item.id) || null
    const server = serverSessionOf(item.meta)
    const agentName = String(
      job?.agentName || subStart?.agentName || server.agentId || ''
    ).trim()

    let state = inferKiroState(item.parsed, now)
    const outcome = String(jobEnd?.status || subComplete?.status || '').toLowerCase()
    if ((state === 'done' || state === 'unknown') && outcome) {
      if (outcome === 'failed' || outcome === 'error') state = 'failed'
      else if (INTERRUPTED_STOPS.has(outcome)) state = 'interrupted'
      else if (outcome === 'completed' || outcome === 'success') {
        if (state === 'unknown') state = 'done'
      }
    }

    const turns = turnsFor(item.parsed, state, now)
    const title =
      stripAgentPrefix(job?.description, agentName || server.agentId) ||
      cleanTaskTitle(subStart?.explanation || '') ||
      cleanSubagentTitle(item.meta.title) ||
      cleanTaskTitle(item.parsed.firstUser) ||
      agentName ||
      'Subagent'

    rows.push({
      id: item.id,
      parent_id: item.parentId,
      title,
      agent: agentName || 'kiro',
      source: 'kiro',
      model: item.meta.modelId || item.parsed.model || '',
      credits: item.parsed.credits,
      ...emptyTokens(),
      last_turn_ms: turns.lastTurnMs,
      total_execution_ms: turns.totalExecutionMs,
      turn_count: turns.turnCount,
      ...rowStateTimes(item.parsed, state),
      state_hint: state
    })
  }

  const since = showAllAgents ? 0 : parsed.lastTurnStart || latestTurnStart(parsed.turns)
  const scoped = keepLatestTurnRows({ rows, rootId, since })
  const capped = [scoped[0], ...scoped.slice(1, Math.max(0, maxNodes - 1))].filter(Boolean)
  const graph = buildGraph({
    rootId,
    rows: capped,
    orcaAgents,
    workspace: { path: workspacePath },
    now,
    maxNodes,
    source: 'kiro'
  })
  return {
    selectedRootId: rootId,
    graph,
    warnings: scoped.length > capped.length ? [`节点超过 ${maxNodes} 个，已截断显示。`] : []
  }
}
