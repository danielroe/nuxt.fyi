import { log } from '../log.ts'
import {
  enqueueOutbox,
  lockDueOutbox,
  markOutboxFailed,
  markOutboxPublished,
  pruneOutbox,
  unpublishedOutbox,
  withTransaction,
  type OutboxCursor,
} from '../store.ts'
import { idempotencyKey } from './keys.ts'
import type { Messages, Publisher, Topic } from './types.ts'

/** A message one handler passes to the next, with its deduplication key. */
export type Handoff = { [T in Topic]: { topic: T, message: Messages[T], idempotencyKey: string } }[Topic]

export function handoff<T extends Topic>(topic: T, message: Messages[T], now: number, retryOf?: number): Extract<Handoff, { topic: T }> {
  return { topic, message, idempotencyKey: idempotencyKey(topic, message, now, retryOf) } as Extract<Handoff, { topic: T }>
}

/**
 * Writes the outbox row for `next`. Call it inside the transaction that commits the state
 * the handoff follows from, then `publishHandoff` once that transaction has committed.
 */
export function stageHandoff(next: Handoff, now: number): Promise<void> {
  return enqueueOutbox({ topic: next.topic, payload: JSON.stringify(next.message), idempotencyKey: next.idempotencyKey }, now)
}

/** Publishes a staged handoff. A failed send is recorded on its row and rethrown. */
export function publishHandoff(publish: Publisher, next: Handoff, now: number): Promise<void> {
  return deliver(publish, next.topic, next.message, next.idempotencyKey, now)
}

/** Publishes the rows for `keys` that are still unpublished, as stored. Returns how many. */
export async function publishPendingHandoffs(publish: Publisher, keys: string[], now: number): Promise<number> {
  const rows = await unpublishedOutbox(keys)
  for (const row of rows) {
    log.info(`[outbox] republishing ${row.idempotency_key}`)
    await deliver(publish, row.topic as Topic, JSON.parse(row.payload) as Messages[Topic], row.idempotency_key, now)
  }
  return rows.length
}

async function deliver(publish: Publisher, topic: Topic, message: Messages[Topic], key: string, now: number): Promise<void> {
  try {
    await publish.send(topic, message, { idempotencyKey: key })
  }
  catch (err) {
    await markOutboxFailed(key, (err as Error).message).catch((markErr: unknown) => {
      log.warn(`[outbox] could not record the failure of ${key}: ${(markErr as Error).message}`)
    })
    throw err
  }
  await markOutboxPublished(key, now).catch((err: unknown) => {
    log.warn(`[outbox] ${key} was published but could not be marked: ${(err as Error).message}`)
  })
}

export const OUTBOX_MIN_AGE_MS = 60_000
export const OUTBOX_BATCH_SIZE = 50
export const OUTBOX_MAX_BATCHES = 20
export const OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export interface SweepResult {
  published: number
  failed: number
  pruned: number
}

/**
 * Publishes unpublished outbox rows older than a minute, oldest first, in locked batches,
 * then deletes rows published more than a week ago. Stops at the first failed send and
 * leaves the rest for the next sweep.
 */
export async function sweepOutbox(publish: Publisher, now = Date.now()): Promise<SweepResult> {
  const result: SweepResult = { published: 0, failed: 0, pruned: 0 }
  let cursor: OutboxCursor | null = null
  for (let batch = 0; batch < OUTBOX_MAX_BATCHES; batch++) {
    const done: boolean = await withTransaction(async () => {
      const rows = await lockDueOutbox(now - OUTBOX_MIN_AGE_MS, OUTBOX_BATCH_SIZE, cursor)
      for (const row of rows) {
        try {
          await deliver(publish, row.topic as Topic, JSON.parse(row.payload) as Messages[Topic], row.idempotency_key, now)
          result.published++
        }
        catch (err) {
          result.failed++
          log.warn(`[outbox] could not publish ${row.idempotency_key}: ${(err as Error).message}`)
          return true
        }
        cursor = { createdAt: row.created_at, id: row.id }
      }
      return rows.length < OUTBOX_BATCH_SIZE
    })
    if (done) break
  }
  result.pruned = await pruneOutbox(now - OUTBOX_RETENTION_MS)
  return result
}
