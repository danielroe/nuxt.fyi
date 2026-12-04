import { log } from '../log.ts'
import { handleCapture } from './capture.ts'
import { handleDetect } from './detect.ts'
import { handleNotify } from './notify.ts'
import { handleReply } from './reply.ts'
import { RetryLater, type Messages, type PipelineDeps, type Publisher, type Topic } from './types.ts'

type HandlerMap = { [T in Topic]: (message: Messages[T], deps: PipelineDeps) => Promise<void> }

const handlers: HandlerMap = {
  detect: handleDetect,
  capture: handleCapture,
  notify: handleNotify,
  reply: handleReply,
}

async function run<T extends Topic>(topic: T, message: Messages[T], deps: PipelineDeps): Promise<void> {
  const handler = handlers[topic] as (message: Messages[T], deps: PipelineDeps) => Promise<void>
  await handler(message, deps)
}

export interface InlinePublisherOptions {
  /**
   * Resolves the publisher handlers use for the messages they publish. Defaults to this
   * publisher. A wrapper (filtering, counting) must be returned here too, because the
   * handlers keep the reference they are given rather than the one the caller holds.
   */
  downstream?: () => Publisher
}

/**
 * Runs the handlers in this process instead of through a queue, for `pnpm dev`, the
 * admin CLIs and tests. Errors are logged so a caller can't fail because of a downstream
 * handler, and a `RetryLater` is turned into a timer that re-sends the message.
 */
export function createInlinePublisher(options: InlinePublisherOptions = {}): Publisher {
  const publisher: Publisher = {
    async send(topic, message, sendOptions) {
      const deps: PipelineDeps = { publish: options.downstream?.() ?? publisher, now: () => Date.now() }
      try {
        await run(topic, message, deps)
      }
      catch (err) {
        if (err instanceof RetryLater) {
          log.info(`[inline] ${topic} rescheduled in ${err.afterSeconds}s: ${err.message}`)
          const timer = setTimeout(() => { void publisher.send(topic, message, sendOptions) }, err.afterSeconds * 1000)
          timer.unref()
          return
        }
        log.error(`[inline] ${topic} handler failed`, err)
      }
    },
  }
  return publisher
}
