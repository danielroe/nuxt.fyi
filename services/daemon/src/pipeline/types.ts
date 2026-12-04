export type Topic = 'detect' | 'capture' | 'notify' | 'reply'

export interface Messages {
  detect: { domain: string, reason: 'firehose' | 'submit' | 'reply' | 'redirect' | 'rescan' }
  capture: { domain: string, finalUrl: string, candidateOgImage: string | null }
  notify: { domain: string }
  reply: { postUri: string, postCid: string, rootUri: string, rootCid: string, authorDid: string, domain: string }
}

export interface PublishOptions {
  idempotencyKey?: string
  delaySeconds?: number
}

export interface Publisher {
  send<T extends Topic>(topic: T, message: Messages[T], options?: PublishOptions): Promise<void>
}

/** Thrown by a handler to ask the queue to redeliver after a delay. */
export class RetryLater extends Error {
  readonly afterSeconds: number

  constructor(afterSeconds: number, message?: string) {
    super(message ?? `retry after ${afterSeconds}s`)
    this.name = 'RetryLater'
    this.afterSeconds = afterSeconds
  }
}

export interface PipelineDeps {
  publish: Publisher
  /** Defaults to Date.now. */
  now?: () => number
}
