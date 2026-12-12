// Claude Code transcript adapter.
//
// Claude Code writes one JSONL per session under ~/.claude/projects/<encoded>/,
// and newer versions put spawned agents under <session>/subagents/agent-*.jsonl
// with a sibling .meta.json. The file format is not a public contract; keep every
// assumption here and fail soft.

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

const MAX_READ = 64 * 1024 * 1024
const MAX_FILES = 300
const HEAD_BYTES = 96 * 1024
const TAIL_BYTES = 160 * 1024
const RECENT_MS = 5 * 60 * 1000

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

export function defaultClaudeDir() {
  return path.join(os.homedir(), '.claude')
}

function projectsDir(rootDir) {
  if (!rootDir) return path.join(defaultClaudeDir(), 'projects')
  return path.basename(rootDir) === 'projects' ? rootDir : path.join(rootDir, 'projects')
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

function readEntries(file, full = false) {
  const stat = fs.statSync(file)
  if (stat.size > MAX_READ) throw new Error(`Claude transcript too large: ${file}`)
  if (full || stat.size <= HEAD_BYTES + TAIL_BYTES) {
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
  if (!text) return ''
  return text.slice(0, 100)
}

function titleFromEntries(entries) {
  let title = ''
  let firstUser = ''
  for (const entry of entries) {
    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') title = entry.customTitle
    else if (entry.type === 'agent-name' && typeof entry.agentName === 'string') title = entry.agentName
    else if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') title = entry.aiTitle
    else if (entry.type === 'summary' && typeof entry.summary === 'string' && !title) title = entry.summary
    if (!firstUser && entry.type === 'user') {
      const text = cleanPrompt(textOfContent(entry.message?.content))
      if (text && !text.startsWith('<')) firstUser = text
    }
  }
  return cleanTaskTitle(title) || firstUser
}

function lastAssistantText(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry.type !== 'assistant') continue
    const text = cleanPrompt(textOfContent(entry.message?.content))
    if (text) return text
  }
  return ''
}

function usageOf(message) {
  const usage = message?.usage
  if (!usage || typeof usage !== 'object') return null
  return {
    input: toNumber(usage.input_tokens),
    output: toNumber(usage.output_tokens),
    reasoning: 0, // output_tokens already counts Claude thinking tokens
    cacheRead: toNumber(usage.cache_read_input_tokens),
    cacheWrite: toNumber(usage.cache_creation_input_tokens)
  }
}

function addUsage(target, usage) {
  if (!usage) return
  target.tokens_input += usage.input
  target.tokens_output += usage.output
  target.tokens_reasoning += usage.reasoning
  target.tokens_cache_read += usage.cacheRead
  target.tokens_cache_write += usage.cacheWrite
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

function humanUserEntry(entry) {
  if (entry?.type !== 'user') return false
  const content = entry.message?.content
  if (typeof content === 'string') return Boolean(content.trim())
  if (!Array.isArray(content)) return false
  if (content.some((block) => block?.type === 'tool_result')) return false
  return content.some((block) => block?.type === 'text' && String(block.text ?? '').trim())
}

export function parseClaudeTranscript(file, ownerId = 'main') {
  const stat = fs.statSync(file)
  const entries = readEntries(file, true)
  const tokens = zeroTokens()
  const seenUsage = new Set()
  const toolUses = new Map()
  let sessionId = ''
  let agentId = ''
  let cwd = ''
  let model = ''
  let cost = 0
  let startedAt = 0
  let updatedAt = 0
  let lastRole = ''
  let lastStopReason = ''
  const turns = []
  let turnStart = 0
  let turnEnd = 0
  let lastTurnStart = 0
  const closeTurn = () => {
    if (!turnStart) return
    const end = Math.max(turnEnd, turnStart)
    if (end > turnStart) turns.push({ start: turnStart, end })
    turnStart = 0
    turnEnd = 0
  }

  for (const entry of entries) {
    const ts = Date.parse(entry.timestamp)
    if (Number.isFinite(ts)) {
      if (!startedAt || ts < startedAt) startedAt = ts
      if (ts > updatedAt) updatedAt = ts
    }
    const humanTurn = humanUserEntry(entry)
    if (humanTurn) {
      closeTurn()
      turnStart = Number.isFinite(ts) ? ts : 0
      lastTurnStart = turnStart
      turnEnd = 0
    } else if (turnStart && Number.isFinite(ts) && entry.type === 'assistant') {
      turnEnd = Math.max(turnEnd, ts)
    } else if (turnStart && Number.isFinite(ts) && entry.type === 'user') {
      // A tool result belongs to the current turn and can be its last event.
      turnEnd = Math.max(turnEnd, ts)
    }
    if (typeof entry.sessionId === 'string' && !sessionId) sessionId = entry.sessionId
    if (typeof entry.agentId === 'string' && !agentId) agentId = entry.agentId
    if (typeof entry.cwd === 'string' && !cwd) cwd = entry.cwd
    if (typeof entry.totalCostUSD === 'number') cost = Math.max(cost, entry.totalCostUSD)
    if (typeof entry.costUSD === 'number') cost = Math.max(cost, entry.costUSD)
    if (entry.type === 'user') lastRole = 'user'
    if (entry.type === 'assistant') {
      lastRole = 'assistant'
      lastStopReason = String(entry.message?.stop_reason ?? '')
    }

    const message = entry.type === 'assistant' ? entry.message : null
    if (!message) continue
    if (typeof message.model === 'string') model = message.model
    const usage = usageOf(message)
    if (usage) {
      const key = `${message.id ?? entry.uuid ?? ''}:${entry.requestId ?? ''}`
      if (!seenUsage.has(key)) {
        seenUsage.add(key)
        addUsage(tokens, usage)
      }
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'tool_use') continue
      const name = String(block.name ?? '')
      if (name !== 'Task' && name !== 'Agent') continue
      const id = String(block.id ?? '')
      if (!id) continue
      toolUses.set(id, {
        ownerId,
        description: cleanTaskTitle(block.input?.description || block.input?.subagent_type || '')
      })
    }
  }

  closeTurn()

  return {
    file,
    ownerId,
    agentId,
    sessionId: sessionId || path.basename(file, '.jsonl'),
    cwd,
    title: titleFromEntries(entries),
    lastAssistant: lastAssistantText(entries),
    lastRole,
    lastStopReason,
    tokens,
    cost,
    turns,
    lastTurnStart,
    model,
    startedAt: startedAt || stat.mtimeMs,
    updatedAt: updatedAt || stat.mtimeMs,
    toolUses
  }
}

export function summarizeClaudeRoot(root) {
  if (!root?.file || !fs.existsSync(root.file)) return null
  const parsed = parseClaudeTranscript(root.file, 'main')
  const state = inferClaudeState(parsed)
  const turns = summarizeTurns(parsed.turns, {
    active: state === 'working' || state === 'waiting'
  })
  return {
    tokens: tokenSummary(parsed.tokens),
    cost: parsed.cost,
    lastTurnMs: turns.lastTurnMs,
    totalExecutionMs: turns.totalExecutionMs,
    turnCount: turns.turnCount
  }
}

export function inferClaudeState(parsed, now = Date.now()) {
  if (parsed.lastRole !== 'assistant') {
    if (!parsed.lastRole) return 'unknown'
    return now - toNumber(parsed.updatedAt) <= RECENT_MS ? 'working' : 'waiting'
  }
  const stop = String(parsed.lastStopReason ?? '').toLowerCase()
  if (stop === 'error') return 'failed'
  if (stop === 'tool_use' || stop === 'pause_turn') {
    return now - toNumber(parsed.updatedAt) <= RECENT_MS ? 'working' : 'waiting'
  }
  if (stop === 'max_tokens' || stop === 'refusal') return 'failed'
  if (stop === 'end_turn' || stop === 'stop_sequence') return 'done'
  return now - toNumber(parsed.updatedAt) <= RECENT_MS ? 'working' : 'done'
}

function walkFiles(root, suffix) {
  const out = []
  if (!root || !fs.existsSync(root)) return out
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.name.endsWith(suffix)) out.push(file)
    }
  }
  walk(root)
  return out
}

function mainSessionFiles(projectRoot) {
  const out = []
  if (!fs.existsSync(projectRoot)) return out
  for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    out.push(path.join(projectRoot, entry.name))
    if (out.length >= MAX_FILES) break
  }
  return out
}

function encodedProjectName(workspacePath) {
  return String(workspacePath ?? '')
    .replace(/[:/\\]/g, '-')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .toLowerCase()
}

function summarize(file) {
  const stat = fs.statSync(file)
  const entries = readEntries(file, false)
  const firstWithCwd = entries.find((entry) => typeof entry.cwd === 'string') ?? {}
  const firstWithSession = entries.find((entry) => typeof entry.sessionId === 'string') ?? {}
  let updatedAt = stat.mtimeMs
  let startedAt = 0
  for (const entry of entries) {
    const ts = Date.parse(entry.timestamp)
    if (!Number.isFinite(ts)) continue
    if (!startedAt || ts < startedAt) startedAt = ts
    if (ts > updatedAt) updatedAt = ts
  }
  return {
    id: firstWithSession.sessionId || path.basename(file, '.jsonl'),
    file,
    cwd: firstWithCwd.cwd || '',
    title: titleFromEntries(entries) || path.basename(file, '.jsonl'),
    lastAssistant: lastAssistantText(entries),
    startedAt: startedAt || stat.mtimeMs,
    updatedAt
  }
}

function discoverRoots(projectDirs, workspacePath, orcaAgents) {
  const wanted = normalizePath(workspacePath)
  const encoded = encodedProjectName(workspacePath)
  const candidates = []
  for (const dir of projectDirs) {
    const dirName = path.basename(dir).toLowerCase()
    const byName = encoded && dirName.includes(encoded)
    for (const file of mainSessionFiles(dir)) {
      try {
        const summary = summarize(file)
        if (wanted && summary.cwd && normalizePath(summary.cwd) !== wanted) continue
        if (wanted && !summary.cwd && !byName) continue
        const orcaAgent = matchOrcaAgent({
          agents: orcaAgents,
          agentTypes: ['claude'],
          titles: [summary.title],
          lastAssistant: summary.lastAssistant,
          updatedAt: summary.updatedAt
        })
        const orcaState = String(orcaAgent?.state ?? '').toLowerCase()
        candidates.push({
          ...summary,
          busy: ['working', 'blocked', 'waiting'].includes(orcaState),
          current: ['working', 'blocked', 'waiting'].includes(orcaState),
          orcaState,
          orcaTitle: orcaAgent?.title || ''
        })
      } catch {
        // unreadable transcript: ignore
      }
    }
  }
  candidates.sort((a, b) => b.updatedAt - a.updatedAt)
  if (candidates.length > 0 && !candidates.some((root) => root.current)) candidates[0].current = true
  return candidates
}

export async function discoverClaude({ claudeDir, workspacePath, orcaAgents = [] }) {
  const rootDir = claudeDir ? expandHome(claudeDir) : defaultClaudeDir()
  const projectRoot = projectsDir(rootDir)
  if (!fs.existsSync(projectRoot)) {
    return { roots: [], warnings: [`Claude Code 目录不存在：${projectRoot}`] }
  }
  const projectDirs = fs
    .readdirSync(projectRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectRoot, entry.name))
  const roots = discoverRoots(projectDirs, workspacePath, orcaAgents)
  if (roots.length === 0) {
    return {
      roots: [],
      warnings: [`没有找到 workspace ${workspacePath || '(未知)'} 的 Claude Code 会话。`]
    }
  }
  return { roots, warnings: [] }
}

function subagentMetaFiles(mainFile) {
  const sessionDir = path.join(path.dirname(mainFile), path.basename(mainFile, '.jsonl'))
  const roots = [path.join(sessionDir, 'subagents'), path.join(path.dirname(mainFile), 'subagents')]
  const out = []
  for (const root of roots) out.push(...walkFiles(root, '.meta.json'))
  return [...new Set(out)]
}

export async function loadClaude({
  claudeDir,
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
        source: 'claude'
      }),
      warnings: []
    }
  }

  const main = parseClaudeTranscript(root.file, 'main')
  const rootId = `claude:${main.sessionId}`
  const mapped = mapOrcaState(root.orcaState)
  const state = mapped || inferClaudeState(main, now)
  const rootWorking = state === 'working' || state === 'waiting'
  const rootDone = state === 'done'
  const rootTurns = summarizeTurns(main.turns, { active: rootWorking, now })

  const rows = [
    {
      id: rootId,
      parent_id: null,
      title: cleanTaskTitle(main.title || root.title) || root.orcaTitle || main.sessionId,
      agent: 'claude',
      source: 'claude',
      model: main.model,
      cost: main.cost,
      ...main.tokens,
      last_turn_ms: rootTurns.lastTurnMs,
      total_execution_ms: rootTurns.totalExecutionMs,
      turn_count: rootTurns.turnCount,
      time_created: main.startedAt,
      time_updated: main.updatedAt,
      time_busy: state === 'working' ? main.updatedAt : 0,
      time_idle: state === 'done' ? main.updatedAt : 0,
      idle_outcome: state === 'done' ? 'succeeded' : state === 'failed' ? 'failed' : '',
      state_hint: state,
      orca_state: root.orcaState || ''
    }
  ]

  const subagents = []
  for (const metaFile of subagentMetaFiles(root.file)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      const transcript = metaFile.replace(/\.meta\.json$/, '.jsonl')
      if (!fs.existsSync(transcript)) continue
      const agentId = path.basename(transcript, '.jsonl').replace(/^agent-/, '')
      const parsed = parseClaudeTranscript(transcript, agentId)
      subagents.push({ meta, parsed, agentId, transcript })
    } catch {
      // one broken subagent should not hide the rest
    }
  }

  const toolUses = new Map(main.toolUses)
  for (const item of subagents) {
    for (const [id, value] of item.parsed.toolUses) toolUses.set(id, value)
  }

  for (const item of subagents) {
    const owner = toolUses.get(item.meta.toolUseId)
    const ownerId = owner?.ownerId
    const parentId =
      ownerId && ownerId !== 'main' ? `claude:${ownerId}` : rootId
    const finished = item.meta.finished === true
    let stateHint = 'unknown'
    if (finished) stateHint = 'done'
    else if (rootDone) stateHint = 'interrupted'
    else if (rootWorking) stateHint = 'working'
    const childTurns = summarizeTurns(item.parsed.turns, {
      active: stateHint === 'working' || stateHint === 'waiting',
      now
    })
    const title =
      cleanTaskTitle(item.meta.description || owner?.description || item.parsed.title) || 'Subagent'
    rows.push({
      id: `claude:${item.parsed.agentId || item.agentId}`,
      parent_id: parentId,
      title,
      agent: item.meta.agentType || 'claude',
      source: 'claude',
      model: item.meta.model || item.meta.pickedEffortModel || item.parsed.model,
      cost: item.parsed.cost,
      ...item.parsed.tokens,
      last_turn_ms: childTurns.lastTurnMs,
      total_execution_ms: childTurns.totalExecutionMs,
      turn_count: childTurns.turnCount,
      time_created: item.parsed.startedAt,
      time_updated: item.parsed.updatedAt,
      time_busy: stateHint === 'working' ? item.parsed.updatedAt : 0,
      time_idle: stateHint === 'done' ? item.parsed.updatedAt : 0,
      idle_outcome:
        stateHint === 'done' ? 'succeeded' : stateHint === 'interrupted' ? 'interrupted' : '',
      state_hint: stateHint
    })
  }

  const since = showAllAgents ? 0 : main.lastTurnStart || latestTurnStart(main.turns)
  const scoped = keepLatestTurnRows({ rows, rootId, since })
  const capped = [scoped[0], ...scoped.slice(1, maxNodes)].filter(Boolean)
  const graph = buildGraph({
    rootId,
    rows: capped,
    orcaAgents,
    workspace: { path: workspacePath },
    now,
    maxNodes,
    source: 'claude'
  })
  return {
    selectedRootId: rootId,
    graph,
    warnings: scoped.length > maxNodes ? [`节点超过 ${maxNodes} 个，已截断显示。`] : []
  }
}
