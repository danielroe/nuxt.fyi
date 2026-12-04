import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDb } from '../db/test-db.ts'
import { getMeta } from '../db/meta.ts'
import { importSqlite } from './import-sqlite.ts'

/** The SQLite schema as it stood before the move to Postgres. */
const LEGACY_SCHEMA = `
  CREATE TABLE domains (
    domain TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE scans (
    domain TEXT PRIMARY KEY, scanned_at INTEGER NOT NULL, is_nuxt INTEGER NOT NULL, nuxt_version TEXT,
    confidence INTEGER NOT NULL, signals TEXT NOT NULL, final_url TEXT, title TEXT, screenshot_path TEXT,
    og_image TEXT, redirected_to TEXT, error TEXT, screenshot_key TEXT, og_image_key TEXT, nsfw_label TEXT,
    nsfw_score REAL, nsfw_categories TEXT, nsfw_classified_at INTEGER, outcome TEXT, block_signal TEXT,
    http_status INTEGER, hosting_platform TEXT, hosting_cdn TEXT
  );
  CREATE TABLE notifications (
    domain TEXT NOT NULL, channel TEXT NOT NULL, posted_at INTEGER NOT NULL, PRIMARY KEY (domain, channel)
  );
  CREATE TABLE reply_requests (
    post_uri TEXT NOT NULL, post_cid TEXT NOT NULL, root_uri TEXT NOT NULL, root_cid TEXT NOT NULL,
    author_did TEXT NOT NULL, domain TEXT NOT NULL, requested_at INTEGER NOT NULL, replied_at INTEGER,
    PRIMARY KEY (post_uri, domain)
  );
  CREATE TABLE version_checks (
    domain TEXT NOT NULL, checked_at INTEGER NOT NULL, is_nuxt INTEGER NOT NULL, nuxt_version TEXT,
    outcome TEXT NOT NULL, block_signal TEXT, last_confirmed_at INTEGER,
    observations INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE version_snapshots (
    taken_at INTEGER NOT NULL, label TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (taken_at, label)
  );
  CREATE TABLE domain_events (
    domain TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, from_version TEXT, to_version TEXT,
    PRIMARY KEY (domain, at, kind)
  );
  CREATE TABLE nuxt_versions (version TEXT PRIMARY KEY, updated_at INTEGER NOT NULL);
`

function buildLegacyDb(path: string): void {
  const db = new DatabaseSync(path)
  db.exec(LEGACY_SCHEMA)
  db.exec(`
    INSERT INTO domains VALUES ('one.example', 1, 2, 3);
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, screenshot_path, outcome, error)
      VALUES ('no-error.example', 10, 0, 0, '[]', '/shots/no-error.jpg', NULL, NULL);
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, error)
      VALUES ('capture-error.example', 11, 1, 7, '[{"name":"html-nuxt"}]', NULL, 'screenshot: timed out');
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, error)
      VALUES ('hard-error.example', 12, 0, 0, '[]', NULL, 'ECONNREFUSED');
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, block_signal)
      VALUES ('blocked.example', 13, 0, 0, '[]', 'blocked', 'datadome');
    INSERT INTO notifications VALUES ('one.example', 'discord', 12345);
    INSERT INTO reply_requests VALUES ('at://post/1', 'cid1', 'at://root/1', 'cid1', 'did:plc:user', 'one.example', 999, NULL);
    INSERT INTO version_checks (domain, checked_at, is_nuxt, nuxt_version, outcome, block_signal)
      VALUES ('one.example', 100, 1, '4.0.0', 'ok', NULL);
    INSERT INTO version_checks (domain, checked_at, is_nuxt, nuxt_version, outcome, block_signal)
      VALUES ('one.example', 100, 1, '4.0.0', 'ok', NULL);
    INSERT INTO version_snapshots VALUES (1000, '4.0.0', 1);
    INSERT INTO domain_events VALUES ('one.example', 100, 'adopted', NULL, '4.0.0');
    INSERT INTO nuxt_versions VALUES ('4.0.0', 100);
  `)
  db.close()
}

async function withLegacyDb(fn: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'import-sqlite-'))
  try {
    const path = join(dir, 'nuxt-fyi.db')
    buildLegacyDb(path)
    await fn(path)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('copies every table, filling outcomes and dropping screenshot_path', async () => {
  await withLegacyDb(async (path) => {
    const db = await createTestDb()
    try {
      const report = await importSqlite(db, path)

      const outcomes = await db.query<{ domain: string, outcome: string | null, block_signal: string | null, screenshot_key: string | null }>(
        'SELECT domain, outcome, block_signal, screenshot_key FROM scans ORDER BY domain',
      )
      assert.deepEqual(outcomes, [
        { domain: 'blocked.example', outcome: 'blocked', block_signal: 'datadome', screenshot_key: null },
        { domain: 'capture-error.example', outcome: 'ok', block_signal: null, screenshot_key: null },
        { domain: 'hard-error.example', outcome: 'error', block_signal: null, screenshot_key: null },
        { domain: 'no-error.example', outcome: 'ok', block_signal: null, screenshot_key: null },
      ])

      const domain = await db.one<{ seen_count: number }>(
        'SELECT seen_count FROM domains WHERE domain = $1',
        ['one.example'],
      )
      assert.equal(domain!.seen_count, 3)

      const notification = await db.one<{ claimed_at: number, posted_at: number }>(
        'SELECT claimed_at, posted_at FROM notifications WHERE domain = $1',
        ['one.example'],
      )
      assert.deepEqual(notification, { claimed_at: 12345, posted_at: 12345 })

      const check = await db.one<{ observations: number, last_confirmed_at: number | null }>(
        'SELECT observations, last_confirmed_at FROM version_checks WHERE domain = $1',
        ['one.example'],
      )
      assert.deepEqual(check, { observations: 1, last_confirmed_at: null })

      const versionChecks = report.find(row => row.table === 'version_checks')
      assert.deepEqual(versionChecks, { table: 'version_checks', source: 2, destination: 1 })

      for (const row of report) {
        if (row.table === 'version_checks') continue
        assert.equal(row.destination, row.source, `${row.table} should be fully copied`)
      }
      assert.equal(report.find(row => row.table === 'scans')!.source, 4)
    }
    finally {
      await db.close()
    }
  })
})

test('a second import fills a gap without duplicating rows', async () => {
  await withLegacyDb(async (path) => {
    const db = await createTestDb()
    try {
      await importSqlite(db, path)
      await db.query('DELETE FROM scans WHERE domain = $1', ['blocked.example'])
      await db.query('DELETE FROM domains')

      const second = await importSqlite(db, path)
      for (const row of second) {
        assert.equal(row.destination, row.table === 'version_checks' ? 1 : row.source, `${row.table} on re-run`)
      }
      const restored = await db.query<{ domain: string }>('SELECT domain FROM scans ORDER BY domain')
      assert.deepEqual(restored.map(row => row.domain), [
        'blocked.example',
        'capture-error.example',
        'hard-error.example',
        'no-error.example',
      ])
    }
    finally {
      await db.close()
    }
  })
})

test('the only option copies just the named tables and is safe to re-run', async () => {
  await withLegacyDb(async (path) => {
    const db = await createTestDb()
    try {
      const first = await importSqlite(db, path, { only: ['notifications', 'reply_requests'] })
      assert.deepEqual(first.map(row => row.table), ['notifications', 'reply_requests'])
      assert.ok(first.every(row => row.destination === row.source))

      const second = await importSqlite(db, path, { only: ['notifications', 'reply_requests'] })
      assert.deepEqual(second.map(row => row.destination), first.map(row => row.destination))

      const domains = await db.one<{ c: number }>('SELECT COUNT(*) AS c FROM domains')
      assert.equal(domains!.c, 0)
      const notifications = await db.one<{ c: number }>('SELECT COUNT(*) AS c FROM notifications')
      assert.equal(notifications!.c, 1)
    }
    finally {
      await db.close()
    }
  })
})

test('an unknown table name is rejected', async () => {
  await withLegacyDb(async (path) => {
    const db = await createTestDb()
    try {
      await assert.rejects(importSqlite(db, path, { only: ['domains', 'tranco_rank'] }), /unknown table\(s\): tranco_rank/)
    }
    finally {
      await db.close()
    }
  })
})

test('the cursor option records the jetstream resume point after the copy', async () => {
  await withLegacyDb(async (path) => {
    const db = await createTestDb()
    try {
      await importSqlite(db, path, { cursor: 1_760_000_000_000_000 })
      assert.equal(await getMeta(db, 'jetstream_cursor'), '1760000000000000')
    }
    finally {
      await db.close()
    }
  })
})

test('without a cursor the resume point is left untouched', async () => {
  await withLegacyDb(async (path) => {
    const db = await createTestDb()
    try {
      await importSqlite(db, path)
      assert.equal(await getMeta(db, 'jetstream_cursor'), null)
    }
    finally {
      await db.close()
    }
  })
})

test('a table longer than one chunk is copied exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'import-chunks-'))
  try {
    const path = join(dir, 'many.db')
    const sqlite = new DatabaseSync(path)
    sqlite.exec(LEGACY_SCHEMA)
    const insert = sqlite.prepare('INSERT INTO domains (domain, first_seen_at, last_seen_at) VALUES (?, ?, ?)')
    sqlite.exec('BEGIN')
    for (let i = 0; i < 5001; i++) insert.run(`d${i}.example`, i, i)
    sqlite.exec('COMMIT')
    sqlite.close()

    const db = await createTestDb()
    try {
      const report = await importSqlite(db, path)
      assert.deepEqual(report.find(row => row.table === 'domains'), {
        table: 'domains',
        source: 5001,
        destination: 5001,
      })
      const count = await db.one<{ c: number }>('SELECT COUNT(*) AS c FROM domains')
      assert.equal(count!.c, 5001)
    }
    finally {
      await db.close()
    }
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
