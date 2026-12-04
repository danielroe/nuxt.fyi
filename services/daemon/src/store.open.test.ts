import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { openStore } from './store.ts'

const url = 'postgres://user:pass@127.0.0.1:1/unreachable'
after(async () => {
  await (await openStore(url)).close()
})

test('openStore connects lazily, without migrating, and reuses the pool for the same URL', async () => {
  await assert.rejects(openStore(''), /DATABASE_URL is not set/)
  const first = await openStore(url)
  assert.ok(first.pool instanceof Pool)
  assert.equal(first.pool.totalCount, 0)
  assert.equal(await openStore(url), first)
})

test('openStore refuses a second, different database', async () => {
  await openStore(url)
  await assert.rejects(openStore('postgres://user:pass@127.0.0.1:1/other'), /different database/)
})
