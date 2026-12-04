/** Site categories the scanner's vision model assigns, stored in `scans.site_category`. */
export const SITE_CATEGORIES = [
  'portfolio',
  'agency',
  'business',
  'ecommerce',
  'saas',
  'tool',
  'docs',
  'blog',
  'news',
  'media',
  'games',
  'sports',
  'culture',
  'finance',
  'real-estate',
  'travel',
  'food',
  'health',
  'community',
  'event',
  'education',
  'government',
  'nonprofit',
  'personal',
  'other',
] as const

export type SiteCategory = (typeof SITE_CATEGORIES)[number]

export function isSiteCategory(value: unknown): value is SiteCategory {
  return typeof value === 'string' && (SITE_CATEGORIES as readonly string[]).includes(value)
}
