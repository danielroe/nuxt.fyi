import { config } from '../config.ts'

/** Image a notification can carry: our capture, the site's og:image, or nothing. */
export type PostImageSource = 'screenshot' | 'og-image' | 'none'

export interface PostImageInput {
  screenshotKey: string | null
  ogImageKey: string | null
  /** Upstream og:image URL, used when the ImageKit copy never landed. */
  ogImage: string | null
  /** The vision model's `capture` verdict on the screenshot: `ok` when it shows the
   *  page, a wall or failure state otherwise. `null` means the row was never classified,
   *  and is treated as usable. */
  captureQuality: string | null
}

export function imagekitUrl(filePath: string): string | null {
  if (!config.imagekit.urlEndpoint) return null
  return `${config.imagekit.urlEndpoint.replace(/\/$/, '')}${filePath}`
}

/**
 * A capture the vision model judged as anything but `ok` names a wall or a failure
 * (cookie wall, bot challenge, error page, blank, parked, login wall, overlay), so the
 * screenshot isn't a usable view of the site.
 */
function screenshotIsUsable(input: PostImageInput): boolean {
  return Boolean(input.screenshotKey) && (input.captureQuality === null || input.captureQuality === 'ok')
}

/**
 * Picks the image a notification should carry. An unusable screenshot is never posted:
 * the og:image stands in when there is one, otherwise the post goes out without an
 * image.
 *
 * `prefer` is which image wins when both are available.
 */
export function choosePostImage(input: PostImageInput, prefer: 'screenshot' | 'og-image'): PostImageSource {
  const usableScreenshot = screenshotIsUsable(input)
  const hasOgImage = Boolean(input.ogImageKey || input.ogImage)
  if (prefer === 'screenshot') {
    if (usableScreenshot) return 'screenshot'
    return hasOgImage ? 'og-image' : 'none'
  }
  if (hasOgImage) return 'og-image'
  return usableScreenshot ? 'screenshot' : 'none'
}

/**
 * URL for the chosen image, preferring the ImageKit copy and falling back to the
 * upstream og:image URL. Null when the choice has no URL we can post, including a
 * screenshot on a deployment without ImageKit.
 */
export function postImageUrl(input: PostImageInput, source: PostImageSource): string | null {
  if (source === 'screenshot') {
    return input.screenshotKey ? imagekitUrl(input.screenshotKey) : null
  }
  if (source === 'og-image') {
    const keyUrl = input.ogImageKey ? imagekitUrl(input.ogImageKey) : null
    return keyUrl ?? input.ogImage
  }
  return null
}
