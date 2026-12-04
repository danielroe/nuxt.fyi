import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { analyseImageDetailed, type VisionResult } from '../src/vision.ts'

const FIXTURE_DIR = fileURLToPath(new URL('./eval-fixtures/', import.meta.url))

const DEFAULT_MODELS = [
  'google/gemini-3.5-flash-lite',
  'anthropic/claude-haiku-5.5',
  'google/gemini-3.1-flash-lite',
  'alibaba/qwen3.7-flash',
]

interface Expected {
  safety: VisionResult['safety']
  capture: VisionResult['capture']
  category: VisionResult['category']
}

interface Fixture {
  name: string
  bytes: Uint8Array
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

async function main(): Promise<void> {
  const requested = process.argv.slice(2)
  const models = requested.length ? requested : DEFAULT_MODELS
  const expected = JSON.parse(await readFile(join(FIXTURE_DIR, 'expected.json'), 'utf8')) as Record<string, Expected>
  const outDir = await mkdtemp(join(tmpdir(), 'nuxt-fyi-vision-eval-'))
  const fixtures = await render(outDir, expected)

  const summaries: Summary[] = []
  for (const model of models) {
    console.log(`\n=== ${model} ===`)
    const rows: Row[] = []
    for (const fixture of fixtures) {
      const analysis = await analyseImageDetailed(model, fixture.bytes, 'image/jpeg', {
        // Every fixture uses the same neutral URL so the labels come from the image alone.
        url: 'https://example.com/',
        domain: 'example.com',
        kind: 'screenshot',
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
        const bytes = await page.screenshot({ type: 'jpeg', quality: 80 })
        await writeFile(join(outDir, `${name}.jpg`), bytes)
        fixtures.push({ name, bytes, expected: labelled })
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
