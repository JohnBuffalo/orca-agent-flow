import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { discoverOrchestration, loadOrchestration } from '../src/orchestration.mjs'

const T = {
  created: '2026-01-01 00:00:00',
  completed: '2026-01-01 00:02:00',
  dispatched: '2026-01-01 00:03:00'
}

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-orc-'))
  const dbPath = path.join(dir, 'orchestration.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, objective TEXT, legacy INTEGER DEFAULT 0,
      coordinator_orca_session_id TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, run_id TEXT, parent_id TEXT, task_title TEXT,
      display_name TEXT, spec TEXT, status TEXT, deps TEXT DEFAULT '[]',
      result TEXT, created_at TEXT, completed_at TEXT
    );
    CREATE TABLE dispatch_contexts (
      id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, assignee_orca_session_id TEXT,
      creator_dispatch_id TEXT, creator_orca_session_id TEXT, status TEXT,
      depth INTEGER DEFAULT 1, dispatched_at TEXT, completed_at TEXT, created_at TEXT
    );
    CREATE TABLE worker_dispatches (
      dispatch_id TEXT PRIMARY KEY, state TEXT, stage TEXT, worktree_id TEXT,
      start_options TEXT DEFAULT '{}', last_error TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE decision_gates (
      id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, question TEXT,
      status TEXT, created_at TEXT, resolved_at TEXT
    );
    CREATE TABLE worker_terminal_resources (
      id TEXT PRIMARY KEY, origin_dispatch_id TEXT, owner_dispatch_id TEXT, worktree_id TEXT
    );
  `)
  db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)').run(
    'run_test',
    'Orchestration demo',
    0,
    'orca-1',
    T.created,
    T.dispatched
  )
  const task = db.prepare(
    'INSERT INTO tasks (id, run_id, parent_id, task_title, display_name, spec, status, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?,?)'
  )
  task.run('t1', 'run_test', null, 'Plan', '', 'Plan the work', 'completed', T.created, T.completed)
  task.run('t2', 'run_test', 't1', 'Build', 'Build it', 'Build the feature', 'dispatched', T.created, null)
  task.run('t3', 'run_test', 't2', 'Review', '', 'Review the feature', 'ready', T.created, null)

  const dispatch = db.prepare(
    'INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_orca_session_id, creator_dispatch_id, creator_orca_session_id, status, depth, dispatched_at, completed_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
  )
  dispatch.run('d1', 'run_test', 't1', 'orca-1', null, null, 'completed', 1, T.created, T.completed, T.created)
  dispatch.run('d2', 'run_test', 't2', 'orca-2', 'd1', 'orca-1', 'dispatched', 2, T.dispatched, null, T.dispatched)
  dispatch.run('d3', 'run_test', 't3', 'orca-3', 'd2', 'orca-2', 'pending', 3, T.dispatched, null, T.dispatched)

  const worker = db.prepare(
    'INSERT INTO worker_dispatches (dispatch_id, state, worktree_id, start_options, created_at, updated_at) VALUES (?,?,?,?,?,?)'
  )
  worker.run('d1', 'succeeded', 'repo::D:/Demo', JSON.stringify({ agent: 'claude' }), T.created, T.completed)
  worker.run('d2', 'ready', 'repo::D:/Demo', JSON.stringify({ agent: 'pi' }), T.dispatched, T.dispatched)
  worker.run('d3', 'starting', 'repo::D:/Demo', JSON.stringify({ agent: 'opencode2' }), T.dispatched, T.dispatched)

  db.close()
  return { dir, dbPath }
}

const agents = [
  {
    orcaSessionId: 'orca-1',
    agent: 'claude',
    title: 'Plan',
    state: 'done',
    lastAssistantMessage: 'planned',
    updatedAt: Date.parse('2026-01-01T00:02:00Z')
  },
  {
    orcaSessionId: 'orca-2',
    agent: 'pi',
    title: 'Build',
    state: 'working',
    lastAssistantMessage: 'building',
    updatedAt: Date.parse('2026-01-01T00:03:00Z')
  },
  {
    orcaSessionId: 'orca-3',
    agent: 'opencode2',
    title: 'Review',
    state: 'waiting',
    lastAssistantMessage: 'review queued',
    updatedAt: Date.parse('2026-01-01T00:03:00Z')
  }
]

const sessionRoots = [
  { key: 'claude:r1', source: 'claude', id: 'r1', title: 'Plan', lastAssistant: 'planned', updatedAt: Date.parse('2026-01-01T00:02:00Z') },
  { key: 'pi:r2', source: 'pi', id: 'r2', title: 'Build', lastAssistant: 'building', updatedAt: Date.parse('2026-01-01T00:03:00Z') },
  { key: 'opencode:r3', source: 'opencode', id: 'r3', title: 'Review', updatedAt: Date.parse('2026-01-01T00:03:00Z') }
]

const totals = {
  'claude:r1': 100,
  'pi:r2': 200,
  'opencode:r3': 300
}

async function summarizeRoot(root) {
  return {
    tokens: { input: totals[root.key], output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: totals[root.key], known: true },
    cost: totals[root.key] / 1000,
    lastTurnMs: totals[root.key],
    totalExecutionMs: totals[root.key],
    turnCount: 1
  }
}

test('discoverOrchestration finds a Run in the workspace', async () => {
  const fixture = makeDb()
  try {
    const result = await discoverOrchestration({
      dbPath: fixture.dbPath,
      workspacePath: 'D:/Demo',
      orcaAgents: agents
    })
    assert.equal(result.roots.length, 1)
    assert.equal(result.roots[0].id, 'run_test')
    assert.equal(result.roots[0].title, 'Orchestration demo')
    assert.equal(result.roots[0].busy, true)
    assert.equal(result.roots[0].taskCount, 3)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('discoverOrchestration hides Runs from other workspaces', async () => {
  const fixture = makeDb()
  try {
    const result = await discoverOrchestration({
      dbPath: fixture.dbPath,
      workspacePath: 'D:/Other',
      orcaAgents: agents
    })
    assert.equal(result.roots.length, 0)
    assert.match(result.warnings[0], /orchestration Run/)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('loadOrchestration draws tasks, dispatch parents, agents and linked tokens', async () => {
  const fixture = makeDb()
  try {
    const discovered = await discoverOrchestration({
      dbPath: fixture.dbPath,
      workspacePath: 'D:/Demo',
      orcaAgents: agents
    })
    const loaded = await loadOrchestration({
      dbPath: fixture.dbPath,
      workspacePath: 'D:/Demo',
      root: discovered.roots[0],
      orcaAgents: agents,
      sessionRoots,
      summarizeRoot,
      now: Date.parse('2026-01-01T00:04:00Z')
    })

    const nodes = loaded.graph.nodes
    assert.equal(nodes.length, 4)
    const byId = new Map(nodes.map((node) => [node.id, node]))
    assert.equal(byId.get('orc:run:run_test').state, 'working')
    assert.equal(byId.get('orc:d1').state, 'done')
    assert.equal(byId.get('orc:d2').state, 'working')
    assert.equal(byId.get('orc:d3').state, 'working')
    assert.equal(byId.get('orc:d1').parentId, 'orc:run:run_test')
    assert.equal(byId.get('orc:d2').parentId, 'orc:d1')
    assert.equal(byId.get('orc:d3').parentId, 'orc:d2')
    assert.equal(byId.get('orc:d2').title, 'Build it')
    assert.equal(byId.get('orc:d2').agent, 'pi')
    assert.equal(byId.get('orc:d2').tokens.total, 200)
    assert.equal(byId.get('orc:d2').tokens.known, true)
    assert.equal(byId.get('orc:d2').lastTurnMs, 200)
    assert.equal(byId.get('orc:run:run_test').lastTurnMs, 0)
    assert.equal(byId.get('orc:run:run_test').totalExecutionMs, 600)
    assert.equal(byId.get('orc:run:run_test').turnCount, 3)
    assert.equal(byId.get('orc:d3').agent, 'opencode2')
    assert.equal(byId.get('orc:d3').tokens.total, 300)
    assert.equal(byId.get('orc:run:run_test').tokens.known, false)

    const edges = loaded.graph.edges
    assert.equal(edges.length, 3)
    assert.deepEqual(
      edges.map((edge) => [edge.from, edge.to, edge.kind]),
      [
        ['orc:run:run_test', 'orc:d1', 'run'],
        ['orc:d1', 'orc:d2', 'dispatch'],
        ['orc:d2', 'orc:d3', 'dispatch']
      ]
    )
    assert.equal(loaded.graph.totals.tokens, 600)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
