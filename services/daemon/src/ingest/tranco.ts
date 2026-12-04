import { unzipSync } from 'fflate'
import { log } from '../log.ts'
import { getMeta, setMeta } from '../db/meta.ts'
import type { Db } from '../db/client.ts'

const TRANCO_URL = 'https://tranco-list.eu/top-1m.csv.zip'
const INGESTED_AT_KEY = 'tranco_ingested_at'
/** Re-download only when this stale; the daemon calls in every 24h and restarts are cheap. */
const SKIP_IF_FRESHER_MS = 20 * 60 * 60 * 1000
const INSERT_CHUNK = 5000

export interface TrancoRow {
  domain: string
  rank: number
}

/**
 * Rows from a Tranco `rank,domain` CSV that are in `known`. Tranco aggregates Cisco
 * Umbrella + Majestic + Quantcast etc. into a single popularity ranking; we only keep
 * the entries we have a scan for, since those are the only ones we ever render.
 */
export function matchTranco(csv: string, known: Set<string>): TrancoRow[] {
  const rows: TrancoRow[] = []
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
    if (!Number.isFinite(rank) || !domain) continue
    if (!known.has(domain)) continue
    rows.push({ domain, rank })
  }
  return rows
}

/** Scanned domains, plus each one's `www.`-stripped form (Tranco lists the bare host). */
async function scannedDomains(db: Db): Promise<Set<string>> {
  const known = new Set<string>()
  for (const row of await db.query<{ domain: string }>('SELECT domain FROM scans')) {
    known.add(row.domain)
    known.add(row.domain.replace(/^www\./, ''))
  }
  return known
}

/**
 * Replaces the `tranco_rank` contents with today's ranking of domains we've scanned.
 * Skipped when the previous run is less than 20 hours old unless forced.
 */
export async function ingestTranco(db: Db, opts: { force?: boolean } = {}): Promise<{ count: number, skipped: boolean }> {
  const last = Number(await getMeta(db, INGESTED_AT_KEY) ?? 0)
  if (!opts.force && last > 0 && Date.now() - last < SKIP_IF_FRESHER_MS) {
    log.info(`[tranco] last ingested ${Math.round((Date.now() - last) / 3_600_000)}h ago; skipping`)
    return { count: 0, skipped: true }
  }

  log.info(`[tranco] downloading ${TRANCO_URL}`)
  const res = await fetch(TRANCO_URL)
  if (!res.ok) throw new Error(`tranco returned ${res.status}`)

  const archive = unzipSync(new Uint8Array(await res.arrayBuffer()))
  const csvBytes = Object.values(archive)[0]
  if (!csvBytes) throw new Error('tranco archive contained no file')

  const rows = matchTranco(new TextDecoder().decode(csvBytes), await scannedDomains(db))
  const now = Date.now()
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM tranco_rank')
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const chunk = rows.slice(i, i + INSERT_CHUNK)
      await tx.query(`
        INSERT INTO tranco_rank (domain, rank, updated_at)
        SELECT * FROM unnest($1::text[], $2::int[], $3::bigint[])
        ON CONFLICT DO NOTHING
      `, [chunk.map(row => row.domain), chunk.map(row => row.rank), chunk.map(() => now)])
    }
  })
  await setMeta(db, INGESTED_AT_KEY, String(now))
  log.info(`[tranco] stored ranks for ${rows.length.toLocaleString()} scanned domain(s)`)
  return { count: rows.length, skipped: false }
}
