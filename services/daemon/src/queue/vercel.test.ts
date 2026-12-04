import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

interface CapturedRequest {
  url: string
  headers: Headers
  body: string
}

const requests: CapturedRequest[] = []
const realFetch = globalThis.fetch
let failuresLeft = 0

function fakeToken(id: string): string {
  const payload = Buffer.from(JSON.stringify({ exp: 4_000_000_000, id })).toString('base64url')
  return `header.${payload}.signature`
}

beforeEach(() => {
  requests.length = 0
  failuresLeft = 0
  delete process.env.VERCEL_OIDC_TOKEN_FILE
  delete process.env.NODE_ENV
  process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test'
  process.env.VERCEL_OIDC_TOKEN = fakeToken('a')
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array),
    })
    if (failuresLeft > 0) {
      failuresLeft--
      return Response.json({ error: 'unavailable' }, { status: 503 })
    }
    return Response.json({ messageId: 'msg_1' })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

const { createVercelPublisher } = await import('./vercel.ts')

test('sends to the topic in iad1 with the payload, idempotency key and delay', async () => {
  const publish = createVercelPublisher()
  await publish.send('detect', { domain: 'nuxt.com', reason: 'firehose' }, {
    idempotencyKey: 'detect:nuxt.com:2026-12-04',
    delaySeconds: 42,
  })

  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request!.url, 'https://iad1.vercel-queue.com/api/v3/topic/detect')
  assert.equal(request!.headers.get('authorization'), `Bearer ${fakeToken('a')}`)
  assert.equal(request!.headers.get('vqs-idempotency-key'), 'detect:nuxt.com:2026-12-04')
  assert.equal(request!.headers.get('vqs-delay-seconds'), '42')
  assert.deepEqual(JSON.parse(request!.body), { domain: 'nuxt.com', reason: 'firehose' })
})

test('resolves a fresh OIDC token for every send', async () => {
  const publish = createVercelPublisher()
  await publish.send('notify', { domain: 'a.example' })

  process.env.VERCEL_OIDC_TOKEN = fakeToken('b')
  await publish.send('notify', { domain: 'b.example' })

  assert.equal(requests.length, 2)
  assert.equal(requests[0]!.headers.get('authorization'), `Bearer ${fakeToken('a')}`)
  assert.equal(requests[1]!.headers.get('authorization'), `Bearer ${fakeToken('b')}`)
})

test('honours a region override', async () => {
  const publish = createVercelPublisher({ region: 'sfo1' })
  await publish.send('reply', {
    postUri: 'at://did:plc:test/app.bsky.feed.post/abc',
    postCid: 'cid',
    rootUri: 'at://did:plc:test/app.bsky.feed.post/abc',
    rootCid: 'cid',
    authorDid: 'did:plc:test',
    domain: 'nuxt.com',
  })

  assert.equal(requests[0]!.url, 'https://sfo1.vercel-queue.com/api/v3/topic/reply')
})

test('retries a failed send with backoff before succeeding', async () => {
  const publish = createVercelPublisher({ retryDelaysMs: [1, 1, 1] })
  failuresLeft = 2
  await publish.send('notify', { domain: 'retry.example' })
  assert.equal(requests.length, 3)
})

test('gives up after three retries', async () => {
  const publish = createVercelPublisher({ retryDelaysMs: [1, 1, 1] })
  failuresLeft = 10
  await assert.rejects(publish.send('notify', { domain: 'down.example' }))
  assert.equal(requests.length, 4)
})
