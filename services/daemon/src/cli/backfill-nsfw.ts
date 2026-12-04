#!/usr/bin/env node
/**
 * Walks every Nuxt-confirmed row with an unclassified screenshot and asks the scanner
 * to classify it. Idempotent: rows with `nsfw_label IS NOT NULL` are skipped.
 *
 * The scanner classifies whatever image bytes are at the URL we give it; we point it at
 * the ImageKit-hosted screenshot when there is one, otherwise the upstream og:image URL.
 * The row's domain and which of the two images it is go with the request, so the model
 * isn't left to infer both from an ImageKit URL. Rows with neither are skipped (nothing
 * to classify). When the scanner also returns a vision result, its alt text, capture
 * quality and category are stored too.
 *
 * Run:
 *   SCANNER_URL=... SCANNER_TOKEN=... IMAGEKIT_URL_ENDPOINT=... \
 *     pnpm --filter @nuxt-fyi/daemon backfill-nsfw
 *
 * Flags:
 *   --concurrency=N   parallel classify calls (default 2, scanner has its own gate)
 *   --limit=N         only process the first N candidate rows
 *   --dry-run         report what would be classified without persisting
 *   --reclassify      also re-process rows that already have a label (useful after a
 *                     classifier threshold tweak)
 */
import { parseArgs } from 'node:util'
import { config } from '../config.ts'
import { log } from '../log.ts'
import { openStore, recordNsfwClassification } from '../store.ts'
import type { VisionResult } from '../scan/remote.ts'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    concurrency: { type: 'string', default: '2' },
    limit: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    reclassify: { type: 'boolean', default: false },
  },
  strict: true,
})

const CONCURRENCY = Math.max(1, Number(values.concurrency) || 2)
const LIMIT = values.limit ? Math.max(1, Number(values.limit)) : null
const DRY_RUN = !!values['dry-run']
const RECLASSIFY = !!values.reclassify

const scannerUrl = config.scanner.url.replace(/\/$/, '')
const scannerToken = config.scanner.token
const imagekitEndpoint = config.imagekit.urlEndpoint.replace(/\/$/, '')

if (!DRY_RUN && (!scannerUrl || !scannerToken)) {
  process.stderr.write('[backfill-nsfw] SCANNER_URL and SCANNER_TOKEN are required (or pass --dry-run)\n')
  process.exit(1)
}

interface CandidateRow {
  domain: string
  screenshot_key: string | null
  og_image_key: string | null
  og_image: string | null
}

interface ClassifyResponse {
  nsfw: { label: 'safe' | 'suggestive' | 'nsfw', score: number | null, categories: Record<string, unknown> } | null
  vision?: VisionResult | null
  error?: string
}

const db = await openStore()

const where = RECLASSIFY
  ? `is_nuxt = 1 AND (screenshot_key IS NOT NULL OR og_image_key IS NOT NULL OR og_image IS NOT NULL)`
  : `is_nuxt = 1 AND nsfw_label IS NULL AND (screenshot_key IS NOT NULL OR og_image_key IS NOT NULL OR og_image IS NOT NULL)`

const rows = await db.query<CandidateRow>(`
  SELECT domain, screenshot_key, og_image_key, og_image
  FROM scans
  WHERE ${where}
  ORDER BY scanned_at DESC
  ${LIMIT ? 'LIMIT $1' : ''}
`, LIMIT ? [LIMIT] : [])

log.info(`[backfill-nsfw] ${rows.length} row(s) to process (concurrency=${CONCURRENCY}${DRY_RUN ? ', dry-run' : ''}${RECLASSIFY ? ', reclassify' : ''})`)

function classifyTarget(row: CandidateRow): { url: string, kind: 'screenshot' | 'og-image' } | null {
  if (row.screenshot_key && imagekitEndpoint) return { url: `${imagekitEndpoint}${row.screenshot_key}`, kind: 'screenshot' }
  if (row.og_image_key && imagekitEndpoint) return { url: `${imagekitEndpoint}${row.og_image_key}`, kind: 'og-image' }
  if (row.og_image) return { url: row.og_image, kind: 'og-image' }
  return null
}

let done = 0
let classified = 0
let nsfwHits = 0
let suggestiveHits = 0
let failures = 0

async function processRow(row: CandidateRow): Promise<void> {
  const target = classifyTarget(row)
  if (!target) {
    failures++
    return
  }
  if (DRY_RUN) {
    log.info(`[backfill-nsfw] would classify ${row.domain} via ${target.url}`)
    return
  }
  try {
    const res = await fetch(`${scannerUrl}/classify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${scannerToken}`,
      },
      body: JSON.stringify({ url: target.url, domain: row.domain, kind: target.kind }),
    })
    const result = await res.json() as ClassifyResponse
    if (!res.ok || !result.nsfw) {
      log.warn(`[backfill-nsfw] ${row.domain} classify failed: ${result.error ?? res.status}`)
      failures++
      return
    }
    await recordNsfwClassification({
      domain: row.domain,
      nsfwLabel: result.nsfw.label,
      nsfwScore: result.nsfw.score,
      nsfwCategories: JSON.stringify(result.nsfw.categories),
      vision: result.vision ?? null,
    })
    classified++
    if (result.nsfw.label === 'nsfw') nsfwHits++
    else if (result.nsfw.label === 'suggestive') suggestiveHits++
  }
  catch (err) {
    log.warn(`[backfill-nsfw] ${row.domain} request failed: ${(err as Error).message}`)
    failures++
  }
  finally {
    done++
    if (done % 25 === 0 || done === rows.length) {
      log.info(`[backfill-nsfw] ${done}/${rows.length} processed (classified=${classified} nsfw=${nsfwHits} suggestive=${suggestiveHits} failures=${failures})`)
    }
  }
}

const queue = [...rows]
const workers: Promise<void>[] = []
for (let i = 0; i < CONCURRENCY; i++) {
  workers.push((async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      await processRow(row)
    }
  })())
}
await Promise.all(workers)

await db.close()

log.info(`[backfill-nsfw] done. classified=${classified} nsfw=${nsfwHits} suggestive=${suggestiveHits} failures=${failures}`)
