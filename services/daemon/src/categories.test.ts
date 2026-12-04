import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSiteCategory } from './categories.ts'

test('isSiteCategory accepts only known category slugs', () => {
  assert.equal(isSiteCategory('games'), true)
  assert.equal(isSiteCategory('real-estate'), true)
  assert.equal(isSiteCategory('other'), true)
  assert.equal(isSiteCategory('shop'), false)
  assert.equal(isSiteCategory('Games'), false)
  assert.equal(isSiteCategory(null), false)
  assert.equal(isSiteCategory(['games']), false)
})
