import { openStore } from '@nuxt-fyi/daemon/store'
import { attachDatabasePool } from '@vercel/functions/db-connections'
import { createError } from 'nuxt/server'

let opened: ReturnType<typeof openStore> | null = null

/**
 * Opens the shared Postgres pool on first use. The daemon's store functions (used by
 * `/api/submit`) and the read routes below share it. Registered with
 * `attachDatabasePool` so Vercel keeps the function instance alive while pooled
 * connections drain; the call is a no-op outside Vercel.
 */
export function useDatabase(): ReturnType<typeof openStore> {
  if (opened) return opened
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw createError({
      status: 503,
      statusText: 'Service Unavailable',
      message: 'DATABASE_URL is not configured',
    })
  }
  opened = openStore(connectionString).then(
    (db) => {
      attachDatabasePool(db.pool)
      console.log('[dashboard] postgres pool created')
      return db
    },
    (err: unknown) => {
      opened = null
      throw err
    },
  )
  return opened
}

export async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await useDatabase()).query<T>(sql, params)
}

export async function one<T>(sql: string, params: unknown[] = []): Promise<T | null> {
  return (await (await useDatabase()).one<T>(sql, params)) ?? null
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
  screenshot_key: string | null
  og_image_key: string | null
  nsfw_label: 'safe' | 'suggestive' | 'nsfw' | null
  nsfw_score: number | null
  nsfw_categories: string | null
  nsfw_classified_at: number | null
  redirected_to: string | null
  error: string | null
  outcome: 'ok' | 'blocked' | 'error' | null
  block_signal: string | null
  http_status: number | null
  hosting_platform: string | null
  hosting_cdn: string | null
  modules: string[] | null
  alt_text: string | null
  capture_quality: string | null
  site_category: string | null
  vision_model: string | null
}

export interface DomainRow {
  domain: string
  first_seen_at: number
  last_seen_at: number
  seen_count: number
}

export interface NotificationRow {
  domain: string
  channel: string
  claimed_at: number
  posted_at: number | null
}
