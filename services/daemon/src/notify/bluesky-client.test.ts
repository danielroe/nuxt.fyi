import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { AtpAgent } from '@atproto/api'
import { uploadCardThumb } from './bluesky-client.ts'

const realFetch = globalThis.fetch

beforeEach(() => {
  globalThis.fetch = realFetch
})

after(() => {
  globalThis.fetch = realFetch
})

test('uploadCardThumb aborts an oversized stream early and falls back to the next source', async () => {
  let oversizedPulls = 0
  let oversizedCancelled = false
  let uploadedBytes = 0

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://huge.test/img.jpg') {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          oversizedPulls++
          if (oversizedPulls > 10) {
            controller.close()
            return
          }
          controller.enqueue(new Uint8Array(300_000))
        },
        cancel() {
          oversizedCancelled = true
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    }
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
  }) as typeof fetch

  const fakeAgent = {
    uploadBlob: async (buf: Uint8Array) => {
      uploadedBytes = buf.byteLength
      return { data: { blob: { cid: 'ok' } } }
    },
  } as unknown as AtpAgent

  const blob = await uploadCardThumb(
    fakeAgent,
    [
      { url: 'https://huge.test/img.jpg', label: 'huge' },
      { url: 'https://small.test/img.png', label: 'small' },
    ],
    'example.com',
  )

  assert.deepEqual(blob, { cid: 'ok' })
  assert.equal(oversizedCancelled, true)
  assert.ok(oversizedPulls <= 5)
  assert.equal(uploadedBytes, 3)
})

test('uploadCardThumb aborts a stalled response body within the timeout and tries the next source', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let bodyAborted = false
  let readyToTick!: () => void
  const readingStarted = new Promise<void>((resolve) => { readyToTick = resolve })

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://stalled.test/img.jpg') {
      const signal = init?.signal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => {
            bodyAborted = true
            controller.error(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
          readyToTick()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    }
    return new Response(new Uint8Array([7, 8]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
  }) as typeof fetch

  const fakeAgent = {
    uploadBlob: async () => ({ data: { blob: { cid: 'fallback' } } }),
  } as unknown as AtpAgent

  const pending = uploadCardThumb(
    fakeAgent,
    [
      { url: 'https://stalled.test/img.jpg', label: 'stalled' },
      { url: 'https://ok.test/img.jpg', label: 'ok' },
    ],
    'example.com',
  )
  await readingStarted
  t.mock.timers.tick(10_000)
  const blob = await pending
  assert.equal(bodyAborted, true)
  assert.deepEqual(blob, { cid: 'fallback' })
})
