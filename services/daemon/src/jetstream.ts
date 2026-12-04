import { config } from './config.ts'
import { log } from './log.ts'
import type { JetstreamEvent } from './extract.ts'

export interface JetstreamOptions {
  onEvent: (event: JetstreamEvent) => void
  signal?: AbortSignal
  /** Cursor (microseconds) read from the database at boot, if one was stored. */
  cursor?: number | null
  /** Latest cursor this process has seen; preferred over `cursor` once it has one. */
  getCursor?: () => number | null
}

const POST_COLLECTION = 'app.bsky.feed.post'

/** Rewind applied to any resume point, so events in flight around the previous stop aren't lost. */
export const CURSOR_REWIND_US = 5_000_000

/** Cursors older than this are ignored: replaying a day of firehose isn't worth it. */
export const CURSOR_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Resume point for a stored cursor value, or null when it is missing, unusable, or stale. */
export function resumableCursor(saved: string | null, now = Date.now()): number | null {
  if (saved === null) return null
  const cursor = Number(saved)
  if (!Number.isFinite(cursor) || cursor <= 0) return null
  if (now - cursor / 1000 > CURSOR_MAX_AGE_MS) return null
  return cursor
}

/** Subscription URL for a cursor in microseconds (null = live tail). */
export function jetstreamUrl(base: string, cursor: number | null): string {
  const url = new URL(base)
  url.searchParams.set('wantedCollections', POST_COLLECTION)
  if (cursor !== null) {
    url.searchParams.set('cursor', String(Math.max(0, Math.floor(cursor) - CURSOR_REWIND_US)))
  }
  return url.toString()
}

export function startJetstream({ onEvent, signal, cursor = null, getCursor }: JetstreamOptions): void {
  let backoff = 1000
  let stopped = false

  signal?.addEventListener('abort', () => { stopped = true })

  const connect = () => {
    if (stopped) return
    const url = jetstreamUrl(config.jetstreamUrl, getCursor?.() ?? cursor)
    log.info(`[jetstream] connecting to ${url}`)

    const ws = new WebSocket(url)

    ws.addEventListener('open', () => {
      log.success('[jetstream] connected')
      backoff = 1000
    })

    ws.addEventListener('message', (event) => {
      const data = typeof event.data === 'string' ? event.data : null
      if (!data) return
      let parsed: JetstreamEvent
      try {
        parsed = JSON.parse(data) as JetstreamEvent
      } catch {
        return
      }
      if (parsed.kind !== 'commit') return
      if (parsed.commit?.operation !== 'create') return
      if (parsed.commit.collection !== POST_COLLECTION) return
      try {
        onEvent(parsed)
      } catch (err) {
        log.error('[jetstream] onEvent threw', err)
      }
    })

    ws.addEventListener('close', (event) => {
      if (stopped) return
      log.warn(`[jetstream] closed (${event.code}); reconnecting in ${backoff}ms`)
      setTimeout(connect, backoff)
      backoff = Math.min(backoff * 2, 30_000)
    })

    ws.addEventListener('error', (err) => {
      log.error('[jetstream] socket error', (err as ErrorEvent).message || err)
    })

    signal?.addEventListener('abort', () => {
      try { ws.close() } catch { /* noop */ }
    }, { once: true })
  }

  connect()
}
