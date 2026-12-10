import { unzipSync } from 'fflate'
import { log } from '../log.ts'
import { getMeta, setMeta } from '../db/meta.ts'
import type { Db } from '../db/client.ts'

const TRANCO_URL = 'https://tranco-list.eu/top-1m.csv.zip'
const FETCH_TIMEOUT_MS = 60_000
const MAX_INT4 = 2_147_483_647
const VALID_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const INGESTED_AT_KEY = 'tranco_ingested_at'
/** Re-download only when this stale; the daemon calls in every 24h and restarts are cheap. */
const SKIP_IF_FRESHER_MS = 20 * 60 * 60 * 1000
const STAGING_TABLE = 'tranco_rank_staging'
/** Rows per staging insert. Each one travels as a single array parameter per column. */
const STAGE_CHUNK = 5000

export interface TrancoRow {
  domain: string
  rank: number
}

/**
 * Rows from a Tranco `rank,domain` CSV. Tranco aggregates Cisco Umbrella + Majestic +
 * Quantcast etc. into a single popularity ranking; the domain is lowercased and lines
 * without a usable rank or domain are dropped.
 */
export function* parseTrancoCsv(csv: string): Generator<TrancoRow> {
  let pos = 0
  while (pos < csv.length) {
    const newline = csv.indexOf('\n', pos)
    const line = (newline === -1 ? csv.slice(pos) : csv.slice(pos, newline)).trim()
    pos = newline === -1 ? csv.length : newline + 1
    if (!line) continue
    const comma = line.indexOf(',')
    if (comma === -1) continue
    const rank = Number(line.slice(0, comma))
    const domain = line.slice(comma + 1).toLowerCase().trim()
    if (!Number.isInteger(rank) || rank <= 0 || rank > MAX_INT4 || domain.length > 253 || !VALID_DOMAIN_RE.test(domain)) continue
    yield { domain, rank }
  }
}

async function stageChunk(tx: Db, rows: TrancoRow[]): Promise<void> {
  if (rows.length === 0) return
  await tx.query(`
    INSERT INTO ${STAGING_TABLE} (domain, rank)
    SELECT * FROM unnest($1::text[], $2::int[])
    ON CONFLICT DO NOTHING
  `, [rows.map(row => row.domain), rows.map(row => row.rank)])
}

/**
 * Replaces the `tranco_rank` contents with today's ranking of domains we've scanned.
 * Skipped when the previous run is less than 20 hours old unless forced.
 *
 * The CSV is staged into a temporary table and matched against `scans` in Postgres, so
 * the daemon never holds the domain list in memory. Both probes are primary-key lookups
 * on `scans`.
 */
export async function ingestTranco(db: Db, opts: { force?: boolean } = {}): Promise<{ count: number, skipped: boolean }> {
  const last = Number(await getMeta(db, INGESTED_AT_KEY) ?? 0)
  if (!opts.force && last > 0 && Date.now() - last < SKIP_IF_FRESHER_MS) {
    log.info(`[tranco] last ingested ${Math.round((Date.now() - last) / 3_600_000)}h ago; skipping`)
    return { count: 0, skipped: true }
  }

  log.info(`[tranco] downloading ${TRANCO_URL}`)
  const res = await fetch(TRANCO_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`tranco returned ${res.status}`)

  const archive = unzipSync(new Uint8Array(await res.arrayBuffer()))
  const csvBytes = Object.values(archive)[0]
  if (!csvBytes) throw new Error('tranco archive contained no file')

  const now = Date.now()
  const count = await db.transaction(async (tx) => {
    await tx.exec(`CREATE TEMP TABLE ${STAGING_TABLE} (domain text PRIMARY KEY, rank integer NOT NULL) ON COMMIT DROP`)

    let chunk: TrancoRow[] = []
    let staged = 0
    for (const row of parseTrancoCsv(new TextDecoder().decode(csvBytes))) {
      chunk.push(row)
      staged++
      if (chunk.length >= STAGE_CHUNK) {
        await stageChunk(tx, chunk)
        chunk = []
      }
    }
    if (staged === 0) throw new Error('tranco CSV contained no valid rows')
    await stageChunk(tx, chunk)

    await tx.exec('DELETE FROM tranco_rank')
    await tx.query(`
      INSERT INTO tranco_rank (domain, rank, updated_at)
      SELECT s.domain, s.rank, $1
      FROM ${STAGING_TABLE} s
      WHERE EXISTS (SELECT 1 FROM scans x WHERE x.domain = s.domain)
         OR EXISTS (SELECT 1 FROM scans x WHERE x.domain = 'www.' || s.domain)
    `, [now])
    const row = await tx.one<{ c: number }>('SELECT COUNT(*) AS c FROM tranco_rank')
    return row?.c ?? 0
  })
  await setMeta(db, INGESTED_AT_KEY, String(now))
  log.info(`[tranco] stored ranks for ${count.toLocaleString()} scanned domain(s)`)
  return { count, skipped: false }
}
