import { idempotencyKey } from './keys.ts'
import type { Messages, Publisher } from './types.ts'

/** Publishes the detection caused by a firehose sighting of `domain`. */
export function publishFirehoseDetect(publish: Publisher, domain: string, now: number): Promise<void> {
  const message: Messages['detect'] = { domain, reason: 'firehose' }
  return publish.send('detect', message, { idempotencyKey: idempotencyKey('detect', message, now) })
}
