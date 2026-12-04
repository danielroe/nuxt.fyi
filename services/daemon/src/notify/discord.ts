import { config } from '../config.ts'
import { log } from '../log.ts'
import { choosePostImage, postImageUrl } from './image.ts'
import type { ScanOutcome } from '../scan/index.ts'

const IMAGE_FETCH_TIMEOUT_MS = 10_000

/**
 * Fetches the image a post will carry so it can be attached directly to the Discord
 * webhook. Used for NSFW posts where we want a `SPOILER_*` filename instead of an
 * auto-rendered `embed.image` URL; Discord only honours spoiler semantics on attached
 * files, not on URL embeds.
 */
async function fetchImageBytes(url: string): Promise<{ bytes: Uint8Array, type: string } | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' })
    if (!res.ok) {
      log.warn(`[discord] image fetch returned ${res.status} for ${url}`)
      return null
    }
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      type: res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg',
    }
  }
  catch (err) {
    log.warn(`[discord] image fetch failed for ${url}: ${(err as Error).message}`)
    return null
  }
  finally { clearTimeout(timer) }
}

export async function notifyDiscord(outcome: ScanOutcome): Promise<boolean> {
  if (!config.discordWebhookUrl) {
    log.debug('[discord] no webhook configured, skipping')
    return false
  }
  if (!outcome.detection.isNuxt) return false

  const { domain, detection, finalUrl, title, nsfwLabel } = outcome
  const versionLabel = detection.nuxtVersion ? ` v${detection.nuxtVersion}` : ''
  const signalList = detection.signals.map(s => `\`${s.name}\``).join(', ') || '_none_'
  const isNsfw = nsfwLabel === 'nsfw'

  interface DiscordEmbed {
    title: string
    url: string
    description: string
    color: number
    fields: Array<{ name: string, value: string, inline?: boolean }>
    timestamp: string
    image?: { url: string }
  }

  const embed: DiscordEmbed = {
    title: title || domain,
    url: finalUrl || `https://${domain}`,
    description: `Nuxt${versionLabel} detected on \`${domain}\`${isNsfw ? ' — image hidden as spoiler (NSFW)' : ''}`,
    color: 0x00dc82,
    fields: [
      { name: 'Confidence', value: String(detection.confidence), inline: true },
      { name: 'Version', value: detection.nuxtVersion || 'unknown', inline: true },
      { name: 'Signals', value: signalList },
    ],
    timestamp: new Date().toISOString(),
  }

  const form = new FormData()

  const imageUrl = postImageUrl(outcome, choosePostImage(outcome, isNsfw ? 'screenshot' : 'og-image'))

  if (isNsfw) {
    // Discord only honours spoiler semantics on attached files (`SPOILER_*` filename),
    // not on URL-shaped `embed.image`. Fetch the chosen image and attach it; if the fetch
    // fails the post goes out with no image rather than an inline one.
    if (imageUrl) {
      const img = await fetchImageBytes(imageUrl)
      if (img) {
        const ext = img.type === 'image/png' ? 'png' : 'jpg'
        const blob = new Blob([Buffer.from(img.bytes)], { type: img.type })
        form.set('files[0]', blob, `SPOILER_${domain}.${ext}`)
        embed.image = { url: `attachment://SPOILER_${domain}.${ext}` }
      }
    }
  }
  else if (imageUrl) {
    embed.image = { url: imageUrl }
  }

  form.set('payload_json', JSON.stringify({ embeds: [embed] }))

  const res = await fetch(config.discordWebhookUrl, { method: 'POST', body: form })
  if (!res.ok) {
    log.error(`[discord] webhook failed: ${res.status} ${await res.text().catch(() => '')}`)
    return false
  }
  return true
}
