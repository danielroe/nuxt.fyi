import { test } from 'node:test'
import assert from 'node:assert/strict'

const expected: Record<string, Array<[string, 'function' | 'object']>> = {
  pipeline: [
    ['handleDetect', 'function'],
    ['handleCapture', 'function'],
    ['handleNotify', 'function'],
    ['handleReply', 'function'],
    ['RetryLater', 'function'],
    ['idempotencyKey', 'function'],
    ['createInlinePublisher', 'function'],
  ],
  queue: [['createVercelPublisher', 'function']],
  store: [
    ['openStore', 'function'],
    ['getScan', 'function'],
    ['recordDetection', 'function'],
  ],
  db: [
    ['createDb', 'function'],
    ['migrate', 'function'],
  ],
  domains: [
    ['normaliseUrl', 'function'],
    ['canonicalDomain', 'function'],
    ['shouldSkipDomain', 'function'],
  ],
  ingest: [
    ['ingestTranco', 'function'],
    ['ingestNuxtVersions', 'function'],
  ],
  config: [['config', 'object']],
  submit: [['decideSubmit', 'function']],
  categories: [
    ['SITE_CATEGORIES', 'object'],
    ['isSiteCategory', 'function'],
  ],
  modules: [
    ['NUXT_MODULES', 'object'],
    ['isNuxtModule', 'function'],
  ],
}

for (const [subpath, exports] of Object.entries(expected)) {
  test(`@nuxt-fyi/daemon/${subpath} resolves and exports its API`, async () => {
    const mod = await import(`@nuxt-fyi/daemon/${subpath}`) as Record<string, unknown>
    for (const [name, type] of exports) {
      assert.equal(typeof mod[name], type, `${subpath} should export ${name}`)
    }
  })
}
