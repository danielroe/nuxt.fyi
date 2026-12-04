import { PGlite, type Transaction } from '@electric-sql/pglite'
import { migrate } from './migrate.ts'
import { withoutNul, type Db } from './client.ts'

/** The bits of PGlite and its transaction handle that the adapter uses. */
type Queryable = Pick<PGlite, 'query' | 'exec'>

class PgliteDb implements Db {
  readonly #db: Queryable
  readonly #root: PGlite | null

  constructor(db: Queryable, root: PGlite | null = null) {
    this.#db = db
    this.#root = root
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.#db.query<T>(sql, withoutNul(params))
    return result.rows
  }

  async one<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params)
    return rows[0]
  }

  async exec(sql: string): Promise<void> {
    await this.#db.exec(sql)
  }

  async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    if (!this.#root) throw new Error('nested transactions are not supported')
    return this.#root.transaction(async (tx: Transaction) => fn(new PgliteDb(tx)))
  }

  async close(): Promise<void> {
    await this.#root?.close()
  }
}

/**
 * A migrated, in-process Postgres for tests. Same `Db` contract as production, including
 * `int8` arriving as a number, so store-level tests exercise the real SQL.
 */
export async function createTestDb(): Promise<Db> {
  const pglite = await PGlite.create({ parsers: { 20: Number } })
  const db = new PgliteDb(pglite, pglite)
  await migrate(db)
  return db
}
