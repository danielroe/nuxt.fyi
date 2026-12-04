import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FinishReason } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import {
  analyseImageDetailed,
  legacyNsfw,
  normaliseAltText,
  normalisePageText,
  normaliseVision,
  SITE_CATEGORIES,
  type RawVisionOutput,
  type VisionContext,
  type VisionResult,
} from './vision.ts'
import { MAX_PAGE_TEXT_LENGTH } from './page-text.ts'
import { SITE_CATEGORIES as STORED_SITE_CATEGORIES } from '../../daemon/src/categories.ts'

const CONTEXT: VisionContext = { url: 'https://example.com/pricing', domain: 'example.com', kind: 'screenshot' }
const IMAGE = new Uint8Array([0xff, 0xd8, 0xff])

const validOutput: RawVisionOutput = {
  safety: 'safe',
  capture: 'ok',
  category: 'saas',
  altText: 'A pricing page with three plan cards.',
}

const usage = {
  inputTokens: { total: 1200, noCache: 1200, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 64, text: 64, reasoning: undefined },
}

function mockModel(text: string, finishReason: FinishReason = 'stop') {
  return new MockLanguageModelV4({
    modelId: 'test/mock-vision',
    doGenerate: async () => ({
      content: text ? [{ type: 'text' as const, text }] : [],
      finishReason: { unified: finishReason, raw: undefined },
      usage,
      warnings: [],
    }),
  })
}

test('normaliseVision keeps an in-range result and records the model', () => {
  const result = normaliseVision({ ...validOutput, altText: '  A pricing  page\nwith plans. ' }, 'test/model')
  assert.deepEqual(result, {
    model: 'test/model',
    safety: 'safe',
    capture: 'ok',
    category: 'saas',
    altText: 'A pricing page with plans.',
  })
})

test('normaliseVision rejects values outside the enums', () => {
  assert.equal(normaliseVision({ ...validOutput, safety: 'maybe' }, 'test/model'), null)
  assert.equal(normaliseVision({ ...validOutput, capture: 'paywall' }, 'test/model'), null)
  assert.equal(normaliseVision({ ...validOutput, category: 'shop' }, 'test/model'), null)
})

test('the scanner and the daemon share one list of site categories', () => {
  assert.deepEqual([...SITE_CATEGORIES], [...STORED_SITE_CATEGORIES])
})

test('the system prompt describes every site category', async () => {
  const model = mockModel(JSON.stringify(validOutput))
  await analyseImageDetailed(model, IMAGE, 'image/jpeg', CONTEXT)
  const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
  for (const category of SITE_CATEGORIES) {
    assert.match(prompt, new RegExp(`- ${category}: `), category)
  }
})

test('normaliseAltText collapses whitespace and strips control characters', () => {
  assert.equal(
    normaliseAltText('  A\u0000 hero\u0007 image\n\nwith   text\tand a trailing space '),
    'A hero image with text and a trailing space',
  )
})

test('normaliseAltText caps the result at 300 characters', () => {
  const long = 'word '.repeat(100)
  const result = normaliseAltText(long)
  assert.ok(result.length <= 300)
  assert.equal(result.startsWith('word word'), true)
  assert.equal(result.endsWith(' '), false)
})

test('normaliseAltText strips screenshot and open graph framing', () => {
  assert.equal(
    normaliseAltText('Screenshot of a pricing page with three plan cards.'),
    'A pricing page with three plan cards.',
  )
  assert.equal(normaliseAltText('Open Graph image for a dark landing page.'), 'A dark landing page.')
  assert.equal(normaliseAltText('A web page showing a logo and a Watch now button.'), 'A logo and a Watch now button.')
  assert.equal(normaliseAltText('This is a screenshot of a blog post.'), 'A blog post.')
  assert.equal(normaliseAltText('Screenshot: a 404 page.'), 'A 404 page.')
})

test('normaliseAltText capitalises the sentence a stripped prefix leaves behind', () => {
  assert.equal(normaliseAltText('Screenshot of a logo on a black background.'), 'A logo on a black background.')
  assert.equal(normaliseAltText('Screenshot with a cookie banner.'), 'A cookie banner.')
  assert.equal(normaliseAltText('A photo fills the hero section.'), 'A photo fills the hero section.')
  assert.equal(normaliseAltText('A photo with a torn corner lies on a desk.'), 'A photo with a torn corner lies on a desk.')
  assert.equal(normaliseAltText('Image gallery with a three-column grid.'), 'Image gallery with a three-column grid.')
  assert.equal(normaliseAltText('Image showing a red button.'), 'A red button.')
  assert.equal(normaliseAltText('Page could not be found'), 'Page could not be found')
  assert.equal(normaliseAltText(''), '')
})

test('normalisePageText collapses whitespace, strips control characters and caps the length', () => {
  assert.equal(normalisePageText('  Title: A\u0000 page\nBody  text '), 'Title: A page Body text')
  const long = normalisePageText('a'.repeat(MAX_PAGE_TEXT_LENGTH + 500))
  assert.equal(long.length, MAX_PAGE_TEXT_LENGTH)
})

test('legacyNsfw derives the flat nsfw field from a vision result', () => {
  const vision: VisionResult = {
    model: 'test/mock-vision',
    safety: 'suggestive',
    capture: 'overlay',
    category: 'blog',
    altText: 'A blog post behind a newsletter modal.',
  }
  assert.deepEqual(legacyNsfw(vision), {
    label: 'suggestive',
    score: null,
    categories: { model: 'test/mock-vision' },
  })
  assert.equal(legacyNsfw(null), null)
})

test('analyseImageDetailed normalises the alt text it returns', async () => {
  const raw = { ...validOutput, altText: '  A\u0000 pricing  page\nwith three plan cards. ' }
  const analysis = await analyseImageDetailed(mockModel(JSON.stringify(raw)), IMAGE, 'image/jpeg', CONTEXT)
  assert.deepEqual(analysis.result, { model: 'test/mock-vision', ...validOutput })
  assert.equal(analysis.finishReason, 'stop')
  assert.equal(analysis.usage?.inputTokens, 1200)
})

test('analyseImageDetailed returns null for a finish reason it cannot use', async () => {
  const analysis = await analyseImageDetailed(
    mockModel(JSON.stringify(validOutput), 'length'),
    IMAGE,
    'image/jpeg',
    CONTEXT,
  )
  assert.equal(analysis.result, null)
  assert.equal(analysis.finishReason, 'length')
})

test('analyseImageDetailed describes the image kind and forwards its media type', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const model = mockModel(JSON.stringify(validOutput))
  await analyseImageDetailed(model, png, 'image/png', { ...CONTEXT, kind: 'og-image' })
  const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
  assert.match(prompt, /og:image that page declares/)
  assert.match(prompt, /"mediaType":"image\/png"/)
})

test('analyseImageDetailed delimits page text in the user message', async () => {
  const model = mockModel(JSON.stringify(validOutput))
  await analyseImageDetailed(model, IMAGE, 'image/jpeg', {
    ...CONTEXT,
    pageText: 'Title: Midnight Velvet\nBody text: Are you 18 or older? Enter Leave',
  })
  const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
  assert.match(prompt, /<<<PAGE TEXT/)
  assert.match(prompt, /Are you 18 or older\? Enter Leave/)
  assert.match(prompt, /PAGE TEXT>>>/)
})

test('analyseImageDetailed caps the page text it sends', async () => {
  const model = mockModel(JSON.stringify(validOutput))
  await analyseImageDetailed(model, IMAGE, 'image/jpeg', {
    ...CONTEXT,
    pageText: `${'a'.repeat(MAX_PAGE_TEXT_LENGTH)}SENTINEL`,
  })
  const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
  assert.equal(prompt.includes(`${'a'.repeat(MAX_PAGE_TEXT_LENGTH)}\\nPAGE TEXT>>>`), true)
  assert.doesNotMatch(prompt, /SENTINEL/)
})

test('analyseImageDetailed omits the page text block when there is none', async () => {
  const model = mockModel(JSON.stringify(validOutput))
  await analyseImageDetailed(model, IMAGE, 'image/jpeg', CONTEXT)
  await analyseImageDetailed(model, IMAGE, 'image/jpeg', { ...CONTEXT, pageText: '  \n\u0000\t ' })
  const prompt = JSON.stringify(model.doGenerateCalls.map(call => call.prompt))
  assert.doesNotMatch(prompt, /<<<PAGE TEXT/)
})

test('analyseImageDetailed maps a content filter refusal to an nsfw result', async () => {
  const analysis = await analyseImageDetailed(mockModel('', 'content-filter'), IMAGE, 'image/jpeg', CONTEXT)
  assert.deepEqual(analysis.result, {
    model: 'test/mock-vision',
    safety: 'nsfw',
    capture: 'ok',
    category: 'other',
    altText: '',
  })
})

test('analyseImageDetailed maps a content filter refusal even when text came back', async () => {
  const analysis = await analyseImageDetailed(
    mockModel(JSON.stringify(validOutput), 'content-filter'),
    IMAGE,
    'image/jpeg',
    CONTEXT,
  )
  assert.equal(analysis.result?.safety, 'nsfw')
  assert.equal(analysis.finishReason, 'content-filter')
})

test('analyseImageDetailed returns null when the output fails validation', async () => {
  const analysis = await analyseImageDetailed(
    mockModel(JSON.stringify({ ...validOutput, safety: 'probably fine' })),
    IMAGE,
    'image/jpeg',
    CONTEXT,
  )
  assert.equal(analysis.result, null)
})

test('analyseImageDetailed returns null when the output is not JSON', async () => {
  const analysis = await analyseImageDetailed(mockModel('This page is a SaaS pricing page.'), IMAGE, 'image/jpeg', CONTEXT)
  assert.equal(analysis.result, null)
})

test('analyseImageDetailed returns null when the provider call throws', async () => {
  const model = new MockLanguageModelV4({
    modelId: 'test/mock-vision',
    doGenerate: async () => {
      throw new Error('socket hang up')
    },
  })
  const analysis = await analyseImageDetailed(model, IMAGE, 'image/jpeg', CONTEXT)
  assert.equal(analysis.result, null)
})
