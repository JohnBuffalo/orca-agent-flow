import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { discoverKiro, loadKiro, parseKiroSession, workspaceHash } from '../src/kiro.mjs'

function writeJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
}

function stripAt(payload) {
  const { at, ...rest } = payload
  return rest
}

function writeKiroSession(dir, meta, payloads) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(meta, null, 2))
  writeJsonl(
    path.join(dir, 'messages.jsonl'),
    payloads.map((payload, index) => {
      const rest = stripAt(payload)
      return { id: `${meta.id}-m${index}`, timestamp: payload.at, payload: rest }
    })
  )
}

function makeKiroFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-kiro-'))
  const kiroDir = path.join(home, '.kiro')
  const cwd = 'D:\\Demo'
  const bucket = path.join(kiroDir, 'sessions', workspaceHash(cwd))
  const rootId = 'sess_root'
  const childId = 'sess_child'
  const rootDir = path.join(bucket, rootId)
  const childDir = path.join(bucket, childId)

  writeKiroSession(
    rootDir,
    {
      schemaVersion: '1.0.0',
      id: rootId,
      title: 'Kiro 集成测试',
      workspacePaths: [cwd],
      rootPaths: [cwd],
      createdAt: '2026-01-01T00:00:00.000Z',
      lastModifiedAt: '2026-01-01T00:00:24.800Z',
      modelId: 'auto',
      status: 'idle'
    },
    [
      { at: '2026-01-01T00:00:01.000Z', type: 'user', content: '请调研最佳实践', documents: [], images: [] },
      { at: '2026-01-01T00:00:01.100Z', type: 'turn_start', executionId: 'exec-1', turnId: 'exec-1' },
      { at: '2026-01-01T00:00:02.000Z', type: 'assistant', content: '...', operationType: 'Reasoning' },
      { at: '2026-01-01T00:00:03.000Z', type: 'assistant', content: '我让 introspect 子代理调研', operationType: 'Say' },
      {
        at: '2026-01-01T00:00:04.000Z',
        type: 'tool_call',
        toolCallId: 'tool-1',
        toolName: 'invoke_sub_agent',
        args: { name: 'introspect', explanation: '查询官方文档' },
        status: 'pending'
      },
      {
        at: '2026-01-01T00:00:04.100Z',
        type: 'session_metadata',
        key: 'job',
        executionId: '',
        value: {
          event: 'started',
          jobId: childId,
          details: { kind: 'subagent', agentName: 'introspect' },
          description: 'introspect: 查询官方文档',
          toolName: 'invoke_sub_agent'
        }
      },
      {
        at: '2026-01-01T00:00:04.200Z',
        type: 'tool_result',
        toolCallId: 'tool-1',
        content: 'started',
        success: true
      },
      { at: '2026-01-01T00:00:05.000Z', type: 'turn_end', stopReason: 'end_turn', executionId: 'exec-1', turnId: 'exec-1' },
      {
        at: '2026-01-01T00:00:05.100Z',
        type: 'usage_summary',
        elapsedTime: 4000,
        status: 'success',
        promptTurnSummaries: [{ unit: 'credit', usage: 0.1 }],
        executionId: 'exec-1',
        turnId: 'exec-1'
      },
      {
        at: '2026-01-01T00:00:20.000Z',
        type: 'user',
        content: '[JOB NOTIFICATION] done',
        source: 'steer',
        _meta: { kiro: { notification: { kind: 'system-notification', status: 'success' } } }
      },
      {
        at: '2026-01-01T00:00:20.100Z',
        type: 'user',
        content: 'synthetic wake prompt',
        documents: [],
        images: [],
        _meta: { kiro: { syntheticUserMessageReason: 'agent-initiated-prompt' } }
      },
      { at: '2026-01-01T00:00:20.200Z', type: 'turn_start', executionId: 'exec-2', turnId: 'exec-2' },
      { at: '2026-01-01T00:00:24.000Z', type: 'assistant', content: '最终回答', operationType: 'Say' },
      { at: '2026-01-01T00:00:24.500Z', type: 'turn_end', stopReason: 'end_turn', executionId: 'exec-2', turnId: 'exec-2' },
      {
        at: '2026-01-01T00:00:24.600Z',
        type: 'usage_summary',
        elapsedTime: 4400,
        status: 'success',
        promptTurnSummaries: [{ unit: 'credit', usage: 0.2 }],
        executionId: 'exec-2',
        turnId: 'exec-2'
      },
      {
        at: '2026-01-01T00:00:24.700Z',
        type: 'session_metadata',
        key: 'job',
        executionId: '',
        value: { event: 'ended', jobId: childId, status: 'completed', durationMs: 20000 }
      },
      {
        at: '2026-01-01T00:00:24.800Z',
        type: 'session_metadata',
        key: 'creditSplit',
        executionId: '',
        value: { main: 0.3, delegated: 0, auxiliary: 0.01 }
      }
    ]
  )

  writeKiroSession(
    childDir,
    {
      schemaVersion: '1.0.0',
      id: childId,
      title: 'Subagent · introspect',
      workspacePaths: [cwd],
      rootPaths: [cwd],
      createdAt: '2026-01-01T00:00:04.150Z',
      lastModifiedAt: '2026-01-01T00:00:18.700Z',
      parentSessionId: rootId,
      rootConversationId: rootId,
      createdReason: 'subagent',
      modelId: 'auto',
      status: 'idle',
      _meta: { kiro: { serverSession: { role: 'subagent', ownerSessionId: rootId, agentId: 'introspect' } } }
    },
    [
      { at: '2026-01-01T00:00:04.300Z', type: 'user', content: '查询官方文档' },
      { at: '2026-01-01T00:00:04.400Z', type: 'turn_start', executionId: 'exec-c', turnId: 'exec-c' },
      { at: '2026-01-01T00:00:08.000Z', type: 'tool_call', toolCallId: 'tool-c', toolName: 'web_fetch', args: {}, status: 'pending' },
      { at: '2026-01-01T00:00:08.100Z', type: 'pending_interaction', interactionType: 'tool_approval', toolCallId: 'tool-c', question: 'Read File', options: [], executionId: 'exec-c' },
      { at: '2026-01-01T00:00:09.000Z', type: 'interaction_resolved', toolCallId: 'tool-c', outcome: 'selected', executionId: 'exec-c' },
      { at: '2026-01-01T00:00:10.000Z', type: 'tool_result', toolCallId: 'tool-c', content: 'ok', success: true, executionId: 'exec-c', turnId: 'exec-c' },
      { at: '2026-01-01T00:00:18.000Z', type: 'assistant', content: '答案', operationType: 'Say' },
      { at: '2026-01-01T00:00:18.500Z', type: 'turn_end', stopReason: 'end_turn', executionId: 'exec-c', turnId: 'exec-c' },
      { at: '2026-01-01T00:00:18.600Z', type: 'usage_summary', elapsedTime: 14200, status: 'success', promptTurnSummaries: [], executionId: 'exec-c', turnId: 'exec-c' },
      {
        at: '2026-01-01T00:00:18.700Z',
        type: 'session_metadata',
        key: 'creditSplit',
        executionId: '',
        value: { main: 0, delegated: 0.2, auxiliary: 0 }
      }
    ]
  )

  return { home, kiroDir, cwd, bucket, rootId, childId, rootDir, childDir }
}

test('workspaceHash matches the Kiro session bucket name', () => {
  const expected = crypto.createHash('sha256').update('d:/demo').digest('hex').slice(0, 16)
  assert.equal(workspaceHash('D:\\Demo'), expected)
  assert.equal(workspaceHash(''), '')
})

test('discoverKiro finds only root sessions and matches the Orca agent sessionId', async () => {
  const fixture = makeKiroFixture()
  try {
    const result = await discoverKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      orcaAgents: [
        { agent: 'kiro', state: 'working', sessionId: fixture.rootId, title: null }
      ]
    })
    assert.equal(result.roots.length, 1)
    assert.equal(result.roots[0].id, fixture.rootId)
    assert.equal(result.roots[0].title, 'Kiro 集成测试')
    assert.equal(result.roots[0].orcaState, 'working')
    assert.equal(result.roots[0].busy, true)
    assert.equal(result.roots[0].current, true)
    assert.equal(result.roots[0].updatedAt, Date.parse('2026-01-01T00:00:24.800Z'))
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadKiro builds a subagent edge, uses job titles and reports Kiro credits', async () => {
  const fixture = makeKiroFixture()
  try {
    const discovered = await discoverKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      orcaAgents: []
    })
    const loaded = await loadKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      showAllAgents: true,
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })

    assert.equal(loaded.graph.nodes.length, 2)
    assert.equal(loaded.graph.edges.length, 1)
    assert.equal(loaded.graph.edges[0].from, fixture.rootId)
    assert.equal(loaded.graph.edges[0].to, fixture.childId)
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.id, node.parentId, node.title, node.agent, node.state]),
      [
        [fixture.rootId, null, 'Kiro 集成测试', 'kiro', 'done'],
        [fixture.childId, fixture.rootId, '查询官方文档', 'introspect', 'done']
      ]
    )
    assert.equal(loaded.graph.nodes[0].model, 'auto')
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.tokens.known, node.tokens.total, node.credits]),
      [
        [false, 0, 0.31],
        [false, 0, 0.2]
      ]
    )
    assert.equal(loaded.graph.totals.tokens, 0)
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.lastTurnMs, node.turnCount]),
      [
        [23600, 1],
        [14300, 1]
      ]
    )
    assert.equal(loaded.graph.nodes[0].title, 'Kiro 集成测试')
    const parsed = parseKiroSession(fixture.rootDir)
    assert.equal(parsed.lastAssistant, '最终回答')
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadKiro only keeps subagents from the latest human turn by default', async () => {
  const fixture = makeKiroFixture()
  try {
    fs.appendFileSync(
      path.join(fixture.rootDir, 'messages.jsonl'),
      [
        { id: 'u2', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'user', content: '第二轮' } },
        { id: 'a2', timestamp: '2026-01-01T00:01:05.000Z', payload: { type: 'assistant', content: '第二轮完成', operationType: 'Say' } },
        { id: 't2', timestamp: '2026-01-01T00:01:06.000Z', payload: { type: 'turn_end', stopReason: 'end_turn', executionId: 'exec-3', turnId: 'exec-3' } }
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n'
    )

    const discovered = await discoverKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      orcaAgents: []
    })
    const latest = await loadKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })
    assert.deepEqual(
      latest.graph.nodes.map((node) => node.id),
      [fixture.rootId]
    )
    assert.equal(latest.graph.nodes[0].turnCount, 2)

    const all = await loadKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      showAllAgents: true,
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })
    assert.deepEqual(
      all.graph.nodes.map((node) => node.id),
      [fixture.rootId, fixture.childId]
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('Kiro pending approval waits and Orca state overrides the root state', async () => {
  const fixture = makeKiroFixture()
  try {
    const childMetaPath = path.join(fixture.childDir, 'session.json')
    const childMeta = JSON.parse(fs.readFileSync(childMetaPath, 'utf8'))
    childMeta.status = 'in_progress'
    fs.writeFileSync(childMetaPath, JSON.stringify(childMeta))
    fs.appendFileSync(
      path.join(fixture.childDir, 'messages.jsonl'),
      JSON.stringify({
        id: 'pending-2',
        timestamp: '2026-01-01T00:00:19.000Z',
        payload: {
          type: 'pending_interaction',
          interactionType: 'tool_approval',
          toolCallId: 'tool-d',
          question: 'Run command',
          options: [],
          executionId: 'exec-c'
        }
      }) + '\n'
    )

    const discovered = await discoverKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      orcaAgents: [{ agent: 'kiro', state: 'working', sessionId: fixture.rootId }]
    })
    const loaded = await loadKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      showAllAgents: true,
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.id, node.state]),
      [
        [fixture.rootId, 'working'],
        [fixture.childId, 'waiting']
      ]
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('Kiro fork sessions stay roots instead of becoming subagent children', async () => {
  const fixture = makeKiroFixture()
  try {
    const forkId = 'sess_fork'
    writeKiroSession(
      path.join(fixture.bucket, forkId),
      {
        id: forkId,
        title: 'Kiro 分叉会话',
        workspacePaths: [fixture.cwd],
        rootPaths: [fixture.cwd],
        createdAt: '2026-01-01T00:00:10.000Z',
        lastModifiedAt: '2026-01-01T00:00:12.000Z',
        parentSessionId: fixture.rootId,
        createdReason: 'tangent',
        modelId: 'auto',
        status: 'idle'
      },
      [
        { at: '2026-01-01T00:00:11.000Z', type: 'user', content: '换一个方向' },
        { at: '2026-01-01T00:00:12.000Z', type: 'assistant', content: '好', operationType: 'Say' }
      ]
    )

    const discovered = await discoverKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      orcaAgents: []
    })
    assert.deepEqual(
      discovered.roots.map((root) => root.id).sort(),
      [forkId, fixture.rootId].sort()
    )
    const root = discovered.roots.find((item) => item.id === fixture.rootId)
    const loaded = await loadKiro({
      kiroDir: fixture.kiroDir,
      workspacePath: fixture.cwd,
      root,
      showAllAgents: true,
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })
    assert.deepEqual(
      loaded.graph.nodes.map((node) => node.id).sort(),
      [fixture.childId, fixture.rootId].sort()
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})
