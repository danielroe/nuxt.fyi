import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAuthorised, scannerToken } from './auth.ts'

test('a token with a trailing newline in the env still matches the bearer header', () => {
  process.env.SCANNER_TOKEN = 's3cret\n'
  assert.equal(isAuthorised('Bearer s3cret', scannerToken()), true)
})

test('rejects a wrong or missing header, and everything when the token is unset', () => {
  process.env.SCANNER_TOKEN = 's3cret'
  assert.equal(isAuthorised('Bearer nope', scannerToken()), false)
  assert.equal(isAuthorised(null, scannerToken()), false)
  process.env.SCANNER_TOKEN = ' \n'
  assert.equal(isAuthorised('Bearer ', scannerToken()), false)
  delete process.env.SCANNER_TOKEN
  assert.equal(isAuthorised('Bearer ', scannerToken()), false)
})
