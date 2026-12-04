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
} from '../store.ts'
import { idempotencyKey } from './keys.ts'
import { flushPendingReplies } from './replies.ts'
import type { Messages, PipelineDeps } from './types.ts'

/**
 * Detection handler: runs the cheap HTML/probe/JS pipeline, persists the merged result,
 * and hands off either to a capture for a confirmed Nuxt hit or to the pending-reply
 * flusher when there is nothing to capture. A redirect to another registrable domain
 * publishes detection for the destination instead.
 */
export async function handleDetect(message: Messages['detect'], deps: PipelineDeps): Promise<void> {
  const { domain, reason } = message
  const now = deps.now?.() ?? Date.now()

  const existing = await getScan(domain)
  if (existing && reason !== 'rescan') {
    const freshness = reason === 'reply' ? config.replyFreshnessMs : config.rescanAfterMs
    if (now - existing.scanned_at < freshness) {
      log.debug(`[detect] ${domain} recently scanned, skipping`)
      if (reason === 'reply') await flushPendingReplies(domain)
      return
    }
  }

  const outcome = await detectDomain(domain)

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
  if (merged.heldDowngrade) {
    log.warn(`[detect] ${domain} read as non-Nuxt but was ${existing?.nuxt_version ?? 'a confirmed hit'}; awaiting a second opinion`)
  }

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

  if (outcome.redirectedTo && outcome.redirectedTo !== domain) {
    log.info(`[detect] ${domain} redirects to ${outcome.redirectedTo}; publishing destination`)
    if (!shouldSkipDomain(outcome.redirectedTo)) {
      const next: Messages['detect'] = { domain: outcome.redirectedTo, reason: 'redirect' }
      await deps.publish.send('detect', next, { idempotencyKey: idempotencyKey('detect', next, now) })
    }
    return
  }

  if (merged.isNuxt && outcome.finalUrl) {
    log.success(`[detect] ${domain} is Nuxt (confidence=${merged.confidence}, version=${merged.nuxtVersion ?? 'unknown'})`)
    const capture: Messages['capture'] = {
      domain: outcome.domain,
      finalUrl: outcome.finalUrl,
      candidateOgImage: outcome.ogImage,
    }
    await deps.publish.send('capture', capture, { idempotencyKey: idempotencyKey('capture', capture, now) })
    return
  }

  if (outcome.error) log.debug(`[detect] ${domain} error: ${outcome.error}`)
  else log.debug(`[detect] ${domain} not Nuxt`)
  await flushPendingReplies(domain)
}
