function num(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function bool(value: string | undefined): boolean {
  return value === '1' || value === 'true'
}

export const config = {
  /** Postgres connection string. Neon in production, a local Postgres (or a Neon branch) in
   *  development. */
  databaseUrl: process.env.DATABASE_URL || '',
  jetstreamUrl: process.env.JETSTREAM_URL || 'wss://jetstream2.us-east.bsky.network/subscribe',
  /** How often the firehose batcher writes its accumulated domains and cursor. */
  firehoseFlushMs: num(process.env.FIREHOSE_FLUSH_MS, 2000),
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
  rescanAfterMs: num(process.env.RESCAN_AFTER_MS, 30 * 24 * 60 * 60 * 1000),
  errorRescanAfterMs: num(process.env.ERROR_RESCAN_AFTER_MS, 60 * 60 * 1000),
  /** How old a stored scan may be before an @-mention gets a fresh scan instead of the
   *  cached result. Tighter than `rescanAfterMs` because the requester asked directly. */
  replyFreshnessMs: num(process.env.REPLY_FRESHNESS_MS, 24 * 60 * 60 * 1000),
  verbose: bool(process.env.VERBOSE),
  scanner: {
    /** Base URL of the screenshot service, injected by the pipeline's service binding on
     *  Vercel. Empty disables remote capture; the dashboard will still render og:images. */
    url: process.env.SCANNER_URL || '',
    /** Shared bearer token, checked by the scanner's `/capture` and `/classify`. */
    token: (process.env.SCANNER_TOKEN ?? '').trim(),
  },
  imagekit: {
    /** Public URL endpoint, e.g. https://ik.imagekit.io/<id>. Empty disables uploads. */
    urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT || '',
    publicKey: process.env.IMAGEKIT_PUBLIC_KEY || '',
    privateKey: process.env.IMAGEKIT_PRIVATE_KEY || '',
    /** Base folder inside the bucket. Screenshots and og:images get distinct subfolders
     *  underneath so the dashboard can render both for the same domain. */
    rootFolder: process.env.IMAGEKIT_ROOT_FOLDER || '/nuxt-fyi',
  },
  bluesky: {
    service: process.env.BLUESKY_SERVICE || 'https://bsky.social',
    identifier: process.env.BLUESKY_IDENTIFIER || '',
    appPassword: process.env.BLUESKY_APP_PASSWORD || '',
    /** Minimum interval between Bluesky posts in ms. Defaults to 15 minutes. */
    minIntervalMs: num(process.env.BLUESKY_MIN_INTERVAL_MS, 15 * 60 * 1000),
  },
} as const

export type Config = typeof config

export function scanFreshnessMs(
  outcome: string | null | undefined,
  normalMs: number,
  errorMs: number = config.errorRescanAfterMs,
): number {
  return outcome === 'error' ? Math.min(normalMs, errorMs) : normalMs
}
