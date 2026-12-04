import { timingSafeEqual } from 'node:crypto'

/** True when `header` is exactly `Bearer <secret>`. An unset or empty secret never matches. */
export function isBearerAuthorised(header: string | null | undefined, secret: string | undefined): boolean {
  if (!secret || !header) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const actual = Buffer.from(header)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
