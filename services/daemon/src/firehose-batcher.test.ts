import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './db/test-db.ts'
import { getMeta } from './db/meta.ts'
import { FirehoseBatcher } from './firehose-batcher.ts'
import type { Db } from './db/client.ts'

const NOW = 1_760_000_000_000

let db: Db

before(async () => {
  db = await createTestDb()
})

after(async () => {
  await db.close()
})

function makeBatcher(db: Db, enqueued: string[], now = NOW): FirehoseBatcher {
  const batcher = new FirehoseBatcher({
    db,
    flushMs: 60_000,
    rescanAfterMs: 1000,
    enqueue: (domain) => {
      enqueued.push(domain)
      return true
    },
    now: () => now,
  })
  return batcher
}

test('repeat sightings in one window collapse into one upsert that adds the count', async () => {
  const enqueued: string[] = []
  const batcher = makeBatcher(db, enqueued)
  batcher.record('repeat.example')
  batcher.record('repeat.example')
  batcher.record('repeat.example')
  batcher.record('other.example')
  await batcher.flush()
  batcher.stop()

  const rows = await db.query<{ domain: string, seen_count: number, first_seen_at: number, last_seen_at: number }>(
    'SELECT domain, seen_count, first_seen_at, last_seen_at FROM domains ORDER BY domain',
  )
  assert.deepEqual(rows, [
    { domain: 'other.example', seen_count: 1, first_seen_at: NOW, last_seen_at: NOW },
    { domain: 'repeat.example', seen_count: 3, first_seen_at: NOW, last_seen_at: NOW },
  ])
  assert.deepEqual(enqueued.sort(), ['other.example', 'repeat.example'])
})

test('a later flush adds to the existing count and only moves last_seen_at', async () => {
  const enqueued: string[] = []
  const first = makeBatcher(db, enqueued)
  first.record('later.example')
  await first.flush()
  first.stop()

  const second = makeBatcher(db, enqueued, NOW + 500)
  second.record('later.example')
  await second.flush()
  second.stop()

  const row = await db.one<{ seen_count: number, first_seen_at: number, last_seen_at: number }>(
    'SELECT seen_count, first_seen_at, last_seen_at FROM domains WHERE domain = $1',
    ['later.example'],
  )
  assert.deepEqual(row, { seen_count: 2, first_seen_at: NOW, last_seen_at: NOW + 500 })
})

test('only domains with no scan, or a scan older than the rescan window, are enqueued', async () => {
  await db.query(
    'INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals) VALUES ($1, $2, 0, 0, $3)',
    ['fresh.example', NOW - 500, '[]'],
  )
  await db.query(
    'INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals) VALUES ($1, $2, 0, 0, $3)',
    ['stale.example', NOW - 5000, '[]'],
  )
  const enqueued: string[] = []
  const batcher = makeBatcher(db, enqueued)
  batcher.record('fresh.example')
  batcher.record('stale.example')
  batcher.record('never-scanned.example')
  await batcher.flush()
  batcher.stop()

  assert.deepEqual(enqueued.sort(), ['never-scanned.example', 'stale.example'])
})

test('the latest event timestamp becomes the stored cursor', async () => {
  const batcher = makeBatcher(db, [])
  batcher.record('cursor.example', 1_000)
  batcher.record('cursor.example', 9_000)
  batcher.record('cursor.example', 5_000)
  await batcher.flush()
  batcher.stop()

  assert.equal(batcher.latestCursor(), 9_000)
  assert.equal(await getMeta(db, 'jetstream_cursor'), '9000')
})

test('an empty window writes nothing', async () => {
  let queries = 0
  const countingDb: Db = {
    query: async (sql, params) => {
      queries++
      return db.query(sql, params)
    },
    one: (sql, params) => db.one(sql, params),
    exec: sql => db.exec(sql),
    transaction: fn => db.transaction(fn),
    close: async () => {},
  }

  const enqueued: string[] = []
  const batcher = makeBatcher(countingDb, enqueued)
  await batcher.flush()
  batcher.stop()

  assert.equal(queries, 0)
  assert.deepEqual(enqueued, [])
  assert.equal(await getMeta(db, 'jetstream_cursor'), '9000')
})

test('a flush in progress is not overlapped, and work recorded meanwhile waits', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const writes: unknown[][] = []
  const gatedDb: Db = {
    query: async (sql, params) => {
      if (sql.includes('INSERT INTO domains')) {
        writes.push(params ?? [])
        await gate
      }
      return db.query(sql, params)
    },
    one: (sql, params) => db.one(sql, params),
    exec: sql => db.exec(sql),
    transaction: fn => db.transaction(fn),
    close: async () => {},
  }

  const enqueued: string[] = []
  const batcher = makeBatcher(gatedDb, enqueued)
  batcher.record('first.example')
  const first = batcher.flush()
  batcher.record('second.example')
  void batcher.flush()

  assert.equal(writes.length, 1)
  assert.equal(batcher.pending, 1)

  release()
  await first
  assert.equal(writes.length, 1)
  assert.deepEqual(enqueued, ['first.example'])

  await batcher.flush()
  batcher.stop()
  assert.equal(writes.length, 2)
  assert.deepEqual(enqueued, ['first.example', 'second.example'])
})

test('drain waits out an in-flight flush and then writes what arrived meanwhile', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const gatedDb: Db = {
    query: async (sql, params) => {
      if (sql.includes('INSERT INTO domains')) await gate
      return db.query(sql, params)
    },
    one: (sql, params) => db.one(sql, params),
    exec: sql => db.exec(sql),
    transaction: fn => db.transaction(fn),
    close: async () => {},
  }

  const enqueued: string[] = []
  const batcher = makeBatcher(gatedDb, enqueued)
  batcher.record('during-flush.example')
  const started = batcher.flush()
  batcher.record('after-flush.example')
  const drained = batcher.drain()

  release()
  await started
  await drained
  batcher.stop()

  assert.deepEqual(enqueued.sort(), ['after-flush.example', 'during-flush.example'])
  const rows = await db.query<{ domain: string }>(
    'SELECT domain FROM domains WHERE domain IN ($1, $2) ORDER BY domain',
    ['after-flush.example', 'during-flush.example'],
  )
  assert.deepEqual(rows.map(row => row.domain), ['after-flush.example', 'during-flush.example'])
})

test('a failed flush keeps its batch for the next tick', async () => {
  let fail = true
  const flakyDb: Db = {
    query: async (sql, params) => {
      if (fail && sql.includes('INSERT INTO domains')) throw new Error('connection reset')
      return db.query(sql, params)
    },
    one: (sql, params) => db.one(sql, params),
    exec: sql => db.exec(sql),
    transaction: fn => db.transaction(fn),
    close: async () => {},
  }

  const enqueued: string[] = []
  const batcher = makeBatcher(flakyDb, enqueued)
  batcher.record('retry.example')
  await batcher.flush()
  assert.equal(batcher.pending, 1)

  fail = false
  await batcher.flush()
  batcher.stop()

  assert.deepEqual(enqueued, ['retry.example'])
  const row = await db.one<{ seen_count: number }>(
    'SELECT seen_count FROM domains WHERE domain = $1',
    ['retry.example'],
  )
  assert.equal(row!.seen_count, 1)
})

test('re-enqueues errored scans after the shorter error cooldown with retryOf and skips blocked scans', async () => {
  const now = 1_800_000_000_000
  const scannedAt = now - 2 * 60 * 60 * 1000
  await db.query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, error)
    VALUES ($1, $2, 0, 0, '[]', 'error', 'timeout'),
           ($3, $2, 0, 0, '[]', 'blocked', NULL)
  `, ['errored.example', scannedAt, 'blocked.example'])

  const enqueued: Array<[string, number | undefined]> = []
  const batcher = new FirehoseBatcher({
    db,
    flushMs: 60_000,
    rescanAfterMs: 30 * 24 * 60 * 60 * 1000,
    enqueue: (domain, retryOf) => { enqueued.push([domain, retryOf]) },
    now: () => now,
  })
  batcher.record('errored.example')
  batcher.record('blocked.example')
  await batcher.flush()
  batcher.stop()

  assert.deepEqual(enqueued, [['errored.example', scannedAt]])
})
