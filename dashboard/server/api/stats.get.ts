import type { StatsResponse, VersionBucket } from '#shared/api'
import { defineEventHandler } from 'nuxt/server'
import { one, query } from '../utils/db'
import { fixtureStats } from '../utils/fixtures'
import { getPublishedNuxtVersions } from '../utils/nuxt-versions'

interface ScanCountsRow {
  scans: number
  nuxt_hits: number
  errors: number
  blocked: number
  last_scan_at: number
}

interface DomainCountsRow {
  domains: number
  pending_scan: number
}

export default defineEventHandler(async (): Promise<StatsResponse> => {
  if (process.env.NUXT_FIXTURES) return fixtureStats

  const [scanCounts, domainCounts, notificationChannels, rawVersions, hosting, published] = await Promise.all([
    one<ScanCountsRow>(`
      SELECT COUNT(*) AS scans,
             COUNT(*) FILTER (WHERE is_nuxt = 1) AS nuxt_hits,
             COUNT(*) FILTER (WHERE error IS NOT NULL) AS errors,
             COUNT(*) FILTER (WHERE outcome = 'blocked') AS blocked,
             MAX(scanned_at) AS last_scan_at
      FROM scans
    `),
    // `scans.domain` is the primary key, so the left join yields exactly one row per domain.
    one<DomainCountsRow>(`
      SELECT COUNT(*) AS domains,
             COUNT(*) FILTER (WHERE s.domain IS NULL) AS pending_scan
      FROM domains d
      LEFT JOIN scans s ON s.domain = d.domain
    `),
    query<{ channel: string, count: number }>(`
      SELECT channel, COUNT(*) AS count FROM notifications
      WHERE posted_at IS NOT NULL
      GROUP BY channel
    `),
    query<{ version: string, count: number }>(`
      SELECT COALESCE(nuxt_version, 'unknown') AS version, COUNT(*) AS count
      FROM scans WHERE is_nuxt = 1
      GROUP BY version ORDER BY COUNT(*) DESC
    `),
    query<{ label: string, count: number }>(`
      SELECT COALESCE(
        hosting_platform,
        CASE WHEN hosting_cdn IS NOT NULL THEN hosting_cdn || ' (cdn)' END,
        'unknown'
      ) AS label, COUNT(*) AS count
      FROM scans WHERE is_nuxt = 1
      GROUP BY label ORDER BY COUNT(*) DESC
    `),
    getPublishedNuxtVersions(),
  ])

  const stats = {
    domains: domainCounts!.domains,
    scans: scanCounts!.scans,
    nuxtHits: scanCounts!.nuxt_hits,
    errors: scanCounts!.errors,
    notifications: notificationChannels.reduce((sum, row) => sum + row.count, 0),
    blocked: scanCounts!.blocked,
    pendingScan: domainCounts!.pending_scan,
    lastScanAt: scanCounts!.last_scan_at,
  }

  // Versions split into three buckets used by the dashboard's chart vs. sidebar:
  //   'published'    - found in npm's nuxt registry
  //   'off-registry' - semver-shaped but not in npm (detection leak)
  //   'unknown'      - Nuxt was detected but no version could be sniffed
  // When the registry table is empty (first boot before ingest runs), every detected version
  // falls back to 'published' so the dataset isn't silently mislabelled.
  const haveRegistry = published.size > 0
  const versions = rawVersions.map((row) => {
    let bucket: VersionBucket
    if (row.version === 'unknown') bucket = 'unknown'
    else if (!haveRegistry) bucket = 'published'
    else bucket = published.has(row.version) ? 'published' : 'off-registry'
    return { ...row, bucket }
  })

  return { stats, versions, hosting, notificationChannels }
})
