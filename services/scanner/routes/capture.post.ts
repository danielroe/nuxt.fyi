import { defineHandler } from 'nitro'
import { readBody } from 'nitro/h3'
import { consola } from 'consola'
import { isAuthorised, scannerToken } from '../src/auth.ts'
import { screenshot } from '../src/headless.ts'
import { uploadScreenshot } from '../src/imagekit.ts'
import { analyseImage, legacyNsfw, type LegacyNsfw, type VisionResult } from '../src/vision.ts'

const log = consola.withTag('capture')

interface CaptureBody {
  url: string
  domain: string
}

interface CaptureResponse {
  imageKey: string | null
  imageUrl: string | null
  width: number
  height: number
  bytes: number
  capturedAt: number
  nsfw: LegacyNsfw | null
  vision: VisionResult | null
  error: string | null
}

const SCANNER_TOKEN = scannerToken()
const IMAGEKIT_URL_ENDPOINT = process.env.IMAGEKIT_URL_ENDPOINT || ''
const IMAGEKIT_PRIVATE_KEY = process.env.IMAGEKIT_PRIVATE_KEY || ''
const IMAGEKIT_ROOT_FOLDER = process.env.IMAGEKIT_ROOT_FOLDER || '/nuxt-fyi'
const SCREENSHOT_BUDGET_MS = Number(process.env.SCREENSHOT_BUDGET_MS) || 60_000

if (!SCANNER_TOKEN) {
  log.warn('SCANNER_TOKEN is empty; every /capture request will 401')
}

/**
 * Captures a screenshot of `url`, analyses the bytes with a vision model, then uploads to
 * ImageKit. The classification doesn't gate the upload: the dashboard requires the bytes
 * available regardless of label so it can render a blurred placeholder. All three steps
 * are independently fallible; partial failures still return the parts that succeeded.
 * Auth is a static bearer token shared between daemon and scanner via the
 * `SCANNER_TOKEN` env var on both apps.
 */
export default defineHandler(async (event): Promise<CaptureResponse> => {
  if (!isAuthorised(event.req.headers.get('authorization'), SCANNER_TOKEN)) {
    event.res.status = 401
    return errorResponse('unauthorised')
  }

  let body: CaptureBody | undefined
  try {
    body = await readBody<CaptureBody>(event)
  }
  catch {
    event.res.status = 400
    return errorResponse('invalid json body')
  }
  if (!body || typeof body.url !== 'string' || typeof body.domain !== 'string') {
    event.res.status = 400
    return errorResponse('missing url or domain')
  }

  const startedAt = Date.now()
  try {
    const shot = await screenshot(body.url, body.domain, SCREENSHOT_BUDGET_MS)
    // Classify and upload in parallel: independent operations on the same buffer.
    const [vision, uploaded] = await Promise.all([
      analyseImage(shot.bytes, 'image/jpeg', {
        url: body.url,
        domain: body.domain,
        kind: 'screenshot',
        pageText: shot.pageText,
      }),
      uploadScreenshot(body.domain, shot.bytes, {
        urlEndpoint: IMAGEKIT_URL_ENDPOINT,
        privateKey: IMAGEKIT_PRIVATE_KEY,
        rootFolder: IMAGEKIT_ROOT_FOLDER,
      }),
    ])
    log.info(`${body.domain} captured (${shot.bytes.byteLength} bytes, ${Date.now() - startedAt}ms) ik=${uploaded ? 'yes' : 'no'} safety=${vision?.safety ?? 'unknown'} capture=${vision?.capture ?? 'unknown'}`)
    return {
      imageKey: uploaded?.filePath ?? null,
      imageUrl: uploaded?.url ?? null,
      width: shot.width,
      height: shot.height,
      bytes: shot.bytes.byteLength,
      capturedAt: Date.now(),
      nsfw: legacyNsfw(vision),
      vision,
      error: uploaded ? null : 'imagekit upload failed',
    }
  }
  catch (err) {
    const message = (err as Error).message
    log.warn(`${body.domain} screenshot failed: ${message}`)
    event.res.status = 500
    return {
      imageKey: null,
      imageUrl: null,
      width: 0,
      height: 0,
      bytes: 0,
      capturedAt: Date.now(),
      nsfw: null,
      vision: null,
      error: `screenshot: ${message}`,
    }
  }
})

function errorResponse(message: string): CaptureResponse {
  return {
    imageKey: null,
    imageUrl: null,
    width: 0,
    height: 0,
    bytes: 0,
    capturedAt: Date.now(),
    nsfw: null,
    vision: null,
    error: message,
  }
}
