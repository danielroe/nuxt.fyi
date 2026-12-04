import type { Db } from '@nuxt-fyi/daemon/db'
import { defineHandler, HTTPError } from 'nitro'
import { envSecret, isBearerAuthorised } from './auth.ts'
import { useStore } from './store.ts'

type Ingest = (db: Db, opts?: { force?: boolean }) => Promise<{ count: number, skipped: boolean }>

/** Wraps `job` as a cron route authorised by `CRON_SECRET`, logging `summarise(result)`. */
export function defineJob<T extends object>(name: string, job: (db: Db) => Promise<T>, summarise: (result: T) => string) {
  return defineHandler(async (event) => {
    if (!isBearerAuthorised(event.req.headers.get('authorization'), envSecret('CRON_SECRET'))) {
      throw new HTTPError({ status: 401, message: 'unauthorised' })
    }
    const started = Date.now()
    const result = await job(await useStore())
    console.log(`[cron:${name}] ${summarise(result)} in ${Date.now() - started}ms`)
    return { ok: true, ...result }
  })
}

/** Wraps a daily ingest as a cron route authorised by `CRON_SECRET`. */
export function defineCron(name: string, ingest: Ingest) {
  return defineJob(name, db => ingest(db), result => result.skipped ? 'skipped (fresh)' : `ingested ${result.count}`)
}
