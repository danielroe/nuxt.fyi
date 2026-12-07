import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectModules } from './modules.ts'

// Trimmed from the server-rendered HTML of ui.nuxt.com, which uses all five modules.
const NUXT_UI_DOCS = `<!DOCTYPE html><html><head>
  <meta property="og:image" content="https://ui.nuxt.com/_og/s/o_e2658b4a0b32c80f.png">
  <style id="nuxt-ui-colors">:root { --ui-color-primary-50: #f0fdf4; }</style>
  <script>"use strict";(()=>{const o=window;o["__NUXT_COLOR_MODE__"]={preference:"system"}})();</script>
  <script type="application/ld+json" data-nuxt-schema-org="true" data-hid="schema-org-graph">{"@graph":[]}</script>
</head><body><div id="__nuxt">
  <span class="iconify i-lucide:search shrink-0 size-5" aria-hidden="true"></span>
</div></body></html>`

test('detects every known module from its default markup', () => {
  assert.deepEqual(detectModules(NUXT_UI_DOCS), [
    '@nuxt/ui',
    '@nuxt/icon',
    '@nuxtjs/color-mode',
    'nuxt-og-image',
    'nuxt-schema-org',
  ])
})

test('a bare Nuxt shell has no modules', () => {
  assert.deepEqual(detectModules(`<div id="__nuxt"></div><script id="__NUXT_DATA__">[]</script>`), [])
})

test('nuxt-og-image is read from the og:image URL, including the pre-v6 path', () => {
  assert.deepEqual(
    detectModules(`<meta property="og:image" content="https://example.com/__og-image__/image/og.png">`),
    ['nuxt-og-image'],
  )
  assert.deepEqual(detectModules(`<meta property="og:image" content="https://example.com/images/og.png">`), [])
})

test('an /_og/ link elsewhere in the page is not an og:image', () => {
  assert.deepEqual(detectModules(`<a href="/_og/d/whatever.png">og</a>`), [])
})

test('other icon setups do not read as @nuxt/icon', () => {
  // @iconify/vue and UnoCSS preset-icons render differently from @nuxt/icon's CSS mode.
  assert.deepEqual(detectModules(`<svg class="iconify iconify--lucide"></svg><span class="i-lucide-search"></span>`), [])
})
