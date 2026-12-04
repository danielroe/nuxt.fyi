import { config } from '../config.ts'
import { log } from '../log.ts'
import { notifyBluesky } from '../notify/bluesky.ts'
import { notifyDiscord } from '../notify/discord.ts'
import {
  claimNotification,
  getScan,
  markNotificationPosted,
  releaseBlueskySlot,
  releaseNotificationClaim,
  reserveBlueskySlot,
} from '../store.ts'
import type { ScanOutcome } from '../scan/index.ts'
import { recordCompletion } from './completion.ts'
import { outcomeFromScan } from './outcome.ts'
import { RetryLater, type Messages, type PipelineDeps } from './types.ts'

type ChannelResult = 'posted' | 'skipped' | 'failed'

/**
 * Notification handler: posts a confirmed hit to every configured channel that hasn't
 * posted it yet. Each delivery claims the `(domain, channel)` row before posting, so
 * duplicate deliveries and overlapping deployments can't both post. A channel that fails
 * releases its claim, and once every channel has been attempted the handler throws so the
 * queue redelivers; channels that already posted are skipped on the redelivery.
 *
 * Bluesky additionally reserves the next account-wide slot in Postgres before posting.
 * When no slot is due the handler releases the Bluesky claim and throws `RetryLater`, so
 * Discord's already-posted claim is untouched and only Bluesky is delivered again.
 */
export async function handleNotify(message: Messages['notify'], deps: PipelineDeps): Promise<void> {
  const { domain } = message
  const clock = deps.now ?? Date.now
  const scan = await getScan(domain)
  if (!scan || scan.is_nuxt !== 1) return
  const outcome = outcomeFromScan(scan)

  const failed: string[] = []
  if (await postDiscord(domain, outcome) === 'failed') failed.push('discord')
  if (await postBluesky(domain, outcome, clock) === 'failed') failed.push('bluesky')
  if (failed.length > 0) throw new Error(`notify ${domain}: ${failed.join(', ')} failed`)
}

async function postDiscord(domain: string, outcome: ScanOutcome): Promise<ChannelResult> {
  if (!config.discordWebhookUrl) return 'skipped'
  if (!(await claimNotification(domain, 'discord'))) {
    log.debug(`[discord] ${domain} already claimed; skipping`)
    return 'skipped'
  }
  return deliver('discord', domain, () => notifyDiscord(outcome))
}

async function postBluesky(domain: string, outcome: ScanOutcome, clock: () => number): Promise<ChannelResult> {
  if (!config.bluesky.identifier || !config.bluesky.appPassword) return 'skipped'
  if (!(await claimNotification(domain, 'bluesky'))) {
    log.debug(`[bluesky] ${domain} already claimed; skipping`)
    return 'skipped'
  }
  let slot: Awaited<ReturnType<typeof reserveBlueskySlot>>
  try {
    slot = await reserveBlueskySlot(clock(), config.bluesky.minIntervalMs)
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
  const result = await deliver('bluesky', domain, () => notifyBluesky(outcome))
  if (result === 'failed') {
    await releaseBlueskySlot(slot.slot).catch((err: unknown) => {
      log.error(`[bluesky] could not release the slot after ${domain} failed:`, (err as Error).message)
    })
  }
  return result
}

async function deliver(channel: string, domain: string, post: () => Promise<boolean>): Promise<ChannelResult> {
  let posted = false
  try {
    posted = await post()
    if (!posted) log.warn(`[${channel}] ${domain} was not posted`)
  }
  catch (err) {
    log.error(`[${channel}] failed to post ${domain}:`, (err as Error).message)
  }
  if (!posted) {
    await releaseNotificationClaim(domain, channel)
    return 'failed'
  }
  await recordCompletion(`[${channel}] ${domain}`, () => markNotificationPosted(domain, channel))
  log.success(`[${channel}] posted ${domain}`)
  return 'posted'
}
