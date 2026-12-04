import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

interface Rewrite { source: string, destination: { service: string } }

const root = new URL('../../../', import.meta.url)
const vercel = JSON.parse(readFileSync(new URL('../../../vercel.json', import.meta.url), 'utf8')) as {
  rewrites: Rewrite[]
  crons: Array<{ path: string, schedule: string }>
}

function serviceFor(path: string): string | undefined {
  return vercel.rewrites.find(rule => new RegExp(`^${rule.source}$`).test(path))?.destination.service
}

function workspaceDirs(): string[] {
  const services = readdirSync(new URL('services/', root), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(new URL(`services/${entry.name}/package.json`, root)))
    .map(entry => `services/${entry.name}`)
  return [...services, 'dashboard']
}

interface Manifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function manifest(dir: string): Manifest {
  return JSON.parse(readFileSync(new URL(`${dir}/package.json`, root), 'utf8')) as Manifest
}

function dependency(dir: string, name: string): string | undefined {
  return manifest(dir).dependencies?.[name]
}

test('the cron and diag routes reach the pipeline, everything else the dashboard', () => {
  assert.equal(serviceFor('/api/cron/tranco'), 'pipeline')
  assert.equal(serviceFor('/api/diag'), 'pipeline')
  assert.equal(serviceFor('/api/diagnostics'), 'dashboard')
  assert.equal(serviceFor('/queues/detect'), 'dashboard')
  assert.equal(serviceFor('/api/submit'), 'dashboard')
})

test('every cron reaches a pipeline route', () => {
  assert.ok(vercel.crons.some(cron => cron.path === '/api/cron/outbox' && cron.schedule === '*/5 * * * *'))
  for (const cron of vercel.crons) {
    assert.equal(serviceFor(cron.path), 'pipeline', cron.path)
    assert.ok(existsSync(new URL(`../routes${cron.path}.get.ts`, import.meta.url)), `${cron.path} has no route`)
  }
})

test('every Dockerfile workspace stage copies every workspace manifest', () => {
  for (const dockerfile of ['Dockerfile.firehose', 'Dockerfile.scanner']) {
    const workspaceStage = readFileSync(new URL(dockerfile, root), 'utf8').split(/^FROM /m)[1] ?? ''
    for (const dir of workspaceDirs()) {
      assert.ok(workspaceStage.includes(`COPY ${dir}/package.json ${dir}/`), `${dockerfile} is missing ${dir}/package.json`)
    }
  }
})

test('every workspace that depends on nitro pins the same version', () => {
  const pinned = new Set(workspaceDirs().map(dir => dependency(dir, 'nitro')).filter(spec => spec !== undefined))
  assert.equal(pinned.size, 1, `nitro is pinned to ${[...pinned].join(', ')}`)
})

test('a workspace that builds with rolldown depends on it', () => {
  for (const dir of workspaceDirs()) {
    const config = new URL(`${dir}/nitro.config.ts`, root)
    if (!existsSync(config) || !/builder:\s*['"]rolldown['"]/.test(readFileSync(config, 'utf8'))) continue
    const { dependencies, devDependencies } = manifest(dir)
    assert.ok(dependencies?.rolldown ?? devDependencies?.rolldown, `${dir} builds with rolldown but does not depend on it`)
  }
})

test('the dashboard resolves the same nitro as nuxt', () => {
  const nuxt = realpathSync(new URL('dashboard/node_modules/nuxt/package.json', root))
  const nitroServer = createRequire(nuxt).resolve('@nuxt/nitro-server/package.json')
  const forNuxt = dirname(realpathSync(createRequire(nitroServer).resolve('nitro/package.json')))
  const forDashboard = dirname(realpathSync(createRequire(new URL('dashboard/package.json', root)).resolve('nitro/package.json')))
  assert.equal(forDashboard, forNuxt, 'bump the nitro pin to match the version nuxt resolves')
})
