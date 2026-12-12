import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildGraph,
  cleanTaskTitle,
  keepLatestTurnRows,
  latestTurnStart,
  normalizePath,
  statusOf,
  tokenSummary
} from '../src/core.mjs'

const base = {
  tokens_input: 10,
  tokens_output: 20,
  tokens_reasoning: 30,
  tokens_cache_read: 40,
  tokens_cache_write: 5,
  cost: 0.01,
  time_created: 1,
  time_updated: 10,
  time_busy: 0,
  time_idle: 0,
  idle_outcome: ''
}

test('normalizePath handles Windows, slash and drive-case variants', () => {
  assert.equal(normalizePath('D:\\AIWorkshop\\'), 'd:/aiworkshop')
  assert.equal(normalizePath('/d:/aiworkshop'), 'd:/aiworkshop')
  assert.equal(normalizePath('d:/aiworkshop/'), 'd:/aiworkshop')
})

test('cleanTaskTitle removes the OpenCode subagent suffix', () => {
  assert.equal(cleanTaskTitle('Explore repo structure (@explore subagent)'), 'Explore repo structure')
  assert.equal(cleanTaskTitle('OC | How to write Orca plugins'), 'How to write Orca plugins')
})

test('tokenSummary sums every token bucket', () => {
  assert.deepEqual(tokenSummary(base), {
    input: 10,
    output: 20,
    reasoning: 30,
    cacheRead: 40,
    cacheWrite: 5,
    total: 105,
    known: true
  })
  assert.equal(tokenSummary({ ...base, tokens_known: false }).known, false)
})

test('statusOf prefers Orca for roots, task status for children, row time as fallback', () => {
  assert.equal(statusOf({ row: base, task: null, orcaState: 'working', isRoot: true }), 'working')
  assert.equal(statusOf({ row: base, task: { status: 'completed' }, orcaState: null, isRoot: false }), 'done')
  assert.equal(statusOf({ row: base, task: { status: 'error' }, orcaState: null, isRoot: false }), 'failed')
  assert.equal(
    statusOf({ row: { ...base, time_busy: 20, time_idle: 10 }, task: null, orcaState: null, isRoot: false }),
    'working'
  )
  assert.equal(
    statusOf({ row: { ...base, idle_outcome: 'interrupted' }, task: null, orcaState: null, isRoot: false }),
    'interrupted'
  )
})

test('buildGraph reports last-turn and total execution time from the adapter', () => {
  const graph = buildGraph({
    rootId: 'exec',
    rows: [
      {
        ...base,
        id: 'exec',
        parent_id: null,
        title: 'Exec',
        last_turn_ms: 4200,
        total_execution_ms: 9000,
        turn_count: 3
      }
    ]
  })
  assert.equal(graph.nodes[0].lastTurnMs, 4200)
  assert.equal(graph.nodes[0].totalExecutionMs, 9000)
  assert.equal(graph.nodes[0].turnCount, 3)

  const unknown = buildGraph({
    rootId: 'unknown',
    rows: [{ ...base, id: 'unknown', parent_id: null, title: 'Unknown' }]
  })
  assert.equal(unknown.nodes[0].lastTurnMs, 0)
})

test('latestTurnStart returns the newest closed turn start', () => {
  assert.equal(latestTurnStart([{ start: 10, end: 20 }, { start: 30, end: 40 }]), 30)
  assert.equal(latestTurnStart([{ start: 10, end: 20 }, { start: 0, end: 0 }]), 10)
  assert.equal(latestTurnStart([]), 0)
  assert.equal(latestTurnStart(null), 0)
})

test('keepLatestTurnRows keeps the root and only agents created in the latest turn', () => {
  const rows = [
    { id: 'root', parent_id: null, time_created: 1 },
    { id: 'old', parent_id: 'root', time_created: 990000 },
    { id: 'old-grand', parent_id: 'old', time_created: 990001 },
    { id: 'new', parent_id: 'root', time_created: 1000001 },
    { id: 'new-grand', parent_id: 'new', time_created: 1000002 },
    { id: 'no-time', parent_id: 'root', time_created: 0 }
  ]
  assert.deepEqual(
    keepLatestTurnRows({ rows, rootId: 'root', since: 1000000 }).map((row) => row.id),
    ['root', 'new', 'new-grand', 'no-time']
  )
  assert.equal(keepLatestTurnRows({ rows, rootId: 'root', since: 0 }).length, rows.length)
})

test('keepLatestTurnRows can scope a list without the root row', () => {
  const rows = [
    { id: 'old', parent_id: 'root', time_created: 990000 },
    { id: 'new', parent_id: 'root', time_created: 1000001 },
    { id: 'new-grand', parent_id: 'new', time_created: 1000002 }
  ]
  assert.deepEqual(
    keepLatestTurnRows({ rows, since: 1000000 }).map((row) => row.id),
    ['new', 'new-grand']
  )
})

test('buildGraph builds a parented tree with task titles and tokens', () => {
  const rows = [
    {
      ...base,
      id: 'root',
      parent_id: null,
      title: 'How to write Orca plugins',
      agent: 'build',
      time_busy: 100,
      time_idle: 0
    },
    {
      ...base,
      id: 'child',
      parent_id: 'root',
      title: 'Explore repo structure (@explore subagent)',
      agent: 'explore',
      idle_outcome: 'succeeded',
      time_created: 2,
      time_updated: 20
    },
    {
      ...base,
      id: 'grand',
      parent_id: 'child',
      title: 'Read docs (@general subagent)',
      agent: 'general',
      time_created: 3,
      time_updated: 30
    }
  ]
  const taskParts = [
    {
      childSessionId: 'child',
      title: 'Explore repo structure',
      status: 'completed',
      startedAt: 2,
      endedAt: 20
    },
    {
      childSessionId: 'grand',
      title: 'Read docs',
      status: 'error',
      startedAt: 3,
      endedAt: 30
    }
  ]

  const graph = buildGraph({
    rootId: 'root',
    rows,
    taskParts,
    orcaAgents: [{ title: 'OC | How to write Orca plugins', state: 'working' }]
  })

  assert.equal(graph.nodes.length, 3)
  assert.equal(graph.edges.length, 2)
  assert.deepEqual(
    graph.nodes.map((node) => [node.id, node.parentId, node.depth, node.title, node.state]),
    [
      ['root', null, 0, 'How to write Orca plugins', 'working'],
      ['child', 'root', 1, 'Explore repo structure', 'done'],
      ['grand', 'child', 2, 'Read docs', 'failed']
    ]
  )
  assert.equal(graph.totals.agents, 3)
  assert.equal(graph.totals.working, 1)
  assert.equal(graph.totals.done, 1)
  assert.equal(graph.totals.failed, 1)
  assert.equal(graph.totals.tokens, 315)
  assert.equal(graph.edges[0].taskTitle, 'Explore repo structure')
})
