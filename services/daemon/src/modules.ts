/** Nuxt modules detected from a page's markup, stored in `scans.modules`. */
export const NUXT_MODULES = [
  '@nuxt/ui',
  '@nuxt/icon',
  '@nuxtjs/color-mode',
  'nuxt-og-image',
  'nuxt-schema-org',
] as const

export type NuxtModule = (typeof NUXT_MODULES)[number]

export function isNuxtModule(value: unknown): value is NuxtModule {
  return typeof value === 'string' && (NUXT_MODULES as readonly string[]).includes(value)
}
