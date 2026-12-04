import { attachDatabasePool } from '@vercel/functions/db-connections'
import { createError } from 'nuxt/server'
import { Pool, types } from 'pg'

// Return Postgres int8 (OID 20, the type of every `COUNT(*)`) as a JS number.
types.setTypeParser(20, Number)

let cached: Pool | null = null
let logged = false

/**
 * Returns the shared Postgres pool, creating it on first use. Registered with
 * `attachDatabasePool` so Vercel keeps the function instance alive while pooled
 * connections drain; the call is a no-op outside Vercel.
 */
export function getPool(): Pool {
  if (cached) return cached
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw createError({
      status: 503,
      statusText: 'Service Unavailable',
      message: 'DATABASE_URL is not configured',
    })
  }
  if (!logged) {
    console.log('[dashboard] postgres pool created')
    logged = true
  }
  const pool = new Pool({ connectionString, idleTimeoutMillis: 10_000 })
  pool.on('error', err => console.error('[dashboard] postgres pool error', err))
  attachDatabasePool(pool)
  cached = pool
  return pool
}

export async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await getPool().query(sql, params)
  return result.rows as T[]
}

export async function one<T>(sql: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(sql, params)
  return rows[0] ?? null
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
