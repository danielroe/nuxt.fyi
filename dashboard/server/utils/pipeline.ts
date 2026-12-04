import { createDb } from '@nuxt-fyi/daemon/db'
import { setDb } from '@nuxt-fyi/daemon/store'

let installed = false

/** Installs a pool for the daemon's store functions on first use. False when `DATABASE_URL` is unset. */
export function usePipelineStore(): boolean {
  if (installed) return true
  const url = process.env.DATABASE_URL
  if (!url) return false
  setDb(createDb(url))
  installed = true
  return true
}
