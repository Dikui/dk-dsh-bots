// Unified embedded memory engine (Batch 6 / P0-5): unconditional mount,
// legacy registry migration, marker persistence, worker denial, and disable flag.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { runAutoDream } from '../src/host/embedded-memory/src/memory-engine.js'
import { writeMemoryFile } from '../src/host/embedded-memory/src/memory-store.js'
import { createHost } from '../src/host/embedded-memory/src/service.js'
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
