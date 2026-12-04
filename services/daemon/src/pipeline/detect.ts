import { config } from '../config.ts'
import { log } from '../log.ts'
import { shouldSkipDomain } from '../domains.ts'
import { mergeDetection } from '../detection-state.ts'
import { detectDomain } from '../scan/index.ts'
import {
  getScan,
  lastVersionCheck,
  recordDetection,
  recordVersionCheck,
  withTransaction,
} from '../store.ts'
import { handoff, publishHandoff, publishPendingHandoffs, stageHandoff, type Handoff } from './outbox.ts'
import { flushPendingReplies } from './replies.ts'
import type { Messages, PipelineDeps } from './types.ts'

const DAY_MS = 24 * 60 * 60 * 1000

interface DetectedState {
  isNuxt: boolean
  finalUrl: string | null
  ogImage: string | null
  redirectedTo: string | null
}

/**
 * The message a detection result hands off to: detection of the redirect destination, or
 * capture of a confirmed Nuxt hit. Null when there is nothing to hand off, including a
 * redirect to a skipped domain.
 */
function nextHandoff(message: Messages['detect'], state: DetectedState, now: number): Handoff | null {
  if (state.redirectedTo && state.redirectedTo !== message.domain) {
    if (shouldSkipDomain(state.redirectedTo)) return null
    return handoff('detect', { domain: state.redirectedTo, reason: 'redirect' }, now)
  }
  if (state.isNuxt && state.finalUrl) {
    return handoff('capture', { domain: message.domain, finalUrl: state.finalUrl, candidateOgImage: state.ogImage }, now)
  }
  return null
}

/**
 * Detection handler: runs the cheap HTML/probe/JS pipeline, persists the merged result,
 * and hands off either to a capture for a confirmed Nuxt hit or to the pending-reply
 * flusher when there is nothing to capture. A redirect to another registrable domain
 * publishes detection for the destination instead.
 *
 * The handoff is written to the outbox in the same transaction as the detection, so a
 * failed publish is retried by a redelivery that finds the scan fresh, or by the sweep.
 */
export async function handleDetect(message: Messages['detect'], deps: PipelineDeps): Promise<void> {
  const { domain, reason } = message
  const clock = deps.now ?? Date.now
  const now = clock()

  const existing = await getScan(domain)
  if (existing && reason !== 'rescan') {
    const freshness = reason === 'reply' ? config.replyFreshnessMs : config.rescanAfterMs
    if (now - existing.scanned_at < freshness) {
      log.debug(`[detect] ${domain} recently scanned, skipping`)
      const handoffAt = (at: number) => nextHandoff(message, {
        isNuxt: existing.is_nuxt === 1,
        finalUrl: existing.final_url,
        ogImage: existing.og_image,
        redirectedTo: existing.redirected_to,
      }, at)
      const next = handoffAt(now)
      // A republished handoff flushes once its own result lands. A redelivery can land
      // after UTC midnight, so the previous day's key is checked too.
      const pending = next && [next.idempotencyKey, handoffAt(now - DAY_MS)!.idempotencyKey]
      if (pending && await publishPendingHandoffs(deps.publish, pending, clock()) > 0) return
      if (reason === 'reply') await flushPendingReplies(domain)
      return
    }
  }

  const outcome = await detectDomain(domain)

  const { merged, next } = await withTransaction(async () => {
    // The raw observation is history; what we store is smoothed. A previous negative
    // corroborates this one, which is what lets a genuine migration off Nuxt land without
    // a single flaky scan being able to.
    const previousCheck = await lastVersionCheck(domain)
    await recordVersionCheck({
      domain,
      isNuxt: outcome.detection.isNuxt,
      nuxtVersion: outcome.detection.nuxtVersion,
      outcome: outcome.outcome,
      blockSignal: outcome.blockSignal,
      checkedAt: now,
    })
    const merged = mergeDetection(existing, outcome, {
      allowDowngrade: previousCheck?.outcome === 'ok' && previousCheck.is_nuxt === 0,
    })
    await recordDetection({
      domain: outcome.domain,
      isNuxt: merged.isNuxt,
      nuxtVersion: merged.nuxtVersion,
      confidence: merged.confidence,
      signals: merged.signals,
      finalUrl: outcome.finalUrl,
      title: outcome.title,
      ogImage: outcome.ogImage,
      redirectedTo: outcome.redirectedTo,
      error: outcome.error,
      outcome: outcome.outcome,
      blockSignal: outcome.blockSignal,
      httpStatus: outcome.httpStatus,
      hostingPlatform: outcome.hostingPlatform,
      hostingCdn: outcome.hostingCdn,
    })
    const next = nextHandoff(message, {
      isNuxt: merged.isNuxt,
      finalUrl: outcome.finalUrl,
      ogImage: outcome.ogImage,
      redirectedTo: outcome.redirectedTo,
    }, now)
    if (next) await stageHandoff(next, now)
    return { merged, next }
  })
  if (merged.heldDowngrade) {
    log.warn(`[detect] ${domain} read as non-Nuxt but was ${existing?.nuxt_version ?? 'a confirmed hit'}; awaiting a second opinion`)
  }

  if (next) {
    if (next.topic === 'detect') log.info(`[detect] ${domain} redirects to ${next.message.domain}; publishing destination`)
    else log.success(`[detect] ${domain} is Nuxt (confidence=${merged.confidence}, version=${merged.nuxtVersion ?? 'unknown'})`)
    await publishHandoff(deps.publish, next, clock())
    return
  }

  if (outcome.redirectedTo && outcome.redirectedTo !== domain) log.info(`[detect] ${domain} redirects to ${outcome.redirectedTo}; not following`)
  else if (outcome.error) log.debug(`[detect] ${domain} error: ${outcome.error}`)
  else log.debug(`[detect] ${domain} not Nuxt`)
  await flushPendingReplies(domain)
}
