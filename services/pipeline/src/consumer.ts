import { RetryLater, type Messages, type PipelineDeps, type Topic } from '@nuxt-fyi/daemon/pipeline'
import { createVercelPublisher } from '@nuxt-fyi/daemon/queue'
import { handleCallback } from '@vercel/queue'
import { defineHandler } from 'nitro'
import { retryDirective } from './retry.ts'
import { useStore } from './store.ts'

type Handler<T extends Topic> = (message: Messages[T], deps: PipelineDeps) => Promise<void>

/** Wraps a pipeline handler as a Vercel Queues push consumer route for `topic`. */
export function defineConsumer<T extends Topic>(topic: T, handler: Handler<T>) {
  const publish = createVercelPublisher()
  const callback = handleCallback<Messages[T]>(async (message, metadata) => {
    await useStore()
    console.log(`[queue:${topic}] ${metadata.messageId} delivery ${metadata.deliveryCount}`, JSON.stringify(message))
    await handler(message, { publish })
  }, {
    retry: (error, metadata) => {
      const directive = retryDirective(error, metadata)
      if (error instanceof RetryLater) {
        console.log(`[queue:${topic}] ${metadata.messageId} retry in ${directive.afterSeconds}s: ${error.message}`)
      }
      else {
        console.error(`[queue:${topic}] ${metadata.messageId} failed on delivery ${metadata.deliveryCount}, retry in ${directive.afterSeconds}s`, error)
      }
      return directive
    },
  })
  return defineHandler(event => callback(event.req))
}
