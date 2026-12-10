import { config, scanFreshnessMs } from '../config.ts'
import { log } from '../log.ts'
import { shouldSkipDomain } from '../domains.ts'
import { replyWithScan, targetFromRow, type ReplyTarget } from '../notify/bluesky-reply.ts'
import {
  claimReply,
  getScan,
  hasReplied,
  markReplySent,
  pendingRepliesForDomain,
  recordReplyRequest,
  releaseReplyClaim,
  type ScanRow,
} from '../store.ts'
import { recordCompletion } from './completion.ts'

/**
 * Flush every pending reply for `domain`, and for each domain in `via` that redirected to
 * it, using `domain`'s current scan. Runs at the end of both detect and capture so a
 * request that arrived while the scan was in flight gets its reply as soon as the result
 * lands. Each row is claimed before posting, so overlapping flushes send it once.
 * Failures release the claim; a later flush retries it.
 */
export async function flushPendingReplies(domain: string, via: readonly string[] = []): Promise<void> {
  let scan: ScanRow | null | undefined
  for (const requested of [domain, ...via]) {
    const pending = await pendingRepliesForDomain(requested)
    if (pending.length === 0) continue
    if (scan === undefined) scan = await getScan(domain) ?? null
    for (const row of pending) {
      try {
        if (!(await claimReply(row.post_uri, requested))) continue
        await sendClaimedReply(targetFromRow(row), requested, domain, scan)
      }
      catch (err) {
        log.error(`[bluesky-reply] flush failed for ${requested} -> ${row.post_uri}:`, (err as Error).message)
      }
    }
  }
}

async function freshDestination(domain: string, now: number): Promise<{ domain: string, scan: ScanRow } | null> {
  const seen = new Set<string>()
  let current = domain
  for (;;) {
    const scan = await getScan(current)
    if (!scan || now - scan.scanned_at > scanFreshnessMs(scan.outcome, config.replyFreshnessMs)) return null
    seen.add(current)
    const next = scan.redirected_to
    if (!next || seen.has(next) || shouldSkipDomain(next)) return { domain: current, scan }
    current = next
  }
}

export async function errorRetryTimestamp(domain: string): Promise<number | undefined> {
  const seen = new Set<string>()
  let current = domain
  for (;;) {
    const scan = await getScan(current)
    if (!scan) return undefined
    if (scan.outcome === 'error') return scan.scanned_at
    seen.add(current)
    const next = scan.redirected_to
    if (!next || seen.has(next) || shouldSkipDomain(next)) return undefined
    current = next
  }
}

/**
 * Replies to a trigger immediately when the stored scan, and the scan of every domain it
 * redirects through, is within `replyFreshnessMs`. Returns true when the reply has been
 * sent, either now or on an earlier delivery.
 */
export async function tryImmediateReply(target: ReplyTarget, domain: string, authorDid: string, now: number): Promise<boolean> {
  const destination = await freshDestination(domain, now)
  if (!destination) return false
  if (await hasReplied(target.postUri, domain)) return true
  await recordReplyRequest({
    postUri: target.postUri,
    postCid: target.postCid,
    rootUri: target.rootUri,
    rootCid: target.rootCid,
    authorDid,
    domain,
  })
  if (!(await claimReply(target.postUri, domain))) return hasReplied(target.postUri, domain)
  return sendClaimedReply(target, domain, destination.domain, destination.scan, ' (cached scan)')
}

async function sendClaimedReply(target: ReplyTarget, requested: string, domain: string, scan: ScanRow | null, note = ''): Promise<boolean> {
  let sent = false
  try {
    sent = await replyWithScan(target, domain, scan, requested === domain ? undefined : requested)
  }
  catch (err) {
    log.error(`[bluesky-reply] reply to ${target.postUri} for ${requested} failed:`, (err as Error).message)
  }
  if (!sent) {
    await releaseReplyClaim(target.postUri, requested)
    return false
  }
  await recordCompletion(`[bluesky-reply] reply to ${target.postUri} for ${requested}`, () => markReplySent(target.postUri, requested))
  log.success(`[bluesky-reply] replied to ${target.postUri} for ${requested}${note}`)
  return true
}
