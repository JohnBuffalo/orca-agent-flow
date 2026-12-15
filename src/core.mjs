// Pure data shaping for Agent Flow. No Node built-ins: safe to import from tests.

const SUBAGENT_SUFFIX = /\s*\(@[^)]*\bsubagent\)\s*$/i
const AGENT_PREFIX = /^(?:oc|claude|codex|opencode2?|gemini|cursor|aider|grok|qwen|kimi|kiro|droid|amp)\s*\|\s*/i

export function toNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function normalizePath(value) {
  let p = String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!p) return ''
  p = p.replace(/^\/+([a-z]:\/)/i, '$1')
  if (/^[a-z]:/i.test(p)) p = p[0].toUpperCase() + p.slice(1)
  return p.toLowerCase()
}

export function cleanAgentTitle(value) {
  return String(value ?? '').replace(AGENT_PREFIX, '').trim()
}

export function cleanTaskTitle(value) {
  return cleanAgentTitle(value).replace(SUBAGENT_SUFFIX, '').trim()
}

export function normalizeTitle(value) {
  return cleanTaskTitle(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

export function titleMatches(left, right) {
  const a = normalizeTitle(left)
  const b = normalizeTitle(right)
  if (!a || !b) return false
  return a === b || a.includes(b) || b.includes(a)
}

export function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

// Match a transcript to an Orca agent. The strongest signal is the last
// assistant message, which Orca stores verbatim. Titles are a useful secondary
// signal; time proximity only breaks ties.
export function matchOrcaAgent({
  agents = [],
  agentTypes = [],
  titles = [],
  lastAssistant = '',
  updatedAt = 0,
  fuzzyMs = 15 * 60 * 1000
}) {
  const wantedTypes = new Set(agentTypes.map((type) => String(type).toLowerCase()))
  const assistantText = normalizeText(lastAssistant).slice(0, 200)
  const titleKeys = titles.map(normalizeTitle).filter(Boolean)
  let best = null
  let bestScore = 0

  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent) continue
    const type = String(agent.agent ?? agent.agentId ?? '').toLowerCase()
    if (wantedTypes.size > 0 && !wantedTypes.has(type)) continue

    let score = 0
    const orcaAssistant = normalizeText(agent.lastAssistantMessage).slice(0, 200)
    if (assistantText && orcaAssistant) {
      if (assistantText === orcaAssistant) score += 1000
      else if (assistantText.startsWith(orcaAssistant) || orcaAssistant.startsWith(assistantText)) score += 700
      else if (assistantText.slice(0, 80) === orcaAssistant.slice(0, 80)) score += 400
    }

    const orcaTitle = normalizeTitle(agent.title)
    if (orcaTitle && titleKeys.length > 0) {
      if (titleKeys.some((key) => key === orcaTitle)) score += 400
      else if (titleKeys.some((key) => key.includes(orcaTitle) || orcaTitle.includes(key))) score += 150
    }

    if (updatedAt && agent.updatedAt) {
      const delta = Math.abs(updatedAt - toNumber(agent.updatedAt))
      if (delta <= fuzzyMs) score += Math.round((1 - delta / fuzzyMs) * 60)
    }

    if (score > bestScore) {
      best = agent
      bestScore = score
    }
  }

  // Time proximity alone (max 60) must never claim a session.
  return bestScore >= 120 ? best : null
}

export function latestTurnStart(turns) {
  const list = Array.isArray(turns) ? turns : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const start = toNumber(list[index]?.start)
    if (start > 0) return start
  }
  return 0
}

// Keep the root row plus only the descendants that were created during the
// latest conversation turn. Rows without a timestamp are kept when their parent
// is kept, so an adapter that cannot read a creation time degrades to "show it"
// instead of hiding a live agent. A small grace window absorbs clock/precision
// differences between "user message sent" and "child session row created".
export function keepLatestTurnRows({ rows = [], rootId = null, since = 0, graceMs = 250 }) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row.id === 'string') : []
  const start = toNumber(since)
  if (!start || list.length === 0) return list
  const cutoff = start - Math.max(0, toNumber(graceMs))
  const byId = new Map(list.map((row) => [row.id, row]))
  const explicitRoot = rootId ? byId.get(rootId) : null
  // A row without a parent is a real root. When the adapter gives us only the
  // children (Pi), there is no root row here: apply the cutoff to every row.
  const rootIds = new Set(
    list.filter((row) => !row.parent_id).map((row) => row.id)
  )
  if (explicitRoot) rootIds.add(explicitRoot.id)

  const roots = explicitRoot
    ? [explicitRoot]
    : list.filter((row) => !row.parent_id || !byId.has(row.parent_id))
  const keep = new Set()
  const candidates = [...roots]
  for (let index = 0; index < candidates.length; index += 1) {
    const parent = candidates[index]
    if (keep.has(parent.id)) continue
    const created = toNumber(parent.time_created)
    if (!rootIds.has(parent.id) && created && created < cutoff) continue
    keep.add(parent.id)
    for (const row of list) {
      if (row.parent_id === parent.id) candidates.push(row)
    }
  }

  return list.filter((row) => keep.has(row.id))
}

export function summarizeTurns(turns, { active = false, now = Date.now() } = {}) {
  const list = Array.isArray(turns) ? turns : []
  if (list.length === 0) {
    return { lastTurnMs: 0, totalExecutionMs: 0, turnCount: 0 }
  }
  let total = 0
  for (const turn of list) {
    total += Math.max(0, toNumber(turn.end) - toNumber(turn.start))
  }
  const last = list[list.length - 1]
  const completedLast = Math.max(0, toNumber(last.end) - toNumber(last.start))
  const lastTurnMs = active
    ? Math.max(0, Math.max(toNumber(last.end), toNumber(now)) - toNumber(last.start))
    : completedLast
  total += Math.max(0, lastTurnMs - completedLast)
  return { lastTurnMs, totalExecutionMs: total, turnCount: list.length }
}

export function tokenSummary(row) {
  const input = toNumber(row?.tokens_input)
  const output = toNumber(row?.tokens_output)
  const reasoning = toNumber(row?.tokens_reasoning)
  const cacheRead = toNumber(row?.tokens_cache_read)
  const cacheWrite = toNumber(row?.tokens_cache_write)
  const known = row?.tokens_known !== false
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
    known
  }
}

export function mapOrcaState(state) {
  switch (String(state ?? '').toLowerCase()) {
    case 'working':
      return 'working'
    case 'blocked':
    case 'waiting':
      return 'waiting'
    case 'done':
      return 'done'
    default:
      return null
  }
}

export function statusOf({ row, task, orcaState, isRoot }) {
  if (isRoot) {
    const mapped = mapOrcaState(orcaState)
    if (mapped) return mapped
  }
  if (row?.state_hint === 'working' || row?.state_hint === 'waiting' || row?.state_hint === 'done' || row?.state_hint === 'failed' || row?.state_hint === 'interrupted') {
    return row.state_hint
  }

  const taskStatus = String(task?.status ?? '').toLowerCase()
  const outcome = String(row?.idle_outcome ?? '').toLowerCase()
  const interrupted = task?.interrupted === true || task?.metadata?.interrupted === true || outcome === 'interrupted'

  if (taskStatus === 'error' || taskStatus === 'failed') return 'failed'
  if (interrupted) return 'interrupted'
  if (outcome === 'failed') return 'failed'
  if (taskStatus === 'running' || taskStatus === 'pending' || taskStatus === 'started') return 'working'
  if (taskStatus === 'completed' || taskStatus === 'success' || taskStatus === 'succeeded') {
    return outcome === 'failed' ? 'failed' : 'done'
  }
  if (row?.time_archived) return 'done'
  if (outcome === 'succeeded') return 'done'

  const busy = toNumber(row?.time_busy)
  const idle = toNumber(row?.time_idle)
  if (busy && (!idle || busy > idle)) return 'working'
  if (idle) return 'done'
  return 'unknown'
}

export function formatModel(value) {
  if (!value) return ''
  try {
    const model = JSON.parse(value)
    const provider = String(model?.providerID ?? '')
    const id = String(model?.id ?? model?.modelID ?? '')
    const variant = String(model?.variant ?? '')
    const name = provider && id ? `${provider}/${id}` : id
    return variant ? `${name} (${variant})` : name
  } catch {
    return String(value).slice(0, 80)
  }
}

export function buildGraph({
  rootId,
  rows = [],
  taskParts = [],
  orcaAgents = [],
  workspace = null,
  now = Date.now(),
  maxNodes = 120,
  source = '',
  emptyMessage = '没有找到可显示的会话。'
}) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row.id === 'string') : []
  const byId = new Map(list.map((row) => [row.id, row]))
  const root = byId.get(rootId) ?? list.find((row) => !row.parent_id) ?? null
  if (!root) {
    return {
      rootId: null,
      source,
      workspace,
      nodes: [],
      edges: [],
      totals: { agents: 0, working: 0, waiting: 0, done: 0, failed: 0, tokens: 0, cost: 0 },
      warnings: [emptyMessage],
      generatedAt: now
    }
  }

  const treeIds = new Set([root.id])
  const queue = [root.id]
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const row of list) {
      if (row.parent_id === parent && !treeIds.has(row.id)) {
        treeIds.add(row.id)
        queue.push(row.id)
      }
    }
  }

  const childrenMap = new Map()
  for (const row of list) {
    if (!treeIds.has(row.id) || !row.parent_id || !treeIds.has(row.parent_id)) continue
    if (!childrenMap.has(row.parent_id)) childrenMap.set(row.parent_id, [])
    childrenMap.get(row.parent_id).push(row)
  }
  for (const children of childrenMap.values()) {
    children.sort((a, b) => toNumber(a.time_created) - toNumber(b.time_created) || String(a.id).localeCompare(String(b.id)))
  }

  const taskByChild = new Map()
  for (const part of taskParts) {
    if (!part?.childSessionId || !treeIds.has(part.childSessionId)) continue
    const previous = taskByChild.get(part.childSessionId)
    const stamp = toNumber(part.endedAt) || toNumber(part.startedAt) || toNumber(part.timeUpdated)
    const previousStamp = previous
      ? toNumber(previous.endedAt) || toNumber(previous.startedAt) || toNumber(previous.timeUpdated)
      : -1
    if (!previous || stamp >= previousStamp) taskByChild.set(part.childSessionId, part)
  }

  const agents = Array.isArray(orcaAgents) ? orcaAgents : []
  const nodes = []
  const walk = (row, depth, parentId) => {
    if (!row) return
    const task = taskByChild.get(row.id) ?? null
    const orcaAgent =
      row.orca_agent ?? agents.find((agent) => titleMatches(agent?.title, row.title)) ?? null
    const isRoot = row.id === root.id
    const title =
      cleanTaskTitle(
        isRoot ? row.orca_title || row.title || orcaAgent?.title : task?.title || row.title
      ) || (isRoot ? 'Session' : 'Subagent')
    const state = statusOf({
      row,
      task,
      orcaState: row.orca_state ?? orcaAgent?.state,
      isRoot
    })
    const tokens = tokenSummary(row)
    const lastTurnMs = toNumber(row.last_turn_ms)
    const totalExecutionMs = toNumber(row.total_execution_ms)
    const turnCount = toNumber(row.turn_count)

    nodes.push({
      id: row.id,
      parentId,
      depth,
      isRoot,
      title,
      agent: String(row.agent ?? (isRoot ? 'agent' : 'subagent')),
      source: String(row.source ?? ''),
      model: formatModel(row.model),
      state,
      taskStatus: String(task?.status ?? ''),
      outcome: String(row.idle_outcome ?? ''),
      tokens,
      cost: toNumber(row.cost),
      credits: toNumber(row.credits),
      startedAt: toNumber(row.time_created),
      updatedAt: toNumber(row.time_updated),
      busyAt: toNumber(row.time_busy),
      idleAt: toNumber(row.time_idle),
      lastTurnMs,
      totalExecutionMs,
      turnCount,
      edgeKind: String(row.edge_kind ?? ''),
      childCount: (childrenMap.get(row.id) ?? []).length
    })

    for (const child of childrenMap.get(row.id) ?? []) walk(child, depth + 1, row.id)
  }
  walk(root, 0, null)

  const edges = nodes
    .filter((node) => node.parentId)
    .map((node) => ({
      from: node.parentId,
      to: node.id,
      state: node.state,
      kind: node.edgeKind || 'session',
      taskTitle: taskByChild.get(node.id)?.title || node.title
    }))

  const totals = nodes.reduce(
    (acc, node) => {
      acc.agents += 1
      acc.tokens += node.tokens.total
      acc.cost += node.cost
      if (node.state === 'working') acc.working += 1
      else if (node.state === 'waiting') acc.waiting += 1
      else if (node.state === 'done') acc.done += 1
      else if (node.state === 'failed' || node.state === 'interrupted') acc.failed += 1
      return acc
    },
    { agents: 0, working: 0, waiting: 0, done: 0, failed: 0, tokens: 0, cost: 0 }
  )

  const warnings = []
  if (nodes.length >= maxNodes) {
    warnings.push(`节点超过 ${maxNodes} 个，已截断显示。`)
  }

  return {
    rootId: root.id,
    source,
    workspace,
    nodes,
    edges,
    totals,
    warnings,
    generatedAt: now
  }
}
