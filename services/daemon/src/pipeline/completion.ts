import { log } from '../log.ts'

const RETRY_DELAYS_MS = [100, 500]

/**
 * Records that an external post went out. The post can't be undone, so a failing write is
 * retried and then only logged: the caller keeps its claim either way, which stops the
 * post being sent again.
 */
export async function recordCompletion(label: string, write: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await write()
      return
    }
    catch (err) {
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay === undefined) {
        log.error(`${label} was posted but recording it failed; keeping the claim:`, (err as Error).message)
        return
      }
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}
