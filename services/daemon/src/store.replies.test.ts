import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDb } from './db/test-db.ts'
import type { Db } from './db/client.ts'

/**
 * `store.ts` talks to whichever `Db` was installed with `setDb`, so the whole file shares
 * one migrated in-memory Postgres. Each test below picks a unique `(post_uri, domain)`
 * pair so the shared database doesn't cause cross-test interference.
 */
let store: typeof import('./store.ts')
let db: Db

before(async () => {
  db = await createTestDb()
  store = await import('./store.ts')
  store.setDb(db)
})

after(async () => {
  await db.close()
})

function makePost(suffix: string) {
  const uri = `at://did:plc:user/app.bsky.feed.post/${suffix}`
  return {
    postUri: uri,
    postCid: `bafy-${suffix}`,
    rootUri: uri,
    rootCid: `bafy-${suffix}`,
    authorDid: 'did:plc:user',
  }
}

test('recordReplyRequest is idempotent on (post_uri, domain)', async () => {
  const post = makePost('idem')
  const domain = 'idem.example'
  await store.recordReplyRequest({ ...post, domain })
  await store.recordReplyRequest({ ...post, domain })
  const pending = await store.pendingRepliesForDomain(domain)
  assert.equal(pending.length, 1)
  assert.equal(pending[0]!.post_uri, post.postUri)
  assert.equal(pending[0]!.replied_at, null)
})

test('pendingRepliesForDomain only returns un-replied rows; markReplySent flips it', async () => {
  const post = makePost('mark')
  const domain = 'mark.example'
  await store.recordReplyRequest({ ...post, domain })
  assert.equal((await store.pendingRepliesForDomain(domain)).length, 1)
  await store.markReplySent(post.postUri, domain)
  assert.equal((await store.pendingRepliesForDomain(domain)).length, 0)
  assert.equal(await store.hasReplied(post.postUri, domain), true)
})

test('hasReplied is scoped per (post_uri, domain) pair', async () => {
  const post = makePost('scope')
  await store.recordReplyRequest({ ...post, domain: 'scope-a.example' })
  await store.recordReplyRequest({ ...post, domain: 'scope-b.example' })
  await store.markReplySent(post.postUri, 'scope-a.example')
  assert.equal(await store.hasReplied(post.postUri, 'scope-a.example'), true)
  assert.equal(await store.hasReplied(post.postUri, 'scope-b.example'), false)
  assert.equal((await store.pendingRepliesForDomain('scope-b.example')).length, 1)
})

test('different posts requesting the same domain stay independent', async () => {
  const a = makePost('multi-a')
  const b = makePost('multi-b')
  const domain = 'multi.example'
  await store.recordReplyRequest({ ...a, domain })
  await store.recordReplyRequest({ ...b, domain })
  const pending = await store.pendingRepliesForDomain(domain)
  assert.equal(pending.length, 2)
})

test('a reply claim is exclusive until it is released or goes stale', async () => {
  const post = makePost('claim')
  const domain = 'claim.example'
  const now = 1_700_000_000_000
  assert.equal(await store.claimReply(post.postUri, domain, now), false)
  await store.recordReplyRequest({ ...post, domain })

  assert.equal(await store.claimReply(post.postUri, domain, now), true)
  assert.equal(await store.claimReply(post.postUri, domain, now + 1000), false)
  await store.releaseReplyClaim(post.postUri, domain)
  assert.equal(await store.claimReply(post.postUri, domain, now + 2000), true)
  assert.equal(await store.claimReply(post.postUri, domain, now + 2000 + store.REPLY_CLAIM_STALE_MS + 1), true)

  await store.markReplySent(post.postUri, domain)
  await store.releaseReplyClaim(post.postUri, domain)
  assert.equal(await store.claimReply(post.postUri, domain, now + 10 * store.REPLY_CLAIM_STALE_MS), false)
})
