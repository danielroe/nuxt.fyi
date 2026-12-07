/**
 * Response shapes for the API endpoints served from `server/api/`
 */

export type VersionBucket = 'published' | 'off-registry' | 'unknown'
export type NsfwLabel = 'safe' | 'suggestive' | 'nsfw'

export interface ImageSources {
  screenshotKey: string | null
  ogImageKey: string | null
  ogImageUrl: string | null
  nsfwLabel: NsfwLabel | null
  /** Vision-model description of the screenshot, usable as the screenshot's `alt`. Null
   *  when the row was never classified. */
  altText: string | null
  /** Vision-model verdict on the screenshot: `ok` when it shows the page, a wall or
   *  failure state otherwise. Null when the row was never classified. */
  captureQuality: string | null
}

export interface Signal {
  name: string
  weight: number
  detail?: string
}

export interface StatsResponse {
  stats: {
    domains: number
    scans: number
    nuxtHits: number
    errors: number
    notifications: number
    pendingScan: number
    blocked: number
    // SQL `MAX` returns null on an empty table, but the type stays non-null to keep the
    // template binding for `<NuxtTime :datetime>` simple.
    lastScanAt: number
  }
  versions: Array<{ version: string, count: number, bucket: VersionBucket }>
  /** Hosting breakdown over confirmed Nuxt hits. `label` is the platform slug, the CDN
   *  slug suffixed " (cdn)" when only the fronting CDN is visible, or 'unknown'. */
  hosting: Array<{ label: string, count: number }>
  notificationChannels: Array<{ channel: string, count: number }>
}

export interface HitRow {
  domain: string
  // `hits` is gated by `is_nuxt = 1`, so `scans.scanned_at` is always set; the SQL
  // never produces null here.
  scannedAt: number
  version: string | null
  confidence: number
  signals: Signal[]
  finalUrl: string | null
  title: string | null
  image: ImageSources
  /** Coarse bucket from the vision model (e.g. 'docs', 'saas'). */
  siteCategory: string | null
  /** Known Nuxt modules read from the page markup (e.g. '@nuxt/ui'). Null when the markup
   *  hasn't been read since module detection was added. */
  modules: string[] | null
  // `domains.seen_count` is set on insert, but the LEFT JOIN can theoretically miss
  // (no observed cases in practice). Keep nullable for safety.
  seenCount: number | null
  rank: number | null
}

export interface HitsResponse {
  total: number
  page: number
  pageSize: number
  pageCount: number
  sort: string
  order: string
  hits: HitRow[]
}

export interface HitDetailResponse {
  rank: number | null
  domain: string
  isNuxt: boolean
  // Detail endpoint returns 404 if `scans` is missing, so once we have data this is
  // always set.
  scannedAt: number
  version: string | null
  confidence: number
  signals: Signal[]
  finalUrl: string | null
  title: string | null
  error: string | null
  /** 'blocked' means a bot-mitigation wall answered instead of the real page; rows
   *  written before the column existed are null. */
  outcome: 'ok' | 'blocked' | 'error' | null
  blockSignal: string | null
  httpStatus: number | null
  hostingPlatform: string | null
  hostingCdn: string | null
  /** See `HitRow.modules`. */
  modules: string[] | null
  image: ImageSources
  /** Coarse bucket from the vision model (e.g. 'docs', 'saas'). */
  siteCategory: string | null
  redirectedTo: string | null
  firstSeenAt: number | null
  lastSeenAt: number | null
  seenCount: number | null
  notifications: Array<{ channel: string, postedAt: number }>
}

export interface RecentRow {
  domain: string
  // `domains` rows always carry both timestamps; left join doesn't drop them.
  firstSeenAt: number
  lastSeenAt: number
  seenCount: number
  scanned: boolean
  isNuxt: boolean
  version: string | null
  confidence: number | null
  scannedAt: number | null
  error: string | null
}

export interface RecentResponse {
  sort: string
  order: string
  filter: string
  rows: RecentRow[]
}

export interface SubmitResult {
  ok: true
  domain?: string
  status?: 'queued' | 'recently-scanned'
  isNuxt?: boolean
  scannedAt?: number
  /** Present only in `NUXT_FIXTURES=1` mode. */
  note?: string
}
