import { log } from '../log.ts'
import { captureForDomain } from '../scan/index.ts'
import { getScan, recordCapture, withTransaction } from '../store.ts'
import { handoff, publishHandoff, stageHandoff } from './outbox.ts'
import { flushPendingReplies } from './replies.ts'
import type { Messages, PipelineDeps } from './types.ts'

/**
 * Captures and persists the image columns for a domain, flushes pending replies (for the
 * domain and every domain in `via` that redirected to it), and publishes a notification
 * message. Notification runs after capture so the embeds can use the screenshot as a
 * thumbnail. The notification is written to the outbox in the same transaction as the
 * capture.
 */
export async function handleCapture(message: Messages['capture'], deps: PipelineDeps): Promise<void> {
  const clock = deps.now ?? Date.now
  const now = clock()
  const captured = await captureForDomain(message.domain, message.finalUrl, message.candidateOgImage)
  const notify = await withTransaction(async () => {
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
      replaceVision: captured.screenshotKey !== null,
      error: captured.error,
    })
    const stored = await getScan(message.domain)
    if (!stored || stored.is_nuxt !== 1) return null
    const next = handoff('notify', { domain: message.domain }, now)
    await stageHandoff(next, now)
    return next
  })

  await flushPendingReplies(message.domain, message.via)

  if (!notify) return
  log.debug(`[capture] ${message.domain} captured; publishing notifications`)
  await publishHandoff(deps.publish, notify, clock())
}
