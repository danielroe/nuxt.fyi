import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from '../db/test-db.ts'
import { getMeta, setMeta } from '../db/meta.ts'
import { ingestNuxtVersions } from './nuxt-versions.ts'

const REGISTRY_BODY = JSON.stringify({ versions: { '3.15.0': {}, '4.0.0': {} } })

async function withStubbedRegistry<T>(body: string, fn: (fetches: () => number) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = (async () => {
    fetches++
    return new Response(body, { status: 200 })
  }) as typeof fetch
  try {
    return await fn(() => fetches)
  }
  finally {
    globalThis.fetch = originalFetch
  }
}

test('stores published versions and records when it ran', async () => {
  const db = await createTestDb()
  try {
    await withStubbedRegistry(REGISTRY_BODY, async (fetches) => {
      assert.deepEqual(await ingestNuxtVersions(db), { count: 2, skipped: false })
      assert.equal(fetches(), 1)
    })
    const rows = await db.query<{ version: string }>('SELECT version FROM nuxt_versions ORDER BY version')
    assert.deepEqual(rows, [{ version: '3.15.0' }, { version: '4.0.0' }])
    assert.ok(Number(await getMeta(db, 'nuxt_versions_ingested_at')) > 0)
  }
  finally {
    await db.close()
  }
})

test('a recent ingest is skipped without calling the registry', async () => {
  const db = await createTestDb()
  try {
    await setMeta(db, 'nuxt_versions_ingested_at', String(Date.now()))
    await withStubbedRegistry(REGISTRY_BODY, async (fetches) => {
      assert.deepEqual(await ingestNuxtVersions(db), { count: 0, skipped: true })
      assert.equal(fetches(), 0)
    })
  }
  finally {
    await db.close()
  }
})

test('force replaces the stored list regardless of freshness', async () => {
  const db = await createTestDb()
  try {
    await db.query(`INSERT INTO nuxt_versions (version, updated_at) VALUES ('0.0.1', 1)`)
    await setMeta(db, 'nuxt_versions_ingested_at', String(Date.now()))
    await withStubbedRegistry(REGISTRY_BODY, async (fetches) => {
      assert.deepEqual(await ingestNuxtVersions(db, { force: true }), { count: 2, skipped: false })
      assert.equal(fetches(), 1)
    })
    const rows = await db.query<{ version: string }>('SELECT version FROM nuxt_versions ORDER BY version')
    assert.deepEqual(rows, [{ version: '3.15.0' }, { version: '4.0.0' }])
  }
  finally {
    await db.close()
  }
})

test('a failed registry request leaves the stored list alone', async () => {
  const db = await createTestDb()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('nope', { status: 503 })) as typeof fetch
  try {
    await db.query(`INSERT INTO nuxt_versions (version, updated_at) VALUES ('4.0.0', 1)`)
    await assert.rejects(ingestNuxtVersions(db, { force: true }), /nuxt registry returned 503/)
    const rows = await db.query<{ version: string }>('SELECT version FROM nuxt_versions')
    assert.deepEqual(rows, [{ version: '4.0.0' }])
    assert.equal(await getMeta(db, 'nuxt_versions_ingested_at'), null)
  }
  finally {
    globalThis.fetch = originalFetch
    await db.close()
  }
})

test('an empty or malformed registry payload leaves stored versions intact', async () => {
  const db = await createTestDb()
  try {
    await db.query(`INSERT INTO nuxt_versions (version, updated_at) VALUES ('4.0.0', 1)`)
    for (const payload of [
      JSON.stringify({ versions: {} }),
      JSON.stringify({ versions: [{}] }),
      JSON.stringify({ versions: { '4.0.0garbage': {} } }),
      JSON.stringify({ versions: { '4.0.0-rc..1': {} } }),
    ]) {
      await withStubbedRegistry(payload, async () => {
        await assert.rejects(ingestNuxtVersions(db, { force: true }), /no versions/)
      })
    }
    const rows = await db.query<{ version: string }>('SELECT version FROM nuxt_versions')
    assert.deepEqual(rows, [{ version: '4.0.0' }])
    assert.equal(await getMeta(db, 'nuxt_versions_ingested_at'), null)
  }
  finally {
    await db.close()
  }
})
