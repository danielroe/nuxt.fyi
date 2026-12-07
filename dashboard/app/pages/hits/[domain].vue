<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { categoryLabel, isSiteCategory } from '#shared/utils/categories'
import { fmtNumber } from '~/composables/format'

definePageMeta({ name: 'hits-detail' })

const route = useRoute('hits-detail')
const domain = computed(() => route.params.domain as string)

const { data, error, pending } = await useFetch(() => `/api/hits/${encodeURIComponent(domain.value)}`, {
  lazy: true,
})

const showSkeleton = computed(() => pending.value && !data.value && !error.value)

useHead({
  title: () => {
    if (error.value) return `Not found — nuxt.fyi`
    const v = data.value?.version ? ` (v${data.value.version})` : ''
    return `${domain.value}${v} — nuxt.fyi`
  },
  meta: [
    { name: 'robots', content: 'nofollow' }
  ]
})

const CHANNEL_ORDER: Record<string, number> = { discord: 0, bluesky: 1 }
const CHANNEL_LABELS: Record<string, string> = { discord: 'Discord', bluesky: 'Bluesky' }
function channelLabel(channel: string): string {
  return CHANNEL_LABELS[channel] ?? channel
}
const sortedNotifications = computed(() => {
  const list = data.value?.notifications ?? []
  return [...list].sort((a, b) => (CHANNEL_ORDER[a.channel] ?? 99) - (CHANNEL_ORDER[b.channel] ?? 99))
})

/** Reconstruct the list path from `?sort=&order=` attached by the list page's card link.
 * Other params (page, version) pass through; deep links with no ?sort fall back to /hits. */
const backTo = computed<RouteLocationRaw>(() => {
  const { sort, order, ...rest } = route.query
  if (typeof sort === 'string' && typeof order === 'string') {
    return { name: 'hits-list', params: { sort, order }, query: rest }
  }
  return { name: 'hits-list', params: {}, query: rest }
})
</script>

<template>
  <div>
    <NuxtLink :to="backTo" class="back"><span aria-hidden="true">&larr; </span>all sites</NuxtLink>

    <div v-if="showSkeleton" aria-hidden="true">
      <h1>
        <SkeletonBlock class="skeleton-text" width="14rem" />
        <span class="tag"><SkeletonBlock class="skeleton-text skeleton-inline" width="3rem" /></span>
      </h1>
      <p class="muted"><SkeletonBlock class="skeleton-text" width="18rem" /></p>
      <p><SkeletonBlock class="skeleton-text" width="22rem" /></p>
      <div class="screenshot screenshot-skeleton"><SkeletonBlock height="100%" radius="0" /></div>
      <p class="sr-only" role="status" aria-live="polite">loading site…</p>
    </div>

    <div v-else-if="error" role="alert" class="muted">not found</div>

    <div v-else-if="data">
      <h1>
        <DomainText :domain="data.domain" />
        <span class="tag">{{ data.version ? `v${data.version}` : 'version ?' }}</span>
        <NuxtLink
          v-if="isSiteCategory(data.siteCategory)"
          :to="{ name: 'hits-list', params: {}, query: { category: data.siteCategory } }"
          class="tag category"
          :title="`more ${categoryLabel(data.siteCategory)} sites`"
        ><span class="sr-only">category </span>{{ categoryLabel(data.siteCategory) }}</NuxtLink>
        <span v-else-if="data.siteCategory" class="tag"><span class="sr-only">category </span>{{ categoryLabel(data.siteCategory) }}</span>
        <span v-if="data.rank" class="rank" :title="`Tranco popularity rank`">#{{ data.rank.toLocaleString() }}</span>
      </h1>
      <p v-if="data.title" class="muted">{{ data.title }}</p>
      <p>
        <a :href="data.finalUrl || `https://${data.domain}`" target="_blank" rel="nofollow noopener">
          {{ data.finalUrl || `https://${data.domain}` }}<span class="sr-only"> (opens in a new tab)</span>
        </a>
      </p>
      <p v-if="data.redirectedTo" class="redirect-note">
        redirects to
        <NuxtLink :to="{ name: 'hits-detail', params: { domain: data.redirectedTo } }">
          {{ data.redirectedTo }}
        </NuxtLink>
      </p>

      <div class="screenshot">
        <HitImage
          :image="data.image"
          :alt="`Homepage screenshot of ${data.domain}`"
          loading="eager"
          fetchpriority="high"
        />
      </div>

      <h2>Detection</h2>
      <p class="muted small">
        confidence {{ data.confidence }} &middot; scanned <NuxtTime :datetime="data.scannedAt" relative />
        <template v-if="data.hostingPlatform"> &middot; hosted on <strong class="hosting">{{ data.hostingPlatform }}</strong></template>
        <template v-if="data.hostingCdn"> &middot; behind <strong class="hosting">{{ data.hostingCdn }}</strong></template>
      </p>
      <p v-if="data.modules?.length" class="muted small">
        modules:
        <template v-for="(name, index) in data.modules" :key="name">
          <template v-if="index">, </template>
          <NuxtLink
            :to="{ name: 'hits-list', params: {}, query: { module: name } }"
            class="module"
            :title="`more sites using ${name}`"
          >{{ name }}</NuxtLink>
        </template>
      </p>
      <p v-if="data.outcome === 'blocked'" class="blocked-note">
        last scan was blocked by a bot wall<template v-if="data.blockSignal"> ({{ data.blockSignal }})</template>;
        this data may be stale or incomplete.
      </p>
      <ul class="signals">
        <li v-for="sig in data.signals" :key="sig.name">
          <span class="sig-name">{{ sig.name }}</span>
          <span class="sig-weight">+{{ sig.weight }}</span>
          <span v-if="sig.detail" class="sig-detail">{{ sig.detail }}</span>
        </li>
      </ul>

      <h2>Activity</h2>
      <p class="muted small">
        first seen on Bluesky <NuxtTime v-if="data.firstSeenAt" :datetime="data.firstSeenAt" relative /><span v-else>&mdash;</span>
        <template v-if="data.seenCount !== 1">
          &middot; last seen <NuxtTime v-if="data.lastSeenAt" :datetime="data.lastSeenAt" relative /><span v-else>&mdash;</span>
        </template>
        &middot; mentioned {{ fmtNumber(data.seenCount) }} time<span v-if="data.seenCount !== 1">s</span>
      </p>
      <ul v-if="data.notifications.length" class="notifications">
        <li v-for="n in sortedNotifications" :key="n.channel">
          posted to <strong :class="`channel-${n.channel}`">{{ channelLabel(n.channel) }}</strong>{{ ' ' }}<NuxtTime :datetime="n.postedAt" relative />
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.redirect-note { color: var(--muted); font-size: 0.9rem; }
.redirect-note a { color: var(--accent); }
.back { display: inline-block; margin-bottom: 1rem; color: var(--muted); }
.back:hover { color: var(--accent); }
h1 { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.category { text-decoration: none; }
.category:hover { text-decoration: underline; }
.rank { color: #b9d; font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.85rem; }
.screenshot { border: 1px solid var(--border); margin: 1rem 0; overflow: hidden; }
.screenshot-skeleton { aspect-ratio: 1280/800; }
/* One-line-box bars keep each skeleton row the exact height of its real counterpart, and
   the screenshot placeholder shares the real image's aspect ratio, so nothing shifts when
   the data lands. */
.skeleton-text { height: 1lh; }
.skeleton-inline { display: inline-block; vertical-align: middle; }
.screenshot img { width: 100%; height: auto; display: block; }
.signals { list-style: none; padding: 0; }
.signals li { padding: 0.4rem 0; border-bottom: 1px solid var(--border); display: flex; gap: 1rem; align-items: baseline; }
.signals li:last-child { border-bottom: none; }
.sig-name { flex-grow: 1; }
.sig-weight { color: var(--accent); }
.sig-detail { color: var(--muted); font-size: 0.85rem; }
.notifications { list-style: none; padding: 0; }
.notifications li { padding: 0.25rem 0; color: var(--muted); }
.notifications strong { color: var(--fg); }
.notifications strong.channel-discord { color: #8e98f8; }
.notifications strong.channel-bluesky { color: #4ca3ff; }
.small { font-size: 0.85rem; }
.hosting { color: var(--fg); }
.module { color: var(--fg); }
.module:hover { color: var(--accent); }
.blocked-note { color: #e0a458; font-size: 0.9rem; }
</style>
