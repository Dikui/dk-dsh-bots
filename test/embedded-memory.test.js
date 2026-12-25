// Unified embedded memory engine (Batch 6 / P0-5): unconditional mount,
// legacy registry migration, marker persistence, worker denial, and disable flag.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { MANIFEST_PREFILTER_THRESHOLD, extractMemories, formatMemoryContext, prefilterManifest, runAutoDream } from '../src/host/embedded-memory/src/memory-engine.js'
import { parseFrontmatter, readMemoryFile, scanMemoryFiles, serializeMemory, setMemoryPinned, writeMemoryFile } from '../src/host/embedded-memory/src/memory-store.js'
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

test('sources frontmatter round-trips, unions across writes/pins, and omits when empty', t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 25, 1, 0, 0)

  const withoutSources = serializeMemory({
    name: 'Plain',
    description: 'No provenance',
    type: 'feedback',
    modified: nowMs,
    content: 'Keep answers concise.',
  })
  assert.equal(withoutSources.includes('sources:'), false)
  assert.deepEqual(parseFrontmatter(withoutSources, 'feedback_plain.md', nowMs).sources, [])

  const first = writeMemoryFile(home, scopeKey, {
    file: 'feedback_style.md',
    name: 'Style',
    description: 'Concise replies',
    type: 'feedback',
    sources: ['work:w1', 'invalid space token'],
    content: 'Prefer short replies.',
  }, { nowMs })
  assert.deepEqual(first.sources, ['work:w1'])

  const second = writeMemoryFile(home, scopeKey, {
    file: 'feedback_style.md',
    name: 'Style',
    description: 'Concise replies',
    type: 'feedback',
    sources: ['work:w1', 'ep:m1:42'],
    content: 'Prefer short Chinese replies.',
  }, { nowMs: nowMs + 1000 })
  assert.deepEqual(second.sources, ['work:w1', 'ep:m1:42'])

  const pinned = setMemoryPinned(home, scopeKey, 'feedback_style.md', true, { nowMs: nowMs + 2000 })
  assert.equal(pinned?.pinned, true)
  assert.deepEqual(pinned?.sources, ['work:w1', 'ep:m1:42'])
})

test('extractMemories records taskSource and runAutoDream unions sources across merges and exact duplicates', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 25, 2, 0, 0)

  const extracted = await extractMemories({
    dataDir: home,
    scopeKey,
    sessionId: 'ses-1',
    now: () => nowMs,
    historyStore: {
      async getConversationTurnsSince() {
        return [
          { id: 1, sessionId: 'ses-1', seq: 1, kind: 'user', role: 'user', text: 'Use pnpm for frontend.', taskSource: 'work:root-a' },
          { id: 2, sessionId: 'ses-1', seq: 2, kind: 'assistant', role: 'assistant', text: 'Got it.', taskSource: 'work:root-a' },
        ]
      },
    },
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'feedback_pnpm.md', name: 'Use pnpm', description: 'Use pnpm', type: 'feedback', content: 'Run pnpm instead of npm.' },
        ],
      }),
    }),
  })
  assert.equal(extracted.ran, true)
  assert.deepEqual(readMemoryFile(home, scopeKey, 'feedback_pnpm.md')?.sources, ['work:root-a'])

  // Merge two distinct files from independent tasks into one canonical file
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_deploy_a.md',
    name: 'Deploy A',
    description: 'Run lint before deploy',
    type: 'feedback',
    sources: ['work:w-1'],
    content: 'Always run deploy lint check before tagging.',
  }, { nowMs })
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_deploy_b.md',
    name: 'Deploy B',
    description: 'Run tests before deploy',
    type: 'feedback',
    sources: ['work:w-2'],
    content: 'Always run deploy unit tests before tagging.',
  }, { nowMs })

  // Exact duplicate pair from two independent tasks
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_dup_1.md',
    name: 'Exact Dup',
    description: 'Same rule',
    type: 'feedback',
    sources: ['ep:m1:10'],
    content: 'Keep commit messages concise and factual.',
  }, { nowMs })
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_dup_2.md',
    name: 'Exact Dup Copy',
    description: 'Same rule copy',
    type: 'feedback',
    sources: ['ep:m1:99'],
    content: 'Keep commit messages concise and factual.',
  }, { nowMs: nowMs + 10 })

  const dreamed = await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'feedback_deploy_canonical.md', name: 'Deploy Checklist', description: 'Lint and test before deploy', type: 'feedback', content: 'Always run deploy lint check and unit tests before tagging.' },
          { action: 'delete', file: 'feedback_deploy_a.md' },
          { action: 'delete', file: 'feedback_deploy_b.md' },
        ],
        summary: 'Merged deploy rules.',
        proposal_hints: [],
      }),
    }),
  })
  assert.equal(dreamed.ran, true)
  assert.deepEqual(readMemoryFile(home, scopeKey, 'feedback_deploy_canonical.md')?.sources, ['work:w-1', 'work:w-2'])
  const keptDup = readMemoryFile(home, scopeKey, 'feedback_dup_1.md') ?? readMemoryFile(home, scopeKey, 'feedback_dup_2.md')
  assert.ok(keptDup)
  assert.deepEqual([...keptDup.sources].sort(), ['ep:m1:10', 'ep:m1:99'])
})

test('H1/H2/M5 regressions: forged op.sources ignored, unrelated rename does not inherit, split extraction by taskSource, exact-dup delete not resurrected, and 32-cap shifts', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:m1'
  const nowMs = Date.UTC(2026, 11, 25, 3, 0, 0)

  // H1: model-supplied op.sources must be ignored; deleting unrelated feedback file must not transfer sources
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_release_old.md',
    name: 'Release Rule',
    description: 'Run release checks',
    type: 'feedback',
    sources: ['work:rel-1', 'work:rel-2'],
    content: 'Verify release artifacts before tagging.',
  }, { nowMs })

  await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'feedback_release_old.md', name: 'Release Rule', description: 'Run release checks', type: 'feedback', content: 'Verify release artifacts before tagging.', sources: ['work:forged-unseen'] },
          { action: 'delete', file: 'feedback_release_old.md' },
          { action: 'upsert', file: 'feedback_green_tea.md', name: 'Green Tea', description: 'Likes green tea', type: 'feedback', content: 'User prefers drinking green tea in the afternoon.' },
        ],
        summary: 'Test H1',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, scopeKey, 'feedback_green_tea.md')?.sources, [])

  // Also test upsert with forged op.sources on an existing record
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_one_src.md',
    name: 'One Src',
    description: 'Single source',
    type: 'feedback',
    sources: ['work:real-1'],
    content: 'Single source rule.',
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 2000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'feedback_one_src.md', name: 'One Src', description: 'Single source', type: 'feedback', content: 'Single source rule updated.', sources: ['work:forged-2'] },
        ],
        summary: 'Forged source check',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, scopeKey, 'feedback_one_src.md')?.sources, ['work:real-1'])

  // H2: extraction splits batches by taskSource and advances cursor only to included events
  const h2Scope = 'bot:h2'
  const h2Events = [
    { id: 1, sessionId: 'ses-h2', seq: 1, kind: 'user', role: 'user', text: 'Release rule: ' + 'x'.repeat(100), taskSource: 'ep:h2:1' },
    { id: 2, sessionId: 'ses-h2', seq: 2, kind: 'user', role: 'user', text: 'Green tea preference', taskSource: 'ep:h2:2' },
  ]
  const seenPrompts = []
  let callIdx = 0
  const exRes = await extractMemories({
    dataDir: home,
    scopeKey: h2Scope,
    sessionId: 'ses-h2',
    now: () => nowMs,
    historyStore: {
      async getConversationTurnsSince(_scope, _sid, afterCursor) {
        return h2Events.filter(ev => ev.id > afterCursor)
      },
    },
    complete: async (_ctx, msgs) => {
      seenPrompts.push(msgs[0].content[0].text)
      callIdx += 1
      if (callIdx === 1) {
        return {
          reply: JSON.stringify({
            operations: [{ action: 'upsert', file: 'feedback_h2_rel.md', name: 'H2 Rel', description: 'Rel rule', type: 'feedback', content: 'Release rule.' }],
          }),
        }
      }
      return { reply: JSON.stringify({ operations: [] }) }
    },
  })
  assert.equal(exRes.ran, true)
  assert.equal(seenPrompts.length, 2)
  assert.equal(seenPrompts[0].includes('Green tea preference'), false)
  assert.deepEqual(readMemoryFile(home, h2Scope, 'feedback_h2_rel.md')?.sources, ['ep:h2:1'])

  // M5: explicit delete of duplicate keeper must NOT be resurrected
  const m5Scope = 'bot:m5'
  writeMemoryFile(home, m5Scope, {
    file: 'feedback_k1.md', name: 'K1', description: 'Same', type: 'feedback',
    sources: ['work:a'], content: 'Duplicate content to delete entirely.',
  }, { nowMs })
  writeMemoryFile(home, m5Scope, {
    file: 'feedback_k2.md', name: 'K2', description: 'Same', type: 'feedback',
    sources: ['work:b'], content: 'Duplicate content to delete entirely.',
  }, { nowMs: nowMs + 10 })
  await runAutoDream({
    dataDir: home,
    scopeKey: m5Scope,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [{ action: 'delete', file: 'feedback_k2.md' }],
        summary: 'Delete dup keeper',
        proposal_hints: [],
      }),
    }),
  })
  assert.equal(readMemoryFile(home, m5Scope, 'feedback_k1.md'), null)
  assert.equal(readMemoryFile(home, m5Scope, 'feedback_k2.md'), null)

  // M5: 32-source cap still shifts in new 33rd source on exact-dup merge
  const m5CapScope = 'bot:m5cap'
  const full32 = Array.from({ length: 32 }, (_, i) => `work:s${i + 1}`)
  writeMemoryFile(home, m5CapScope, {
    file: 'feedback_cap_a.md', name: 'Cap A', description: 'Cap', type: 'feedback',
    sources: full32, content: 'Capped duplicate rule body.',
  }, { nowMs: nowMs + 50 })
  writeMemoryFile(home, m5CapScope, {
    file: 'feedback_cap_b.md', name: 'Cap B', description: 'Cap', type: 'feedback',
    sources: ['work:s33'], content: 'Capped duplicate rule body.',
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey: m5CapScope,
    force: true,
    now: () => nowMs + 2000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({ operations: [], summary: 'Merge cap', proposal_hints: [] }),
    }),
  })
  const keptCap = readMemoryFile(home, m5CapScope, 'feedback_cap_a.md')
  assert.ok(keptCap)
  assert.equal(keptCap.sources.length, 32)
  assert.equal(keptCap.sources[0], 'work:s2')
  assert.equal(keptCap.sources[31], 'work:s33')
})

test('Round 3 H1/H7: generic title does not inherit sources and secret memories/summaries stay masked', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:r3'
  const nowMs = Date.UTC(2026, 11, 25, 14, 0, 0)

  // H1: same generic name "User preference" with unrelated body must NOT transfer sources
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_email.md',
    name: 'User preference',
    description: 'Email style',
    type: 'feedback',
    sources: ['work:a', 'work:b'],
    content: 'Send short emails.',
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'delete', file: 'feedback_email.md' },
          { action: 'upsert', file: 'feedback_tea.md', name: 'User preference', description: 'Tea habit', type: 'feedback', content: 'Drink green tea.' },
        ],
        summary: 'Switched notes',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, scopeKey, 'feedback_tea.md')?.sources, [])

  // H7: newly-secret old memory masked in extractMemories, excluded from runAutoDream prompt & MEMORY.md, and secret summary cleared
  const secretScope = 'bot:r3sec'
  const secretVal = 'LATER_DREAM_SECRET_99'
  const extraSecretCheck = text => String(text ?? '').includes(secretVal)
  writeMemoryFile(home, secretScope, {
    file: 'feedback_old_secret.md',
    name: `Key ${secretVal}`,
    description: `Desc ${secretVal}`,
    type: 'feedback',
    content: `Body holds ${secretVal}.`,
  }, { nowMs })

  const extractPrompts = []
  await extractMemories({
    dataDir: home,
    scopeKey: secretScope,
    sessionId: 'ses-sec',
    now: () => nowMs + 500,
    extraSecretCheck,
    historyStore: {
      async getConversationTurnsSince() {
        return [{ id: 1, sessionId: 'ses-sec', seq: 1, kind: 'user', role: 'user', text: 'Keep replies brief.', taskSource: 'ep:r3:1' }]
      },
    },
    complete: async (_ctx, msgs) => {
      extractPrompts.push(msgs[0].content[0].text)
      return { reply: JSON.stringify({ operations: [] }) }
    },
  })
  assert.equal(extractPrompts.length, 1)
  assert.equal(extractPrompts[0].includes(secretVal), false)
  assert.equal(extractPrompts[0].includes('feedback_old_secret.md'), false)

  // When only secret-bearing memory exists and there are no events, Dream skips LLM entirely.
  const onlySecretPrompts = []
  const onlySecretRes = await runAutoDream({
    dataDir: home,
    scopeKey: secretScope,
    force: true,
    now: () => nowMs + 1500,
    extraSecretCheck,
    historyStore: fakeHistory({ events: [] }),
    complete: async (_ctx, msgs) => {
      onlySecretPrompts.push(msgs[0].content[0].text)
      return { reply: JSON.stringify({ operations: [], summary: 'none', proposal_hints: [] }) }
    },
  })
  assert.equal(onlySecretRes.ran, true)
  assert.equal(onlySecretPrompts.length, 0)
  assert.ok(readMemoryFile(home, secretScope, 'feedback_old_secret.md'))

  // With a benign sibling file present, Dream calls LLM without leaking the secret file or MEMORY.md line, and clears secret summaries.
  writeMemoryFile(home, secretScope, {
    file: 'feedback_benign.md',
    name: 'Benign Style',
    description: 'Short updates',
    type: 'feedback',
    content: 'Keep status updates short.',
  }, { nowMs })
  const dreamPrompts = []
  const dreamRes = await runAutoDream({
    dataDir: home,
    scopeKey: secretScope,
    force: true,
    now: () => nowMs + 2000,
    extraSecretCheck,
    historyStore: fakeHistory({ events: [] }),
    complete: async (_ctx, msgs) => {
      dreamPrompts.push(msgs[0].content[0].text)
      return {
        reply: JSON.stringify({
          operations: [{ action: 'delete', file: 'feedback_old_secret.md' }],
          summary: `Consolidated ${secretVal}`,
          proposal_hints: [],
        }),
      }
    },
  })
  assert.equal(dreamRes.ran, true)
  assert.equal(dreamPrompts.length, 1)
  assert.equal(dreamPrompts[0].includes(secretVal), false)
  assert.equal(dreamPrompts[0].includes('feedback_old_secret.md'), false)
  assert.equal(dreamRes.summary, '')
  assert.ok(readMemoryFile(home, secretScope, 'feedback_old_secret.md'), 'secret-bearing memory must stay protected from deletion')
})

test('Round 4 H1/H7: year or description-only overlap does not inherit sources; implicit upsert cannot overwrite secret memory', async t => {
  const { home } = tempHome(t)
  const scopeKey = 'bot:r4h1'
  const nowMs = Date.UTC(2026, 11, 25, 16, 0, 0)

  // H1: sharing year "2026" or description template "Workday routine" must NOT inherit sources
  writeMemoryFile(home, scopeKey, {
    file: 'feedback_email_2026.md',
    name: 'Email Pref',
    description: 'Email style 2026',
    type: 'feedback',
    sources: ['work:a', 'work:b'],
    content: 'Send short emails.',
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'delete', file: 'feedback_email_2026.md' },
          { action: 'upsert', file: 'feedback_tea_2026.md', name: 'Tea Pref', description: 'Tea habit 2026', type: 'feedback', content: 'Drink green tea.' },
        ],
        summary: 'Year overlap',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, scopeKey, 'feedback_tea_2026.md')?.sources, [])

  const routineScope = 'bot:r4routine'
  writeMemoryFile(home, routineScope, {
    file: 'feedback_email_r.md',
    name: 'Email',
    description: 'Workday routine',
    type: 'feedback',
    sources: ['work:r1', 'work:r2'],
    content: 'Send short emails.',
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey: routineScope,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'delete', file: 'feedback_email_r.md' },
          { action: 'upsert', file: 'feedback_tea_r.md', name: 'Tea', description: 'Workday routine', type: 'feedback', content: 'Drink green tea.' },
        ],
        summary: 'Routine overlap',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, routineScope, 'feedback_tea_r.md')?.sources, [])

  // H7: implicit-filename upsert in extractMemories must NOT overwrite temporarily-protected secret memory
  const secScope = 'bot:r4implicit'
  const secTok = 'IMPLICIT_SECRET_TOKEN_77'
  const fnTok = 'fname_secret_88'
  const extraSecretCheck = text => String(text ?? '').includes(secTok) || String(text ?? '').includes(fnTok)
  writeMemoryFile(home, secScope, {
    file: 'feedback_release_testing.md',
    name: 'Release testing',
    description: 'Protected desc',
    type: 'feedback',
    content: `Original ${secTok}.`,
  }, { nowMs })
  writeMemoryFile(home, secScope, {
    file: `feedback_${fnTok.toLowerCase()}.md`,
    name: 'Benign Name',
    description: 'Benign desc',
    type: 'feedback',
    content: 'Benign body.',
  }, { nowMs })
  const prompts = []
  await extractMemories({
    dataDir: home,
    scopeKey: secScope,
    sessionId: 'ses-imp',
    now: () => nowMs + 500,
    extraSecretCheck,
    historyStore: {
      async getConversationTurnsSince() {
        return [{ id: 1, sessionId: 'ses-imp', seq: 1, kind: 'user', role: 'user', text: 'Run tests.', taskSource: 'ep:imp:1' }]
      },
    },
    complete: async (_ctx, msgs) => {
      prompts.push(msgs[0].content[0].text)
      return {
        reply: JSON.stringify({
          operations: [
            { action: 'upsert', name: 'Release testing', type: 'feedback', description: 'Safe overwrite', content: 'Overwritten body.' },
          ],
        }),
      }
    },
  })
  assert.equal(prompts[0].includes(fnTok.toLowerCase()), false)
  assert.equal(prompts[0].includes(secTok), false)
  assert.match(readMemoryFile(home, secScope, 'feedback_release_testing.md')?.content ?? '', /IMPLICIT_SECRET_TOKEN_77/)
})

test('Round 5 H1/H7: temporal/version/prerelease tokens do not merge sources; workspace secrets stay out of Dream prompt', async t => {
  const { home } = tempHome(t)
  const nowMs = Date.UTC(2026, 11, 25, 17, 0, 0)
  const cases = [
    { id: 'bot:r5c1', d1: 'Workday routine', c1: 'Send short emails. 2026', d2: 'Workday routine', c2: 'Drink green tea. 2026' },
    { id: 'bot:r5c2', d1: 'Email note', c1: 'Send short emails. 2026-12-25 v2.1.0', d2: 'Tea note', c2: 'Drink green tea. 2026-12-25 v2.1.0' },
    { id: 'bot:r5c3', d1: 'Email note', c1: 'Send short emails. v2.1.0-beta', d2: 'Tea note', c2: 'Drink green tea. v2.1.0-beta' },
    { id: 'bot:r5c4', d1: 'Email', c1: 'Send short emails. v2.1.0-beta+build.2026 v3.0.0+build.2027', d2: 'Tea', c2: 'Drink green tea. v2.1.0-beta+build.2026 v3.0.0+build.2027' },
    { id: 'bot:r5c5', d1: 'Email', c1: '每天工作日发送简短邮件。', d2: 'Tea', c2: '每天工作日喝绿茶。' },
  ]
  for (const tc of cases) {
    writeMemoryFile(home, tc.id, {
      file: 'feedback_email.md', name: 'Email', description: tc.d1, type: 'feedback',
      sources: ['work:a', 'work:b'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home,
      scopeKey: tc.id,
      force: true,
      now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_email.md' },
            { action: 'upsert', file: 'feedback_tea.md', name: 'Tea', description: tc.d2, type: 'feedback', content: tc.c2 },
          ],
          summary: 'Unrelated swap',
          proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, tc.id, 'feedback_tea.md')?.sources, [], `expected empty sources for ${tc.id}`)
  }

  // H7 workspace secret excluded from extractMemories and runAutoDream prompts
  const wsScope = 'bot:r5ws'
  const wsTok = 'WS_SECRET_TOKEN_99'
  const extraSecretCheck = text => String(text ?? '').includes(wsTok)
  writeMemoryFile(home, wsScope, {
    file: 'project_ws_secret.md', name: 'Safe Name', description: 'Safe desc',
    type: 'project', workspace: `repo-${wsTok}`, content: 'Safe body.',
  }, { nowMs })
  writeMemoryFile(home, wsScope, {
    file: 'feedback_safe_sibling.md', name: 'Safe Sibling', description: 'Safe sibling',
    type: 'feedback', content: 'Keep updates factual.',
  }, { nowMs })

  const exPrompts = []
  await extractMemories({
    dataDir: home,
    scopeKey: wsScope,
    sessionId: 'ses-ws',
    now: () => nowMs + 500,
    extraSecretCheck,
    historyStore: {
      async getConversationTurnsSince() {
        return [{ id: 1, sessionId: 'ses-ws', seq: 1, kind: 'user', role: 'user', text: 'Note it.', taskSource: 'ep:ws:1' }]
      },
    },
    complete: async (_ctx, msgs) => {
      exPrompts.push(msgs[0].content[0].text)
      return { reply: JSON.stringify({ operations: [] }) }
    },
  })
  assert.equal(exPrompts[0].includes(wsTok), false)

  const drPrompts = []
  await runAutoDream({
    dataDir: home,
    scopeKey: wsScope,
    force: true,
    now: () => nowMs + 2000,
    extraSecretCheck,
    historyStore: fakeHistory({ events: [] }),
    complete: async (_ctx, msgs) => {
      drPrompts.push(msgs[0].content[0].text)
      return { reply: JSON.stringify({ operations: [], summary: 'ok', proposal_hints: [] }) }
    },
  })
  assert.equal(drPrompts.length, 1)
  assert.equal(drPrompts[0].includes(wsTok), false)
  assert.equal(drPrompts[0].includes('project_ws_secret.md'), false)
})

test('Round 6 H1/H7: temporal phrases & opposite rules do not merge; exact-content rename preserves sources; late Dream secrets stay masked & immutable', async t => {
  const { home } = tempHome(t)
  const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0)

  const nonMergeCases = [
    { id: 'bot:r6m1', c1: '星期一发送简短邮件。', c2: '星期一喝绿茶。' },
    { id: 'bot:r6m2', c1: 'Send short emails every single day.', c2: 'Drink green tea every single day.' },
    { id: 'bot:r6m3', c1: 'Send short emails from 9am to 11am.', c2: 'Drink green tea from 9am to 11am.' },
    { id: 'bot:r6m4', c1: 'Always run integration tests.', c2: 'Never run integration tests.' },
  ]
  for (const tc of nonMergeCases) {
    writeMemoryFile(home, tc.id, {
      file: 'feedback_email.md', name: 'Email', description: 'Email', type: 'feedback',
      sources: ['work:a', 'work:b'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home,
      scopeKey: tc.id,
      force: true,
      now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_email.md' },
            { action: 'upsert', file: 'feedback_tea.md', name: 'Tea', description: 'Tea', type: 'feedback', content: tc.c2 },
          ],
          summary: 'Swap',
          proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, tc.id, 'feedback_tea.md')?.sources, [], `expected [] for ${tc.id}`)
  }

  // Exact-content rename preserves sources even with only 1 content token
  const renameScope = 'bot:r6rename'
  writeMemoryFile(home, renameScope, {
    file: 'feedback_pnpm.md', name: 'Package manager', description: 'Use pnpm', type: 'feedback',
    sources: ['work:p1', 'work:p2'], content: 'Use pnpm.',
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey: renameScope,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'delete', file: 'feedback_pnpm.md' },
          { action: 'upsert', file: 'feedback_manager.md', name: 'Package manager', description: 'Use pnpm', type: 'feedback', content: 'Use pnpm.' },
        ],
        summary: 'Rename',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, renameScope, 'feedback_manager.md')?.sources, ['work:p1', 'work:p2'])

  // H7: secret registered during getRecentScopeEvents stays out of Dream prompt and is not overwritten
  const histScope = 'bot:r6hist'
  const histTok = 'HIST_LATE_SECRET_11'
  let histActive = false
  const histCheck = text => histActive && String(text ?? '').includes(histTok)
  writeMemoryFile(home, histScope, {
    file: 'feedback_hist_sec.md', name: 'Hist', description: 'Hist', type: 'feedback',
    content: `Legacy body ${histTok}.`,
  }, { nowMs })
  writeMemoryFile(home, histScope, {
    file: 'feedback_hist_ok.md', name: 'Ok', description: 'Ok', type: 'feedback',
    content: 'Benign sibling entry.',
  }, { nowMs })
  const histPrompts = []
  await runAutoDream({
    dataDir: home,
    scopeKey: histScope,
    force: true,
    now: () => nowMs + 1000,
    extraSecretCheck: histCheck,
    historyStore: {
      async getActivitySince() { return { touchedSessions: 0, touchedTurns: 0, touchedCompactions: 0, maxEventId: 0 } },
      async getCompactionsSince() { return [] },
      async getRecentScopeEvents() { histActive = true; return [] },
    },
    complete: async (_ctx, msgs) => {
      histPrompts.push(msgs[0].content[0].text)
      return {
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_hist_sec.md', name: 'Hist', description: 'Safe', type: 'feedback', content: 'Overwritten.' }],
          summary: 's',
          proposal_hints: [],
        }),
      }
    },
  })
  assert.equal(histPrompts.length, 1)
  assert.equal(histPrompts[0].includes(histTok), false)
  assert.match(readMemoryFile(home, histScope, 'feedback_hist_sec.md')?.content ?? '', /HIST_LATE_SECRET_11/)

  // H7: secret registered during complete() cannot be overwritten or deleted on disk
  const compScope = 'bot:r6comp'
  const compTok = 'COMP_LATE_SECRET_22'
  let compActive = false
  const compCheck = text => compActive && String(text ?? '').includes(compTok)
  writeMemoryFile(home, compScope, {
    file: 'feedback_comp_sec.md', name: 'Comp', description: 'Comp', type: 'feedback',
    content: `Legacy body ${compTok}.`,
  }, { nowMs })
  await runAutoDream({
    dataDir: home,
    scopeKey: compScope,
    force: true,
    now: () => nowMs + 1000,
    extraSecretCheck: compCheck,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => {
      compActive = true
      return {
        reply: JSON.stringify({
          operations: [
            { action: 'upsert', file: 'feedback_comp_sec.md', name: 'Comp', description: 'Safe', type: 'feedback', content: 'Overwritten.' },
            { action: 'delete', file: 'feedback_comp_sec.md' },
          ],
          summary: 's',
          proposal_hints: [],
        }),
      }
    },
  })
  assert.match(readMemoryFile(home, compScope, 'feedback_comp_sec.md')?.content ?? '', /COMP_LATE_SECRET_22/)
})

test('Round 7 H1/H7: dedup polarity, cross-ws overwrite clear, exact-rename compound/short-title, param flips, and secret filename/defaultWorkspace', async t => {
  const { home } = tempHome(t)
  const nowMs = Date.UTC(2026, 11, 25, 19, 0, 0)

  // H1: exact-duplicate auto-dedup must NOT merge opposite descriptions sharing boilerplate body
  const dupPolScope = 'bot:r7duppol'
  writeMemoryFile(home, dupPolScope, {
    file: 'feedback_pol_a.md', name: 'Policy A', description: 'Always run tests.', type: 'feedback',
    workspace: 'repo-a', sources: ['work:x'], content: 'Follow this policy.',
  }, { nowMs })
  writeMemoryFile(home, dupPolScope, {
    file: 'feedback_pol_b.md', name: 'Policy B', description: 'Never run tests.', type: 'feedback',
    workspace: 'repo-a', sources: ['work:y'], content: 'Follow this policy.',
  }, { nowMs: nowMs + 10 })
  const dupPolRes = await runAutoDream({
    dataDir: home,
    scopeKey: dupPolScope,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({ reply: JSON.stringify({ operations: [], summary: 'noop', proposal_hints: [] }) }),
  })
  assert.equal(dupPolRes.deleted, 0)
  assert.deepEqual(readMemoryFile(home, dupPolScope, 'feedback_pol_a.md')?.sources, ['work:x'])
  assert.deepEqual(readMemoryFile(home, dupPolScope, 'feedback_pol_b.md')?.sources, ['work:y'])

  // H1: in-place overwrite across workspace / unrelated body clears prev and dup sources on disk
  const wsSwapScope = 'bot:r7wsswap'
  writeMemoryFile(home, wsSwapScope, {
    file: 'feedback_keep.md', name: 'Tests', description: 'Always run tests.', type: 'feedback',
    workspace: 'repo-a', sources: ['work:x'], content: 'Follow this policy.',
  }, { nowMs })
  writeMemoryFile(home, wsSwapScope, {
    file: 'feedback_dup_keep.md', name: 'Tests dup', description: 'Always run tests.', type: 'feedback',
    workspace: 'repo-a', sources: ['work:y'], content: 'Follow this policy.',
  }, { nowMs: nowMs + 10 })
  await runAutoDream({
    dataDir: home,
    scopeKey: wsSwapScope,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          {
            action: 'upsert', file: 'feedback_keep.md', name: 'Tea', description: 'Tea habit',
            type: 'feedback', workspace: 'repo-b', content: 'Drink green tea.',
          },
        ],
        summary: 'unrelated overwrite',
        proposal_hints: [],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, wsSwapScope, 'feedback_keep.md')?.sources, [])

  // H1: exact-content renames preserve sources for short noun title & compound rule
  const exactCases = [
    { id: 'bot:r7ex1', desc: 'Logs', content: 'Never share logs.' },
    { id: 'bot:r7ex2', desc: 'Test policy', content: 'Run public tests and never run private tests.' },
  ]
  for (const tc of exactCases) {
    writeMemoryFile(home, tc.id, {
      file: 'feedback_old.md', name: 'Old', description: tc.desc, type: 'feedback',
      sources: ['work:e1', 'work:e2'], content: tc.content,
    }, { nowMs })
    await runAutoDream({
      dataDir: home,
      scopeKey: tc.id,
      force: true,
      now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_old.md' },
            { action: 'upsert', file: 'feedback_new.md', name: 'New', description: tc.desc, type: 'feedback', content: tc.content },
          ],
          summary: 'rename',
          proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, tc.id, 'feedback_new.md')?.sources, ['work:e1', 'work:e2'], `exact rename failed for ${tc.id}`)
  }

  // H1: parameter / recipient / order flips clear sources
  const flipCases = [
    { id: 'bot:r7f1', c1: 'Use port 8000 for staging.', c2: 'Use port 9000 for staging.' },
    { id: 'bot:r7f2', c1: 'Send release reports to Alice.', c2: 'Send release reports to Bob.' },
    { id: 'bot:r7f3', c1: 'Run integration tests before release.', c2: 'Run integration tests after release.' },
  ]
  for (const tc of flipCases) {
    writeMemoryFile(home, tc.id, {
      file: 'feedback_orig.md', name: 'Rule', description: 'Rule', type: 'feedback',
      sources: ['work:f1', 'work:f2'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home,
      scopeKey: tc.id,
      force: true,
      now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_orig.md' },
            { action: 'upsert', file: 'feedback_mut.md', name: 'Rule', description: 'Rule', type: 'feedback', content: tc.c2 },
          ],
          summary: 'mutate',
          proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, tc.id, 'feedback_mut.md')?.sources, [], `flip inherited sources for ${tc.id}`)
  }

  // H7: secret new filename excluded from dryRun preview & normal Dream; writeMemoryFile rejects secret filename & implicit defaultWorkspace while preserving PINNED_MEMORY
  const fnScope = 'bot:r7fn'
  const fnTok = 'fn_sec_r7_99'
  const wsTok = 'ws_sec_r7_88'
  const check = text => String(text ?? '').toLowerCase().includes(fnTok) || String(text ?? '').toLowerCase().includes(wsTok)
  writeMemoryFile(home, fnScope, {
    file: 'feedback_safe.md', name: 'Safe', description: 'Safe', type: 'feedback', content: 'Safe rule.',
  }, { nowMs })
  const dryRes = await runAutoDream({
    dataDir: home,
    scopeKey: fnScope,
    dryRun: true,
    skipGates: true,
    now: () => nowMs + 1000,
    extraSecretCheck: check,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: `feedback_${fnTok}.md`, name: 'Innocent', description: 'Innocent', type: 'feedback', content: 'Innocent.' },
        ],
        summary: 's',
        proposal_hints: [{ kind: 'skill', topic: 'T', rationale: 'R', evidenceFiles: [`feedback_${fnTok}.md`, 'feedback_safe.md'] }],
      }),
    }),
  })
  assert.equal(dryRes.plan.items.length, 0)
  assert.deepEqual(dryRes.proposalHints[0].evidenceFiles, ['feedback_safe.md'])
  await runAutoDream({
    dataDir: home,
    scopeKey: fnScope,
    force: true,
    now: () => nowMs + 2000,
    extraSecretCheck: check,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: `feedback_${fnTok}.md`, name: 'Innocent', description: 'Innocent', type: 'feedback', content: 'Innocent.' },
        ],
        summary: 's',
        proposal_hints: [],
      }),
    }),
  })
  assert.equal(readMemoryFile(home, fnScope, `feedback_${fnTok}.md`), null)
  assert.throws(
    () => writeMemoryFile(home, fnScope, {
      file: `feedback_${fnTok}.md`, name: 'Safe', description: 'Safe', type: 'feedback', content: 'Safe.',
    }, { nowMs, extraSecretCheck: check }),
    err => err?.code === 'SECRET_DETECTED',
  )
  assert.throws(
    () => writeMemoryFile(home, fnScope, {
      file: 'project_ws_implicit.md', name: 'Proj', description: 'Proj', type: 'project', content: 'Fact.',
    }, { nowMs, extraSecretCheck: check, defaultWorkspace: `repo-${wsTok}` }),
    err => err?.code === 'SECRET_DETECTED',
  )
  writeMemoryFile(home, fnScope, {
    file: `feedback_existing_${fnTok}.md`, name: 'Preexisting', description: 'Pre', type: 'feedback', content: 'Keep.',
  }, { nowMs })
  assert.throws(
    () => writeMemoryFile(home, fnScope, {
      file: `feedback_existing_${fnTok}.md`, name: 'Overwrite', description: 'Overwrite', type: 'feedback', content: 'New.',
    }, { nowMs, protectPinned: true, extraSecretCheck: check }),
    err => err?.code === 'PINNED_MEMORY',
  )
})

test('Round 8 H1/H7: version/label/unit/day/route flips, desc-diff dedup, extractMemories overwrite source clear, secret evidenceFiles drop, and async isRecentlyDeleted secret guard', async t => {
  const { home } = tempHome(t)
  const nowMs = Date.UTC(2026, 11, 25, 20, 0, 0)

  const flipPairs = [
    { id: 'v', c1: 'Use Node v18.', c2: 'Use Node v20.', both: true },
    { id: 'plan', c1: 'Use plan A.', c2: 'Use plan B.', both: true },
    { id: 'unit', c1: 'Use a 5 second timeout.', c2: 'Use a 5 minute timeout.', both: true },
    { id: 'day', c1: 'Release on Monday.', c2: 'Release on Friday.', both: true },
    { id: 'route', c1: 'Route port 8000 to 9000.', c2: 'Route port 9000 to 8000.', both: false },
  ]
  for (const tc of flipPairs) {
    // Delete + create
    const s1 = `bot:r8del_${tc.id}`
    writeMemoryFile(home, s1, {
      file: 'feedback_old.md', name: 'Rule', description: 'Rule', type: 'feedback',
      sources: ['work:x', 'work:y'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home,
      scopeKey: s1,
      force: true,
      now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_old.md' },
            { action: 'upsert', file: 'feedback_new.md', name: 'Rule', description: 'Rule', type: 'feedback', content: tc.c2 },
          ],
          summary: 'flip',
          proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s1, 'feedback_new.md')?.sources, [], `del+create inherited for ${tc.id}`)

    if (tc.both) {
      // Same-file overwrite
      const s2 = `bot:r8ov_${tc.id}`
      writeMemoryFile(home, s2, {
        file: 'feedback_same.md', name: 'Rule', description: 'Rule', type: 'feedback',
        sources: ['work:x', 'work:y'], content: tc.c1,
      }, { nowMs })
      await runAutoDream({
        dataDir: home,
        scopeKey: s2,
        force: true,
        now: () => nowMs + 1000,
        historyStore: fakeHistory({ events: [] }),
        complete: async () => ({
          reply: JSON.stringify({
            operations: [
              { action: 'upsert', file: 'feedback_same.md', name: 'Rule', description: 'Rule', type: 'feedback', content: tc.c2 },
            ],
            summary: 'overwrite',
            proposal_hints: [],
          }),
        }),
      })
      assert.deepEqual(readMemoryFile(home, s2, 'feedback_same.md')?.sources, [], `overwrite inherited for ${tc.id}`)
    }
  }

  // H1: exact-duplicate auto-dedup must preserve records with different recipients in description even on multi-word body
  const dedupScope = 'bot:r8dedup'
  writeMemoryFile(home, dedupScope, {
    file: 'feedback_alice.md', name: 'Checklist A', description: 'Send reports to Alice.', type: 'feedback',
    sources: ['work:a'], content: 'Use this release checklist.',
  }, { nowMs })
  writeMemoryFile(home, dedupScope, {
    file: 'feedback_bob.md', name: 'Checklist B', description: 'Send reports to Bob.', type: 'feedback',
    sources: ['work:b'], content: 'Use this release checklist.',
  }, { nowMs: nowMs + 10 })
  const dedupRes = await runAutoDream({
    dataDir: home,
    scopeKey: dedupScope,
    force: true,
    now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({ reply: JSON.stringify({ operations: [], summary: 'noop', proposal_hints: [] }) }),
  })
  assert.equal(dedupRes.deleted, 0)
  assert.deepEqual(readMemoryFile(home, dedupScope, 'feedback_alice.md')?.sources, ['work:a'])
  assert.deepEqual(readMemoryFile(home, dedupScope, 'feedback_bob.md')?.sources, ['work:b'])

  // H1: extractMemories overwriting same file with unrelated content must replace old sources with batchSources
  const exScope = 'bot:r8ex'
  writeMemoryFile(home, exScope, {
    file: 'feedback_release.md', name: 'Release', description: 'Tests', type: 'feedback',
    sources: ['work:x'], content: 'Always run integration tests.',
  }, { nowMs })
  await extractMemories({
    dataDir: home,
    scopeKey: exScope,
    sessionId: 'ses-r8',
    now: () => nowMs + 1000,
    historyStore: {
      async getConversationTurnsSince() {
        return [{ id: 1, sessionId: 'ses-r8', seq: 1, kind: 'user', role: 'user', text: 'Drink green tea.', taskSource: 'work:y' }]
      },
    },
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: 'feedback_release.md', name: 'Tea', description: 'Tea', type: 'feedback', content: 'Drink green tea.' },
        ],
      }),
    }),
  })
  assert.deepEqual(readMemoryFile(home, exScope, 'feedback_release.md')?.sources, ['work:y'])

  // H7: hint with sole secret evidenceFile is dropped; secret registered inside async isRecentlyDeleted excluded from dryRun.plan.items
  const h7Scope = 'bot:r8h7'
  const lateFnTok = 'r8_late_fn_77'
  let lateActive = false
  const lateCheck = text => lateActive && String(text ?? '').toLowerCase().includes(lateFnTok)
  writeMemoryFile(home, h7Scope, {
    file: 'feedback_safe.md', name: 'Daily', description: 'Daily', type: 'feedback',
    sources: ['work:d1', 'work:d2'], content: 'Keep notes daily.',
  }, { nowMs })
  const lateDry = await runAutoDream({
    dataDir: home,
    scopeKey: h7Scope,
    dryRun: true,
    skipGates: true,
    now: () => nowMs + 1000,
    extraSecretCheck: text => String(text ?? '').toLowerCase().includes('only_sec_file') || lateCheck(text),
    historyStore: fakeHistory({ events: [] }),
    async isRecentlyDeleted() {
      lateActive = true
      return false
    },
    complete: async () => ({
      reply: JSON.stringify({
        operations: [
          { action: 'upsert', file: `feedback_${lateFnTok}.md`, name: 'Late', description: 'Late', type: 'feedback', content: 'Safe body.' },
        ],
        summary: 's',
        proposal_hints: [
          { kind: 'skill', topic: 'daily', rationale: 'r', evidenceFiles: ['feedback_only_sec_file.md'] },
        ],
      }),
    }),
  })
  assert.equal(lateDry.plan.items.length, 0)
  assert.equal(lateDry.proposalHints.length, 0)
})

test('Round 9 H1: comparators, signs, contrastive instead-of, swapped roles, trailing-dot versions, and multi-env clauses', async t => {
  const { home } = tempHome(t)
  const nowMs = Date.UTC(2026, 11, 25, 21, 0, 0)

  const conflictSwaps = [
    { id: 'cpu', c1: 'Alert when CPU > 80%.', c2: 'Alert when CPU < 80%.' },
    { id: 'to', c1: 'Keep timeout <= 5s.', c2: 'Keep timeout >= 5s.' },
    { id: 'off', c1: 'Use offset -5.', c2: 'Use offset 5.' },
    { id: 'instead', c1: 'Deploy on port 8000 with 3 workers.', c2: 'Deploy on port 9000 instead of port 8000 with 3 workers.' },
  ]
  for (const tc of conflictSwaps) {
    // Dream same-file overwrite
    const s1 = `bot:r9ov_${tc.id}`
    writeMemoryFile(home, s1, {
      file: 'feedback_r9.md', name: 'Rule', description: 'Rule', type: 'feedback',
      sources: ['work:x', 'work:z'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home, scopeKey: s1, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_r9.md', name: 'Rule', description: 'Rule', type: 'feedback', content: tc.c2 }],
          summary: 'swap', proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s1, 'feedback_r9.md')?.sources, [], `overwrite kept sources for ${tc.id}`)

    // Dream delete + create
    const s2 = `bot:r9del_${tc.id}`
    writeMemoryFile(home, s2, {
      file: 'feedback_old.md', name: 'Rule', description: 'Rule', type: 'feedback',
      sources: ['work:x', 'work:z'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home, scopeKey: s2, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_old.md' },
            { action: 'upsert', file: 'feedback_new.md', name: 'Rule', description: 'Rule', type: 'feedback', content: tc.c2 },
          ],
          summary: 'swap', proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s2, 'feedback_new.md')?.sources, [], `del+create kept sources for ${tc.id}`)

    // extractMemories same-file overwrite
    const s3 = `bot:r9ex_${tc.id}`
    writeMemoryFile(home, s3, {
      file: 'feedback_r9.md', name: 'Rule', description: 'Rule', type: 'feedback',
      sources: ['work:x'], content: tc.c1,
    }, { nowMs })
    await extractMemories({
      dataDir: home, scopeKey: s3, sessionId: `ses-${tc.id}`, now: () => nowMs + 1000,
      historyStore: {
        async getConversationTurnsSince() {
          return [{ id: 1, sessionId: `ses-${tc.id}`, seq: 1, kind: 'user', role: 'user', text: tc.c2, taskSource: 'work:y' }]
        },
      },
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_r9.md', name: 'Rule', description: 'Rule', type: 'feedback', content: tc.c2 }],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s3, 'feedback_r9.md')?.sources, ['work:y'], `extract kept old source for ${tc.id}`)
  }

  // Auto-dedup must keep both records when descriptions swap Alice/Bob or flip CPU threshold
  const dedupRoleScope = 'bot:r9deduprole'
  writeMemoryFile(home, dedupRoleScope, {
    file: 'feedback_ab.md', name: 'AB', description: 'Send reports from Alice to Bob.', type: 'feedback',
    sources: ['work:a'], content: 'Use this release checklist.',
  }, { nowMs })
  writeMemoryFile(home, dedupRoleScope, {
    file: 'feedback_ba.md', name: 'BA', description: 'Send reports from Bob to Alice.', type: 'feedback',
    sources: ['work:b'], content: 'Use this release checklist.',
  }, { nowMs: nowMs + 10 })
  const roleRes = await runAutoDream({
    dataDir: home, scopeKey: dedupRoleScope, force: true, now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({ reply: JSON.stringify({ operations: [], summary: 'noop', proposal_hints: [] }) }),
  })
  assert.equal(roleRes.deleted, 0)

  const dedupCpuScope = 'bot:r9dedupcpu'
  writeMemoryFile(home, dedupCpuScope, {
    file: 'feedback_gt.md', name: 'GT', description: 'Alert when CPU > 80%.', type: 'feedback',
    sources: ['work:g'], content: 'Use this release checklist.',
  }, { nowMs })
  writeMemoryFile(home, dedupCpuScope, {
    file: 'feedback_lt.md', name: 'LT', description: 'Alert when CPU < 80%.', type: 'feedback',
    sources: ['work:l'], content: 'Use this release checklist.',
  }, { nowMs: nowMs + 10 })
  const cpuRes = await runAutoDream({
    dataDir: home, scopeKey: dedupCpuScope, force: true, now: () => nowMs + 1000,
    historyStore: fakeHistory({ events: [] }),
    complete: async () => ({ reply: JSON.stringify({ operations: [], summary: 'noop', proposal_hints: [] }) }),
  })
  assert.equal(cpuRes.deleted, 0)

  // Positive controls: trailing dot removal & multi-env punctuation change MUST preserve sources
  const keepPairs = [
    { id: 'node', c1: 'Use Node v18.', c2: 'Use Node v18' },
    { id: 'py', c1: 'Use Python 3.11.', c2: 'Use Python 3.11' },
    { id: 'env', c1: 'Use port 8000 for staging and port 9000 for production.', c2: 'Use port 8000 for staging. Use port 9000 for production.' },
  ]
  for (const tc of keepPairs) {
    const sk = `bot:r9keep_${tc.id}`
    writeMemoryFile(home, sk, {
      file: 'feedback_keep.md', name: 'Keep', description: 'Keep', type: 'feedback',
      sources: ['work:x', 'work:z'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home, scopeKey: sk, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_keep.md', name: 'Keep', description: 'Keep', type: 'feedback', content: tc.c2 }],
          summary: 'punct', proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, sk, 'feedback_keep.md')?.sources, ['work:x', 'work:z'], `punct change lost sources for ${tc.id}`)
  }
})

test('Round 10 H1: unicode minus, spaced unary sign, leading-dot decimal, case-sensitive paths, contrastive and multi-env positive controls', async t => {
  const { home } = tempHome(t)
  const nowMs = Date.UTC(2026, 11, 26, 2, 0, 0)

  const conflictSwaps = [
    { id: 'uminus', c1: 'Use offset \u22125.', c2: 'Use offset 5.' },
    { id: 'spaced', c1: 'Use offset - 5.', c2: 'Use offset 5.' },
    { id: 'dotdec', c1: 'Latency must be < .5s.', c2: 'Latency must be > .5s.' },
    { id: 'pathcase', c1: 'Use route /api/Users.', c2: 'Use route /api/users.' },
  ]
  for (const tc of conflictSwaps) {
    // Dream same-file overwrite
    const s1 = `bot:r10ov_${tc.id}`
    writeMemoryFile(home, s1, {
      file: 'feedback_r10.md', name: 'Rule', description: 'Release policy', type: 'feedback',
      sources: ['work:x', 'work:z'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home, scopeKey: s1, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_r10.md', name: 'Rule', description: 'Release policy', type: 'feedback', content: tc.c2 }],
          summary: 'swap', proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s1, 'feedback_r10.md')?.sources, [], `overwrite kept sources for ${tc.id}`)

    // Dream delete + create
    const s2 = `bot:r10del_${tc.id}`
    writeMemoryFile(home, s2, {
      file: 'feedback_old.md', name: 'Rule', description: 'Release policy', type: 'feedback',
      sources: ['work:x', 'work:z'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home, scopeKey: s2, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'feedback_old.md' },
            { action: 'upsert', file: 'feedback_new.md', name: 'Rule', description: 'Release policy', type: 'feedback', content: tc.c2 },
          ],
          summary: 'swap', proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s2, 'feedback_new.md')?.sources, [], `del+create kept sources for ${tc.id}`)

    // extractMemories same-file overwrite
    const s3 = `bot:r10ex_${tc.id}`
    writeMemoryFile(home, s3, {
      file: 'feedback_r10.md', name: 'Rule', description: 'Release policy', type: 'feedback',
      sources: ['work:x'], content: tc.c1,
    }, { nowMs })
    await extractMemories({
      dataDir: home, scopeKey: s3, sessionId: `ses-r10-${tc.id}`, now: () => nowMs + 1000,
      historyStore: {
        async getConversationTurnsSince() {
          return [{ id: 1, sessionId: `ses-r10-${tc.id}`, seq: 1, kind: 'user', role: 'user', text: tc.c2, taskSource: 'work:y' }]
        },
      },
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_r10.md', name: 'Rule', description: 'Release policy', type: 'feedback', content: tc.c2 }],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, s3, 'feedback_r10.md')?.sources, ['work:y'], `extract kept old source for ${tc.id}`)

    // Auto-dedup on descriptions with identical body MUST keep both records
    const s4 = `bot:r10dedup_${tc.id}`
    writeMemoryFile(home, s4, {
      file: 'feedback_a.md', name: 'A', description: tc.c1, type: 'feedback',
      sources: ['work:a'], content: 'Use this release checklist.',
    }, { nowMs })
    writeMemoryFile(home, s4, {
      file: 'feedback_b.md', name: 'B', description: tc.c2, type: 'feedback',
      sources: ['work:b'], content: 'Use this release checklist.',
    }, { nowMs: nowMs + 10 })
    const res = await runAutoDream({
      dataDir: home, scopeKey: s4, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({ reply: JSON.stringify({ operations: [], summary: 'noop', proposal_hints: [] }) }),
    })
    assert.equal(res.deleted, 0, `auto-dedup wrongly deleted ${tc.id}`)
  }

  // Positive controls: compatible contrastive explanations & multi-env TCP rules MUST preserve sources
  const keepPairs = [
    { id: 'contrast_en', c1: 'Use port 9000 for staging.', c2: 'Use port 9000 instead of port 8000 for staging.' },
    { id: 'contrast_workers', c1: 'Deploy on port 9000 with 3 workers.', c2: 'Deploy on port 9000 instead of port 8000 with 3 workers.' },
    { id: 'contrast_zh', c1: '使用端口9000。', c2: '使用端口9000而不是端口8000。' },
    { id: 'tcp_env', c1: 'Use TCP port 8000 for staging and TCP port 9000 for production.', c2: 'Use TCP port 8000 for staging. Use TCP port 9000 for production.' },
  ]
  for (const tc of keepPairs) {
    const sk = `bot:r10keep_${tc.id}`
    writeMemoryFile(home, sk, {
      file: 'feedback_keep.md', name: 'Keep', description: 'Release policy', type: 'feedback',
      sources: ['work:x', 'work:z'], content: tc.c1,
    }, { nowMs })
    await runAutoDream({
      dataDir: home, scopeKey: sk, force: true, now: () => nowMs + 1000,
      historyStore: fakeHistory({ events: [] }),
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'upsert', file: 'feedback_keep.md', name: 'Keep', description: 'Release policy', type: 'feedback', content: tc.c2 }],
          summary: 'refine', proposal_hints: [],
        }),
      }),
    })
    assert.deepEqual(readMemoryFile(home, sk, 'feedback_keep.md')?.sources, ['work:x', 'work:z'], `positive control lost sources for ${tc.id}`)
  }
})
