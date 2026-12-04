import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.SCANNER_TOKEN = 's3cret\n'
const { config } = await import('./config.ts')

test('the scanner token is read without surrounding whitespace', () => {
  assert.equal(config.scanner.token, 's3cret')
})
