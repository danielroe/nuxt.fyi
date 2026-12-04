import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

interface Rewrite { source: string, destination: { service: string } }

const vercel = JSON.parse(readFileSync(new URL('../../../vercel.json', import.meta.url), 'utf8')) as { rewrites: Rewrite[] }

function serviceFor(path: string): string | undefined {
  return vercel.rewrites.find(rule => new RegExp(`^${rule.source}$`).test(path))?.destination.service
}

test('the cron and diag routes reach the pipeline, everything else the dashboard', () => {
  assert.equal(serviceFor('/api/cron/tranco'), 'pipeline')
  assert.equal(serviceFor('/api/diag'), 'pipeline')
  assert.equal(serviceFor('/api/diagnostics'), 'dashboard')
  assert.equal(serviceFor('/queues/detect'), 'dashboard')
  assert.equal(serviceFor('/api/submit'), 'dashboard')
})
