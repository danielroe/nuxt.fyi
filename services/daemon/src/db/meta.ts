import type { Db } from './client.ts'

/** Reads one of the small key/value entries in `meta`, or null when it isn't set. */
export async function getMeta(db: Db, key: string): Promise<string | null> {
  const row = await db.one<{ value: string }>('SELECT value FROM meta WHERE key = $1', [key])
  return row?.value ?? null
}

export async function setMeta(db: Db, key: string, value: string): Promise<void> {
  await db.query(`
    INSERT INTO meta (key, value, updated_at) VALUES ($1, $2, $3)
    ON CONFLICT (key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `, [key, value, Date.now()])
}
