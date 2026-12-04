import { config } from '../config.ts'
import { log } from '../log.ts'
import { notifyBluesky } from '../notify/bluesky.ts'
import { notifyDiscord } from '../notify/discord.ts'
import {
  claimNotification,
  getScan,
  markNotificationPosted,
  releaseNotificationClaim,
  reserveBlueskySlot,
} from '../store.ts'
import type { ScanOutcome } from '../scan/index.ts'
import { outcomeFromScan } from './outcome.ts'
import { RetryLater, type Messages, type PipelineDeps } from './types.ts'

/**
 * Notification handler: posts a confirmed hit to every channel that hasn't posted it
 * yet. Each delivery claims the `(domain, channel)` row before posting, so duplicate
 * deliveries and overlapping deployments can't both post.
 *
 * Bluesky additionally reserves the next account-wide slot in Postgres before posting.
 * When no slot is due the handler releases the Bluesky claim and throws `RetryLater`, so
 * Discord's already-posted claim is untouched and only Bluesky is delivered again.
 */
export async function handleNotify(message: Messages['notify'], deps: PipelineDeps): Promise<void> {
  const { domain } = message
  const now = deps.now?.() ?? Date.now()
  const scan = await getScan(domain)
  if (!scan || scan.is_nuxt !== 1) return
  const outcome = outcomeFromScan(scan)

  await postChannel('discord', domain, outcome, notifyDiscord)
  await postBluesky(domain, outcome, now)
}

async function postChannel(
  channel: string,
  domain: string,
  outcome: ScanOutcome,
  post: (outcome: ScanOutcome) => Promise<boolean>,
): Promise<void> {
  if (!(await claimNotification(domain, channel))) {
    log.debug(`[${channel}] ${domain} already claimed; skipping`)
    return
  }
  try {
    if (await post(outcome)) {
      await markNotificationPosted(domain, channel)
      log.success(`[${channel}] posted ${domain}`)
    }
    else {
      await releaseNotificationClaim(domain, channel)
    }
  }
  catch (err) {
    log.error(`[${channel}] failed to post ${domain}:`, (err as Error).message)
    await releaseNotificationClaim(domain, channel)
  }
}

async function postBluesky(domain: string, outcome: ScanOutcome, now: number): Promise<void> {
  if (!config.bluesky.identifier || !config.bluesky.appPassword) return
  if (!(await claimNotification(domain, 'bluesky'))) {
    log.debug(`[bluesky] ${domain} already claimed; skipping`)
    return
  }
  let slot: Awaited<ReturnType<typeof reserveBlueskySlot>>
  try {
    slot = await reserveBlueskySlot(now, config.bluesky.minIntervalMs)
  }
  catch (err) {
    await releaseNotificationClaim(domain, 'bluesky')
    throw err
  }
  if (!slot.reserved) {
    await releaseNotificationClaim(domain, 'bluesky')
    const wait = Math.max(1, Math.ceil(slot.waitMs / 1000))
    log.debug(`[bluesky] rate-limited, ${wait}s until next post; rescheduling ${domain}`)
    throw new RetryLater(wait)
  }
  try {
    if (await notifyBluesky(outcome)) {
      await markNotificationPosted(domain, 'bluesky')
      log.success(`[bluesky] posted ${domain}`)
    }
    else {
      await releaseNotificationClaim(domain, 'bluesky')
    }
  }
  catch (err) {
    log.error(`[bluesky] failed to post ${domain}:`, (err as Error).message)
    await releaseNotificationClaim(domain, 'bluesky')
  }
}
