#!/usr/bin/env node
import { config } from '../config.ts'
import { openStore } from '../store.ts'

const db = await openStore()

interface CountRow { c: number }
interface SignalListRow { signals: string }
interface RecentRow {
  domain: string
  confidence: number
  nuxt_version: string | null
  title: string | null
  scanned_at: number
}
interface NotifRow { domain: string, posted_at: number, channel: string }
interface ErrRow { domain: string, error: string }
interface SeenRow { domain: string, seen_count: number }

async function count(sql: string): Promise<number> {
  return (await db.one<CountRow>(sql))?.c ?? 0
}

function fmtTime(ms: number): string {
  if (!ms) return '-'
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z'
}

function fmtAge(ms: number): string {
  if (!ms) return '-'
  const delta = Date.now() - ms
  const s = Math.floor(delta / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

const domains = await count('SELECT COUNT(*) AS c FROM domains')
const scans = await count('SELECT COUNT(*) AS c FROM scans')
const nuxtHits = await count('SELECT COUNT(*) AS c FROM scans WHERE is_nuxt = 1')
const errors = await count('SELECT COUNT(*) AS c FROM scans WHERE error IS NOT NULL')
const notified = await count('SELECT COUNT(*) AS c FROM notifications WHERE posted_at IS NOT NULL')
const pendingScan = await count(`
  SELECT COUNT(*) AS c FROM domains d
  WHERE NOT EXISTS (SELECT 1 FROM scans s WHERE s.domain = d.domain)
`)
const dueForRescan = await count(`
  SELECT COUNT(*) AS c FROM scans
  WHERE scanned_at < ${Date.now() - config.rescanAfterMs}
`)

console.log('═══ nuxt.fyi stats ═══')
console.log(`  domains observed:   ${domains.toLocaleString()}`)
console.log(`  scans completed:    ${scans.toLocaleString()}`)
console.log(`  scans pending:      ${pendingScan.toLocaleString()}  (seen, never scanned)`)
console.log(`  scans due re-run:   ${dueForRescan.toLocaleString()}  (older than RESCAN_AFTER_MS)`)
console.log(`  scan errors:        ${errors.toLocaleString()}`)
console.log(`  Nuxt confirmed:     ${nuxtHits.toLocaleString()}`)
console.log(`  Discord notified:   ${notified.toLocaleString()}`)

if (nuxtHits > 0) {
  const versionRows = await db.query<{ v: string, c: number }>(`
    SELECT COALESCE(nuxt_version, 'unknown') AS v, COUNT(*) AS c
    FROM scans WHERE is_nuxt = 1
    GROUP BY v ORDER BY c DESC
  `)
  console.log('\n  versions:')
  for (const r of versionRows) console.log(`    ${r.v.padEnd(12)} ${r.c}`)

  const sigRows = await db.query<SignalListRow>(`SELECT signals FROM scans WHERE is_nuxt = 1`)
  const sigCounts = new Map<string, number>()
  for (const row of sigRows) {
    for (const s of JSON.parse(row.signals) as Array<{ name: string }>) {
      sigCounts.set(s.name, (sigCounts.get(s.name) ?? 0) + 1)
    }
  }
  console.log('\n  signals that fired on Nuxt hits:')
  for (const [name, c] of [...sigCounts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${name.padEnd(36)} ${c}`)
  }

  const recent = await db.query<RecentRow>(`
    SELECT domain, confidence, nuxt_version, title, scanned_at
    FROM scans WHERE is_nuxt = 1
    ORDER BY scanned_at DESC LIMIT 10
  `)
  console.log('\n  most recent Nuxt hits:')
  for (const r of recent) {
    const v = r.nuxt_version ? `v${r.nuxt_version}` : '?'
    console.log(`    ${fmtAge(r.scanned_at).padEnd(8)} conf=${String(r.confidence).padEnd(3)} ${v.padEnd(10)} ${r.domain}`)
  }
}

if (notified > 0) {
  const notif = await db.query<NotifRow>(`
    SELECT domain, posted_at, channel FROM notifications
    WHERE posted_at IS NOT NULL ORDER BY posted_at DESC LIMIT 5
  `)
  console.log('\n  recently notified:')
  for (const n of notif) {
    console.log(`    ${fmtAge(n.posted_at).padEnd(8)} ${n.channel.padEnd(8)} ${n.domain}`)
  }
}

if (errors > 0) {
  const errRows = await db.query<ErrRow>(`
    SELECT domain, error FROM scans WHERE error IS NOT NULL ORDER BY scanned_at DESC LIMIT 5
  `)
  console.log('\n  recent errors:')
  for (const e of errRows) {
    console.log(`    ${e.domain.padEnd(40)} ${e.error.slice(0, 60)}`)
  }
}

const topSeen = await db.query<SeenRow>(`
  SELECT domain, seen_count FROM domains ORDER BY seen_count DESC LIMIT 5
`)
if (topSeen.length > 0) {
  console.log('\n  most-linked domains (post-skiplist):')
  for (const r of topSeen) {
    console.log(`    ${String(r.seen_count).padStart(4)}  ${r.domain}`)
  }
}

const lastScan = await db.one<CountRow>('SELECT MAX(scanned_at) AS c FROM scans')
console.log(`\n  last scan: ${fmtTime(lastScan?.c ?? 0)}`)

await db.close()
