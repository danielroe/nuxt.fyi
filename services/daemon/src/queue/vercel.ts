import { getVercelOidcToken } from '@vercel/oidc'
import { QueueClient } from '@vercel/queue'
import type { Messages, PublishOptions, Publisher, Topic } from '../pipeline/index.ts'

export interface VercelPublisherOptions {
  region?: string
}

/**
 * Publishes through Vercel Queues. A daemon gets a rotating OIDC token file rather than a
 * request-scoped token, so the token is resolved on every send and passed to a
 * short-lived client; the SDK's own bundled OIDC dependency predates token-file support
 * and would otherwise fail to authenticate.
 */
export function createVercelPublisher(options: VercelPublisherOptions = {}): Publisher {
  const region = options.region ?? 'iad1'

  return {
    async send<T extends Topic>(topic: T, message: Messages[T], sendOptions: PublishOptions = {}): Promise<void> {
      const token = await getVercelOidcToken()
      const client = new QueueClient({ token, region })
      await client.send(topic, message, {
        ...(sendOptions.idempotencyKey === undefined ? {} : { idempotencyKey: sendOptions.idempotencyKey }),
        ...(sendOptions.delaySeconds === undefined ? {} : { delaySeconds: sendOptions.delaySeconds }),
      })
    },
  }
}
