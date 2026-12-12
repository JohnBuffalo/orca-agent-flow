import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { discoverPi, loadPi } from '../src/pi.mjs'

function writeJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
}

function usage(input, output, cost) {
  return {
    input,
    output,
    cacheRead: 5,
    cacheWrite: 0,
    reasoning: 2,
    totalTokens: input + output + 7,
    cost: { total: cost }
  }
}

function makePiFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-pi-'))
  const agentDir = path.join(home, '.pi', 'agent')
  const cwd = 'D:\\Demo'
  const rootId = 'root-1'
  const childId = 'child-1'
  const rootFile = path.join(
    agentDir,
    'sessions',
    '--D--Demo--',
    `2026-01-01T00-00-00-000Z_${rootId}.jsonl`
  )
  writeJsonl(rootFile, [
    { type: 'session', version: 3, id: rootId, timestamp: '2026-01-01T00:00:00.000Z', cwd },
    { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', provider: 'deepseek', modelId: 'deepseek-v4-pro' },
    { type: 'thinking_level_change', id: 't1', parentId: 'm1', timestamp: '2026-01-01T00:00:02.000Z', thinkingLevel: 'high' },
    { type: 'message', id: 'u1', parentId: 't1', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: 'Build the feature', timestamp: 1 } },
    { type: 'session_info', id: 's1', parentId: 'u1', timestamp: '2026-01-01T00:00:04.000Z', name: 'Main task' },
    { type: 'message', id: 'a1', parentId: 's1', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Started working' }], provider: 'deepseek', model: 'deepseek-v4-pro', usage: usage(100, 20, 0.01), stopReason: 'stop', durationMs: 1200, timestamp: 2 } }
  ])

  const childFile = path.join(
    agentDir,
    'subagents',
    Buffer.from(cwd, 'utf8').toString('base64url'),
    `2026-01-01T00-01-00-000Z_${childId}.jsonl`
  )
  writeJsonl(childFile, [
    { type: 'session', version: 3, id: childId, timestamp: '2026-01-01T00:01:00.000Z', cwd },
    { type: 'custom', id: 'c1', parentId: null, timestamp: '2026-01-01T00:01:01.000Z', customType: 'subagent-owner', data: { parentSessionId: rootId } },
    { type: 'session_info', id: 's2', parentId: 'c1', timestamp: '2026-01-01T00:01:02.000Z', name: 'reviewer' },
    { type: 'message', id: 'u2', parentId: 's2', timestamp: '2026-01-01T00:01:03.000Z', message: { role: 'user', content: 'Review the feature', timestamp: 3 } },
    { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-01-01T00:01:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed' }], provider: 'deepseek', model: 'deepseek-v4-pro', usage: usage(50, 10, 0.005), stopReason: 'stop', durationMs: 800, timestamp: 4 } }
  ])

  return { home, agentDir, cwd, rootId, childId, rootFile, childFile }
}

test('discoverPi finds the workspace root session and its title', async () => {
  const fixture = makePiFixture()
  try {
    const result = await discoverPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      orcaAgents: []
    })
    assert.equal(result.roots.length, 1)
    assert.equal(result.roots[0].id, fixture.rootId)
    assert.equal(result.roots[0].title, 'Main task')
    assert.equal(result.roots[0].current, true)
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadPi builds a child graph with tokens and subagent ownership', async () => {
  const fixture = makePiFixture()
  try {
    const discovered = await discoverPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      orcaAgents: []
    })
    const loaded = await loadPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })

    assert.equal(loaded.graph.nodes.length, 2)
    assert.equal(loaded.graph.edges.length, 1)
    assert.equal(loaded.graph.edges[0].from, fixture.rootId)
    assert.equal(loaded.graph.edges[0].to, fixture.childId)
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.id, node.parentId, node.title, node.state]),
      [
        [fixture.rootId, null, 'Main task', 'done'],
        [fixture.childId, fixture.rootId, 'reviewer', 'done']
      ]
    )
    assert.equal(loaded.graph.totals.agents, 2)
    assert.equal(loaded.graph.totals.tokens, (100 + 20 + 2 + 5) + (50 + 10 + 2 + 5))
    assert.equal(loaded.graph.totals.cost, 0.015)
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.id, node.lastTurnMs, node.turnCount]),
      [
        [fixture.rootId, 2000, 1],
        [fixture.childId, 1000, 1]
      ]
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadPi only keeps subagents spawned in the latest turn by default', async () => {
  const fixture = makePiFixture()
  try {
    fs.appendFileSync(
      fixture.rootFile,
      JSON.stringify({
        type: 'message',
        id: 'u3',
        parentId: 'a1',
        timestamp: '2026-01-01T02:00:00.000Z',
        message: { role: 'user', content: 'Second round', timestamp: 10 }
      }) + '\n'
    )
    const childId2 = 'child-2'
    const childFile2 = path.join(
      fixture.agentDir,
      'subagents',
      Buffer.from(fixture.cwd, 'utf8').toString('base64url'),
      `2026-01-01T02-01-00-000Z_${childId2}.jsonl`
    )
    writeJsonl(childFile2, [
      { type: 'session', version: 3, id: childId2, timestamp: '2026-01-01T02:01:00.000Z', cwd: fixture.cwd },
      { type: 'custom', id: 'c2', parentId: null, timestamp: '2026-01-01T02:01:01.000Z', customType: 'subagent-owner', data: { parentSessionId: fixture.rootId } },
      { type: 'session_info', id: 's3', parentId: 'c2', timestamp: '2026-01-01T02:01:02.000Z', name: 'second reviewer' },
      { type: 'message', id: 'u4', parentId: 's3', timestamp: '2026-01-01T02:01:03.000Z', message: { role: 'user', content: 'Review again', timestamp: 11 } },
      { type: 'message', id: 'a4', parentId: 'u4', timestamp: '2026-01-01T02:01:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed again' }], provider: 'deepseek', model: 'deepseek-v4-pro', usage: usage(10, 5, 0.001), stopReason: 'stop', timestamp: 12 } }
    ])

    const discovered = await discoverPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      orcaAgents: []
    })
    const latest = await loadPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      now: Date.parse('2026-01-01T02:02:00.000Z')
    })
    assert.deepEqual(
      latest.graph.nodes.map((node) => node.id),
      [fixture.rootId, childId2]
    )

    const all = await loadPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      showAllAgents: true,
      now: Date.parse('2026-01-01T02:02:00.000Z')
    })
    assert.deepEqual(
      all.graph.nodes.map((node) => node.id),
      [fixture.rootId, fixture.childId, childId2]
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadPi prefers the live Orca state for the root session', async () => {
  const fixture = makePiFixture()
  try {
    const discovered = await discoverPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      orcaAgents: [
        {
          agent: 'pi',
          title: 'π - Demo',
          state: 'working',
          lastAssistantMessage: 'Started working',
          updatedAt: Date.parse('2026-01-01T00:00:05.000Z')
        }
      ]
    })
    const loaded = await loadPi({
      piDir: fixture.agentDir,
      workspacePath: fixture.cwd,
      root: discovered.roots[0],
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })
    assert.equal(discovered.roots[0].orcaState, 'working')
    assert.equal(loaded.graph.nodes[0].state, 'working')
    assert.equal(loaded.graph.nodes[0].model, 'deepseek/deepseek-v4-pro')
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})
