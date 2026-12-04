import { config } from './config.ts'
import { log } from './log.ts'
import { resumableCursor, startJetstream } from './jetstream.ts'
import { extractTrigger, extractUrls } from './extract.ts'
import { canonicalDomain, normaliseUrl, shouldSkipDomain } from './domains.ts'
import { FirehoseBatcher } from './firehose-batcher.ts'
import { getMeta } from './db/meta.ts'
import { migrate } from './db/migrate.ts'
import { openStore } from './store.ts'
import { publishFirehoseDetect } from './pipeline/firehose.ts'
import { createInlinePublisher } from './pipeline/inline.ts'
import { idempotencyKey, type Messages, type Publisher, type Topic } from './pipeline/index.ts'
import { getSelfDid } from './notify/bluesky-client.ts'
import { createVercelPublisher } from './queue/vercel.ts'

const db = await openStore()
await migrate(db)

const counts: Record<Topic, number> = { detect: 0, capture: 0, notify: 0, reply: 0 }

function counting(inner: Publisher): Publisher {
  return {
    async send(topic, message, options) {
      counts[topic]++
      await inner.send(topic, message, options)
    },
  }
}

// Locally there is no queue, so the same process runs every handler inline. On Vercel
// the firehose only publishes; the pipeline service's queue consumers run the rest.
let publisher: Publisher
if (process.env.VERCEL) {
  publisher = counting(createVercelPublisher())
}
else {
  const inline = createInlinePublisher({ downstream: () => publisher })
  publisher = counting(inline)
}

const inflight = new Set<Promise<void>>()

function track(promise: Promise<void>): void {
  const tracked = promise.catch(err => log.error('[firehose] publish failed:', (err as Error).message))
  inflight.add(tracked)
  void tracked.finally(() => inflight.delete(tracked))
}

let postsSeen = 0
let urlsSeen = 0
let triggerPostsSeen = 0

const batcher = new FirehoseBatcher({
  db,
  flushMs: config.firehoseFlushMs,
  rescanAfterMs: config.rescanAfterMs,
  enqueue: (domain) => {
    track(publishFirehoseDetect(publisher, domain, Date.now()))
  },
})

let selfDid: string | null = null

/**
 * Canonical, skip-filtered, deduped domain list extracted from a Bluesky post's URLs.
 * Shared between the firehose path (publish every domain new to the scan window) and the
 * trigger path (target list for user-requested replies) so both apply the same filters.
 */
function domainsFromUrls(urls: string[]): Set<string> {
  const out = new Set<string>()
  for (const raw of urls) {
    const normalised = normaliseUrl(raw)
    if (!normalised) continue
    if (shouldSkipDomain(normalised.hostname) || shouldSkipDomain(normalised.registrable)) continue
    out.add(canonicalDomain(normalised.hostname))
  }
  return out
}

const controller = new AbortController()

const savedCursor = resumableCursor(await getMeta(db, 'jetstream_cursor'))
log.info(`[jetstream] resuming from ${savedCursor === null ? 'the live tail' : new Date(savedCursor / 1000).toISOString()}`)

startJetstream({
  signal: controller.signal,
  cursor: savedCursor,
  getCursor: () => batcher.latestCursor(),
  onEvent: (event) => {
    const record = event.commit?.record
    if (!record) return
    postsSeen++
    const urls = extractUrls(record)
    if (urls.length === 0) return
    urlsSeen += urls.length

    // Writes and per-domain queue decisions are batched; `record` only touches memory.
    for (const domain of domainsFromUrls(urls)) {
      batcher.record(domain, event.time_us)
    }

    // Posts that @-mention the bot get a per-domain reply from the scan result. selfDid
    // is resolved asynchronously at boot; until it lands this branch is a no-op.
    const trigger = extractTrigger(event, selfDid)
    if (!trigger) return
    const targetDomains = domainsFromUrls(trigger.urls)
    // Don't reply about nuxt.fyi itself if the user drops a link to it alongside the
    // @-mention; that's almost certainly the mention's own profile/handle URL.
    targetDomains.delete('nuxt.fyi')
    if (targetDomains.size === 0) return
    triggerPostsSeen++
    log.info(`[trigger] ${trigger.post.uri} -> [${[...targetDomains].join(', ')}]`)
    for (const domain of targetDomains) {
      const message: Messages['reply'] = {
        postUri: trigger.post.uri,
        postCid: trigger.post.cid,
        rootUri: trigger.post.rootUri,
        rootCid: trigger.post.rootCid,
        authorDid: trigger.post.authorDid,
        domain,
      }
      const now = Date.now()
      track(publisher.send('reply', message, { idempotencyKey: idempotencyKey('reply', message, now) }))
    }
  },
})

const statsInterval = setInterval(() => {
  log.info(`[stats] posts=${postsSeen} urls=${urlsSeen} published=detect:${counts.detect} reply:${counts.reply} capture:${counts.capture} notify:${counts.notify} triggers=${triggerPostsSeen}`)
}, 30_000)

// Resolve the bot's own DID once at boot. Until this promise lands `extractTrigger`
// short-circuits, so trigger handling is a no-op for the first few seconds of a process;
// that's preferable to a synchronous network call from `onEvent`.
void (async () => {
  try {
    selfDid = await getSelfDid()
    if (selfDid) log.info(`[bluesky] self DID resolved: ${selfDid}`)
    else log.warn('[bluesky] could not resolve self DID; @-mention replies disabled')
  }
  catch (err) {
    log.warn(`[bluesky] self-DID resolution failed: ${(err as Error).message}`)
  }
})()

let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  log.info(`[shutdown] caught ${signal}; stopping jetstream and flushing`)
  clearInterval(statsInterval)
  controller.abort()
  batcher.stop()

  // The final batch is written before exiting so the cursor and sighting counts reflect
  // everything this process saw.
  await batcher.drain()

  if (inflight.size > 0) {
    const drainTimeoutMs = Number(process.env.SHUTDOWN_DRAIN_MS || 25_000)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), drainTimeoutMs)
      timer.unref()
    })
    const settled = Promise.allSettled([...inflight])
    const result = await Promise.race([settled, timeout])
    if (timer) clearTimeout(timer)
    if (result === 'timeout') log.warn(`[shutdown] ${inflight.size} publish(es) still in flight after ${drainTimeoutMs}ms`)
  }

  await db.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('unhandledRejection', (err) => log.error('[unhandledRejection]', err))
