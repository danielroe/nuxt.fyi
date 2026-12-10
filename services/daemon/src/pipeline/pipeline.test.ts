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
const { sweepOutbox, OUTBOX_BATCH_SIZE, OUTBOX_MIN_AGE_MS, OUTBOX_RETENTION_MS } = await import('./outbox.ts')
const { config } = await import('../config.ts')
const { persistOutcome } = await import('./persist.ts')
type OutboxRow = import('../store.ts').OutboxRow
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
let blueskyRecords: Array<{ text: string, embed?: { external?: { uri: string } } }> = []
const failing = { discord: false, bluesky: false }
let onDiscord: (() => void) | null = null
let scannerGate: (() => Promise<void>) | null = null
let pages: Record<string, { html: string, url?: string, status?: number, headers?: Record<string, string> }> = {}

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
  await db.query('DELETE FROM outbox')
  net.discord = 0
  net.blueskyPosts = 0
  blueskyRecords = []
  failing.discord = false
  failing.bluesky = false
  onDiscord = null
  scannerGate = null
  pages = {}
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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
      const body = input instanceof Request ? await input.clone().text() : String(init?.body ?? '{}')
      blueskyRecords.push((JSON.parse(body) as { record: typeof blueskyRecords[number] }).record)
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
      return withUrl(new Response(page.html, {
        status: page.status ?? 200,
        headers: { 'content-type': 'text/html', ...page.headers },
      }), page.url ?? url)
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
  assert.deepEqual(sent[0]!.message, { domain: 'detect-destination.example', reason: 'redirect', via: ['detect-redirect.example'] })
  assert.match(sent[0]!.options!.idempotencyKey!, /^detect:redirect:detect-redirect\.example>detect-destination\.example:\d{4}-\d{2}-\d{2}$/)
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
  assert.equal(blueskyRecords[0]!.text, 'reply-fresh.example is built with Nuxt v4.3.0.')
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

  const viaA: Messages['detect'] = { domain: 'keys.example', reason: 'redirect', via: ['a.example'] }
  const viaB: Messages['detect'] = { domain: 'keys.example', reason: 'redirect', via: ['b.example'] }
  assert.equal(idempotencyKey('detect', viaA, now), 'detect:redirect:a.example>keys.example:2026-12-04')
  assert.notEqual(idempotencyKey('detect', viaA, now), idempotencyKey('detect', viaB, now))
  assert.equal(idempotencyKey('detect', { domain: 'keys.example', reason: 'firehose', via: [] }, now), idempotencyKey('detect', message, now))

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

async function runQueued(sent: Recorded[], publisher: Publisher): Promise<void> {
  for (let i = 0; i < sent.length; i++) {
    const { topic, message } = sent[i]!
    if (topic === 'detect') await handleDetect(message as Messages['detect'], { publish: publisher })
    else if (topic === 'capture') await handleCapture(message as Messages['capture'], { publish: publisher })
  }
}

async function seedRedirect(domain: string, to: string, scannedAt = Date.now()): Promise<void> {
  await db.query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, final_url, redirected_to, outcome, http_status)
    VALUES ($1, $2, 0, 0, '[]', $3, $4, 'ok', 200)
    ON CONFLICT (domain) DO UPDATE SET scanned_at = excluded.scanned_at, redirected_to = excluded.redirected_to
  `, [domain, scannedAt, `https://${to}/`, to])
}

test('a reply for a redirecting domain is answered once the destination is captured', async () => {
  pages['https://via-source.example/'] = { html: PLAIN_HTML, url: 'https://via-dest.example/' }
  pages['https://via-dest.example/'] = { html: NUXT_HTML }
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('via-source.example', 'via')

  await handleReply(message, { publish: publisher })
  await runQueued(sent, publisher)

  assert.deepEqual(sent.map(s => [s.topic, s.message]), [
    ['detect', { domain: 'via-source.example', reason: 'reply' }],
    ['detect', { domain: 'via-dest.example', reason: 'reply', via: ['via-source.example'] }],
    ['capture', { domain: 'via-dest.example', finalUrl: 'https://via-dest.example/', candidateOgImage: null, via: ['via-source.example'] }],
    ['notify', { domain: 'via-dest.example' }],
  ])
  assert.match(sent[2]!.options!.idempotencyKey!, /^capture:via-source\.example>via-dest\.example:\d{4}-\d{2}-\d{2}$/)
  assert.equal(net.blueskyPosts, 1)
  assert.equal(blueskyRecords[0]!.text, 'via-source.example redirects to via-dest.example, which is built with Nuxt v4.3.0.')
  assert.equal(blueskyRecords[0]!.embed?.external?.uri, 'https://nuxt.fyi/hits/via-dest.example')
  assert.equal(await store.hasReplied(message.postUri, 'via-source.example'), true)
})

test('a firehose redirect answers replies pending on the source when the destination is not Nuxt', async () => {
  pages['https://via-plain-source.example/'] = { html: PLAIN_HTML, url: 'https://via-plain-dest.example/' }
  pages['https://via-plain-dest.example/'] = { html: PLAIN_HTML }
  const pending = await pendingReply('via-plain-source.example', 'via-plain')
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'via-plain-source.example', reason: 'firehose' }, { publish: publisher })
  assert.equal(net.blueskyPosts, 0)
  await runQueued(sent, publisher)

  assert.deepEqual(sent.map(s => s.message), [{ domain: 'via-plain-dest.example', reason: 'redirect', via: ['via-plain-source.example'] }])
  assert.equal(net.blueskyPosts, 1)
  assert.equal(blueskyRecords[0]!.text, `via-plain-source.example redirects to via-plain-dest.example, which as far as I can tell isn't built with Nuxt.`)
  assert.equal(await store.hasReplied(pending.postUri, 'via-plain-source.example'), true)
})

test('a reply for a redirecting domain is answered from a destination that is fresh in cache', async () => {
  pages['https://via-cached-source.example/'] = { html: PLAIN_HTML, url: 'https://via-cached-dest.example/' }
  const cachedAt = Date.now() - 60_000
  await seedScan('via-cached-dest.example', { scannedAt: cachedAt })
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('via-cached-source.example', 'via-cached')

  await handleReply(message, { publish: publisher })
  await runQueued(sent, publisher)

  assert.deepEqual(sent.map(s => s.message), [
    { domain: 'via-cached-source.example', reason: 'reply' },
    { domain: 'via-cached-dest.example', reason: 'reply', via: ['via-cached-source.example'] },
  ])
  assert.equal((await store.getScan('via-cached-dest.example'))?.scanned_at, cachedAt)
  assert.equal(net.blueskyPosts, 1)
  assert.equal(blueskyRecords[0]!.text, 'via-cached-source.example redirects to via-cached-dest.example, which is built with Nuxt v4.3.0.')
  assert.equal(blueskyRecords[0]!.embed?.external?.uri, 'https://nuxt.fyi/hits/via-cached-dest.example')
  assert.equal(await store.hasReplied(message.postUri, 'via-cached-source.example'), true)
})

test('replies pending anywhere on a two-hop redirect chain are answered by the final destination', async () => {
  pages['https://hop-a.example/'] = { html: PLAIN_HTML, url: 'https://hop-b.example/' }
  pages['https://hop-b.example/'] = { html: PLAIN_HTML, url: 'https://hop-c.example/' }
  pages['https://hop-c.example/'] = { html: NUXT_HTML }
  const middle = await pendingReply('hop-b.example', 'hop-b')
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('hop-a.example', 'hop-a')

  await handleReply(message, { publish: publisher })
  await runQueued(sent, publisher)

  assert.deepEqual(sent.map(s => s.message), [
    { domain: 'hop-a.example', reason: 'reply' },
    { domain: 'hop-b.example', reason: 'reply', via: ['hop-a.example'] },
    { domain: 'hop-c.example', reason: 'reply', via: ['hop-a.example', 'hop-b.example'] },
    { domain: 'hop-c.example', finalUrl: 'https://hop-c.example/', candidateOgImage: null, via: ['hop-a.example', 'hop-b.example'] },
    { domain: 'hop-c.example' },
  ])
  assert.match(sent[2]!.options!.idempotencyKey!, /^detect:reply:hop-a\.example>hop-b\.example>hop-c\.example:/)
  assert.equal(net.blueskyPosts, 2)
  assert.deepEqual(blueskyRecords.map(record => record.text).sort(), [
    'hop-a.example redirects to hop-c.example, which is built with Nuxt v4.3.0.',
    'hop-b.example redirects to hop-c.example, which is built with Nuxt v4.3.0.',
  ])
  assert.equal(await store.hasReplied(message.postUri, 'hop-a.example'), true)
  assert.equal(await store.hasReplied(middle.postUri, 'hop-b.example'), true)
})

test('a reply for a cached redirect is answered at once when the destination is fresh too', async () => {
  await seedRedirect('ptr-source.example', 'ptr-dest.example')
  await seedScan('ptr-dest.example', { scannedAt: Date.now() })
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('ptr-source.example', 'ptr')

  await handleReply(message, { publish: publisher })

  assert.deepEqual(sent, [])
  assert.equal(net.blueskyPosts, 1)
  assert.equal(blueskyRecords[0]!.text, 'ptr-source.example redirects to ptr-dest.example, which is built with Nuxt v4.3.0.')
  assert.equal(await store.hasReplied(message.postUri, 'ptr-source.example'), true)
})

test('a reply for a cached redirect with a stale destination rescans the destination', async () => {
  await seedRedirect('ptr-stale-source.example', 'ptr-stale-dest.example')
  await seedScan('ptr-stale-dest.example', { isNuxt: false, scannedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 })
  pages['https://ptr-stale-dest.example/'] = { html: PLAIN_HTML }
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('ptr-stale-source.example', 'ptr-stale')

  await handleReply(message, { publish: publisher })
  assert.equal(net.blueskyPosts, 0)
  await runQueued(sent, publisher)

  assert.deepEqual(sent.map(s => s.message), [
    { domain: 'ptr-stale-source.example', reason: 'reply' },
    { domain: 'ptr-stale-dest.example', reason: 'reply', via: ['ptr-stale-source.example'] },
  ])
  assert.equal((await store.getScan('ptr-stale-dest.example'))?.is_nuxt, 0)
  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied(message.postUri, 'ptr-stale-source.example'), true)
})

test('a redirect back into its own chain is not followed and answers the chain', async () => {
  pages['https://loop-b.example/'] = { html: PLAIN_HTML, url: 'https://loop-a.example/' }
  const pending = await pendingReply('loop-a.example', 'loop')
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'loop-b.example', reason: 'reply', via: ['loop-a.example'] }, { publish: publisher })

  assert.deepEqual(sent, [])
  assert.equal(blueskyRecords[0]!.text, 'loop-a.example redirects to loop-b.example, which redirects to loop-a.example.')
  assert.equal(await store.hasReplied(pending.postUri, 'loop-a.example'), true)
})

const failingPublisher: Publisher = { send: async () => { throw new Error('queue unavailable') } }

async function outboxRow(key: string): Promise<OutboxRow | undefined> {
  const rows = await db.query<OutboxRow>('SELECT * FROM outbox WHERE idempotency_key = $1', [key])
  assert.ok(rows.length <= 1)
  return rows[0]
}

test('a publish failure after the detection commit leaves an outbox row that the sweep publishes', async () => {
  pages['https://outbox-detect.example/'] = { html: NUXT_HTML }
  const now = Date.now()
  const capture: Messages['capture'] = { domain: 'outbox-detect.example', finalUrl: 'https://outbox-detect.example/', candidateOgImage: null }
  const key = idempotencyKey('capture', capture, now)

  await assert.rejects(
    handleDetect({ domain: 'outbox-detect.example', reason: 'firehose' }, { publish: failingPublisher, now: () => now }),
    /queue unavailable/,
  )

  assert.equal((await store.getScan('outbox-detect.example'))?.is_nuxt, 1)
  const row = await outboxRow(key)
  assert.equal(row?.topic, 'capture')
  assert.deepEqual(JSON.parse(row!.payload), capture)
  assert.equal(row?.published_at, null)
  assert.equal(row?.attempts, 1)
  assert.equal(row?.last_error, 'queue unavailable')

  const { publisher, sent } = recordingPublisher()
  assert.deepEqual(await sweepOutbox(publisher, now + OUTBOX_MIN_AGE_MS - 1), { published: 0, failed: 0, pruned: 0 })
  assert.equal(sent.length, 0)

  assert.deepEqual(await sweepOutbox(publisher, now + OUTBOX_MIN_AGE_MS + 1), { published: 1, failed: 0, pruned: 0 })
  assert.deepEqual(sent.map(s => [s.topic, s.message, s.options?.idempotencyKey]), [['capture', capture, key]])
  assert.ok((await outboxRow(key))?.published_at)
})

test('a detect redelivered after a failed publish hands off from the existing outbox row', async () => {
  pages['https://outbox-redeliver.example/'] = { html: NUXT_HTML }
  pages['https://outbox-redirect.example/'] = { html: PLAIN_HTML, url: 'https://outbox-redirect-dest.example/' }
  const now = Date.now()

  for (const domain of ['outbox-redeliver.example', 'outbox-redirect.example']) {
    const message: Messages['detect'] = { domain, reason: 'firehose' }
    await assert.rejects(handleDetect(message, { publish: failingPublisher, now: () => now }), /queue unavailable/)

    const { publisher, sent } = recordingPublisher()
    await handleDetect(message, { publish: publisher, now: () => now })
    await handleDetect(message, { publish: publisher, now: () => now })

    assert.equal(sent.length, 1)
    const key = sent[0]!.options!.idempotencyKey!
    const row = await outboxRow(key)
    assert.ok(row?.published_at)
    assert.equal(row?.attempts, 2)
  }
  const topics = (await db.query<{ topic: string }>('SELECT topic FROM outbox ORDER BY id')).map(r => r.topic)
  assert.deepEqual(topics, ['capture', 'detect'])
})

test('a capture redelivered after a failed notify publish reuses its outbox row', async () => {
  await seedScan('outbox-capture.example', { scannedAt: Date.now() })
  const message: Messages['capture'] = { domain: 'outbox-capture.example', finalUrl: 'https://outbox-capture.example/', candidateOgImage: null }
  const now = Date.now()

  await assert.rejects(handleCapture(message, { publish: failingPublisher, now: () => now }), /queue unavailable/)
  const key = idempotencyKey('notify', { domain: 'outbox-capture.example' }, now)
  assert.equal((await outboxRow(key))?.published_at, null)

  const { publisher, sent } = recordingPublisher()
  await handleCapture(message, { publish: publisher, now: () => now })

  assert.deepEqual(sent.map(s => s.options?.idempotencyKey), [key])
  assert.ok((await outboxRow(key))?.published_at)
})

async function stageDue(count: number, createdAt: number, prefix: string): Promise<string[]> {
  const keys: string[] = []
  for (let i = 0; i < count; i++) {
    const key = `notify:${prefix}-${i}.example:2026-01-01`
    await store.enqueueOutbox({ topic: 'notify', payload: JSON.stringify({ domain: `${prefix}-${i}.example` }), idempotencyKey: key }, createdAt + i)
    keys.push(key)
  }
  return keys
}

test('concurrent sweeps publish each row once', async () => {
  const keys = await stageDue(120, Date.now() - 10 * 60_000, 'sweep')
  const counts = new Map<string, number>()
  const slow: Publisher = {
    async send(_topic, _message, options) {
      await new Promise(resolve => setTimeout(resolve, 1))
      counts.set(options!.idempotencyKey!, (counts.get(options!.idempotencyKey!) ?? 0) + 1)
    },
  }

  const results = await Promise.all([sweepOutbox(slow), sweepOutbox(slow)])

  assert.equal(results[0].published + results[1].published, 120)
  assert.deepEqual([...counts.keys()].sort(), [...keys].sort())
  assert.ok([...counts.values()].every(count => count === 1))
  const left = await db.one<{ c: number }>('SELECT COUNT(*)::int AS c FROM outbox WHERE published_at IS NULL')
  assert.equal(left?.c, 0)
})

test('a sweep publishes oldest first and stops at the first failed send', async () => {
  const keys = await stageDue(3, Date.now() - 10 * 60_000, 'sweep-fail')
  const seen: string[] = []
  const flaky: Publisher = {
    async send(_topic, _message, options) {
      seen.push(options!.idempotencyKey!)
      if (seen.length === 2) throw new Error('queue unavailable')
    },
  }

  assert.deepEqual(await sweepOutbox(flaky), { published: 1, failed: 1, pruned: 0 })

  assert.deepEqual(seen, keys.slice(0, 2))
  assert.ok((await outboxRow(keys[0]!))?.published_at)
  assert.deepEqual(
    [await outboxRow(keys[1]!), await outboxRow(keys[2]!)].map(row => [row?.published_at, row?.attempts, row?.last_error]),
    [[null, 1, 'queue unavailable'], [null, 0, null]],
  )
})

test('a sweep prunes rows published more than a week ago', async () => {
  const now = Date.now()
  const [old, recent, stuck] = await stageDue(3, now - OUTBOX_RETENTION_MS - 60_000, 'prune')
  await store.markOutboxPublished(old!, now - OUTBOX_RETENTION_MS - 1)
  await store.markOutboxPublished(recent!, now - OUTBOX_RETENTION_MS + 60_000)
  const { publisher, sent } = recordingPublisher()

  assert.deepEqual(await sweepOutbox(publisher, now), { published: 1, failed: 0, pruned: 1 })

  assert.deepEqual(sent.map(s => s.options?.idempotencyKey), [stuck])
  assert.equal(await outboxRow(old!), undefined)
  assert.ok(await outboxRow(recent!))
  assert.ok((await outboxRow(stuck!))?.published_at)
})

test('a reply-triggered detect redelivered after a failed capture publish leaves the reply to the capture', async () => {
  pages['https://outbox-reply.example/'] = { html: NUXT_HTML }
  const pending = await pendingReply('outbox-reply.example', 'outbox-reply')
  const message: Messages['detect'] = { domain: 'outbox-reply.example', reason: 'reply' }

  await assert.rejects(handleDetect(message, { publish: failingPublisher }), /queue unavailable/)
  const { publisher, sent } = recordingPublisher()
  await handleDetect(message, { publish: publisher })

  assert.deepEqual(sent.map(s => s.topic), ['capture'])
  assert.equal(net.blueskyPosts, 0)

  await handleCapture(sent[0]!.message as Messages['capture'], { publish: publisher })
  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied(pending.postUri, 'outbox-reply.example'), true)
})

test('a detect redelivered after UTC midnight republishes the previous day\'s handoff', async () => {
  pages['https://outbox-midnight.example/'] = { html: NUXT_HTML }
  const pending = await pendingReply('outbox-midnight.example', 'outbox-midnight')
  const message: Messages['detect'] = { domain: 'outbox-midnight.example', reason: 'reply' }
  const beforeMidnight = new Date(new Date().toISOString().slice(0, 10)).getTime() - 30_000

  await assert.rejects(handleDetect(message, { publish: failingPublisher, now: () => beforeMidnight }), /queue unavailable/)
  const { publisher, sent } = recordingPublisher()
  await handleDetect(message, { publish: publisher, now: () => beforeMidnight + 60_000 })

  assert.deepEqual(sent.map(s => s.options?.idempotencyKey), [
    idempotencyKey('capture', { domain: 'outbox-midnight.example', finalUrl: 'https://outbox-midnight.example/', candidateOgImage: null }, beforeMidnight),
  ])
  assert.equal(await store.hasReplied(pending.postUri, 'outbox-midnight.example'), false)
})

test('a sweep moves past a published row it could not mark instead of resending it', async () => {
  const keys = await stageDue(OUTBOX_BATCH_SIZE + 5, Date.now() - 10 * 60_000, 'cursor')
  let remaining = 1
  const wrap = (inner: Db): Db => ({
    query: (sql, params = []) => {
      if (remaining > 0 && sql.includes('SET published_at')) {
        remaining--
        return Promise.reject(new Error('connection lost'))
      }
      return inner.query(sql, params)
    },
    one: (sql, params) => inner.one(sql, params),
    exec: sql => inner.exec(sql),
    transaction: fn => inner.transaction(tx => fn(wrap(tx))),
    close: () => inner.close(),
  })
  const { publisher, sent } = recordingPublisher()
  store.setDb(wrap(db))
  try {
    assert.deepEqual(await sweepOutbox(publisher), { published: keys.length, failed: 0, pruned: 0 })
  }
  finally {
    store.setDb(db)
  }

  assert.deepEqual(sent.map(s => s.options?.idempotencyKey), keys)
  assert.equal((await outboxRow(keys[0]!))?.published_at, null)
})

test('a firehose redirect into a cached destination answers pending replies only from a reply-fresh scan', async () => {
  await seedScan('cached-fresh-dest.example', { scannedAt: Date.now() - 60_000 })
  await seedScan('cached-old-dest.example', { scannedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 })
  const fresh = await pendingReply('cached-fresh-src.example', 'cached-fresh')
  const old = await pendingReply('cached-old-src.example', 'cached-old')
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'cached-fresh-dest.example', reason: 'redirect', via: ['cached-fresh-src.example'] }, { publish: publisher })
  await handleDetect({ domain: 'cached-old-dest.example', reason: 'redirect', via: ['cached-old-src.example'] }, { publish: publisher })

  assert.equal(sent.length, 0)
  assert.equal(net.blueskyPosts, 1)
  assert.equal(await store.hasReplied(fresh.postUri, 'cached-fresh-src.example'), true)
  assert.equal(await store.hasReplied(old.postUri, 'cached-old-src.example'), false)
})

test('a firehose redirect follows a cached redirect to the end of the chain', async () => {
  await seedRedirect('cached-mid.example', 'cached-end.example')
  await seedScan('cached-end.example', { scannedAt: Date.now() })
  const pending = await pendingReply('chain-src.example', 'chain')
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'cached-mid.example', reason: 'redirect', via: ['chain-src.example'] }, { publish: publisher })
  await runQueued(sent, publisher)

  assert.deepEqual(sent.map(s => s.message), [
    { domain: 'cached-end.example', reason: 'redirect', via: ['chain-src.example', 'cached-mid.example'] },
  ])
  assert.equal(blueskyRecords[0]!.text, 'chain-src.example redirects to cached-end.example, which is built with Nuxt v4.3.0.')
  assert.equal(await store.hasReplied(pending.postUri, 'chain-src.example'), true)
})

test('an immediate reply stops at a cached redirect loop or a skipped destination', async () => {
  await seedRedirect('cached-loop-a.example', 'cached-loop-b.example')
  await seedRedirect('cached-loop-b.example', 'cached-loop-a.example')
  await seedRedirect('cached-skip.example', 'bsky.app')
  const { publisher, sent } = recordingPublisher()
  const loop = replyMessage('cached-loop-a.example', 'cached-loop')
  const skip = replyMessage('cached-skip.example', 'cached-skip')

  await handleReply(loop, { publish: publisher })
  await handleReply(skip, { publish: publisher })

  assert.deepEqual(sent, [])
  assert.deepEqual(blueskyRecords.map(record => record.text), [
    'cached-loop-a.example redirects to cached-loop-b.example, which redirects to cached-loop-a.example.',
    'cached-skip.example redirects to bsky.app.',
  ])
  assert.equal(await store.hasReplied(loop.postUri, 'cached-loop-a.example'), true)
  assert.equal(await store.hasReplied(skip.postUri, 'cached-skip.example'), true)
})

test('a redirect to a skipped domain answers replies pending on the source', async () => {
  pages['https://skip-source.example/'] = { html: PLAIN_HTML, url: 'https://bsky.app/profile/someone' }
  const pending = await pendingReply('skip-source.example', 'skip')
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'skip-source.example', reason: 'firehose' }, { publish: publisher })

  assert.deepEqual(sent, [])
  assert.equal(blueskyRecords[0]!.text, 'skip-source.example redirects to bsky.app.')
  assert.equal(await store.hasReplied(pending.postUri, 'skip-source.example'), true)
})

test('a reply for a domain that redirects to an unreachable destination says so', async () => {
  pages['https://via-err-source.example/'] = { html: PLAIN_HTML, url: 'https://via-err-dest.example/' }
  const mocked = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).startsWith('https://via-err-dest.example/')) throw new Error('getaddrinfo ENOTFOUND')
    return mocked(input, init)
  }) as typeof fetch
  const { publisher, sent } = recordingPublisher()
  const message = replyMessage('via-err-source.example', 'via-err')

  await handleReply(message, { publish: publisher })
  await runQueued(sent, publisher)

  assert.ok((await store.getScan('via-err-dest.example'))?.error)
  assert.equal(blueskyRecords[0]!.text, `via-err-source.example redirects to via-err-dest.example, which I couldn't reach to check.`)
  assert.equal(await store.hasReplied(message.postUri, 'via-err-source.example'), true)
})

test('persistOutcome preserves a confirmed Nuxt hit and its images on transient fetch error', async () => {
  await store.recordDetection({
    domain: 'backfill-keep.example',
    isNuxt: true,
    nuxtVersion: '3.15.0',
    confidence: 10,
    signals: '[{"name":"div#__nuxt","weight":5}]',
    finalUrl: 'https://backfill-keep.example/',
    title: 'Backfill Keep',
    ogImage: 'https://backfill-keep.example/og.png',
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: 'vercel',
    hostingCdn: null,
  })
  await store.recordCapture({
    domain: 'backfill-keep.example',
    ogImage: 'https://backfill-keep.example/og.png',
    screenshotKey: '/shots/backfill-keep.jpg',
    ogImageKey: null,
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1000,
    error: null,
    vision: { model: 'gemini', safety: 'safe', capture: 'ok', category: 'saas', altText: 'Landing' },
  })

  await persistOutcome({
    domain: 'backfill-keep.example',
    detection: { isNuxt: false, confidence: 0, nuxtVersion: null, signals: [] },
    finalUrl: null,
    title: null,
    description: null,
    ogImage: null,
    screenshotKey: null,
    ogImageKey: null,
    nsfwLabel: null,
    nsfwScore: null,
    nsfwCategories: null,
    nsfwClassifiedAt: null,
    captureQuality: null,
    vision: null,
    redirectedTo: null,
    error: 'timeout',
    outcome: 'error',
    blockSignal: null,
    httpStatus: null,
    hostingPlatform: null,
    hostingCdn: null,
  })

  const row = await store.getScan('backfill-keep.example')
  assert.equal(row?.is_nuxt, 1)
  assert.equal(row?.nuxt_version, '3.15.0')
  assert.equal(row?.title, 'Backfill Keep')
  assert.equal(row?.screenshot_key, '/shots/backfill-keep.jpg')
  assert.equal(row?.nsfw_label, 'safe')
})

test('handleDetect retries an errored scan after errorRescanAfterMs instead of waiting 30 days', async () => {
  const now = 1_800_000_000_000
  await db.query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, error)
    VALUES ($1, $2, 0, 0, '[]', 'error', 'timeout')
  `, ['retry-err.example', now - config.errorRescanAfterMs - 1_000])
  pages['https://retry-err.example/'] = { html: NUXT_HTML }
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'retry-err.example', reason: 'submit' }, { publish: publisher, now: () => now })

  assert.equal((await store.getScan('retry-err.example'))?.is_nuxt, 1)
  assert.equal(sent[0]?.topic, 'capture')
})

test('persistOutcome preserves metadata and images on held downgrade', async () => {
  await store.recordDetection({
    domain: 'backfill-hold.example',
    isNuxt: true,
    nuxtVersion: '3.15.0',
    confidence: 10,
    signals: '[{"name":"div#__nuxt","weight":5}]',
    finalUrl: 'https://backfill-hold.example/',
    title: 'Original Nuxt Title',
    ogImage: 'https://backfill-hold.example/og.png',
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: 'vercel',
    hostingCdn: null,
  })
  await store.recordCapture({
    domain: 'backfill-hold.example',
    ogImage: 'https://backfill-hold.example/og.png',
    screenshotKey: '/shots/backfill-hold.jpg',
    ogImageKey: '/og/backfill-hold.png',
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1000,
    error: null,
    vision: { model: 'gemini', safety: 'safe', capture: 'ok', category: 'saas', altText: 'Landing' },
  })

  await persistOutcome({
    domain: 'backfill-hold.example',
    detection: { isNuxt: false, confidence: 0, nuxtVersion: null, signals: [] },
    finalUrl: 'https://backfill-hold.example/maintenance',
    title: 'Maintenance',
    description: null,
    ogImage: null,
    screenshotKey: null,
    ogImageKey: null,
    nsfwLabel: null,
    nsfwScore: null,
    nsfwCategories: null,
    nsfwClassifiedAt: null,
    captureQuality: null,
    vision: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
  })

  const row = await store.getScan('backfill-hold.example')
  assert.equal(row?.is_nuxt, 1)
  assert.equal(row?.title, 'Original Nuxt Title')
  assert.equal(row?.og_image, 'https://backfill-hold.example/og.png')
  assert.equal(row?.screenshot_key, '/shots/backfill-hold.jpg')
  assert.equal(row?.og_image_key, '/og/backfill-hold.png')
})

test('handleDetect skips capture handoff when a rescan of a Nuxt hit is blocked', async () => {
  await store.recordDetection({
    domain: 'walled-hit.example',
    isNuxt: true,
    nuxtVersion: '4.3.0',
    confidence: 10,
    signals: '[{"name":"div#__nuxt","weight":5}]',
    finalUrl: 'https://walled-hit.example/',
    title: 'Real Site',
    ogImage: 'https://walled-hit.example/og.png',
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: 'vercel',
    hostingCdn: null,
  })
  await store.recordCapture({
    domain: 'walled-hit.example',
    ogImage: 'https://walled-hit.example/og.png',
    screenshotKey: '/shots/walled-hit.jpg',
    ogImageKey: '/og/walled-hit.png',
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1000,
    error: null,
  })

  pages['https://walled-hit.example/'] = {
    html: '<title>Just a moment...</title>',
    status: 403,
    headers: { 'cf-mitigated': 'challenge' },
  }
  const { publisher, sent } = recordingPublisher()

  await handleDetect({ domain: 'walled-hit.example', reason: 'rescan' }, { publish: publisher })

  assert.deepEqual(sent, [])
  const row = await store.getScan('walled-hit.example')
  assert.equal(row?.is_nuxt, 1)
  assert.equal(row?.title, 'Real Site')
  assert.equal(row?.og_image, 'https://walled-hit.example/og.png')
  assert.equal(row?.screenshot_key, '/shots/walled-hit.jpg')
  assert.equal(row?.og_image_key, '/og/walled-hit.png')
})

test('publishFirehoseDetect emits a distinct bounded retry key after an errored scan', async () => {
  const now = Date.UTC(2026, 11, 4, 12, 0, 0)
  const { publisher, sent } = recordingPublisher()
  await publishFirehoseDetect(publisher, 'flaky-firehose.example', now)
  await publishFirehoseDetect(publisher, 'flaky-firehose.example', now + 2 * 60 * 60 * 1000, now)
  assert.notEqual(sent[0]!.options!.idempotencyKey, sent[1]!.options!.idempotencyKey)

  const longDomain = `${'a'.repeat(55)}.${'b'.repeat(55)}.${'c'.repeat(55)}.${'d'.repeat(55)}.com`
  const key = idempotencyKey('detect', { domain: longDomain, reason: 'firehose' }, now, now)
  assert.ok(key.length <= 256)
  assert.ok(key.startsWith('detect:'))
})

test('persistOutcome does not apply new NSFW or vision metadata onto an older screenshot when upload fails', async () => {
  await store.recordDetection({
    domain: 'upload-fail.example',
    isNuxt: true,
    nuxtVersion: '4.3.0',
    confidence: 10,
    signals: '[{"name":"div#__nuxt","weight":5}]',
    finalUrl: 'https://upload-fail.example/',
    title: 'Site',
    ogImage: 'https://upload-fail.example/og.png',
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
  })
  await store.recordCapture({
    domain: 'upload-fail.example',
    ogImage: 'https://upload-fail.example/og.png',
    screenshotKey: '/shots/old.jpg',
    ogImageKey: null,
    nsfwLabel: 'nsfw',
    nsfwScore: 0.99,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1000,
    error: null,
    vision: { model: 'gemini', safety: 'nsfw', capture: 'ok', category: 'other', altText: 'Old alt' },
  })

  await persistOutcome({
    domain: 'upload-fail.example',
    detection: { isNuxt: true, confidence: 10, nuxtVersion: '4.3.0', signals: [{ name: 'div#__nuxt', weight: 5 }] },
    finalUrl: 'https://upload-fail.example/',
    title: 'Site',
    description: null,
    ogImage: null,
    screenshotKey: null,
    ogImageKey: '/og/new.png',
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 2000,
    captureQuality: 'ok',
    vision: { model: 'gemini', safety: 'safe', capture: 'ok', category: 'saas', altText: 'New alt' },
    redirectedTo: null,
    error: 'imagekit upload failed',
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
  })

  const row = await store.getScan('upload-fail.example')
  assert.equal(row?.screenshot_key, '/shots/old.jpg')
  assert.equal(row?.og_image_key, '/og/new.png')
  assert.equal(row?.og_image, 'https://upload-fail.example/og.png')
  assert.equal(row?.nsfw_label, 'nsfw')
  assert.equal(row?.alt_text, 'Old alt')
})

test('handleReply re-queues an errored scan after errorRescanAfterMs with a retry key instead of replying from cache', async () => {
  const now = Date.UTC(2026, 11, 4, 14, 0, 0)
  const failedAt = now - config.errorRescanAfterMs - 1_000
  await db.query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, error)
    VALUES ($1, $2, 0, 0, '[]', 'error', 'timeout')
  `, ['reply-err.example', failedAt])

  const { publisher, sent } = recordingPublisher()
  await handleReply(replyMessage('reply-err.example', 'err-retry'), { publish: publisher, now: () => now })

  assert.equal(net.blueskyPosts, 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.topic, 'detect')
  assert.ok(sent[0]!.options!.idempotencyKey!.endsWith(`:${failedAt}`))
})

test('persistOutcome clears stale vision fields when a replacement screenshot arrives without vision', async () => {
  await store.recordDetection({
    domain: 'replace-shot.example',
    isNuxt: true,
    nuxtVersion: '4.3.0',
    confidence: 10,
    signals: '[{"name":"div#__nuxt","weight":5}]',
    finalUrl: 'https://replace-shot.example/',
    title: 'Site',
    ogImage: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
  })
  await store.recordCapture({
    domain: 'replace-shot.example',
    ogImage: null,
    screenshotKey: '/shots/old.jpg',
    ogImageKey: null,
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1000,
    error: null,
    vision: { model: 'gemini', safety: 'safe', capture: 'cookie-wall', category: 'other', altText: 'Cookie banner' },
  })

  await persistOutcome({
    domain: 'replace-shot.example',
    detection: { isNuxt: true, confidence: 10, nuxtVersion: '4.3.0', signals: [{ name: 'div#__nuxt', weight: 5 }] },
    finalUrl: 'https://replace-shot.example/',
    title: 'Site',
    description: null,
    ogImage: null,
    screenshotKey: '/shots/new.jpg',
    ogImageKey: null,
    nsfwLabel: null,
    nsfwScore: null,
    nsfwCategories: null,
    nsfwClassifiedAt: null,
    captureQuality: null,
    vision: null,
    redirectedTo: null,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: null,
    hostingCdn: null,
  })

  const row = await store.getScan('replace-shot.example')
  assert.equal(row?.screenshot_key, '/shots/new.jpg')
  assert.equal(row?.capture_quality, null)
  assert.equal(row?.alt_text, null)
  assert.equal(row?.site_category, null)
  assert.equal(row?.vision_model, null)
})

test('handleReply and handleDetect emit fresh retry keys when a redirect destination errored', async () => {
  const now = Date.UTC(2026, 11, 4, 15, 0, 0)
  const failedAt = now - config.errorRescanAfterMs - 1_000
  await seedRedirect('redir-src-err.example', 'redir-dst-err.example', now - 10_000)
  await db.query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, confidence, signals, outcome, error)
    VALUES ($1, $2, 0, 0, '[]', 'error', 'timeout')
  `, ['redir-dst-err.example', failedAt])

  const { publisher, sent } = recordingPublisher()
  await handleReply(replyMessage('redir-src-err.example', 'redir-err'), { publish: publisher, now: () => now })
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.options!.idempotencyKey!.endsWith(`:${failedAt}`))

  await handleDetect(sent[0]!.message as Messages['detect'], { publish: publisher, now: () => now })
  assert.equal(sent.length, 2)
  assert.equal((sent[1]!.message as Messages['detect']).domain, 'redir-dst-err.example')
  assert.ok(sent[1]!.options!.idempotencyKey!.endsWith(`:${failedAt}`))
})

test('handleCapture clears stale vision fields when a replacement screenshot arrives without vision', async () => {
  await seedScan('capture-replace.example', { scannedAt: Date.now() })
  await store.recordCapture({
    domain: 'capture-replace.example',
    ogImage: null,
    screenshotKey: '/shots/old.jpg',
    ogImageKey: null,
    nsfwLabel: 'safe',
    nsfwScore: 0.01,
    nsfwCategories: '{}',
    nsfwClassifiedAt: 1000,
    error: null,
    vision: { model: 'gemini', safety: 'safe', capture: 'cookie-wall', category: 'other', altText: 'Cookie banner' },
  })

  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://scanner.test/capture') {
      return Response.json({
        imageKey: '/shots/new.jpg',
        imageUrl: 'https://ik.test/shots/new.jpg',
        width: 1280,
        height: 800,
        bytes: 1000,
        capturedAt: Date.now(),
        nsfw: null,
        vision: null,
        error: null,
      })
    }
    return prevFetch(input, init)
  }) as typeof fetch

  try {
    const { publisher } = recordingPublisher()
    await handleCapture(
      { domain: 'capture-replace.example', finalUrl: 'https://capture-replace.example/', candidateOgImage: null },
      { publish: publisher },
    )
  }
  finally {
    globalThis.fetch = prevFetch
  }

  const row = await store.getScan('capture-replace.example')
  assert.equal(row?.screenshot_key, '/shots/new.jpg')
  assert.equal(row?.capture_quality, null)
  assert.equal(row?.alt_text, null)
  assert.equal(row?.site_category, null)
  assert.equal(row?.vision_model, null)
})
