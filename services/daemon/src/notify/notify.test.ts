import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'

process.env.IMAGEKIT_URL_ENDPOINT = 'https://ik.test'
process.env.DISCORD_WEBHOOK_URL = 'https://discord.test/webhook'
process.env.BLUESKY_SERVICE = 'https://bsky.test'
process.env.BLUESKY_IDENTIFIER = 'bot.test'
process.env.BLUESKY_APP_PASSWORD = 'pw'

const { notifyBluesky } = await import('./bluesky.ts')
const { notifyDiscord } = await import('./discord.ts')
const { replyWithScan } = await import('./bluesky-reply.ts')
const { choosePostImage, postImageUrl } = await import('./image.ts')
type ScanOutcome = import('../scan/index.ts').ScanOutcome
type ScanRow = import('../store.ts').ScanRow
type PostImageInput = import('./image.ts').PostImageInput

const BSKY_CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'

interface Fetched {
  images: string[]
  posts: Array<Record<string, unknown>>
  discord: FormData[]
}

const realFetch = globalThis.fetch
let fetched: Fetched
let missingImages: Set<string>

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

async function requestText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof init?.body === 'string') return init.body
  if (input instanceof Request) return input.clone().text()
  return ''
}

async function requestForm(input: RequestInfo | URL, init?: RequestInit): Promise<FormData> {
  if (input instanceof Request) return input.clone().formData()
  return init!.body as FormData
}

beforeEach(() => {
  fetched = { images: [], posts: [], discord: [] }
  missingImages = new Set()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/xrpc/com.atproto.server.createSession')) {
      return json({ did: 'did:plc:testbot', handle: 'bot.test', accessJwt: 'a', refreshJwt: 'r', active: true })
    }
    if (url.endsWith('/xrpc/com.atproto.repo.uploadBlob')) {
      return json({ blob: { $type: 'blob', ref: { $link: BSKY_CID }, mimeType: 'image/jpeg', size: 1000 } })
    }
    if (url.endsWith('/xrpc/com.atproto.repo.createRecord')) {
      const body = JSON.parse(await requestText(input, init)) as { record: Record<string, unknown> }
      fetched.posts.push(body.record)
      return json({ uri: `at://did:plc:testbot/app.bsky.feed.post/${fetched.posts.length}`, cid: BSKY_CID })
    }
    if (url === 'https://discord.test/webhook') {
      fetched.discord.push(await requestForm(input, init))
      return new Response(null, { status: 204 })
    }
    if (missingImages.has(url)) return new Response('missing', { status: 404 })
    fetched.images.push(url)
    return new Response('image-bytes', { status: 200, headers: { 'content-type': 'image/jpeg' } })
  }) as typeof fetch
})

after(() => {
  globalThis.fetch = realFetch
})

const SCREENSHOT_KEY = '/shots/example.com.jpg'
const SCREENSHOT_URL = 'https://ik.test/shots/example.com.jpg'
const OG_KEY = '/og/example.com.png'
const OG_URL = 'https://ik.test/og/example.com.png'
const OG_UPSTREAM = 'https://example.com/og.png'

const BASE_OUTCOME: ScanOutcome = {
  domain: 'example.com',
  detection: { isNuxt: true, confidence: 15, nuxtVersion: '4.3.0', signals: [] },
  outcome: 'ok',
  blockSignal: null,
  httpStatus: 200,
  hostingPlatform: null,
  hostingCdn: null,
  finalUrl: 'https://example.com/',
  title: 'Example',
  description: null,
  ogImage: null,
  screenshotKey: SCREENSHOT_KEY,
  ogImageKey: null,
  nsfwLabel: null,
  nsfwScore: null,
  nsfwCategories: null,
  nsfwClassifiedAt: null,
  captureQuality: null,
  vision: null,
  redirectedTo: null,
  error: null,
}

function outcome(overrides: Partial<ScanOutcome> = {}): ScanOutcome {
  return { ...BASE_OUTCOME, ...overrides }
}

const BASE_ROW: ScanRow = {
  domain: 'example.com',
  scanned_at: 1_800_000_000_000,
  is_nuxt: 1,
  nuxt_version: '4.3.0',
  confidence: 15,
  signals: '[]',
  final_url: 'https://example.com/',
  title: 'Example',
  og_image: null,
  redirected_to: null,
  error: null,
  outcome: 'ok',
  block_signal: null,
  http_status: 200,
  hosting_platform: null,
  hosting_cdn: null,
  screenshot_key: SCREENSHOT_KEY,
  og_image_key: null,
  nsfw_label: null,
  nsfw_score: null,
  nsfw_categories: null,
  nsfw_classified_at: null,
  alt_text: null,
  capture_quality: null,
  site_category: null,
  vision_model: null,
}

function scanRow(overrides: Partial<ScanRow> = {}): ScanRow {
  return { ...BASE_ROW, ...overrides }
}

const TARGET = {
  postUri: 'at://did:plc:alice/app.bsky.feed.post/1',
  postCid: BSKY_CID,
  rootUri: 'at://did:plc:alice/app.bsky.feed.post/1',
  rootCid: BSKY_CID,
}

function embedOf(post: Record<string, unknown>): { external: { thumb?: unknown } } {
  return post.embed as { external: { thumb?: unknown } }
}

function labelValues(post: Record<string, unknown>): string[] {
  const labels = post.labels as { $type?: string, values?: Array<{ val: string }> } | undefined
  if (!labels) return []
  assert.equal(labels.$type, 'com.atproto.label.defs#selfLabels')
  return labels.values?.map(v => v.val) ?? []
}

function discordPayload(form: FormData): { embeds: Array<{ image?: { url: string } }> } {
  return JSON.parse(String(form.get('payload_json')))
}

function attachedFiles(form: FormData): File[] {
  return form.getAll('files[0]').filter((v): v is File => v instanceof File)
}

const imageInput = (overrides: Partial<PostImageInput> = {}): PostImageInput => ({
  screenshotKey: null,
  ogImageKey: null,
  ogImage: null,
  captureQuality: null,
  ...overrides,
})

test('choosePostImage prefers the screenshot a channel wants', () => {
  assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY }), 'screenshot'), 'screenshot')
  assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY }), 'og-image'), 'screenshot')
  assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, ogImageKey: OG_KEY }), 'og-image'), 'og-image')
  assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, ogImageKey: OG_KEY }), 'screenshot'), 'screenshot')
})

test('choosePostImage drops a screenshot whose capture was not ok', () => {
  for (const captureQuality of ['cookie-wall', 'bot-challenge', 'error-page', 'blank', 'parked', 'login-wall', 'overlay']) {
    assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, captureQuality }), 'screenshot'), 'none')
    assert.equal(
      choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, ogImageKey: OG_KEY, captureQuality }), 'screenshot'),
      'og-image',
    )
    assert.equal(
      choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, ogImage: OG_UPSTREAM, captureQuality }), 'og-image'),
      'og-image',
    )
  }
})

test('choosePostImage treats an unclassified capture as usable', () => {
  assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, captureQuality: null }), 'screenshot'), 'screenshot')
  assert.equal(choosePostImage(imageInput({ screenshotKey: SCREENSHOT_KEY, captureQuality: 'ok' }), 'screenshot'), 'screenshot')
})

test('postImageUrl falls back to the upstream og:image', () => {
  assert.equal(postImageUrl(imageInput({ screenshotKey: SCREENSHOT_KEY }), 'screenshot'), SCREENSHOT_URL)
  assert.equal(postImageUrl(imageInput({ ogImageKey: OG_KEY, ogImage: OG_UPSTREAM }), 'og-image'), OG_URL)
  assert.equal(postImageUrl(imageInput({ ogImage: OG_UPSTREAM }), 'og-image'), OG_UPSTREAM)
  assert.equal(postImageUrl(imageInput(), 'none'), null)
})

test('a Bluesky post carries the porn self-label without any image', async () => {
  await notifyBluesky(outcome({ nsfwLabel: 'nsfw', captureQuality: 'cookie-wall' }))

  assert.equal(fetched.posts.length, 1)
  assert.deepEqual(labelValues(fetched.posts[0]!), ['porn'])
  assert.equal(embedOf(fetched.posts[0]!).external.thumb, undefined)
})

test('a Bluesky post keeps its label when it falls back to the og:image', async () => {
  await notifyBluesky(outcome({
    nsfwLabel: 'nsfw',
    captureQuality: 'login-wall',
    screenshotKey: SCREENSHOT_KEY,
    ogImageKey: OG_KEY,
  }))

  assert.deepEqual(fetched.images, [OG_URL])
  assert.deepEqual(labelValues(fetched.posts[0]!), ['porn'])
  assert.ok(embedOf(fetched.posts[0]!).external.thumb)
})

test('a suggestive Bluesky post gets the sexual self-label', async () => {
  await notifyBluesky(outcome({ nsfwLabel: 'suggestive' }))

  assert.deepEqual(labelValues(fetched.posts[0]!), ['sexual'])
})

test('a safe Bluesky post carries no self-labels', async () => {
  await notifyBluesky(outcome({ nsfwLabel: 'safe' }))

  assert.equal(fetched.posts[0]!.labels, undefined)
})

test('a Bluesky post never uploads an unusable screenshot', async () => {
  await notifyBluesky(outcome({
    captureQuality: 'bot-challenge',
    screenshotKey: SCREENSHOT_KEY,
    ogImageKey: OG_KEY,
  }))

  assert.deepEqual(fetched.images, [OG_URL])
})

test('a reply keeps the self-label when its thumb upload fails', async () => {
  missingImages.add(SCREENSHOT_URL)

  const posted = await replyWithScan(TARGET, 'example.com', scanRow({ nsfw_label: 'nsfw' }))

  assert.equal(posted, true)
  assert.deepEqual(labelValues(fetched.posts[0]!), ['porn'])
  assert.equal(embedOf(fetched.posts[0]!).external.thumb, undefined)
})

test('a reply posts the og:image when the capture is unusable and labels it', async () => {
  const posted = await replyWithScan(TARGET, 'example.com', scanRow({
    nsfw_label: 'nsfw',
    capture_quality: 'error-page',
    og_image_key: OG_KEY,
  }))

  assert.equal(posted, true)
  assert.deepEqual(fetched.images, [OG_URL])
  assert.deepEqual(labelValues(fetched.posts[0]!), ['porn'])
})

test('a stored capture quality gates the image a notification posts', async () => {
  const { outcomeFromScan } = await import('../pipeline/outcome.ts')

  const posted = await notifyBluesky(outcomeFromScan(scanRow({
    nsfw_label: 'nsfw',
    capture_quality: 'cookie-wall',
    og_image_key: OG_KEY,
  })))

  assert.equal(posted, true)
  assert.deepEqual(fetched.images, [OG_URL])
  assert.deepEqual(labelValues(fetched.posts[0]!), ['porn'])
})

test('a reply with an unusable capture and no og:image posts no thumb and keeps the self-label', async () => {
  const posted = await replyWithScan(TARGET, 'example.com', scanRow({
    nsfw_label: 'suggestive',
    capture_quality: 'cookie-wall',
  }))

  assert.equal(posted, true)
  assert.deepEqual(fetched.images, [])
  assert.equal(embedOf(fetched.posts[0]!).external.thumb, undefined)
  assert.deepEqual(labelValues(fetched.posts[0]!), ['sexual'])
})

test('a Discord post attaches an NSFW image as a spoiler, never inline', async () => {
  await notifyDiscord(outcome({ nsfwLabel: 'nsfw' }))

  const form = fetched.discord[0]!
  assert.equal(attachedFiles(form)[0]?.name, 'SPOILER_example.com.jpg')
  assert.deepEqual(discordPayload(form).embeds[0]!.image, { url: 'attachment://SPOILER_example.com.jpg' })
  assert.doesNotMatch(String(form.get('payload_json')), /ik\.test/)
})

test('a Discord post spoilers the og:image when the capture is unusable', async () => {
  await notifyDiscord(outcome({
    nsfwLabel: 'nsfw',
    captureQuality: 'cookie-wall',
    ogImageKey: OG_KEY,
  }))

  const form = fetched.discord[0]!
  assert.deepEqual(fetched.images, [OG_URL])
  assert.equal(attachedFiles(form)[0]?.name, 'SPOILER_example.com.jpg')
  assert.doesNotMatch(String(form.get('payload_json')), /ik\.test/)
})

test('an NSFW Discord post with no usable image carries no embed thumbnail', async () => {
  await notifyDiscord(outcome({ nsfwLabel: 'nsfw', captureQuality: 'blank' }))

  const form = fetched.discord[0]!
  assert.deepEqual(attachedFiles(form), [])
  assert.equal(discordPayload(form).embeds[0]!.image, undefined)
})

test('a safe Discord post drops an unusable screenshot for the og:image', async () => {
  await notifyDiscord(outcome({ captureQuality: 'parked', ogImageKey: OG_KEY }))

  const form = fetched.discord[0]!
  assert.deepEqual(discordPayload(form).embeds[0]!.image, { url: OG_URL })
})

test('a safe Discord post with no usable image gets none', async () => {
  await notifyDiscord(outcome({ captureQuality: 'parked' }))

  const form = fetched.discord[0]!
  assert.equal(discordPayload(form).embeds[0]!.image, undefined)
})

test('a safe Discord post keeps preferring the og:image over a usable screenshot', async () => {
  await notifyDiscord(outcome({ ogImageKey: OG_KEY }))

  const form = fetched.discord[0]!
  assert.deepEqual(discordPayload(form).embeds[0]!.image, { url: OG_URL })
})

test('Discord truncates embed titles and version fields without splitting surrogate pairs', async () => {
  await notifyDiscord(outcome({
    title: `${'A'.repeat(254)}\u{1F600}BC`,
    detection: { isNuxt: true, confidence: 15, nuxtVersion: `3.${'9'.repeat(1100)}`, signals: [] },
  }))

  const payload = JSON.parse(String(fetched.discord[0]!.get('payload_json'))) as {
    embeds: Array<{ title: string, fields: Array<{ name: string, value: string }> }>
  }
  const title = payload.embeds[0]!.title
  assert.equal([...title].length, 256)
  assert.equal(title, `${'A'.repeat(254)}\u{1F600}\u2026`)
  const versionField = payload.embeds[0]!.fields.find(f => f.name === 'Version')!
  assert.equal([...versionField.value].length, 1024)
})
