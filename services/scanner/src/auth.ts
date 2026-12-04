/**
 * The bearer token shared with the capture pipeline. Trimmed because values pasted into
 * the Vercel dashboard can carry a trailing newline, which the caller's `fetch` strips
 * from the header it sends.
 */
export function scannerToken(): string {
  return (process.env.SCANNER_TOKEN ?? '').trim()
}

/** True when `header` is exactly `Bearer <token>`. An empty token never matches. */
export function isAuthorised(header: string | null, token: string): boolean {
  return token !== '' && header === `Bearer ${token}`
}
