import { test, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

process.env.DISCORD_WEBHOOK_URL = 'https://discord.test/webhook'
process.env.BLUESKY_SERVICE = 'https://bsky.test'
process.env.BLUESKY_IDENTIFIER = 'bot.test'
process.env.BLUESKY_APP_PASSWORD = 'pw'
process.env.BLUESKY_MIN_INTERVAL_MS = '900000'
process.env.SCANNER_URL = 'https://scanner.test'
process.env.SCANNER_TOKEN = 'scanner-token'
process.env.IMAGEKIT_URL_ENDPOINT = ''
delete process.env.VERCEL

const { createTestDb } = await import('../db/test-db.ts')
const store = await import('../store.ts')
const { handleDetect, handleCapture, handleNotify, handleReply, createInlinePublisher, idempotencyKey, RetryLater } = await import('./index.ts')
const { FirehoseBatcher } = await import('../firehose-batcher.ts')
const { publishFirehoseDetect, publishReplyTrigger } = await import('./firehose.ts')
const { flushPendingReplies, tryImmediateReply } = await import('./replies.ts')
type Db = import('../db/client.ts').Db
type Publisher = import('./index.ts').Publisher
type Topic = import('./index.ts').Topic
type Messages = import('./index.ts').Messages
type PublishOptions = import('./index.ts').PublishOptions

const BSKY_CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const VISION = { model: 'gemini-test', safety: 'safe', capture: 'ok', category: 'docs', altText: 'A docs page' }

const NUXT_HTML = `<!doctype html><html><head>
  <meta name="generator" content="Nuxt 4.3.0">
  <title>Nuxt site</title>
</head><body>
  <div id="__nuxt"></div>
  <script id="__NUXT_DATA__" type="application/json">[]</script>
</body></html>`

const PLAIN_HTML = `<!doctype html><html><head><title>Plain</title></head><body><p>hello</p></body></html>`

interface Recorded {
  topic: Topic
  message: Messages[Topic]
  options: PublishOptions | undefined
}

function recordingPublisher(): { publisher: Publisher, sent: Recorded[] } {
  const sent: Recorded[] = []
  const publisher: Publisher = {
    async send(topic, message, options) {
      sent.push({ topic: topic as Topic, message: message as Messages[Topic], options })
    },
  }
  return { publisher, sent }
}

const realFetch = globalThis.fetch
const net = { discord: 0, blueskyPosts: 0 }
const failing = { discord: false, bluesky: false }
let onDiscord: (() => void) | null = null
let scannerGate: (() => Promise<void>) | null = null
let pages: Record<string, { html: string, url?: string }> = {}

function withUrl(response: Response, url: string): Response {
  Object.defineProperty(response, 'url', { value: url })
  return response
}

let db: Db

before(async () => {
  db = await createTestDb()
  store.setDb(db)
})

beforeEach(async () => {
  await db.query(`DELETE FROM meta WHERE key = 'bluesky_next_post_at'`)
  net.discord = 0
  net.blueskyPosts = 0
  failing.discord = false
  failing.bluesky = false
  onDiscord = null
  scannerGate = null
  pages = {}
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://discord.test/webhook') {
      onDiscord?.()
      if (failing.discord) return new Response('unavailable', { status: 503 })
      net.discord++
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/xrpc/com.atproto.server.createSession')) {
      return Response.json({ did: 'did:plc:testbot', handle: 'bot.test', accessJwt: 'a', refreshJwt: 'r', active: true })
    }
    if (url.endsWith('/xrpc/com.atproto.repo.createRecord')) {
      if (failing.bluesky) return Response.json({ error: 'InternalServerError', message: 'unavailable' }, { status: 500 })
      net.blueskyPosts++
      return Response.json({ uri: `at://did:plc:testbot/app.bsky.feed.post/${net.blueskyPosts}`, cid: BSKY_CID })
    }
    if (url === 'https://scanner.test/capture') {
      await scannerGate?.()
      return Response.json({
        imageKey: '/shots/site.jpg',
        imageUrl: 'https://ik.test/shots/site.jpg',
        width: 1280,
        height: 800,
        bytes: 1000,
        capturedAt: Date.now(),
        nsfw: { label: 'safe', score: null, categories: { model: 'gemini-test' } },
        vision: VISION,
        error: null,
      })
    }
    const page = pages[url]
    if (page) {
      return withUrl(new Response(page.html, { status: 200, headers: { 'content-type': 'text/html' } }), page.url ?? url)
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

after(async () => {
  await db.close()
})

async function seedScan(domain: string, opts: { isNuxt?: boolean, scannedAt?: number, nuxtVersion?: string | null } = {}): Promise<void> {
  const isNuxt = opts.isNuxt ?? true
  await db.query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, nuxt_version, confidence, signals, final_url, title, outcome, http_status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ok', 200)
    ON CONFLICT (domain) DO UPDATE SET
      scanned_at = excluded.scanned_at,
      is_nuxt = excluded.is_nuxt,
      nuxt_version = excluded.nuxt_version,
      confidence = excluded.confidence,
      signals = excluded.signals,
      final_url = excluded.final_url,
      title = excluded.title
  `, [
    domain,
    opts.scannedAt ?? Date.now(),
    isNuxt ? 1 : 0,
    opts.nuxtVersion ?? (isNuxt ? '4.3.0' : null),
    isNuxt ? 15 : 0,
    '[]',
    `https://${domain}/`,
    domain,
  ])
}

function replyMessage(domain: string, suffix: string): Messages['reply'] {
  const uri = `at://did:plc:alice/app.bsky.feed.post/${suffix}`
  return { postUri: uri, postCid: BSKY_CID, rootUri: uri, rootCid: BSKY_CID, authorDid: 'did:plc:alice', domain }
}

test('detect publishes capture for a Nuxt hit and stores the merged detection', async () => {
  pages['https://detect-nuxt.example/'] = { html: NUXT_HTML }
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'detect-nuxt.example', reason: 'firehose' }, { publish: publisher })

  const scan = await store.getScan('detect-nuxt.example')
  assert.equal(scan?.is_nuxt, 1)
  assert.equal(scan?.nuxt_version, '4.3.0')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.topic, 'capture')
  assert.deepEqual(sent[0]!.message, {
    domain: 'detect-nuxt.example',
    finalUrl: 'https://detect-nuxt.example/',
    candidateOgImage: null,
  })
  assert.match(sent[0]!.options!.idempotencyKey!, /^capture:detect-nuxt\.example:\d{4}-\d{2}-\d{2}$/)
  assert.equal((await store.lastVersionCheck('detect-nuxt.example'))?.nuxt_version, '4.3.0')

  pages['https://detect-nuxt.example/'] = { html: PLAIN_HTML }
  await handleDetect({ domain: 'detect-nuxt.example', reason: 'rescan' }, { publish: publisher })
  assert.equal((await store.getScan('detect-nuxt.example'))?.is_nuxt, 1)

  await handleDetect({ domain: 'detect-nuxt.example', reason: 'rescan' }, { publish: publisher })
  assert.equal((await store.getScan('detect-nuxt.example'))?.is_nuxt, 0)
})

test('detect publishes detection for the destination of a cross-domain redirect', async () => {
  pages['https://detect-redirect.example/'] = { html: PLAIN_HTML, url: 'https://detect-destination.example/' }
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'detect-redirect.example', reason: 'firehose' }, { publish: publisher })

  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.topic, 'detect')
  assert.deepEqual(sent[0]!.message, { domain: 'detect-destination.example', reason: 'redirect' })
  assert.match(sent[0]!.options!.idempotencyKey!, /^detect:redirect:detect-destination\.example:\d{4}-\d{2}-\d{2}$/)
})

test('detect skips a scan fresher than the rescan window', async () => {
  await seedScan('detect-fresh.example', { scannedAt: Date.now() })
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'detect-fresh.example', reason: 'firehose' }, { publish: publisher })

  assert.deepEqual(sent, [])
})

test('detect rescans a fresh row when the reason is rescan', async () => {
  await seedScan('detect-rescan.example', { scannedAt: Date.now() })
  pages['https://detect-rescan.example/'] = { html: NUXT_HTML }
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'detect-rescan.example', reason: 'rescan' }, { publish: publisher })

  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.topic, 'capture')
})

test('capture persists the scanner result and publishes notify', async () => {
  await seedScan('capture.example', { scannedAt: Date.now() })
  const { publisher, sent } = recordingPublisher()

  await handleCapture(
    { domain: 'capture.example', finalUrl: 'https://capture.example/', candidateOgImage: null },
    { publish: publisher },
  )

  const scan = await store.getScan('capture.example')
  assert.equal(scan?.screenshot_key, '/shots/site.jpg')
  assert.equal(scan?.nsfw_label, 'safe')
  assert.equal(scan?.alt_text, VISION.altText)
  assert.equal(scan?.vision_model, VISION.model)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.topic, 'notify')
  assert.deepEqual(sent[0]!.message, { domain: 'capture.example' })
  assert.match(sent[0]!.options!.idempotencyKey!, /^notify:capture\.example:\d{4}-\d{2}-\d{2}$/)
})

test('notify posts Discord and Bluesky once across two deliveries', async () => {
  await seedScan('notify-once.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const now = Date.now()

  await handleNotify({ domain: 'notify-once.example' }, { publish: publisher, now: () => now })
  await handleNotify({ domain: 'notify-once.example' }, { publish: publisher, now: () => now })

  assert.equal(net.discord, 1)
  assert.equal(net.blueskyPosts, 1)
})

test('a duplicate delivery for an already-posted domain does not consume the next slot', async () => {
  await seedScan('slot-dup.example', { scannedAt: Date.now() })
  await seedScan('slot-next.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const now = Date.now()

  await handleNotify({ domain: 'slot-dup.example' }, { publish: publisher, now: () => now })
  await handleNotify({ domain: 'slot-dup.example' }, { publish: publisher, now: () => now })

  await handleNotify({ domain: 'slot-next.example' }, { publish: publisher, now: () => now + 900_000 })

  assert.equal(net.blueskyPosts, 2)
})

test('notify reserves the Bluesky slot atomically and retries only the blocked domain', async () => {
  await seedScan('slot-a.example', { scannedAt: Date.now() })
  await seedScan('slot-b.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const now = Date.now()

  const results = await Promise.allSettled([
    handleNotify({ domain: 'slot-a.example' }, { publish: publisher, now: () => now }),
    handleNotify({ domain: 'slot-b.example' }, { publish: publisher, now: () => now }),
  ])

  const rejected = results.filter(r => r.status === 'rejected')
  assert.equal(rejected.length, 1)
  const error = (rejected[0] as PromiseRejectedResult).reason
  assert.ok(error instanceof RetryLater)
  assert.equal(error.afterSeconds, 900)
  assert.equal(net.discord, 2)
  assert.equal(net.blueskyPosts, 1)

  const blocked = results[0]!.status === 'rejected' ? 'slot-a.example' : 'slot-b.example'
  await handleNotify({ domain: blocked }, { publish: publisher, now: () => now + 900_000 })

  assert.equal(net.discord, 2)
  assert.equal(net.blueskyPosts, 2)
})

test('a failed channel is retried on redelivery without reposting the one that posted', async () => {
  await seedScan('notify-retry.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const now = Date.now()

  failing.discord = true
  await assert.rejects(handleNotify({ domain: 'notify-retry.example' }, { publish: publisher, now: () => now }), /discord failed/)
  assert.equal(net.discord, 0)
  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasNotified('notify-retry.example', 'discord'), false)

  failing.discord = false
  await handleNotify({ domain: 'notify-retry.example' }, { publish: publisher, now: () => now })
  assert.equal(net.discord, 1)
  assert.equal(net.blueskyPosts, 1)
})

test('notify skips Discord without a claim when no webhook is configured', async () => {
  await seedScan('notify-no-discord.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const { config } = await import('../config.ts')
  const mutable = config as { discordWebhookUrl: string }
  const webhook = mutable.discordWebhookUrl
  mutable.discordWebhookUrl = ''
  try {
    await handleNotify({ domain: 'notify-no-discord.example' }, { publish: publisher })
  }
  finally {
    mutable.discordWebhookUrl = webhook
  }
  assert.equal(await store.hasNotified('notify-no-discord.example', 'discord'), false)
  assert.equal(net.blueskyPosts, 1)
})

function withFailingWrites(fails: (sql: string, params: unknown[]) => boolean, times: number): () => void {
  let remaining = times
  const wrapped: Db = {
    query: (sql, params = []) => {
      if (remaining > 0 && fails(sql, params)) {
        remaining--
        return Promise.reject(new Error('connection lost'))
      }
      return db.query(sql, params)
    },
    one: (sql, params) => db.one(sql, params),
    exec: sql => db.exec(sql),
    transaction: fn => db.transaction(fn),
    close: () => db.close(),
  }
  store.setDb(wrapped)
  return () => store.setDb(db)
}

const marksDiscordPosted = (sql: string, params: unknown[]) => sql.includes('SET posted_at') && params[2] === 'discord'

test('a confirmed post whose completion write fails once is still recorded', async () => {
  await seedScan('mark-retry.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const restore = withFailingWrites(marksDiscordPosted, 1)
  try {
    await handleNotify({ domain: 'mark-retry.example' }, { publish: publisher })
  }
  finally {
    restore()
  }
  const row = await db.one<{ posted_at: number | null }>(
    'SELECT posted_at FROM notifications WHERE domain = $1 AND channel = $2',
    ['mark-retry.example', 'discord'],
  )
  assert.ok(row?.posted_at)
  assert.equal(net.discord, 1)
})

test('a confirmed post is never sent again when its completion write keeps failing', async () => {
  await seedScan('mark-lost.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const restore = withFailingWrites(marksDiscordPosted, 10)
  try {
    await handleNotify({ domain: 'mark-lost.example' }, { publish: publisher })
  }
  finally {
    restore()
  }
  assert.equal(await store.hasNotified('mark-lost.example', 'discord'), true)

  await handleNotify({ domain: 'mark-lost.example' }, { publish: publisher })
  assert.equal(net.discord, 1)
})

async function blueskySlot(): Promise<string | undefined> {
  return (await db.one<{ value: string }>(`SELECT value FROM meta WHERE key = 'bluesky_next_post_at'`))?.value
}

test('the Bluesky slot is reserved from the time of the reservation', async () => {
  await seedScan('slot-clock.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  let clock = 1_800_000_000_000
  onDiscord = () => { clock += 60_000 }

  await handleNotify({ domain: 'slot-clock.example' }, { publish: publisher, now: () => clock })

  assert.equal(await blueskySlot(), String(1_800_000_000_000 + 60_000 + 900_000))
})

test('a failed Bluesky post hands the slot back for the next domain', async () => {
  await seedScan('slot-failed.example', { scannedAt: Date.now() })
  await seedScan('slot-after.example', { scannedAt: Date.now() })
  const { publisher } = recordingPublisher()
  const now = Date.now()

  failing.bluesky = true
  await assert.rejects(handleNotify({ domain: 'slot-failed.example' }, { publish: publisher, now: () => now }), /bluesky failed/)
  assert.equal(await blueskySlot(), undefined)

  failing.bluesky = false
  await handleNotify({ domain: 'slot-after.example' }, { publish: publisher, now: () => now })
  assert.equal(net.blueskyPosts, 1)
})

test('a failure reserving the Bluesky slot releases the Bluesky claim', async () => {
  await seedScan('slot-error.example', { scannedAt: Date.now() })
  await db.query(`INSERT INTO meta (key, value, updated_at) VALUES ('bluesky_next_post_at', 'not-a-number', 0)`)
  const { publisher } = recordingPublisher()

  await assert.rejects(handleNotify({ domain: 'slot-error.example' }, { publish: publisher }))

  assert.equal(await store.hasNotified('slot-error.example', 'bluesky'), false)
})

test('reply answers an @-mention from a fresh scan without publishing detection', async () => {
  await seedScan('reply-fresh.example', { scannedAt: Date.now() })
  const { publisher, sent } = recordingPublisher()

  await handleReply(replyMessage('reply-fresh.example', 'fresh'), { publish: publisher })

  assert.equal(net.blueskyPosts, 1)
  assert.deepEqual(sent, [])
  assert.equal(await store.hasReplied('at://did:plc:alice/app.bsky.feed.post/fresh', 'reply-fresh.example'), true)
})

test('reply records a request and the scan flushes it after detection and capture', async () => {
  await seedScan('reply-stale.example', { scannedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 })
  pages['https://reply-stale.example/'] = { html: NUXT_HTML }
  const { publisher, sent } = recordingPublisher()

  await handleReply(replyMessage('reply-stale.example', 'stale'), { publish: publisher })

  assert.equal(net.blueskyPosts, 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.topic, 'detect')
  assert.deepEqual(sent[0]!.message, { domain: 'reply-stale.example', reason: 'reply' })
  assert.match(sent[0]!.options!.idempotencyKey!, /^detect:reply:reply-stale\.example:\d{4}-\d{2}-\d{2}$/)
  assert.equal(await store.hasReplied('at://did:plc:alice/app.bsky.feed.post/stale', 'reply-stale.example'), false)

  await handleDetect(sent[0]!.message as Messages['detect'], { publish: publisher })
  assert.equal(sent[1]!.topic, 'capture')

  await handleCapture(sent[1]!.message as Messages['capture'], { publish: publisher })
  assert.equal(sent[2]!.topic, 'notify')
  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied('at://did:plc:alice/app.bsky.feed.post/stale', 'reply-stale.example'), true)
})

test('a fresh scan short-circuits reply detection but still flushes the pending request', async () => {
  const domain = 'reply-race.example'
  await seedScan(domain, { scannedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 })
  const { publisher } = recordingPublisher()

  await handleReply(replyMessage(domain, 'race'), { publish: publisher })
  assert.equal(net.blueskyPosts, 0)

  await seedScan(domain, { scannedAt: Date.now() })
  await handleDetect({ domain, reason: 'reply' }, { publish: publisher })

  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied('at://did:plc:alice/app.bsky.feed.post/race', domain), true)
})

async function pendingReply(domain: string, suffix: string): Promise<Messages['reply']> {
  const message = replyMessage(domain, suffix)
  await store.recordReplyRequest(message)
  return message
}

test('two overlapping flushes of the same domain post the reply once', async () => {
  const domain = 'reply-overlap.example'
  await seedScan(domain, { scannedAt: Date.now() })
  const message = await pendingReply(domain, 'overlap')

  await Promise.all([flushPendingReplies(domain), flushPendingReplies(domain)])

  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied(message.postUri, domain), true)
})

test('a failed reply releases its claim so the next flush sends it', async () => {
  const domain = 'reply-retry.example'
  await seedScan(domain, { scannedAt: Date.now() })
  const message = await pendingReply(domain, 'retry')

  failing.bluesky = true
  await flushPendingReplies(domain)
  assert.equal(await store.hasReplied(message.postUri, domain), false)

  failing.bluesky = false
  await flushPendingReplies(domain)
  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied(message.postUri, domain), true)
})

test('a sent reply whose completion write keeps failing is not sent again', async () => {
  const domain = 'reply-lost.example'
  await seedScan(domain, { scannedAt: Date.now() })
  await pendingReply(domain, 'lost')

  const restore = withFailingWrites(sql => sql.includes('SET replied_at'), 10)
  try {
    await flushPendingReplies(domain)
  }
  finally {
    restore()
  }
  await flushPendingReplies(domain)
  assert.equal(net.blueskyPosts, 1)
})

test('an immediate reply records the request before posting', async () => {
  const domain = 'reply-immediate.example'
  await seedScan(domain, { scannedAt: Date.now() })
  const message = replyMessage(domain, 'immediate')

  failing.bluesky = true
  assert.equal(await tryImmediateReply(message, domain, message.authorDid, Date.now()), false)

  const rows = await db.query<{ replied_at: number | null, claimed_at: number | null }>(
    'SELECT replied_at, claimed_at FROM reply_requests WHERE post_uri = $1 AND domain = $2',
    [message.postUri, domain],
  )
  assert.deepEqual(rows, [{ replied_at: null, claimed_at: null }])
})

test('two overlapping immediate replies to the same mention post once', async () => {
  const domain = 'reply-immediate-overlap.example'
  await seedScan(domain, { scannedAt: Date.now() })
  const message = replyMessage(domain, 'immediate-overlap')
  const now = Date.now()

  await Promise.all([
    tryImmediateReply(message, domain, message.authorDid, now),
    tryImmediateReply(message, domain, message.authorDid, now),
  ])

  assert.equal(net.blueskyPosts, 1)
})

test('the inline publisher runs the chain in process and schedules RetryLater', async () => {
  pages['https://inline-chain.example/'] = { html: NUXT_HTML }
  pages['https://inline-retry.example/'] = { html: NUXT_HTML }
  const publish = createInlinePublisher()

  await publish.send('detect', { domain: 'inline-chain.example', reason: 'firehose' })

  const scan = await store.getScan('inline-chain.example')
  assert.equal(scan?.is_nuxt, 1)
  assert.equal(scan?.screenshot_key, '/shots/site.jpg')
  assert.equal(net.discord, 1)
  assert.equal(net.blueskyPosts, 1)

  await publish.send('detect', { domain: 'inline-retry.example', reason: 'firehose' })
  assert.equal((await store.getScan('inline-retry.example'))?.screenshot_key, '/shots/site.jpg')
  assert.equal(net.discord, 2)
  assert.equal(net.blueskyPosts, 1)
})

test('the inline publisher routes follow-up messages through the downstream publisher', async () => {
  pages['https://inline-filter.example/'] = { html: NUXT_HTML }
  const dropped: Topic[] = []
  let inline: Publisher
  const filter: Publisher = {
    async send(topic, message, options) {
      if (topic === 'notify') {
        dropped.push(topic)
        return
      }
      await inline.send(topic, message, options)
    },
  }
  inline = createInlinePublisher({ downstream: () => filter })

  await inline.send('detect', { domain: 'inline-filter.example', reason: 'firehose' })

  assert.equal((await store.getScan('inline-filter.example'))?.screenshot_key, '/shots/site.jpg')
  assert.deepEqual(dropped, ['notify'])
  assert.equal(net.discord, 0)
  assert.equal(net.blueskyPosts, 0)
})

test('the inline publisher runs at most two captures at once', async () => {
  const domains = ['cap-1', 'cap-2', 'cap-3', 'cap-4', 'cap-5'].map(d => `${d}.example`)
  for (const domain of domains) await seedScan(domain, { scannedAt: Date.now() })
  let inflight = 0
  let peak = 0
  scannerGate = async () => {
    inflight++
    peak = Math.max(peak, inflight)
    await new Promise(resolve => setTimeout(resolve, 20))
    inflight--
  }
  const quiet: Publisher = { send: async () => {} }
  const publish = createInlinePublisher({ downstream: () => quiet })

  await Promise.all(domains.map(domain => publish.send('capture', { domain, finalUrl: `https://${domain}/`, candidateOgImage: null })))

  assert.equal(peak, 2)
  for (const domain of domains) assert.equal((await store.getScan(domain))?.screenshot_key, '/shots/site.jpg')
})

test('a detect that publishes a nested detect does not wait on its own slot', { timeout: 5000 }, async () => {
  pages['https://nested-from.example/'] = { html: PLAIN_HTML, url: 'https://nested-to.example/' }
  pages['https://nested-to.example/'] = { html: PLAIN_HTML }
  const publish = createInlinePublisher({ concurrency: { detect: 1 } })

  await publish.send('detect', { domain: 'nested-from.example', reason: 'firehose' })

  assert.equal((await store.getScan('nested-to.example'))?.is_nuxt, 0)
})

test('duplicate detect delivery does not repeat the publish', async () => {
  pages['https://dup-detect.example/'] = { html: NUXT_HTML }
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'dup-detect.example', reason: 'firehose' }, { publish: publisher })
  await handleDetect({ domain: 'dup-detect.example', reason: 'firehose' }, { publish: publisher })

  assert.deepEqual(sent.map(s => s.topic), ['capture'])
})

test('duplicate capture delivery keeps the same key and notifications post once', async () => {
  await seedScan('dup-capture.example', { scannedAt: Date.now() })
  const { publisher, sent } = recordingPublisher()
  const message: Messages['capture'] = {
    domain: 'dup-capture.example',
    finalUrl: 'https://dup-capture.example/',
    candidateOgImage: null,
  }
  const now = Date.now()

  await handleCapture(message, { publish: publisher, now: () => now })
  await handleCapture(message, { publish: publisher, now: () => now })

  assert.deepEqual(sent.map(s => s.topic), ['notify', 'notify'])
  assert.equal(sent[0]!.options!.idempotencyKey, sent[1]!.options!.idempotencyKey)

  await handleNotify({ domain: 'dup-capture.example' }, { publish: publisher })
  await handleNotify({ domain: 'dup-capture.example' }, { publish: publisher })
  assert.equal(net.discord, 1)
  assert.equal(net.blueskyPosts, 1)
})

test('duplicate reply delivery records one request and reuses the detection key', async () => {
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('dup-reply.example', 'dup')
  const now = Date.now()

  await handleReply(message, { publish: publisher, now: () => now })
  await handleReply(message, { publish: publisher, now: () => now })

  assert.deepEqual(sent.map(s => s.topic), ['detect', 'detect'])
  assert.equal(sent[0]!.options!.idempotencyKey, sent[1]!.options!.idempotencyKey)
  const rows = await db.query<{ post_uri: string }>(
    'SELECT post_uri FROM reply_requests WHERE domain = $1',
    ['dup-reply.example'],
  )
  assert.equal(rows.length, 1)
})

test('idempotency keys are stable within a UTC day and differ across days and domains', () => {
  const now = Date.UTC(2026, 11, 4, 10, 0, 0)
  const sameDay = Date.UTC(2026, 11, 4, 23, 59, 59)
  const nextDay = Date.UTC(2026, 11, 5, 0, 0, 0)

  const message: Messages['detect'] = { domain: 'keys.example', reason: 'firehose' }
  const other: Messages['detect'] = { domain: 'other.example', reason: 'firehose' }

  assert.equal(idempotencyKey('detect', message, now), idempotencyKey('detect', message, sameDay))
  assert.equal(idempotencyKey('detect', message, now), 'detect:firehose:keys.example:2026-12-04')
  assert.notEqual(idempotencyKey('detect', message, now), idempotencyKey('detect', { domain: 'keys.example', reason: 'reply' }, now))
  assert.notEqual(idempotencyKey('detect', message, now), idempotencyKey('detect', { domain: 'keys.example', reason: 'submit' }, now))
  assert.notEqual(idempotencyKey('detect', message, now), idempotencyKey('detect', message, nextDay))
  assert.notEqual(idempotencyKey('detect', message, now), idempotencyKey('detect', other, now))
  assert.notEqual(idempotencyKey('detect', message, now), idempotencyKey('notify', { domain: 'keys.example' }, now))

  const replyA = replyMessage('keys.example', 'a')
  const replyB = replyMessage('keys.example', 'b')
  assert.equal(idempotencyKey('reply', replyA, now), `reply:${replyA.postUri}:keys.example:2026-12-04`)
  assert.notEqual(idempotencyKey('reply', replyA, now), idempotencyKey('reply', replyB, now))
})

test('a mention whose publish fails is left as a pending reply', async () => {
  const message = replyMessage('trigger-down.example', 'down')
  const down: Publisher = { send: async () => { throw new Error('queue unavailable') } }

  await assert.rejects(publishReplyTrigger(down, message, Date.now()), /queue unavailable/)

  const pending = await store.pendingRepliesForDomain('trigger-down.example')
  assert.deepEqual(pending.map(row => row.post_uri), [message.postUri])
})

test('the firehose flush publishes detection for exactly the stale domains', async () => {
  const now = Date.now()
  await seedScan('flush-fresh.example', { scannedAt: now - 500 })
  await seedScan('flush-stale.example', { scannedAt: now - 5000 })
  const { publisher, sent } = recordingPublisher()

  const batcher = new FirehoseBatcher({
    db,
    flushMs: 60_000,
    rescanAfterMs: 1000,
    now: () => now,
    enqueue: domain => publishFirehoseDetect(publisher, domain, now),
  })
  batcher.record('flush-fresh.example')
  batcher.record('flush-stale.example')
  batcher.record('flush-never.example')
  await batcher.flush()
  batcher.stop()

  assert.deepEqual(sent.map(s => s.message.domain as string).sort(), ['flush-never.example', 'flush-stale.example'])
  for (const entry of sent) {
    const message = entry.message as Messages['detect']
    assert.equal(message.reason, 'firehose')
    assert.equal(entry.options!.idempotencyKey, idempotencyKey('detect', message, now))
  }
})
