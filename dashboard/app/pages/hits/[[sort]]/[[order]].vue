<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import type { HitsResponse } from '#shared/api'
import { categoryLabel, isSiteCategory, SITE_CATEGORIES } from '#shared/utils/categories'
import { isNuxtModule, NUXT_MODULES } from '#shared/utils/modules'
import { sanitizeSearchTerm } from '#shared/utils/search-term'

const SORTS = ['scanned_at', 'rank', 'seen_count', 'confidence'] as const
const ORDERS = ['asc', 'desc'] as const

definePageMeta({
  name: 'hits-list',
  path: `/hits/:sort(${SORTS.join('|')})?/:order(${ORDERS.join('|')})?`,
})

type Sort = typeof SORTS[number]
type Order = typeof ORDERS[number]

const SORT_OPTIONS: ReadonlyArray<{ key: Sort, label: string, defaultOrder: Order }> = [
  { key: 'scanned_at', label: 'newest', defaultOrder: 'desc' },
  { key: 'rank', label: 'most popular', defaultOrder: 'asc' },
  { key: 'seen_count', label: 'most-shared on Bluesky', defaultOrder: 'desc' },
  { key: 'confidence', label: 'highest confidence', defaultOrder: 'desc' },
]

const route = useRoute('hits-list')
const page = computed(() => Math.max(1, Number(route.query.page) || 1))
const version = computed(() => typeof route.query.version === 'string' ? route.query.version : null)
const category = computed(() => isSiteCategory(route.query.category) ? route.query.category : null)
const module = computed(() => isNuxtModule(route.query.module) ? route.query.module : null)
const sort = computed<Sort>(() => (route.params.sort || 'scanned_at') as Sort)
const order = computed<Order>(() => (route.params.order || 'desc') as Order)

const search = ref(typeof route.query.q === 'string' ? route.query.q : '')
const searchTerm = computed(() => typeof route.query.q === 'string' ? route.query.q : '')
const inputEl = ref<HTMLInputElement | null>(null)
const router = useRouter()

let inputDebounceTimer: ReturnType<typeof setTimeout> | null = null

useHead({
  title: () => {
    const opt = SORT_OPTIONS.find(o => o.key === sort.value)
    const label = opt?.label ?? 'newest'
    const p = page.value > 1 ? ` — page ${page.value}` : ''
    const kind = category.value ? `${categoryLabel(category.value)} ` : ''
    const using = module.value ? ` using ${module.value}` : ''
    return `Nuxt ${kind}sites${using} (${label})${p} — nuxt.fyi`
  },
  meta: () => searchTerm.value ? [{ name: 'robots', content: 'noindex' }] : [],
})

// SSR (and the initial client `useFetch` run after hydration) always render the
// unfiltered list. Keeping `q` out of the universal fetch means SSR and the first client
// render produce identical markup, so hydration matches; it also keeps `/hits?q=…` from
// being a crawlable, indexable surface or a cache-cardinality vector on the server.
const { data, pending } = await useFetch('/api/hits', {
  query: computed(() => ({ page: page.value, version: version.value, category: category.value, module: module.value, sort: sort.value, order: order.value })),
  lazy: true,
})

// Filtered results are fetched separately, client-only, and override `data` when present.
const filtered = ref<HitsResponse | null>(null)
const searchPending = ref(false)
let searchAbort: AbortController | null = null

// Run after hydration so the initial client render matches SSR. Then keep `filtered` in
// sync with `searchTerm` and the other query params, aborting any in-flight stale request.
onMounted(() => {
  watch([searchTerm, page, version, category, module, sort, order], async ([q, p, v, c, m, s, o]) => {
    searchAbort?.abort()
    if (!q) {
      filtered.value = null
      searchPending.value = false
      return
    }
    searchAbort = new AbortController()
    searchPending.value = true
    try {
      filtered.value = await $fetch('/api/hits', {
        query: { page: p, version: v, category: c, module: m, sort: s, order: o, q },
        signal: searchAbort.signal,
      })
    }
    catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return
      throw err
    }
    finally {
      searchPending.value = false
    }
  }, { immediate: true })
})

const displayed = computed(() => filtered.value ?? data.value)

// Show a skeleton grid while a page/sort/version navigation is fetching, and on the very
// first load before any data has arrived. Search typing keeps the current results visible
// (with the inline "searching…" hint) rather than flashing skeletons on every keystroke.
const showSkeleton = computed(() => (pending.value && !searchTerm.value) || !displayed.value)
// Match the number of cards currently on screen so the grid keeps its height across the
// swap; fall back to a full page's worth on the very first load.
const skeletonCount = computed(() => displayed.value?.hits.length || displayed.value?.pageSize || 12)

watch(displayed, value => {
  if (!value) return
  if (page.value > 1 && value.hits.length === 0) {
    const { page: _omit, ...rest } = route.query
    router.replace({ name: 'hits-list', params: { sort: sort.value, order: order.value }, query: rest })
  }
})

/** Keep the input in sync with the URL for back/forward and external navigations. */
watch(searchTerm, value => {
  if (value !== search.value) search.value = value
})

/** Sort pill: navigates to /hits/<sort>/<order>, dropping the page param since order changes. */
function sortPath(opt: typeof SORT_OPTIONS[number]): RouteLocationRaw {
  const { page: _omit, ...rest } = route.query
  return { name: 'hits-list', params: { sort: opt.key, order: opt.defaultOrder }, query: rest }
}

function selectCategory(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  const { page: _omit, category: _category, ...rest } = route.query
  router.push({
    name: 'hits-list',
    params: { sort: sort.value, order: order.value },
    query: value ? { ...rest, category: value } : rest,
  })
}

function selectModule(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  const { page: _omit, module: _module, ...rest } = route.query
  router.push({
    name: 'hits-list',
    params: { sort: sort.value, order: order.value },
    query: value ? { ...rest, module: value } : rest,
  })
}

function pagePath(p: number): RouteLocationRaw {
  return {
    name: 'hits-list',
    params: { sort: sort.value, order: order.value },
    query: { ...route.query, page: String(p) },
  }
}

/** Detail link: encode the current sort/order in the query so the detail page's back-link
 * can reconstruct the list URL. */
function detailPath(domain: string): RouteLocationRaw {
  return {
    name: 'hits-detail',
    params: { domain },
    query: { ...route.query, sort: sort.value, order: order.value },
  }
}

/** Deep-equal for the subset of LocationQuery we care about (flat string|null|undefined). */
function queryEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a).filter(k => a[k] !== undefined)
  const bKeys = Object.keys(b).filter(k => b[k] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (String(a[k]) !== String(b[k])) return false
  }
  return true
}

function buildNextQuery(trimmed: string): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(route.query)) {
    if (k === 'q' || k === 'page') continue
    if (typeof v === 'string') next[k] = v
  }
  if (trimmed) next.q = trimmed
  return next
}

function commit(rawTerm: string) {
  const term = sanitizeSearchTerm(rawTerm)
  const next = buildNextQuery(term)
  if (queryEqual(next, route.query as Record<string, unknown>)) return
  router.replace({ name: 'hits-list', params: { sort: sort.value, order: order.value }, query: next })
}

function scheduleUpdate() {
  if (inputDebounceTimer) clearTimeout(inputDebounceTimer)
  inputDebounceTimer = setTimeout(() => commit(search.value), 300)
}

function commitNow() {
  if (inputDebounceTimer) { clearTimeout(inputDebounceTimer); inputDebounceTimer = null }
  commit(search.value)
}

function clearSearch() {
  if (inputDebounceTimer) { clearTimeout(inputDebounceTimer); inputDebounceTimer = null }
  search.value = ''
  commit('')
  nextTick(() => inputEl.value?.focus())
}

onUnmounted(() => { if (inputDebounceTimer) clearTimeout(inputDebounceTimer) })
</script>

<template>
  <div>
    <h1>
      nuxt sites
      <span v-if="displayed" class="muted small">({{ displayed.total }})</span>
    </h1>

    <nav class="controls" aria-label="Sort, filter and search sites">
      <span id="sort-label" class="control-label">sort:</span>
      <NuxtLink
        v-for="opt in SORT_OPTIONS"
        :key="opt.key"
        :to="sortPath(opt)"
        :class="['sort-link', { active: sort === opt.key }]"
        :aria-current="sort === opt.key ? 'true' : undefined"
      >{{ opt.label }}</NuxtLink>
      <span class="category-control">
        <label for="hits-category" class="control-label">category:</label>
        <select id="hits-category" :value="category ?? ''" @change="selectCategory">
          <option value="">all</option>
          <option v-for="c in SITE_CATEGORIES" :key="c" :value="c">{{ categoryLabel(c) }}</option>
        </select>
      </span>
      <span class="category-control">
        <label for="hits-module" class="control-label">module:</label>
        <select id="hits-module" :value="module ?? ''" @change="selectModule">
          <option value="">all</option>
          <option v-for="m in NUXT_MODULES" :key="m" :value="m">{{ m }}</option>
        </select>
      </span>
      <span class="search-control">
        <label for="hits-search" class="control-label">search:</label>
        <input
          id="hits-search"
          ref="inputEl"
          v-model="search"
          type="search"
          placeholder="filter sites…"
          autocomplete="off"
          spellcheck="false"
          aria-label="Filter sites by domain or title"
          @input="scheduleUpdate"
          @keydown.enter.prevent="commitNow"
        >
        <span v-if="searchPending" class="search-pending muted small" role="status" aria-live="polite">searching…</span>
      </span>
    </nav>

    <ul v-if="showSkeleton" class="grid" role="list" aria-hidden="true">
      <li v-for="n in skeletonCount" :key="n">
        <div class="hit">
          <div class="thumb">
            <SkeletonBlock height="100%" radius="0" />
          </div>
          <div class="meta">
            <div class="domain"><SkeletonBlock class="skeleton-text" width="55%" /></div>
            <div class="title"><SkeletonBlock class="skeleton-text" width="85%" /></div>
            <div class="tags">
              <span class="tag"><SkeletonBlock class="skeleton-text" width="2.5rem" /></span>
              <span class="muted"><SkeletonBlock class="skeleton-text" width="3.5rem" /></span>
            </div>
          </div>
        </div>
      </li>
    </ul>
    <p v-if="showSkeleton" class="sr-only" role="status" aria-live="polite">loading sites…</p>

    <ul v-else-if="displayed && displayed.hits.length > 0" class="grid" role="list">
      <li v-for="(hit, index) in displayed.hits" :key="hit.domain">
        <NuxtLink :to="detailPath(hit.domain)" class="hit">
          <div class="thumb">
            <HitImage
              :image="hit.image"
              :alt="`Homepage screenshot of ${hit.domain}`"
              :loading="index < 2 ? 'eager' : 'lazy'"
              :fetchpriority="index === 0 ? 'high' : 'auto'"
            />
          </div>
          <div class="meta">
            <div class="domain"><DomainText :domain="hit.domain" /></div>
            <div v-if="hit.title" class="title" :title="hit.title">{{ hit.title }}</div>
            <div class="tags">
              <span class="tag">{{ hit.version ? `v${hit.version}` : 'version ?' }}</span>
              <span v-if="hit.siteCategory" class="tag"><span class="sr-only">category </span>{{ categoryLabel(hit.siteCategory) }}</span>
              <span v-if="hit.rank" class="rank" :title="`Tranco rank ${hit.rank}`">
                <span class="sr-only">Tranco rank </span>#{{ hit.rank.toLocaleString() }}
              </span>
              <span class="muted"><span class="sr-only">confidence </span>conf {{ hit.confidence }}</span>
              <span class="muted"><span class="sr-only">scanned </span><NuxtTime :datetime="hit.scannedAt" relative /></span>
            </div>
          </div>
        </NuxtLink>
      </li>
    </ul>

    <p v-else-if="displayed" class="muted empty" role="status">
      no sites match this filter
      <button
        v-if="searchTerm"
        type="button"
        class="empty-clear"
        @click="clearSearch"
      >clear search</button>
    </p>

    <nav v-if="displayed && displayed.pageCount > 1" class="pagination" aria-label="Pagination">
      <NuxtLink
        v-if="page > 1"
        :to="pagePath(page - 1)"
        class="page-link"
        rel="prev"
      ><span aria-hidden="true">&larr; </span>prev<span class="sr-only"> page</span></NuxtLink>
      <span v-else class="page-link disabled" aria-hidden="true"><span aria-hidden="true">&larr; </span>prev</span>
      <span aria-live="polite" aria-atomic="true">
        <span class="sr-only">page </span>{{ page }}<span class="sr-only"> of </span><span aria-hidden="true"> / </span>{{ displayed.pageCount }}
      </span>
      <NuxtLink
        v-if="page < displayed.pageCount"
        :to="pagePath(page + 1)"
        class="page-link"
        rel="next"
      >next<span class="sr-only"> page</span><span aria-hidden="true"> &rarr;</span></NuxtLink>
      <span v-else class="page-link disabled" aria-hidden="true">next <span aria-hidden="true">&rarr;</span></span>
    </nav>
  </div>
</template>

<style scoped>
.controls { display: flex; gap: 0.5rem; flex-wrap: wrap; margin: 1rem 0; align-items: center; }
.category-control { display: inline-flex; align-items: center; gap: 0.4rem; }
.category-control select { background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 3px; padding: 0.25rem 0.4rem; font: inherit; font-size: 0.85rem; }
.category-control select:focus-visible { border-color: var(--accent); outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.search-control { margin-left: auto; display: inline-flex; align-items: center; gap: 0.4rem; }
.search-control input { background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 3px; padding: 0.25rem 0.6rem; font: inherit; font-size: 0.85rem; min-width: 12rem; }
.search-control input:focus-visible { border-color: var(--accent); outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.search-control input::-webkit-search-cancel-button { cursor: pointer; }
.search-pending { font-style: italic; }
.empty { margin: 2rem 0; display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.empty-clear { background: transparent; border: 1px solid var(--border); color: var(--accent); padding: 0.2rem 0.6rem; font-family: inherit; font-size: 0.85rem; border-radius: 3px; cursor: pointer; }
.empty-clear:hover { border-color: var(--accent); }
.empty-clear:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.control-label { color: var(--muted); font-size: 0.85rem; }
.sort-link { display: inline-block; background: transparent; border: 1px solid var(--border); color: var(--fg); padding: 0.25rem 0.75rem; font-family: inherit; font-size: 0.85rem; border-radius: 3px; text-decoration: none; }
.sort-link:hover { border-color: var(--accent); }
.sort-link.active { background: var(--accent-dim); border-color: var(--accent); color: var(--accent); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 1rem; list-style: none; padding: 0; margin: 0; }
.grid > li { display: contents; }
.hit { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 4px; text-decoration: none; color: inherit; overflow: hidden; transition: border-color 0.15s; }
.hit:hover, .hit:focus-visible { border-color: var(--accent); }
.thumb { aspect-ratio: 1280/800; background: #111; overflow: hidden; }
.thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.no-shot { display: flex; align-items: center; justify-content: center; height: 100%; color: var(--muted); font-size: 0.85rem; }
.meta { padding: 0.75rem; }
.domain { color: var(--accent); font-weight: 600; }
.title { color: var(--muted); font-size: 0.85rem; margin: 0.25rem 0 0.5rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tags { display: flex; gap: 0.5rem; font-size: 0.8rem; flex-wrap: wrap; align-items: baseline; }
.tags .muted { color: var(--muted); }
.rank { color: #b9d; font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
/* Size skeleton bars to exactly one line box (`1lh`) so a `.domain`/`.title`/tag row keeps
   the identical height it has with real text: swapping skeleton -> content causes no shift. */
.skeleton-text { height: 1lh; }
.tags .tag .skeleton-text, .tags .muted .skeleton-text { display: inline-block; vertical-align: middle; }
.pagination { margin-top: 2rem; display: flex; align-items: center; gap: 1rem; justify-content: center; }
.page-link { display: inline-block; background: transparent; border: 1px solid var(--border); color: var(--fg); padding: 0.25rem 0.75rem; font-family: inherit; text-decoration: none; }
.page-link:hover { border-color: var(--accent); }
.page-link.disabled { opacity: 0.4; pointer-events: none; }
.small { font-size: 0.85rem; }
</style>
