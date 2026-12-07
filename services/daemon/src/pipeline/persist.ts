import { recordScan, type ScanRow } from '../store.ts'
import type { ScanOutcome } from '../scan/index.ts'

/**
 * Writes a complete scan outcome to the `scans` table, overwriting any prior row for the
 * same domain.
 */
export async function persistOutcome(outcome: ScanOutcome): Promise<void> {
  const row: Omit<ScanRow, 'scanned_at'> = {
    domain: outcome.domain,
    is_nuxt: outcome.detection.isNuxt ? 1 : 0,
    nuxt_version: outcome.detection.nuxtVersion,
    confidence: outcome.detection.confidence,
    signals: JSON.stringify(outcome.detection.signals),
    final_url: outcome.finalUrl,
    title: outcome.title,
    og_image: outcome.ogImage,
    screenshot_key: outcome.screenshotKey,
    og_image_key: outcome.ogImageKey,
    nsfw_label: outcome.nsfwLabel,
    nsfw_score: outcome.nsfwScore,
    nsfw_categories: outcome.nsfwCategories,
    nsfw_classified_at: outcome.nsfwClassifiedAt,
    redirected_to: outcome.redirectedTo,
    error: outcome.error,
    outcome: outcome.outcome,
    block_signal: outcome.blockSignal,
    http_status: outcome.httpStatus,
    hosting_platform: outcome.hostingPlatform,
    hosting_cdn: outcome.hostingCdn,
    modules: outcome.modules,
    alt_text: outcome.vision?.altText ?? null,
    capture_quality: outcome.vision?.capture ?? null,
    site_category: outcome.vision?.category ?? null,
    vision_model: outcome.vision?.model ?? null,
  }
  await recordScan(row)
}
