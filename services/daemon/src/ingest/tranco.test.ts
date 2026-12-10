import { test } from 'node:test'
import assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'
import { createTestDb } from '../db/test-db.ts'
import { setMeta } from '../db/meta.ts'
import { ingestTranco, parseTrancoCsv } from './tranco.ts'
import type { Db } from '../db/client.ts'

const CSV = '1,nothing.example\n2,matched.example\n3,www.matched.example\n4,UPPER.example\n\ngarbage\n5,'

async function seedScans(db: Db, domains: string[]): Promise<void> {
  for (const domain of domains) {
    await db.query(
      'INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals) VALUES ($1, 1, 0, 0, $2)',
      [domain, '[]'],
    )
  }
}

async function ingestCsv(db: Db, csv: string): Promise<{ count: number, skipped: boolean }> {
  const originalFetch = globalThis.fetch
  const archive = zipSync({ 'top-1m.csv': strToU8(csv) })
  globalThis.fetch = async () => new Response(archive, { status: 200 })
  try {
    return await ingestTranco(db, { force: true })
  }
  finally {
    globalThis.fetch = originalFetch
  }
}

test('parsing keeps usable rows and lowercases the domain', () => {
  assert.deepEqual([...parseTrancoCsv(CSV)], [
    { domain: 'nothing.example', rank: 1 },
    { domain: 'matched.example', rank: 2 },
    { domain: 'www.matched.example', rank: 3 },
    { domain: 'upper.example', rank: 4 },
  ])
})

test('parsing handles CRLF line endings and an empty input', () => {
  assert.deepEqual([...parseTrancoCsv('1,a.example\r\n2,b.example\r\n')], [
    { domain: 'a.example', rank: 1 },
    { domain: 'b.example', rank: 2 },
  ])
  assert.deepEqual([...parseTrancoCsv('')], [])
})

test('only domains we have scanned end up in tranco_rank', async () => {
  const db = await createTestDb()
  try {
    await seedScans(db, ['matched.example', 'www.matched.example', 'upper.example'])
    const result = await ingestCsv(db, CSV)
    assert.deepEqual(result, { count: 3, skipped: false })
    const rows = await db.query<{ domain: string, rank: number }>('SELECT domain, rank FROM tranco_rank ORDER BY rank')
    assert.deepEqual(rows, [
      { domain: 'matched.example', rank: 2 },
      { domain: 'www.matched.example', rank: 3 },
      { domain: 'upper.example', rank: 4 },
    ])
  }
  finally {
    await db.close()
  }
})

test('a Tranco domain only matches the scans domain itself or its www form', async () => {
  const db = await createTestDb()
  try {
    await seedScans(db, ['example.com'])
    await ingestCsv(db, '1,www.example.com\n2,example.com\n3,api.example.com')
    const rows = await db.query<{ domain: string }>('SELECT domain FROM tranco_rank')
    assert.deepEqual(rows, [{ domain: 'example.com' }])
  }
  finally {
    await db.close()
  }
})

test('a www-prefixed scan is matched by the bare Tranco domain', async () => {
  const db = await createTestDb()
  try {
    await seedScans(db, ['www.matched.example'])
    await ingestCsv(db, '7,matched.example')
    const rows = await db.query<{ domain: string, rank: number }>('SELECT domain, rank FROM tranco_rank')
    assert.deepEqual(rows, [{ domain: 'matched.example', rank: 7 }])
  }
  finally {
    await db.close()
  }
})

test('a repeated Tranco domain keeps the first rank', async () => {
  const db = await createTestDb()
  try {
    await seedScans(db, ['dup.example'])
    await ingestCsv(db, '2,dup.example\n9,dup.example')
    const rows = await db.query<{ domain: string, rank: number }>('SELECT domain, rank FROM tranco_rank')
    assert.deepEqual(rows, [{ domain: 'dup.example', rank: 2 }])
  }
  finally {
    await db.close()
  }
})

test('an ingest replaces the previous ranks wholesale', async () => {
  const db = await createTestDb()
  try {
    await seedScans(db, ['old.example', 'new.example'])
    await ingestCsv(db, '1,old.example')
    await ingestCsv(db, '1,new.example')
    const rows = await db.query<{ domain: string }>('SELECT domain FROM tranco_rank')
    assert.deepEqual(rows, [{ domain: 'new.example' }])
  }
  finally {
    await db.close()
  }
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

test('a forced ingest ignores the freshness window', async () => {
  const db = await createTestDb()
  const originalFetch = globalThis.fetch
  let fetched = 0
  globalThis.fetch = async () => {
    fetched++
    return new Response('not a zip', { status: 500 })
  }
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

test('parsing drops non-integer, non-positive, int4-overflow ranks and invalid domains', () => {
  const overlongLabel = `${'a'.repeat(64)}.example`
  const bad = `0,zero.example\n-1,neg.example\n1.5,float.example\n3000000000,big.example\n1,not a domain\n1,${overlongLabel}\n2,good.example`
  assert.deepEqual([...parseTrancoCsv(bad)], [{ domain: 'good.example', rank: 2 }])
})

test('an empty or unusable CSV leaves existing tranco ranks intact', async () => {
  const db = await createTestDb()
  try {
    await seedScans(db, ['keep.example'])
    await ingestCsv(db, '1,keep.example')
    await assert.rejects(ingestCsv(db, `garbage\n0,bad.example\n1,not a domain\n1,${'a'.repeat(64)}.example`), /no valid rows/)
    const rows = await db.query<{ domain: string, rank: number }>('SELECT domain, rank FROM tranco_rank')
    assert.deepEqual(rows, [{ domain: 'keep.example', rank: 1 }])
  }
  finally {
    await db.close()
  }
})
