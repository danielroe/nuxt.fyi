import { readdirSync, readFileSync } from 'node:fs'
import { log } from '../log.ts'
import type { Db } from './client.ts'

/**
 * Arbitrary constant every migrating process shares, so two instances starting at the
 * same time queue behind each other instead of both applying the same file. Held until
 * the transaction ends.
 */
const MIGRATION_LOCK_ID = 0x6e757874

const MIGRATIONS_DIR = new URL('./migrations/', import.meta.url)

/** Applies every `NNN_name.sql` in order whose number isn't yet in `schema_migrations`. */
export async function migrate(db: Db): Promise<string[]> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter(name => name.endsWith('.sql'))
    .sort()

  const applied = await db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID])
    await tx.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer PRIMARY KEY,
        applied_at bigint NOT NULL
      )
    `)

    const done = new Set(
      (await tx.query<{ version: number }>('SELECT version FROM schema_migrations')).map(row => row.version),
    )

    const appliedNow: string[] = []
    for (const file of files) {
      const version = Number(file.split('_')[0])
      if (!Number.isInteger(version)) throw new Error(`migration ${file} has no numeric prefix`)
      if (done.has(version)) continue
      await tx.exec(readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8'))
      await tx.query('INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)', [version, Date.now()])
      appliedNow.push(file)
    }
    return appliedNow
  })

  for (const file of applied) log.info(`[db] applied migration ${file}`)
  return applied
}
