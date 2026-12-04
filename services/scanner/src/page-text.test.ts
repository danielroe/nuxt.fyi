import assert from 'node:assert/strict'
import { test } from 'node:test'
import { composePageText, extractPageText, MAX_PAGE_TEXT_LENGTH, type PageTextSource } from './page-text.ts'

const EMPTY = { title: '', description: '', ogTitle: '', ogDescription: '', body: '' }

interface DomFields {
  title: string
  description?: string
  ogTitle?: string
  ogDescription?: string
  body?: string
}

function fakePage(fields: DomFields): PageTextSource {
  return {
    evaluate: async <T>(fn: () => T): Promise<T> => {
      const metas: Record<string, string> = {
        'meta[name="description"]': fields.description ?? '',
        'meta[property="og:title"]': fields.ogTitle ?? '',
        'meta[property="og:description"]': fields.ogDescription ?? '',
      }
      const scope = globalThis as unknown as { document?: unknown }
      const previous = scope.document
      scope.document = {
        title: fields.title,
        querySelector: (selector: string) => (metas[selector] ? { content: metas[selector] } : null),
        body: fields.body === undefined ? null : { innerText: fields.body },
      }
      try {
        return fn()
      }
      finally {
        scope.document = previous
      }
    },
  }
}

test('composePageText labels each field and drops duplicates', () => {
  const text = composePageText({
    title: 'Adult video hub',
    description: 'Watch free HD videos.',
    ogTitle: 'Adult video hub',
    ogDescription: 'Full scenes and live cam shows.',
    body: 'Are you 18 or   older?\nEnter Leave',
  })
  assert.equal(text, [
    'Title: Adult video hub',
    'Description: Watch free HD videos.',
    'og:description: Full scenes and live cam shows.',
    'Body text: Are you 18 or older? Enter Leave',
  ].join('\n'))
  assert.equal(composePageText({ ...EMPTY, ogTitle: 'Only an og:title' }), 'og:title: Only an og:title')
})

test('composePageText returns an empty string when nothing was read', () => {
  assert.equal(composePageText(EMPTY), '')
})

test('composePageText caps the result at the page text limit', () => {
  const text = composePageText({ ...EMPTY, body: 'word '.repeat(2000) })
  assert.equal(text.length, MAX_PAGE_TEXT_LENGTH)
  assert.equal(text.startsWith('Body text: word word'), true)
})

test('composePageText keeps the metadata when the body text is long', () => {
  const text = composePageText({
    ...EMPTY,
    title: 'Sexual health basics',
    description: 'Contraception, testing and consent.',
    body: 'word '.repeat(2000),
  })
  assert.equal(text.startsWith('Title: Sexual health basics\nDescription: Contraception, testing and consent.\nBody text:'), true)
})

test('extractPageText returns empty text when the page cannot be read', async () => {
  const page: PageTextSource = {
    evaluate: async <T>(_fn: () => T): Promise<T> => {
      throw new Error('Target closed')
    },
  }
  assert.equal(await extractPageText(page), '')
})

test('extractPageText reads the title, meta tags and body text from the page', async () => {
  const page = fakePage({
    title: 'Midnight Velvet',
    description: 'Adults only.',
    ogTitle: 'Midnight Velvet — adults only',
    ogDescription: 'Enter if you are 18 or older.',
    body: 'Are you 18 or older? Enter Leave',
  })
  assert.equal(await extractPageText(page), [
    'Title: Midnight Velvet',
    'Description: Adults only.',
    'og:title: Midnight Velvet — adults only',
    'og:description: Enter if you are 18 or older.',
    'Body text: Are you 18 or older? Enter Leave',
  ].join('\n'))
})

test('extractPageText tolerates a page with no meta tags or body text', async () => {
  assert.equal(await extractPageText(fakePage({ title: 'Blank' })), 'Title: Blank')
})
