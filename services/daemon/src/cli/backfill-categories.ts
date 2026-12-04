#!/usr/bin/env node
/**
 * Re-categorises Nuxt-confirmed rows through the scanner's /classify endpoint. Each row's
 * live page is fetched for its title, descriptions and body text, which go to the model
 * with the stored screenshot (or og:image). Only `site_category` is written: safety, alt
 * text and capture quality are left as they are.
 *
 * By default only rows whose category is missing, `other`, or outside the current list are
 * processed. Rows are visited in domain order, so `--after` resumes an interrupted run.
 *
 * Run:
 *   SCANNER_URL=... SCANNER_TOKEN=... IMAGEKIT_URL_ENDPOINT=... \
 *     pnpm --filter @nuxt-fyi/daemon backfill-categories
 *
 * Flags:
 *   --concurrency=N   parallel rows (default 2, scanner has its own gate)
 *   --limit=N         only process the first N candidate rows
 *   --after=DOMAIN    skip rows up to and including DOMAIN
 *   --all             re-process every row with an image, whatever its category
 *   --dry-run         report what would be classified without calling the scanner
 */
import { parseArgs } from 'node:util'
import { isSiteCategory } from '../categories.ts'
import { config } from '../config.ts'
import { log } from '../log.ts'
import { scanHtml } from '../scan/html.ts'
import { pageTextFromHtml } from '../scan/page-text.ts'
import type { VisionResult } from '../scan/remote.ts'
import { listCategoryBackfillRows, openStore, recordSiteCategory, type CategoryBackfillRow } from '../store.ts'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'concurrency': { type: 'string', default: '2' },
    'limit': { type: 'string' },
    'after': { type: 'string' },
    'all': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
  strict: true,
})

const CONCURRENCY = Math.max(1, Number(values.concurrency) || 2)
const LIMIT = values.limit ? Math.max(1, Number(values.limit)) : null
const AFTER = values.after ?? null
const ALL = !!values.all
const DRY_RUN = !!values['dry-run']

const scannerUrl = config.scanner.url.replace(/\/$/, '')
const scannerToken = config.scanner.token
const imagekitEndpoint = config.imagekit.urlEndpoint.replace(/\/$/, '')

if (!DRY_RUN && (!scannerUrl || !scannerToken)) {
  process.stderr.write('[backfill-categories] SCANNER_URL and SCANNER_TOKEN are required (or pass --dry-run)\n')
  process.exit(1)
}

interface ClassifyResponse {
  vision?: VisionResult | null
  error?: string | null
}

const db = await openStore()

const rows = await listCategoryBackfillRows({ all: ALL, after: AFTER, limit: LIMIT })

log.info(`[backfill-categories] ${rows.length} row(s) to process (concurrency=${CONCURRENCY}${ALL ? ', all' : ''}${AFTER ? `, after ${AFTER}` : ''}${DRY_RUN ? ', dry-run' : ''})`)

function classifyTarget(row: CategoryBackfillRow): { url: string, kind: 'screenshot' | 'og-image' } | null {
  if (row.screenshot_key && imagekitEndpoint) return { url: `${imagekitEndpoint}${row.screenshot_key}`, kind: 'screenshot' }
  if (row.og_image_key && imagekitEndpoint) return { url: `${imagekitEndpoint}${row.og_image_key}`, kind: 'og-image' }
  if (row.og_image) return { url: row.og_image, kind: 'og-image' }
  return null
}

async function readPageText(pageUrl: string, row: CategoryBackfillRow): Promise<string> {
  try {
    const page = await scanHtml(pageUrl)
    if (!page.blockSignal && page.status < 400) {
      const text = pageTextFromHtml(page.html)
      if (text) return text
    }
  }
  catch (err) {
    log.debug(`[backfill-categories] ${row.domain} page fetch failed: ${(err as Error).message}`)
  }
  return row.title ? `Title: ${row.title}` : ''
}

let done = 0
const finished: boolean[] = rows.map(() => false)
let resumeIndex = -1
let changed = 0
let unchanged = 0
let failures = 0
const counts = new Map<string, number>()

async function processRow(index: number): Promise<void> {
  const row = rows[index]!
  try {
    const target = classifyTarget(row)
    if (!target) {
      failures++
      return
    }
    const pageUrl = row.final_url || `https://${row.domain}/`
    if (DRY_RUN) {
      log.info(`[backfill-categories] would classify ${row.domain} (${row.site_category ?? 'none'}) via ${target.url}`)
      return
    }
    const pageText = await readPageText(pageUrl, row)
    const res = await fetch(`${scannerUrl}/classify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${scannerToken}`,
      },
      body: JSON.stringify({ url: target.url, pageUrl, domain: row.domain, kind: target.kind, pageText }),
    })
    const result = await res.json() as ClassifyResponse
    const category = result.vision?.category
    if (!res.ok || !isSiteCategory(category)) {
      log.warn(`[backfill-categories] ${row.domain} classify failed: ${result.error ?? (category ? `unknown category ${category}` : res.status)}`)
      failures++
      return
    }
    counts.set(category, (counts.get(category) ?? 0) + 1)
    if (category === row.site_category) {
      unchanged++
      return
    }
    await recordSiteCategory(row.domain, category)
    changed++
    log.debug(`[backfill-categories] ${row.domain} ${row.site_category ?? 'none'} -> ${category}`)
  }
  catch (err) {
    log.warn(`[backfill-categories] ${row.domain} request failed: ${(err as Error).message}`)
    failures++
  }
  finally {
    done++
    finished[index] = true
    while (finished[resumeIndex + 1]) resumeIndex++
    if (done % 25 === 0 || done === rows.length) {
      const resume = resumeIndex >= 0 ? `, resume with --after=${rows[resumeIndex]!.domain}` : ''
      log.info(`[backfill-categories] ${done}/${rows.length} processed (changed=${changed} unchanged=${unchanged} failures=${failures}${resume})`)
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

const breakdown = [...counts].sort((a, b) => b[1] - a[1]).map(([category, count]) => `${category}=${count}`).join(' ')
log.info(`[backfill-categories] done. changed=${changed} unchanged=${unchanged} failures=${failures}${breakdown ? ` (${breakdown})` : ''}`)
