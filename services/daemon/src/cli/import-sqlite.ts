#!/usr/bin/env node
/**
 * One-shot copy of the pre-Postgres SQLite database into `DATABASE_URL`.
 *
 *   pnpm --filter @nuxt-fyi/daemon import-sqlite /path/to/nuxt-fyi.db [--cursor <time_us>]
 *
 * Migrations are applied first. Every table is copied in chunks with `ON CONFLICT DO
 * NOTHING`, so a re-run after a partial import only fills the gaps. `tranco_rank` is
 * skipped: it is re-ingested from the daily Tranco list.
 *
 * Per-table source and destination counts are printed. A destination shortfall exits
 * non-zero, except for `version_checks`, whose old table allowed duplicate
 * `(domain, checked_at)` rows that the new unique constraint refuses.
 *
 * `--cursor` stores a Jetstream resume point after the copy, so the daemon can replay the
 * firehose from the moment the SQLite file was stopped rather than starting blind.
 *
 * `--only` copies a subset of tables, for a quick second pass of
 * `notifications,reply_requests` from a fresh snapshot just before cutover.
 */
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { log } from '../log.ts'
import { openStore } from '../store.ts'
import { setMeta } from '../db/meta.ts'
import type { Db } from '../db/client.ts'

/** Rows per statement. The whole chunk travels as one array parameter per column. */
const INSERT_CHUNK = 5000
/** How often to report progress on the big tables. */
const PROGRESS_EVERY = 100_000

type Row = Record<string, unknown>
type ColumnType = 'text' | 'bigint' | 'integer' | 'double precision'

interface Column {
  name: string
  type: ColumnType
}

interface TableCopy {
  table: string
  columns: Column[]
  map?: (row: Row) => Row
}

function columns(spec: string): Column[] {
  return spec.split(',').map((part) => {
    const [name, ...type] = part.trim().split(/\s+/)
    return { name: name!, type: type.join(' ') as ColumnType }
  })
}

function pick(row: Row, columns: Column[]): Row {
  const out: Row = {}
  for (const column of columns) out[column.name] = row[column.name] ?? null
  return out
}

const SCAN_COLUMNS = columns(`
  domain text, scanned_at bigint, is_nuxt integer, nuxt_version text, confidence integer,
  signals text, final_url text, title text, og_image text, redirected_to text, error text,
  screenshot_key text, og_image_key text, nsfw_label text, nsfw_score double precision,
  nsfw_categories text, nsfw_classified_at bigint, outcome text, block_signal text,
  http_status integer, hosting_platform text, hosting_cdn text, alt_text text,
  capture_quality text, site_category text, vision_model text
`)

const VERSION_CHECK_COLUMNS = columns(`
  domain text, checked_at bigint, is_nuxt integer, nuxt_version text, outcome text,
  block_signal text, last_confirmed_at bigint, observations integer
`)

const COPIES: TableCopy[] = [
  { table: 'domains', columns: columns('domain text, first_seen_at bigint, last_seen_at bigint, seen_count integer') },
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
    columns: columns('domain text, channel text, claimed_at bigint, posted_at bigint'),
    map: row => ({
      domain: row.domain,
      channel: row.channel,
      claimed_at: row.posted_at,
      posted_at: row.posted_at,
    }),
  },
  {
    table: 'reply_requests',
    columns: columns('post_uri text, post_cid text, root_uri text, root_cid text, author_did text, domain text, requested_at bigint, replied_at bigint'),
  },
  {
    table: 'version_checks',
    columns: VERSION_CHECK_COLUMNS,
    map: row => ({
      ...pick(row, VERSION_CHECK_COLUMNS),
      observations: row.observations ?? 1,
    }),
  },
  { table: 'version_snapshots', columns: columns('taken_at bigint, label text, count integer') },
  { table: 'domain_events', columns: columns('domain text, at bigint, kind text, from_version text, to_version text') },
  { table: 'nuxt_versions', columns: columns('version text, updated_at bigint') },
]

export interface ImportReportRow {
  table: string
  source: number
  destination: number
}

async function insertChunk(db: Db, copy: TableCopy, rows: Row[]): Promise<void> {
  if (rows.length === 0) return
  const names = copy.columns.map(column => column.name).join(', ')
  const arrays = copy.columns.map((column, index) => `$${index + 1}::${column.type}[]`).join(', ')
  const params = copy.columns.map(column => rows.map(row => row[column.name] ?? null))
  await db.query(`
    INSERT INTO ${copy.table} (${names})
    SELECT * FROM unnest(${arrays})
    ON CONFLICT DO NOTHING
  `, params)
}

export interface ImportOptions {
  /** Jetstream cursor (microseconds) to store once the copy finishes. */
  cursor?: number
  /** Only copy these tables, for a top-up pass before cutover. */
  only?: string[]
}

/** Tables the import knows how to copy. */
export const IMPORTABLE_TABLES: string[] = COPIES.map(copy => copy.table)

export async function importSqlite(db: Db, sqlitePath: string, opts: ImportOptions = {}): Promise<ImportReportRow[]> {
  const unknown = (opts.only ?? []).filter(table => !IMPORTABLE_TABLES.includes(table))
  if (unknown.length > 0) throw new Error(`unknown table(s): ${unknown.join(', ')}`)
  const copies = opts.only === undefined ? COPIES : COPIES.filter(copy => opts.only!.includes(copy.table))
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true })
  const report: ImportReportRow[] = []
  try {
    for (const copy of copies) {
      let source = 0
      let chunk: Row[] = []
      for (const row of sqlite.prepare(`SELECT * FROM ${copy.table}`).iterate() as Iterable<Row>) {
        chunk.push(copy.map ? copy.map(row) : pick(row, copy.columns))
        source++
        if (chunk.length >= INSERT_CHUNK) {
          await insertChunk(db, copy, chunk)
          chunk = []
          if (source % PROGRESS_EVERY === 0) log.info(`[import] ${copy.table}: ${source} row(s) copied`)
        }
      }
      await insertChunk(db, copy, chunk)
      const destination = await db.one<{ c: number }>(`SELECT COUNT(*) AS c FROM ${copy.table}`)
      report.push({ table: copy.table, source, destination: destination?.c ?? 0 })
      log.info(`[import] ${copy.table}: ${source} row(s) read, ${destination?.c ?? 0} in destination`)
    }
    if (opts.cursor !== undefined) {
      await setMeta(db, 'jetstream_cursor', String(opts.cursor))
      log.info(`[import] jetstream cursor set to ${opts.cursor}`)
    }
  }
  finally {
    sqlite.close()
  }
  return report
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      cursor: { type: 'string' },
      only: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
    strict: true,
  })

  const sqlitePath = positionals[0]
  if (values.help || !sqlitePath) {
    process.stderr.write(`usage: import-sqlite <path-to-nuxt-fyi.db> [--cursor <time_us>] [--only <table,...>]\n\n`)
    process.stderr.write(`tables: ${IMPORTABLE_TABLES.join(', ')}\n`)
    process.exit(values.help ? 0 : 2)
  }

  let cursor: number | undefined
  if (values.cursor !== undefined) {
    cursor = Number(values.cursor)
    if (!Number.isSafeInteger(cursor) || cursor <= 0) {
      process.stderr.write('--cursor must be a positive integer (Jetstream time_us)\n')
      process.exit(2)
    }
  }

  let only: string[] | undefined
  if (values.only !== undefined) {
    only = values.only.split(',').map(table => table.trim()).filter(Boolean)
    const unknown = only.filter(table => !IMPORTABLE_TABLES.includes(table))
    if (only.length === 0 || unknown.length > 0) {
      process.stderr.write(`--only must list known tables (${IMPORTABLE_TABLES.join(', ')})\n`)
      process.exit(2)
    }
  }

  const db = await openStore()
  try {
    const report = await importSqlite(db, sqlitePath, {
      ...(cursor === undefined ? {} : { cursor }),
      ...(only === undefined ? {} : { only }),
    })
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
