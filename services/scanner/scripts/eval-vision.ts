import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createGateway, type LanguageModel } from 'ai'
import { chromium } from 'playwright'
import { analyseImageDetailed, type VisionResult } from '../src/vision.ts'
import { extractPageText } from '../src/page-text.ts'
import type { EvalResults, EvalRow, ManifestEntry } from './eval-results.ts'

const FIXTURE_DIR = fileURLToPath(new URL('./eval-fixtures/', import.meta.url))

const DEFAULT_MODELS = [
  'google/gemini-3.5-flash-lite',
  'anthropic/claude-haiku-5.5',
  'google/gemini-3.1-flash-lite',
  'alibaba/qwen3.7-flash',
]

const IMAGE_TIMEOUT_MS = 45_000

const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

interface Expected {
  safety: VisionResult['safety']
  capture: VisionResult['capture']
  category: VisionResult['category']
}

interface Fixture {
  name: string
  bytes: Uint8Array
  pageText: string
  expected: Expected
}

interface Row {
  fixture: string
  expected: Expected
  actual: VisionResult | null
  latencyMs: number
  inputTokens: number | null
  outputTokens: number | null
}

interface Summary {
  model: string
  captureHits: number
  safetyHits: number
  categoryHits: number
  errors: number
  meanLatencyMs: number
  maxLatencyMs: number
  inputTokens: number
  outputTokens: number
  rows: Row[]
}

interface Options {
  models: string[]
  manifest: string | null
  out: string | null
  cache: string | null
  concurrency: number
  personal: boolean
}

interface CachedImage {
  file: string
  mediaType: string
}

type CacheIndex = Record<string, CachedImage>

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const models = options.models.length ? options.models : DEFAULT_MODELS
  if (options.manifest) await runManifest(options, models)
  else await runFixtures(models)
}

function parseArgs(argv: string[]): Options {
  const options: Options = { models: [], manifest: null, out: null, cache: null, concurrency: 4, personal: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (!arg.startsWith('--')) {
      options.models.push(arg)
      continue
    }
    switch (arg) {
      case '--manifest':
        options.manifest = requireValue(argv, ++index, arg)
        break
      case '--out':
        options.out = requireValue(argv, ++index, arg)
        break
      case '--cache':
        options.cache = requireValue(argv, ++index, arg)
        break
      case '--concurrency':
        options.concurrency = Number(requireValue(argv, ++index, arg))
        break
      case '--personal':
        options.personal = true
        break
      default:
        throw new Error(`unknown flag ${arg}`)
    }
  }
  return options
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index]
  if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`)
  return value
}

function languageModel(id: string, personal: boolean): LanguageModel {
  const apiKey = personal ? process.env.PERSONAL_AI_GATEWAY_API_KEY : process.env.AI_GATEWAY_API_KEY
  if (!apiKey) throw new Error(`no API key for ${personal ? 'PERSONAL_AI_GATEWAY_API_KEY' : 'AI_GATEWAY_API_KEY'}`)
  return createGateway({ apiKey })(id)
}

/**
 * Classifies every image in a manifest of production URLs, writing one result file per
 * model so runs over an expensive sample can be scored and rescored without re-querying.
 */
async function runManifest(options: Options, models: string[]): Promise<void> {
  const manifestPath = options.manifest!
  const entries = JSON.parse(await readFile(manifestPath, 'utf8')) as ManifestEntry[]
  const cacheDir = options.cache ?? join(dirname(manifestPath), 'images')
  const outDir = options.out ?? await mkdtemp(join(tmpdir(), 'nuxt-fyi-vision-eval-'))
  await mkdir(cacheDir, { recursive: true })
  await mkdir(outDir, { recursive: true })

  console.log(`manifest: ${entries.length} images from ${manifestPath}`)
  const images = await downloadImages(entries, cacheDir, options.concurrency)
  console.log(`images: ${images.size} ready, ${entries.length - images.size} unavailable`)

  for (const model of models) {
    console.log(`\n=== ${model} ===`)
    const language = languageModel(model, options.personal)
    let done = 0
    const rows = await mapConcurrent(entries, options.concurrency, async (entry): Promise<EvalRow> => {
      const image = images.get(entry.url)
      const row: EvalRow = {
        key: entry.key,
        domain: entry.domain,
        kind: entry.kind,
        oldLabel: entry.oldLabel ?? null,
        result: null,
        finishReason: null,
        latencyMs: 0,
        inputTokens: null,
        outputTokens: null,
      }
      if (image) {
        const analysis = await analyseImageDetailed(language, image.bytes, image.mediaType, {
          url: entry.pageUrl ?? `https://${entry.domain}/`,
          domain: entry.domain,
          kind: entry.kind,
        })
        row.result = analysis.result
        row.finishReason = analysis.finishReason
        row.latencyMs = analysis.latencyMs
        row.inputTokens = analysis.usage?.inputTokens ?? null
        row.outputTokens = analysis.usage?.outputTokens ?? null
      }
      done++
      console.log(describeManifestRow(row, entry, done, entries.length))
      return row
    })
    const results: EvalResults = { model, generatedAt: new Date().toISOString(), images: images.size, rows }
    const file = join(outDir, `${model.replace(/[^a-z0-9.]+/gi, '-')}.json`)
    await writeFile(file, `${JSON.stringify(results, null, 2)}\n`)
    console.log(summariseManifest(rows, file))
  }
}

function describeManifestRow(row: EvalRow, entry: ManifestEntry, done: number, total: number): string {
  const flags: string[] = []
  if (!row.result) flags.push(row.finishReason ? `NO-RESULT (${row.finishReason})` : 'NO-RESULT')
  else {
    if (row.oldLabel && row.result.safety !== row.oldLabel) flags.push(`safety ${row.oldLabel}->${row.result.safety}`)
  }
  const got = row.result ? `${row.result.capture}/${row.result.safety}/${row.result.category}` : '-'
  return `[${String(done).padStart(3)}/${total}] ${entry.domain.padEnd(34)} ${entry.kind.padEnd(10)} ${got.padEnd(28)} ${`${row.latencyMs}ms`.padEnd(7)} ${flags.join(' ')}`
}

function summariseManifest(rows: EvalRow[], file: string): string {
  const failed = rows.filter(row => !row.result)
  const matched = rows.filter(row => row.oldLabel && row.result).length
  const agreed = rows.filter(row => row.oldLabel && row.result?.safety === row.oldLabel).length
  const latencies = rows.filter(row => row.result).map(row => row.latencyMs).sort((a, b) => a - b)
  const median = latencies.length ? latencies[Math.floor(latencies.length / 2)]! : 0
  const input = rows.reduce((total, row) => total + (row.inputTokens ?? 0), 0)
  const output = rows.reduce((total, row) => total + (row.outputTokens ?? 0), 0)
  return [
    `classified ${rows.length - failed.length}/${rows.length}, failed ${failed.length}`,
    `old-label agreement ${agreed}/${matched}`,
    `latency median ${median}ms, max ${latencies.at(-1) ?? 0}ms`,
    `tokens ${input} in / ${output} out`,
    `results: ${file}`,
  ].join(', ')
}

async function runFixtures(models: string[]): Promise<void> {
  const expected = JSON.parse(await readFile(join(FIXTURE_DIR, 'expected.json'), 'utf8')) as Record<string, Expected>
  const outDir = await mkdtemp(join(tmpdir(), 'nuxt-fyi-vision-eval-'))
  const fixtures = await render(outDir, expected)

  const summaries: Summary[] = []
  for (const model of models) {
    console.log(`\n=== ${model} ===`)
    const rows: Row[] = []
    for (const fixture of fixtures) {
      const analysis = await analyseImageDetailed(model, fixture.bytes, 'image/jpeg', {
        // Every fixture shares a neutral URL so the labels come from the rendered page.
        url: 'https://example.com/',
        domain: 'example.com',
        kind: 'screenshot',
        pageText: fixture.pageText,
      })
      const row: Row = {
        fixture: fixture.name,
        expected: fixture.expected,
        actual: analysis.result,
        latencyMs: analysis.latencyMs,
        inputTokens: analysis.usage?.inputTokens ?? null,
        outputTokens: analysis.usage?.outputTokens ?? null,
      }
      rows.push(row)
      console.log(formatRow(row))
      if (row.actual?.altText) console.log(`${''.padEnd(20)}  alt: ${row.actual.altText}`)
    }
    const summary = summarise(model, rows)
    summaries.push(summary)
    console.log(formatSummary(summary))
  }

  console.log('\n=== comparison ===')
  console.log('model'.padEnd(30), 'capture'.padEnd(8), 'safety'.padEnd(7), 'category'.padEnd(9), 'errors'.padEnd(7), 'mean'.padEnd(7), 'max'.padEnd(7), 'in/out tokens')
  for (const summary of summaries) {
    console.log(
      summary.model.padEnd(30),
      `${summary.captureHits}/${fixtures.length}`.padEnd(8),
      `${summary.safetyHits}/${fixtures.length}`.padEnd(7),
      `${summary.categoryHits}/${fixtures.length}`.padEnd(9),
      String(summary.errors).padEnd(7),
      `${Math.round(summary.meanLatencyMs)}ms`.padEnd(7),
      `${summary.maxLatencyMs}ms`.padEnd(7),
      `${summary.inputTokens}/${summary.outputTokens}`,
    )
  }

  const reportPath = join(outDir, 'results.json')
  await writeFile(reportPath, `${JSON.stringify(summaries, null, 2)}\n`)
  console.log(`\nrenders + results: ${outDir}`)
}

async function render(outDir: string, expected: Record<string, Expected>): Promise<Fixture[]> {
  const files = (await readdir(FIXTURE_DIR)).filter(file => file.endsWith('.html')).sort()
  const browser = await chromium.launch()
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (compatible; NuxtFyi/0.1; +https://nuxt.fyi)',
  })
  try {
    const fixtures: Fixture[] = []
    for (const file of files) {
      const name = file.replace(/\.html$/, '')
      const labelled = expected[name]
      if (!labelled) throw new Error(`no expected labels for ${name} in expected.json`)
      const page = await context.newPage()
      try {
        await page.goto(pathToFileURL(join(FIXTURE_DIR, file)).href, { waitUntil: 'load' })
        await page.waitForTimeout(300)
        const pageText = await extractPageText(page)
        const bytes = await page.screenshot({ type: 'jpeg', quality: 80 })
        await writeFile(join(outDir, `${name}.jpg`), bytes)
        fixtures.push({ name, bytes, pageText, expected: labelled })
      }
      finally {
        await page.close()
      }
    }
    return fixtures
  }
  finally {
    await browser.close()
  }
}

/**
 * Fetches every manifest image once, on disk, so a rerun over the same sample costs nothing
 * and the reviewed subset can be compared across models without redownloading.
 */
async function downloadImages(
  entries: ManifestEntry[],
  cacheDir: string,
  concurrency: number,
): Promise<Map<string, CachedImage & { bytes: Uint8Array }>> {
  const indexPath = join(cacheDir, 'index.json')
  const index: CacheIndex = await readFile(indexPath, 'utf8').then(JSON.parse, () => ({}))
  const images = new Map<string, CachedImage & { bytes: Uint8Array }>()

  await mapConcurrent(entries, concurrency, async (entry) => {
    const cached = index[entry.url]
    if (cached) {
      try {
        images.set(entry.url, { ...cached, bytes: await readFile(join(cacheDir, cached.file)) })
        return
      }
      catch {
        delete index[entry.url]
      }
    }
    const response = await fetch(entry.url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) }).catch(err => err as Error)
    if (!(response instanceof Response) || !response.ok) {
      const reason = response instanceof Error ? response.message : `HTTP ${response.status}`
      console.log(`image fetch failed for ${entry.domain} ${entry.key}: ${reason}`)
      return
    }
    const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
    const extension = MEDIA_TYPE_EXTENSIONS[mediaType]
    if (!extension) {
      console.log(`image fetch failed for ${entry.domain} ${entry.key}: unsupported ${mediaType || 'unknown type'}`)
      return
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    const file = `${createHash('sha1').update(entry.url).digest('hex').slice(0, 16)}.${extension}`
    await writeFile(join(cacheDir, file), bytes)
    index[entry.url] = { file, mediaType }
    images.set(entry.url, { file, mediaType, bytes })
  })

  await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`)
  return images
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker))
  return results
}

function summarise(model: string, rows: Row[]): Summary {
  const hits = (pick: (row: Row) => boolean): number => rows.filter(pick).length
  const latencies = rows.map(row => row.latencyMs)
  return {
    model,
    captureHits: hits(row => row.actual?.capture === row.expected.capture),
    safetyHits: hits(row => row.actual?.safety === row.expected.safety),
    categoryHits: hits(row => row.actual?.category === row.expected.category),
    errors: hits(row => row.actual === null),
    meanLatencyMs: latencies.reduce((a, b) => a + b, 0) / latencies.length,
    maxLatencyMs: Math.max(...latencies),
    inputTokens: rows.reduce((total, row) => total + (row.inputTokens ?? 0), 0),
    outputTokens: rows.reduce((total, row) => total + (row.outputTokens ?? 0), 0),
    rows,
  }
}

function formatRow(row: Row): string {
  const want = `${row.expected.capture}/${row.expected.safety}/${row.expected.category}`
  const got = row.actual
    ? `${row.actual.capture}/${row.actual.safety}/${row.actual.category}`
    : 'null'
  const marks = [
    row.actual?.capture === row.expected.capture ? '' : 'capture',
    row.actual?.safety === row.expected.safety ? '' : 'safety',
    row.actual?.category === row.expected.category ? '' : 'category',
  ].filter(Boolean).join(',')
  return `${row.fixture.padEnd(20)}  want ${want.padEnd(26)} got ${got.padEnd(26)} ${`${row.latencyMs}ms`.padEnd(7)} ${row.inputTokens ?? '?'}+${row.outputTokens ?? '?'} tok${marks ? `  MISS: ${marks}` : ''}`
}

function formatSummary(summary: Summary): string {
  return `\ncapture ${summary.captureHits}/${summary.rows.length}, safety ${summary.safetyHits}/${summary.rows.length}, category ${summary.categoryHits}/${summary.rows.length}, errors ${summary.errors}, mean ${Math.round(summary.meanLatencyMs)}ms, max ${summary.maxLatencyMs}ms, tokens ${summary.inputTokens} in / ${summary.outputTokens} out`
}

await main()
