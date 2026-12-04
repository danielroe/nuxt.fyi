import { config } from '../config.ts'
import { log } from '../log.ts'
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
 * Flush every pending reply for `domain` using the row's current scan state. Runs at the
 * end of both detect and capture so a request that arrived while the scan was in flight
 * gets its reply as soon as the result lands. Each row is claimed before posting, so
 * overlapping flushes send it once. Failures release the claim; a later flush retries it.
 */
export async function flushPendingReplies(domain: string): Promise<void> {
  const pending = await pendingRepliesForDomain(domain)
  if (pending.length === 0) return
  const scan = await getScan(domain) ?? null
  for (const row of pending) {
    try {
      if (!(await claimReply(row.post_uri, domain))) continue
      await sendClaimedReply(targetFromRow(row), domain, scan)
    }
    catch (err) {
      log.error(`[bluesky-reply] flush failed for ${domain} -> ${row.post_uri}:`, (err as Error).message)
    }
  }
}

/**
 * Replies to a trigger immediately when the stored scan is within `replyFreshnessMs`.
 * Returns true when the reply has been sent, either now or on an earlier delivery.
 */
export async function tryImmediateReply(target: ReplyTarget, domain: string, authorDid: string, now: number): Promise<boolean> {
  const scan = await getScan(domain)
  if (!scan) return false
  if (now - scan.scanned_at > config.replyFreshnessMs) return false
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
  return sendClaimedReply(target, domain, scan, ' (cached scan)')
}

async function sendClaimedReply(target: ReplyTarget, domain: string, scan: ScanRow | null, note = ''): Promise<boolean> {
  let sent = false
  try {
    sent = await replyWithScan(target, domain, scan)
  }
  catch (err) {
    log.error(`[bluesky-reply] reply to ${target.postUri} for ${domain} failed:`, (err as Error).message)
  }
  if (!sent) {
    await releaseReplyClaim(target.postUri, domain)
    return false
  }
  await recordCompletion(`[bluesky-reply] reply to ${target.postUri} for ${domain}`, () => markReplySent(target.postUri, domain))
  log.success(`[bluesky-reply] replied to ${target.postUri} for ${domain}${note}`)
  return true
}
