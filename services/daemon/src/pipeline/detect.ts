import { config, scanFreshnessMs } from '../config.ts'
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
import { errorRetryTimestamp, flushPendingReplies } from './replies.ts'
import type { Messages, PipelineDeps } from './types.ts'

const DAY_MS = 24 * 60 * 60 * 1000

interface DetectedState {
  isNuxt: boolean
  finalUrl: string | null
  ogImage: string | null
  redirectedTo: string | null
}

/**
 * A reply-triggered detection stays reply-triggered across a redirect, so the destination
 * is held to the reply freshness window.
 */
function nextHandoff(message: Messages['detect'], state: DetectedState, now: number, redirectRetryOf?: number): Handoff | null {
  const via = message.via ?? []
  if (state.redirectedTo && state.redirectedTo !== message.domain) {
    if (shouldSkipDomain(state.redirectedTo) || via.includes(state.redirectedTo)) return null
    return handoff('detect', {
      domain: state.redirectedTo,
      reason: message.reason === 'reply' ? 'reply' : 'redirect',
      via: [...via, message.domain],
    }, now, redirectRetryOf)
  }
  if (state.isNuxt && state.finalUrl) {
    return handoff('capture', {
      domain: message.domain,
      finalUrl: state.finalUrl,
      candidateOgImage: state.ogImage,
      ...(via.length > 0 ? { via } : {}),
    }, now)
  }
  return null
}

/**
 * Detection handler: runs the cheap HTML/probe/JS pipeline, persists the merged result,
 * and hands off either to a capture for a confirmed Nuxt hit or to the pending-reply
 * flusher when there is nothing to capture. A redirect to another registrable domain
 * publishes detection for the destination instead, carrying this domain in `via` so
 * replies pending on it are sent with the destination's scan.
 *
 * The handoff is written to the outbox in the same transaction as the detection, so a
 * failed publish is retried by a redelivery that finds the scan fresh, or by the sweep.
 */
export async function handleDetect(message: Messages['detect'], deps: PipelineDeps): Promise<void> {
  const { domain, reason } = message
  const via = message.via ?? []
  const clock = deps.now ?? Date.now
  const now = clock()

  const existing = await getScan(domain)
  if (existing && reason !== 'rescan') {
    const baseFreshness = reason === 'reply' ? config.replyFreshnessMs : config.rescanAfterMs
    const freshness = scanFreshnessMs(existing.outcome, baseFreshness)
    if (now - existing.scanned_at < freshness) {
      log.debug(`[detect] ${domain} recently scanned, skipping`)
      const redirectRetryOf = existing.redirected_to && existing.redirected_to !== domain
        ? await errorRetryTimestamp(existing.redirected_to)
        : undefined
      const handoffAt = (at: number) => nextHandoff(message, {
        isNuxt: existing.is_nuxt === 1,
        finalUrl: existing.final_url,
        ogImage: existing.og_image,
        redirectedTo: existing.redirected_to,
      }, at, redirectRetryOf)
      const next = handoffAt(now)
      // Replies can be waiting on a reply-triggered detection or anywhere on a redirect
      // chain, so those follow a cached redirect and flush from a reply-fresh scan. A
      // republished handoff flushes once its own result lands.
      const repliesWait = reason === 'reply' || via.length > 0
      if (repliesWait && next?.topic === 'detect') {
        await stageHandoff(next, now)
        await publishHandoff(deps.publish, next, clock())
        return
      }
      // A redelivery can land after UTC midnight, so the previous day's key is checked too.
      const pending = next && [next.idempotencyKey, handoffAt(now - DAY_MS)!.idempotencyKey]
      if (pending && await publishPendingHandoffs(deps.publish, pending, clock()) > 0) return
      if (repliesWait && now - existing.scanned_at < scanFreshnessMs(existing.outcome, config.replyFreshnessMs)) await flushPendingReplies(domain, via)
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
    const preserveMetadata = outcome.outcome !== 'ok' || merged.heldDowngrade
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
      preserveMetadata,
    })
    const redirectRetryOf = outcome.redirectedTo && outcome.redirectedTo !== outcome.domain
      ? await errorRetryTimestamp(outcome.redirectedTo)
      : undefined
    const next = nextHandoff(message, {
      isNuxt: merged.isNuxt && !preserveMetadata,
      finalUrl: outcome.finalUrl,
      ogImage: outcome.ogImage,
      redirectedTo: outcome.redirectedTo,
    }, now, redirectRetryOf)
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
  await flushPendingReplies(domain, via)
}
