#!/usr/bin/env node
/**
 * Admin CLI for re-scanning one or more domains. Writes to the same Postgres database as
 * the firehose and drives the same handlers through an inline publisher, so the CLI works
 * against `DATABASE_URL` without a queue or a deployment.
 *
 * Always forces (i.e. ignores `RESCAN_AFTER_MS`), because an admin invoking this
 * deliberately doesn't want it silently skipping work as "too recent".
 */
import { parseArgs } from 'node:util'
import { log } from '../log.ts'
import { recaptureImage } from '../scan/index.ts'
import { handleDetect, createInlinePublisher, type Publisher } from '../pipeline/index.ts'
import { getScan, openStore, recordRescanImage } from '../store.ts'

const USAGE = `usage: rescan [--no-notify] [--screenshot-only] [--verbose] <domain>...

Re-runs a scan for one or more domains, writing to the same database the firehose uses.
Pass --screenshot-only to skip detection and only refresh the og:image + screenshot on an
existing Nuxt hit. Pass --no-notify to suppress Discord + Bluesky posts.`

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'no-notify': { type: 'boolean', default: false },
    'screenshot-only': { type: 'boolean', default: false },
    'verbose': { type: 'boolean', short: 'v', default: false },
    'help': { type: 'boolean', short: 'h', default: false },
  },
  allowPositionals: true,
  strict: true,
})

if (values.help) {
  process.stdout.write(`${USAGE}\n`)
  process.exit(0)
}

if (positionals.length === 0) fail(USAGE)

if (values.verbose) process.env.VERBOSE = '1'

function normalise(input: string): string {
  return input.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()
}

const domains = positionals.map(normalise)

interface Result {
  domain: string
  ok: boolean
  mode: 'full' | 'screenshot-only'
  isNuxt?: boolean
  nuxtVersion?: string | null
  confidence?: number
  finalUrl?: string | null
  ogImage?: string | null
  screenshotKey?: string | null
  ogImageKey?: string | null
  notified?: boolean
  error?: string | null
}

const results: Result[] = []

const db = await openStore()

/** Drops notification messages while leaving detection and capture running. */
function withoutNotifications(publish: Publisher): Publisher {
  return {
    async send(topic, message, options) {
      if (topic === 'notify') return
      await publish.send(topic, message, options)
    },
  }
}

let publisher: Publisher
const inline = createInlinePublisher({ downstream: () => publisher })
publisher = values['no-notify'] ? withoutNotifications(inline) : inline

for (const domain of domains) {
  if (values['screenshot-only']) {
    const existing = await getScan(domain)
    if (!existing || !existing.is_nuxt) {
      log.error(`[rescan] ${domain} has no confirmed Nuxt hit; run without --screenshot-only first`)
      results.push({
        domain,
        ok: false,
        mode: 'screenshot-only',
        error: 'no confirmed Nuxt hit for this domain',
      })
      continue
    }
    try {
      const out = await recaptureImage(domain)
      await recordRescanImage({
        domain,
        finalUrl: out.finalUrl,
        title: out.title,
        ogImage: out.ogImage,
        screenshotKey: out.screenshotKey,
        ogImageKey: out.ogImageKey,
        nsfwLabel: out.nsfwLabel,
        nsfwScore: out.nsfwScore,
        nsfwCategories: out.nsfwCategories,
        nsfwClassifiedAt: out.nsfwClassifiedAt,
        vision: out.vision,
        error: out.error,
      })
      log.success(`[rescan] ${domain} image refreshed (og:${out.ogImage ? 'yes' : 'no'} ik-shot:${out.screenshotKey ? 'yes' : 'no'} ik-og:${out.ogImageKey ? 'yes' : 'no'} nsfw:${out.nsfwLabel ?? 'unknown'})`)
      results.push({
        domain,
        ok: !out.error,
        mode: 'screenshot-only',
        finalUrl: out.finalUrl,
        ogImage: out.ogImage,
        screenshotKey: out.screenshotKey,
        ogImageKey: out.ogImageKey,
        error: out.error,
      })
    }
    catch (err) {
      const message = (err as Error).message
      log.error(`[rescan] ${domain} failed: ${message}`)
      results.push({ domain, ok: false, mode: 'screenshot-only', error: message })
    }
    continue
  }

  try {
    await handleDetect({ domain, reason: 'rescan' }, { publish: publisher })
    const stored = await getScan(domain)
    const isNuxt = stored?.is_nuxt === 1
    log.info(`[rescan] ${domain} done (nuxt=${isNuxt} confidence=${stored?.confidence ?? 0} ik-shot:${stored?.screenshot_key ? 'yes' : 'no'} ik-og:${stored?.og_image_key ? 'yes' : 'no'})`)
    results.push({
      domain,
      ok: !stored?.error,
      mode: 'full',
      isNuxt,
      nuxtVersion: stored?.nuxt_version ?? null,
      confidence: stored?.confidence ?? 0,
      finalUrl: stored?.final_url ?? null,
      ogImage: stored?.og_image ?? null,
      screenshotKey: stored?.screenshot_key ?? null,
      ogImageKey: stored?.og_image_key ?? null,
      notified: isNuxt && !values['no-notify'],
      error: stored?.error ?? null,
    })
  }
  catch (err) {
    const message = (err as Error).message
    log.error(`[rescan] ${domain} failed: ${message}`)
    results.push({ domain, ok: false, mode: 'full', error: message })
  }
}

await db.close()

process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)

const anyFailed = results.some(r => !r.ok)
process.exit(anyFailed ? 1 : 0)
