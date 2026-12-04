import { Pool, types, type PoolClient } from 'pg'
import { log } from '../log.ts'

// Postgres hands back `int8`/`bigint` (including every `COUNT(*)`) as a string. Every
// caller here treats timestamps and counts as numbers.
types.setTypeParser(20, Number)

/**
 * The database surface every store function and job works against. `query`/`one` take
 * positional `$n` parameters as Postgres does; `exec` is for statements that must not be
 * parameterised (the migration files).
 */
export interface Db {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>
  one<T>(sql: string, params?: unknown[]): Promise<T | undefined>
  exec(sql: string): Promise<void>
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/**
 * Postgres `text` cannot hold NUL, while scraped titles and the SQLite history can. Strips
 * it from string parameters, including the arrays passed to `unnest`.
 */
export function withoutNul(params: unknown[]): unknown[] {
  return params.map(value =>
    typeof value === 'string'
      ? value.replaceAll('\0', '')
      : Array.isArray(value)
        ? value.map(item => typeof item === 'string' ? item.replaceAll('\0', '') : item)
        : value,
  )
}

/** A `Db` backed by a `pg` pool, exposed so hosts can register it with their runtime. */
export interface PooledDb extends Db {
  readonly pool: Pool
}

class PgDb implements Db {
  readonly #pool: Pool
  readonly #client: PoolClient | null

  constructor(pool: Pool, client: PoolClient | null = null) {
    this.#pool = pool
    this.#client = client
  }

  get pool(): Pool {
    return this.#pool
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await (this.#client ?? this.#pool).query(sql, withoutNul(params))
    return result.rows as T[]
  }

  async one<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params)
    return rows[0]
  }

  async exec(sql: string): Promise<void> {
    await (this.#client ?? this.#pool).query(sql)
  }

  async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    if (this.#client) throw new Error('nested transactions are not supported')
    const client = await this.#pool.connect()
    try {
      await client.query('BEGIN')
      const result = await fn(new PgDb(this.#pool, client))
      await client.query('COMMIT')
      return result
    }
    catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    }
    finally {
      client.release()
    }
  }

  async close(): Promise<void> {
    await this.#pool.end()
  }
}

export function createDb(url: string): PooledDb {
  if (!url) throw new Error('DATABASE_URL is not set')
  const pool = new Pool({
    connectionString: url,
    // Neon's pooler and scale-to-zero both drop connections underneath us; recycling idle
    // clients ourselves keeps the pool from handing out one that is about to be closed.
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  })
  // A client dropped by the server emits here. Without a listener the pool's 'error'
  // event takes the whole process down; the client is discarded and the next query gets
  // a fresh connection.
  pool.on('error', err => log.warn(`[db] client error: ${err.message}`))
  return new PgDb(pool)
}
