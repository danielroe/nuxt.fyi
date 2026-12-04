import { AsyncLocalStorage } from 'node:async_hooks'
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

const INLINE_CONCURRENCY: Partial<Record<Topic, number>> = { detect: 8, capture: 2 }

class Semaphore {
  #free: number
  readonly #waiting: Array<() => void> = []

  constructor(size: number) {
    this.#free = size
  }

  async acquire(): Promise<void> {
    if (this.#free > 0) {
      this.#free--
      return
    }
    await new Promise<void>(resolve => this.#waiting.push(resolve))
  }

  release(): void {
    const next = this.#waiting.shift()
    if (next) next()
    else this.#free++
  }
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
  /** Concurrent handler runs per topic. Defaults to 8 detects and 2 captures. */
  concurrency?: Partial<Record<Topic, number>>
}

/**
 * Runs the handlers in this process instead of through a queue, for `pnpm dev`, the
 * admin CLIs and tests. Errors are logged so a caller can't fail because of a downstream
 * handler, and a `RetryLater` is turned into a timer that re-sends the message. Detect and
 * capture runs are bounded per topic.
 */
export function createInlinePublisher(options: InlinePublisherOptions = {}): Publisher {
  const limits = { ...INLINE_CONCURRENCY, ...options.concurrency }
  const semaphores = new Map<Topic, Semaphore>()
  for (const [topic, size] of Object.entries(limits) as Array<[Topic, number]>) semaphores.set(topic, new Semaphore(size))
  // Handlers publish inline, so a detect can wait on a nested detect (a redirect). The
  // nested run reuses the slot its caller already holds instead of queueing behind it.
  const held = new AsyncLocalStorage<ReadonlySet<Topic>>()

  async function bounded(topic: Topic, fn: () => Promise<void>): Promise<void> {
    const semaphore = semaphores.get(topic)
    const holding = held.getStore() ?? new Set<Topic>()
    if (!semaphore || holding.has(topic)) return fn()
    await semaphore.acquire()
    try {
      await held.run(new Set([...holding, topic]), fn)
    }
    finally {
      semaphore.release()
    }
  }

  const publisher: Publisher = {
    async send(topic, message, sendOptions) {
      const deps: PipelineDeps = { publish: options.downstream?.() ?? publisher, now: () => Date.now() }
      try {
        await bounded(topic, () => run(topic, message, deps))
      }
      catch (err) {
        if (err instanceof RetryLater) {
          log.info(`[inline] ${topic} rescheduled in ${err.afterSeconds}s: ${err.message}`)
          const timer = setTimeout(() => held.exit(() => { void publisher.send(topic, message, sendOptions) }), err.afterSeconds * 1000)
          timer.unref()
          return
        }
        log.error(`[inline] ${topic} handler failed`, err)
      }
    },
  }
  return publisher
}
