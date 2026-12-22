import { createError, defineEventHandler, getRouterParam } from 'nuxt/server'
import type { HitDetailResponse, Signal } from '#shared/api'
import { one, query, type DomainRow, type NotificationRow, type ScanRow } from '../../utils/db'
import { fixtureHitDetail } from '../../utils/fixtures'
import { imageSourcesFor } from '../../utils/image-url'

export default defineEventHandler(async (event): Promise<HitDetailResponse> => {
  const domain = getRouterParam(event, 'domain')
  if (!domain) throw createError({ status: 400, statusText: 'domain required' })
  if (process.env.NUXT_FIXTURES) return fixtureHitDetail(domain)

  const scan = await one<ScanRow>(`SELECT * FROM scans WHERE domain = $1`, [domain])
  if (!scan) throw createError({ status: 404, statusText: 'not found' })

  const [seen, notifications, rankRow] = await Promise.all([
    one<DomainRow>(`SELECT * FROM domains WHERE domain = $1`, [domain]),
    query<NotificationRow>(
      `SELECT * FROM notifications WHERE domain = $1 AND posted_at IS NOT NULL ORDER BY posted_at`,
      [domain],
    ),
    one<{ rank: number }>(
      `SELECT rank FROM tranco_rank WHERE domain = $1 OR domain = REPLACE($1, 'www.', '') LIMIT 1`,
      [domain],
    ),
  ])

  return {
    rank: rankRow?.rank ?? null,
    domain: scan.domain,
    isNuxt: !!scan.is_nuxt,
    scannedAt: scan.scanned_at,
    version: scan.nuxt_version,
    confidence: scan.confidence,
    signals: (() => { try { return JSON.parse(scan.signals) as Signal[] } catch { return [] } })(),
    finalUrl: scan.final_url,
    title: scan.title,
    error: scan.error,
    outcome: scan.outcome,
    blockSignal: scan.block_signal,
    httpStatus: scan.http_status,
    hostingPlatform: scan.hosting_platform,
    hostingCdn: scan.hosting_cdn,
    modules: scan.modules,
    image: imageSourcesFor({
      ogImage: scan.og_image,
      screenshotKey: scan.screenshot_key,
      ogImageKey: scan.og_image_key,
      nsfwLabel: scan.nsfw_label,
      altText: scan.alt_text,
      captureQuality: scan.capture_quality,
    }),
    siteCategory: scan.site_category,
    redirectedTo: scan.redirected_to,
    firstSeenAt: seen?.first_seen_at ?? null,
    lastSeenAt: seen?.last_seen_at ?? null,
    seenCount: seen?.seen_count ?? null,
    notifications: notifications.map(n => ({ channel: n.channel, postedAt: n.posted_at! })),
  }
})
