#!/usr/bin/env node
// Non-destructive CLI importer migrating legacy `<home>/memory/` Markdown files
// into `dsh-memory-engine/v1` `engine/` storage without altering original files.
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { looksSecret } from '../src/host/memory-entries.js'
import { importLegacyScope, scanLegacyScope } from '../src/host/memory-legacy-import.js'

async function loadCreateMemoryEngine() {
  try {
    const mod = await import(new URL('../../dk-dsh-mem/index.js', import.meta.url).href)
    if (typeof mod.createMemoryEngine === 'function') return mod.createMemoryEngine
  } catch {
    // Fallback to resolved package name when installed inside a profile
  }
  const mod = await import('dk-dsh-mem')
  return mod.createMemoryEngine
}

function discoverScopeDirs(memRoot) {
  const scopes = []
  const botsDir = join(memRoot, 'bots')
  if (existsSync(botsDir)) {
    for (const d of readdirSync(botsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!d.isDirectory()) continue
      const dir = join(botsDir, d.name)
      scopes.push({
        dir,
        scopeDesc: {
          scopeKey: `bot:${d.name}`,
          label: d.name,
          kind: 'bot',
          storageDir: join(dir, 'engine'),
          readonly: false,
        },
      })
    }
  }
  const groupsDir = join(memRoot, 'groups')
  if (existsSync(groupsDir)) {
    for (const d of readdirSync(groupsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!d.isDirectory()) continue
      const dir = join(groupsDir, d.name)
      scopes.push({
        dir,
        scopeDesc: {
          scopeKey: `group:${d.name}`,
          label: d.name,
          kind: 'group',
          storageDir: join(dir, 'engine'),
          readonly: false,
        },
      })
    }
  }
  const teamDir = join(memRoot, 'team')
  if (existsSync(teamDir)) {
    scopes.push({
      dir: teamDir,
      scopeDesc: {
        scopeKey: 'team',
        label: 'Team memory',
        kind: 'team',
        storageDir: join(teamDir, 'engine'),
        readonly: false,
      },
    })
  }
  return scopes
}

const { values } = parseArgs({
  options: {
    home: { type: 'string' },
    'engine-dir': { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
})

const home = values.home ?? join(homedir(), '.dsh', 'dk-dsh-bots')
const memRoot = join(home, 'memory')
const engineDataDir = values['engine-dir'] ?? join(memRoot, 'engine')
const dryRun = Boolean(values['dry-run'])

const createMemoryEngine = await loadCreateMemoryEngine()
const engine = createMemoryEngine()
const hostHandle = engine.createHost({
  hostId: 'dk-dsh-bots-cli-import',
  dataDir: engineDataDir,
  resolveContext: () => null,
  complete: async () => ({ reply: '{}' }),
})

try {
  const candidates = discoverScopeDirs(memRoot).filter(({ dir }) => scanLegacyScope(dir).length > 0)
  const results = []
  let totalImported = 0
  let totalPending = 0
  let totalSkipped = 0
  let totalSkippedSecret = 0

  for (const { dir, scopeDesc } of candidates) {
    const res = await importLegacyScope({
      dir,
      scopeDesc,
      hostHandle,
      secretGuard: looksSecret,
      dryRun,
    })
    const { scopeKey, total, pendingCount, imported, skipped, skippedSecret, files } = res
    results.push({
      scopeKey,
      total,
      pendingCount,
      imported,
      skipped,
      skippedSecret,
      files,
    })
    totalImported += imported
    totalPending += pendingCount
    totalSkipped += skipped
    totalSkippedSecret += skippedSecret
  }

  process.stdout.write(
    `${JSON.stringify({ ok: true, home, dryRun, totalImported, totalPending, totalSkipped, totalSkippedSecret, scopes: results }, null, 2)}\n`,
  )
} finally {
  hostHandle.dispose?.()
}
