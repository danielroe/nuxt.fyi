/**
 * Static fixture payloads served when `NUXT_FIXTURES=1` so the dashboard can be
 * previewed (and responsive-layout / SVG bugs reproduced) without a populated
 * Postgres database. Numbers are roughly shaped like production but otherwise made up.
 */

import type { HitDetailResponse, HitRow, HitsResponse, StatsResponse, VersionBucket } from '#shared/api'

interface VersionRow { version: string, count: number, bucket: VersionBucket }

const now = Date.UTC(2025, 4, 28, 12, 0, 0)

const publishedVersions: Array<[string, number]> = [
  ['3.0.0', 18],
  ['3.4.3', 42],
  ['3.7.4', 96],
  ['3.8.2', 130],
  ['3.9.3', 184],
  ['3.10.3', 221],
  ['3.11.2', 268],
  ['3.12.4', 334],
  ['3.13.2', 412],
  ['3.14.1592', 580],
  ['3.15.4', 712],
  ['3.16.2', 901],
  ['3.17.7', 1183],
  ['4.0.0', 64],
  ['4.1.2', 138],
  ['2.17.3', 47],
  ['2.16.3', 31],
]

const offRegistryVersions: Array<[string, number]> = [
  ['3.99.0', 4],
  ['0.0.0-28934765.abcd', 2],
]

const unknownVersions: Array<[string, number]> = [
  ['unknown', 318],
]

const versions: VersionRow[] = [
  ...publishedVersions.map(([version, count]): VersionRow => ({ version, count, bucket: 'published' })),
  ...offRegistryVersions.map(([version, count]): VersionRow => ({ version, count, bucket: 'off-registry' })),
  ...unknownVersions.map(([version, count]): VersionRow => ({ version, count, bucket: 'unknown' })),
]

const nuxtHits = versions.reduce((sum, v) => sum + v.count, 0)

export const fixtureStats: StatsResponse = {
  stats: {
    domains: 184_320,
    scans: 162_104,
    nuxtHits,
    errors: 2_413,
    notifications: 8_927,
    blocked: 1_184,
    pendingScan: 22_216,
    lastScanAt: now,
  },
  versions,
  hosting: [
    { label: 'vercel', count: 1_412 },
    { label: 'cloudflare (cdn)', count: 987 },
    { label: 'netlify', count: 604 },
    { label: 'aws-cloudfront (cdn)', count: 311 },
    { label: 'fly', count: 122 },
    { label: 'github-pages', count: 87 },
    { label: 'unknown', count: 1_654 },
  ],
  notificationChannels: [
    { channel: 'bluesky', count: 8_204 },
    { channel: 'mastodon', count: 723 },
  ],
}

const fixtureImage = (domain: string, overrides: Partial<HitRow['image']> = {}): HitRow['image'] => ({
  screenshotKey: `/nuxt-fyi/screenshots/${domain}.jpg`,
  ogImageKey: `/nuxt-fyi/og-images/${domain}.png`,
  ogImageUrl: null,
  nsfwLabel: 'safe',
  altText: null,
  captureQuality: 'ok',
  ...overrides,
})

export const fixtureHits: HitsResponse = {
  total: 3,
  page: 1,
  pageSize: 30,
  pageCount: 1,
  sort: 'scanned_at',
  order: 'desc',
  hits: [
    {
      domain: 'nuxt.com',
      scannedAt: now - 7 * 60_000,
      version: '4.3.0',
      confidence: 15,
      signals: [
        { name: '__NUXT_DATA__', weight: 5 },
        { name: 'generator-meta', weight: 3, detail: 'Nuxt 4.3.0' },
      ],
      finalUrl: 'https://nuxt.com/',
      title: 'Nuxt: The Intuitive Vue Framework',
      image: fixtureImage('nuxt.com', {
        altText: 'A documentation homepage with a large "Nuxt" wordmark and a sidebar of guide links.',
      }),
      siteCategory: 'docs',
      modules: ['@nuxt/ui', '@nuxt/icon', '@nuxtjs/color-mode', 'nuxt-og-image', 'nuxt-schema-org'],
      seenCount: 412,
      rank: 1_204,
    },
    {
      domain: 'bakery.example',
      scannedAt: now - 42 * 60_000,
      version: '3.17.7',
      confidence: 11,
      signals: [{ name: 'nuxt-div', weight: 5 }, { name: 'nuxt-assets', weight: 4 }],
      finalUrl: 'https://bakery.example/',
      title: 'Sourdough, daily',
      image: fixtureImage('bakery.example', {
        altText: 'A bakery homepage with a cookie-consent dialog covering the header and product photos.',
        captureQuality: 'cookie-wall',
      }),
      siteCategory: 'food',
      modules: [],
      seenCount: 6,
      rank: null,
    },
    {
      domain: 'studio.example',
      scannedAt: now - 3 * 60 * 60_000,
      version: null,
      confidence: 8,
      signals: [{ name: 'nuxt-payload', weight: 5 }],
      finalUrl: 'https://studio.example/',
      title: null,
      image: fixtureImage('studio.example', {
        nsfwLabel: 'nsfw',
        altText: 'A photography portfolio with a grid of full-body portraits.',
      }),
      siteCategory: 'portfolio',
      modules: null,
      seenCount: 1,
      rank: null,
    },
  ],
}

export function fixtureHitDetail(domain: string): HitDetailResponse {
  const hit = fixtureHits.hits[0]!
  return {
    rank: hit.rank,
    domain,
    isNuxt: true,
    scannedAt: hit.scannedAt,
    version: hit.version,
    confidence: hit.confidence,
    signals: hit.signals,
    finalUrl: `https://${domain}/`,
    title: hit.title,
    error: null,
    outcome: 'ok',
    blockSignal: null,
    httpStatus: 200,
    hostingPlatform: 'vercel',
    hostingCdn: null,
    modules: hit.modules,
    image: hit.image,
    siteCategory: hit.siteCategory,
    redirectedTo: null,
    firstSeenAt: now - 30 * 24 * 60 * 60_000,
    lastSeenAt: now - 60 * 60_000,
    seenCount: hit.seenCount,
    notifications: [{ channel: 'bluesky', postedAt: hit.scannedAt + 60_000 }],
  }
}
