import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { scanHtml } from './html.ts'
import { BROWSER_UA, POLITE_UA } from './fetch-profile.ts'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

interface Call { ua: string }

/** Stubs global fetch, recording the user-agent of each call. */
function stubFetch(handler: (ua: string) => Response): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const ua = new Headers(init?.headers).get('user-agent') ?? ''
    calls.push({ ua })
    return handler(ua)
  }) as typeof fetch
  return calls
}

const NUXT_PAGE = `<html><head><meta name="generator" content="Nuxt 3.15.0"></head>
  <body><div id="__nuxt"></div><script id="__NUXT_DATA__">[]</script></body></html>`

/** A 200 response whose `url` is the requested page, as a followed fetch would report. */
function pageResponse(html: string, url = 'https://example.com/'): Response {
  const res = new Response(html, { status: 200 })
  Object.defineProperty(res, 'url', { value: url })
  return res
}

const ENCODED_META_PAGE = `<html><head>
  <title>Fallback &amp; page</title>
  <meta property="og:title" content="Nieuws, Video &amp; Achtergronden uit de stad Utrecht">
  <meta property="og:description" content="Caf&#233;s, cr&#xE8;me br&#251;l&#233;e &amp; more &hellip;">
  <meta property="og:image" content="https://cdn.example/og.png?w=1200&amp;h=630">
</head><body></body></html>`

test('uses the polite profile and does not retry when the first pass is fine', async () => {
  const calls = stubFetch(() => new Response(NUXT_PAGE, { status: 200 }))
  const result = await scanHtml('https://example.com/')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.ua, POLITE_UA)
  assert.equal(result.profile, 'polite')
  assert.equal(result.detection.isNuxt, true)
})

test('retries as a browser when the polite pass is challenged', async () => {
  const calls = stubFetch(ua => ua === POLITE_UA
    ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
    : new Response(NUXT_PAGE, { status: 200 }))

  const result = await scanHtml('https://example.com/')
  assert.deepEqual(calls.map(c => c.ua), [POLITE_UA, BROWSER_UA])
  assert.equal(result.profile, 'browser')
  assert.equal(result.blockSignal, null)
  assert.equal(result.detection.isNuxt, true)
  assert.equal(result.detection.nuxtVersion, '3.15.0')
})

test('decodes entities in the title, description and og:image URL', async () => {
  stubFetch(() => pageResponse(ENCODED_META_PAGE))
  const result = await scanHtml('https://example.com/')

  assert.equal(result.title, 'Nieuws, Video & Achtergronden uit de stad Utrecht')
  assert.equal(result.description, 'Caf\u00E9s, cr\u00E8me br\u00FBl\u00E9e & more \u2026')
  assert.equal(result.ogImage, 'https://cdn.example/og.png?w=1200&h=630')
})

test('decodes entities in the <title> fallback', async () => {
  stubFetch(() => pageResponse('<html><head><title>Fish &amp; Chips &mdash; Home</title></head></html>'))
  const result = await scanHtml('https://example.com/')

  assert.equal(result.title, 'Fish & Chips \u2014 Home')
})

test('leaves unknown entities in a title as they are', async () => {
  stubFetch(() => pageResponse('<html><head><title>Rock &roll; &amp; Roll</title></head></html>'))
  const result = await scanHtml('https://example.com/')

  assert.equal(result.title, 'Rock &roll; & Roll')
})

test('keeps the browser-pass block signal when both passes are refused', async () => {
  const calls = stubFetch(() => new Response('<title>Just a moment...</title>', {
    status: 403,
    headers: { 'cf-mitigated': 'challenge' },
  }))

  const result = await scanHtml('https://example.com/')
  assert.equal(calls.length, 2)
  assert.equal(result.profile, 'browser')
  assert.equal(result.blockSignal, 'cloudflare-challenge')
})

test('keeps quotes of the other kind inside meta content values', async () => {
  stubFetch(() => new Response(`<html><head>
    <meta property="og:title" content='The "Dons" Hub'>
    <meta name="description" content="Children's football club">
  </head><body></body></html>`, { status: 200 }))
  const result = await scanHtml('https://example.com/')
  assert.equal(result.title, 'The "Dons" Hub')
  assert.equal(result.description, 'Children\'s football club')
})

test('reads meta content written before the property attribute', async () => {
  stubFetch(() => new Response(`<meta content="Children's football club" name="description">`, { status: 200 }))
  const result = await scanHtml('https://example.com/')
  assert.equal(result.description, 'Children\'s football club')
})

test('extracts meta and title across malformed prefixes, Turkish case-folding, quoted angle brackets, and unquoted URLs', async () => {
  const html = [
    '<title '.repeat(5_000),
    '<meta '.repeat(5_000),
    '<title>İİİ İstanbul</title >',
    '<meta property="og:title" content="1 < 2 > 0">',
    `<meta ${'property="og:image" '.repeat(4_000)} content=https://example.com/cover/>`,
  ].join('')
  stubFetch(() => {
    const res = new Response(html, { status: 200 })
    Object.defineProperty(res, 'url', { value: 'https://example.com/' })
    return res
  })
  const result = await scanHtml('https://example.com/')
  assert.equal(result.title, '1 < 2 > 0')
  assert.equal(result.ogImage, 'https://example.com/cover/')

  stubFetch(() => new Response('<title>İİİ İstanbul</title >', { status: 200 }))
  assert.equal((await scanHtml('https://example.com/')).title, 'İİİ İstanbul')
})
