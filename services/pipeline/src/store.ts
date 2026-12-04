import { createDb, type Db } from '@nuxt-fyi/daemon/db'
import { setDb } from '@nuxt-fyi/daemon/store'

let db: Db | undefined

/**
 * Opens the shared pool on first use and installs it for the daemon's store functions.
 * Migrations run in the service build, so instances only connect.
 */
export function useStore(): Db {
  if (db) return db
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set')
  db = createDb(url)
  setDb(db)
  return db
}
