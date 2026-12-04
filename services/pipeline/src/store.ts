import { openStore } from '@nuxt-fyi/daemon/store'
import { attachDatabasePool } from '@vercel/functions/db-connections'

let opened: ReturnType<typeof openStore> | undefined

/**
 * Opens the store's pool on first use and registers it with Vercel so idle connections
 * are drained before the instance suspends. Migrations run in the service build.
 */
export function useStore(): ReturnType<typeof openStore> {
  opened ??= openStore(process.env.DATABASE_URL).then(
    (db) => {
      attachDatabasePool(db.pool)
      return db
    },
    (err: unknown) => {
      opened = undefined
      throw err
    },
  )
  return opened
}
