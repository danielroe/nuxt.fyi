import { createInlinePublisher } from '@nuxt-fyi/daemon/pipeline'
import { createVercelPublisher } from '@nuxt-fyi/daemon/queue'
import { getScan, recordDomainIfNew } from '@nuxt-fyi/daemon/store'
import { decideSubmit, type SubmitDecision } from '@nuxt-fyi/daemon/submit'
import { createError, defineEventHandler, getRequestIP, readBody } from 'nuxt/server'
import type { SubmitResult } from '#shared/api'
import { useDatabase } from '../utils/db'
import { rateLimit, sweep } from '../utils/rate-limit'

interface SubmitBody { url?: unknown }

// Without Vercel there is no queue, so local submissions run the pipeline in process.
const publish = process.env.VERCEL ? createVercelPublisher() : createInlinePublisher()
const RATE_LIMIT = Number(process.env.SUBMIT_RATE_LIMIT || 5)
const RATE_WINDOW_MS = Number(process.env.SUBMIT_RATE_WINDOW_MS || 60_000)
// NUXT_UI_ONLY mode proxies every /api/** to the deployed dashboard via route rules,
// so this handler isn't even reached in that mode. NUXT_FIXTURES stops short of the
// queue to keep offline UI work side-effect-free.
const FIXTURES = !!process.env.NUXT_FIXTURES

const buckets = new Map<string, { count: number, resetAt: number }>()

// `x-vercel-forwarded-for` is set by Vercel's edge and cannot be spoofed there, so it is
// trusted only when running on Vercel.
function clientIp(headers: Headers): string | undefined {
  if (process.env.VERCEL) {
    const vercelIp = headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
    if (vercelIp) return vercelIp
  }
  const forwarded = headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || undefined
}

export default defineEventHandler(async (event): Promise<SubmitResult> => {
  if (FIXTURES) {
    return {
      ok: true,
      domain: 'example.com',
      status: 'queued' as const,
      note: 'fixtures mode: no real submission made',
    }
  }

  sweep(buckets)
  const ip = clientIp(event.req.headers) ?? getRequestIP(event, { xForwardedFor: true }) ?? 'unknown'

  const gate = rateLimit(buckets, ip, RATE_LIMIT, RATE_WINDOW_MS)
  event.res.headers.set('x-ratelimit-limit', String(RATE_LIMIT))
  event.res.headers.set('x-ratelimit-remaining', String(gate.remaining))
  event.res.headers.set('x-ratelimit-reset', String(Math.ceil(gate.resetAt / 1000)))
  if (!gate.ok) {
    event.res.headers.set('retry-after', String(Math.ceil((gate.resetAt - Date.now()) / 1000)))
    throw createError({ status: 429, statusText: 'Too Many Requests', message: 'too many submissions; try again shortly' })
  }

  const body = await readBody<SubmitBody>(event).catch(() => null)
  const url = body && typeof body.url === 'string' ? body.url.trim() : ''
  if (!url) throw createError({ status: 400, statusText: 'Bad Request', message: 'missing url' })
  if (url.length > 512) throw createError({ status: 400, statusText: 'Bad Request', message: 'url too long' })

  // Cheap pre-check so obviously-bad input fails fast. `decideSubmit` re-runs the full
  // canonical/skip logic via tldts.
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`
  let parsed: URL
  try { parsed = new URL(candidate) }
  catch { throw createError({ status: 400, statusText: 'Bad Request', message: 'invalid url' }) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createError({ status: 400, statusText: 'Bad Request', message: 'only http(s) urls are supported' })
  }

  if (!process.env.DATABASE_URL) {
    throw createError({ status: 503, statusText: 'Service Unavailable', message: 'submit endpoint is not configured' })
  }

  let decision: SubmitDecision
  try {
    await useDatabase()
    decision = await decideSubmit(candidate, { publish, getScan, recordDomainIfNew })
  }
  catch (err) {
    console.error('[submit] could not queue', err)
    throw createError({ status: 502, statusText: 'Bad Gateway', message: 'could not queue the scan' })
  }

  const payload = decision.body
  if (!payload.ok) {
    throw createError({ status: decision.status, statusText: 'Submit Failed', message: payload.error })
  }

  return {
    ok: true as const,
    domain: payload.domain,
    status: payload.status,
    isNuxt: payload.isNuxt,
    scannedAt: payload.scannedAt,
  }
})
