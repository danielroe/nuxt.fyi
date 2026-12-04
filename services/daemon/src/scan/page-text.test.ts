import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_PAGE_TEXT_LENGTH, pageTextFromHtml } from './page-text.ts'

test('reads the title, descriptions and visible body text', () => {
  const html = `<!doctype html><html><head>
    <title>Odense Boldklub &amp; venner</title>
    <meta name="description" content="Kampprogram og billetter">
    <meta property="og:title" content="OB">
    <meta property="og:description" content="Kampprogram og billetter">
    <style>.hero { color: red }</style>
  </head><body>
    <header><nav>Billetter Truppen</nav></header>
    <!-- comment -->
    <main><h1>Næste&nbsp;kamp</h1><p>Lørdag kl.&#160;15.00 &#x2014; Havnestadion</p></main>
    <script>window.__NUXT__ = { secret: true }</script>
    <script id="__NUXT_DATA__" type="application/json">["payload"]</script>
    <noscript>Enable JavaScript</noscript>
    <svg><text>icon</text></svg>
  </body></html>`
  assert.equal(pageTextFromHtml(html), [
    'Title: Odense Boldklub & venner',
    'Description: Kampprogram og billetter',
    'og:title: OB',
    'Body text: Billetter Truppen Næste kamp Lørdag kl. 15.00 \u2014 Havnestadion',
  ].join('\n'))
})

test('returns an empty string for a page with no text', () => {
  assert.equal(pageTextFromHtml('<html><body><div id="__nuxt"></div><script>1</script></body></html>'), '')
})

test('drops a script that runs to the end of a truncated response', () => {
  assert.equal(
    pageTextFromHtml('<body><p>Visible</p><script>window.payload = "example"'),
    'Body text: Visible',
  )
})

test('caps the result so a long body cannot exceed the limit', () => {
  const html = `<title>Long</title><body><p>${'word '.repeat(2000)}</p></body>`
  const text = pageTextFromHtml(html)
  assert.equal(text.length, MAX_PAGE_TEXT_LENGTH)
  assert.ok(text.startsWith('Title: Long\nBody text: word word'))
})

test('leaves unknown entities as they are', () => {
  assert.equal(pageTextFromHtml('<body>a &bogus; b &#0; c</body>'), 'Body text: a &bogus; b &#0; c')
})
