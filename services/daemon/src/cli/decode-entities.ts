#!/usr/bin/env node
/**
 * Rewrites `scans.title` and `scans.og_image` wherever they contain an HTML character
 * reference. Each value gets one decode pass, so re-running is a no-op apart from values
 * that were double-encoded at the source.
 *
 * Run:
 *   pnpm --filter @nuxt-fyi/daemon decode-entities
 *
 * Flags:
 *   --dry-run   report the rows that would change without writing
 *   --limit=N   only process the first N candidate rows
 */
import { parseArgs } from 'node:util'
import { log } from '../log.ts'
import { decodeEntities } from '../scan/entities.ts'
import { openStore } from '../store.ts'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'dry-run': { type: 'boolean', default: false },
    'limit': { type: 'string' },
  },
  strict: true,
})

const DRY_RUN = !!values['dry-run']
const LIMIT = values.limit ? Math.max(1, Number(values.limit)) : null

interface MetadataRow {
  domain: string
  title: string | null
  og_image: string | null
}

const db = await openStore()

const rows = await db.query<MetadataRow>(`
  SELECT domain, title, og_image
  FROM scans
  WHERE title LIKE '%&%' OR og_image LIKE '%&%'
  ORDER BY domain
  ${LIMIT ? 'LIMIT $1' : ''}
`, LIMIT ? [LIMIT] : [])

let changed = 0
for (const row of rows) {
  const title = row.title === null ? null : decodeEntities(row.title)
  const ogImage = row.og_image === null ? null : decodeEntities(row.og_image)
  if (title === row.title && ogImage === row.og_image) continue
  changed++
  if (DRY_RUN) {
    log.info(`[decode-entities] would update ${row.domain}: ${title ?? '-'} | ${ogImage ?? '-'}`)
    continue
  }
  await db.query('UPDATE scans SET title = $2, og_image = $3 WHERE domain = $1', [row.domain, title, ogImage])
}

await db.close()

process.stdout.write(`${JSON.stringify({ candidates: rows.length, changed, dryRun: DRY_RUN }, null, 2)}\n`)
