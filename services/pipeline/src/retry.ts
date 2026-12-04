import { RetryLater } from '@nuxt-fyi/daemon/pipeline'
import type { MessageMetadata } from '@vercel/queue'

const BASE_DELAY_SECONDS = 5
const MAX_DELAY_SECONDS = 300

/**
 * Redelivery policy for every consumer: a `RetryLater` sets its own delay, anything else
 * backs off exponentially from 5s, capped at 5 minutes.
 */
export function retryDirective(error: unknown, metadata: Pick<MessageMetadata, 'deliveryCount'>): { afterSeconds: number } {
  if (error instanceof RetryLater) {
    return { afterSeconds: Math.max(1, Math.ceil(error.afterSeconds)) }
  }
  const attempt = Math.max(1, metadata.deliveryCount)
  return { afterSeconds: Math.min(MAX_DELAY_SECONDS, BASE_DELAY_SECONDS * 2 ** (attempt - 1)) }
}
