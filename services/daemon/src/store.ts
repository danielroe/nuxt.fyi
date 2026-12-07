import { AsyncLocalStorage } from 'node:async_hooks'
import { SITE_CATEGORIES, type SiteCategory } from './categories.ts'
import { config } from './config.ts'
import type { NuxtModule } from './modules.ts'
import { createDb, type Db, type PooledDb } from './db/client.ts'
import type { VisionResult } from './scan/remote.ts'

let db: Db | null = null
const currentTransaction = new AsyncLocalStorage<Db>()

/** Injected once at boot (or by tests) so every store call shares one connection pool. */
export function setDb(next: Db): void {
  db = next
}

function getDb(): Db {
  const tx = currentTransaction.getStore()
  if (tx) return tx
  if (!db) throw new Error('database not initialised; call openStore() or setDb() first')
  return db
}

/**
 * Runs `fn` in a single transaction. Every store call made while it runs joins that
 * transaction, and a call made inside an open transaction joins the outer one.
 */
export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (currentTransaction.getStore()) return fn()
  return getDb().transaction(tx => currentTransaction.run(tx, fn))
}

let opened: { url: string, db: PooledDb } | null = null

/**
 * Creates the pool for `databaseUrl` (default `DATABASE_URL`) and installs it. Later calls
 * with the same URL return the same pool. Migrations are not applied; run `migrate()`.
 */
export async function openStore(databaseUrl: string = config.databaseUrl): Promise<PooledDb> {
  if (opened) {
    if (opened.url !== databaseUrl) throw new Error('store is already open on a different database')
    return opened.db
  }
  const next = createDb(databaseUrl)
  opened = { url: databaseUrl, db: next }
  setDb(next)
  return next
}

export interface ScanRow {
  domain: string
  scanned_at: number
  is_nuxt: number
  nuxt_version: string | null
  confidence: number
  signals: string
  final_url: string | null
  title: string | null
  og_image: string | null
  /** Set when the scan target redirected to a different registrable domain; the actual
   *  Nuxt detection was performed against that destination, not this row's domain. */
  redirected_to: string | null
  error: string | null
  /** How the scan attempt went: 'ok', 'blocked' (bot-mitigation wall answered instead
   *  of the real page, so is_nuxt = 0 is untrustworthy), or 'error'. */
  outcome: 'ok' | 'blocked' | 'error'
  /** Which mitigation was detected when outcome = 'blocked' (or when a confirmed hit
   *  still tripped a vendor marker), e.g. 'cloudflare-challenge', 'datadome'. */
  block_signal: string | null
  /** HTTP status of the HTML fetch, null when the fetch itself failed. */
  http_status: number | null
  /** Origin hosting platform slug (e.g. 'vercel', 'netlify', 'fly'), header-detected.
   *  Null when the origin isn't identifiable, including Cloudflare Pages/Workers sites
   *  where only the CDN is visible. */
  hosting_platform: string | null
  /** Third-party CDN fronting the site (e.g. 'cloudflare', 'fastly'), independent of
   *  the platform: vercel + cloudflare is a common combination. */
  hosting_cdn: string | null
  /** Known Nuxt modules read from the page markup on a confirmed hit, e.g. '@nuxt/ui'.
   *  Null when the markup was never read: non-Nuxt rows, and hits scanned before the
   *  column existed until a rescan or `backfill-modules` reaches them. */
  modules: NuxtModule[] | null
  /** ImageKit path (e.g. `/nuxt-fyi/screenshots/example.com.jpg`) for the screenshot
   *  uploaded at scan time. Null if upload failed or ImageKit isn't configured. */
  screenshot_key: string | null
  /** ImageKit path for the upstream og:image, re-uploaded so the dashboard can render
   *  it through the same provider as the screenshot. */
  og_image_key: string | null
  /** NSFW classification: 'safe' renders normally on-site, 'suggestive' renders normally
   *  too, 'nsfw' gets blurred with a click-to-reveal control. Null = never classified. */
  nsfw_label: 'safe' | 'suggestive' | 'nsfw' | null
  /** Null for rows classified by the vision model. Older rows carry the nsfwjs
   *  dominant-category score. */
  nsfw_score: number | null
  /** JSON `{ "model": "<gateway model id>" }` for rows classified by the vision model.
   *  Older rows hold the raw nsfwjs score set, or `{ skipped: 'too-large', bytes: N }`
   *  when the image was too large to classify safely. */
  nsfw_categories: string | null
  /** When classification last ran (ms). */
  nsfw_classified_at: number | null
  /** Vision-model description of the screenshot, suitable for alt text. */
  alt_text: string | null
  /** Whether the capture shows the real page or a wall/error state. */
  capture_quality: string | null
  /** What kind of site the screenshot shows. */
  site_category: string | null
  /** Vision model id that produced the three columns above. */
  vision_model: string | null
}

export async function recordDomainSeen(domain: string): Promise<void> {
  const now = Date.now()
  await getDb().query(`
    INSERT INTO domains (domain, first_seen_at, last_seen_at, seen_count)
    VALUES ($1, $2, $2, 1)
    ON CONFLICT (domain) DO UPDATE SET
      last_seen_at = excluded.last_seen_at,
      seen_count = domains.seen_count + 1
  `, [domain, now])
}

export async function getScan(domain: string): Promise<ScanRow | undefined> {
  return getDb().one<ScanRow>('SELECT * FROM scans WHERE domain = $1', [domain])
}

/**
 * Partial update for the image columns only. Detection results (is_nuxt, nuxt_version,
 * confidence, signals) are deliberately left alone so a `--screenshot-only` rescan can't
 * accidentally flip a previously confirmed Nuxt hit because the site has since changed.
 * Title is updated only when the new fetch returned one; existing titles aren't blanked.
 *
 * A fresh classification replaces the whole NSFW group: label, score, categories and
 * timestamp describe one classification, so mixing a new label with an older model's
 * score would misreport the row.
 */
export async function recordRescanImage(input: {
  domain: string
  finalUrl: string
  title: string | null
  ogImage: string | null
  screenshotKey: string | null
  ogImageKey: string | null
  nsfwLabel: 'safe' | 'suggestive' | 'nsfw' | null
  nsfwScore: number | null
  nsfwCategories: string | null
  nsfwClassifiedAt: number | null
  vision: VisionResult | null
  error: string | null
}): Promise<void> {
  await getDb().query(`
    UPDATE scans SET
      scanned_at = $1,
      final_url = $2,
      title = COALESCE($3, title),
      og_image = $4,
      screenshot_key = $5,
      og_image_key = $6,
      nsfw_label = COALESCE($7, nsfw_label),
      nsfw_score = CASE WHEN $7 IS NOT NULL THEN $8 ELSE nsfw_score END,
      nsfw_categories = CASE WHEN $7 IS NOT NULL THEN $9 ELSE nsfw_categories END,
      nsfw_classified_at = CASE WHEN $7 IS NOT NULL THEN $10 ELSE nsfw_classified_at END,
      alt_text = COALESCE($11, alt_text),
      capture_quality = COALESCE($12, capture_quality),
      site_category = COALESCE($13, site_category),
      vision_model = COALESCE($14, vision_model),
      error = $15
    WHERE domain = $16
  `, [
    Date.now(),
    input.finalUrl,
    input.title,
    input.ogImage,
    input.screenshotKey,
    input.ogImageKey,
    input.nsfwLabel,
    input.nsfwScore,
    input.nsfwCategories,
    input.nsfwClassifiedAt,
    input.vision?.altText ?? null,
    input.vision?.capture ?? null,
    input.vision?.category ?? null,
    input.vision?.model ?? null,
    input.error,
    input.domain,
  ])
}

/**
 * Detection-stage write: signals, confidence, candidate og:image URL. Used by the
 * detection queue worker as the first write for a scan; capture writes follow up via
 * `recordCapture`. Safe to call even when capture is queued/in-flight: the upsert only
 * touches detection columns.
 */
export async function recordDetection(input: {
  domain: string
  isNuxt: boolean
  nuxtVersion: string | null
  confidence: number
  signals: string
  finalUrl: string | null
  title: string | null
  ogImage: string | null
  redirectedTo: string | null
  error: string | null
  outcome: 'ok' | 'blocked' | 'error'
  blockSignal: string | null
  httpStatus: number | null
  hostingPlatform: string | null
  hostingCdn: string | null
  modules: NuxtModule[] | null
}): Promise<void> {
  const now = Date.now()
  await getDb().query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, nuxt_version, confidence, signals, final_url, title, og_image, redirected_to, error, outcome, block_signal, http_status, hosting_platform, hosting_cdn, modules)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
    ON CONFLICT (domain) DO UPDATE SET
      scanned_at = excluded.scanned_at,
      is_nuxt = excluded.is_nuxt,
      nuxt_version = excluded.nuxt_version,
      confidence = excluded.confidence,
      signals = excluded.signals,
      final_url = excluded.final_url,
      title = excluded.title,
      og_image = excluded.og_image,
      redirected_to = excluded.redirected_to,
      error = excluded.error,
      outcome = excluded.outcome,
      block_signal = excluded.block_signal,
      http_status = excluded.http_status,
      hosting_platform = excluded.hosting_platform,
      hosting_cdn = excluded.hosting_cdn,
      modules = excluded.modules
  `, [
    input.domain,
    now,
    input.isNuxt ? 1 : 0,
    input.nuxtVersion,
    input.confidence,
    input.signals,
    input.finalUrl,
    input.title,
    input.ogImage,
    input.redirectedTo,
    input.error,
    input.outcome,
    input.blockSignal,
    input.httpStatus,
    input.hostingPlatform,
    input.hostingCdn,
    input.modules,
  ])
}

/**
 * Capture-stage update: image keys, validated og:image URL, NSFW classification, and the
 * vision fields when the scanner returned them. Runs after `recordDetection` for
 * confirmed-Nuxt rows; the error column is COALESCE'd so a capture-side error doesn't
 * clobber a detection-side one, and absent vision output leaves earlier values alone.
 */
export async function recordCapture(input: {
  domain: string
  ogImage: string | null
  screenshotKey: string | null
  ogImageKey: string | null
  nsfwLabel: 'safe' | 'suggestive' | 'nsfw' | null
  nsfwScore: number | null
  nsfwCategories: string | null
  nsfwClassifiedAt: number | null
  error: string | null
  vision?: VisionResult | null
}): Promise<void> {
  await getDb().query(`
    UPDATE scans SET
      og_image = $1,
      screenshot_key = $2,
      og_image_key = $3,
      nsfw_label = $4,
      nsfw_score = $5,
      nsfw_categories = $6,
      nsfw_classified_at = $7,
      alt_text = COALESCE($8, alt_text),
      capture_quality = COALESCE($9, capture_quality),
      site_category = COALESCE($10, site_category),
      vision_model = COALESCE($11, vision_model),
      error = COALESCE($12, error)
    WHERE domain = $13
  `, [
    input.ogImage,
    input.screenshotKey,
    input.ogImageKey,
    input.nsfwLabel,
    input.nsfwScore,
    input.nsfwCategories,
    input.nsfwClassifiedAt,
    input.vision?.altText ?? null,
    input.vision?.capture ?? null,
    input.vision?.category ?? null,
    input.vision?.model ?? null,
    input.error,
    input.domain,
  ])
}

/**
 * Standalone NSFW classification update for the backfill CLI, which has just computed
 * fresh values for the four columns it overwrites.
 */
export async function recordNsfwClassification(input: {
  domain: string
  nsfwLabel: 'safe' | 'suggestive' | 'nsfw' | null
  nsfwScore: number | null
  nsfwCategories: string | null
  vision?: VisionResult | null
}): Promise<void> {
  await getDb().query(`
    UPDATE scans SET
      nsfw_label = $1,
      nsfw_score = $2,
      nsfw_categories = $3,
      nsfw_classified_at = $4,
      alt_text = COALESCE($5, alt_text),
      capture_quality = COALESCE($6, capture_quality),
      site_category = COALESCE($7, site_category),
      vision_model = COALESCE($8, vision_model)
    WHERE domain = $9
  `, [
    input.nsfwLabel,
    input.nsfwScore,
    input.nsfwCategories,
    Date.now(),
    input.vision?.altText ?? null,
    input.vision?.capture ?? null,
    input.vision?.category ?? null,
    input.vision?.model ?? null,
    input.domain,
  ])
}

export interface CategoryBackfillRow {
  domain: string
  final_url: string | null
  title: string | null
  site_category: string | null
  screenshot_key: string | null
  og_image_key: string | null
  og_image: string | null
}

/**
 * Nuxt-confirmed rows with an image, in domain order. Unless `all` is set, only rows whose
 * category is missing, `other`, or outside `SITE_CATEGORIES` are returned. `after` skips
 * rows up to and including that domain.
 */
export async function listCategoryBackfillRows(options: {
  all?: boolean
  after?: string | null
  limit?: number | null
} = {}): Promise<CategoryBackfillRow[]> {
  const conditions = ['is_nuxt = 1', '(screenshot_key IS NOT NULL OR og_image_key IS NOT NULL OR og_image IS NOT NULL)']
  const params: unknown[] = []
  if (!options.all) {
    params.push(SITE_CATEGORIES.filter(category => category !== 'other'))
    conditions.push(`(site_category IS NULL OR NOT (site_category = ANY($${params.length})))`)
  }
  if (options.after) {
    params.push(options.after)
    conditions.push(`domain > $${params.length}`)
  }
  let limit = ''
  if (options.limit) {
    params.push(options.limit)
    limit = `LIMIT $${params.length}`
  }
  return getDb().query<CategoryBackfillRow>(`
    SELECT domain, final_url, title, site_category, screenshot_key, og_image_key, og_image
    FROM scans
    WHERE ${conditions.join(' AND ')}
    ORDER BY domain
    ${limit}
  `, params)
}

/** Category-only update for the category backfill. Leaves every other vision field alone. */
export async function recordSiteCategory(domain: string, category: SiteCategory): Promise<void> {
  await getDb().query('UPDATE scans SET site_category = $1 WHERE domain = $2', [category, domain])
}

export interface ModuleBackfillRow {
  domain: string
  final_url: string | null
  modules: NuxtModule[] | null
}

/**
 * Confirmed hits for the module backfill, in domain order so `after` can resume a run.
 * Rows whose markup has already been read are skipped unless `all` is set.
 */
export async function listModuleBackfillRows(options: { all?: boolean, after?: string | null, limit?: number | null } = {}): Promise<ModuleBackfillRow[]> {
  const conditions = ['is_nuxt = 1', 'redirected_to IS NULL']
  const params: unknown[] = []
  if (!options.all) conditions.push('modules IS NULL')
  if (options.after) {
    params.push(options.after)
    conditions.push(`domain > $${params.length}`)
  }
  let limit = ''
  if (options.limit) {
    params.push(options.limit)
    limit = `LIMIT $${params.length}`
  }
  return getDb().query<ModuleBackfillRow>(`
    SELECT domain, final_url, modules
    FROM scans
    WHERE ${conditions.join(' AND ')}
    ORDER BY domain
    ${limit}
  `, params)
}

/**
 * Modules-only update for the module backfill. Skipped, returning false, when the row is no
 * longer a confirmed hit, so a downgrade written since the row was listed stands.
 */
export async function recordModules(domain: string, modules: NuxtModule[]): Promise<boolean> {
  const rows = await getDb().query<{ domain: string }>(
    'UPDATE scans SET modules = $1 WHERE domain = $2 AND is_nuxt = 1 AND redirected_to IS NULL RETURNING domain',
    [modules, domain],
  )
  return rows.length > 0
}

export async function recordScan(
  row: Omit<ScanRow, 'scanned_at'> & { scanned_at?: number },
): Promise<void> {
  await getDb().query(`
    INSERT INTO scans (domain, scanned_at, is_nuxt, nuxt_version, confidence, signals, final_url, title, og_image, redirected_to, error, screenshot_key, og_image_key, nsfw_label, nsfw_score, nsfw_categories, nsfw_classified_at, outcome, block_signal, http_status, hosting_platform, hosting_cdn, alt_text, capture_quality, site_category, vision_model, modules)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)
    ON CONFLICT (domain) DO UPDATE SET
      scanned_at = excluded.scanned_at,
      is_nuxt = excluded.is_nuxt,
      nuxt_version = excluded.nuxt_version,
      confidence = excluded.confidence,
      signals = excluded.signals,
      final_url = excluded.final_url,
      title = excluded.title,
      og_image = excluded.og_image,
      redirected_to = excluded.redirected_to,
      error = excluded.error,
      screenshot_key = excluded.screenshot_key,
      og_image_key = excluded.og_image_key,
      nsfw_label = excluded.nsfw_label,
      nsfw_score = excluded.nsfw_score,
      nsfw_categories = excluded.nsfw_categories,
      nsfw_classified_at = excluded.nsfw_classified_at,
      outcome = excluded.outcome,
      block_signal = excluded.block_signal,
      http_status = excluded.http_status,
      hosting_platform = excluded.hosting_platform,
      hosting_cdn = excluded.hosting_cdn,
      alt_text = excluded.alt_text,
      capture_quality = excluded.capture_quality,
      site_category = excluded.site_category,
      vision_model = excluded.vision_model,
      -- A hit whose markup couldn't be read keeps the modules of the last readable scan.
      modules = CASE WHEN excluded.is_nuxt = 1 THEN COALESCE(excluded.modules, scans.modules) ELSE excluded.modules END
  `, [
    row.domain,
    row.scanned_at ?? Date.now(),
    row.is_nuxt,
    row.nuxt_version,
    row.confidence,
    row.signals,
    row.final_url,
    row.title,
    row.og_image,
    row.redirected_to,
    row.error,
    row.screenshot_key,
    row.og_image_key,
    row.nsfw_label,
    row.nsfw_score,
    row.nsfw_categories,
    row.nsfw_classified_at,
    row.outcome,
    row.block_signal,
    row.http_status,
    row.hosting_platform,
    row.hosting_cdn,
    row.alt_text,
    row.capture_quality,
    row.site_category,
    row.vision_model,
    row.modules,
  ])
}

export interface VersionCheckRow {
  id: number
  checked_at: number
  is_nuxt: number
  nuxt_version: string | null
  outcome: string
  block_signal: string | null
  /** How many times we've observed this same state. Corroboration: a state seen once
   *  could be a fluke, a state seen twice is probably real. */
  observations: number
}

export async function lastVersionCheck(domain: string): Promise<VersionCheckRow | undefined> {
  return getDb().one<VersionCheckRow>(`
    SELECT id, checked_at, is_nuxt, nuxt_version, outcome, block_signal, observations FROM version_checks
    WHERE domain = $1 ORDER BY checked_at DESC LIMIT 1
  `, [domain])
}

/**
 * Records the raw observation, blocked and errored ones included. This is the history:
 * unlike `scans` it is never smoothed, because the churn derivation needs to see the
 * unfiltered sequence (a held downgrade is still a real negative observation).
 *
 * Each row is a state interval rather than a single reading. Re-observing the same state
 * bumps `observations` and `last_confirmed_at` instead of appending, which keeps the
 * table compact while still recording corroboration: the churn rules need to know that
 * we saw "not Nuxt" twice, not merely that the state changed once.
 */
export async function recordVersionCheck(input: {
  domain: string
  isNuxt: boolean
  nuxtVersion: string | null
  outcome: 'ok' | 'blocked' | 'error'
  blockSignal: string | null
  checkedAt?: number
}): Promise<void> {
  const previous = await lastVersionCheck(input.domain)
  if (
    previous
    && previous.is_nuxt === (input.isNuxt ? 1 : 0)
    && previous.nuxt_version === input.nuxtVersion
    && previous.outcome === input.outcome
    && previous.block_signal === input.blockSignal
  ) {
    await getDb().query(
      `UPDATE version_checks SET last_confirmed_at = $1, observations = observations + 1 WHERE id = $2`,
      [input.checkedAt ?? Date.now(), previous.id],
    )
    return
  }
  await getDb().query(`
    INSERT INTO version_checks (domain, checked_at, is_nuxt, nuxt_version, outcome, block_signal)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (domain, checked_at) DO NOTHING
  `, [
    input.domain,
    input.checkedAt ?? Date.now(),
    input.isNuxt ? 1 : 0,
    input.nuxtVersion,
    input.outcome,
    input.blockSignal,
  ])
}

export interface ObservationRow {
  domain: string
  checked_at: number
  is_nuxt: number
  nuxt_version: string | null
  outcome: string
  observations: number
}

/** Every state interval in chronological order, for a single-pass history derivation. */
export async function listObservations(): Promise<ObservationRow[]> {
  return getDb().query<ObservationRow>(`
    SELECT domain, checked_at, is_nuxt, nuxt_version, outcome, observations FROM version_checks
    WHERE domain IN (${EVER_NUXT})
    ORDER BY checked_at ASC, domain ASC
  `)
}

/** Domains whose state has been observed as Nuxt at some point, in either table. Only
 *  these can appear in a snapshot or produce a churn event, so the derivation loads no
 *  more than this. Rows for never-Nuxt domains still earn their keep: they're what makes
 *  a later adoption distinguishable from a first sighting. */
const EVER_NUXT = `
  SELECT domain FROM version_checks WHERE is_nuxt = 1
  UNION
  SELECT domain FROM scans WHERE is_nuxt = 1
`

/**
 * Seeds the log from `scans`, using each row's `scanned_at` as the observation time, so
 * the curve starts with the history we already have instead of from empty. Runs as one
 * statement: at corpus scale a per-row round trip is the difference between seconds and
 * hours, and nothing is held in JS memory.
 */
export async function bootstrapObservations(): Promise<number> {
  const row = await getDb().one<{ inserted: number }>(`
    WITH inserted AS (
      INSERT INTO version_checks
        (domain, checked_at, is_nuxt, nuxt_version, outcome, block_signal, observations)
      SELECT domain, scanned_at, is_nuxt, nuxt_version,
             CASE WHEN outcome IN ('blocked', 'error') THEN outcome ELSE 'ok' END,
             NULL, 1
      FROM scans s
      WHERE redirected_to IS NULL
        AND NOT EXISTS (SELECT 1 FROM version_checks v WHERE v.domain = s.domain)
      ON CONFLICT DO NOTHING
      RETURNING 1
    )
    SELECT COUNT(*)::int AS inserted FROM inserted
  `)
  return row?.inserted ?? 0
}

export async function countPendingBootstrap(): Promise<number> {
  const row = await getDb().one<{ c: number }>(`
    SELECT COUNT(*) AS c FROM scans s
    WHERE redirected_to IS NULL
      AND NOT EXISTS (SELECT 1 FROM version_checks v WHERE v.domain = s.domain)
  `)
  return row?.c ?? 0
}

/** The would-be bootstrap rows, restricted to domains that can affect the derivation.
 *  Lets --dry-run report the real shape of the history without writing anything. */
export async function listPendingBootstrapObservations(): Promise<ObservationRow[]> {
  return getDb().query<ObservationRow>(`
    SELECT domain, scanned_at AS checked_at, is_nuxt, nuxt_version,
           CASE WHEN outcome IN ('blocked', 'error') THEN outcome ELSE 'ok' END AS outcome,
           1 AS observations
    FROM scans s
    WHERE redirected_to IS NULL
      AND NOT EXISTS (SELECT 1 FROM version_checks v WHERE v.domain = s.domain)
      AND s.domain IN (${EVER_NUXT})
  `)
}

export interface SnapshotRow { taken_at: number, label: string, count: number }
export interface DomainEventRow {
  domain: string
  at: number
  kind: 'adopted' | 'departed' | 'upgraded' | 'downgraded'
  from_version: string | null
  to_version: string | null
}

/** Replaces derived history atomically so a failed run can't leave it half-written. */
export async function replaceDerivedHistory(snapshots: SnapshotRow[], events: DomainEventRow[]): Promise<void> {
  const db = getDb()
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM version_snapshots; DELETE FROM domain_events')
    if (snapshots.length > 0) {
      await tx.query(`
        INSERT INTO version_snapshots (taken_at, label, count)
        SELECT * FROM unnest($1::bigint[], $2::text[], $3::int[])
        ON CONFLICT DO NOTHING
      `, [snapshots.map(s => s.taken_at), snapshots.map(s => s.label), snapshots.map(s => s.count)])
    }
    if (events.length > 0) {
      await tx.query(`
        INSERT INTO domain_events (domain, at, kind, from_version, to_version)
        SELECT * FROM unnest($1::text[], $2::bigint[], $3::text[], $4::text[], $5::text[])
        ON CONFLICT DO NOTHING
      `, [
        events.map(e => e.domain),
        events.map(e => e.at),
        events.map(e => e.kind),
        events.map(e => e.from_version),
        events.map(e => e.to_version),
      ])
    }
  })
}

export async function listSnapshots(): Promise<SnapshotRow[]> {
  return getDb().query<SnapshotRow>(`SELECT taken_at, label, count FROM version_snapshots ORDER BY taken_at ASC`)
}

export async function listRecentEvents(kinds: string[], limit: number): Promise<DomainEventRow[]> {
  const placeholders = kinds.map((_, i) => `$${i + 1}`).join(',')
  return getDb().query<DomainEventRow>(`
    SELECT domain, at, kind, from_version, to_version FROM domain_events
    WHERE kind IN (${placeholders}) ORDER BY at DESC LIMIT $${kinds.length + 1}
  `, [...kinds, limit])
}

export interface RefreshCandidate {
  domain: string
  is_nuxt: number
  nuxt_version: string | null
  confidence: number
  signals: string
  modules: NuxtModule[] | null
  outcome: string
}

/**
 * Domains eligible for a detection-only refresh. Redirect pointer rows are excluded:
 * their detection lives under the destination domain. `nuxtOnly` (the default sweep)
 * restricts to confirmed hits; `blockedOnly` targets rows whose last scan hit a wall;
 * `erroredOnly` targets rows whose last scan failed outright, which is where blocks
 * recorded before block detection existed will be hiding.
 */
export async function listRefreshCandidates(opts: { nuxtOnly: boolean, blockedOnly: boolean, erroredOnly: boolean }): Promise<RefreshCandidate[]> {
  const where = opts.blockedOnly && opts.erroredOnly
    ? `outcome IN ('blocked', 'error')`
    : opts.blockedOnly
      ? `outcome = 'blocked'`
      : opts.erroredOnly
        ? `outcome = 'error'`
        : opts.nuxtOnly ? 'is_nuxt = 1' : '1 = 1'
  return getDb().query<RefreshCandidate>(`
    SELECT domain, is_nuxt, nuxt_version, confidence, signals, modules, outcome FROM scans
    WHERE redirected_to IS NULL AND ${where}
    ORDER BY domain
  `)
}

/** A row for `(domain, channel)` exists in any state: claimed, posted, or both. */
export async function hasNotified(domain: string, channel: string): Promise<boolean> {
  const row = await getDb().one<{ present: number }>(
    'SELECT 1 AS present FROM notifications WHERE domain = $1 AND channel = $2',
    [domain, channel],
  )
  return !!row
}

/** How long an unposted claim blocks other posters before it counts as abandoned. */
export const NOTIFICATION_CLAIM_STALE_MS = 10 * 60 * 1000

/**
 * Takes the `(domain, channel)` claim before posting. False means a post already landed or
 * another process holds a claim younger than `NOTIFICATION_CLAIM_STALE_MS`, so this one
 * must not post. An older unposted claim belongs to a poster that died mid-flight and is
 * taken over.
 */
export async function claimNotification(domain: string, channel: string, now = Date.now()): Promise<boolean> {
  const row = await getDb().one<{ domain: string }>(`
    INSERT INTO notifications (domain, channel, claimed_at) VALUES ($1, $2, $3)
    ON CONFLICT (domain, channel) DO UPDATE SET claimed_at = excluded.claimed_at
    WHERE notifications.posted_at IS NULL AND notifications.claimed_at < $4
    RETURNING domain
  `, [domain, channel, now, now - NOTIFICATION_CLAIM_STALE_MS])
  return !!row
}

export async function markNotificationPosted(domain: string, channel: string): Promise<void> {
  await getDb().query(
    'UPDATE notifications SET posted_at = $1 WHERE domain = $2 AND channel = $3',
    [Date.now(), domain, channel],
  )
}

/** Drops an unposted claim so a later pass can retry the post. */
export async function releaseNotificationClaim(domain: string, channel: string): Promise<void> {
  await getDb().query(
    'DELETE FROM notifications WHERE domain = $1 AND channel = $2 AND posted_at IS NULL',
    [domain, channel],
  )
}

/** A reserved Bluesky slot: the value this caller wrote and the one it replaced. */
export interface BlueskySlot {
  value: string
  previous: string | null
}

/**
 * Reserves the next account-wide Bluesky posting slot. The conditional upsert is the
 * whole decision: a row that isn't yet due makes the `UPDATE` match nothing, so exactly
 * one concurrent caller can claim the slot. Returns the remaining wait when it can't.
 */
export async function reserveBlueskySlot(
  now: number,
  intervalMs: number,
): Promise<{ reserved: true, slot: BlueskySlot } | { reserved: false, waitMs: number }> {
  const row = await getDb().one<{ value: string, previous: string | null }>(`
    WITH prev AS (SELECT value FROM meta WHERE key = 'bluesky_next_post_at')
    INSERT INTO meta (key, value, updated_at)
    VALUES ('bluesky_next_post_at', $2, $3)
    ON CONFLICT (key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
    WHERE meta.value::bigint <= $1
    RETURNING value, (SELECT value FROM prev) AS previous
  `, [now, String(now + intervalMs), now])
  if (row) return { reserved: true, slot: { value: row.value, previous: row.previous } }
  const current = await getDb().one<{ value: string }>(
    'SELECT value FROM meta WHERE key = $1',
    ['bluesky_next_post_at'],
  )
  const nextPostAt = current ? Number(current.value) : now
  return { reserved: false, waitMs: Math.max(0, nextPostAt - now) }
}

/**
 * Hands back a slot whose post didn't go out, so the next domain doesn't wait a full
 * interval. Only undoes this caller's reservation: a row someone else has since moved on
 * is left alone.
 */
export async function releaseBlueskySlot(slot: BlueskySlot): Promise<void> {
  if (slot.previous === null) {
    await getDb().query(
      `DELETE FROM meta WHERE key = 'bluesky_next_post_at' AND value = $1`,
      [slot.value],
    )
    return
  }
  await getDb().query(
    `UPDATE meta SET value = $1, updated_at = $2 WHERE key = 'bluesky_next_post_at' AND value = $3`,
    [slot.previous, Date.now(), slot.value],
  )
}

export interface ReplyRequestRow {
  post_uri: string
  post_cid: string
  root_uri: string
  root_cid: string
  author_did: string
  domain: string
  requested_at: number
  replied_at: number | null
  claimed_at: number | null
}

/**
 * Record a request from a Bluesky user to scan `domain` and reply to their post. Idempotent:
 * a duplicate `(post_uri, domain)` is silently ignored, so re-processing the same
 * Jetstream event after a restart can't queue a second reply.
 */
export async function recordReplyRequest(input: {
  postUri: string
  postCid: string
  rootUri: string
  rootCid: string
  authorDid: string
  domain: string
}): Promise<void> {
  await getDb().query(`
    INSERT INTO reply_requests (post_uri, post_cid, root_uri, root_cid, author_did, domain, requested_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (post_uri, domain) DO NOTHING
  `, [
    input.postUri,
    input.postCid,
    input.rootUri,
    input.rootCid,
    input.authorDid,
    input.domain,
    Date.now(),
  ])
}

/**
 * Pending reply requests for `domain`. The caller is expected to post each one and then
 * mark it sent via `markReplySent`; this function does not mutate state on its own so a
 * crash mid-flush leaves the row pending for the next pass.
 */
export async function pendingRepliesForDomain(domain: string): Promise<ReplyRequestRow[]> {
  return getDb().query<ReplyRequestRow>(
    `SELECT * FROM reply_requests WHERE domain = $1 AND replied_at IS NULL ORDER BY requested_at ASC`,
    [domain],
  )
}

/** How long a reply claim blocks other posters before it counts as abandoned. */
export const REPLY_CLAIM_STALE_MS = 10 * 60 * 1000

/**
 * Claims a pending reply before posting it. False means it was already sent or another
 * process holds a claim younger than `REPLY_CLAIM_STALE_MS`, so this one must not post.
 */
export async function claimReply(postUri: string, domain: string, now = Date.now()): Promise<boolean> {
  const row = await getDb().one<{ post_uri: string }>(`
    UPDATE reply_requests SET claimed_at = $3
    WHERE post_uri = $1 AND domain = $2 AND replied_at IS NULL
      AND (claimed_at IS NULL OR claimed_at < $4)
    RETURNING post_uri
  `, [postUri, domain, now, now - REPLY_CLAIM_STALE_MS])
  return !!row
}

/** Drops an unsent reply's claim so a later flush can retry it. */
export async function releaseReplyClaim(postUri: string, domain: string): Promise<void> {
  await getDb().query(
    'UPDATE reply_requests SET claimed_at = NULL WHERE post_uri = $1 AND domain = $2 AND replied_at IS NULL',
    [postUri, domain],
  )
}

export async function markReplySent(postUri: string, domain: string): Promise<void> {
  await getDb().query(
    'UPDATE reply_requests SET replied_at = $1 WHERE post_uri = $2 AND domain = $3',
    [Date.now(), postUri, domain],
  )
}

/**
 * True iff we've already sent a reply (or attempted one and recorded success) for this
 * `(post_uri, domain)` pair. Used by the immediate-reply path to dedupe against the
 * pending-flush path on the rare race where both run.
 */
export async function hasReplied(postUri: string, domain: string): Promise<boolean> {
  const row = await getDb().one<{ replied_at: number | null }>(
    'SELECT replied_at FROM reply_requests WHERE post_uri = $1 AND domain = $2',
    [postUri, domain],
  )
  return !!row?.replied_at
}

export interface OutboxRow {
  id: number
  topic: string
  payload: string
  idempotency_key: string
  created_at: number
  published_at: number | null
  attempts: number
  last_error: string | null
}

/**
 * Records a message to publish. A row with the same key is kept and takes the new
 * payload, so a handler that runs again for the same message adds no second row.
 */
export async function enqueueOutbox(input: { topic: string, payload: string, idempotencyKey: string }, now = Date.now()): Promise<void> {
  await getDb().query(`
    INSERT INTO outbox (topic, payload, idempotency_key, created_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (idempotency_key) DO UPDATE SET topic = excluded.topic, payload = excluded.payload
  `, [input.topic, input.payload, input.idempotencyKey, now])
}

export async function unpublishedOutbox(keys: string[]): Promise<OutboxRow[]> {
  return getDb().query<OutboxRow>(
    'SELECT * FROM outbox WHERE idempotency_key = ANY($1::text[]) AND published_at IS NULL ORDER BY id',
    [keys],
  )
}

export async function markOutboxPublished(key: string, now = Date.now()): Promise<void> {
  await getDb().query(
    'UPDATE outbox SET published_at = COALESCE(published_at, $2), attempts = attempts + 1 WHERE idempotency_key = $1',
    [key, now],
  )
}

export async function markOutboxFailed(key: string, error: string): Promise<void> {
  await getDb().query(
    'UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE idempotency_key = $1',
    [key, error],
  )
}

/** Position of the last row a sweep has handled, in `(created_at, id)` order. */
export interface OutboxCursor { createdAt: number, id: number }

/**
 * Locks up to `limit` unpublished rows created before `before` and after `cursor`, oldest
 * first. Rows locked by another transaction are skipped, so concurrent sweeps take
 * disjoint rows. Call inside `withTransaction`; the locks last until it ends.
 */
export async function lockDueOutbox(before: number, limit: number, cursor: OutboxCursor | null): Promise<OutboxRow[]> {
  return getDb().query<OutboxRow>(`
    SELECT * FROM outbox
    WHERE published_at IS NULL AND created_at < $1
      AND ($2::bigint IS NULL OR (created_at, id) > ($2::bigint, $3::bigint))
    ORDER BY created_at, id
    LIMIT $4
    FOR UPDATE SKIP LOCKED
  `, [before, cursor?.createdAt ?? null, cursor?.id ?? null, limit])
}

/** Deletes rows published before `before`. Returns how many went. */
export async function pruneOutbox(before: number): Promise<number> {
  const row = await getDb().one<{ c: number }>(`
    WITH deleted AS (
      DELETE FROM outbox WHERE published_at < $1 RETURNING 1
    )
    SELECT COUNT(*)::int AS c FROM deleted
  `, [before])
  return row?.c ?? 0
}
