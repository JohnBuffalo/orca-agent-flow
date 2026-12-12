import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readOpenCodeSnapshot } from '../src/opencode.mjs'

function createFixture({ secondTurn = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-'))
  const dbPath = path.join(dir, 'opencode.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT,
      directory TEXT,
      agent TEXT,
      model TEXT,
      cost REAL DEFAULT 0,
      tokens_input INTEGER DEFAULT 0,
      tokens_output INTEGER DEFAULT 0,
      tokens_reasoning INTEGER DEFAULT 0,
      tokens_cache_read INTEGER DEFAULT 0,
      tokens_cache_write INTEGER DEFAULT 0,
      time_created INTEGER DEFAULT 0,
      time_updated INTEGER DEFAULT 0,
      time_busy INTEGER DEFAULT 0,
      time_idle INTEGER DEFAULT 0,
      idle_outcome TEXT,
      time_archived INTEGER
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER DEFAULT 0,
      time_updated INTEGER DEFAULT 0,
      data TEXT NOT NULL
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER DEFAULT 0,
      time_created INTEGER DEFAULT 0,
      time_updated INTEGER DEFAULT 0,
      data TEXT NOT NULL
    );
  `)

  const insert = db.prepare(`
    INSERT INTO session_v2
      (id, parent_id, title, directory, agent, model, cost,
       tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
       time_created, time_updated, time_busy, time_idle, idle_outcome)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  insert.run('root', null, 'How to write Orca plugins', 'D:/AIWorkshop', 'build', '{"id":"deepseek-flash","providerID":"deepseek"}', 0.02, 10, 20, 30, 40, 5, 1, 10, 100, 0, null)
  insert.run('child', 'root', 'Explore repo structure (@explore subagent)', 'D:/AIWorkshop', 'explore', '{}', 0.01, 11, 21, 31, 41, 6, 2, 20, 0, 0, 'succeeded')
  insert.run('grand', 'child', 'Read docs (@general subagent)', 'D:/AIWorkshop', 'general', '{}', 0.01, 12, 22, 32, 42, 7, 3, 30, 0, 0, 'succeeded')

  const insertPart = db.prepare('INSERT INTO part (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
  insertPart.run(
    'part-1',
    'root',
    2,
    20,
    JSON.stringify({
      type: 'tool',
      tool: 'task',
      state: {
        status: 'completed',
        title: 'Explore repo structure',
        metadata: { sessionId: 'child', parentSessionId: 'root' },
        time: { start: 2, end: 20 }
      }
    })
  )
  insertPart.run(
    'part-2',
    'child',
    3,
    30,
    JSON.stringify({
      type: 'tool',
      tool: 'task',
      state: {
        status: 'error',
        title: 'Read docs',
        metadata: { sessionId: 'grand', parentSessionId: 'child', interrupted: false },
        time: { start: 3, end: 30 }
      }
    })
  )

  const insertMessage = db.prepare(
    'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  insertMessage.run('u1', 'root', 'user', 0, 1, 1, JSON.stringify({ time: { created: 1 } }))
  insertMessage.run('m1', 'root', 'assistant', 1, 2, 11, JSON.stringify({ time: { created: 2, completed: 11 } }))
  insertMessage.run('m2', 'root', 'assistant', 2, 20, 25, JSON.stringify({ time: { created: 20, completed: 25 } }))
  insertMessage.run('u2', 'child', 'user', 0, 1, 1, JSON.stringify({ time: { created: 1 } }))
  insertMessage.run('m3', 'child', 'assistant', 1, 2, 8, JSON.stringify({ time: { created: 2, completed: 8 } }))
  insertMessage.run('u3', 'grand', 'user', 0, 1, 1, JSON.stringify({ time: { created: 1 } }))
  insertMessage.run('m4', 'grand', 'assistant', 1, 3, 9, JSON.stringify({ time: { created: 3, completed: 9 } }))
  if (secondTurn) {
    insert.run(
      'fresh',
      'root',
      'Fresh child',
      'D:/AIWorkshop',
      'explore',
      '{}',
      0,
      0,
      0,
      0,
      0,
      0,
      1000000001000,
      1000000001100,
      0,
      0,
      null
    )
    insertMessage.run(
      'u9',
      'root',
      'user',
      3,
      1000000000000,
      1000000000000,
      JSON.stringify({ time: { created: 1000000000000 } })
    )
  }
  db.close()
  return { dir, dbPath }
}

test('readOpenCodeSnapshot reads roots, descendants, task titles, states and tokens', async () => {
  const fixture = createFixture()
  try {
    const result = await readOpenCodeSnapshot({
      dbPath: fixture.dbPath,
      workspacePath: 'D:\\AIWorkshop',
      orcaAgents: [{ title: 'OC | How to write Orca plugins', state: 'working' }],
      now: 30
    })

    assert.equal(result.roots.length, 1)
    assert.equal(result.roots[0].current, true)
    assert.equal(result.graph.nodes.length, 3)
    assert.equal(result.graph.edges.length, 2)
    assert.deepEqual(
      result.graph.nodes.map((node) => [node.id, node.depth, node.title, node.state]),
      [
        ['root', 0, 'How to write Orca plugins', 'working'],
        ['child', 1, 'Explore repo structure', 'done'],
        ['grand', 2, 'Read docs', 'failed']
      ]
    )
    assert.equal(result.graph.totals.tokens, 330)
    assert.equal(result.graph.totals.agents, 3)
    assert.deepEqual(
      result.graph.nodes.map((node) => [node.id, node.lastTurnMs, node.turnCount]),
      [
        ['root', 29, 1],
        ['child', 7, 1],
        ['grand', 8, 1]
      ]
    )
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('readOpenCodeSnapshot only keeps the latest turn by default', async () => {
  const latestFixture = createFixture({ secondTurn: true })
  try {
    const latest = await readOpenCodeSnapshot({
      dbPath: latestFixture.dbPath,
      workspacePath: 'D:\\AIWorkshop',
      now: 1000000002000
    })
    assert.deepEqual(
      latest.graph.nodes.map((node) => node.id),
      ['root', 'fresh']
    )
  } finally {
    fs.rmSync(latestFixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }

  const allFixture = createFixture({ secondTurn: true })
  try {
    const all = await readOpenCodeSnapshot({
      dbPath: allFixture.dbPath,
      workspacePath: 'D:\\AIWorkshop',
      showAllAgents: true,
      now: 1000000002000
    })
    assert.deepEqual(
      all.graph.nodes.map((node) => node.id),
      ['root', 'child', 'grand', 'fresh']
    )
  } finally {
    fs.rmSync(allFixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('readOpenCodeSnapshot can select a non-current root', async () => {
  const fixture = createFixture()
  try {
    const db = new DatabaseSync(fixture.dbPath)
    db.prepare(
      `INSERT INTO session_v2
        (id, parent_id, title, directory, agent, model, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('other', null, 'Other session', 'D:/AIWorkshop', 'build', '{}', 4, 5)
    db.close()

    const result = await readOpenCodeSnapshot({
      dbPath: fixture.dbPath,
      workspacePath: 'D:/AIWorkshop',
      rootId: 'other'
    })

    assert.equal(result.selectedRootId, 'other')
    assert.equal(result.graph.nodes.length, 1)
    assert.equal(result.graph.nodes[0].title, 'Other session')
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
