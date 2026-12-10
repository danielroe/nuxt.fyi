import { AtpAgent } from '@atproto/api'
import { config } from '../config.ts'
import { log } from '../log.ts'
import { readResponseBytes } from '../read-bytes.ts'
import { imagekitUrl, type PostImageInput, type PostImageSource } from './image.ts'

let agent: AtpAgent | null = null
let loginPromise: Promise<AtpAgent | null> | null = null

/**
 * Lazy-login + cached `AtpAgent`. Returns null when credentials aren't configured or
 * login fails; callers are expected to treat that as "feature disabled" rather than an
 * error. Concurrent callers during the initial login share one in-flight login promise.
 */
export async function getAgent(): Promise<AtpAgent | null> {
  if (agent) return agent
  if (loginPromise) return loginPromise

  if (!config.bluesky.identifier || !config.bluesky.appPassword) {
    log.debug('[bluesky] no identifier or app password configured, skipping')
    return null
  }

  loginPromise = (async () => {
    const a = new AtpAgent({ service: config.bluesky.service })
    try {
      await a.login({
        identifier: config.bluesky.identifier,
        password: config.bluesky.appPassword,
      })
      log.info(`[bluesky] logged in as ${config.bluesky.identifier}`)
      agent = a
      return a
    }
    catch (err) {
      log.error(`[bluesky] login failed: ${(err as Error).message}`)
      return null
    }
    finally {
      loginPromise = null
    }
  })()
  return loginPromise
}

/**
 * DID of the currently-logged-in account, or null if we're not logged in. Used by the
 * Jetstream consumer to identify mentions of our own bot and to ignore posts we
 * authored ourselves.
 */
export async function getSelfDid(): Promise<string | null> {
  const a = await getAgent()
  return a?.session?.did ?? null
}

/** Bluesky blob upload limit. Our 1280x800 quality-80 JPEGs are 60–150KB so well under. */
const MAX_IMAGE_BYTES = 1_000_000

export interface ThumbSource {
  /** Direct URL to an image we'll fetch and re-upload as a Bluesky blob. */
  url: string
  /** Short label used only in log lines. */
  label: string
}

/**
 * Fetches each `ThumbSource` in order, uploading the first one that returns a valid
 * image under Bluesky's blob size cap, and returns the resulting blob ref ready to drop
 * into an `app.bsky.embed.external` card. Returns `undefined` if every source fails;
 * callers should render the card without a thumb in that case rather than erroring.
 */
export async function uploadCardThumb(
  agent: AtpAgent,
  sources: ThumbSource[],
  context: string,
): Promise<unknown | undefined> {
  for (const { url, label } of sources) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 10_000)
      let buf: Uint8Array | null
      let type: string
      try {
        const res = await fetch(url, { signal: controller.signal, redirect: 'follow' })
        if (!res.ok) {
          log.warn(`[bluesky] ${label} fetch returned ${res.status} for ${context}`)
          continue
        }
        type = res.headers.get('content-type') || 'image/jpeg'
        buf = await readResponseBytes(res, MAX_IMAGE_BYTES)
      }
      finally { clearTimeout(timer) }
      if (!buf) {
        log.warn(`[bluesky] ${label} for ${context} exceeds ${MAX_IMAGE_BYTES} bytes; trying next source`)
        continue
      }
      const uploaded = await agent.uploadBlob(buf, { encoding: type.split(';')[0]!.trim() })
      return uploaded.data.blob
    }
    catch (err) {
      log.warn(`[bluesky] ${label} upload failed for ${context}: ${(err as Error).message}`)
    }
  }
  return undefined
}

/**
 * Build the `ThumbSource[]` fallback chain for the image a post carries. The screenshot,
 * when it is the chosen image, comes first, then the ImageKit og:image copy and the
 * upstream og:image URL so a failed fetch still leaves the card with a thumb. Shared by
 * the firehose-notify and reply paths.
 */
export function thumbSourcesForImage(
  input: PostImageInput,
  source: PostImageSource,
): ThumbSource[] {
  const sources: ThumbSource[] = []
  const screenshotUrl = source === 'screenshot' && input.screenshotKey
    ? imagekitUrl(input.screenshotKey)
    : null
  const ogImageKeyUrl = source !== 'none' && input.ogImageKey ? imagekitUrl(input.ogImageKey) : null
  if (screenshotUrl) sources.push({ url: screenshotUrl, label: 'imagekit screenshot' })
  if (ogImageKeyUrl) sources.push({ url: ogImageKeyUrl, label: 'imagekit og:image' })
  if (source !== 'none' && input.ogImage) sources.push({ url: input.ogImage, label: 'upstream og:image' })
  return sources
}

/** The Bluesky self-label for a scan's NSFW classification. */
const SELF_LABEL: Record<'nsfw' | 'suggestive', string> = {
  nsfw: 'porn',
  suggestive: 'sexual',
}

/**
 * `labels` value for a post record, taken from the scan's classification alone so a
 * labelled post stays labelled whichever image it ends up carrying (or none).
 */
export function nsfwSelfLabels(
  label: 'safe' | 'suggestive' | 'nsfw' | null,
): { $type: 'com.atproto.label.defs#selfLabels', values: Array<{ val: string }> } | null {
  if (label !== 'nsfw' && label !== 'suggestive') return null
  return {
    $type: 'com.atproto.label.defs#selfLabels',
    values: [{ val: SELF_LABEL[label] }],
  }
}
