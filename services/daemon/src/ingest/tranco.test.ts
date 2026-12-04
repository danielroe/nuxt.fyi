import { test } from 'node:test'
import assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'
import { createTestDb } from '../db/test-db.ts'
import { setMeta } from '../db/meta.ts'
import { ingestTranco, matchTranco } from './tranco.ts'

const CSV = [
  '1,nothing.example',
  '2,matched.example',
  '3,www.matched.example',
  '4,UPPER.example',
  '',
  'garbage',
  '5,',
].join('\r\n')

test('keeps only the ranks of domains we have scanned', () => {
  const rows = matchTranco(CSV, new Set(['matched.example', 'www.matched.example', 'upper.example']))
  assert.deepEqual(rows, [
    { domain: 'matched.example', rank: 2 },
    { domain: 'www.matched.example', rank: 3 },
    { domain: 'upper.example', rank: 4 },
  ])
})

test('matching is exact: a known parent domain does not admit its subdomains', () => {
  const rows = matchTranco('1,www.example.com\n2,example.com\n3,api.example.com', new Set(['example.com']))
  assert.deepEqual(rows, [{ domain: 'example.com', rank: 2 }])
})

test('an empty CSV matches nothing', () => {
  assert.deepEqual(matchTranco('', new Set(['example.com'])), [])
})

test('a recent ingest skips the download', async () => {
  const db = await createTestDb()
  try {
    await setMeta(db, 'tranco_ingested_at', String(Date.now()))
    assert.deepEqual(await ingestTranco(db), { count: 0, skipped: true })
  }
  finally {
    await db.close()
  }
})

test('ranks are stored for the www-stripped form of a scanned domain', async () => {
  const db = await createTestDb()
  const originalFetch = globalThis.fetch
  try {
    await db.query(
      'INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals) VALUES ($1, 1, 1, 9, $2)',
      ['www.matched.example', '[]'],
    )
    const zip = zipSync({ 'top-1m.csv': strToU8('1,nothing.example\n2,matched.example\n3,www.matched.example') })
    globalThis.fetch = (async () => new Response(zip, { status: 200 })) as typeof fetch

    const result = await ingestTranco(db, { force: true })
    assert.deepEqual(result, { count: 2, skipped: false })
    const rows = await db.query<{ domain: string, rank: number }>('SELECT domain, rank FROM tranco_rank ORDER BY rank')
    assert.deepEqual(rows, [
      { domain: 'matched.example', rank: 2 },
      { domain: 'www.matched.example', rank: 3 },
    ])
  }
  finally {
    globalThis.fetch = originalFetch
    await db.close()
  }
})

test('a forced ingest ignores the freshness window', async () => {
  const db = await createTestDb()
  const originalFetch = globalThis.fetch
  let fetched = 0
  globalThis.fetch = (async () => {
    fetched++
    return new Response('not a zip', { status: 500 })
  }) as typeof fetch
  try {
    await setMeta(db, 'tranco_ingested_at', String(Date.now()))
    await assert.rejects(ingestTranco(db, { force: true }), /tranco returned 500/)
    assert.equal(fetched, 1)
  }
  finally {
    globalThis.fetch = originalFetch
    await db.close()
  }
})
