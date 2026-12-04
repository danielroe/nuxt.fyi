import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CURSOR_MAX_AGE_MS, CURSOR_REWIND_US, jetstreamUrl, resumableCursor } from './jetstream.ts'

const BASE = 'wss://jetstream2.us-east.bsky.network/subscribe'
const CURSOR = 1_760_000_000_000_000

test('live tail subscribes to posts with no cursor', () => {
  const url = new URL(jetstreamUrl(BASE, null))
  assert.equal(url.protocol, 'wss:')
  assert.equal(url.host, 'jetstream2.us-east.bsky.network')
  assert.equal(url.pathname, '/subscribe')
  assert.equal(url.searchParams.get('wantedCollections'), 'app.bsky.feed.post')
  assert.equal(url.searchParams.get('cursor'), null)
})

test('a saved cursor resumes with a five second rewind', () => {
  const url = new URL(jetstreamUrl(BASE, CURSOR))
  assert.equal(url.searchParams.get('cursor'), String(CURSOR - CURSOR_REWIND_US))
})

test('the rewind never produces a negative cursor', () => {
  const url = new URL(jetstreamUrl(BASE, 1_000))
  assert.equal(url.searchParams.get('cursor'), '0')
})

test('other query parameters on the base URL are preserved', () => {
  const url = new URL(jetstreamUrl(`${BASE}?compress=true`, CURSOR))
  assert.equal(url.searchParams.get('compress'), 'true')
  assert.equal(url.searchParams.get('cursor'), String(CURSOR - CURSOR_REWIND_US))
})

test('a missing stored cursor resumes at the live tail', () => {
  assert.equal(resumableCursor(null), null)
})

test('a corrupt stored cursor resumes at the live tail', () => {
  assert.equal(resumableCursor('not-a-number'), null)
  assert.equal(resumableCursor('0'), null)
})

test('a stored cursor younger than a day is reused', () => {
  const now = CURSOR / 1000
  assert.equal(resumableCursor(String(CURSOR), now), CURSOR)
})

test('a stored cursor older than a day is ignored', () => {
  const now = CURSOR / 1000 + CURSOR_MAX_AGE_MS + 1
  assert.equal(resumableCursor(String(CURSOR), now), null)
})
