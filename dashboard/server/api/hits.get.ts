import { defineCachedFunction } from 'nitro/cache'
import { defineEventHandler, getQuery } from 'nuxt/server'
import type { HitsResponse, Signal } from '#shared/api'
import { isSiteCategory, type SiteCategory } from '#shared/utils/categories'
import { isNuxtModule, type NuxtModule } from '#shared/utils/modules'
import { sanitizeSearchTerm } from '#shared/utils/search-term'
import { one, query, type ScanRow } from '../utils/db'
import { fixtureHits } from '../utils/fixtures'
import { imageSourcesFor } from '../utils/image-url'

const PAGE_SIZE = 30

// Allowlist of safe sort columns. ORDER BY resolves an output alias only as a bare
// column reference, not inside an expression, so the rank sort names its COALESCE again.
const SORTS: Record<string, string> = {
  scanned_at: 's.scanned_at',
  confidence: 's.confidence',
  seen_count: 'd.seen_count',
  rank: 'COALESCE(tw.rank, ta.rank)',
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, m => `\\${m}`)
}

interface HitsParams {
  page: number
  version: string | null
  category: SiteCategory | null
  module: NuxtModule | null
  sortKey: string
  order: 'ASC' | 'DESC'
  q: string
}

async function queryHits ({ page, version, category, module, sortKey, order, q }: HitsParams): Promise<HitsResponse> {
  const sortCol = SORTS[sortKey]!
  // Rank 1 = most popular, so the natural order is ascending; unranked rows go last.
  const isRank = sortKey === 'rank'
  const rankOrder = isRank ? (order === 'DESC' ? 'DESC' : 'ASC') : order
  const orderClause = isRank
    ? `${sortCol} IS NULL, ${sortCol} ${rankOrder}, s.scanned_at DESC`
    : `${sortCol} ${order}`

  let where = `s.is_nuxt = 1 AND (s.screenshot_key IS NOT NULL OR s.og_image_key IS NOT NULL)`
  const params: unknown[] = []
  if (version) {
    if (version === 'unknown') {
      where += ` AND s.nuxt_version IS NULL`
    } else {
      params.push(version)
      where += ` AND s.nuxt_version = $${params.length}`
    }
  }

  if (category) {
    params.push(category)
    where += ` AND s.site_category = $${params.length}`
  }

  if (module) {
    params.push(module)
    where += ` AND $${params.length} = ANY(s.modules)`
  }

  if (q) {
    const term = `%${escapeLike(q).toLowerCase()}%`
    params.push(term)
    where += ` AND (LOWER(s.domain) LIKE $${params.length} ESCAPE '\\' OR LOWER(COALESCE(s.title, '')) LIKE $${params.length} ESCAPE '\\')`
  }

  const pageParams = [...params, PAGE_SIZE, (page - 1) * PAGE_SIZE]

  const [totalRow, rows] = await Promise.all([
    one<{ c: number }>(`SELECT COUNT(*) AS c FROM scans s WHERE ${where}`, params),
    query<Pick<ScanRow, 'domain' | 'scanned_at' | 'nuxt_version' | 'confidence' | 'signals' | 'final_url' | 'title' | 'og_image' | 'screenshot_key' | 'og_image_key' | 'nsfw_label' | 'alt_text' | 'capture_quality' | 'site_category' | 'modules'> & { seen_count: number | null, tranco_rank_value: number | null }>(`
      SELECT s.domain, s.scanned_at, s.nuxt_version, s.confidence, s.signals,
             s.final_url, s.title, s.og_image,
             s.screenshot_key, s.og_image_key, s.nsfw_label,
             s.alt_text, s.capture_quality, s.site_category, s.modules,
             d.seen_count,
             COALESCE(tw.rank, ta.rank) AS tranco_rank_value
      FROM scans s
      LEFT JOIN domains d     ON d.domain  = s.domain
      LEFT JOIN tranco_rank tw ON tw.domain = s.domain
      LEFT JOIN tranco_rank ta ON ta.domain = REPLACE(s.domain, 'www.', '')
      WHERE ${where}
      ORDER BY ${orderClause}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `, pageParams),
  ])

  const total = totalRow!.c

  return {
    total,
    page,
    pageSize: PAGE_SIZE,
    pageCount: Math.ceil(total / PAGE_SIZE),
    sort: sortKey,
    order: order.toLowerCase(),
    hits: rows.map(r => ({
      domain: r.domain,
      scannedAt: r.scanned_at,
      version: r.nuxt_version,
      confidence: r.confidence,
      signals: (() => { try { return JSON.parse(r.signals) as Signal[] } catch { return [] } })(),
      finalUrl: r.final_url,
      title: r.title,
      image: imageSourcesFor({
        ogImage: r.og_image,
        screenshotKey: r.screenshot_key,
        ogImageKey: r.og_image_key,
        nsfwLabel: r.nsfw_label,
        altText: r.alt_text,
        captureQuality: r.capture_quality,
      }),
      siteCategory: r.site_category,
      modules: r.modules,
      seenCount: r.seen_count,
      rank: r.tranco_rank_value,
    })),
  }
}

const queryHitsCached = defineCachedFunction(queryHits, {
  swr: true,
  maxAge: 1,
  getKey: ({ page, version, category, module, sortKey, order }) =>
    `hits:${page}:${version ?? 'all'}:${category ?? 'all'}:${module ?? 'all'}:${sortKey}:${order.toLowerCase()}`,
})

export default defineEventHandler((event): HitsResponse | Promise<HitsResponse> => {
  const eventQuery = getQuery(event)
  const category = isSiteCategory(eventQuery.category) ? eventQuery.category : null
  const module = isNuxtModule(eventQuery.module) ? eventQuery.module : null
  if (process.env.NUXT_FIXTURES) {
    if (!category && !module) return fixtureHits
    const hits = fixtureHits.hits.filter(hit =>
      (!category || hit.siteCategory === category) && (!module || !!hit.modules?.includes(module)))
    return { ...fixtureHits, total: hits.length, pageCount: Math.min(1, hits.length), hits }
  }
  const page = Math.max(1, Number(eventQuery.page) || 1)
  const version = typeof eventQuery.version === 'string' ? eventQuery.version : null
  const sortKey = typeof eventQuery.sort === 'string' && SORTS[eventQuery.sort] ? eventQuery.sort : 'scanned_at'
  const orderRaw = typeof eventQuery.order === 'string' ? eventQuery.order.toLowerCase() : 'desc'
  const order = orderRaw === 'asc' ? 'ASC' : 'DESC'
  const q = sanitizeSearchTerm(eventQuery.q)

  const params: HitsParams = { page, version, category, module, sortKey, order, q }
  // Filtered queries skip the cache: `q` is a user-supplied free-form string, so caching
  // it would let arbitrary requests mint unbounded cache entries.
  return q ? queryHits(params) : queryHitsCached(params)
})
