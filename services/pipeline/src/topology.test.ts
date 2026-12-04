import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'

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

test('every Dockerfile workspace stage copies every workspace manifest', () => {
  const root = new URL('../../../', import.meta.url)
  const services = readdirSync(new URL('services/', root), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(new URL(`services/${entry.name}/package.json`, root)))
    .map(entry => `services/${entry.name}`)
  for (const dockerfile of ['Dockerfile.firehose', 'Dockerfile.scanner']) {
    const workspaceStage = readFileSync(new URL(dockerfile, root), 'utf8').split(/^FROM /m)[1] ?? ''
    for (const dir of [...services, 'dashboard']) {
      assert.ok(workspaceStage.includes(`COPY ${dir}/package.json ${dir}/`), `${dockerfile} is missing ${dir}/package.json`)
    }
  }
})
