import { log } from '../log.ts'
import { captureForDomain } from '../scan/index.ts'
import { getScan, recordCapture } from '../store.ts'
import { idempotencyKey } from './keys.ts'
import { flushPendingReplies } from './replies.ts'
import type { Messages, PipelineDeps } from './types.ts'

/**
 * Captures and persists the image columns for a domain, flushes pending replies, and
 * publishes a notification message. Notification runs after capture so the embeds can
 * use the screenshot as a thumbnail.
 */
export async function handleCapture(message: Messages['capture'], deps: PipelineDeps): Promise<void> {
  const now = deps.now?.() ?? Date.now()
  const captured = await captureForDomain(message.domain, message.finalUrl, message.candidateOgImage)
  await recordCapture({
    domain: message.domain,
    ogImage: captured.ogImage,
    screenshotKey: captured.screenshotKey,
    ogImageKey: captured.ogImageKey,
    nsfwLabel: captured.nsfwLabel,
    nsfwScore: captured.nsfwScore,
    nsfwCategories: captured.nsfwCategories,
    nsfwClassifiedAt: captured.nsfwClassifiedAt,
    vision: captured.vision,
    error: captured.error,
  })

  await flushPendingReplies(message.domain)

  const stored = await getScan(message.domain)
  if (!stored || stored.is_nuxt !== 1) return
  log.debug(`[capture] ${message.domain} captured; publishing notifications`)
  const notify: Messages['notify'] = { domain: message.domain }
  await deps.publish.send('notify', notify, { idempotencyKey: idempotencyKey('notify', notify, now) })
}
