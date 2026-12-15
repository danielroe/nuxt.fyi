import type { ScanOutcome } from '../scan/index.ts'
import type { ScanRow } from '../store.ts'

export function parseSignals(raw: string): ScanOutcome['detection']['signals'] {
  try { return JSON.parse(raw) as ScanOutcome['detection']['signals'] }
  catch { return [] }
}

/**
 * Rebuilds the notification shape from a persisted scan row. Notifications run in a
 * separate delivery from capture, so the row is the only shared state; the vision result
 * itself stays null, but the columns notifications read from are copied over.
 */
export function outcomeFromScan(scan: ScanRow): ScanOutcome {
  return {
    domain: scan.domain,
    detection: {
      isNuxt: scan.is_nuxt === 1,
      confidence: scan.confidence,
      nuxtVersion: scan.nuxt_version,
      signals: parseSignals(scan.signals),
    },
    outcome: scan.outcome,
    blockSignal: scan.block_signal as ScanOutcome['blockSignal'],
    httpStatus: scan.http_status,
    hostingPlatform: scan.hosting_platform,
    hostingCdn: scan.hosting_cdn,
    modules: scan.modules,
    finalUrl: scan.final_url,
    title: scan.title,
    description: null,
    ogImage: scan.og_image,
    screenshotKey: scan.screenshot_key,
    ogImageKey: scan.og_image_key,
    nsfwLabel: scan.nsfw_label,
    nsfwScore: scan.nsfw_score,
    nsfwCategories: scan.nsfw_categories,
    nsfwClassifiedAt: scan.nsfw_classified_at,
    captureQuality: scan.capture_quality,
    vision: null,
    redirectedTo: scan.redirected_to,
    error: scan.error,
  }
}
