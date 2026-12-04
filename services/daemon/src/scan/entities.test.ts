import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeEntities } from './entities.ts'

test('decodes the named entities that appear in page metadata', () => {
  assert.equal(decodeEntities('Nieuws, Video &amp; Achtergronden'), 'Nieuws, Video & Achtergronden')
  assert.equal(decodeEntities('&lt;p&gt; &quot;quoted&quot; &apos;apostrophe&apos;'), '<p> "quoted" \'apostrophe\'')
  assert.equal(decodeEntities('a&nbsp;b'), 'a\u00A0b')
  assert.equal(decodeEntities('&hellip; &ndash; &mdash; &rsquo; &lsquo; &ldquo; &rdquo;'), '\u2026 \u2013 \u2014 \u2019 \u2018 \u201C \u201D')
})

test('decodes decimal and hex numeric references', () => {
  assert.equal(decodeEntities('caf&#233;'), 'caf\u00E9')
  assert.equal(decodeEntities('caf&#xE9;'), 'caf\u00E9')
  assert.equal(decodeEntities('&#x1F600;'), '\u{1F600}')
})

test('decodes in a single pass', () => {
  assert.equal(decodeEntities('&amp;lt;script&amp;gt;'), '&lt;script&gt;')
})

test('leaves unknown or invalid references untouched', () => {
  assert.equal(decodeEntities('&unknownentity;'), '&unknownentity;')
  assert.equal(decodeEntities('&constructor; &toString; &hasOwnProperty;'), '&constructor; &toString; &hasOwnProperty;')
  assert.equal(decodeEntities('&amp without a semicolon'), '&amp without a semicolon')
  assert.equal(decodeEntities('&#xZZ;'), '&#xZZ;')
  assert.equal(decodeEntities('&#0;'), '&#0;')
  assert.equal(decodeEntities('&#xD800;'), '&#xD800;')
  assert.equal(decodeEntities('&#x110000;'), '&#x110000;')
})

test('returns text without an ampersand unchanged', () => {
  assert.equal(decodeEntities('Just a title'), 'Just a title')
  assert.equal(decodeEntities(''), '')
})
