import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import activate, { deactivate } from '../src/worker.mjs'

process.env.AGENT_FLOW_NO_FOCUS = '1'

function writeJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
}

function makeWorkspaceFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-worker-'))
  const workspacePath = path.join(home, 'workspace')
  fs.mkdirSync(workspacePath, { recursive: true })

  const claudeDir = path.join(home, '.claude')
  const claudeSession = '22222222-2222-2222-2222-222222222222'
  const claudeAgent = 'beef1234567890'
  const project = path.join(claudeDir, 'projects', 'demo')
  writeJsonl(path.join(project, `${claudeSession}.jsonl`), [
    { type: 'user', sessionId: claudeSession, cwd: workspacePath, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'Claude task' } },
    { type: 'ai-title', sessionId: claudeSession, timestamp: '2026-01-01T00:00:01.000Z', aiTitle: 'Claude session' },
    {
      type: 'assistant',
      sessionId: claudeSession,
      cwd: workspacePath,
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        id: 'tool',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Task', input: { description: 'Claude child' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 }
      }
    }
  ])
  const subDir = path.join(project, claudeSession, 'subagents')
  fs.mkdirSync(subDir, { recursive: true })
  fs.writeFileSync(
    path.join(subDir, `agent-${claudeAgent}.meta.json`),
    JSON.stringify({ agentType: 'general', description: 'Claude child', toolUseId: 'tool-1', finished: true })
  )
  writeJsonl(path.join(subDir, `agent-${claudeAgent}.jsonl`), [
    { type: 'user', sessionId: claudeSession, agentId: claudeAgent, cwd: workspacePath, timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: 'Claude child' } },
    {
      type: 'assistant',
      sessionId: claudeSession,
      agentId: claudeAgent,
      cwd: workspacePath,
      timestamp: '2026-01-01T00:00:04.000Z',
      message: { id: 'child', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } }
    }
  ])

  const piDir = path.join(home, '.pi', 'agent')
  const piRoot = 'pi-root'
  writeJsonl(path.join(piDir, 'sessions', '--demo--', `2026-01-01T00-00-00-000Z_${piRoot}.jsonl`), [
    { type: 'session', version: 3, id: piRoot, timestamp: '2026-01-01T00:00:00.000Z', cwd: workspacePath },
    { type: 'message', id: 'u', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'Pi task', timestamp: 1 } },
    { type: 'message', id: 'a', parentId: 'u', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'pi done' }], provider: 'deepseek', model: 'deepseek-flash', usage: { input: 7, output: 3, cost: { total: 0.001 } }, stopReason: 'stop', timestamp: 2 } }
  ])

  const kiroDir = path.join(home, '.kiro')
  const kiroRoot = 'sess_kiro_root'
  const kiroChild = 'sess_kiro_child'
  const kiroBucket = path.join(
    kiroDir,
    'sessions',
    crypto
      .createHash('sha256')
      .update(workspacePath.replace(/\\/g, '/').toLowerCase())
      .digest('hex')
      .slice(0, 16)
  )
  const kiroRootDir = path.join(kiroBucket, kiroRoot)
  fs.mkdirSync(kiroRootDir, { recursive: true })
  fs.writeFileSync(
    path.join(kiroRootDir, 'session.json'),
    JSON.stringify({
      id: kiroRoot,
      title: 'Kiro session',
      workspacePaths: [workspacePath],
      rootPaths: [workspacePath],
      createdAt: '2026-01-01T00:00:00.000Z',
      lastModifiedAt: '2026-01-01T00:00:10.000Z',
      modelId: 'auto',
      status: 'idle'
    })
  )
  writeJsonl(path.join(kiroRootDir, 'messages.jsonl'), [
    { id: 'ku1', timestamp: '2026-01-01T00:00:01.000Z', payload: { type: 'user', content: 'Kiro task' } },
    { id: 'ka1', timestamp: '2026-01-01T00:00:03.000Z', payload: { type: 'assistant', content: 'kiro done', operationType: 'Say' } },
    { id: 'kt1', timestamp: '2026-01-01T00:00:04.000Z', payload: { type: 'turn_end', stopReason: 'end_turn', executionId: 'e1', turnId: 'e1' } },
    {
      id: 'kj1',
      timestamp: '2026-01-01T00:00:04.500Z',
      payload: {
        type: 'session_metadata',
        key: 'job',
        executionId: '',
        value: {
          event: 'started',
          jobId: kiroChild,
          details: { kind: 'subagent', agentName: 'explore' },
          description: 'explore: 查找资料'
        }
      }
    }
  ])
  const kiroChildDir = path.join(kiroBucket, kiroChild)
  fs.mkdirSync(kiroChildDir, { recursive: true })
  fs.writeFileSync(
    path.join(kiroChildDir, 'session.json'),
    JSON.stringify({
      id: kiroChild,
      title: 'Subagent · explore',
      workspacePaths: [workspacePath],
      rootPaths: [workspacePath],
      createdAt: '2026-01-01T00:00:05.000Z',
      lastModifiedAt: '2026-01-01T00:00:09.000Z',
      parentSessionId: kiroRoot,
      rootConversationId: kiroRoot,
      createdReason: 'subagent',
      modelId: 'auto',
      status: 'idle',
      _meta: { kiro: { serverSession: { role: 'subagent', ownerSessionId: kiroRoot, agentId: 'explore' } } }
    })
  )
  writeJsonl(path.join(kiroChildDir, 'messages.jsonl'), [
    { id: 'kcu', timestamp: '2026-01-01T00:00:05.500Z', payload: { type: 'user', content: '查找资料' } },
    { id: 'kca', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'assistant', content: '资料', operationType: 'Say' } },
    { id: 'kct', timestamp: '2026-01-01T00:00:09.500Z', payload: { type: 'turn_end', stopReason: 'end_turn', executionId: 'e2', turnId: 'e2' } }
  ])

  return {
    home,
    workspacePath,
    claudeDir,
    piDir,
    kiroDir,
    claudeSession,
    claudeAgent,
    piRoot,
    kiroRoot,
    kiroChild
  }
}

function fakeOrca(settings, agents = []) {
  const handlers = {}
  const orca = {
    log() {},
    host: {
      has: () => true,
      async call(method, params) {
        switch (method) {
          case 'settings.get':
            return { settings }
          case 'settings.set':
            settings[params?.key] = params?.value
            return { ok: true }
          case 'workspace.readContext':
            return { workspaceId: 'ws', displayName: 'Demo' }
          case 'workspace.list':
            return { workspaces: [{ id: 'ws', name: 'Demo', path: settings.workspacePath, hostId: 'local' }] }
          case 'agents.list':
            return { agents }
          default:
            return null
        }
      }
    },
    panels: {
      handle(name, handler) {
        handlers[name] = handler
      },
      post() {
        return Promise.resolve()
      }
    },
    events: {
      on() {
        return { dispose() {} }
      }
    }
  }
  return { orca, handlers }
}

test('worker hides sessions that are no longer open in Orca', async () => {
  const fixture = makeWorkspaceFixture()
  try {
    const { orca, handlers } = fakeOrca(
      {
        workspacePath: fixture.workspacePath,
        opencodeDb: path.join(fixture.home, 'missing.db'),
        claudeDir: fixture.claudeDir,
        piDir: fixture.piDir,
        kiroDir: fixture.kiroDir,
        showOpenCode: true,
        showClaude: true,
        showPi: true,
        showKiro: true,
        showOrchestration: false,
        onlyOpenSessions: true,
        refreshSeconds: 2
      },
      [
        {
          terminalId: 'term-claude',
          title: 'Claude session',
          agent: 'claude',
          state: 'done',
          sessionId: fixture.claudeSession
        }
      ]
    )
    await activate(orca)
    const merged = await handlers['flow.snapshot']({})
    assert.deepEqual(
      merged.roots.map((root) => root.source),
      ['claude']
    )
    const pi = merged.sources.find((source) => source.id === 'pi')
    assert.equal(pi.rootCount, 0)
    assert.equal(pi.hiddenCount, 1)
    const kiro = merged.sources.find((source) => source.id === 'kiro')
    assert.equal(kiro.rootCount, 0)
    assert.equal(kiro.hiddenCount, 1)
  } finally {
    await deactivate()
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('worker writes showAllAgents from the panel scope toggle', async () => {
  const fixture = makeWorkspaceFixture()
  try {
    const settings = {
      workspacePath: fixture.workspacePath,
      opencodeDb: path.join(fixture.home, 'missing.db'),
      claudeDir: fixture.claudeDir,
      piDir: fixture.piDir,
      kiroDir: fixture.kiroDir,
      showOpenCode: false,
      showClaude: true,
      showPi: false,
      showKiro: false,
      showOrchestration: false,
      onlyOpenSessions: true,
      showAllAgents: false,
      refreshSeconds: 2
    }
    const { orca, handlers } = fakeOrca(settings, [])
    await activate(orca)

    const saved = await handlers['flow.setShowAllAgents']({ value: true })
    assert.deepEqual(saved, { ok: true, key: 'showAllAgents', value: true })
    assert.equal(settings.showAllAgents, true)

    const invalid = await handlers['flow.setShowAllAgents']({ value: 'yes' })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.error.code, 'invalid_argument')
  } finally {
    await deactivate()
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('worker merges sources and loads a Claude root by key', async () => {
  const fixture = makeWorkspaceFixture()
  try {
    const { orca, handlers } = fakeOrca(
      {
        workspacePath: fixture.workspacePath,
        opencodeDb: path.join(fixture.home, 'missing.db'),
        claudeDir: fixture.claudeDir,
        piDir: fixture.piDir,
        kiroDir: fixture.kiroDir,
        showOpenCode: true,
        showClaude: true,
        showPi: true,
        showKiro: true,
        showOrchestration: false,
        onlyOpenSessions: true,
        refreshSeconds: 2
      },
      [
        {
          terminalId: 'term-claude',
          title: 'Claude session',
          agent: 'claude',
          state: 'done',
          sessionId: fixture.claudeSession
        },
        {
          terminalId: 'term-pi',
          title: 'Pi task',
          agent: 'pi',
          state: 'done',
          sessionId: fixture.piRoot
        },
        {
          terminalId: 'term-kiro',
          title: 'kiro',
          agent: 'kiro',
          state: 'done',
          sessionId: fixture.kiroRoot
        }
      ]
    )
    await activate(orca)
    const snapshot = handlers['flow.snapshot']

    process.env.AGENT_FLOW_ACTIVE_TERMINAL = 'term-claude'
    const merged = await snapshot({})
    delete process.env.AGENT_FLOW_ACTIVE_TERMINAL
    assert.equal(merged.ok, true)
    assert.equal(merged.roots.length, 3)
    assert.equal(merged.activeRootKey, `claude:${fixture.claudeSession}`)
    assert.equal(merged.selectedRootKey, merged.activeRootKey)
    assert.deepEqual(
      merged.sources.map((source) => [source.id, source.rootCount]),
      [['opencode', 0], ['claude', 1], ['pi', 1], ['kiro', 1]]
    )

    const claudeRoot = merged.roots.find((root) => root.source === 'claude')
    const claude = await snapshot({ rootKey: claudeRoot.key })
    assert.equal(claude.source, 'claude')
    assert.equal(claude.graph.nodes.length, 2)
    assert.equal(claude.graph.edges[0].to, `claude:${fixture.claudeAgent}`)

    const piRoot = merged.roots.find((root) => root.source === 'pi')
    const pi = await snapshot({ rootKey: piRoot.key })
    assert.equal(pi.source, 'pi')
    assert.equal(pi.graph.nodes.length, 1)
    assert.equal(pi.graph.nodes[0].id, fixture.piRoot)

    const kiroRoot = merged.roots.find((root) => root.source === 'kiro')
    const kiro = await snapshot({ rootKey: kiroRoot.key })
    assert.equal(kiro.source, 'kiro')
    assert.equal(kiro.kiroDir, fixture.kiroDir)
    assert.equal(kiro.graph.nodes.length, 2)
    assert.equal(kiro.graph.edges[0].to, fixture.kiroChild)
  } finally {
    await deactivate()
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})
