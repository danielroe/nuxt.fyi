import { log } from '../log.ts'
import { getMeta, setMeta } from '../db/meta.ts'
import type { Db } from '../db/client.ts'

const REGISTRY_URL = 'https://registry.npmjs.org/nuxt'
const FETCH_TIMEOUT_MS = 30_000
const INGESTED_AT_KEY = 'nuxt_versions_ingested_at'
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/
/** Re-fetch only when this stale; the daemon calls in every 24h and restarts are cheap. */
const SKIP_IF_FRESHER_MS = 20 * 60 * 60 * 1000

/**
 * Replaces `nuxt_versions` with every version published to npm, used to validate the
 * versions detection reports. Skipped when the previous run is less than 20 hours old
 * unless forced.
 */
export async function ingestNuxtVersions(db: Db, opts: { force?: boolean } = {}): Promise<{ count: number, skipped: boolean }> {
  const last = Number(await getMeta(db, INGESTED_AT_KEY) ?? 0)
  if (!opts.force && last > 0 && Date.now() - last < SKIP_IF_FRESHER_MS) {
    log.info(`[nuxt-versions] last ingested ${Math.round((Date.now() - last) / 3_600_000)}h ago; skipping`)
    return { count: 0, skipped: true }
  }

  const res = await fetch(REGISTRY_URL, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`nuxt registry returned ${res.status}`)
  const data = await res.json() as { versions?: unknown }
  const rawVersions = data?.versions
  const versions = rawVersions && typeof rawVersions === 'object' && !Array.isArray(rawVersions)
    ? Object.keys(rawVersions).filter(v => SEMVER_RE.test(v))
    : []
  if (versions.length === 0) throw new Error('nuxt registry returned no versions')

  const now = Date.now()
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM nuxt_versions')
    await tx.query(
      'INSERT INTO nuxt_versions (version, updated_at) SELECT * FROM unnest($1::text[], $2::bigint[])',
      [versions, versions.map(() => now)],
    )
  })
  await setMeta(db, INGESTED_AT_KEY, String(now))
  log.info(`[nuxt-versions] inserted ${versions.length} published versions`)
  return { count: versions.length, skipped: false }
}
