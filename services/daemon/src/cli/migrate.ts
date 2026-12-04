#!/usr/bin/env node
/** Applies pending migrations to `DATABASE_URL`. The daemon runs the same step at boot. */
import { config } from '../config.ts'
import { createDb } from '../db/client.ts'
import { migrate } from '../db/migrate.ts'
import { log } from '../log.ts'

const db = createDb(config.databaseUrl)
try {
  const applied = await migrate(db)
  log.info(applied.length === 0 ? '[db] already up to date' : `[db] applied ${applied.join(', ')}`)
}
finally {
  await db.close()
}
