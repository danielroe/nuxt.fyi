import { NUXT_MODULES, type NuxtModule } from '../modules.ts'
import { extractMeta } from './html.ts'

/**
 * Markers each module leaves in server-rendered HTML with its default options. A module
 * that only shows up at runtime, or a client-only app, is not detected: these read the
 * document the detection fetch already has, without a browser.
 */
const DETECTORS: Record<NuxtModule, (html: string) => boolean> = {
  // The `<style>` tag holding the `--ui-color-*` variables, rendered by its colors plugin.
  '@nuxt/ui': html => /<style[^>]+id=["']nuxt-ui-colors["']/i.test(html),
  // CSS mode renders `<span class="iconify i-lucide:sun">`, prefix and name split by `:`.
  '@nuxt/icon': html => /class=["']iconify i-[\w-]+:[\w-]/.test(html),
  // The inline script that applies the preference before hydration.
  '@nuxtjs/color-mode': html => html.includes('__NUXT_COLOR_MODE__'),
  // Generated images are served from `/_og/d/` or `/_og/s/`, or `/__og-image__/` in older versions.
  'nuxt-og-image': (html) => {
    const image = extractMeta(html, 'og:image')
    return !!image && /\/(?:_og\/[ds]\/|__og-image__\/)/.test(image)
  },
  'nuxt-schema-org': html => /<script[^>]+data-nuxt-schema-org/i.test(html),
}

/** Known modules found in `html`, in `NUXT_MODULES` order. */
export function detectModules(html: string): NuxtModule[] {
  return NUXT_MODULES.filter(name => DETECTORS[name](html))
}
