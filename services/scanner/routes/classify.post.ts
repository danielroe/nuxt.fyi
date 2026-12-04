import { defineHandler } from 'nitro'
import { readBody } from 'nitro/h3'
import { consola } from 'consola'
import { isAuthorised, scannerToken } from '../src/auth.ts'
import { boundImageSize } from '../src/image.ts'
import { analyseImage, legacyNsfw, type LegacyNsfw, type VisionContext, type VisionResult } from '../src/vision.ts'

const log = consola.withTag('classify')

interface ClassifyBody {
  /** Public URL to fetch and classify. The backfill script feeds ImageKit URLs here, but
   *  any reachable image URL works. */
  url: string
  /** Domain the image belongs to. Defaults to the URL's hostname. */
  domain?: string
  /** URL of the page the image came from. Defaults to `url`. */
  pageUrl?: string
  kind?: VisionContext['kind']
  /** Title, description and leading body text of the page the image came from, when known. */
  pageText?: string
}

interface ClassifyResponse {
  nsfw: LegacyNsfw | null
  vision: VisionResult | null
  bytes: number
  error: string | null
}

const SCANNER_TOKEN = scannerToken()
const FETCH_TIMEOUT_MS = 15_000
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024

/**
 * Backfill endpoint. Pulls an image from `url`, classifies it, returns the result. The
 * caller is responsible for persisting the classification; this route is stateless.
 */
export default defineHandler(async (event): Promise<ClassifyResponse> => {
  if (!isAuthorised(event.req.headers.get('authorization'), SCANNER_TOKEN)) {
    event.res.status = 401
    return { nsfw: null, vision: null, bytes: 0, error: 'unauthorised' }
  }

  let body: ClassifyBody | undefined
  try {
    body = await readBody<ClassifyBody>(event)
  }
  catch {
    event.res.status = 400
    return { nsfw: null, vision: null, bytes: 0, error: 'invalid json body' }
  }
  if (!body || typeof body.url !== 'string') {
    event.res.status = 400
    return { nsfw: null, vision: null, bytes: 0, error: 'missing url' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(body.url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; NuxtFyi-Classifier/0.1; +https://nuxt.fyi)' },
    })
    if (!res.ok) {
      log.warn(`${body.url} returned ${res.status}`)
      event.res.status = 502
      return { nsfw: null, vision: null, bytes: 0, error: `fetch returned ${res.status}` }
    }
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
      log.warn(`${body.url} too large (${buf.byteLength} bytes)`)
      return { nsfw: null, vision: null, bytes: buf.byteLength, error: 'image too large' }
    }
    const mediaType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg'
    const image = await boundImageSize(buf, mediaType)
    const vision = await analyseImage(image.bytes, image.mediaType, {
      url: typeof body.pageUrl === 'string' && body.pageUrl ? body.pageUrl : body.url,
      domain: body.domain || hostnameOf(body.url),
      kind: body.kind === 'screenshot' ? 'screenshot' : 'og-image',
      pageText: typeof body.pageText === 'string' ? body.pageText : undefined,
    })
    return {
      nsfw: legacyNsfw(vision),
      vision,
      bytes: buf.byteLength,
      error: vision ? null : 'vision classification unavailable',
    }
  }
  catch (err) {
    const message = (err as Error).message
    log.warn(`${body.url} classify failed: ${message}`)
    event.res.status = 500
    return { nsfw: null, vision: null, bytes: 0, error: message }
  }
  finally {
    clearTimeout(timer)
  }
})

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname
  }
  catch {
    return url
  }
}
