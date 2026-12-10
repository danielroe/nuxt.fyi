import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readResponseBytes } from './read-bytes.ts'

test('readResponseBytes returns exact bytes up to maxBytes', async () => {
  const body = new Uint8Array([1, 2, 3, 4, 5])
  const res = new Response(body, { status: 200 })
  assert.deepEqual(await readResponseBytes(res, 5), body)
})

test('readResponseBytes short-circuits when content-length exceeds maxBytes', async () => {
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      controller.enqueue(new Uint8Array(100))
    },
  })
  const res = new Response(stream, { status: 200, headers: { 'content-length': '1000' } })
  assert.equal(await readResponseBytes(res, 50), null)
  assert.equal(pulls, 0)
})

test('readResponseBytes cancels a streaming body once it exceeds maxBytes', async () => {
  let pulls = 0
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      if (pulls > 10) {
        controller.close()
        return
      }
      controller.enqueue(new Uint8Array(40))
    },
    cancel() {
      cancelled = true
    },
  })
  const res = new Response(stream, { status: 200 })
  assert.equal(await readResponseBytes(res, 100), null)
  assert.equal(cancelled, true)
  assert.ok(pulls <= 4)
})

test('readResponseBytes ignores wire content-length when content-encoding is set', async () => {
  const body = new Uint8Array([1, 2, 3, 4, 5])
  const res = new Response(body, {
    status: 200,
    headers: { 'content-encoding': 'gzip', 'content-length': '9999' },
  })
  assert.deepEqual(await readResponseBytes(res, 5), body)
})
