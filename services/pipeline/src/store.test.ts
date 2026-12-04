import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { useStore } from './store.ts'

after(async () => {
  await (await useStore()).close()
})

test('useStore retries after a failed open and then reuses the pool', async () => {
  process.env.DATABASE_URL = ''
  await assert.rejects(useStore(), /DATABASE_URL is not set/)

  process.env.DATABASE_URL = 'postgres://user:pass@127.0.0.1:1/unreachable'
  const first = await useStore()
  assert.equal(first.pool.totalCount, 0)
  assert.equal(await useStore(), first)
})
