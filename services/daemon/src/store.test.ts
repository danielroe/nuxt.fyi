import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './db/test-db.ts'
import type { Db } from './db/client.ts'

let store: typeof import('./store.ts')
let db: Db

before(async () => {
  db = await createTestDb()
  store = await import('./store.ts')
  store.setDb(db)
})

after(async () => {
  await db.close()
})

test('a claim is exclusive and reads as notified', async () => {
  assert.equal(await store.claimNotification('claim.example', 'discord'), true)
  assert.equal(await store.claimNotification('claim.example', 'discord'), false)
  assert.equal(await store.hasNotified('claim.example', 'discord'), true)
})

test('an abandoned unposted claim can be taken over, a fresh or posted one cannot', async () => {
  const now = 1_700_000_000_000
  const old = now - store.NOTIFICATION_CLAIM_STALE_MS - 1
  assert.equal(await store.claimNotification('stale.example', 'discord', old), true)
  assert.equal(await store.claimNotification('stale.example', 'discord', now), true)
  assert.equal(await store.claimNotification('stale.example', 'discord', now + 1000), false)

  assert.equal(await store.claimNotification('stale-posted.example', 'discord', old), true)
  await store.markNotificationPosted('stale-posted.example', 'discord')
  assert.equal(await store.claimNotification('stale-posted.example', 'discord', now), false)
})

test('a claim on its own is not a post', async () => {
  await store.claimNotification('unposted.example', 'bluesky-claim')
  const row = await db.one<{ posted_at: number | null }>(
    'SELECT posted_at FROM notifications WHERE domain = $1 AND channel = $2',
    ['unposted.example', 'bluesky-claim'],
  )
  assert.equal(row?.posted_at, null)
})

test('posting stamps posted_at', async () => {
  await store.claimNotification('posted.example', 'bluesky-post')
  await store.markNotificationPosted('posted.example', 'bluesky-post')
  const row = await db.one<{ posted_at: number | null }>(
    'SELECT posted_at FROM notifications WHERE domain = $1 AND channel = $2',
    ['posted.example', 'bluesky-post'],
  )
  assert.ok(row?.posted_at && row.posted_at > 0)
})

test('the next bluesky slot is free until one is reserved', async () => {
  const now = 1_700_000_000_000
  const first = await store.reserveBlueskySlot(now, 60_000)
  assert.deepEqual(first, { reserved: true, slot: { value: String(now + 60_000), previous: null } })
  const second = await store.reserveBlueskySlot(now, 60_000)
  assert.deepEqual(second, { reserved: false, waitMs: 60_000 })
})

test('releasing a slot puts back the value it replaced, unless the row has moved on', async () => {
  const now = 1_700_001_000_000
  const slotValue = async () => (await db.one<{ value: string }>(`SELECT value FROM meta WHERE key = 'bluesky_next_post_at'`))?.value
  await db.query(`UPDATE meta SET value = $1 WHERE key = 'bluesky_next_post_at'`, [String(now - 1)])

  const mine = await store.reserveBlueskySlot(now, 60_000)
  assert.ok(mine.reserved)
  assert.equal(mine.slot.previous, String(now - 1))
  await store.releaseBlueskySlot(mine.slot)
  assert.equal(await slotValue(), String(now - 1))

  const stale = await store.reserveBlueskySlot(now, 60_000)
  assert.ok(stale.reserved)
  await db.query(`UPDATE meta SET value = $1 WHERE key = 'bluesky_next_post_at'`, [String(now + 120_000)])
  await store.releaseBlueskySlot(stale.slot)
  assert.equal(await slotValue(), String(now + 120_000))
  await db.query(`DELETE FROM meta WHERE key = 'bluesky_next_post_at'`)
})

test('a claim alone does not consume the bluesky slot', async () => {
  const slotRow = () => db.one<{ value: string, updated_at: number }>(
    `SELECT value, updated_at FROM meta WHERE key = 'bluesky_next_post_at'`,
  )
  await store.reserveBlueskySlot(1_700_000_050_000, 60_000)
  const before = await slotRow()
  assert.ok(before)

  await store.claimNotification('slot-claim.example', 'bluesky')

  assert.deepEqual(await slotRow(), before)
})

test('releasing a claim frees the domain for another attempt', async () => {
  await store.claimNotification('release.example', 'discord')
  await store.releaseNotificationClaim('release.example', 'discord')
  assert.equal(await store.hasNotified('release.example', 'discord'), false)
  assert.equal(await store.claimNotification('release.example', 'discord'), true)
})

test('releasing does not delete a successful post', async () => {
  await store.claimNotification('keep.example', 'discord')
  await store.markNotificationPosted('keep.example', 'discord')
  await store.releaseNotificationClaim('keep.example', 'discord')
  assert.equal(await store.hasNotified('keep.example', 'discord'), true)
})

test('re-observing the same state bumps observations on the same row', async () => {
  const input = {
    domain: 'stable.example',
    isNuxt: true,
    nuxtVersion: '4.0.0',
    outcome: 'ok' as const,
    blockSignal: null,
  }
  await store.recordVersionCheck(input)
  await store.recordVersionCheck(input)
  const row = await store.lastVersionCheck('stable.example')
  assert.equal(row!.observations, 2)
  assert.ok(row!.id > 0)
  const count = await db.one<{ c: number }>(
    'SELECT COUNT(*) AS c FROM version_checks WHERE domain = $1',
    ['stable.example'],
  )
  assert.equal(count!.c, 1)
})

test('a changed state appends a new row', async () => {
  await store.recordVersionCheck({
    domain: 'changed.example',
    isNuxt: true,
    nuxtVersion: '4.0.0',
    outcome: 'ok',
    blockSignal: null,
    checkedAt: 1_000,
  })
  await store.recordVersionCheck({
    domain: 'changed.example',
    isNuxt: false,
    nuxtVersion: null,
    outcome: 'ok',
    blockSignal: null,
    checkedAt: 2_000,
  })
  const count = await db.one<{ c: number }>(
    'SELECT COUNT(*) AS c FROM version_checks WHERE domain = $1',
    ['changed.example'],
  )
  assert.equal(count!.c, 2)
  assert.equal((await store.lastVersionCheck('changed.example'))!.is_nuxt, 0)
})

test('recordDomainSeen counts repeat sightings', async () => {  await store.recordDomainSeen('seen.example')
  await store.recordDomainSeen('seen.example')
  const row = await db.one<{ seen_count: number }>(
    'SELECT seen_count FROM domains WHERE domain = $1',
    ['seen.example'],
  )
  assert.equal(row!.seen_count, 2)
})

test('detection, capture and vision writes share one row without clobbering each other', async () => {
  await store.recordDetection({
    domain: 'vision.example',
    isNuxt: true,
    nuxtVersion: '4.0.0',
    confidence: 10,
    signals: '[{"name":"html"}]',
    finalUrl: 'https://vision.example/',
    title: 'Vision',
    ogImage: null,
    redirectedTo: null,
    error: 'detect-warn',
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: 'vercel',
    hostingCdn: 'cloudflare',
    modules: ['@nuxt/ui', '@nuxt/icon'],
  })
  await store.recordCapture({
    domain: 'vision.example',
    ogImage: 'https://vision.example/og.png',
    screenshotKey: '/shots/vision.jpg',
    ogImageKey: '/og/vision.jpg',
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1234,
    error: null,
    vision: { model: 'gemini', safety: 'safe', capture: 'ok', category: 'saas', altText: 'A SaaS landing page' },
  })
  await store.recordNsfwClassification({
    domain: 'vision.example',
    nsfwLabel: 'suggestive',
    nsfwScore: 0.7,
    nsfwCategories: '{"Sexy":0.7}',
    vision: null,
  })

  const row = await store.getScan('vision.example')
  assert.equal(row?.alt_text, 'A SaaS landing page')
  assert.equal(row?.capture_quality, 'ok')
  assert.equal(row?.site_category, 'saas')
  assert.equal(row?.vision_model, 'gemini')
  assert.equal(row?.nsfw_label, 'suggestive')
  assert.equal(row?.nsfw_score, 0.7)
  assert.equal(row?.error, 'detect-warn')
  assert.equal(row?.hosting_platform, 'vercel')
  assert.deepEqual(row?.modules, ['@nuxt/ui', '@nuxt/icon'])
})

test('a category-only update leaves the other vision fields alone', async () => {
  await store.recordDetection({
    domain: 'category.example',
    isNuxt: true,
    nuxtVersion: '4.0.0',
    confidence: 10,
    signals: '[]',
    finalUrl: 'https://category.example/',
    title: 'Category',
    ogImage: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
    modules: null,
  })
  await store.recordCapture({
    domain: 'category.example',
    ogImage: null,
    screenshotKey: '/shots/category.jpg',
    ogImageKey: null,
    nsfwLabel: 'safe',
    nsfwScore: null,
    nsfwCategories: '{"model":"gemini"}',
    nsfwClassifiedAt: 1234,
    error: null,
    vision: { model: 'gemini', safety: 'safe', capture: 'ok', category: 'other', altText: 'A club crest' },
  })

  await store.recordSiteCategory('category.example', 'sports')

  const row = await store.getScan('category.example')
  assert.equal(row?.site_category, 'sports')
  assert.equal(row?.alt_text, 'A club crest')
  assert.equal(row?.capture_quality, 'ok')
  assert.equal(row?.vision_model, 'gemini')
  assert.equal(row?.nsfw_label, 'safe')
  assert.equal(row?.nsfw_classified_at, 1234)
})

test('the category backfill selects uncategorised Nuxt rows with an image, in domain order', async () => {
  const rows: Array<[domain: string, isNuxt: number, screenshotKey: string | null, category: string | null]> = [
    ['cb-c.example', 1, '/k/c.jpg', 'shop'],
    ['cb-e.example', 1, null, null],
    ['cb-a.example', 1, '/k/a.jpg', null],
    ['cb-d.example', 1, '/k/d.jpg', 'saas'],
    ['cb-f.example', 0, '/k/f.jpg', null],
    ['cb-b.example', 1, '/k/b.jpg', 'other'],
  ]
  for (const [domain, isNuxt, screenshotKey, category] of rows) {
    await db.query(
      `INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, screenshot_key, site_category)
       VALUES ($1, 1, $2, 10, '[]', $3, $4)`,
      [domain, isNuxt, screenshotKey, category],
    )
  }
  const domains = async (options: Parameters<typeof store.listCategoryBackfillRows>[0]) =>
    (await store.listCategoryBackfillRows(options)).map(row => row.domain).filter(domain => domain.startsWith('cb-'))

  assert.deepEqual(await domains({}), ['cb-a.example', 'cb-b.example', 'cb-c.example'])
  assert.deepEqual(await domains({ all: true }), ['cb-a.example', 'cb-b.example', 'cb-c.example', 'cb-d.example'])
  assert.deepEqual(await domains({ after: 'cb-a.example' }), ['cb-b.example', 'cb-c.example'])
  assert.deepEqual(await domains({ all: true, after: 'cb-b.example', limit: 1 }), ['cb-c.example'])
})

test('bootstrapObservations, replaceDerivedHistory and the history readers round-trip', async () => {
  await store.recordDetection({
    domain: 'hist.example',
    isNuxt: true,
    nuxtVersion: '4.0.0',
    confidence: 10,
    signals: '[]',
    finalUrl: 'https://hist.example/',
    title: null,
    ogImage: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
    modules: null,
  })

  assert.ok(await store.bootstrapObservations() >= 1)
  assert.equal(await store.bootstrapObservations(), 0)
  const seeded = await db.one<{ nuxt_version: string }>(
    'SELECT nuxt_version FROM version_checks WHERE domain = $1',
    ['hist.example'],
  )
  assert.equal(seeded?.nuxt_version, '4.0.0')

  await store.replaceDerivedHistory(
    [{ taken_at: 1000, label: '4.0.0', count: 1 }],
    [{ domain: 'hist.example', at: 1000, kind: 'adopted', from_version: null, to_version: '4.0.0' }],
  )
  assert.deepEqual(await store.listSnapshots(), [{ taken_at: 1000, label: '4.0.0', count: 1 }])
  assert.deepEqual(await store.listRecentEvents(['adopted', 'departed'], 5), [
    { domain: 'hist.example', at: 1000, kind: 'adopted', from_version: null, to_version: '4.0.0' },
  ])
})

test('recordRescanImage writes the vision columns and replaces the whole NSFW group', async () => {
  await store.recordDetection({
    domain: 'rescan.example',
    isNuxt: true,
    nuxtVersion: '4.0.0',
    confidence: 12,
    signals: '[{"name":"html"}]',
    finalUrl: 'https://rescan.example/',
    title: 'Before',
    ogImage: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
    modules: null,
  })
  await store.recordNsfwClassification({
    domain: 'rescan.example',
    nsfwLabel: 'suggestive',
    nsfwScore: 0.66,
    nsfwCategories: '{"Sexy":0.66}',
    vision: null,
  })

  await store.recordRescanImage({
    domain: 'rescan.example',
    finalUrl: 'https://rescan.example/',
    title: 'Rescanned',
    ogImage: null,
    screenshotKey: '/k/rescan.jpg',
    ogImageKey: null,
    nsfwLabel: 'safe',
    nsfwScore: null,
    nsfwCategories: '{"model":"gemini"}',
    nsfwClassifiedAt: 4242,
    vision: { model: 'gemini', safety: 'safe', capture: 'cookie-wall', category: 'blog', altText: 'A blog' },
    error: null,
  })

  const row = await store.getScan('rescan.example')
  assert.equal(row?.nsfw_label, 'safe')
  assert.equal(row?.nsfw_score, null)
  assert.equal(row?.nsfw_categories, '{"model":"gemini"}')
  assert.equal(row?.nsfw_classified_at, 4242)
  assert.equal(row?.alt_text, 'A blog')
  assert.equal(row?.capture_quality, 'cookie-wall')
  assert.equal(row?.site_category, 'blog')
  assert.equal(row?.vision_model, 'gemini')
  assert.equal(row?.title, 'Rescanned')
  assert.equal(row?.is_nuxt, 1)
  assert.equal(row?.confidence, 12)
  assert.equal(row?.signals, '[{"name":"html"}]')
})

test('a rescan that could not classify leaves the existing classification alone', async () => {
  await store.recordRescanImage({
    domain: 'rescan.example',
    finalUrl: 'https://rescan.example/',
    title: null,
    ogImage: null,
    screenshotKey: null,
    ogImageKey: null,
    nsfwLabel: null,
    nsfwScore: null,
    nsfwCategories: null,
    nsfwClassifiedAt: null,
    vision: null,
    error: 'screenshot: scanner unavailable',
  })

  const row = await store.getScan('rescan.example')
  assert.equal(row?.nsfw_label, 'safe')
  assert.equal(row?.nsfw_categories, '{"model":"gemini"}')
  assert.equal(row?.nsfw_classified_at, 4242)
  assert.equal(row?.alt_text, 'A blog')
  assert.equal(row?.capture_quality, 'cookie-wall')
  assert.equal(row?.site_category, 'blog')
  assert.equal(row?.vision_model, 'gemini')
  assert.equal(row?.title, 'Rescanned')
  assert.equal(row?.error, 'screenshot: scanner unavailable')

  await store.recordNsfwClassification({
    domain: 'rescan.example',
    nsfwLabel: 'suggestive',
    nsfwScore: 0.66,
    nsfwCategories: '{"Sexy":0.66}',
    vision: null,
  })
  await store.recordRescanImage({
    domain: 'rescan.example',
    finalUrl: 'https://rescan.example/',
    title: null,
    ogImage: null,
    screenshotKey: null,
    ogImageKey: null,
    nsfwLabel: null,
    nsfwScore: null,
    nsfwCategories: null,
    nsfwClassifiedAt: null,
    vision: null,
    error: 'screenshot: scanner unavailable',
  })
  assert.equal((await store.getScan('rescan.example'))?.nsfw_score, 0.66)
})

test('the module backfill lists unread confirmed hits and writes only modules', async () => {
  const detection = {
    isNuxt: true,
    nuxtVersion: '4.0.0',
    confidence: 10,
    signals: '[]',
    title: null,
    ogImage: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok' as const,
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
  }
  await store.recordDetection({ ...detection, domain: 'modules-a.example', finalUrl: 'https://modules-a.example/', modules: null })
  await store.recordDetection({ ...detection, domain: 'modules-b.example', finalUrl: 'https://modules-b.example/', modules: ['@nuxt/ui'] })
  await store.recordDetection({ ...detection, domain: 'modules-c.example', finalUrl: 'https://modules-c.example/', modules: null, isNuxt: false })

  const pending = (await store.listModuleBackfillRows()).filter(row => row.domain.startsWith('modules-'))
  assert.deepEqual(pending.map(row => row.domain), ['modules-a.example'])
  const all = (await store.listModuleBackfillRows({ all: true })).filter(row => row.domain.startsWith('modules-'))
  assert.deepEqual(all.map(row => row.domain), ['modules-a.example', 'modules-b.example'])

  assert.equal(await store.recordModules('modules-a.example', []), true)
  const row = await store.getScan('modules-a.example')
  assert.deepEqual(row?.modules, [])
  assert.equal(row?.nuxt_version, '4.0.0')

  assert.equal(await store.recordModules('modules-c.example', ['@nuxt/ui']), false)
  assert.equal((await store.getScan('modules-c.example'))?.modules, null)
})

test('a full scan write keeps the modules of a hit it could not read and clears them on a non-Nuxt row', async () => {
  const base = (await store.getScan('vision.example'))!
  await store.recordScan({ ...base, domain: 'full-scan.example', modules: ['@nuxt/ui'] })
  await store.recordScan({ ...base, domain: 'full-scan.example', modules: null })
  assert.deepEqual((await store.getScan('full-scan.example'))?.modules, ['@nuxt/ui'])

  await store.recordScan({ ...base, domain: 'full-scan.example', modules: [] })
  assert.deepEqual((await store.getScan('full-scan.example'))?.modules, [])

  await store.recordScan({ ...base, domain: 'full-scan.example', modules: ['@nuxt/ui'] })
  await store.recordScan({ ...base, domain: 'full-scan.example', is_nuxt: 0, modules: null })
  assert.equal((await store.getScan('full-scan.example'))?.modules, null)
})
