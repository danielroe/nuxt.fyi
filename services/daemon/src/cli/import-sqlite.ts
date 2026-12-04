#!/usr/bin/env node
/**
 * One-shot copy of the pre-Postgres SQLite database into `DATABASE_URL`.
 *
 *   pnpm --filter @nuxt-fyi/daemon import-sqlite /path/to/nuxt-fyi.db
 *
 * Migrations are applied first. Every table is copied in chunks with
 * `ON CONFLICT DO NOTHING`, so a re-run after a partial import only fills the gaps.
 * `tranco_rank` is skipped: it is re-ingested from the daily Tranco list.
 *
 * Per-table source and destination counts are printed. A destination shortfall exits
 * non-zero, except for `version_checks`, whose old table allowed duplicate
 * `(domain, checked_at)` rows that the new unique constraint refuses.
 */
import { DatabaseSync } from 'node:sqlite'
import { log } from '../log.ts'
import { openStore } from '../store.ts'
import type { Db } from '../db/client.ts'

const INSERT_CHUNK = 200

type Row = Record<string, unknown>

interface TableCopy {
  table: string
  columns: string[]
  map?: (row: Row) => Row
}

function pick(row: Row, columns: string[]): Row {
  const out: Row = {}
  for (const column of columns) out[column] = row[column] ?? null
  return out
}

const SCAN_COLUMNS = [
  'domain',
  'scanned_at',
  'is_nuxt',
  'nuxt_version',
  'confidence',
  'signals',
  'final_url',
  'title',
  'og_image',
  'redirected_to',
  'error',
  'screenshot_key',
  'og_image_key',
  'nsfw_label',
  'nsfw_score',
  'nsfw_categories',
  'nsfw_classified_at',
  'outcome',
  'block_signal',
  'http_status',
  'hosting_platform',
  'hosting_cdn',
  'alt_text',
  'capture_quality',
  'site_category',
  'vision_model',
]

const COPIES: TableCopy[] = [
  { table: 'domains', columns: ['domain', 'first_seen_at', 'last_seen_at', 'seen_count'] },
  {
    table: 'scans',
    columns: SCAN_COLUMNS,
    map: row => ({
      ...pick(row, SCAN_COLUMNS),
      outcome: row.outcome ?? (typeof row.error === 'string' && !row.error.startsWith('screenshot:') ? 'error' : 'ok'),
    }),
  },
  {
    table: 'notifications',
    columns: ['domain', 'channel', 'claimed_at', 'posted_at'],
    map: row => ({
      domain: row.domain,
      channel: row.channel,
      claimed_at: row.posted_at,
      posted_at: row.posted_at,
    }),
  },
  {
    table: 'reply_requests',
    columns: ['post_uri', 'post_cid', 'root_uri', 'root_cid', 'author_did', 'domain', 'requested_at', 'replied_at'],
  },
  {
    table: 'version_checks',
    columns: ['domain', 'checked_at', 'is_nuxt', 'nuxt_version', 'outcome', 'block_signal', 'last_confirmed_at', 'observations'],
    map: row => ({
      ...pick(row, ['domain', 'checked_at', 'is_nuxt', 'nuxt_version', 'outcome', 'block_signal', 'last_confirmed_at']),
      observations: row.observations ?? 1,
    }),
  },
  { table: 'version_snapshots', columns: ['taken_at', 'label', 'count'] },
  { table: 'domain_events', columns: ['domain', 'at', 'kind', 'from_version', 'to_version'] },
  { table: 'nuxt_versions', columns: ['version', 'updated_at'] },
]

export interface ImportReportRow {
  table: string
  source: number
  destination: number
}

async function insertChunk(db: Db, table: string, columns: string[], rows: Row[]): Promise<void> {
  if (rows.length === 0) return
  const params: unknown[] = []
  const tuples = rows.map((row) => {
    const placeholders = columns.map((column) => {
      params.push(row[column] ?? null)
      return `$${params.length}`
    })
    return `(${placeholders.join(', ')})`
  })
  await db.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
    params,
  )
}

export async function importSqlite(db: Db, sqlitePath: string): Promise<ImportReportRow[]> {
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true })
  const report: ImportReportRow[] = []
  try {
    for (const copy of COPIES) {
      const statement = sqlite.prepare(`SELECT * FROM ${copy.table}`)
      let source = 0
      let chunk: Row[] = []
      for (const row of statement.iterate() as Iterable<Row>) {
        chunk.push(copy.map ? copy.map(row) : pick(row, copy.columns))
        source++
        if (chunk.length >= INSERT_CHUNK) {
          await insertChunk(db, copy.table, copy.columns, chunk)
          chunk = []
        }
      }
      await insertChunk(db, copy.table, copy.columns, chunk)
      const destination = await db.one<{ c: number }>(`SELECT COUNT(*) AS c FROM ${copy.table}`)
      report.push({ table: copy.table, source, destination: destination?.c ?? 0 })
      log.info(`[import] ${copy.table}: ${source} row(s) read, ${destination?.c ?? 0} in destination`)
    }
  }
  finally {
    sqlite.close()
  }
  return report
}

async function main(): Promise<void> {
  const sqlitePath = process.argv[2]
  if (!sqlitePath) {
    process.stderr.write('usage: import-sqlite <path-to-nuxt-fyi.db>\n')
    process.exit(2)
  }

  const db = await openStore()
  try {
    const report = await importSqlite(db, sqlitePath)
    let shortfall = false
    for (const row of report) {
      const missing = row.source - row.destination
      const note = missing === 0
        ? ''
        : row.table === 'version_checks'
          ? `  (${missing} duplicate observation(s) dropped)`
          : `  MISSING ${missing}`
      if (missing > 0 && row.table !== 'version_checks') shortfall = true
      process.stdout.write(`${row.table.padEnd(18)} source=${row.source} destination=${row.destination}${note}\n`)
    }
    if (shortfall) {
      process.stderr.write('[import] at least one table has fewer rows than its source\n')
      process.exitCode = 1
    }
  }
  finally {
    await db.close()
  }
}

if (import.meta.main) await main()
