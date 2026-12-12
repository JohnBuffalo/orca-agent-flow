// Read-only Pi session adapter.
//
// Pi stores one JSONL per session under ~/.pi/agent/sessions/--<path>--/.
// Subagents created by the pi-subagent-sessions extension live under
// ~/.pi/agent/subagents/<base64url(cwd)>/ and carry a `subagent-owner` custom
// entry pointing at the foreground session. The format is not a public
// contract; keep every assumption here and fail soft.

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
const MAX_SUBAGENTS = 100

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

export function defaultPiDir() {
  for (const name of ['PI_CODING_AGENT_DIR', 'PI_AGENT_DIR']) {
    const value = process.env[name]
    if (value && fs.existsSync(value)) return value
  }
  return path.join(os.homedir(), '.pi', 'agent')
}

function resolveAgentDir(value) {
  if (!value) return defaultPiDir()
  const dir = expandHome(value)
  if (!dir) return defaultPiDir()
  if (path.basename(dir) === 'sessions' || path.basename(dir) === 'subagents') {
    return path.dirname(dir)
  }
  if (path.basename(dir) === '.pi') return path.join(dir, 'agent')
  return dir
}

function zeroTokens() {
  return {
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0
  }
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
  const stat = fs.statSync(file)
  if (stat.size > MAX_READ && full) {
    throw new Error(`Pi session too large: ${file}`)
  }
  if (stat.size <= HEAD_BYTES + TAIL_BYTES) {
    return parseLines(fs.readFileSync(file, 'utf8'))
  }
  if (full) {
    return parseLines(fs.readFileSync(file, 'utf8'))
  }
  const head = parseLines(readChunk(file, HEAD_BYTES, false))
  const tail = parseLines(readChunk(file, TAIL_BYTES, true), true)
  return [...head, ...tail]
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ')
}

function cleanPrompt(value) {
  const text = String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, 120) : ''
}

function addUsage(parsed, usage) {
  if (!usage || typeof usage !== 'object') return
  parsed.tokens_input += toNumber(usage.input)
  parsed.tokens_output += toNumber(usage.output)
  parsed.tokens_reasoning += toNumber(usage.reasoning)
  parsed.tokens_cache_read += toNumber(usage.cacheRead)
  parsed.tokens_cache_write += toNumber(usage.cacheWrite)
  const cost = usage.cost
  if (cost && typeof cost === 'object') parsed.cost += toNumber(cost.total)
}

function sessionIdFromFile(file) {
  const base = path.basename(file, '.jsonl')
  const index = base.indexOf('_')
  return index >= 0 ? base.slice(index + 1) : base
}

export function parsePiSession(file, { full = false } = {}) {
  const stat = fs.statSync(file)
  const entries = readEntries(file, full)
  const parsed = {
    file,
    id: sessionIdFromFile(file),
    cwd: '',
    sessionName: '',
    firstUser: '',
    lastAssistant: '',
    lastMessage: null,
    model: '',
    thinkingLevel: '',
    parentSessionId: '',
    startedAt: stat.mtimeMs,
    updatedAt: stat.mtimeMs,
    cost: 0,
    turns: [],
    lastTurnStart: 0,
    ...zeroTokens()
  }
  let turnStart = 0
  let turnEnd = 0
  let lastTurnStart = 0
  const closeTurn = () => {
    if (!turnStart) return
    const end = Math.max(turnEnd, turnStart)
    if (end > turnStart) parsed.turns.push({ start: turnStart, end })
    turnStart = 0
    turnEnd = 0
  }

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const entryTime = Date.parse(entry.timestamp)
    if (Number.isFinite(entryTime)) {
      if (!parsed.startedAt || entryTime < parsed.startedAt) parsed.startedAt = entryTime
      if (entryTime > parsed.updatedAt) parsed.updatedAt = entryTime
    }

    switch (entry.type) {
      case 'session': {
        if (typeof entry.id === 'string') parsed.id = entry.id
        if (typeof entry.cwd === 'string') parsed.cwd = entry.cwd
        const headerTime = Date.parse(entry.timestamp)
        if (Number.isFinite(headerTime)) parsed.startedAt = headerTime
        break
      }
      case 'session_info': {
        if (typeof entry.name === 'string') parsed.sessionName = entry.name
        break
      }
      case 'model_change': {
        if (entry.provider && entry.modelId) parsed.model = `${entry.provider}/${entry.modelId}`
        break
      }
      case 'thinking_level_change': {
        if (typeof entry.thinkingLevel === 'string') parsed.thinkingLevel = entry.thinkingLevel
        break
      }
      case 'usage': {
        if (full) addUsage(parsed, entry.usage)
        break
      }
      case 'custom': {
        if (entry.customType === 'subagent-owner') {
          const owner = entry.data?.parentSessionId
          if (typeof owner === 'string') parsed.parentSessionId = owner
        }
        break
      }
      case 'message': {
        const message = entry.message
        if (!message || typeof message !== 'object') break
        const role = String(message.role ?? '')
        const timestamp = entryTime || Number(message.timestamp) || 0
        if (timestamp > parsed.updatedAt) parsed.updatedAt = timestamp
        parsed.lastMessage = {
          role,
          stopReason: String(message.stopReason ?? ''),
          errorMessage: message.errorMessage ? String(message.errorMessage) : '',
          timestamp
        }
        if (role === 'user') {
          closeTurn()
          turnStart = timestamp || entryTime || 0
          lastTurnStart = turnStart
          turnEnd = 0
          const text = cleanPrompt(textOfContent(message.content))
          if (text && !parsed.firstUser) parsed.firstUser = text
        } else if (role === 'assistant' || role === 'toolResult') {
          if (turnStart) turnEnd = Math.max(turnEnd, timestamp || entryTime || 0)
        }
        if (role === 'assistant') {
          if (message.provider && message.model) parsed.model = `${message.provider}/${message.model}`
          const text = cleanPrompt(textOfContent(message.content))
          if (text) parsed.lastAssistant = text
          if (full) addUsage(parsed, message.usage)
        }
        break
      }
      default:
        break
    }
  }

  closeTurn()
  parsed.lastTurnStart = lastTurnStart
  if (parsed.updatedAt < parsed.startedAt) parsed.updatedAt = stat.mtimeMs
  return parsed
}

function titleOf(parsed) {
  return cleanTaskTitle(parsed.sessionName) || cleanTaskTitle(parsed.firstUser) || parsed.id
}

export function summarizePiRoot(root) {
  if (!root?.file || !fs.existsSync(root.file)) return null
  const parsed = parsePiSession(root.file, { full: true })
  const state = inferPiState(parsed)
  const turns = summarizeTurns(parsed.turns, {
    active: state === 'working' || state === 'waiting'
  })
  return {
    tokens: tokenSummary(parsed),
    cost: parsed.cost,
    lastTurnMs: turns.lastTurnMs,
    totalExecutionMs: turns.totalExecutionMs,
    turnCount: turns.turnCount
  }
}

export function inferPiState(parsed, now = Date.now()) {
  const last = parsed?.lastMessage
  if (!last) return 'unknown'
  const recent = now - toNumber(parsed.updatedAt) <= RECENT_MS
  if (last.role === 'assistant') {
    const stop = last.stopReason.toLowerCase()
    if (stop === 'error' || stop === 'failed') return 'failed'
    if (stop === 'aborted' || stop === 'interrupted' || stop === 'canceled' || stop === 'cancelled') {
      return 'interrupted'
    }
    if (stop === 'stop' || stop === 'end' || stop === 'end_turn' || stop === 'completed') return 'done'
    if (stop === 'tooluse' || stop === 'tool_use' || stop === 'tool-use' || stop === 'length') {
      return recent ? 'working' : 'waiting'
    }
    return recent ? 'working' : 'done'
  }
  if (last.role === 'toolResult' || last.role === 'user') return recent ? 'working' : 'waiting'
  return recent ? 'working' : 'unknown'
}

function listJsonl(dir, limit = MAX_FILES) {
  const out = []
  if (!dir || !fs.existsSync(dir)) return out
  const walk = (current) => {
    if (out.length >= limit) return
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= limit) return
      const file = path.join(current, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(file)
    }
  }
  walk(dir)
  return out
}

function encodeSessionDir(workspacePath) {
  const encoded = String(workspacePath ?? '')
    .replace(/^[/\\]+/, '')
    .replace(/[:/\\]/g, '-')
  return `--${encoded}--`
}

function isWorkspace(parsed, workspacePath, file) {
  const wanted = normalizePath(workspacePath)
  if (!wanted) return true
  if (parsed.cwd) return normalizePath(parsed.cwd) === wanted
  return path.basename(path.dirname(file)) === encodeSessionDir(workspacePath)
}

function rootFromParsed(parsed, orcaAgents) {
  const title = titleOf(parsed)
  const orcaAgent = matchOrcaAgent({
    agents: orcaAgents,
    agentTypes: ['pi'],
    titles: [title, parsed.sessionName, parsed.firstUser],
    lastAssistant: parsed.lastAssistant,
    updatedAt: parsed.updatedAt
  })
  const orcaState = String(orcaAgent?.state ?? '').toLowerCase()
  return {
    id: parsed.id,
    file: parsed.file,
    title,
    sessionName: parsed.sessionName,
    updatedAt: parsed.updatedAt,
    startedAt: parsed.startedAt,
    busy: ['working', 'blocked', 'waiting'].includes(orcaState),
    current: ['working', 'blocked', 'waiting'].includes(orcaState),
    orcaState,
    orcaTitle: orcaAgent?.title || '',
    lastAssistant: parsed.lastAssistant
  }
}

export async function discoverPi({ piDir, workspacePath, orcaAgents = [] }) {
  const agentDir = resolveAgentDir(piDir)
  const sessionsDir = path.join(agentDir, 'sessions')
  if (!fs.existsSync(sessionsDir)) {
    return { roots: [], warnings: [`Pi 会话目录不存在：${sessionsDir}`] }
  }

  const roots = []
  for (const file of listJsonl(sessionsDir)) {
    try {
      const parsed = parsePiSession(file, { full: false })
      if (!isWorkspace(parsed, workspacePath, file)) continue
      roots.push(rootFromParsed(parsed, orcaAgents))
    } catch {
      // One unreadable session should not hide the others.
    }
  }

  roots.sort((a, b) => b.updatedAt - a.updatedAt)
  if (roots.length === 0) {
    return {
      roots: [],
      warnings: [`没有找到 workspace ${workspacePath || '(未知)'} 的 Pi 会话。`]
    }
  }
  if (!roots.some((root) => root.current)) roots[0].current = true
  return { roots, warnings: [] }
}

function childRows({ agentDir, workspacePath, now, parentIds }) {
  const files = listJsonl(path.join(agentDir, 'subagents'))
  const rows = []
  const seen = new Set()
  let frontier = new Set(parentIds)

  for (let depth = 0; depth < 4 && frontier.size > 0 && rows.length < MAX_SUBAGENTS; depth += 1) {
    const next = new Set()
    for (const file of files) {
      if (rows.length >= MAX_SUBAGENTS) break
      if (seen.has(file)) continue
      let parsed
      try {
        const meta = parsePiSession(file, { full: false })
        if (!frontier.has(meta.parentSessionId)) continue
        parsed = parsePiSession(file, { full: true })
      } catch {
        continue
      }
      if (!frontier.has(parsed.parentSessionId)) continue
      if (!isWorkspace(parsed, workspacePath, parsed.file)) continue
      seen.add(file)
      const state = inferPiState(parsed, now)
      const turns = summarizeTurns(parsed.turns, {
        active: state === 'working' || state === 'waiting',
        now
      })
      rows.push({
        id: parsed.id,
        parent_id: parsed.parentSessionId,
        title: cleanTaskTitle(parsed.sessionName) || parsed.firstUser || 'Subagent',
        agent: 'pi',
        source: 'pi',
        model: parsed.model,
        cost: parsed.cost,
        tokens_input: parsed.tokens_input,
        tokens_output: parsed.tokens_output,
        tokens_reasoning: parsed.tokens_reasoning,
        tokens_cache_read: parsed.tokens_cache_read,
        tokens_cache_write: parsed.tokens_cache_write,
        last_turn_ms: turns.lastTurnMs,
        total_execution_ms: turns.totalExecutionMs,
        turn_count: turns.turnCount,
        time_created: parsed.startedAt,
        time_updated: parsed.updatedAt,
        time_busy: state === 'working' ? parsed.updatedAt : 0,
        time_idle: state === 'done' ? parsed.updatedAt : 0,
        idle_outcome: state === 'done' ? 'succeeded' : state === 'failed' ? 'failed' : '',
        state_hint: state
      })
      next.add(parsed.id)
    }
    frontier = next
  }

  return rows
}

export async function loadPi({
  piDir,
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
        source: 'pi'
      }),
      warnings: []
    }
  }

  const agentDir = resolveAgentDir(piDir)
  const parsed = parsePiSession(root.file, { full: true })
  const rootId = parsed.id || root.id
  const mapped = mapOrcaState(root.orcaState)
  const state = mapped || inferPiState(parsed, now)
  const turns = summarizeTurns(parsed.turns, {
    active: state === 'working' || state === 'waiting',
    now
  })

  const rows = [
    {
      id: rootId,
      parent_id: null,
      title: titleOf(parsed),
      agent: 'pi',
      source: 'pi',
      model: parsed.model,
      cost: parsed.cost,
      tokens_input: parsed.tokens_input,
      tokens_output: parsed.tokens_output,
      tokens_reasoning: parsed.tokens_reasoning,
      tokens_cache_read: parsed.tokens_cache_read,
      tokens_cache_write: parsed.tokens_cache_write,
      last_turn_ms: turns.lastTurnMs,
      total_execution_ms: turns.totalExecutionMs,
      turn_count: turns.turnCount,
      time_created: parsed.startedAt,
      time_updated: parsed.updatedAt,
      time_busy: state === 'working' ? parsed.updatedAt : 0,
      time_idle: state === 'done' ? parsed.updatedAt : 0,
      idle_outcome: state === 'done' ? 'succeeded' : state === 'failed' ? 'failed' : '',
      state_hint: state,
      orca_state: root.orcaState || ''
    }
  ]

  const children = childRows({
    agentDir,
    workspacePath,
    now,
    parentIds: new Set([rootId])
  })
  const since = showAllAgents ? 0 : parsed.lastTurnStart || latestTurnStart(parsed.turns)
  const scopedChildren = keepLatestTurnRows({
    rows: children,
    rootId: null,
    since
  })
  const maxChildren = Math.max(0, maxNodes - 1)
  const kept = scopedChildren.length > maxChildren ? scopedChildren.slice(0, maxChildren) : scopedChildren
  rows.push(...kept)

  const graph = buildGraph({
    rootId,
    rows,
    orcaAgents,
    workspace: { path: workspacePath },
    now,
    maxNodes,
    source: 'pi'
  })
  const warnings = []
  if (scopedChildren.length > kept.length) warnings.push(`节点超过 ${maxNodes} 个，已截断显示。`)
  return { selectedRootId: rootId, graph, warnings }
}
