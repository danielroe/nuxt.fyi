import type { Db } from '@nuxt-fyi/daemon/db'
import { defineHandler, HTTPError } from 'nitro'
import { envSecret, isBearerAuthorised } from './auth.ts'
import { useStore } from './store.ts'

type Ingest = (db: Db, opts?: { force?: boolean }) => Promise<{ count: number, skipped: boolean }>

/** Wraps a daily ingest as a cron route authorised by `CRON_SECRET`. */
export function defineCron(name: string, ingest: Ingest) {
  return defineHandler(async (event) => {
    if (!isBearerAuthorised(event.req.headers.get('authorization'), envSecret('CRON_SECRET'))) {
      throw new HTTPError({ status: 401, message: 'unauthorised' })
    }
    const started = Date.now()
    const result = await ingest(await useStore())
    console.log(`[cron:${name}] ${result.skipped ? 'skipped (fresh)' : `ingested ${result.count}`} in ${Date.now() - started}ms`)
    return { ok: true, ...result }
  })
}
