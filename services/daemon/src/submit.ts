import { config, scanFreshnessMs } from './config.ts'
import { canonicalDomain, normaliseUrl, shouldSkipDomain } from './domains.ts'
import { idempotencyKey, type Messages, type Publisher } from './pipeline/index.ts'
import type { ScanRow } from './store.ts'

export interface SubmitDeps {
  /** Publishes the detection when the domain needs a scan. */
  publish: Publisher
  /** Looks up an existing scan so recently-scanned domains skip the queue. */
  getScan: (domain: string) => Promise<ScanRow | undefined>
  /** Records a new domain with zero Bluesky sightings so it shows up on /recent without inflating seen_count. */
  recordDomainIfNew: (domain: string) => Promise<void>
  /** Defaults to Date.now. */
  now?: () => number
}

export interface SubmitOk {
  ok: true
  domain: string
  status: 'queued' | 'recently-scanned'
  isNuxt?: boolean
  scannedAt?: number
}

export interface SubmitErr {
  ok: false
  error: string
}

export type SubmitResponse = SubmitOk | SubmitErr

export interface SubmitDecision {
  status: number
  body: SubmitResponse
}

/**
 * Pure decision function for the dashboard's `/api/submit` route: validates a URL,
 * records the sighting, and publishes detection unless the stored scan is recent enough.
 * Separated from the HTTP handler so it can be exercised without a server or a queue.
 */
export async function decideSubmit(input: unknown, deps: SubmitDeps): Promise<SubmitDecision> {
  if (typeof input !== 'string' || input.length === 0) {
    return { status: 400, body: { ok: false, error: 'missing url' } }
  }
  if (input.length > 512) {
    return { status: 400, body: { ok: false, error: 'url too long' } }
  }
  const normalised = normaliseUrl(input)
  if (!normalised) {
    return { status: 400, body: { ok: false, error: 'invalid url' } }
  }
  const domain = canonicalDomain(normalised.hostname)
  if (shouldSkipDomain(domain) || shouldSkipDomain(normalised.registrable)) {
    return { status: 400, body: { ok: false, error: 'domain is on the global skip list' } }
  }

  await deps.recordDomainIfNew(domain)

  const existing = await deps.getScan(domain)
  const now = deps.now?.() ?? Date.now()
  const freshness = scanFreshnessMs(existing?.outcome, config.rescanAfterMs)
  if (existing && now - existing.scanned_at < freshness) {
    return {
      status: 200,
      body: {
        ok: true,
        domain,
        status: 'recently-scanned',
        isNuxt: existing.is_nuxt === 1,
        scannedAt: existing.scanned_at,
      },
    }
  }

  const detect: Messages['detect'] = { domain, reason: 'submit' }
  const retryOf = existing?.outcome === 'error' ? existing.scanned_at : undefined
  await deps.publish.send('detect', detect, { idempotencyKey: idempotencyKey('detect', detect, now, retryOf) })
  return { status: 200, body: { ok: true, domain, status: 'queued' } }
}
