#!/usr/bin/env node
/**
 * Replaces the stored list of published Nuxt versions from the npm registry. The daemon
 * runs the same ingest in-process at boot and every 24h.
 *
 *   pnpm --filter @nuxt-fyi/daemon ingest-nuxt-versions [--force]
 *
 * `--force` ignores the 20-hour freshness window.
 */
import { parseArgs } from 'node:util'
import { log } from '../log.ts'
import { openStore } from '../store.ts'
import { ingestNuxtVersions } from '../ingest/nuxt-versions.ts'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { force: { type: 'boolean', default: false } },
  strict: true,
})

const db = await openStore()
try {
  const result = await ingestNuxtVersions(db, { force: values.force })
  if (result.skipped) process.stdout.write('[nuxt-versions] skipped (fresh); pass --force to re-ingest\n')
}
catch (err) {
  log.error('[nuxt-versions] ingest failed:', (err as Error).message)
  process.exitCode = 1
}
finally {
  await db.close()
}
