import { query } from './db'

/** All Nuxt versions published to npm, as written by the daemon's ingest-nuxt-versions script. */
export async function getPublishedNuxtVersions(): Promise<Set<string>> {
  try {
    const rows = await query<{ version: string }>('SELECT version FROM nuxt_versions')
    return new Set(rows.map(r => r.version))
  }
  catch {
    return new Set()
  }
}
