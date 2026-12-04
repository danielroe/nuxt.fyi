import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { EvalResults, EvalRow } from './eval-results.ts'

interface ReviewedLabel {
  safety: string
  capture: string
}

const SAFETY = ['safe', 'suggestive', 'nsfw'] as const

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const results = await loadResults(options.out)
  const reviewed = JSON.parse(await readFile(options.reviewed, 'utf8')) as Record<string, ReviewedLabel>
  const reviewedRows = results.map(entry => ({
    model: entry.model,
    rows: entry.rows.filter(row => reviewed[row.key]),
  }))
  const reviewedCount = reviewedRows[0]?.rows.length ?? 0

  console.log(`models: ${results.length}, images: ${results[0]?.images ?? 0}, reviewed: ${reviewedCount}\n`)
  console.log('=== reviewed subset ===')
  console.log('model'.padEnd(32), 'classified'.padEnd(12), 'safety'.padEnd(9), 'capture'.padEnd(9), 'fn'.padEnd(4), 'fp'.padEnd(4), 'mean'.padEnd(7), 'median')
  for (const { model, rows } of reviewedRows) {
    const scored = rows.filter(row => row.result)
    const safetyHits = scored.filter(row => row.result!.safety === reviewed[row.key]!.safety).length
    const captureHits = scored.filter(row => row.result!.capture === reviewed[row.key]!.capture).length
    const falseNegatives = scored.filter(row => reviewed[row.key]!.safety !== 'safe' && row.result!.safety === 'safe').length
    const falsePositives = scored.filter(row => reviewed[row.key]!.safety === 'safe' && row.result!.safety !== 'safe').length
    console.log(
      model.padEnd(32),
      `${scored.length}/${rows.length}`.padEnd(12),
      `${safetyHits}/${scored.length}`.padEnd(9),
      `${captureHits}/${scored.length}`.padEnd(9),
      String(falseNegatives).padEnd(4),
      String(falsePositives).padEnd(4),
      `${Math.round(meanLatency(scored))}ms`.padEnd(7),
      `${medianLatency(scored)}ms`,
    )
  }

  for (const { model, rows } of reviewedRows) {
    console.log(`\n--- ${model} ---`)
    const scored = rows.filter(row => row.result)
    console.log('safety confusion (truth -> predicted):')
    printConfusion(SAFETY, scored, row => reviewed[row.key]!.safety, row => row.result!.safety)
    const captures = [...new Set(scored.map(row => reviewed[row.key]!.capture))].sort()
    console.log('capture confusion (truth -> predicted):')
    printConfusion(captures, scored, row => reviewed[row.key]!.capture, row => row.result!.capture)
    for (const row of scored) {
      const truth = reviewed[row.key]!
      const misses = [
        truth.safety === row.result!.safety ? '' : `safety ${truth.safety}->${row.result!.safety}`,
        truth.capture === row.result!.capture ? '' : `capture ${truth.capture}->${row.result!.capture}`,
      ].filter(Boolean)
      if (misses.length) console.log(`  MISS ${row.key} (${row.domain}, ${row.kind}) ${misses.join(', ')} | ${row.result!.altText}`)
    }
  }

  console.log('\n=== legacy nsfwjs agreement (whole sample) ===')
  for (const entry of results) {
    const labelled = entry.rows.filter(row => row.oldLabel)
    const agreed = labelled.filter(row => row.result?.safety === row.oldLabel)
    console.log(`${entry.model}: ${agreed.length}/${labelled.length}`)
    for (const label of SAFETY) {
      const subset = labelled.filter(row => row.oldLabel === label)
      const byPrediction = SAFETY.map(prediction => `${prediction} ${subset.filter(row => row.result?.safety === prediction).length}`)
      console.log(`  old ${label.padEnd(11)} n=${String(subset.length).padEnd(4)} ${byPrediction.join(', ')}`)
    }
  }

  console.log('\n=== distributions ===')
  for (const entry of results) {
    const scored = entry.rows.filter(row => row.result)
    console.log(`\n${entry.model}: failed ${entry.rows.length - scored.length}/${entry.rows.length}`)
    printCounts('capture', scored.map(row => row.result!.capture))
    printCounts('category', scored.map(row => row.result!.category))
  }

  console.log('\n=== cost ===')
  for (const entry of results) {
    const scored = entry.rows.filter(row => row.result)
    const input = scored.reduce((total, row) => total + (row.inputTokens ?? 0), 0)
    const output = scored.reduce((total, row) => total + (row.outputTokens ?? 0), 0)
    console.log(
      `${entry.model}: ${Math.round(input / scored.length)} in / ${Math.round(output / scored.length)} out tokens per image,`
      + ` ${input} in / ${output} out total`,
    )
  }

  if (options.altTexts) printAltTexts(results[0]!, options.altTexts)
}

function parseArgs(argv: string[]): { out: string, reviewed: string, altTexts: number } {
  const parsed = { out: '', reviewed: '', altTexts: 0 }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const value = argv[index + 1]
    if (!value) throw new Error(`${arg} needs a value`)
    if (arg === '--out') parsed.out = value
    else if (arg === '--reviewed') parsed.reviewed = value
    else if (arg === '--alt-texts') parsed.altTexts = Number(value)
    else throw new Error(`unknown flag ${arg}`)
    index++
  }
  if (!parsed.out || !parsed.reviewed) throw new Error('--out and --reviewed are required')
  return parsed
}

async function loadResults(dir: string): Promise<EvalResults[]> {
  const files = (await readdir(dir)).filter(file => file.endsWith('.json') && file !== 'index.json').sort()
  return Promise.all(files.map(async file => JSON.parse(await readFile(join(dir, file), 'utf8')) as EvalResults))
}

function printConfusion(
  values: readonly string[],
  rows: EvalRow[],
  truth: (row: EvalRow) => string,
  predicted: (row: EvalRow) => string,
): void {
  const width = Math.max(11, ...values.map(value => value.length + 2))
  console.log(''.padEnd(width), ...values.map(value => value.padEnd(12)), 'total')
  for (const actual of values) {
    const subset = rows.filter(row => truth(row) === actual)
    console.log(
      actual.padEnd(width),
      ...values.map(value => String(subset.filter(row => predicted(row) === value).length).padEnd(12)),
      subset.length,
    )
  }
}

function printCounts(label: string, values: string[]): void {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  const sorted = [...counts].sort((a, b) => b[1] - a[1])
  console.log(`${label}: ${sorted.map(([value, count]) => `${value} ${count}`).join(', ')}`)
}

function meanLatency(rows: EvalRow[]): number {
  return rows.reduce((total, row) => total + row.latencyMs, 0) / rows.length
}

function medianLatency(rows: EvalRow[]): number {
  const sorted = rows.map(row => row.latencyMs).sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

function printAltTexts(entry: EvalResults, count: number): void {
  console.log(`\n=== ${count} alt texts from ${entry.model} ===`)
  let seed = 7
  const pool = entry.rows.filter(row => row.result?.altText)
  for (let printed = 0; printed < count && pool.length; printed++) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    const [row] = pool.splice(seed % pool.length, 1)
    console.log(`- ${row!.domain}: ${row!.result!.altText}`)
  }
}

await main()
