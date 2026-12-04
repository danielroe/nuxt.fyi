export { isSiteCategory, SITE_CATEGORIES, type SiteCategory } from '@nuxt-fyi/daemon/categories'

/** Display form of a category slug, e.g. `real estate` for `real-estate`. */
export function categoryLabel(category: string): string {
  return category.replace(/-/g, ' ')
}
