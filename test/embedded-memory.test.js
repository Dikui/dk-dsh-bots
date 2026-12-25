// Unified embedded memory engine (Batch 6 / P0-5): unconditional mount,
// legacy registry migration, marker persistence, worker denial, and disable flag.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { MANIFEST_PREFILTER_THRESHOLD, formatMemoryContext, prefilterManifest, runAutoDream } from '../src/host/embedded-memory/src/memory-engine.js'
import { readMemoryFile, scanMemoryFiles, setMemoryPinned, writeMemoryFile } from '../src/host/embedded-memory/src/memory-store.js'
import { createHost, createMemoryService } from '../src/host/embedded-memory/src/service.js'
import { fakeContext } from './fake-ctx.js'

const EMBEDDED_ID = 'dk-dsh-mem'
const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: {
      id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff',
      model: 'deepseek/v4', instructions: '', createdAt: 1,
    },
  },
  rooms: {},
  exchanges: [],
  questions: {},
}

function tempHome(t) {
  const root = mkdtempSync(join(tmpdir(), 'bots-embedded-'))
  const home = join(root, 'home')
  mkdirSync(home)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return { root, home }
}

async function openRuntime(t, home, config = {}) {
  const sections = []
  const ctx = fakeContext()
  ctx.systemPrompt = {
    ...(ctx.systemPrompt ?? {}),
    section(def) { sections.push(def); return () => {} },
    register() { return () => {} },
  }
  const rt = createRuntime(ctx, { home, ...config })
  t.after(async () => { await ctx.dispose() })
  await rt.load?.()
  await rt.externalMemoryEngineActive?.ready?.()
  return { ctx, rt, sections }
}

function tool(rt, name, sessionId = 'm1') {
  const def = rt.teamTools.find(item => item.name === name)
  assert.ok(def, `expected tool ${name}`)
  return args => def.execute(args, { agent: { id: sessionId, session: { id: sessionId } } })
}

function setTeam(rt, team = TEAM) {
  rt.state.bots = structuredClone(team.bots)
  rt.state.mainBotIds = [...team.mainBotIds]
  for (const bot of Object.values(team.bots)) rt.chatOwners.set(bot.sessionId, bot.id)
}

test('fresh install mounts embedded engine at order 10320, persists memory tools, and denies workers', async t => {
  const { home } = tempHome(t)
  const { rt, sections } = await openRuntime(t, home)
  assert.equal(rt.memoryEnabled, true)
  assert.equal(rt.externalMemoryEngineActive(), true)
  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID)
  const sec = sections.find(s => s.name === 'bot-memory')
  assert.ok(sec)
  assert.equal(sec.order, 10320)
  assert.equal(sec.interpolate, false)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'memory', '.embedded-engine.json'), 'utf8')), {
    engineId: EMBEDDED_ID,
    version: '0.0.2',
  })
  setTeam(rt)
  const write = tool(rt, 'memory_write')
  const read = tool(rt, 'memory_read')
  await write({ file: 'style.md', name: 'Style', type: 'user', description: 'Answer style', content: 'Prefers concise answers' })
  const listed = await tool(rt, 'memory_list')({})
  assert.match(String(listed), /style\.md/)
  assert.match(String(await read({ file: 'style.md' })), /concise answers/)
  await assert.rejects(async () => tool(rt, 'memory_list', 'worker-s')({}), /not found|Bot|denied|worker/i)
})

test('direct memory_list and memory_read on a group session load state and secrets without pre-step', async t => {
  const { home } = tempHome(t)
  const { rt } = await openRuntime(t, home)
  const room = { id: 'room-1', name: 'Ops', members: ['m1'], sessions: { m1: 'group-s1' }, createdAt: 1 }
  setTeam(rt)
  rt.state.rooms = { 'room-1': room }
  rt.groupOwners.set('group-s1', { roomId: 'room-1', botId: 'm1' })
  let loads = 0
  let secretLoads = 0
  const origLoad = rt.load
  const origLoadSecrets = rt.loadSecrets
  rt.load = async (...args) => { loads += 1; return origLoad?.(...args) }
  rt.loadSecrets = async (...args) => { secretLoads += 1; return origLoadSecrets?.(...args) }
  await tool(rt, 'memory_list', 'group-s1')({})
  assert.equal(loads >= 1, true)
  assert.equal(secretLoads, 1)
  await tool(rt, 'memory_read', 'group-s1')({ file: 'missing.md' })
  assert.equal(loads >= 2, true)
  assert.equal(secretLoads, 2)
})

test('existing homes with state.json or plugins/memory/registry.json unconditionally mount embedded and migrate registry', async t => {
  const { home } = tempHome(t)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const slotDir = join(home, 'plugins', 'memory', 'slot-1')
  mkdirSync(slotDir, { recursive: true })
  writeFileSync(join(slotDir, 'keep.txt'), 'preserved')
  writeFileSync(join(home, 'plugins', 'memory', 'registry.json'), JSON.stringify({ active: EMBEDDED_ID, packages: {} }))

  const { rt } = await openRuntime(t, home)
  assert.equal(rt.externalMemoryEngineActive(), true)
  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID)
  assert.equal(existsSync(join(home, 'memory', '.embedded-engine.json')), true)
  assert.equal(existsSync(join(home, 'plugins', 'memory', 'registry.json')), false)
  assert.equal(existsSync(join(home, 'plugins', 'memory', 'registry.json.migrated')), true)
  assert.equal(readFileSync(join(slotDir, 'keep.txt'), 'utf8'), 'preserved')
})

test('config.memory === false disables memory without registering bot-memory section or marker', async t => {
  const { home } = tempHome(t)
  const { rt, sections } = await openRuntime(t, home, { memory: false })
  assert.equal(rt.memoryEnabled, false)
  assert.equal(sections.find(s => s.name === 'bot-memory'), undefined)
  assert.equal(existsSync(join(home, 'memory', '.embedded-engine.json')), false)
})

function fakeHistory({ events = [], activity = null, maxEventId = 10 } = {}) {
  const resolvedActivity = activity ?? {
    touchedSessions: events.length ? 2 : 0,
    touchedTurns: events.length,
    touchedCompactions: events.length ? 1 : 0,
    maxEventId: events.length ? maxEventId : 0,
  }
  return {
    getConversationTurnsSince: async () => [],
    getRecentScopeEvents: async () => events,
    getCompactionsSince: async () => [],
    getActivitySince: async () => resolvedActivity,
    searchHistory: async () => [],
    getEventsAround: async () => [],
    getSessionShadowCutoff: async () => 0,
    getScopeStats: async () => ({ sessions: resolvedActivity.touchedSessions, events: resolvedActivity.touchedTurns }),
    getSessionMaxEventId: async () => resolvedActivity.maxEventId,
  }
}

test('runAutoDream sanitizes proposal_hints, caps at 2, tracks touchedTypes, and filters secrets', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 20, 1, 0, 0)
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_release.md', name: 'Release', description: 'Release flow', type: 'project', content: 'Always verify hashes before publish.' },
    { nowMs },
  )
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'reference_docs.md', name: 'Docs', description: 'Docs URL', type: 'reference', content: 'https://example.com/docs' },
    { nowMs },
  )
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'feedback_old.md', name: 'Old rule', description: 'Deprecated', type: 'feedback', content: 'Old note to remove.' },
    { nowMs },
  )

  const seenSystems = []
  const fakeSecret = 'sk-1234567890abcdefghijklmnop'
  const res = await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs,
    historyStore: fakeHistory({
      events: [{ id: 1, sessionId: 's1', seq: 1, kind: 'user', text: 'Let us formalize the release checklist.' }],
    }),
    extraSecretCheck: text => text.includes('INTERNAL_TOKEN_XYZ'),
    complete: async (_ctx, _messages, system) => {
      seenSystems.push(system)
      return {
        reply: JSON.stringify({
          operations: [
            { action: 'upsert', file: 'user_style.md', name: 'Style', description: 'Prefers brief replies', type: 'user', content: 'Keep answers concise.' },
            { action: 'upsert', file: 'project_bad.md', name: 'Bad', description: 'Secret', type: 'reference', content: `leak ${fakeSecret}` },
            { action: 'delete', file: 'feedback_old.md' },
          ],
          summary: 'Consolidated release workflow and style.',
          proposal_hints: [
            { kind: 'SKILL', topic: 'Wrong case kind', rationale: 'Should be rejected' },
            { kind: 'user', topic: 'Invalid kind', rationale: 'Should be rejected' },
            { kind: 'skill', topic: '  ', rationale: 'Blank topic' },
            { kind: 'skill', topic: `Token ${fakeSecret}`, rationale: 'Built-in secret in topic' },
            { kind: 'agents', topic: 'Long rationale secret', rationale: `${'a'.repeat(250)} ${fakeSecret}` },
            { kind: 'skill', topic: 'Custom secret', rationale: 'Contains INTERNAL_TOKEN_XYZ marker' },
            {
              kind: 'skill',
              topic: `  ${'R'.repeat(140)}  `,
              rationale: `  ${'W'.repeat(260)}  `,
              evidenceFiles: [' project_release.md ', '', 42, 'feedback_old.md'],
            },
            {
              kind: 'agents',
              topic: 'Repository commit rule',
              rationale: 'Never commit build artifacts directly from parallel worker tracks.',
            },
            {
              kind: 'skill',
              topic: 'Third valid hint exceeds cap',
              rationale: 'Should be dropped due to max 2 cap.',
            },
          ],
        }),
      }
    },
  })

  assert.equal(res.ran, true)
  assert.equal(res.reason, 'ok')
  assert.equal(res.updated, 1)
  assert.equal(res.deleted, 1)
  assert.match(seenSystems[0], /proposal_hints/)
  assert.equal(res.proposalHints.length, 2)
  assert.deepEqual(res.proposalHints[0], {
    kind: 'skill',
    topic: 'R'.repeat(120),
    rationale: 'W'.repeat(240),
    evidenceFiles: ['project_release.md', 'feedback_old.md'],
  })
  assert.deepEqual(res.proposalHints[1], {
    kind: 'agents',
    topic: 'Repository commit rule',
    rationale: 'Never commit build artifacts directly from parallel worker tracks.',
  })
  // Existing project/feedback + applied user upsert; untouched reference and rejected secret upsert excluded
  assert.deepEqual(res.touchedTypes.sort(), ['feedback', 'project', 'user'])
})

test('runAutoDream stays backward-compatible when proposal_hints is omitted or scope is empty, and drops hints if extraSecretCheck throws', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 20, 2, 0, 0)

  const emptyRes = await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => { throw new Error('must not call LLM on empty scope') },
  })
  assert.equal(emptyRes.ran, true)
  assert.equal(emptyRes.reason, 'empty')
  assert.deepEqual(emptyRes.proposalHints, [])
  assert.deepEqual(emptyRes.touchedTypes, [])

  const omittedRes = await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({
      events: [{ id: 2, sessionId: 's1', seq: 1, kind: 'user', text: 'Remember we use pnpm.' }],
    }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'project_pkg.md', name: 'Pkg', description: 'Uses pnpm', type: 'project', content: 'Use pnpm.' },
        ],
        summary: 'Saved package manager.',
      }),
    }),
  })
  assert.equal(omittedRes.ran, true)
  assert.equal(omittedRes.reason, 'ok')
  assert.deepEqual(omittedRes.proposalHints, [])
  assert.deepEqual(omittedRes.touchedTypes, ['project'])

  const throwingCheckRes = await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 2000,
    historyStore: fakeHistory({
      events: [{ id: 3, sessionId: 's1', seq: 2, kind: 'user', text: 'Document deploy steps.' }],
    }),
    extraSecretCheck: () => { throw new Error('guard boom') },
    complete: async () => ({
      reply: JSON.stringify({
        operations: [],
        summary: 'No changes.',
        proposal_hints: [
          { kind: 'skill', topic: 'Deploy steps', rationale: 'Reusable multi-step deploy.' },
        ],
      }),
    }),
  })
  assert.equal(throwingCheckRes.ran, true)
  assert.deepEqual(throwingCheckRes.proposalHints, [])
})

test('createHost emits onDreamComplete and onProposal on manual dream() and both onTurnEnd() dream branches', async t => {
  const { home } = tempHome(t)
  const scope = { scopeKey: 'bot:m1', label: 'Chief', readonly: false }
  const dreamEvents = []
  const proposals = []
  let eventSeq = 1
  const hint = {
    kind: 'skill',
    topic: 'Run release checks',
    rationale: 'Repeatable check sequence recorded across sessions.',
    evidenceFiles: ['project_release.md'],
  }

  const host = createHost({
    hostId: 'test-host',
    dataDir: home,
    extractDebounceMs: 0,
    dreamMinHours: 0,
    dreamMinSessions: 1,
    dreamMinTurns: 1,
    dreamMinCompactions: 1,
    history: fakeHistory({
      events: [{ id: 10, sessionId: 's1', seq: 1, kind: 'user', text: 'Run release checks.' }],
    }),
    resolveContext: async () => ({ writeScope: scope, readScopes: [scope], allowExtract: true }),
    complete: async ({ purpose }) => {
      assert.equal(purpose, 'dream')
      return {
        reply: JSON.stringify({
          operations: [
            {
              action: 'upsert',
              file: 'project_release.md',
              name: 'Release',
              description: 'Release checklist',
              type: 'project',
              content: `Step ${eventSeq++}`,
            },
          ],
          summary: `Dream pass ${eventSeq}`,
          proposal_hints: [hint],
        }),
      }
    },
    guards: {
      onDreamComplete: event => { dreamEvents.push(event) },
      onProposal: payload => { proposals.push(payload) },
    },
  })
  t.after(async () => { await host.dispose?.() })

  // 1. Manual dream()
  const manualRes = await host.dream(scope, { force: true })
  assert.equal(manualRes.ran, true)
  // 2. Auto onTurnEnd() manual-write branch
  const manualWriteTurn = await host.onTurnEnd({ sessionId: 'm1', turn: 1, manualWriteInTurn: true })
  assert.equal(manualWriteTurn.reason, 'manual_tool_write')
  // 3. Auto onTurnEnd() extract+dream branch
  const extractTurn = await host.onTurnEnd({ sessionId: 'm1', turn: 2 })
  assert.equal(extractTurn.dream?.ran, true)

  assert.equal(dreamEvents.length, 3)
  assert.deepEqual(dreamEvents.map(e => e.source), ['manual', 'auto', 'auto'])
  for (const ev of dreamEvents) {
    assert.equal(ev.scopeKey, 'bot:m1')
    assert.equal(ev.updated, 1)
    assert.equal(ev.deleted, 0)
    assert.match(ev.summary, /^Dream pass/)
    assert.deepEqual(ev.proposalHints, [hint])
    assert.deepEqual(ev.touchedTypes, ['project'])
    assert.equal(typeof ev.lastConsolidatedAt, 'number')
  }
  assert.equal(proposals.length, 3)
  assert.deepEqual(proposals.map(p => p.source), ['manual', 'auto', 'auto'])
  for (const p of proposals) {
    assert.equal(p.scopeKey, 'bot:m1')
    assert.deepEqual(p.hint, hint)
  }
})

test('createHost isolates synchronous and asynchronous errors from onDreamComplete and onProposal', async t => {
  const { home } = tempHome(t)
  const scope = { scopeKey: 'bot:m1', label: 'Chief', readonly: false }
  const host = createHost({
    hostId: 'test-host',
    dataDir: home,
    extractDebounceMs: 0,
    dreamMinHours: 0,
    dreamMinSessions: 1,
    dreamMinTurns: 1,
    dreamMinCompactions: 1,
    history: fakeHistory({
      events: [{ id: 1, sessionId: 's1', seq: 1, kind: 'user', text: 'Update workflow.' }],
    }),
    resolveContext: async () => ({ writeScope: scope, readScopes: [scope], allowExtract: true }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'feedback_flow.md', name: 'Flow', description: 'Workflow', type: 'feedback', content: 'Verify first.' },
        ],
        summary: 'Updated workflow.',
        proposal_hints: [{ kind: 'agents', topic: 'Verify first', rationale: 'Durable repo rule.' }],
      }),
    }),
    guards: {
      onDreamComplete: () => { throw new Error('sync dream hook failure') },
      onProposal: async () => { throw new Error('async proposal hook failure') },
    },
  })
  t.after(async () => { await host.dispose?.() })

  const res = await host.dream(scope, { force: true })
  assert.equal(res.ran, true)
  assert.equal(res.proposalHints.length, 1)

  const turnRes = await host.onTurnEnd({ sessionId: 'm1', turn: 1 })
  assert.equal(turnRes.dream?.ran, true)

  // Allow microtasks from rejected async guard promises to settle cleanly
  await new Promise(resolve => setImmediate(resolve))
})

test('memory-clear permanently clears own, team, and group scopes without touching siblings or resurrecting history', async t => {
  const { home } = tempHome(t)
  const { rt } = await openRuntime(t, home)
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', model: 'deepseek/v4', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['m1', 'b2'], sessions: { m1: 'g1', b2: 'g2' }, createdAt: 1 },
    },
    exchanges: [],
    questions: {},
  }
  setTeam(rt, team)
  rt.state.rooms = structuredClone(team.rooms)
  rt.groupOwners.set('g1', { roomId: 'r1', botId: 'm1' })
  rt.groupOwners.set('g2', { roomId: 'r1', botId: 'b2' })

  await rt.memoryAdd({ botId: 'm1', scope: 'own', text: 'Own regular fact', name: 'Own Fact' })
  await rt.memoryAdd({ botId: 'm1', scope: 'own', text: 'Own pinned rule', name: 'Own Rule', pin: true })
  await rt.memoryAdd({ botId: 'm1', scope: 'own', text: 'Own archived fact', name: 'Own Temp' })
  await rt.memoryAdd({ botId: 'b2', scope: 'own', text: 'Writer private fact', name: 'Writer Fact' })
  await rt.memoryAdd({ botId: 'm1', scope: 'team', text: 'Team standing rule', name: 'Team Rule', pin: true })
  await rt.memoryAdd({ roomId: 'r1', scope: 'group', text: 'Group shared note', name: 'Group Note', pin: true })

  // Soft-delete one own entry so `.archive/` exists; seed `.dream-backup/`, `.memory-meta.json`, and summary caches.
  const beforeOwn = await rt.memoryEndpoint('memory-view', { botId: 'm1' })
  const tempEntry = beforeOwn.entries.find(e => e.scope === 'own' && e.name === 'Own Temp')
  assert.ok(tempEntry)
  await rt.memoryEndpoint('memory-forget', { botId: 'm1', scope: 'own', topic: tempEntry.topic, text: tempEntry.text })

  const ownDir = join(home, 'memory', 'bots', 'm1', 'engine')
  const backupDir = join(ownDir, '.dream-backup', 'bk-1')
  mkdirSync(backupDir, { recursive: true })
  writeFileSync(join(backupDir, 'old.md'), 'old backup')
  writeFileSync(join(ownDir, '.memory-meta.json'), JSON.stringify({
    extractedBySession: { m1: 3 },
    lastConsolidatedAt: 1000,
    lastConsolidatedEventId: 2,
    lastDreamSummary: 'Old dream summary',
    lastDreamBackupId: 'bk-1',
  }))
  const summariesDir = join(home, 'memory', 'summaries')
  mkdirSync(summariesDir, { recursive: true })
  writeFileSync(join(summariesDir, 'm1.json'), JSON.stringify({ hash: 'h1', text: 'Chief summary', at: 1 }))
  writeFileSync(join(summariesDir, 'b2.json'), JSON.stringify({ hash: 'h2', text: 'Writer summary', at: 1 }))
  writeFileSync(join(summariesDir, 'r1.json'), JSON.stringify({ hash: 'h3', text: 'Group summary', at: 1 }))
  assert.equal(existsSync(join(ownDir, '.archive')), true)
  assert.equal(existsSync(join(ownDir, '.dream-backup')), true)
  assert.equal(rt.hasGroupMemory('r1'), true)

  // Validation: Bot clear requires explicit 'own' | 'team'; group rejects unknown scopes.
  await assert.rejects(() => rt.memoryEndpoint('memory-clear', { botId: 'm1' }), /Unknown memory/)
  await assert.rejects(() => rt.memoryEndpoint('memory-clear', { botId: 'm1', scope: 'group' }), /Unknown memory/)
  await assert.rejects(() => rt.memoryEndpoint('memory-clear', { roomId: 'r1', scope: 'own' }), /Unknown memory/)

  const ownHistoryBefore = await rt.memoryEndpoint('memory-history', { botId: 'm1' })
  const removedOwnRow = ownHistoryBefore.rows.find(r => r.scope === 'own' && r.op === 'add' && r.text.includes('Own regular fact'))
  assert.ok(removedOwnRow)

  // 1. Clear own memory for m1 (includes pinned entries, archives, backups, summary, journal).
  const clearedOwn = await rt.memoryEndpoint('memory-clear', { botId: 'm1', scope: 'own' })
  assert.equal(clearedOwn.scope, 'own')
  assert.equal(clearedOwn.cleared, 2)
  assert.equal(existsSync(join(ownDir, 'MEMORY.md')), false)
  assert.equal(existsSync(join(ownDir, '.archive')), false)
  assert.equal(existsSync(join(ownDir, '.dream-backup')), false)
  assert.equal(existsSync(join(summariesDir, 'm1.json')), false)
  assert.equal(existsSync(join(summariesDir, 'b2.json')), true)

  const ownMeta = JSON.parse(readFileSync(join(ownDir, '.memory-meta.json'), 'utf8'))
  assert.equal(ownMeta.lastDreamSummary, '')
  assert.equal(ownMeta.lastDreamBackupId, null)
  assert.equal(typeof ownMeta.lastConsolidatedAt, 'number')
  assert.equal(ownMeta.extractedBySession.m1 >= 3, true)

  const afterOwnView = clearedOwn.view
  assert.deepEqual(afterOwnView.entries.filter(e => e.scope === 'own'), [])
  assert.equal(afterOwnView.entries.filter(e => e.scope === 'team').length, 1)

  const afterOwnHistory = await rt.memoryEndpoint('memory-history', { botId: 'm1' })
  assert.equal(afterOwnHistory.rows.some(r => r.scope === 'own'), false)
  assert.equal(afterOwnHistory.rows.some(r => r.scope === 'team'), true)
  await assert.rejects(() => rt.memoryEndpoint('memory-restore', { botId: 'm1', id: removedOwnRow.id }), /could not be found/)
  assert.doesNotMatch(rt.externalMemoryBridge.freshMemoryView('m1').own, /Own regular fact|Own pinned rule/)

  // 2. Clear team memory (invalidates bot summaries, leaves b2 own & r1 group untouched).
  const teamDir = join(home, 'memory', 'team', 'engine')
  const clearedTeam = await rt.memoryEndpoint('memory-clear', { botId: 'm1', scope: 'team' })
  assert.equal(clearedTeam.scope, 'team')
  assert.equal(clearedTeam.cleared, 1)
  assert.equal(existsSync(join(teamDir, 'MEMORY.md')), false)
  assert.equal(existsSync(join(summariesDir, 'b2.json')), false)
  assert.equal(existsSync(join(summariesDir, 'r1.json')), true)
  const b2After = await rt.memoryEndpoint('memory-view', { botId: 'b2' })
  assert.equal(b2After.entries.filter(e => e.scope === 'own').length, 1)
  assert.equal(b2After.entries.filter(e => e.scope === 'team').length, 0)

  // 3. Clear group memory (hasGroupMemory becomes false, b2 own untouched).
  const clearedGroup = await rt.memoryEndpoint('memory-clear', { roomId: 'r1', scope: 'group' })
  assert.equal(clearedGroup.scope, 'group')
  assert.equal(clearedGroup.cleared, 1)
  assert.equal(rt.hasGroupMemory('r1'), false)
  assert.equal(existsSync(join(summariesDir, 'r1.json')), false)
  assert.equal(existsSync(join(home, 'memory', 'groups', 'r1', 'engine', 'MEMORY.md')), false)
  const b2StillThere = await rt.memoryEndpoint('memory-view', { botId: 'b2' })
  assert.equal(b2StillThere.entries.filter(e => e.scope === 'own').length, 1)

  // 4. Read-only runtime rejects memory-clear with bot/read-only.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Read-only window'
  try {
    await assert.rejects(
      () => rt.memoryEndpoint('memory-clear', { botId: 'b2', scope: 'own' }),
      err => err?.code === 'bot/read-only',
    )
  } finally {
    rt.readOnly = origReadOnly
  }
})

test('runAutoDream decouples skipGates from allowMassDelete, detects exact duplicates, and supports dryRun + plan apply', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 20, 4, 0, 0)
  writeMemoryFile(home, scopeKey, { file: 'project_a.md', name: 'A', description: 'Fact A', type: 'project', content: 'Alpha detail.' }, { nowMs })
  writeMemoryFile(home, scopeKey, { file: 'project_b.md', name: 'B', description: 'Fact B', type: 'project', content: 'Beta detail.' }, { nowMs: nowMs + 1 })
  writeMemoryFile(home, scopeKey, { file: 'project_c.md', name: 'C', description: 'Fact C', type: 'project', content: 'Gamma detail.' }, { nowMs: nowMs + 2 })
  writeMemoryFile(home, scopeKey, { file: 'project_dup.md', name: 'C dup', description: 'Dup of C', type: 'project', content: 'Gamma detail.' }, { nowMs: nowMs - 10 })

  let llmCalls = 0
  const massDeleteLlm = async () => {
    llmCalls += 1
    return {
      reply: JSON.stringify({
        operations: [
          { action: 'delete', file: 'project_a.md' },
          { action: 'delete', file: 'project_b.md' },
          { action: 'delete', file: 'project_c.md' },
        ],
        summary: 'Remove all project notes.',
      }),
    }
  }

  // 1. skipGates skips time/turn gates, yet keeps >50% wipeout guard active when allowMassDelete is false.
  const blocked = await runAutoDream({
    dataDir: home,
    scopeKey,
    skipGates: true,
    allowMassDelete: false,
    now: () => nowMs + 100,
    historyStore: fakeHistory({ events: [{ id: 1, sessionId: 's1', seq: 1, kind: 'user', text: 'Clean up.' }] }),
    complete: massDeleteLlm,
  })
  assert.equal(blocked.ran, false)
  assert.equal(blocked.reason, 'excessive_deletion')
  assert.equal(llmCalls, 1)
  assert.equal(readMemoryFile(home, scopeKey, 'project_a.md')?.name, 'A')

  // 2. dryRun returns plan + Layer-1 exact duplicate without mutating disk or advancing metadata.
  const seenPrompts = []
  const dry = await runAutoDream({
    dataDir: home,
    scopeKey,
    skipGates: true,
    allowMassDelete: false,
    dryRun: true,
    now: () => nowMs + 200,
    historyStore: fakeHistory({ events: [{ id: 2, sessionId: 's1', seq: 2, kind: 'user', text: 'Tidy up.' }] }),
    complete: async (_ctx, messages) => {
      llmCalls += 1
      seenPrompts.push(messages[0].content[0].text)
      return {
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'project_a.md' },
            { action: 'delete', file: 'project_b.md' },
          ],
          summary: 'Clean old entries and duplicates.',
        }),
      }
    },
  })
  assert.equal(dry.ran, false)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.reason, 'dry_run')
  assert.equal(dry.massDeleteWarning, true)
  assert.equal(dry.plannedDeletes, 3)
  assert.equal(dry.existingCount, 4)
  assert.equal(seenPrompts[0].includes('### project_dup.md'), false, 'exact duplicate omitted from LLM memoryBlocks')
  assert.ok(dry.plan.items.some(item => item.file === 'project_dup.md' && item.exactDuplicate === true))
  assert.ok(readMemoryFile(home, scopeKey, 'project_dup.md'))

  // 3. Passing the previewed plan applies with 0 extra LLM calls, blocked without allowMassDelete, succeeds with it.
  const blockedApply = await runAutoDream({
    dataDir: home,
    scopeKey,
    skipGates: true,
    allowMassDelete: false,
    plan: dry.plan,
    now: () => nowMs + 300,
    historyStore: fakeHistory({ events: [{ id: 2, sessionId: 's1', seq: 2, kind: 'user', text: 'Tidy up.' }] }),
    complete: async () => { throw new Error('plan apply must not call LLM') },
  })
  assert.equal(blockedApply.ran, false)
  assert.equal(blockedApply.reason, 'excessive_deletion')

  const applied = await runAutoDream({
    dataDir: home,
    scopeKey,
    skipGates: true,
    allowMassDelete: true,
    plan: dry.plan,
    now: () => nowMs + 400,
    historyStore: fakeHistory({ events: [{ id: 2, sessionId: 's1', seq: 2, kind: 'user', text: 'Tidy up.' }] }),
    complete: async () => { throw new Error('plan apply must not call LLM') },
  })
  assert.equal(applied.ran, true)
  assert.equal(applied.deleted, 3)
  assert.ok(applied.backupId)
  assert.equal(readMemoryFile(home, scopeKey, 'project_a.md'), null)
  assert.equal(readMemoryFile(home, scopeKey, 'project_dup.md'), null)
  assert.ok(readMemoryFile(home, scopeKey, 'project_c.md'))
  assert.equal(llmCalls, 2)
})

test('workspace frontmatter round-trips, survives pin/update, and adds other-project guardrail', t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 20, 5, 0, 0)

  const created = writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_release.md', name: 'Release', description: 'Run manifest check', type: 'project', content: 'Run npm run manifest:bots:check.' },
    { nowMs, defaultWorkspace: 'dk-dsh-mem' },
  )
  assert.equal(created.workspace, 'dk-dsh-mem')

  const updated = writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_release.md', name: 'Release', description: 'Updated', type: 'project', content: 'Run manifest check before tag.' },
    { nowMs: nowMs + 1000 },
  )
  assert.equal(updated.workspace, 'dk-dsh-mem')

  const pinned = setMemoryPinned(home, scopeKey, 'project_release.md', true, { nowMs: nowMs + 2000 })
  assert.equal(pinned.workspace, 'dk-dsh-mem')
  assert.equal(pinned.pinned, true)

  const sameCtx = formatMemoryContext({
    index: { content: '' },
    selectedMemories: [pinned],
    includeIndex: false,
    currentWorkspace: 'dk-dsh-mem',
  })
  assert.match(sameCtx.recalledText, /\| project: dk-dsh-mem \|/)
  assert.equal(sameCtx.recalledText.includes('(other project)'), false)

  const otherCtx = formatMemoryContext({
    index: { content: '' },
    selectedMemories: [pinned],
    includeIndex: false,
    currentWorkspace: 'dk-dsh-bots',
  })
  assert.match(otherCtx.recalledText, /\| project: dk-dsh-mem \(other project\) \|/)
  assert.match(otherCtx.recalledText, /recorded in a different project workspace/)
})

test('scanMemoryFiles scales past 200 up to 500 and prefilterManifest keeps standing items and surfaces older hits', t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const baseMs = Date.UTC(2026, 11, 20, 6, 0, 0)

  const small = Array.from({ length: MANIFEST_PREFILTER_THRESHOLD }, (_, i) => ({
    file: `project_${i}.md`,
    name: `Note ${i}`,
    description: 'desc',
    type: 'project',
    modifiedMs: baseMs - i * 1000,
    ageDays: i,
    pinned: false,
    workspace: '',
    content: '',
  }))
  assert.equal(prefilterManifest(small, { query: 'anything' }), small)

  for (let i = 0; i < 250; i += 1) {
    const isTarget = i === 220
    const isFeedback = i === 230
    const isPinned = i === 240
    writeMemoryFile(
      home,
      scopeKey,
      {
        file: `note_${String(i).padStart(3, '0')}.md`,
        name: isTarget ? 'Edge Gateway Reconnect' : isFeedback ? 'PR Style' : isPinned ? 'Core Rule' : `Routine ${i}`,
        description: isTarget ? 'How edge gateway reconnect retries backoff' : isFeedback ? 'Keep PRs small' : `General item ${i}`,
        type: isFeedback ? 'feedback' : 'project',
        pinned: isPinned,
        workspace: isTarget ? 'dk-dsh-bots' : 'other-repo',
        content: isTarget ? 'Check edge gateway reconnect exponential backoff.' : `Filler content ${i}.`,
      },
      { nowMs: baseMs - i * 1000 },
    )
  }

  const all = scanMemoryFiles(home, scopeKey, { nowMs: baseMs })
  assert.equal(all.length, 250)

  const shortlisted = prefilterManifest(all, {
    query: '帮我查下 edge 网关重连报错',
    currentWorkspace: 'dk-dsh-bots',
  })
  assert.equal(shortlisted.length, MANIFEST_PREFILTER_THRESHOLD)
  assert.ok(shortlisted.some(m => m.file === 'note_220.md'), 'older matching project file must survive prefilter')
  assert.ok(shortlisted.some(m => m.file === 'note_230.md'), 'feedback memory must stay in standing tier')
  assert.ok(shortlisted.some(m => m.file === 'note_240.md'), 'pinned memory must stay in standing tier')
})

test('bots-memory.json SHA-256 digests match every file in src/host/embedded-memory/', () => {
  const baseDir = join(process.cwd(), 'src', 'host', 'embedded-memory')
  const manifest = JSON.parse(readFileSync(join(baseDir, 'bots-memory.json'), 'utf8'))
  const entries = Object.entries(manifest.files)
  assert.ok(entries.length >= 8)
  for (const [relPath, expectedHash] of entries) {
    const filePath = join(baseDir, relPath)
    assert.equal(existsSync(filePath), true, `missing ${relPath}`)
    const actualHash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    assert.equal(actualHash, expectedHash, `SHA-256 mismatch for ${relPath}`)
  }
})

test('runAutoDream inherits shared workspace on merged project file and stays empty on cross-project merge', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 22, 1, 0, 0)
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_alpha_a.md', name: 'Alpha A', description: 'Alpha retry', type: 'project', workspace: 'repo-alpha', content: 'Retry alpha requests three times.' },
    { nowMs },
  )
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_alpha_b.md', name: 'Alpha B', description: 'Alpha backoff', type: 'project', workspace: 'repo-alpha', content: 'Use exponential backoff for alpha retries.' },
    { nowMs },
  )

  const mergedRes = await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'project_alpha_retries.md', name: 'Alpha Retries', description: 'Retry policy', type: 'project', content: 'Retry alpha requests 3x with exponential backoff.' },
          { action: 'delete', file: 'project_alpha_a.md' },
          { action: 'delete', file: 'project_alpha_b.md' },
        ],
        summary: 'Merged alpha retry notes.',
        proposal_hints: [],
      }),
    }),
  })
  assert.equal(mergedRes.ran, true)
  const merged = readMemoryFile(home, scopeKey, 'project_alpha_retries.md')
  assert.equal(merged?.workspace, 'repo-alpha')

  // Cross-project ambiguous merge leaves workspace empty.
  const crossHome = tempHome(t).home
  writeMemoryFile(
    crossHome,
    scopeKey,
    { file: 'project_one.md', name: 'One', description: 'Common retry', type: 'project', workspace: 'repo-one', content: 'Shared retry rule.' },
    { nowMs },
  )
  writeMemoryFile(
    crossHome,
    scopeKey,
    { file: 'project_two.md', name: 'Two', description: 'Common retry', type: 'project', workspace: 'repo-two', content: 'Shared retry rule.' },
    { nowMs },
  )
  const crossRes = await runAutoDream({
    dataDir: crossHome,
    scopeKey,
    force: true,
    now: () => nowMs,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'project_shared_retry.md', name: 'Shared Retry', description: 'Retry rule', type: 'project', content: 'Shared retry rule for both repos.' },
          { action: 'delete', file: 'project_one.md' },
          { action: 'delete', file: 'project_two.md' },
        ],
        summary: 'Merged cross-project note.',
        proposal_hints: [],
      }),
    }),
  })
  assert.equal(crossRes.ran, true)
  const crossMerged = readMemoryFile(crossHome, scopeKey, 'project_shared_retry.md')
  assert.equal(crossMerged?.workspace, '')
})

test('runAutoDream plan apply drops hints for deselected files and treats empty plan as noop', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 22, 2, 0, 0)
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_keep.md', name: 'Keep', description: 'Keep fact', type: 'project', workspace: 'repo-a', content: 'Keep this fact.' },
    { nowMs },
  )
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'feedback_drop.md', name: 'Drop', description: 'Drop rule', type: 'feedback', content: 'Old workflow note.' },
    { nowMs },
  )

  const noopRes = await runAutoDream({
    dataDir: home,
    scopeKey,
    skipGates: true,
    plan: {
      operations: [],
      deselectedFiles: ['feedback_drop.md'],
      summary: 'Nothing selected',
      proposalHints: [{ kind: 'skill', topic: 'drop-flow', rationale: 'Unchecked', evidenceFiles: ['feedback_drop.md'] }],
      maxEventId: 99,
    },
    now: () => nowMs,
    historyStore: fakeHistory({ events: [] }),
  })
  assert.equal(noopRes.ran, true)
  assert.equal(noopRes.reason, 'noop')
  assert.deepEqual(noopRes.proposalHints, [])
  assert.equal(noopRes.updated, 0)
  assert.equal(noopRes.deleted, 0)

  const partialRes = await runAutoDream({
    dataDir: home,
    scopeKey,
    skipGates: true,
    plan: {
      operations: [
        { action: 'upsert', file: 'project_new.md', name: 'New', description: 'New rule', type: 'project', content: 'New durable fact.' },
      ],
      deselectedFiles: ['feedback_drop.md'],
      summary: 'Partial apply',
      proposalHints: [
        { kind: 'skill', topic: 'drop-flow', rationale: 'Depends on unchecked file', evidenceFiles: ['feedback_drop.md'] },
        { kind: 'agents', topic: 'keep-rule', rationale: 'Backed by kept file', evidenceFiles: ['project_new.md'] },
      ],
      maxEventId: 10,
    },
    now: () => nowMs,
    historyStore: fakeHistory({ events: [] }),
  })
  assert.equal(partialRes.ran, true)
  assert.equal(partialRes.reason, 'ok')
  assert.deepEqual(partialRes.proposalHints.map(h => h.topic), ['keep-rule'])
})

test('createMemoryService.dreamNow forwards dryRun and plan options cleanly', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 22, 3, 0, 0)
  writeMemoryFile(
    home,
    scopeKey,
    { file: 'project_svc.md', name: 'Service Note', description: 'Old desc', type: 'project', workspace: 'svc-repo', content: 'Old body.' },
    { nowMs },
  )
  const ctx = fakeContext()
  ctx.get = () => undefined
  const service = createMemoryService(ctx, {
    dataDir: home,
    now: () => nowMs,
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'project_svc.md', name: 'Service Note', description: 'Updated desc', type: 'project', content: 'Updated body.' },
        ],
        summary: 'Refined service note.',
        proposal_hints: [],
      }),
    }),
  })
  t.after(() => service.dispose?.())

  const dry = await service.dreamNow(scopeKey, { dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.ran, false)
  assert.equal(dry.plan?.items?.length, 1)
  assert.equal(readMemoryFile(home, scopeKey, 'project_svc.md')?.content, 'Old body.')

  const applied = await service.dreamNow(scopeKey, { skipGates: true, plan: dry.plan })
  assert.equal(applied.ran, true)
  assert.equal(applied.updated, 1)
  assert.equal(readMemoryFile(home, scopeKey, 'project_svc.md')?.content, 'Updated body.')
})
