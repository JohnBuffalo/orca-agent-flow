import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { discoverClaude, loadClaude } from '../src/claude.mjs'

function writeJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
}

function assistant({ sessionId, agentId, text, usage, stopReason }) {
  return {
    type: 'assistant',
    sessionId,
    ...(agentId ? { agentId } : {}),
    cwd: 'D:\\Demo',
    timestamp: '2026-01-01T00:00:10.000Z',
    message: {
      id: `msg-${text}`,
      role: 'assistant',
      model: 'deepseek-flash[1M]',
      content: [{ type: 'text', text }],
      stop_reason: stopReason,
      usage: {
        input_tokens: usage[0],
        output_tokens: usage[1],
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 0
      }
    }
  }
}

function makeClaudeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-claude-'))
  const projects = path.join(home, '.claude', 'projects', 'D--Demo')
  const sessionId = '11111111-1111-1111-1111-111111111111'
  const agentId = 'abcdef1234567890'
  const mainFile = path.join(projects, `${sessionId}.jsonl`)
  writeJsonl(mainFile, [
    {
      type: 'user',
      sessionId,
      cwd: 'D:\\Demo',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'Do the work' }
    },
    {
      type: 'ai-title',
      sessionId,
      timestamp: '2026-01-01T00:00:01.000Z',
      aiTitle: 'Demo title'
    },
    {
      type: 'assistant',
      sessionId,
      cwd: 'D:\\Demo',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        id: 'main-tool',
        role: 'assistant',
        model: 'deepseek-flash[1M]',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Task', input: { description: '查资料' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }
      }
    },
    assistant({ sessionId, text: 'Done', usage: [100, 20], stopReason: 'end_turn' })
  ])

  const subDir = path.join(projects, sessionId, 'subagents')
  fs.mkdirSync(subDir, { recursive: true })
  fs.writeFileSync(
    path.join(subDir, `agent-${agentId}.meta.json`),
    JSON.stringify({
      agentType: 'general',
      description: '查资料',
      toolUseId: 'tool-1',
      finished: true,
      model: 'deepseek-flash[1M]'
    })
  )
  writeJsonl(path.join(subDir, `agent-${agentId}.jsonl`), [
    {
      type: 'user',
      sessionId,
      agentId,
      cwd: 'D:\\Demo',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'user', content: '查资料' }
    },
    assistant({ sessionId, agentId, text: '资料如下', usage: [50, 10], stopReason: 'end_turn' })
  ])

  return { home, claudeDir: path.join(home, '.claude'), sessionId, agentId, mainFile, subDir }
}

test('discoverClaude finds the workspace session and reads the ai-title', async () => {
  const fixture = makeClaudeFixture()
  try {
    const result = await discoverClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      orcaAgents: []
    })
    assert.equal(result.roots.length, 1)
    assert.equal(result.roots[0].id, fixture.sessionId)
    assert.equal(result.roots[0].title, 'Demo title')
    assert.equal(result.roots[0].current, true)
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadClaude builds a Task subagent edge with tokens and finished state', async () => {
  const fixture = makeClaudeFixture()
  try {
    const discovered = await discoverClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      orcaAgents: []
    })
    const loaded = await loadClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      root: discovered.roots[0],
      now: Date.parse('2026-01-01T00:02:00.000Z')
    })

    assert.equal(loaded.graph.nodes.length, 2)
    assert.equal(loaded.graph.edges.length, 1)
    assert.equal(loaded.graph.edges[0].from, `claude:${fixture.sessionId}`)
    assert.equal(loaded.graph.edges[0].to, `claude:${fixture.agentId}`)
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.id, node.parentId, node.title, node.state]),
      [
        [`claude:${fixture.sessionId}`, null, 'Demo title', 'done'],
        [`claude:${fixture.agentId}`, `claude:${fixture.sessionId}`, '查资料', 'done']
      ]
    )
    assert.equal(loaded.graph.totals.tokens, 2 * (100 + 20 + 5) + (50 + 10 + 5))
    assert.deepEqual(
      loaded.graph.nodes.map((node) => [node.id, node.lastTurnMs, node.turnCount]),
      [
        [`claude:${fixture.sessionId}`, 10000, 1],
        [`claude:${fixture.agentId}`, 7000, 1]
      ]
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('loadClaude only keeps subagents spawned in the latest turn by default', async () => {
  const fixture = makeClaudeFixture()
  try {
    const agentId2 = 'fedcba0987654321'
    fs.appendFileSync(
      fixture.mainFile,
      JSON.stringify({
        type: 'user',
        sessionId: fixture.sessionId,
        cwd: 'D:\\Demo',
        timestamp: '2026-01-01T01:00:00.000Z',
        message: { role: 'user', content: 'Do more work' }
      }) + '\n'
    )
    fs.writeFileSync(
      path.join(fixture.subDir, `agent-${agentId2}.meta.json`),
      JSON.stringify({ agentType: 'general', description: '第二轮', toolUseId: 'tool-2', finished: true })
    )
    writeJsonl(path.join(fixture.subDir, `agent-${agentId2}.jsonl`), [
      {
        type: 'user',
        sessionId: fixture.sessionId,
        agentId: agentId2,
        cwd: 'D:\\Demo',
        timestamp: '2026-01-01T01:01:00.000Z',
        message: { role: 'user', content: '第二轮' }
      },
      {
        type: 'assistant',
        sessionId: fixture.sessionId,
        agentId: agentId2,
        cwd: 'D:\\Demo',
        timestamp: '2026-01-01T01:02:00.000Z',
        message: {
          id: 'second-agent-done',
          role: 'assistant',
          model: 'deepseek-flash[1M]',
          content: [{ type: 'text', text: '完成' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
        }
      }
    ])
    fs.utimesSync(
      path.join(fixture.subDir, `agent-${agentId2}.jsonl`),
      new Date('2026-01-01T01:01:00.000Z'),
      new Date('2026-01-01T01:01:00.000Z')
    )

    const discovered = await discoverClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      orcaAgents: []
    })
    const latest = await loadClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      root: discovered.roots[0],
      now: Date.parse('2026-01-01T01:02:00.000Z')
    })
    assert.deepEqual(
      latest.graph.nodes.map((node) => node.id),
      [`claude:${fixture.sessionId}`, `claude:${agentId2}`]
    )

    const all = await loadClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      root: discovered.roots[0],
      showAllAgents: true,
      now: Date.parse('2026-01-01T01:02:00.000Z')
    })
    assert.deepEqual(
      all.graph.nodes.map((node) => node.id),
      [
        `claude:${fixture.sessionId}`,
        `claude:${fixture.agentId}`,
        `claude:${agentId2}`
      ]
    )
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})

test('discoverClaude matches an Orca agent by its last assistant message', async () => {
  const fixture = makeClaudeFixture()
  try {
    const result = await discoverClaude({
      claudeDir: fixture.claudeDir,
      workspacePath: 'D:\\Demo',
      orcaAgents: [
        {
          agent: 'claude',
          title: 'Orca title',
          state: 'working',
          lastAssistantMessage: 'Done',
          updatedAt: Date.parse('2026-01-01T00:00:10.000Z')
        }
      ]
    })
    assert.equal(result.roots[0].orcaState, 'working')
    assert.equal(result.roots[0].busy, true)
  } finally {
    fs.rmSync(fixture.home, { recursive: true, force: true })
  }
})
