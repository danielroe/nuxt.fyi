import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fmtNumber } from './format.ts'

test('fmtNumber uses a fixed en-US locale regardless of runtime locale', () => {
  assert.equal(fmtNumber(null), '\u2014')
  const out = execFileSync(
    process.execPath,
    ['-e', `import { fmtNumber } from ${JSON.stringify(new URL('./format.ts', import.meta.url).href)}; console.log(fmtNumber(123456))`],
    { env: { ...process.env, LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' }, encoding: 'utf8' },
  ).trim()
  assert.equal(out, '123,456')
})
