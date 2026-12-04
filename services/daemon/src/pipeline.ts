import { log } from './log.ts'
import {
  claimNotification,
  markNotificationPosted,
  recordScan,
  releaseNotificationClaim,
  type ScanRow,
} from './store.ts'
import type { ScanOutcome } from './scan/index.ts'
import { notifyDiscord } from './notify/discord.ts'
import { notifyBluesky } from './notify/bluesky.ts'

/**
 * Writes a scan outcome to the `scans` table, overwriting any prior row for the same
 * domain. No I/O outside the database.
 */
export async function persistOutcome(outcome: ScanOutcome): Promise<void> {
  const row: Omit<ScanRow, 'scanned_at'> = {
    domain: outcome.domain,
    is_nuxt: outcome.detection.isNuxt ? 1 : 0,
    nuxt_version: outcome.detection.nuxtVersion,
    confidence: outcome.detection.confidence,
    signals: JSON.stringify(outcome.detection.signals),
    final_url: outcome.finalUrl,
    title: outcome.title,
    og_image: outcome.ogImage,
    screenshot_key: outcome.screenshotKey,
    og_image_key: outcome.ogImageKey,
    nsfw_label: outcome.nsfwLabel,
    nsfw_score: outcome.nsfwScore,
    nsfw_categories: outcome.nsfwCategories,
    nsfw_classified_at: outcome.nsfwClassifiedAt,
    redirected_to: outcome.redirectedTo,
    error: outcome.error,
    outcome: outcome.outcome,
    block_signal: outcome.blockSignal,
    http_status: outcome.httpStatus,
    hosting_platform: outcome.hostingPlatform,
    hosting_cdn: outcome.hostingCdn,
    alt_text: outcome.vision?.altText ?? null,
    capture_quality: outcome.vision?.capture ?? null,
    site_category: outcome.vision?.category ?? null,
    vision_model: outcome.vision?.model ?? null,
  }
  await recordScan(row)
}

/**
 * Posts a confirmed Nuxt hit to every configured notification channel.
 *
 * Each channel is claimed in the `notifications` table before the post, so two daemon
 * instances overlapping during a deploy can't both post the same domain. A claim that
 * doesn't turn into a post is dropped again, leaving the domain retryable. Failures on
 * one channel don't abort the others; each is logged and swallowed so a flaky webhook
 * can't block a Bluesky post.
 */
export async function dispatchNotifications(outcome: ScanOutcome): Promise<void> {
  const channels: Array<{ name: string, post: (o: ScanOutcome) => Promise<boolean> }> = [
    { name: 'discord', post: notifyDiscord },
    { name: 'bluesky', post: notifyBluesky },
  ]
  for (const { name, post } of channels) {
    if (!(await claimNotification(outcome.domain, name))) {
      log.debug(`[${name}] ${outcome.domain} already claimed; skipping`)
      continue
    }
    try {
      const posted = await post(outcome)
      if (posted) {
        await markNotificationPosted(outcome.domain, name)
        log.success(`[${name}] posted ${outcome.domain}`)
      }
      else {
        await releaseNotificationClaim(outcome.domain, name)
      }
    }
    catch (err) {
      log.error(`[${name}] failed to post ${outcome.domain}:`, (err as Error).message)
      await releaseNotificationClaim(outcome.domain, name)
    }
  }
}
