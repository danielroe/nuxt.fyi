#!/usr/bin/env node
/**
 * Reads the Nuxt modules of confirmed hits scanned before module detection existed. Each
 * row's page is fetched and only `modules` is written; a page that is walled or fails is
 * left for a later run.
 *
 * By default only rows whose modules were never read are processed. Rows are visited in
 * domain order, so `--after` resumes an interrupted run.
 *
 * Run:
 *   pnpm --filter @nuxt-fyi/daemon backfill-modules
 *
 * Flags:
 *   --concurrency=N   parallel rows (default 8, each is one HTML fetch)
 *   --limit=N         only process the first N candidate rows
 *   --after=DOMAIN    skip rows up to and including DOMAIN
 *   --all             re-read every confirmed hit, whatever it has stored
 *   --dry-run         report what would change without writing
 */
import { parseArgs } from 'node:util'
import { parse as parseHost } from 'tldts'
import { log } from '../log.ts'
import { scanHtml } from '../scan/html.ts'
import { detectModules } from '../scan/modules.ts'
import { listModuleBackfillRows, openStore, recordModules } from '../store.ts'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'concurrency': { type: 'string', default: '8' },
    'limit': { type: 'string' },
    'after': { type: 'string' },
    'all': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
  strict: true,
})

const CONCURRENCY = Math.max(1, Number(values.concurrency) || 8)
const LIMIT = values.limit ? Number(values.limit) : null
const AFTER = values.after ?? null
const ALL = !!values.all
const DRY_RUN = !!values['dry-run']

if (LIMIT !== null && !(Number.isInteger(LIMIT) && LIMIT > 0)) {
  process.stderr.write(`[backfill-modules] --limit must be a positive integer, got ${values.limit}\n`)
  process.exit(1)
}

const db = await openStore()

const rows = await listModuleBackfillRows({ all: ALL, after: AFTER, limit: LIMIT })

log.info(`[backfill-modules] ${rows.length} row(s) to process (concurrency=${CONCURRENCY}${ALL ? ', all' : ''}${AFTER ? `, after ${AFTER}` : ''}${DRY_RUN ? ', dry-run' : ''})`)

let done = 0
const finished: boolean[] = rows.map(() => false)
let resumeIndex = -1
let written = 0
let skipped = 0
let failures = 0
const counts = new Map<string, number>()

async function processRow(index: number): Promise<void> {
  const row = rows[index]!
  try {
    const page = await scanHtml(row.final_url || `https://${row.domain}/`)
    if (page.blockSignal || page.status >= 400) {
      log.debug(`[backfill-modules] ${row.domain} unreadable (status=${page.status}${page.blockSignal ? `, ${page.blockSignal}` : ''})`)
      failures++
      return
    }
    // A site that now redirects elsewhere would record the destination's modules.
    const destination = parseHost(new URL(page.finalUrl).hostname).domain
    if (destination && destination !== (parseHost(row.domain).domain || row.domain)) {
      log.debug(`[backfill-modules] ${row.domain} redirects to ${destination}, skipping`)
      skipped++
      return
    }
    const modules = detectModules(page.html)
    for (const name of modules) counts.set(name, (counts.get(name) ?? 0) + 1)
    if (DRY_RUN) {
      log.info(`[backfill-modules] ${row.domain}: ${modules.join(', ') || 'none'}`)
      return
    }
    // A scan since the row was listed may have downgraded it, which is not ours to undo.
    if (await recordModules(row.domain, modules)) written++
    else skipped++
  }
  catch (err) {
    log.debug(`[backfill-modules] ${row.domain} fetch failed: ${(err as Error).message}`)
    failures++
  }
  finally {
    done++
    finished[index] = true
    while (finished[resumeIndex + 1]) resumeIndex++
    if (done % 100 === 0 || done === rows.length) {
      const resume = resumeIndex >= 0 ? `, resume with --after=${rows[resumeIndex]!.domain}` : ''
      log.info(`[backfill-modules] ${done}/${rows.length} processed (written=${written} skipped=${skipped} failures=${failures}${resume})`)
    }
  }
}

let next = 0
const workers: Promise<void>[] = []
for (let i = 0; i < CONCURRENCY; i++) {
  workers.push((async () => {
    while (next < rows.length) await processRow(next++)
  })())
}
await Promise.all(workers)

await db.close()

const breakdown = [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name}=${count}`).join(' ')
log.info(`[backfill-modules] done. written=${written} skipped=${skipped} failures=${failures}${breakdown ? ` (${breakdown})` : ''}`)
