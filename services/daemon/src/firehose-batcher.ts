import { config, scanFreshnessMs } from './config.ts'
import { log } from './log.ts'
import type { Db } from './db/client.ts'
import { setMeta } from './db/meta.ts'

export interface FirehoseBatcherOptions {
  db: Db
  /** Flush period in ms. */
  flushMs: number
  /** A stored scan older than this is due another one. */
  rescanAfterMs: number
  /** Shorter cooldown used when the previous scan ended with `outcome: 'error'`. */
  errorRescanAfterMs?: number
  /** Hand a domain that is due a scan to the publisher. */
  enqueue: (domain: string, retryOf?: number) => boolean | void | Promise<void>
  now?: () => number
}

/**
 * Coalesces the Jetstream firehose into periodic writes. `record` is synchronous so the
 * socket handler never awaits the database; every `flushMs` the accumulated domains and
 * the latest cursor are written in three statements, one flush at a time.
 *
 * A domain seen several times in one window collapses into a single upsert that adds its
 * count, so a burst of posts costs one statement rather than one per post.
 */
export class FirehoseBatcher {
  readonly #db: Db
  readonly #flushMs: number
  readonly #rescanAfterMs: number
  readonly #errorRescanAfterMs: number
  readonly #enqueue: (domain: string, retryOf?: number) => boolean | void | Promise<void>
  readonly #now: () => number
  readonly #timer: ReturnType<typeof setInterval>
  #counts = new Map<string, number>()
  #cursor: number | null = null
  #inflight: Promise<void> | null = null

  constructor(opts: FirehoseBatcherOptions) {
    this.#db = opts.db
    this.#flushMs = opts.flushMs
    this.#rescanAfterMs = opts.rescanAfterMs
    this.#errorRescanAfterMs = opts.errorRescanAfterMs ?? config.errorRescanAfterMs
    this.#enqueue = opts.enqueue
    this.#now = opts.now ?? Date.now
    this.#timer = setInterval(() => void this.flush(), this.#flushMs)
    this.#timer.unref()
  }

  /** Count one sighting of `domain`; `timeUs` is the event's Jetstream timestamp. */
  record(domain: string, timeUs?: number): void {
    this.#counts.set(domain, (this.#counts.get(domain) ?? 0) + 1)
    if (typeof timeUs === 'number' && (this.#cursor === null || timeUs > this.#cursor)) {
      this.#cursor = timeUs
    }
  }

  /** Latest cursor written or recorded, in microseconds. */
  latestCursor(): number | null {
    return this.#cursor
  }

  get pending(): number {
    return this.#counts.size
  }

  stop(): void {
    clearInterval(this.#timer)
  }

  /** Writes one batch. Returns immediately if a flush is already running, so the timer
   *  can never start a second one on top of it. */
  async flush(): Promise<void> {
    if (this.#inflight) return this.#inflight
    if (this.#counts.size === 0) return
    const batch = this.#counts
    this.#counts = new Map()
    this.#inflight = this.#write(batch).finally(() => { this.#inflight = null })
    return this.#inflight
  }

  /** For shutdown: waits out any in-flight write, then writes whatever is still held. */
  async drain(): Promise<void> {
    if (this.#inflight) await this.#inflight
    await this.flush()
  }

  async #write(batch: Map<string, number>): Promise<void> {
    const cursor = this.#cursor
    const now = this.#now()
    try {
      const domains = [...batch.keys()]
      await this.#db.query(`
        INSERT INTO domains (domain, first_seen_at, last_seen_at, seen_count)
        SELECT domain, first_seen_at, last_seen_at, seen_count
        FROM unnest($1::text[], $2::bigint[], $3::bigint[], $4::int[]) AS t(domain, first_seen_at, last_seen_at, seen_count)
        ON CONFLICT (domain) DO UPDATE SET
          last_seen_at = excluded.last_seen_at,
          seen_count = domains.seen_count + excluded.seen_count
      `, [
        domains,
        domains.map(() => now),
        domains.map(() => now),
        domains.map(domain => batch.get(domain)!),
      ])

      const scans = await this.#db.query<{ domain: string, scanned_at: number, outcome: string | null }>(
        'SELECT domain, scanned_at, outcome FROM scans WHERE domain = ANY($1)',
        [domains],
      )
      const scanned = new Map(scans.map(row => [row.domain, row]))
      for (const domain of domains) {
        const last = scanned.get(domain)
        if (last) {
          const freshness = scanFreshnessMs(last.outcome, this.#rescanAfterMs, this.#errorRescanAfterMs)
          if (now - last.scanned_at < freshness) continue
        }
        await this.#enqueue(domain, last?.outcome === 'error' ? last.scanned_at : undefined)
      }

      if (cursor !== null) {
        await setMeta(this.#db, 'jetstream_cursor', String(cursor))
      }
    }
    catch (err) {
      log.error('[firehose] flush failed; retrying on the next tick', err)
      for (const [domain, count] of batch) {
        this.#counts.set(domain, (this.#counts.get(domain) ?? 0) + count)
      }
    }
  }
}
