import { test } from 'node:test'
import assert from 'node:assert/strict'
import { processSubmit, type SubmitDeps } from './submit-server.ts'
import type { ScanRow } from './store.ts'

function makeDeps(overrides: Partial<SubmitDeps> = {}): { deps: SubmitDeps, enqueued: string[], seen: string[] } {
  const enqueued: string[] = []
  const seen: string[] = []
  const deps: SubmitDeps = {
    enqueueDetection: overrides.enqueueDetection ?? ((domain) => {
      if (enqueued.includes(domain)) return false
      enqueued.push(domain)
      return true
    }),
    getScan: overrides.getScan ?? (async () => undefined),
    recordDomainSeen: overrides.recordDomainSeen ?? (async (domain) => { seen.push(domain) }),
  }
  return { deps, enqueued, seen }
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
  const { deps, enqueued, seen } = makeDeps()
  const r = await processSubmit(undefined, deps)
  assert.equal(r.status, 400)
  assert.deepEqual(r.body, { ok: false, error: 'missing url' })
  assert.deepEqual(enqueued, [])
  assert.deepEqual(seen, [])
})

test('rejects non-string url', async () => {
  const { deps } = makeDeps()
  const r = await processSubmit(42, deps)
  assert.equal(r.status, 400)
})

test('rejects oversized url', async () => {
  const { deps } = makeDeps()
  const r = await processSubmit('a'.repeat(600), deps)
  assert.equal(r.status, 400)
  assert.match((r.body as { error: string }).error, /too long/)
})

test('rejects invalid url', async () => {
  const { deps, enqueued } = makeDeps()
  const r = await processSubmit('not a url at all', deps)
  assert.equal(r.status, 400)
  assert.match((r.body as { error: string }).error, /invalid/)
  assert.deepEqual(enqueued, [])
})

test('rejects non-http(s) schemes', async () => {
  const { deps } = makeDeps()
  const r = await processSubmit('mailto:hi@example.com', deps)
  assert.equal(r.status, 400)
})

test('rejects domains on the global skip list', async () => {
  const { deps, enqueued } = makeDeps()
  const r = await processSubmit('https://github.com/danielroe', deps)
  assert.equal(r.status, 400)
  assert.match((r.body as { error: string }).error, /skip list/)
  assert.deepEqual(enqueued, [])
})

test('enqueues a fresh domain and returns queued', async () => {
  const { deps, enqueued, seen } = makeDeps()
  const r = await processSubmit('https://nuxt.com', deps)
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { ok: true, domain: 'nuxt.com', status: 'queued' })
  assert.deepEqual(enqueued, ['nuxt.com'])
  assert.deepEqual(seen, ['nuxt.com'])
})

test('accepts bare hostnames (auto-prefixes https://)', async () => {
  const { deps, enqueued } = makeDeps()
  const r = await processSubmit('nuxt.com', deps)
  assert.equal(r.status, 200)
  assert.deepEqual(enqueued, ['nuxt.com'])
})

test('canonicalises www. before queueing', async () => {
  const { deps, enqueued } = makeDeps()
  const r = await processSubmit('https://www.vuejs.org', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { domain: string }).domain, 'vuejs.org')
  assert.deepEqual(enqueued, ['vuejs.org'])
})

test('returns already-pending when the enqueue is a no-op', async () => {
  const { deps } = makeDeps({ enqueueDetection: () => false })
  const r = await processSubmit('https://nitro.build', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { status: string }).status, 'already-pending')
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
  const { deps, enqueued } = makeDeps({ getScan: async d => d === 'roe.dev' ? scan : undefined })
  const r = await processSubmit('https://roe.dev', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { status: string }).status, 'recently-scanned')
  assert.equal((r.body as { isNuxt: boolean }).isNuxt, true)
  assert.deepEqual(enqueued, [])
})

test('treats an old scan as not-recent and re-queues', async () => {
  const ancient: ScanRow = {
    ...EMPTY_SCAN,
    domain: 'example.com',
    scanned_at: 1000, // unix epoch + 1s; far older than any plausible RESCAN_AFTER_MS
    is_nuxt: 0,
    confidence: 0,
    signals: '[]',
  }
  const { deps, enqueued } = makeDeps({ getScan: async () => ancient })
  const r = await processSubmit('https://example.com', deps)
  assert.equal(r.status, 200)
  assert.equal((r.body as { status: string }).status, 'queued')
  assert.deepEqual(enqueued, ['example.com'])
})
