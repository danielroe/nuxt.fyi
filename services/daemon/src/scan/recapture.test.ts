import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.SCANNER_URL = 'http://127.0.0.1:9'
process.env.SCANNER_TOKEN = 'test-token'
const { recaptureImage } = await import('./index.ts')

const VISION = { model: 'gemini-test', safety: 'safe', capture: 'ok', category: 'docs', altText: 'Docs page' }

test('recaptureImage hands the scanner vision result back', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith('http://127.0.0.1:9')) {
      return Response.json({
        imageKey: '/k/shot.jpg',
        imageUrl: 'https://ik.example/k/shot.jpg',
        width: 1280,
        height: 800,
        bytes: 1234,
        capturedAt: 1234,
        nsfw: { label: 'safe', score: null, categories: { model: 'gemini-test' } },
        vision: VISION,
        error: null,
      })
    }
    return new Response('<html><head><title>Recaptured</title></head><body>hello</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })
  }) as typeof fetch

  try {
    const outcome = await recaptureImage('example.com')
    assert.deepEqual(outcome.vision, VISION)
    assert.equal(outcome.screenshotKey, '/k/shot.jpg')
    assert.equal(outcome.nsfwLabel, 'safe')
    assert.equal(outcome.title, 'Recaptured')
  }
  finally {
    globalThis.fetch = originalFetch
  }
})
