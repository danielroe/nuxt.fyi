import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePage } from './page.ts'

test('parsePage accepts safe positive integers and rejects invalid values', () => {
  assert.equal(parsePage(undefined), 1)
  assert.equal(parsePage(''), 1)
  assert.equal(parsePage('0'), 1)
  assert.equal(parsePage('-3'), 1)
  assert.equal(parsePage('1.5'), 1)
  assert.equal(parsePage('Infinity'), 1)
  assert.equal(parsePage('1e18'), 1)
  assert.equal(parsePage(String(Number.MAX_SAFE_INTEGER)), 1)
  assert.equal(parsePage('1'), 1)
  assert.equal(parsePage('42'), 42)
  assert.equal(parsePage('99999'), 99999)
})
