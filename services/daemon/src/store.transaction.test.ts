import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './db/test-db.ts'
import type { Db } from './db/client.ts'
import * as store from './store.ts'

const db = await createTestDb()

after(async () => {
  await db.close()
})

/** A `Db` that records which handle, the pool or a numbered transaction, served each `getScan`. */
function trackingDb(): { db: Db, served: Map<string, string> } {
  const served = new Map<string, string>()
  let transactions = 0
  function handle(name: string): Db {
    return {
      async query() { return [] },
      async one(_sql, params = []) {
        served.set(String(params[0]), name)
        return undefined
      },
      async exec() {},
      async transaction(fn) { return fn(handle(`tx${++transactions}`)) },
      async close() {},
    }
  }
  return { db: handle('pool'), served }
}

test('concurrent transactions each see only their own handle, and calls outside use the pool', async () => {
  const tracking = trackingDb()
  store.setDb(tracking.db)
  try {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const first = store.withTransaction(async () => {
      await store.getScan('first-before')
      await gate
      await store.getScan('first-after')
    })
    const second = store.withTransaction(async () => {
      await store.getScan('second')
      await store.withTransaction(() => store.getScan('second-nested'))
    })
    await second
    await store.getScan('outside-during')
    release()
    await first
    await store.getScan('outside-after')

    assert.deepEqual(Object.fromEntries(tracking.served), {
      'first-before': 'tx1',
      'first-after': 'tx1',
      'second': 'tx2',
      'second-nested': 'tx2',
      'outside-during': 'pool',
      'outside-after': 'pool',
    })
  }
  finally {
    store.setDb(db)
  }
})

test('a failed transaction rolls back every store write made inside it', async () => {
  store.setDb(db)
  await assert.rejects(store.withTransaction(async () => {
    await store.recordDetection({
      domain: 'tx-rollback.example',
      isNuxt: true,
      nuxtVersion: '4.3.0',
      confidence: 15,
      signals: '[]',
      finalUrl: 'https://tx-rollback.example/',
      title: null,
      ogImage: null,
      redirectedTo: null,
      error: null,
      outcome: 'ok',
      blockSignal: null,
      httpStatus: 200,
      hostingPlatform: null,
      hostingCdn: null,
      modules: null,
    })
    await store.enqueueOutbox({ topic: 'capture', payload: '{}', idempotencyKey: 'capture:tx-rollback.example:2026-01-01' })
    throw new Error('boom')
  }), /boom/)

  assert.equal(await store.getScan('tx-rollback.example'), undefined)
  assert.equal((await db.query('SELECT 1 FROM outbox')).length, 0)
})
