import { getVercelOidcToken } from '@vercel/oidc'
import { QueueClient } from '@vercel/queue'
import type { Messages, PublishOptions, Publisher, Topic } from '../pipeline/index.ts'

export interface VercelPublisherOptions {
  region?: string
  /** Waits before each retry of a failed send. Defaults to 250ms, 1s and 3s. */
  retryDelaysMs?: number[]
}

const DEFAULT_RETRY_DELAYS_MS = [250, 1000, 3000]

/**
 * Publishes through Vercel Queues. A daemon gets a rotating OIDC token file rather than a
 * request-scoped token, so the token is resolved on every attempt and passed to a
 * short-lived client; the SDK's own bundled OIDC dependency predates token-file support
 * and would otherwise fail to authenticate. A failed send is retried with backoff before
 * the error reaches the caller.
 */
export function createVercelPublisher(options: VercelPublisherOptions = {}): Publisher {
  const region = options.region ?? 'iad1'
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  return {
    async send<T extends Topic>(topic: T, message: Messages[T], sendOptions: PublishOptions = {}): Promise<void> {
      for (let attempt = 0; ; attempt++) {
        try {
          const token = await getVercelOidcToken()
          const client = new QueueClient({ token, region })
          await client.send(topic, message, {
            ...(sendOptions.idempotencyKey === undefined ? {} : { idempotencyKey: sendOptions.idempotencyKey }),
            ...(sendOptions.delaySeconds === undefined ? {} : { delaySeconds: sendOptions.delaySeconds }),
          })
          return
        }
        catch (err) {
          const delay = retryDelaysMs[attempt]
          if (delay === undefined) throw err
          await new Promise(resolve => setTimeout(resolve, delay))
        }
      }
    },
  }
}
