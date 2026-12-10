import { log } from '../log.ts'
import { recordReplyRequest } from '../store.ts'
import { idempotencyKey } from './keys.ts'
import type { Messages, Publisher } from './types.ts'

/** Publishes the detection caused by a firehose sighting of `domain`. */
export function publishFirehoseDetect(publish: Publisher, domain: string, now: number, retryOf?: number): Promise<void> {
  const message: Messages['detect'] = { domain, reason: 'firehose' }
  return publish.send('detect', message, { idempotencyKey: idempotencyKey('detect', message, now, retryOf) })
}

/**
 * Records an @-mention as a pending reply before publishing it, so a failed publish still
 * leaves the reply for the next scan of its domain to flush.
 */
export async function publishReplyTrigger(publish: Publisher, message: Messages['reply'], now: number): Promise<void> {
  try {
    await recordReplyRequest(message)
  }
  catch (err) {
    log.warn(`[trigger] could not record ${message.postUri} for ${message.domain}: ${(err as Error).message}`)
  }
  await publish.send('reply', message, { idempotencyKey: idempotencyKey('reply', message, now) })
}
