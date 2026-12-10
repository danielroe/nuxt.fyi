import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decideSubmit, type SubmitDeps } from './submit.ts'
import type { Messages, Publisher } from './pipeline/index.ts'
import type { ScanRow } from './store.ts'

interface Recorded {
  topic: string
  message: Messages['detect']
  key: string | undefined
}

function makeDeps(overrides: Partial<SubmitDeps> = {}): { deps: SubmitDeps, published: Recorded[], seen: string[] } {
  const published: Recorded[] = []
  const seen: string[] = []
  const publish: Publisher = {
    async send(topic, message, options) {
      published.push({ topic, message: message as Messages['detect'], key: options?.idempotencyKey })
    },
  }
  const deps: SubmitDeps = {
    publish: overrides.publish ?? publish,
    getScan: overrides.getScan ?? (async () => undefined),
    recordDomainIfNew: overrides.recordDomainIfNew ?? (async (domain) => { seen.push(domain) }),
    now: overrides.now ?? (() => Date.now()),
  }
  return { deps, published, seen }
}

const EMPTY_SCAN: Omit<ScanRow, 'domain' | 'scanned_at' | 'is_nuxt' | 'confidence' | 'signals'> = {
  nuxt_version: null,
  final_url: null,
  title: null,
  og_image: null,
  screenshot_key: null,
  og_image_key: null,
  nsfw_label: null,
  nsfw_score: null,
  nsfw_categories: null,
  nsfw_classified_at: null,
  redirected_to: null,
  error: null,
  outcome: 'ok',
  block_signal: null,
  http_status: 200,
  hosting_platform: null,
  hosting_cdn: null,
  alt_text: null,
  capture_quality: null,
  site_category: null,
  vision_model: null,
}

test('rejects missing url', async () => {
  const { deps, published, seen } = makeDeps()
  const r = await decideSubmit(undefined, deps)
  assert.equal(r.status, 400)
  assert.deepEqual(r.body, { ok: false, error: 'missing url' })
  assert.deepEqual(published, [])
  assert.deepEqual(seen, [])
})

test('rejects non-string url', async () => {
  const { deps } = makeDeps()
  const r = await decideSubmit(42, deps)
  assert.equal(r.status, 400)
})

test('rejects oversized url', async () => {
  const { deps } = makeDeps()
  const r = await decideSubmit('a'.repeat(600), deps)
  assert.equal(r.status, 400)
  assert.match((r.body as { error: string }).error, /too long/)
})

test('rejects invalid url', async () => {
  const { deps, published } = makeDeps()
  const r = await decideSubmit('not a url at all', deps)
  assert.equal(r.status, 400)
  assert.match((r.body as { error: string }).error, /invalid/)
  assert.deepEqual(published, [])
})

test('rejects non-http(s) schemes', async () => {
  const { deps } = makeDeps()
  const r = await decideSubmit('mailto:hi@example.com', deps)
  assert.equal(r.status, 400)
})

test('rejects domains on the global skip list', async () => {
  const { deps, published } = makeDeps()
  const r = await decideSubmit('https://github.com/danielroe', deps)
  assert.equal(r.status, 400)
  assert.match((r.body as { error: string }).error, /skip list/)
  assert.deepEqual(published, [])
})

test('publishes detection for a fresh domain and returns queued', async () => {
  const { deps, published, seen } = makeDeps()
  const r = await decideSubmit('https://nuxt.com', deps)
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { ok: true, domain: 'nuxt.com', status: 'queued' })
  assert.deepEqual(seen, ['nuxt.com'])
  assert.equal(published.length, 1)
  assert.equal(published[0]!.topic, 'detect')
  assert.deepEqual(published[0]!.message, { domain: 'nuxt.com', reason: 'submit' })
  assert.match(published[0]!.key!, /^detect:submit:nuxt\.com:\d{4}-\d{2}-\d{2}$/)
})

test('accepts bare hostnames (auto-prefixes https://)', async () => {
  const { deps, published } = makeDeps()
  const r = await decideSubmit('nuxt.com', deps)
  assert.equal(r.status, 200)
  assert.equal((published[0]!.message).domain, 'nuxt.com')
})

test('canonicalises www. before publishing', async () => {
  const { deps, published } = makeDeps()
  const r = await decideSubmit('https://www.vuejs.org', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { domain: string }).domain, 'vuejs.org')
  assert.equal(published[0]!.message.domain, 'vuejs.org')
})

test('returns recently-scanned for domains scanned within RESCAN_AFTER_MS', async () => {
  const scan: ScanRow = {
    ...EMPTY_SCAN,
    domain: 'roe.dev',
    scanned_at: Date.now(),
    is_nuxt: 1,
    nuxt_version: '3.99.0',
    confidence: 100,
    signals: '[]',
    final_url: 'https://roe.dev',
  }
  const { deps, published } = makeDeps({ getScan: async d => d === 'roe.dev' ? scan : undefined })
  const r = await decideSubmit('https://roe.dev', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { status: string }).status, 'recently-scanned')
  assert.equal((r.body as { isNuxt: boolean }).isNuxt, true)
  assert.deepEqual(published, [])
})

test('treats an old scan as not-recent and re-publishes detection', async () => {
  const ancient: ScanRow = {
    ...EMPTY_SCAN,
    domain: 'example.com',
    scanned_at: 1000,
    is_nuxt: 0,
    confidence: 0,
    signals: '[]',
  }
  const { deps, published } = makeDeps({ getScan: async () => ancient })
  const r = await decideSubmit('https://example.com', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { status: string }).status, 'queued')
  assert.deepEqual(published[0]!.message, { domain: 'example.com', reason: 'submit' })
})

test('measures scan freshness from after the scan lookup', async () => {
  const start = 1_800_000_000_000
  let clock = start
  const { config } = await import('./config.ts')
  const { deps, published } = makeDeps({
    now: () => clock,
    getScan: async (domain) => {
      clock += 5_000
      return { ...EMPTY_SCAN, domain, scanned_at: start - config.rescanAfterMs + 1_000, is_nuxt: 1, confidence: 10, signals: '[]' }
    },
  })
  const r = await decideSubmit('https://nuxt.com', deps)
  assert.equal(r.body.ok && r.body.status, 'queued')
  assert.equal(published.length, 1)
})

test('allows resubmitting an errored scan after errorRescanAfterMs with a bounded fresh key', async () => {
  const now = 1_800_000_000_000
  const { config } = await import('./config.ts')
  const failedAt = now - config.errorRescanAfterMs - 1_000
  const failed: ScanRow = {
    ...EMPTY_SCAN,
    domain: 'flaky-site.com',
    scanned_at: failedAt,
    is_nuxt: 0,
    confidence: 0,
    signals: '[]',
    outcome: 'error',
    error: 'timeout',
    http_status: null,
  }
  const { deps, published } = makeDeps({ now: () => now, getScan: async () => failed })
  const r = await decideSubmit('https://flaky-site.com', deps)
  assert.equal(r.status, 200)
  assert.equal(r.body.ok && r.body.status, 'queued')
  assert.equal(published.length, 1)
  assert.ok(published[0]!.key!.endsWith(`:${failedAt}`))

  const longHost = `${'a'.repeat(55)}.${'b'.repeat(55)}.${'c'.repeat(55)}.${'d'.repeat(55)}.com`
  const longDeps = makeDeps({ now: () => now, getScan: async () => ({ ...failed, domain: longHost }) })
  const longRes = await decideSubmit(`https://${longHost}`, longDeps.deps)
  assert.equal(longRes.status, 200)
  assert.ok(longDeps.published[0]!.key!.length <= 256)
})

test('keeps blocked scans on the normal rescan cooldown', async () => {
  const now = 1_800_000_000_000
  const { config } = await import('./config.ts')
  const blocked: ScanRow = {
    ...EMPTY_SCAN,
    domain: 'walled-site.com',
    scanned_at: now - config.errorRescanAfterMs - 1_000,
    is_nuxt: 0,
    confidence: 0,
    signals: '[]',
    outcome: 'blocked',
    block_signal: 'cloudflare-challenge',
    http_status: 403,
  }
  const { deps, published } = makeDeps({ now: () => now, getScan: async () => blocked })
  const r = await decideSubmit('https://walled-site.com', deps)
  assert.equal(r.status, 200)
  assert.equal(r.body.ok && r.body.status, 'recently-scanned')
  assert.deepEqual(published, [])
})
