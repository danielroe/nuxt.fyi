import { test } from 'node:test'
import assert from 'node:assert/strict'
import { envSecret, isBearerAuthorised } from './auth.ts'

test('accepts the exact bearer header', () => {
  assert.equal(isBearerAuthorised('Bearer s3cret', 's3cret'), true)
})

test('rejects a missing, wrong or differently-shaped header', () => {
  assert.equal(isBearerAuthorised(null, 's3cret'), false)
  assert.equal(isBearerAuthorised(undefined, 's3cret'), false)
  assert.equal(isBearerAuthorised('', 's3cret'), false)
  assert.equal(isBearerAuthorised('Bearer wrong!', 's3cret'), false)
  assert.equal(isBearerAuthorised('bearer s3cret', 's3cret'), false)
  assert.equal(isBearerAuthorised('s3cret', 's3cret'), false)
  assert.equal(isBearerAuthorised('Bearer s3cret ', 's3cret'), false)
})

test('rejects everything when the secret is unset', () => {
  assert.equal(isBearerAuthorised('Bearer ', ''), false)
  assert.equal(isBearerAuthorised('Bearer undefined', undefined), false)
  assert.equal(isBearerAuthorised('Bearer ', undefined), false)
})

test('secrets read from the env ignore surrounding whitespace', () => {
  process.env.CRON_SECRET = 's3cret\n'
  assert.equal(isBearerAuthorised('Bearer s3cret', envSecret('CRON_SECRET')), true)
  delete process.env.CRON_SECRET
  assert.equal(envSecret('CRON_SECRET'), '')
})
