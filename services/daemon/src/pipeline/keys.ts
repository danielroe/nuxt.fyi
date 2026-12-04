import type { Messages, Topic } from './types.ts'

/**
 * Deterministic per-topic deduplication key. A UTC day bounds how long a duplicate
 * delivery can be suppressed for: the queue's deduplication window is capped at 24
 * hours, and a domain legitimately earns a fresh scan once a day. Detection keys include
 * the reason, so a reply-triggered scan is not suppressed by that day's firehose scan.
 * Messages that follow a redirect include the redirect chain, so two domains redirecting
 * to the same destination are not collapsed into one delivery.
 */
export function idempotencyKey<T extends Topic>(topic: T, message: Messages[T], now: number): string {
  const target = 'via' in message && message.via?.length
    ? [...message.via, message.domain].join('>')
    : message.domain
  const subject = 'postUri' in message
    ? `${message.postUri}:${message.domain}`
    : 'reason' in message ? `${message.reason}:${target}` : target
  return `${topic}:${subject}:${new Date(now).toISOString().slice(0, 10)}`
}
