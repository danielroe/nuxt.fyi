import { log } from '../log.ts'
import { shouldSkipDomain } from '../domains.ts'
import { hasReplied, recordReplyRequest } from '../store.ts'
import { idempotencyKey } from './keys.ts'
import { errorRetryTimestamp, tryImmediateReply } from './replies.ts'
import type { Messages, PipelineDeps } from './types.ts'

/**
 * Responds to an @-mention from the stored scan when it is fresh enough. Otherwise it
 * records the request and publishes detection, and the post-scan flush sends the reply.
 */
export async function handleReply(message: Messages['reply'], deps: PipelineDeps): Promise<void> {
  const { domain } = message
  const now = deps.now?.() ?? Date.now()
  if (await hasReplied(message.postUri, domain)) return

  const target = {
    postUri: message.postUri,
    postCid: message.postCid,
    rootUri: message.rootUri,
    rootCid: message.rootCid,
  }
  try {
    if (await tryImmediateReply(target, domain, message.authorDid, now)) return
  }
  catch (err) {
    log.error(`[reply] immediate reply failed for ${domain}:`, (err as Error).message)
  }

  await recordReplyRequest({
    postUri: message.postUri,
    postCid: message.postCid,
    rootUri: message.rootUri,
    rootCid: message.rootCid,
    authorDid: message.authorDid,
    domain,
  })
  if (shouldSkipDomain(domain)) return

  const retryOf = await errorRetryTimestamp(domain)
  const detect: Messages['detect'] = { domain, reason: 'reply' }
  await deps.publish.send('detect', detect, { idempotencyKey: idempotencyKey('detect', detect, now, retryOf) })
}
