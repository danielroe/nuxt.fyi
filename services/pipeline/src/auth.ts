import { timingSafeEqual } from 'node:crypto'

/** True when `header` is exactly `Bearer <secret>`. An unset or empty secret never matches. */
export function isBearerAuthorised(header: string | null | undefined, secret: string | undefined): boolean {
  if (!secret || !header) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const actual = Buffer.from(header)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Reads a shared secret from the environment. Trimmed because values pasted into the
 * Vercel dashboard can carry a trailing newline, which `fetch` strips from the headers
 * callers send.
 */
export function envSecret(name: 'CRON_SECRET' | 'SCANNER_TOKEN'): string {
  return (process.env[name] ?? '').trim()
}
