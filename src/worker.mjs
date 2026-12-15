import { defaultClaudeDir, discoverClaude, loadClaude, summarizeClaudeRoot } from './claude.mjs'
import { matchOrcaAgent, normalizePath } from './core.mjs'
import { readActiveTerminal } from './focus.mjs'
import { defaultKiroDir, discoverKiro, loadKiro, summarizeKiroRoot } from './kiro.mjs'
import {
  defaultDbPath,
  discoverOpenCode,
  expandHome,
  loadOpenCode,
  summarizeOpenCodeRoot
} from './opencode.mjs'
import {
  defaultOrchestrationDb,
  discoverOrchestration,
  loadOrchestration
} from './orchestration.mjs'
import { defaultPiDir, discoverPi, loadPi, summarizePiRoot } from './pi.mjs'

const DEFAULT_REFRESH_SECONDS = 2
const MAX_REFRESH_SECONDS = 10
const MAX_NODES = 120

let runtime = null

function errorInfo(error, fallbackCode = 'snapshot_failed') {
  return {
    code: typeof error?.code === 'string' ? error.code : fallbackCode,
    message: error instanceof Error ? error.message : String(error)
  }
}

function boolSetting(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function createRuntime(orca) {
  const state = {
    stopped: false,
    postTimer: null,
    disposables: []
  }

  const log = (message) => {
    try {
      orca.log(`Agent Flow: ${message}`)
    } catch {
      // logging must never take the worker down
    }
  }

  const has = (method) => {
    try {
      return orca.host.has(method)
    } catch {
      return false
    }
  }

  const call = async (method, params) => {
    if (!has(method)) return null
    try {
      return await orca.host.call(method, params)
    } catch (error) {
      log(`${method} failed: ${errorInfo(error).code} ${errorInfo(error).message}`)
      return null
    }
  }

  async function readSettings() {
    const raw = (await call('settings.get'))?.settings ?? {}
    const seconds = Number(raw.refreshSeconds)
    return {
      opencodeDb: typeof raw.opencodeDb === 'string' ? raw.opencodeDb.trim() : '',
      claudeDir: typeof raw.claudeDir === 'string' ? raw.claudeDir.trim() : '',
      piDir: typeof raw.piDir === 'string' ? raw.piDir.trim() : '',
      kiroDir: typeof raw.kiroDir === 'string' ? raw.kiroDir.trim() : '',
      orchestrationDb:
        typeof raw.orchestrationDb === 'string' ? raw.orchestrationDb.trim() : '',
      showOpenCode: boolSetting(raw.showOpenCode, true),
      showClaude: boolSetting(raw.showClaude, true),
      showPi: boolSetting(raw.showPi, true),
      showKiro: boolSetting(raw.showKiro, true),
      showOrchestration: boolSetting(raw.showOrchestration, true),
      onlyOpenSessions: boolSetting(raw.onlyOpenSessions, true),
      showAllAgents: boolSetting(raw.showAllAgents, false),
      refreshSeconds: Number.isFinite(seconds)
        ? Math.min(MAX_REFRESH_SECONDS, Math.max(1, Math.round(seconds)))
        : DEFAULT_REFRESH_SECONDS
    }
  }

  async function resolveWorkspace() {
    const context = await call('workspace.readContext')
    const list = await call('workspace.list')
    const rows = Array.isArray(list?.workspaces) ? list.workspaces : []

    const exact = context?.workspaceId
      ? rows.find((row) => row.id === context.workspaceId)
      : null
    const byNameAndBranch = context?.displayName
      ? rows.find(
          (row) =>
            row.name === context.displayName &&
            (!context.branch || !row.branch || row.branch === context.branch)
        )
      : null
    const byName = context?.displayName
      ? rows.find((row) => row.name === context.displayName)
      : null
    const firstLocal = rows.find((row) => !row.hostId || row.hostId === 'local')
    const row = exact ?? byNameAndBranch ?? byName ?? firstLocal ?? null

    if (!row) {
      const error = new Error('没有聚焦的 workspace。请在 Orca 中打开一个 workspace，再打开 Agent Flow。')
      error.code = 'no_workspace'
      throw error
    }
    if (row.hostId && row.hostId !== 'local') {
      const error = new Error('当前 workspace 在远程主机上。目前只支持本机 agent 数据。')
      error.code = 'remote_workspace'
      throw error
    }
    if (!row.path) {
      const error = new Error('Orca 没有返回当前 workspace 的路径，无法定位 agent 数据。')
      error.code = 'no_workspace_path'
      throw error
    }

    return {
      id: row.id,
      name: row.name || context?.displayName || 'Workspace',
      displayName: context?.displayName || row.name || 'Workspace',
      path: row.path,
      branch: row.branch || context?.branch || '',
      hostId: row.hostId ?? 'local'
    }
  }

  function agentsInWorkspace(agents, workspace) {
    const all = Array.isArray(agents) ? agents : []
    const wanted = normalizePath(workspace.path)
    const matched = all.filter((agent) => {
      const worktree = String(agent?.worktreeId ?? '')
      if (!worktree) return true
      const pathPart = worktree.includes('::') ? worktree.slice(worktree.indexOf('::') + 2) : worktree
      if (normalizePath(pathPart) === wanted) return true
      return Boolean(agent?.workspace && agent.workspace === workspace.name)
    })
    return matched.length > 0 ? matched : all
  }

  const SOURCE_BY_AGENT = {
    opencode: 'opencode',
    opencode2: 'opencode',
    claude: 'claude',
    pi: 'pi',
    kiro: 'kiro'
  }

  function sourceForAgent(agent) {
    return SOURCE_BY_AGENT[String(agent?.agent ?? '').toLowerCase()] || ''
  }

  function agentSessionId(agent) {
    return String(agent?.sessionId ?? agent?.orcaSessionId ?? '')
  }

  function findAgentForRoot(root, agents) {
    if (!root || !Array.isArray(agents)) return null
    const candidates = agents.filter((agent) => {
      const source = sourceForAgent(agent)
      return !source || source === root.source
    })
    if (candidates.length === 0) return null
    const exact = candidates.find((agent) => {
      const sessionId = agentSessionId(agent)
      return Boolean(sessionId) && sessionId === root.id
    })
    if (exact) return exact
    return matchOrcaAgent({
      agents: candidates,
      agentTypes: [...new Set(candidates.map((agent) => agent.agent).filter(Boolean))],
      titles: [root.title],
      lastAssistant: root.lastAssistant || '',
      updatedAt: root.updatedAt
    })
  }

  function filterRoots({ roots, agents, onlyOpen, activeAgent }) {
    const available = Array.isArray(agents)
    const kept = []
    for (const root of roots) {
      if (root.source === 'orchestration') {
        const activeRun = root.state === 'working' || root.state === 'waiting' || root.busy
        if (!onlyOpen || activeRun) kept.push({ ...root, current: false })
        continue
      }
      const agent = available ? findAgentForRoot(root, agents) : null
      if (onlyOpen && available && !agent) continue
      kept.push({
        ...root,
        orcaState: agent?.state || root.orcaState || '',
        orcaTitle: agent?.title || root.orcaTitle || '',
        busy: agent ? ['working', 'blocked', 'waiting'].includes(agent.state) : Boolean(root.busy),
        current: false,
        orcaAgent: agent || null
      })
    }

    let activeRoot = null
    if (activeAgent) {
      const source = sourceForAgent(activeAgent)
      activeRoot =
        kept.find((root) => root.source === source && root.id === activeAgent.sessionId) ??
        kept.find((root) => findAgentForRoot(root, [activeAgent]) === activeAgent) ??
        null
    }
    if (activeRoot) activeRoot.current = true
    return { roots: kept, activeRootKey: activeRoot?.key || null }
  }

  function sourcePlan(settings, workspace, orcaAgents) {
    const dbPath = settings.opencodeDb ? expandHome(settings.opencodeDb) : defaultDbPath()
    const claudeDir = settings.claudeDir ? expandHome(settings.claudeDir) : defaultClaudeDir()
    const piDir = settings.piDir ? expandHome(settings.piDir) : defaultPiDir()
    const kiroDir = settings.kiroDir ? expandHome(settings.kiroDir) : defaultKiroDir()
    const orchestrationDb = settings.orchestrationDb
      ? expandHome(settings.orchestrationDb)
      : defaultOrchestrationDb()
    const base = { workspacePath: workspace.path, orcaAgents, maxNodes: MAX_NODES, showAllAgents: settings.showAllAgents }
    const sources = []

    if (settings.showOpenCode) {
      sources.push({
        id: 'opencode',
        label: 'OpenCode',
        short: 'OC',
        path: dbPath,
        discover: () => discoverOpenCode({ ...base, dbPath }),
        load: (root) => loadOpenCode({ ...base, dbPath, root })
      })
    }
    if (settings.showClaude) {
      sources.push({
        id: 'claude',
        label: 'Claude Code',
        short: 'CC',
        path: claudeDir,
        discover: () => discoverClaude({ ...base, claudeDir }),
        load: (root) => loadClaude({ ...base, claudeDir, root })
      })
    }
    if (settings.showPi) {
      sources.push({
        id: 'pi',
        label: 'Pi',
        short: 'Pi',
        path: piDir,
        discover: () => discoverPi({ ...base, piDir }),
        load: (root) => loadPi({ ...base, piDir, root })
      })
    }
    if (settings.showKiro) {
      sources.push({
        id: 'kiro',
        label: 'Kiro',
        short: 'Kiro',
        path: kiroDir,
        discover: () => discoverKiro({ ...base, kiroDir }),
        load: (root) => loadKiro({ ...base, kiroDir, root })
      })
    }
    if (settings.showOrchestration) {
      sources.push({
        id: 'orchestration',
        label: 'Orchestration',
        short: 'ORC',
        path: orchestrationDb,
        discover: () =>
          discoverOrchestration({ dbPath: orchestrationDb, workspacePath: workspace.path, orcaAgents }),
        load: (root, context) =>
          loadOrchestration({
            dbPath: orchestrationDb,
            workspacePath: workspace.path,
            root,
            orcaAgents,
            sessionRoots: context?.roots ?? [],
            summarizeRoot: context?.summarizeRoot ?? null
          })
      })
    }
    return sources
  }

  async function collectSources(sources) {
    const summaries = []
    const roots = []
    for (const source of sources) {
      try {
        const result = await source.discover()
        const list = Array.isArray(result?.roots) ? result.roots : []
        for (const root of list) {
          roots.push({
            ...root,
            source: source.id,
            sourceLabel: source.label,
            sourceShort: source.short,
            key: `${source.id}:${root.id}`
          })
        }
        summaries.push({
          id: source.id,
          label: source.label,
          short: source.short,
          path: source.path,
          rootCount: list.length,
          warnings: Array.isArray(result?.warnings) ? result.warnings : []
        })
      } catch (error) {
        summaries.push({
          id: source.id,
          label: source.label,
          short: source.short,
          path: source.path,
          rootCount: 0,
          warnings: [errorInfo(error, `${source.id}_unavailable`).message]
        })
      }
    }
    roots.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    return { roots, summaries }
  }

  function chooseRoot(roots, rootKey, activeRootKey) {
    if (!roots.length) return null
    if (rootKey) {
      const exact = roots.find((root) => root.key === rootKey)
      if (exact) return exact
      const byId = roots.find((root) => root.id === rootKey)
      if (byId) return byId
    }
    if (activeRootKey) {
      const active = roots.find((root) => root.key === activeRootKey)
      if (active) return active
    }
    return (
      roots.find((root) => root.current) ??
      roots.find((root) => root.busy) ??
      roots[0] ??
      null
    )
  }

  async function snapshot(input) {
    const settings = await readSettings()
    const workspace = await resolveWorkspace()
    const [activeHandle, agentsAnswer] = await Promise.all([
      readActiveTerminal({ workspacePath: workspace.path }).catch(() => null),
      call('agents.list')
    ])
    const agentsAvailable = Boolean(agentsAnswer && Array.isArray(agentsAnswer.agents))
    const orcaAgents = agentsInWorkspace(agentsAnswer?.agents, workspace)
    const activeAgent = activeHandle
      ? orcaAgents.find((agent) => agent?.terminalId === activeHandle) ?? null
      : null
    const sources = sourcePlan(settings, workspace, orcaAgents)
    const rootKey =
      typeof input?.rootKey === 'string' && input.rootKey
        ? input.rootKey
        : typeof input?.rootId === 'string' && input.rootId
          ? input.rootId
          : null

    try {
      const collected = await collectSources(sources)
      const filtered = filterRoots({
        roots: collected.roots,
        agents: agentsAvailable ? orcaAgents : null,
        onlyOpen: settings.onlyOpenSessions,
        activeAgent
      })
      const roots = filtered.roots
      const summaries = collected.summaries
      for (const summary of summaries) {
        const count = roots.filter((root) => root.source === summary.id).length
        summary.hiddenCount = Math.max(0, summary.rootCount - count)
        summary.rootCount = count
      }
      const selected = chooseRoot(roots, rootKey, filtered.activeRootKey)
      const paths = Object.fromEntries(summaries.map((source) => [source.id, source.path]))
      const summaryCache = new Map()
      const summarizeRoot = async (root) => {
        const key = root?.key || `${root?.source}:${root?.id}`
        if (summaryCache.has(key)) return summaryCache.get(key)
        let summary = null
        try {
          if (root?.source === 'opencode') {
            summary = await summarizeOpenCodeRoot({ dbPath: paths.opencode, rootId: root.id })
          } else if (root?.source === 'claude') {
            summary = summarizeClaudeRoot(root)
          } else if (root?.source === 'pi') {
            summary = summarizePiRoot(root)
          } else if (root?.source === 'kiro') {
            summary = summarizeKiroRoot(root)
          }
        } catch {
          summary = null
        }
        summaryCache.set(key, summary)
        return summary
      }
      const base = {
        ok: true,
        workspace,
        paths,
        dbPath: paths.opencode ?? null,
        claudeDir: paths.claude ?? null,
        piDir: paths.pi ?? null,
        kiroDir: paths.kiro ?? null,
        orchestrationDb: paths.orchestration ?? null,
        sources: summaries,
        roots: roots.map((root) => ({
          key: root.key,
          id: root.id,
          source: root.source,
          sourceLabel: root.sourceLabel,
          sourceShort: root.sourceShort,
          title: root.title,
          updatedAt: root.updatedAt,
          busy: Boolean(root.busy),
          current: Boolean(root.current)
        })),
        selectedRootKey: selected?.key ?? null,
        selectedRootId: selected?.id ?? null,
        activeRootKey: filtered.activeRootKey,
        activeAgent: activeAgent
          ? {
              terminalId: activeAgent.terminalId,
              title: activeAgent.title,
              agent: activeAgent.agent,
              sessionId: activeAgent.sessionId,
              state: activeAgent.state
            }
          : null,
        onlyOpenSessions: settings.onlyOpenSessions,
        showAllAgents: settings.showAllAgents,
        refreshMs: settings.refreshSeconds * 1000,
        generatedAt: Date.now()
      }

      if (!selected) {
        return {
          ...base,
          source: '',
          sourceLabel: '',
          graph: null,
          warnings: summaries.flatMap((source) => source.warnings),
          error: null
        }
      }

      const source = sources.find((item) => item.id === selected.source)
      if (!source) throw new Error(`未知的数据源：${selected.source}`)
      const loaded = await source.load(selected, { roots, summarizeRoot })
      const selectedSummary = summaries.find((item) => item.id === selected.source)
      const warnings = [
        ...(Array.isArray(loaded.warnings) ? loaded.warnings : []),
        ...(Array.isArray(selectedSummary?.warnings) ? selectedSummary.warnings : [])
      ]
      return {
        ...base,
        source: selected.source,
        sourceLabel: selected.sourceLabel,
        graph: loaded.graph ? { ...loaded.graph, workspace } : null,
        warnings,
        error: null
      }
    } catch (error) {
      return {
        ok: false,
        workspace,
        paths: {},
        dbPath: null,
        claudeDir: null,
        piDir: null,
        kiroDir: null,
        orchestrationDb: null,
        sources: [],
        roots: [],
        selectedRootKey: null,
        selectedRootId: null,
        activeRootKey: null,
        activeAgent: null,
        onlyOpenSessions: settings.onlyOpenSessions,
        showAllAgents: settings.showAllAgents,
        source: '',
        sourceLabel: '',
        graph: null,
        warnings: [],
        error: errorInfo(error, 'agent_data_unavailable'),
        refreshMs: settings.refreshSeconds * 1000,
        generatedAt: Date.now()
      }
    }
  }

  function notifyPanels() {
    if (state.stopped || state.postTimer) return
    state.postTimer = setTimeout(() => {
      state.postTimer = null
      if (state.stopped) return
      try {
        const posted = orca.panels.post('flow.changed', { at: Date.now() })
        if (posted && typeof posted.catch === 'function') posted.catch(() => {})
      } catch {
        // no open panel, or posts are rate-limited; the panel also polls
      }
    }, 250)
    state.postTimer.unref?.()
  }

  const register = (subscribe) => {
    try {
      const subscription = subscribe()
      if (subscription?.dispose) state.disposables.push(subscription)
    } catch (error) {
      log(`cannot subscribe: ${errorInfo(error).message}`)
    }
  }

  register(() => orca.events.on('agent.status.changed', notifyPanels))
  register(() => orca.events.on('workspace.changed', notifyPanels))



  orca.panels.handle('flow.snapshot', async (input) => {
    try {
      return await snapshot(input)
    } catch (error) {
      return {
        ok: false,
        workspace: null,
        paths: {},
        dbPath: null,
        claudeDir: null,
        piDir: null,
        kiroDir: null,
        orchestrationDb: null,
        sources: [],
        roots: [],
        selectedRootKey: null,
        selectedRootId: null,
        activeRootKey: null,
        activeAgent: null,
        onlyOpenSessions: true,
        showAllAgents: false,
        source: '',
        sourceLabel: '',
        graph: null,
        warnings: [],
        error: errorInfo(error),
        refreshMs: DEFAULT_REFRESH_SECONDS * 1000,
        generatedAt: Date.now()
      }
    }
  })

  orca.panels.handle('flow.setShowAllAgents', async (input) => {
    const value = input?.value
    if (typeof value !== 'boolean') {
      return {
        ok: false,
        error: { code: 'invalid_argument', message: 'value 必须是 boolean。' }
      }
    }
    if (!has('settings.set')) {
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: '当前 Orca 版本不支持从面板写入插件设置。'
        }
      }
    }
    try {
      await orca.host.call('settings.set', { key: 'showAllAgents', value })
      notifyPanels()
      return { ok: true, key: 'showAllAgents', value }
    } catch (error) {
      return { ok: false, error: errorInfo(error, 'setting_failed') }
    }
  })

  log(
    `ready; OpenCode: ${defaultDbPath()} | Claude: ${defaultClaudeDir()} | Pi: ${defaultPiDir()} | Kiro: ${defaultKiroDir()}`
  )

  return {
    async stop() {
      state.stopped = true
      if (state.postTimer) clearTimeout(state.postTimer)
      for (const disposable of state.disposables) {
        try {
          disposable.dispose()
        } catch {
          // already gone
        }
      }
      state.disposables = []
    }
  }
}

export default async function activate(orca) {
  runtime = createRuntime(orca)
}

export async function deactivate() {
  const current = runtime
  runtime = null
  await current?.stop()
}
