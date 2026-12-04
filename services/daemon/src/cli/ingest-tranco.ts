#!/usr/bin/env node
/**
 * Downloads today's Tranco top-1M list and replaces the stored ranks for domains we've
 * scanned. The daemon runs the same ingest in-process at boot and every 24h.
 *
 *   pnpm --filter @nuxt-fyi/daemon ingest-tranco [--force]
 *
 * `--force` ignores the 20-hour freshness window.
 */
import { parseArgs } from 'node:util'
import { log } from '../log.ts'
import { openStore } from '../store.ts'
import { ingestTranco } from '../ingest/tranco.ts'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { force: { type: 'boolean', default: false } },
  strict: true,
})

const db = await openStore()
try {
  const result = await ingestTranco(db, { force: values.force })
  if (result.skipped) process.stdout.write('[tranco] skipped (fresh); pass --force to re-ingest\n')
}
catch (err) {
  log.error('[tranco] ingest failed:', (err as Error).message)
  process.exitCode = 1
}
finally {
  await db.close()
}
