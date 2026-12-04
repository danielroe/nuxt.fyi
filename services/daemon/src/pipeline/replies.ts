import { config } from '../config.ts'
import { log } from '../log.ts'
import { replyWithScan, targetFromRow, type ReplyTarget } from '../notify/bluesky-reply.ts'
import { getScan, hasReplied, markReplySent, pendingRepliesForDomain, recordReplyRequest } from '../store.ts'

/**
 * Flush every pending reply for `domain` using the row's current scan state. Runs at the
 * end of both detect and capture so a request that arrived while the scan was in flight
 * gets its reply as soon as the result lands. Failures leave the row pending; a later
 * flush retries it.
 */
export async function flushPendingReplies(domain: string): Promise<void> {
  const pending = await pendingRepliesForDomain(domain)
  if (pending.length === 0) return
  const scan = await getScan(domain) ?? null
  for (const row of pending) {
    try {
      const ok = await replyWithScan(targetFromRow(row), domain, scan)
      if (ok) {
        await markReplySent(row.post_uri, domain)
        log.success(`[bluesky-reply] replied to ${row.post_uri} for ${domain}`)
      }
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
  const ok = await replyWithScan(target, domain, scan)
  if (!ok) return false
  await recordReplyRequest({
    postUri: target.postUri,
    postCid: target.postCid,
    rootUri: target.rootUri,
    rootCid: target.rootCid,
    authorDid,
    domain,
  })
  await markReplySent(target.postUri, domain)
  log.success(`[bluesky-reply] replied to ${target.postUri} for ${domain} (cached scan)`)
  return true
}
