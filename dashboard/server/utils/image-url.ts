import type { ImageSources } from '#shared/api'

/**
 * Image sources for a hit, returned to the client so it can render either the screenshot
 * or the upstream og:image (and let the user toggle).
 *
 * - `screenshotKey` / `ogImageKey` are ImageKit paths to feed `<NuxtImg provider="imagekit">`.
 *   These exist for every Nuxt-confirmed row scanned after ImageKit was wired in.
 * - `ogImageUrl` is the original upstream og:image URL, retained as a last-resort fallback
 *   for the handful of rows where the daemon recorded an og:image origin but the ImageKit
 *   upload never landed (network failure, ImageKit downtime). Plain `<img src>` renders it.
 * - `nsfwLabel` is the classifier's verdict on the screenshot bytes. Null = unclassified
 *   (older row or classifier failed). `suggestive` renders normally; `nsfw` is blurred
 *   with a click-to-reveal control.
 * - `altText` describes the screenshot in one sentence; null when the row predates the
 *   vision model or classification failed.
 * - `captureQuality` is what the screenshot actually shows (`ok`, `cookie-wall`,
 *   `error-page`, ...); null when the row was never classified.
 */
export function imageSourcesFor(input: {
  ogImage: string | null
  screenshotKey: string | null
  ogImageKey: string | null
  nsfwLabel: ImageSources['nsfwLabel']
  altText: string | null
  captureQuality: string | null
}): ImageSources {
  return {
    screenshotKey: input.screenshotKey,
    ogImageKey: input.ogImageKey,
    ogImageUrl: input.ogImage,
    nsfwLabel: input.nsfwLabel,
    altText: input.altText,
    captureQuality: input.captureQuality,
  }
}
