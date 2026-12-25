import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { botCapabilitySkillDecision } from '../src/host/extension-grants.js'
import { install as installDreamLearning, memoriesConflict } from '../src/host/dream-learning.js'
import { writeMemoryFile } from '../src/host/embedded-memory/src/memory-store.js'
import { fakeContext } from './fake-ctx.js'

function makeBaseRuntime(t, stateOverrides = {}, configOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dk-learn-gen-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const state = {
    version: 1,
    mainBotIds: ['main'],
    revision: 1,
    prefs: { learning: true, memoryReview: true, autoDreamEnabled: true },
    bots: {
      main: { id: 'main', name: 'Main', role: 'Lead', sessionId: 'main', capabilities: [], createdAt: 1 },
      alpha: { id: 'alpha', name: 'Alpha', role: 'Eng', sessionId: 'alpha', capabilities: [], externalAccess: false, createdAt: 2 },
      beta: { id: 'beta', name: 'Beta', role: 'QA', sessionId: 'beta', capabilities: [], externalAccess: false, createdAt: 3 },
      ext: { id: 'ext', name: 'Ext', role: 'Front', sessionId: 'ext', capabilities: [], externalAccess: true, createdAt: 4 },
    },
    rooms: {},
    capabilities: { items: {} },
    ...stateOverrides,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state), 'utf8')
  const ctx = fakeContext()
  ctx.systemPrompt = {
    ...ctx.systemPrompt,
    section() { return () => {} },
    register() { return () => {} },
  }
  const rt = createRuntime(ctx, { home, ...configOverrides })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  return { root, home, ctx, rt }
}

function makeTranscript(items) {
  return async function* () {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      yield items[i]
    }
  }
}

test('external root and sub sessions cannot read/write memory or trigger learning', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  rt.externalOwners.set('ses-ext-root', { threadId: 'thr-1', botId: 'ext', role: 'root', rootWorkId: 'w_ext_1', sessionEpoch: 1 })
  rt.externalOwners.set('ses-ext-sub', { threadId: 'sub:w_sub_1', botId: 'alpha', role: 'sub', rootWorkId: 'w_ext_1', sessionEpoch: 1 })
  rt.externalPastOwners.set('ses-ext-old', { threadId: 'thr-1', botId: 'alpha', role: 'sub', rootWorkId: 'w_ext_1' })

  assert.equal(rt.externalMemoryBridge.systemPromptText({ agent: { id: 'ses-ext-root' } }), '')
  assert.equal(rt.externalMemoryBridge.systemPromptText({ agent: { id: 'ses-ext-sub' } }), '')
  assert.equal(rt.externalMemoryBridge.freshMemoryView('ses-ext-sub'), undefined)
  assert.equal(await rt.externalMemoryBridge.flushBeforeCompaction('ses-ext-sub'), null)

  const memList = rt.teamTools.find(item => item.name === 'memory_list')
  const memWrite = rt.teamTools.find(item => item.name === 'memory_write')
  assert.ok(memList && memWrite)

  await assert.rejects(
    () => memList.execute({}, { agent: { id: 'ses-ext-sub', session: { id: 'ses-ext-sub' } } }),
    /External sessions/,
  )
  await assert.rejects(
    () => memWrite.execute({ name: 'Leak', type: 'feedback', description: 'bad', content: 'should fail' }, { agent: { id: 'ses-ext-root', session: { id: 'ses-ext-root' } } }),
    /External sessions/,
  )

  let shots = 0
  rt.botShot = async () => {
    shots += 1
    return JSON.stringify({ action: 'create', name: 'bad-skill', description: 'd', content: 'c', why: 'w' })
  }
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    sessionId: 'ses-ext-sub',
    summary: 'External run',
    proposalHints: [{ kind: 'skill', topic: 'bad-skill', rationale: 'r' }],
  }), 0)
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:ext',
    summary: 'ExternalAccess bot',
    proposalHints: [{ kind: 'skill', topic: 'bad-skill', rationale: 'r' }],
  }), 0)
  assert.equal(shots, 0)
})

test('Main Bot direct memory_write to another Bot does not forge sources, and foreground rollover stays one episode', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const memWrite = rt.teamTools.find(item => item.name === 'memory_write')
  // Main Bot writes directly to Alpha's scope -> must NOT attach a task source token
  await memWrite.execute(
    { scope: 'Alpha', name: 'Injected', type: 'feedback', description: 'Injected note', content: 'Written by Main.' },
    { agent: { id: 'main', session: { id: 'main' } } },
  )
  const alphaRecords = await rt.externalMemoryBridge.learningMemoryRecords('alpha')
  const injected = alphaRecords.find(r => r.name === 'Injected')
  assert.ok(injected)
  assert.deepEqual(injected.sources, [])

  // Alpha writes its own memory -> gets its own foreground episode token
  const baseMs = Date.UTC(2026, 11, 25, 10, 0, 0)
  rt.state.bots.alpha.segments = [{ sessionId: 'alpha-part-1', endedAt: baseMs + 5 * 60_000 }]
  rt.state.bots.alpha.sessionId = 'alpha-part-2'
  rt.pastOwners.set('alpha-part-1', { botId: 'alpha' })
  rt.chatOwners.set('alpha-part-2', 'alpha')

  const transcripts = {
    'alpha-part-1': [
      { type: 'user/message', seq: 1, time: baseMs, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'First turn' }] } },
      { type: 'user/message', seq: 2, time: baseMs + 5 * 60_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow up' }] } },
    ],
    'alpha-part-2': [
      { type: 'user/message', seq: 1, time: baseMs + 10 * 60_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Rolled over within 30m' }] } },
      { type: 'user/message', seq: 2, time: baseMs + 60 * 60_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Later separate task' }] } },
    ],
  }
  rt.eventsBackwards = (sid) => makeTranscript(transcripts[sid] ?? [])(sid)
  rt.historyEntry = (ev) => ({ who: 'user', text: ev.data.content[0].text, keepAnswers: false })

  // Write via memory_write on alpha-part-2 after only the 10-min turn -> shares episode with alpha-part-1
  const part2TranscriptOnlyEarly = [transcripts['alpha-part-2'][0]]
  rt.eventsBackwards = (sid) => makeTranscript(sid === 'alpha-part-2' ? part2TranscriptOnlyEarly : (transcripts[sid] ?? []))(sid)
  await memWrite.execute(
    { name: 'Early Part1', type: 'feedback', description: 'Check rollover', content: 'Rollover test note.' },
    { agent: { id: 'alpha-part-2', session: { id: 'alpha-part-2' } } },
  )
  const recordsAfterEarly = await rt.externalMemoryBridge.learningMemoryRecords('alpha')
  const earlyEntry = recordsAfterEarly.find(r => r.name === 'Early Part1')
  assert.ok(earlyEntry?.sources?.length === 1)
  const ep1 = earlyEntry.sources[0]

  // Check episode for alpha-part-1 alone matches `ep1`
  rt.eventsBackwards = (sid) => makeTranscript(sid === 'alpha-part-1' ? transcripts['alpha-part-1'] : [])(sid)
  await memWrite.execute(
    { name: 'Same Episode', type: 'feedback', description: 'Check rollover 2', content: 'Same episode check.' },
    { agent: { id: 'alpha-part-1', session: { id: 'alpha-part-1' } } },
  )
  const recordsAfterPart1 = await rt.externalMemoryBridge.learningMemoryRecords('alpha')
  assert.deepEqual(recordsAfterPart1.find(r => r.name === 'Same Episode')?.sources, [ep1])

  // Turn 60 minutes later starts a brand new episode token
  rt.eventsBackwards = (sid) => makeTranscript(transcripts[sid] ?? [])(sid)
  await memWrite.execute(
    { name: 'Later Episode', type: 'feedback', description: 'Check new episode', content: 'New episode check.' },
    { agent: { id: 'alpha-part-2', session: { id: 'alpha-part-2' } } },
  )
  const recordsAfterLater = await rt.externalMemoryBridge.learningMemoryRecords('alpha')
  const laterEp = recordsAfterLater.find(r => r.name === 'Later Episode')?.sources?.[0]
  assert.ok(laterEp && laterEp !== ep1, `expected distinct episode after >30m gap, got ${laterEp} vs ${ep1}`)
})

test('skill synthesis enforces >= 2 distinct independent task sources (not file count)', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const nowMs = Date.UTC(2026, 11, 25, 4, 0, 0)
  // 1 task wrote 2 memory files -> distinct sources = 1 -> MUST be rejected
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_one_a.md', name: 'One A', description: 'First note', type: 'feedback',
    sources: ['work:single'], content: 'Step 1 of troubleshooting.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'project_one_b.md', name: 'One B', description: 'Second note', type: 'project',
    sources: ['work:single'], content: 'Step 2 of troubleshooting.',
  }, { nowMs, storageDir: alphaDir })

  // 2 independent tasks merged into 1 canonical file -> distinct sources = 2 -> MUST pass
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_release.md', name: 'Release Checks', description: 'Verify before release', type: 'feedback',
    sources: ['work:r1', 'work:r2'], content: 'Run lint and tests before every release.',
  }, { nowMs, storageDir: alphaDir })

  const prompts = []
  rt.botShot = async (_bot, _sys, prompt) => {
    prompts.push(prompt)
    return JSON.stringify({
      action: 'create',
      name: 'release-verify',
      description: 'Run lint and tests before release.',
      content: '1. Run lint.\n2. Run tests.',
      why: 'Repeated across two independent releases.',
    })
  }

  const made1 = await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    summary: 'One-task notes',
    proposalHints: [{ kind: 'skill', topic: 'troubleshoot', rationale: 'Single task', evidenceFiles: ['feedback_one_a.md', 'project_one_b.md'] }],
  })
  assert.equal(made1, 0)
  assert.equal(prompts.length, 0)

  const made2 = await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    summary: 'Merged release checks',
    proposalHints: [{ kind: 'skill', topic: 'release-verify', rationale: 'Recurring workflow', evidenceFiles: ['feedback_release.md'] }],
  })
  assert.equal(made2, 1)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Corroborated memory evidence \(2 independent tasks\)/)
  const proposal = rt.learningView().alpha[0]
  assert.equal(proposal.evidenceCount, 2)
  assert.deepEqual(proposal.evidenceFiles, ['feedback_release.md'])
})

test('team-memory promotion rejects single delegated work and promotes corroborated internal memories with pin/base guards', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const extDir = join(rt.home, 'memory', 'bots', 'ext', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const nowMs = Date.UTC(2026, 11, 25, 5, 0, 0)

  // Shared single root work delegated from alpha to beta -> rootSourceCount = 1 -> rejected
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_shared_work.md', name: 'Shared Work Rule', description: 'Use short summaries', type: 'feedback',
    sources: ['work:root-only'], content: 'Use short bullet summaries.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_shared_work.md', name: 'Shared Work Rule', description: 'Use short summaries', type: 'feedback',
    sources: ['work:root-only'], content: 'Use short bullet summaries.',
  }, { nowMs, storageDir: betaDir })

  // External bot + alpha -> ext bot must be excluded
  writeMemoryFile(rt.home, 'bot:ext', {
    file: 'feedback_ext_only.md', name: 'Ext Rule', description: 'External preference', type: 'feedback',
    sources: ['ep:ext:1'], content: 'External preference.',
  }, { nowMs, storageDir: extDir })

  let teamShots = 0
  rt.botShot = async () => {
    teamShots += 1
    return JSON.stringify({
      action: 'create',
      file: 'feedback_concise_zh.md',
      type: 'feedback',
      name: 'Concise Chinese',
      description: 'Answer concisely in Chinese.',
      content: 'Prefer concise, plain Chinese answers.',
      why: 'Verified independently by Alpha and Beta.',
    })
  }

  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(teamShots, 0)

  // Add independently corroborated feedback on alpha and beta
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_concise_zh.md', name: 'Concise Chinese', description: 'Answer concisely in Chinese', type: 'feedback',
    sources: ['ep:alpha:1'], content: 'Use concise plain Chinese.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_concise_zh.md', name: 'Concise Chinese', description: 'Answer concisely in Chinese', type: 'feedback',
    sources: ['ep:beta:2'], content: 'Always reply concisely in Chinese.',
  }, { nowMs, storageDir: betaDir })

  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.equal(teamShots, 1)
  const proposal = rt.learningView().alpha.find(p => p.kind === 'team-memory')
  assert.ok(proposal)
  assert.deepEqual(proposal.evidenceBots.map(b => b.id).sort(), ['alpha', 'beta'])
  assert.equal(proposal.evidenceCount, 2)

  // Concurrent pinned team entry blocks approval
  writeMemoryFile(rt.home, 'team', {
    file: 'feedback_concise_zh.md', name: 'Pinned Rule', description: 'Locked', type: 'feedback',
    pinned: true, content: 'Do not touch.',
  }, { nowMs, storageDir: teamDir })
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true }),
    /pinned/,
  )

  // Replace with unpinned different content -> base mismatch blocks approval
  writeMemoryFile(rt.home, 'team', {
    file: 'feedback_concise_zh.md', name: 'Different', description: 'Changed', type: 'feedback',
    pinned: false, content: 'Changed meanwhile.',
  }, { nowMs, storageDir: teamDir })
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true }),
    /changed in team memory/,
  )

  // Remove conflicting team file -> approval succeeds and writes team memory
  rmSync(join(teamDir, 'feedback_concise_zh.md'))
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true }), { applied: true })
  const teamListed = await rt.externalMemoryBridge.handle.list({ scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: true })
  assert.ok(teamListed.memories.some(m => m.file === 'feedback_concise_zh.md'))
})

test('skill approval with teammate picker attaches and authorizes extensionGrants immediately, rejects externalAccess, and defaults to creator only', async (t) => {
  const { rt } = makeBaseRuntime(t, {}, { memory: false })
  await rt.load()
  // Reinstall dream-learning standalone without memory engine to exercise capability + extensionGrants wiring directly.
  rt.config.memory = true
  installDreamLearning(rt)
  rt.botShot = async () => JSON.stringify({
    action: 'create',
    name: 'lint-check',
    description: 'Run lint checks before shipping.',
    content: '1. Run npm run lint.\n2. Fix warnings.',
    why: 'Repeated workflow.',
  })

  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    summary: 'Lint flow',
    proposalHints: [{ kind: 'skill', topic: 'lint-check', rationale: 'Recurring' }],
  }), 1)
  const proposal = rt.learningView().alpha[0]
  assert.deepEqual(proposal.shareCandidates.map(b => b.id).sort(), ['beta', 'main'])

  // Requesting an externalAccess teammate must fail before mutating anything
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true, targetBotIds: ['ext'] }),
    /external access/,
  )
  assert.equal(rt.state.capabilities.items['lint-check'], undefined)

  // Approve with Beta selected -> both Alpha and Beta get attachment + matching extensionGrants digest
  assert.deepEqual(
    await rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true, targetBotIds: ['beta'] }),
    { applied: true },
  )
  assert.ok(rt.state.bots.alpha.capabilities.includes('lint-check'))
  assert.ok(rt.state.bots.beta.capabilities.includes('lint-check'))
  assert.equal(botCapabilitySkillDecision(rt, 'alpha', 'lint-check'), true)
  assert.equal(botCapabilitySkillDecision(rt, 'beta', 'lint-check'), true)

  // Legacy approval without targetBotIds attaches only to creator Bot
  rt.botShot = async () => JSON.stringify({
    action: 'create',
    name: 'test-only',
    description: 'Run unit tests.',
    content: 'Run node --test.',
    why: 'Creator only.',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    summary: 'Test flow',
    proposalHints: [{ kind: 'skill', topic: 'test-only', rationale: 'Creator only' }],
  }), 1)
  const legacy = rt.learningView().alpha[0]
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: legacy.id, approve: true }), { applied: true })
  assert.ok(rt.state.bots.alpha.capabilities.includes('test-only'))
  assert.equal(rt.state.bots.beta.capabilities.includes('test-only'), false)
  assert.equal(botCapabilitySkillDecision(rt, 'alpha', 'test-only'), true)
})

test('H3/M1/M7 regressions: inherited prefix is not a task, group shortcut filters external segments, forget/restore preserves sources, cross-bot move clears sources', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const baseMs = Date.UTC(2026, 11, 25, 12, 0, 0)
  // H3: child task inherits foreground session 'alpha' — must NOT classify 'alpha' writes as task:alpha:child
  rt.state.bots.alpha.tasks = [
    { id: 'child', sessionId: 'alpha-child', segments: [], inheritedSegments: [{ sessionId: 'alpha', throughSeq: 1 }] },
  ]
  rt.eventsBackwards = (sid) => makeTranscript(
    sid === 'alpha'
      ? [{ type: 'user/message', seq: 1, time: baseMs, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Foreground turn' }] } }]
      : [],
  )(sid)
  rt.historyEntry = ev => ({ who: 'user', text: ev.data.content[0].text, keepAnswers: false })

  const memWrite = rt.teamTools.find(item => item.name === 'memory_write')
  await memWrite.execute(
    { name: 'FG Rule', type: 'feedback', description: 'Check inherited', content: 'Foreground rule.' },
    { agent: { id: 'alpha', session: { id: 'alpha' } } },
  )
  const fgRec = (await rt.externalMemoryBridge.learningMemoryRecords('alpha')).find(r => r.name === 'FG Rule')
  assert.ok(fgRec?.sources?.length === 1)
  assert.equal(fgRec.sources[0].startsWith('ep:alpha:'), true)

  // M7: memory-forget -> memory-restore preserves sources; cross-bot move clears sources
  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_restore.md', name: 'Restore Me', description: 'Keep sources', type: 'feedback',
    sources: ['work:r1', 'work:r2'], content: 'Original rule.',
  }, { nowMs: baseMs, storageDir: alphaDir })
  await rt.externalMemoryBridge.memoryEndpoint('memory-forget', { botId: 'alpha', scope: 'own', topic: 'feedback_restore.md' })
  const hist = await rt.externalMemoryBridge.memoryEndpoint('memory-history', { botId: 'alpha' })
  const remRow = hist.rows.find(r => r.op === 'remove')
  assert.ok(remRow)
  await rt.externalMemoryBridge.memoryEndpoint('memory-restore', { botId: 'alpha', id: remRow.id })
  const restored = (await rt.externalMemoryBridge.learningMemoryRecords('alpha')).find(r => r.file === 'feedback_restore.md')
  assert.deepEqual(restored?.sources, ['work:r1', 'work:r2'])

  // Seed beta with same filename & fake old source, then move alpha -> beta and verify sources cleared
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_restore.md', name: 'Old Beta', description: 'Old', type: 'feedback',
    sources: ['work:beta-old'], content: 'Old beta content.',
  }, { nowMs: baseMs, storageDir: betaDir })
  await rt.externalMemoryBridge.memoryEndpoint('memory-move', { botId: 'alpha', scope: 'own', topic: 'feedback_restore.md', to: 'bot:beta' })
  const moved = (await rt.externalMemoryBridge.learningMemoryRecords('beta')).find(r => r.file === 'feedback_restore.md')
  assert.deepEqual(moved?.sources, [])

  // M1: external session detected solely by coordDb blocks onAutoDreamComplete
  rt.existingCoordDb = () => ({ getWorkBySessionId: sid => (sid === 'plain-ext-sid' ? { workId: 'w-ext', originKind: 'external' } : null) })
  let shots = 0
  rt.botShot = async () => { shots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    sessionId: 'plain-ext-sid',
    summary: 'External',
    proposalHints: [{ kind: 'skill', topic: 'nope', rationale: 'no' }],
  }), 0)
  assert.equal(shots, 0)
})

test('H4/H7/H8/M2/M4/M6 regressions: atomic pinned guard, secret filtering, live corroboration, per-bot prompt budget, concurrent dedup, and summary invalidation', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const nowMs = Date.UTC(2026, 11, 25, 13, 0, 0)

  // H7: newly-registered secret in existing memory excluded from lines, prompts, and previous
  let redactMarker = 'LATER_REDACTED_MARKER_XYZ'
  rt.redactSecrets = text => String(text ?? '').replaceAll(redactMarker, '[REDACTED]')
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_old_secret.md', name: 'Old Secret', description: 'Contains token', type: 'feedback',
    sources: ['ep:alpha:9'], content: `Do not leak ${redactMarker}.`,
  }, { nowMs, storageDir: alphaDir })
  const lines = await rt.externalMemoryBridge.learningMemoryLines('alpha')
  assert.equal(lines.some(line => line.includes(redactMarker)), false)

  // M2: Bot 1 memory > 2400 chars still includes Bot 2 memory in teamMemoryPrompt
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_verbose_rule.md', name: 'Verbose Rule', description: 'Long formatting rule', type: 'feedback',
    sources: ['ep:alpha:1'], content: 'Alpha formatting detail '.repeat(140),
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_verbose_rule.md', name: 'Verbose Rule', description: 'Beta formatting rule', type: 'feedback',
    sources: ['ep:beta:2'], content: 'Beta formatting counter-point marker.',
  }, { nowMs, storageDir: betaDir })

  // Also place a secret team memory entry to verify H7 masks it in teamMemoryPrompt
  writeMemoryFile(rt.home, 'team', {
    file: 'feedback_team_secret.md', name: 'Team Key', description: 'Secret', type: 'feedback',
    content: `Token is ${redactMarker}`,
  }, { nowMs, storageDir: teamDir })

  const teamPrompts = []
  rt.botShot = async (_bot, _sys, prompt) => {
    teamPrompts.push(prompt)
    return JSON.stringify({
      action: 'create',
      file: 'feedback_verbose_rule.md',
      type: 'feedback',
      name: 'Verbose Rule',
      description: 'Concise shared rule.',
      content: 'Concise shared rule.',
      why: 'Both bots corroborated.',
    })
  }

  // M4: concurrent two-bot completion creates at most 1 pending team-memory card
  const [mA, mB] = await Promise.all([
    rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }),
    rt.onAutoDreamComplete({ scopeKey: 'bot:beta', summary: 's', proposalHints: [] }),
  ])
  assert.equal(mA + mB, 1)
  assert.ok(teamPrompts[0].includes('Beta formatting counter-point marker.'))
  assert.equal(teamPrompts[0].includes(redactMarker), false)

  const prop = Object.values(rt.learningView()).flat().find(p => p.kind === 'team-memory')
  assert.ok(prop)

  // H4: concurrent pinned write entering enqueueScope before promoteTeamMemory wins atomically
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  let releasePin
  let pinEntered
  const pinStarted = new Promise(resolve => { pinEntered = resolve })
  const pUserPin = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_race_pin.md', name: 'User Pin', type: 'feedback', description: 'Locked', content: 'User body', pinned: true },
    {
      async beforeWrite() {
        pinEntered()
        await new Promise(resolve => { releasePin = resolve })
      },
    },
  )
  await pinStarted
  const pPromote = rt.externalMemoryBridge.promoteTeamMemory({
    file: 'feedback_race_pin.md', name: 'Race', type: 'feedback', description: 'd', content: 'Proposed body',
    expectedBase: prop.base, hashFn: () => prop.base,
  })
  releasePin()
  const [pinRes, promoteRes] = await Promise.allSettled([pUserPin, pPromote])
  assert.equal(pinRes.status, 'fulfilled')
  assert.equal(promoteRes.status, 'rejected')
  assert.match(String(promoteRes.reason?.message ?? ''), /pinned/)
  const afterPin = rt.externalMemoryBridge.handle.read(teamScope, 'feedback_race_pin.md')
  assert.equal(afterPin?.pinned, true)
  assert.equal(afterPin?.content, 'User body')

  // H8: flipping peer Bot externalAccess=true blocks approval of team-memory card
  rt.state.bots.beta.externalAccess = true
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: prop.id, approve: true }),
    /two internal Bots/,
  )
  rt.state.bots.beta.externalAccess = false

  // M6: approving team-memory invalidates stale disk summary files at memory/summaries/alpha.json
  const summaryDir = join(rt.home, 'memory', 'summaries')
  mkdirSync(summaryDir, { recursive: true })
  const summaryFile = join(summaryDir, 'alpha.json')
  writeFileSync(summaryFile, JSON.stringify({ hash: 'old', text: 'stale summary', at: nowMs }), 'utf8')
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: prop.id, approve: true }), { applied: true })
  const viewAfter = await rt.externalMemoryBridge.memoryEndpoint('memory-view', { botId: 'alpha' })
  assert.notEqual(viewAfter.summary?.text, 'stale summary')
})

test('H5/H6/M3 regressions: atomic skill commit rolls back on failure, supports update retry, and enforces learnedMax under concurrency', async (t) => {
  const { rt } = makeBaseRuntime(t, {}, { memory: false })
  await rt.load()
  rt.config.memory = true
  installDreamLearning(rt)

  // H6: update rollback / retry works cleanly when authorization or save throws
  let created = 0
  rt.botShot = async () => {
    created += 1
    return JSON.stringify({
      action: 'create',
      name: `quota-skill-${created}`,
      description: `Skill ${created}`,
      content: `Body ${created}`,
      why: 'Quota test',
    })
  }
  for (let i = 0; i < 4; i += 1) {
    assert.equal(await rt.onAutoDreamComplete({
      scopeKey: 'bot:alpha', summary: 's',
      proposalHints: [{ kind: 'skill', topic: `q-${i}`, rationale: 'r' }],
    }), 1)
    const p = rt.learningView().alpha[0]
    assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: p.id, approve: true }), { applied: true })
  }

  // Queue two create proposals while alpha sits at 4/5 learned skills -> concurrent approvals allow only 1
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'q-race-1', rationale: 'r' }, { kind: 'skill', topic: 'q-race-2', rationale: 'r' }],
  }), 2)
  const [p1, p2] = rt.learningView().alpha
  const race = await Promise.allSettled([
    rt.learningEndpoint('learning-answer', { id: p1.id, approve: true, targetBotIds: ['beta'] }),
    rt.learningEndpoint('learning-answer', { id: p2.id, approve: true, targetBotIds: ['beta'] }),
  ])
  const okCount = race.filter(r => r.status === 'fulfilled').length
  const errCount = race.filter(r => r.status === 'rejected').length
  assert.equal(okCount, 1)
  assert.equal(errCount, 1)

  // H5: if targetBot flips to externalAccess before commit, nothing is saved or attached
  const pendingSkill = rt.learningView().alpha[0]
  rt.state.bots.beta.externalAccess = true
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: pendingSkill.id, approve: true, targetBotIds: ['beta'] }),
    /external access/,
  )
  assert.equal(rt.state.capabilities.items[pendingSkill.name], undefined)
  rt.state.bots.beta.externalAccess = false
})

test('Round 3 H5/H6/N1: rt.save stage race aborts, throwing listener still settles, saved create recovers, and endpoint blocks apply-learned-skill', async (t) => {
  const { rt } = makeBaseRuntime(t, {}, { memory: false })
  await rt.load()
  rt.config.memory = true
  installDreamLearning(rt)

  // N1: public capabilityEndpoint and unauthenticated extensionGrantsDecide reject apply-learned-skill
  await assert.rejects(
    () => rt.capabilityEndpoint('extension-grants-decide', { action: 'apply-learned-skill', botId: 'alpha', actionKind: 'create', skill: { name: 'bypass', description: 'd', content: 'c' } }),
    /Unknown extension grant action/,
  )
  await assert.rejects(
    () => rt.extensionGrantsDecide({ action: 'apply-learned-skill', botId: 'alpha', actionKind: 'create', skill: { name: 'bypass', description: 'd', content: 'c' } }),
    /Unknown extension grant action/,
  )

  // H5: flipping Beta externalAccess=true between stage() and beforeCommit() aborts publish cleanly
  rt.botShot = async () => JSON.stringify({
    action: 'create',
    name: 'race-skill',
    description: 'Race skill desc',
    content: 'Race skill body',
    why: 'Race barrier test',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'race-skill', rationale: 'r' }],
  }), 1)
  const raceProp = rt.learningView().alpha[0]
  const origSave = rt.save
  let flipped = false
  rt.save = async (opts = {}) => {
    if (!flipped && typeof opts.stage === 'function' && typeof opts.beforeCommit === 'function') {
      flipped = true
      const revert = opts.stage()
      revert?.()
      rt.state.bots.beta.externalAccess = true
      opts.beforeCommit()
      opts.commit?.()
      return
    }
    return origSave(opts)
  }
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: raceProp.id, approve: true, targetBotIds: ['beta'] }),
    /external access/,
  )
  assert.equal(rt.state.capabilities.items['race-skill'], undefined)
  assert.equal(rt.state.bots.beta.capabilities.includes('race-skill'), false)
  assert.notEqual(botCapabilitySkillDecision(rt, 'beta', 'race-skill'), true)
  rt.save = origSave
  rt.state.bots.beta.externalAccess = false

  // H6 (part 1): throwing rt.onBotSkillsChanged after commit still returns { applied: true } and settles card
  const origSkillsChanged = rt.onBotSkillsChanged
  rt.onBotSkillsChanged = () => { throw new Error('listener boom') }
  assert.deepEqual(
    await rt.learningEndpoint('learning-answer', { id: raceProp.id, approve: true, targetBotIds: ['beta'] }),
    { applied: true },
  )
  rt.onBotSkillsChanged = origSkillsChanged
  assert.equal(botCapabilitySkillDecision(rt, 'alpha', 'race-skill'), true)
  assert.equal(botCapabilitySkillDecision(rt, 'beta', 'race-skill'), true)
  assert.equal((rt.learningView().alpha ?? []).length, 0)

  // H6 (part 2): legacy saved:true create proposal recovers only on exact creator + description + content
  await rt.capabilitySave(
    { name: 'legacy-saved', kind: 'skill', description: 'Legacy desc', content: 'Legacy body' },
    { botId: 'alpha', ui: false },
  )
  const storePath = join(rt.home, 'dream-learning.json')
  const dlState = JSON.parse(readFileSync(storePath, 'utf8'))
  dlState.proposals['legacy-ok'] = {
    id: 'legacy-ok',
    kind: 'skill',
    action: 'create',
    botId: 'alpha',
    name: 'legacy-saved',
    description: 'Legacy desc',
    content: 'Legacy body',
    saved: true,
    why: 'Legacy recovery',
    source: 'auto-dream',
    createdAt: Date.now(),
  }
  dlState.proposals['legacy-mismatch'] = {
    ...dlState.proposals['legacy-ok'],
    id: 'legacy-mismatch',
    content: 'Tampered body',
  }
  writeFileSync(storePath, JSON.stringify(dlState), 'utf8')
  installDreamLearning(rt)
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: 'legacy-mismatch', approve: true, targetBotIds: ['beta'] }),
    /changed since this was proposed/,
  )
  assert.deepEqual(
    await rt.learningEndpoint('learning-answer', { id: 'legacy-ok', approve: true, targetBotIds: ['beta'] }),
    { applied: true },
  )
  assert.equal(botCapabilitySkillDecision(rt, 'alpha', 'legacy-saved'), true)
  assert.equal(botCapabilitySkillDecision(rt, 'beta', 'legacy-saved'), true)
})

test('Round 3 H7/H8/M2/N2/N3/N4/N5 regressions', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const nowMs = Date.UTC(2026, 11, 25, 15, 0, 0)

  // H7: event.summary secret is cleared before skillPrompt; previous.name secret is redacted in learningView
  const summaryMarker = 'SUMMARY_REDACTED_MARKER_42'
  rt.redactSecrets = text => String(text ?? '').replaceAll(summaryMarker, '[REDACTED]')
  const skillPrompts = []
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_n2_a.md', name: 'N2 A', description: 'Check 1', type: 'feedback',
    sources: ['work:n1', 'work:n2'], content: 'Alpha body '.repeat(60),
  }, { nowMs, storageDir: alphaDir })
  // N2: create 24 matching evidence files totaling >> 2400 chars
  const evidenceFiles = []
  for (let i = 0; i < 24; i += 1) {
    const file = `feedback_ev_${i}.md`
    evidenceFiles.push(file)
    writeMemoryFile(rt.home, 'bot:alpha', {
      file, name: `Ev ${i}`, description: `Evidence ${i}`, type: 'feedback',
      sources: [`work:ev-${i}`], content: `Evidence detail ${i} `.repeat(30),
    }, { nowMs, storageDir: alphaDir })
  }
  rt.botShot = async (_bot, _sys, prompt) => {
    skillPrompts.push(prompt)
    return JSON.stringify({
      action: 'create',
      name: 'bounded-skill',
      description: 'Bounded skill',
      content: 'Bounded content',
      why: 'Bounded test',
    })
  }
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha',
    summary: `Summary with ${summaryMarker}`,
    proposalHints: [{ kind: 'skill', topic: 'bounded-skill', rationale: 'Check budget', evidenceFiles }],
  }), 1)
  assert.equal(skillPrompts[0].includes(summaryMarker), false)
  const evBlockMatch = /<<< skill-evidence\n([\s\S]*?)\n>>>/.exec(skillPrompts[0])
  assert.ok(evBlockMatch, 'expected fenced skill-evidence block')
  assert.ok(evBlockMatch[1].length <= 2400, `expected evidence block <= 2400 chars, got ${evBlockMatch[1].length}`)

  // Clear pending skill and verify previous.name redaction in learningView
  await rt.learningEndpoint('learning-answer', { id: rt.learningView().alpha[0].id, approve: false })
  const dlPath = join(rt.home, 'dream-learning.json')
  const dl = JSON.parse(readFileSync(dlPath, 'utf8'))
  dl.proposals['prev-name-sec'] = {
    id: 'prev-name-sec',
    kind: 'team-memory',
    action: 'update',
    botId: 'alpha',
    file: 'feedback_safe.md',
    memoryType: 'feedback',
    name: 'Safe Name',
    description: 'Safe desc',
    content: 'Safe body',
    previous: { type: 'feedback', name: `Old ${summaryMarker}`, description: 'Old desc', content: 'Old body' },
    evidenceBots: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }],
    evidenceCount: 2,
    topic: 'Safe',
    why: 'Redaction check',
    source: 'auto-dream',
    createdAt: nowMs,
  }
  writeFileSync(dlPath, JSON.stringify(dl), 'utf8')
  installDreamLearning(rt)
  const viewPrev = rt.learningView().alpha.find(p => p.id === 'prev-name-sec')
  assert.equal(viewPrev.previous.name.includes(summaryMarker), false)
  assert.match(viewPrev.previous.name, /\[REDACTED\]/)
  await rt.learningEndpoint('learning-answer', { id: 'prev-name-sec', approve: false })

  // Reset state files for clean M2/N3/N4/N5/H8 checks
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)

  // M2: contradictory rules sharing the same filename must NOT corroborate
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_tests.md', name: 'Release tests', description: 'Testing policy', type: 'feedback',
    sources: ['ep:alpha:1'], content: 'Always run unit tests before releases.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_tests.md', name: 'Release tests', description: 'Testing policy', type: 'feedback',
    sources: ['ep:beta:1'], content: 'NEVER test releases.',
  }, { nowMs, storageDir: betaDir })
  let m2Shots = 0
  rt.botShot = async () => { m2Shots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(m2Shots, 0)

  // N3: 2 hidden team-memory proposals (peer externalAccess=true) do NOT starve valid Alpha+Main synthesis
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rt.state.bots.gamma = { id: 'gamma', name: 'Gamma', role: 'Ops', sessionId: 'gamma', capabilities: [], externalAccess: true, createdAt: 5 }
  const dlN3 = {
    version: 1,
    learned: {},
    declined: [],
    settled: {},
    proposals: {
      h1: {
        id: 'h1', kind: 'team-memory', action: 'create', botId: 'alpha', file: 'feedback_h1.md', memoryType: 'feedback',
        name: 'H1', description: 'd', content: 'c', evidenceBots: [{ id: 'alpha', name: 'Alpha' }, { id: 'gamma', name: 'Gamma' }],
        evidenceCount: 2, topic: 'H1', why: 'w', source: 'auto-dream', createdAt: nowMs,
      },
      h2: {
        id: 'h2', kind: 'team-memory', action: 'create', botId: 'alpha', file: 'feedback_h2.md', memoryType: 'feedback',
        name: 'H2', description: 'd', content: 'c', evidenceBots: [{ id: 'alpha', name: 'Alpha' }, { id: 'gamma', name: 'Gamma' }],
        evidenceCount: 2, topic: 'H2', why: 'w', source: 'auto-dream', createdAt: nowMs,
      },
    },
  }
  writeFileSync(dlPath, JSON.stringify(dlN3), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_valid_main.md', name: 'Valid Main', description: 'Plain updates', type: 'feedback',
    sources: ['ep:alpha:2'], content: 'Provide plain status updates.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_valid_main.md', name: 'Valid Main', description: 'Plain updates', type: 'feedback',
    sources: ['ep:main:2'], content: 'Use plain status updates.',
  }, { nowMs, storageDir: mainDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_valid_main.md', type: 'feedback',
    name: 'Valid Main', description: 'Use plain status updates.', content: 'Use plain status updates.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.ok(rt.learningView().alpha.some(p => p.file === 'feedback_valid_main.md'))

  // N4: declined top-2 clusters do NOT starve cluster #3
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({
    version: 1, learned: {}, proposals: {}, settled: {},
    declined: [
      { kind: 'team-memory', file: 'feedback_c1.md', name: 'C1', topic: 'C1', at: nowMs },
      { kind: 'team-memory', file: 'feedback_c2.md', name: 'C2', topic: 'C2', at: nowMs },
    ],
  }), 'utf8')
  installDreamLearning(rt)
  for (const idx of [1, 2]) {
    for (const [dir, bid] of [[alphaDir, 'alpha'], [betaDir, 'beta'], [mainDir, 'main']]) {
      writeMemoryFile(rt.home, `bot:${bid}`, {
        file: `feedback_c${idx}.md`, name: `C${idx}`, description: `Cluster ${idx} rule`, type: 'feedback',
        sources: [`ep:${bid}:${idx}`], content: `Shared cluster ${idx} rule.`,
      }, { nowMs, storageDir: dir })
    }
  }
  // N5: cluster #3 gets renamed by model from feedback_a.md (Validation/CI) to feedback_quality.md (Quality/Preflight)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_a.md', name: 'Validation', description: 'CI validation gate', type: 'feedback',
    sources: ['ep:alpha:9'], content: 'Run CI checks before merging.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_a.md', name: 'Validation', description: 'CI validation gate', type: 'feedback',
    sources: ['ep:beta:9'], content: 'Run CI checks before merging.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_quality.md', type: 'feedback',
    name: 'Quality', description: 'Preflight checks', content: 'Run preflight checks before merging.', why: 'Renamed canonical rule.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const renamedProp = rt.learningView().alpha.find(p => p.file === 'feedback_quality.md')
  assert.ok(renamedProp)

  // H8: enqueueScope('team') queue barrier catches beta turning externalAccess=true AFTER snapshot returns
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  let releaseQueue
  let queueHeld
  const queueStarted = new Promise(resolve => { queueHeld = resolve })
  const holdWrite = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_holder.md', name: 'Holder', type: 'feedback', description: 'Holds queue', content: 'Queue holder.' },
    {
      async beforeWrite() {
        queueHeld()
        await new Promise(resolve => { releaseQueue = resolve })
      },
    },
  )
  await queueStarted
  const origSnapshot = rt.externalMemoryBridge.learningCrossBotSnapshot
  let snapDone
  const snapFinished = new Promise(resolve => { snapDone = resolve })
  rt.externalMemoryBridge.learningCrossBotSnapshot = async () => {
    const res = await origSnapshot()
    snapDone()
    return res
  }
  const approvalPromise = rt.learningEndpoint('learning-answer', { id: renamedProp.id, approve: true })
  await snapFinished
  // Flip beta to externalAccess=true while promoteTeamMemory waits in enqueueScope('team')
  rt.state.bots.beta.externalAccess = true
  releaseQueue()
  await holdWrite
  await assert.rejects(() => approvalPromise, /two internal Bots/)
  assert.equal(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_quality.md'), null)

  // Restore beta and verify N5 renamed approval succeeds via evidenceRefs
  rt.externalMemoryBridge.learningCrossBotSnapshot = origSnapshot
  rt.state.bots.beta.externalAccess = false
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: renamedProp.id, approve: true }), { applied: true })
  assert.ok(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_quality.md'))
})

test('Round 4 H5/H6/H7/H8/M2/N3/R3-A/R3-B/R3-C regressions', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const nowMs = Date.UTC(2026, 11, 25, 16, 30, 0)

  // H5 (a): real rt.save with updateBot queued after 2nd beforeCommit (before openFile/rename) aborts cleanly with zero published grant
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_sync_race.md', name: 'Sync Race', description: 'Sync race workflow', type: 'feedback',
    sources: ['work:sync-1', 'work:sync-2'], content: 'Reusable sync race workflow.',
  }, { nowMs, storageDir: alphaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', name: 'sync-race-skill', description: 'Sync race', content: 'Sync race body', why: 'H5 sync rename',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's', proposalHints: [{ kind: 'skill', topic: 'sync-race-skill', rationale: 'r', evidenceFiles: ['feedback_sync_race.md'] }],
  }), 1)
  const h5Prop = rt.learningView().alpha[0]
  const origSave = rt.save
  let triggeredMid = false
  let midRosterPromise = null
  rt.save = (opts = {}) => {
    if (!triggeredMid && typeof opts.beforeCommit === 'function') {
      assert.equal(opts.syncRename, true)
      let bcCount = 0
      const wrappedBeforeCommit = () => {
        opts.beforeCommit()
        bcCount += 1
        if (bcCount === 2 && !triggeredMid) {
          triggeredMid = true
          queueMicrotask(() => {
            midRosterPromise = rt.updateBot('beta', { externalAccess: true })
          })
        }
      }
      return origSave({ ...opts, beforeCommit: wrappedBeforeCommit })
    }
    return origSave(opts)
  }
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: h5Prop.id, approve: true, targetBotIds: ['beta'] }),
    /external access/,
  )
  if (midRosterPromise) await Promise.allSettled([midRosterPromise])
  rt.save = origSave
  const diskAfterAbort = JSON.parse(readFileSync(join(rt.home, 'state.json'), 'utf8'))
  assert.equal(diskAfterAbort.capabilities.items['sync-race-skill'], undefined)
  assert.equal(rt.state.capabilities.items['sync-race-skill'], undefined)
  assert.notEqual(botCapabilitySkillDecision(rt, 'beta', 'sync-race-skill'), true)
  assert.equal((rt.learningView().alpha ?? []).length, 1)
  await rt.updateBot('beta', { externalAccess: false })

  // H5 (b): real rt.save with syncRename:true — queueMicrotask fired after the 3rd (final) beforeCommit cannot split publish vs commit
  let triggeredFinal = false
  let finalRosterPromise = null
  rt.save = (opts = {}) => {
    if (!triggeredFinal && typeof opts.beforeCommit === 'function') {
      assert.equal(opts.syncRename, true)
      let bcCount = 0
      const wrappedBeforeCommit = () => {
        opts.beforeCommit()
        bcCount += 1
        if (bcCount === 3 && !triggeredFinal) {
          triggeredFinal = true
          queueMicrotask(() => {
            finalRosterPromise = rt.updateBot('beta', { externalAccess: true })
          })
        }
      }
      return origSave({ ...opts, beforeCommit: wrappedBeforeCommit })
    }
    return origSave(opts)
  }
  const approveRes = await rt.learningEndpoint('learning-answer', { id: h5Prop.id, approve: true, targetBotIds: ['beta'] })
  if (finalRosterPromise) await Promise.allSettled([finalRosterPromise])
  rt.save = origSave
  assert.deepEqual(approveRes, { applied: true })
  assert.equal((rt.learningView().alpha ?? []).length, 0)
  const diskAfterH5 = JSON.parse(readFileSync(join(rt.home, 'state.json'), 'utf8'))
  assert.ok(diskAfterH5.capabilities.items['sync-race-skill'])
  assert.equal(botCapabilitySkillDecision(rt, 'beta', 'sync-race-skill'), true)
  await rt.updateBot('beta', { externalAccess: false })

  // H6: deleted legacy saved:true create proposal MUST NOT be re-created
  const dlH6 = JSON.parse(readFileSync(dlPath, 'utf8'))
  dlH6.proposals['deleted-saved'] = {
    id: 'deleted-saved', kind: 'skill', action: 'create', botId: 'alpha',
    name: 'ghost-saved', description: 'Gone', content: 'Should stay gone',
    saved: true, why: 'H6 deleted', source: 'auto-dream', createdAt: nowMs,
  }
  writeFileSync(dlPath, JSON.stringify(dlH6), 'utf8')
  installDreamLearning(rt)
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: 'deleted-saved', approve: true, targetBotIds: ['beta'] }),
    /changed since this was proposed/,
  )
  assert.equal(rt.state.capabilities.items['ghost-saved'], undefined)
  assert.notEqual(botCapabilitySkillDecision(rt, 'beta', 'ghost-saved'), true)

  // H7: learned skill whose body later becomes secret is excluded from skillPrompt and redacted in learningSettledView
  const lateMarker = 'LATE_SKILL_MARKER_55'
  await rt.capabilitySave(
    { name: 'old-learned', kind: 'skill', description: 'Old desc', content: `Secret body ${lateMarker}` },
    { botId: 'alpha', ui: false },
  )
  writeFileSync(dlPath, JSON.stringify({
    version: 1,
    learned: { alpha: ['old-learned'] },
    proposals: {},
    declined: [],
    settled: {
      'set-sec': {
        id: 'set-sec', kind: 'skill', action: 'create', botId: 'alpha', sessionId: rt.chatOf('alpha'),
        name: 'old-learned', description: 'Old desc', content: `Secret body ${lateMarker}`,
        outcome: 'approved', settledAt: nowMs, createdAt: nowMs,
      },
    },
  }), 'utf8')
  rt.redactSecrets = text => String(text ?? '').replaceAll(lateMarker, '[REDACTED]')
  installDreamLearning(rt)
  const settledSec = rt.learningSettledView().alpha.find(p => p.id === 'set-sec')
  assert.equal(settledSec.content.includes(lateMarker), false)
  assert.match(settledSec.content, /\[REDACTED\]/)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_h7_ev.md', name: 'H7 Ev', description: 'Check skill prompt', type: 'feedback',
    sources: ['work:h7a', 'work:h7b'], content: 'Reusable H7 workflow.',
  }, { nowMs, storageDir: alphaDir })
  const h7Prompts = []
  rt.botShot = async (_bot, _sys, prompt) => {
    h7Prompts.push(prompt)
    return JSON.stringify({ propose: false })
  }
  await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'h7-check', rationale: 'r', evidenceFiles: ['feedback_h7_ev.md'] }],
  })
  assert.equal(h7Prompts.length, 1)
  assert.equal(h7Prompts[0].includes(lateMarker), false)

  // R3-B: quota enforced across saved recovery AND update of unrecorded ordinary skill (max 5)
  const skillNames = ['q1', 'q2', 'q3', 'q4', 'q5']
  for (const sn of skillNames) {
    await rt.capabilitySave({ name: sn, kind: 'skill', description: `D ${sn}`, content: `C ${sn}` }, { botId: 'alpha', ui: false })
  }
  await rt.capabilitySave({ name: 'q6-saved', kind: 'skill', description: 'D6', content: 'C6' }, { botId: 'alpha', ui: false })
  await rt.capabilitySave({ name: 'q6-ordinary', kind: 'skill', description: 'Old6', content: 'OldBody6' }, { botId: 'alpha', ui: false })
  writeFileSync(dlPath, JSON.stringify({
    version: 1,
    learned: { alpha: skillNames },
    declined: [],
    settled: {},
    proposals: {
      'rec-q6': {
        id: 'rec-q6', kind: 'skill', action: 'create', botId: 'alpha',
        name: 'q6-saved', description: 'D6', content: 'C6', saved: true,
        why: 'w', source: 'auto-dream', createdAt: nowMs,
      },
      'upd-q6': {
        id: 'upd-q6', kind: 'skill', action: 'update', botId: 'alpha',
        name: 'q6-ordinary', description: 'New6', content: 'NewBody6',
        base: (await import('../src/host/dream-learning.js')).hashOf('Old6\nOldBody6'),
        why: 'w', source: 'auto-dream', createdAt: nowMs,
      },
    },
  }), 'utf8')
  installDreamLearning(rt)
  await assert.rejects(() => rt.learningEndpoint('learning-answer', { id: 'rec-q6', approve: true }), /already keeps 5/)
  await assert.rejects(() => rt.learningEndpoint('learning-answer', { id: 'upd-q6', approve: true }), /already keeps 5/)
  const dlAfterR3B = JSON.parse(readFileSync(dlPath, 'utf8'))
  assert.equal(dlAfterR3B.learned.alpha.length, 5)

  // M2: Chinese 不应, English curly apostrophe Don’t, and identical negative rules
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_zh_pol.md', name: 'ZH Policy', description: '发布策略', type: 'feedback',
    sources: ['ep:a:1'], content: '发布前必须运行单元测试。',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_zh_pol.md', name: 'ZH Policy', description: '发布策略', type: 'feedback',
    sources: ['ep:b:1'], content: '发布前不应运行单元测试。',
  }, { nowMs, storageDir: betaDir })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_en_curly.md', name: 'EN Policy', description: 'Release policy', type: 'feedback',
    sources: ['ep:a:2'], content: 'Run tests before release.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_en_curly.md', name: 'EN Policy', description: 'Release policy', type: 'feedback',
    sources: ['ep:b:2'], content: 'Don\u2019t run tests before release.',
  }, { nowMs, storageDir: betaDir })
  let conflictShots = 0
  rt.botShot = async () => { conflictShots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(conflictShots, 0)

  // Identical negative rule must still corroborate
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_neg_same.md', name: 'Log Privacy', description: 'Testing policy', type: 'feedback',
    sources: ['ep:a:3'], content: 'Never share testing logs.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_neg_same.md', name: 'Log Privacy', description: 'Testing policy', type: 'feedback',
    sources: ['ep:b:3'], content: 'Never share testing logs.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_neg_same.md', type: 'feedback',
    name: 'Log Privacy', description: 'Never share testing logs.', content: 'Never share testing logs.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.ok(rt.learningView().alpha.some(p => p.file === 'feedback_neg_same.md'))

  // R3-C: long 1500-char descriptions still keep both Alpha and Beta inside <= 2400 chars
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const longDesc = 'Formatting guideline '.repeat(80).slice(0, 1500)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_long_desc.md', name: 'Long Desc', description: longDesc, type: 'feedback',
    sources: ['ep:a:4'], content: 'Keep outputs structured.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_long_desc.md', name: 'Long Desc', description: longDesc, type: 'feedback',
    sources: ['ep:b:4'], content: 'Keep outputs structured cleanly.',
  }, { nowMs, storageDir: betaDir })
  const r3cPrompts = []
  rt.botShot = async (_bot, _sys, prompt) => {
    r3cPrompts.push(prompt)
    return JSON.stringify({ propose: false })
  }
  await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] })
  assert.equal(r3cPrompts.length, 1)
  const teamEvMatch = /<<< team-evidence\n([\s\S]*?)\n>>>/.exec(r3cPrompts[0])
  assert.ok(teamEvMatch)
  assert.ok(teamEvMatch[1].includes('Alpha'))
  assert.ok(teamEvMatch[1].includes('Beta'))
  assert.ok(teamEvMatch[1].length <= 2400)

  // N3: hidden card for same file/topic does not block Alpha+Main, and restoring Beta yields strictly 1 card
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({
    version: 1, learned: {}, declined: [], settled: {},
    proposals: {
      'hidden-rel': {
        id: 'hidden-rel', kind: 'team-memory', action: 'create', botId: 'alpha',
        file: 'feedback_rel_n3.md', memoryType: 'feedback', name: 'Release', description: 'Old', content: 'Old',
        evidenceBots: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }],
        evidenceCount: 2, topic: 'Release', why: 'w', source: 'auto-dream', createdAt: nowMs - 1000,
      },
    },
  }), 'utf8')
  rt.state.bots.beta.externalAccess = true
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_rel_n3.md', name: 'Release', description: 'Always run tests', type: 'feedback',
    sources: ['ep:a:5'], content: 'Follow this policy.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_rel_n3.md', name: 'Release', description: 'Always run tests', type: 'feedback',
    sources: ['ep:m:5'], content: 'Follow this policy.',
  }, { nowMs, storageDir: mainDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_rel_n3.md', type: 'feedback',
    name: 'Release', description: 'Always run tests.', content: 'Follow this policy.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  rt.state.bots.beta.externalAccess = false
  assert.equal(rt.learningView().alpha.filter(p => p.kind === 'team-memory' && p.file === 'feedback_rel_n3.md').length, 1)

  // R3-A: modifying ONLY description from "Always run tests" to "Never run tests" rejects approval
  const r3aProp = rt.learningView().alpha.find(p => p.file === 'feedback_rel_n3.md')
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_rel_n3.md', name: 'Release', description: 'Never run tests', type: 'feedback',
    sources: ['ep:m:5'], content: 'Follow this policy.',
  }, { nowMs: nowMs + 1000, storageDir: mainDir })
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: r3aProp.id, approve: true }),
    /two internal Bots/,
  )

  // H8: synchronous beforeWrite + writeMemoryFile execute without yielding to queued microtask deleteBot
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_rel_n3.md', name: 'Release', description: 'Always run tests', type: 'feedback',
    sources: ['ep:m:5'], content: 'Follow this policy.',
  }, { nowMs: nowMs + 2000, storageDir: mainDir })
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  let fileVisibleInMicrotask = null
  const syncWritePromise = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_sync_h8.md', name: 'Sync H8', type: 'feedback', description: 'Atomic', content: 'Atomic body.' },
    {
      beforeWrite() {
        queueMicrotask(() => {
          fileVisibleInMicrotask = rt.externalMemoryBridge.handle.read(teamScope, 'feedback_sync_h8.md') !== null
        })
      },
    },
  )
  await syncWritePromise
  await new Promise(resolve => queueMicrotask(resolve))
  assert.equal(fileVisibleInMicrotask, true, 'writeMemoryFile must finish synchronously before queued microtask runs')
})

test('Round 5 H7/M2/R4-A/R4-B/approvedAt regressions', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const nowMs = Date.UTC(2026, 11, 25, 17, 30, 0)

  // H7 sub-path 1: evidenceRefs never leaks into learningView or learningSettledView
  const refTok = 'ref_secret_77'
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: `feedback_${refTok}.md`, name: 'Shared Ref', description: 'Use short bullets', type: 'feedback',
    sources: ['ep:a:1'], content: 'Use short bullets in summaries.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: `feedback_${refTok}.md`, name: 'Shared Ref', description: 'Use short bullets', type: 'feedback',
    sources: ['ep:b:1'], content: 'Use short bullets in summaries.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_short_bullets.md', type: 'feedback',
    name: 'Short Bullets', description: 'Use short bullets', content: 'Use short bullets in summaries.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const initialRefView = rt.learningView().alpha.find(p => p.file === 'feedback_short_bullets.md')
  assert.ok(initialRefView)
  assert.equal('evidenceRefs' in initialRefView, false)
  assert.equal(JSON.stringify(initialRefView).includes(refTok), false)
  // Once refTok becomes secret, card is hidden from learningView and settled view stays completely clean
  rt.redactSecrets = text => String(text ?? '').replaceAll(refTok, '[REDACTED]')
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === initialRefView.id), false)
  assert.equal(JSON.stringify(rt.learningView()).includes(refTok), false)
  await rt.learningEndpoint('learning-answer', { id: initialRefView.id, approve: false })
  const refSettled = (rt.learningSettledView().alpha ?? []).find(p => p.id === initialRefView.id)
  if (refSettled) {
    assert.equal('evidenceRefs' in refSettled, false)
    assert.equal(JSON.stringify(refSettled).includes(refTok), false)
  }

  // H7 sub-path 3: second hint in same batch drops memoryLines that became secret during first botShot
  rt.redactSecrets = undefined
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const midTok = 'MID_BATCH_SECRET_33'
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_hint_a.md', name: 'Hint A', description: 'First hint workflow', type: 'feedback',
    sources: ['work:ha1', 'work:ha2'], content: `Check ${midTok} first.`,
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_hint_b.md', name: 'Hint B', description: 'Second hint workflow', type: 'feedback',
    sources: ['work:hb1', 'work:hb2'], content: 'Format output cleanly.',
  }, { nowMs, storageDir: alphaDir })
  const batchPrompts = []
  rt.botShot = async (_bot, _sys, prompt) => {
    batchPrompts.push(prompt)
    if (batchPrompts.length === 1) {
      rt.redactSecrets = text => String(text ?? '').replaceAll(midTok, '[REDACTED]')
    }
    return JSON.stringify({ propose: false })
  }
  await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [
      { kind: 'skill', topic: 'hint-a', rationale: 'r', evidenceFiles: ['feedback_hint_a.md'] },
      { kind: 'skill', topic: 'hint-b', rationale: 'r', evidenceFiles: ['feedback_hint_b.md'] },
    ],
  })
  assert.equal(batchPrompts.length, 2)
  assert.equal(batchPrompts[1].includes(midTok), false)

  // H7 sub-path 4 + approvedAt exact match between disk and memory
  rt.redactSecrets = undefined
  const lateBodyTok = 'COMMIT_SECRET_88'
  rt.botShot = async () => JSON.stringify({
    action: 'create', name: 'commit-sec-skill', description: 'Safe desc',
    content: `Body token ${lateBodyTok}.`, why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'commit-sec-skill', rationale: 'r', evidenceFiles: ['feedback_hint_b.md'] }],
  }), 1)
  const secSkillProp = rt.learningView().alpha.find(p => p.name === 'commit-sec-skill')
  const origSave = rt.save
  let triggeredSecret = false
  rt.save = (opts = {}) => {
    if (!triggeredSecret && typeof opts.beforeCommit === 'function') {
      let bcCount = 0
      const wrappedBeforeCommit = () => {
        opts.beforeCommit()
        bcCount += 1
        if (bcCount === 2 && !triggeredSecret) {
          triggeredSecret = true
          queueMicrotask(() => {
            rt.redactSecrets = text => String(text ?? '').replaceAll(lateBodyTok, '[REDACTED]')
          })
        }
      }
      return origSave({ ...opts, beforeCommit: wrappedBeforeCommit })
    }
    return origSave(opts)
  }
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: secSkillProp.id, approve: true, targetBotIds: ['beta'] }),
    /secret/,
  )
  rt.save = origSave
  rt.redactSecrets = undefined
  const diskAfterSecAbort = JSON.parse(readFileSync(join(rt.home, 'state.json'), 'utf8'))
  assert.equal(diskAfterSecAbort.capabilities.items['commit-sec-skill'], undefined)
  assert.notEqual(botCapabilitySkillDecision(rt, 'beta', 'commit-sec-skill'), true)

  // Verify approvedAt matches exactly between disk snapshot and memory on commit
  let diskSnapshotGrants = null
  rt.save = async (opts = {}) => {
    const res = await origSave(opts)
    if (opts.syncRename) {
      diskSnapshotGrants = JSON.parse(readFileSync(join(rt.home, 'state.json'), 'utf8')).bots.beta.extensionGrants
    }
    return res
  }
  assert.deepEqual(
    await rt.learningEndpoint('learning-answer', { id: secSkillProp.id, approve: true, targetBotIds: ['beta'] }),
    { applied: true },
  )
  rt.save = origSave
  assert.deepEqual(rt.state.bots.beta.extensionGrants, diskSnapshotGrants)

  // M2: 3-Bot indirect conflict (Beta vs Main), Chinese 请勿, and asymmetric negative description corroboration
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_rel_3bot.md', name: 'Release Policy', description: 'Release policy', type: 'feedback',
    sources: ['work:r3-1'], content: 'Write release notes.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_rel_3bot.md', name: 'Release Policy', description: 'Release policy', type: 'feedback',
    sources: ['work:r3-2'], content: 'Always run tests.',
  }, { nowMs, storageDir: betaDir })
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_rel_3bot.md', name: 'Release Policy', description: 'Release policy', type: 'feedback',
    sources: ['work:r3-3'], content: 'Never run tests.',
  }, { nowMs, storageDir: mainDir })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_zh_please.md', name: 'ZH Unit', description: '测试策略', type: 'feedback',
    sources: ['ep:za:1'], content: '发布前必须运行单元测试。',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_zh_please.md', name: 'ZH Unit', description: '测试策略', type: 'feedback',
    sources: ['ep:zb:1'], content: '发布前请勿运行单元测试。',
  }, { nowMs, storageDir: betaDir })
  let m2Shots = 0
  rt.botShot = async () => { m2Shots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(m2Shots, 0)

  // Asymmetric neutral title vs negative description on identical negative body still corroborates
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_neg_asym.md', name: 'Logs', description: 'Testing policy', type: 'feedback',
    sources: ['ep:na:1'], content: 'Never share testing logs.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_neg_asym.md', name: 'Logs', description: 'Never share testing logs.', type: 'feedback',
    sources: ['ep:nb:1'], content: 'Never share testing logs.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_neg_asym.md', type: 'feedback',
    name: 'Logs', description: 'Never share testing logs.', content: 'Never share testing logs.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.ok(rt.learningView().alpha.some(p => p.file === 'feedback_neg_asym.md'))

  // R4-A: stale evidence card disappears immediately, declining it does not enter declined, and new synthesis succeeds
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_r4a.md', name: 'Release', description: 'Always run tests', type: 'feedback',
    sources: ['ep:r4a:1'], content: 'Follow this policy.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_r4a.md', name: 'Release', description: 'Always run tests', type: 'feedback',
    sources: ['ep:r4b:1'], content: 'Follow this policy.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r4a.md', type: 'feedback',
    name: 'Release', description: 'Always run tests.', content: 'Follow this policy.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const oldR4a = rt.learningView().alpha.find(p => p.file === 'feedback_r4a.md')
  assert.ok(oldR4a)
  // Beta refines description -> old card is immediately hidden; declining old card does not blacklist topic
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_r4a.md', name: 'Release', description: 'Always run tests before release', type: 'feedback',
    sources: ['ep:r4b:1'], content: 'Follow this policy.',
  }, { nowMs: nowMs + 1000, storageDir: betaDir })
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === oldR4a.id), false)
  await rt.learningEndpoint('learning-answer', { id: oldR4a.id, approve: false })
  assert.equal(JSON.parse(readFileSync(dlPath, 'utf8')).declined.length, 0)
  // Next cycle synthesizes fresh card cleanly
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.ok(rt.learningView().alpha.some(p => p.file === 'feedback_r4a.md' && p.id !== oldR4a.id))

  // R4-B: 3-Bot card projects only live corroborators when Beta turns external or modifies description
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  for (const [dir, bid] of [[alphaDir, 'alpha'], [betaDir, 'beta'], [mainDir, 'main']]) {
    writeMemoryFile(rt.home, `bot:${bid}`, {
      file: 'feedback_r4b.md', name: 'Concise', description: 'Keep replies concise', type: 'feedback',
      sources: [`ep:r4b:${bid}`], content: 'Keep replies short and direct.',
    }, { nowMs, storageDir: dir })
  }
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r4b.md', type: 'feedback',
    name: 'Concise', description: 'Keep replies concise.', content: 'Keep replies short and direct.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.equal(rt.learningView().alpha.find(p => p.file === 'feedback_r4b.md').evidenceBots.length, 3)
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_r4b.md', name: 'Concise', description: 'Never keep replies short', type: 'feedback',
    sources: ['ep:r4b:beta'], content: 'Write long essays.',
  }, { nowMs: nowMs + 1000, storageDir: betaDir })
  const projected = rt.learningView().alpha.find(p => p.file === 'feedback_r4b.md')
  assert.deepEqual(projected.evidenceBots.map(b => b.id).sort(), ['alpha', 'main'])
  assert.equal(projected.evidenceCount, 2)
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: projected.id, approve: true }), { applied: true })
  const settledR4b = rt.learningSettledView().alpha.find(p => p.id === projected.id)
  assert.deepEqual(settledR4b.evidenceBots.map(b => b.id).sort(), ['alpha', 'main'])
  assert.equal(settledR4b.evidenceCount, 2)

  // R4-B (queued-wait approval & decline): Beta turns externalAccess=true while waiting in queue or before decline
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  for (const [dir, bid] of [[alphaDir, 'alpha'], [betaDir, 'beta'], [mainDir, 'main']]) {
    writeMemoryFile(rt.home, `bot:${bid}`, {
      file: 'feedback_r4b_wait.md', name: 'Concise Wait', description: 'Keep replies concise', type: 'feedback',
      sources: [`ep:r4bw:${bid}`], content: 'Keep replies concise always.',
    }, { nowMs, storageDir: dir })
  }
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r4b_wait.md', type: 'feedback',
    name: 'Concise Wait', description: 'Keep replies concise.', content: 'Keep replies concise always.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const waitProp = rt.learningView().alpha.find(p => p.file === 'feedback_r4b_wait.md')
  assert.equal(waitProp.evidenceBots.length, 3)

  let releaseWait
  let waitEntered
  const waitStarted = new Promise(resolve => { waitEntered = resolve })
  const holdWait = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_wait_holder.md', name: 'Holder', type: 'feedback', description: 'Holds queue', content: 'Holder.' },
    {
      async beforeWrite() {
        waitEntered()
        await new Promise(resolve => { releaseWait = resolve })
      },
    },
  )
  await waitStarted
  const origSnap = rt.externalMemoryBridge.learningCrossBotSnapshot
  let snapDone
  const snapFinished = new Promise(resolve => { snapDone = resolve })
  rt.externalMemoryBridge.learningCrossBotSnapshot = async () => {
    const res = await origSnap()
    snapDone()
    return res
  }
  const waitApprove = rt.learningEndpoint('learning-answer', { id: waitProp.id, approve: true })
  await snapFinished
  rt.state.bots.beta.externalAccess = true
  releaseWait()
  await holdWait
  assert.deepEqual(await waitApprove, { applied: true })
  rt.externalMemoryBridge.learningCrossBotSnapshot = origSnap
  const settledWait = rt.learningSettledView().alpha.find(p => p.id === waitProp.id)
  assert.deepEqual(settledWait.evidenceBots.map(b => b.id).sort(), ['alpha', 'main'])
  assert.equal(settledWait.evidenceCount, 2)

  // Decline after Beta turns externalAccess=true also records only ['alpha', 'main']
  rt.state.bots.beta.externalAccess = false
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const declineProp = rt.learningView().alpha.find(p => p.file === 'feedback_r4b_wait.md')
  rt.state.bots.beta.externalAccess = true
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: declineProp.id, approve: false }), { applied: false })
  const settledDecline = rt.learningSettledView().alpha.find(p => p.id === declineProp.id)
  assert.deepEqual(settledDecline.evidenceBots.map(b => b.id).sort(), ['alpha', 'main'])
  assert.equal(settledDecline.evidenceCount, 2)
  rt.state.bots.beta.externalAccess = false
})

test('Round 6 M2/R4-A/R4-B/H7: privative XOR, conjunctions, stale 2-bot decline, write-instant archive, default why, and secret Bot names/roles', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const nowMs = Date.UTC(2026, 11, 25, 18, 30, 0)

  // M2: privative XOR, conjunction splitting, and directive description conflicts
  const conflictPairs = [
    { file: 'feedback_c1.md', d1: 'Release policy', c1: 'Disable logging.', d2: 'Release policy', c2: 'Do not disable logging.' },
    { file: 'feedback_c2.md', d1: 'Release policy', c1: 'Never skip tests.', d2: 'Release policy', c2: 'Always skip tests.' },
    { file: 'feedback_c3.md', d1: 'Release policy', c1: 'Always run tests and never deploy.', d2: 'Release policy', c2: 'Never run tests and never deploy.' },
    { file: 'feedback_c4.md', d1: 'Share testing logs.', c1: 'Follow the policy.', d2: 'Never share testing logs.', c2: 'Follow the policy.' },
  ]
  for (const cp of conflictPairs) {
    writeMemoryFile(rt.home, 'bot:alpha', {
      file: cp.file, name: cp.file, description: cp.d1, type: 'feedback',
      sources: ['ep:a:1'], content: cp.c1,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file: cp.file, name: cp.file, description: cp.d2, type: 'feedback',
      sources: ['ep:b:1'], content: cp.c2,
    }, { nowMs, storageDir: betaDir })
  }
  let m2Shots = 0
  rt.botShot = async () => { m2Shots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(m2Shots, 0)

  // R4-A: declining a 2-Bot card after Beta flips externalAccess=true does NOT write declined or block Alpha+Main
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_rel_r6.md', name: 'Release R6', description: 'Run checks', type: 'feedback',
    sources: ['ep:r6:a'], content: 'Run checks before shipping.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_rel_r6.md', name: 'Release R6', description: 'Run checks', type: 'feedback',
    sources: ['ep:r6:b'], content: 'Run checks before shipping.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_rel_r6.md', type: 'feedback',
    name: 'Release R6', description: 'Run checks before shipping.', content: 'Run checks before shipping.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const twoBotProp = rt.learningView().alpha.find(p => p.file === 'feedback_rel_r6.md')
  assert.ok(twoBotProp)
  // Default why must not hardcode member names
  assert.equal(twoBotProp.why.includes('Beta'), false)
  rt.state.bots.beta.externalAccess = true
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === twoBotProp.id), false)
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: twoBotProp.id, approve: false }), { applied: false })
  const dlAfterStaleDecline = JSON.parse(readFileSync(dlPath, 'utf8'))
  assert.equal(dlAfterStaleDecline.declined.length, 0)
  assert.equal(Object.keys(dlAfterStaleDecline.settled).length, 0)
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_rel_r6.md', name: 'Release R6', description: 'Run checks', type: 'feedback',
    sources: ['ep:r6:m'], content: 'Run checks before shipping.',
  }, { nowMs, storageDir: mainDir })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.ok(rt.learningView().alpha.some(p => p.file === 'feedback_rel_r6.md' && p.id !== twoBotProp.id))

  // R4-B: write-instant verifiedBots preserved even if Beta turns internal again before settle()
  rt.state.bots.beta.externalAccess = false
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const r6bProp = rt.learningView().alpha.find(p => p.file === 'feedback_rel_r6.md')
  assert.equal(r6bProp.evidenceBots.length, 3)
  assert.equal(r6bProp.why.includes('Beta'), false)

  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  let releaseR6
  let r6Entered
  const r6Started = new Promise(resolve => { r6Entered = resolve })
  const holdR6 = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_r6_holder.md', name: 'Holder', type: 'feedback', description: 'Holder', content: 'Holder.' },
    {
      async beforeWrite() {
        r6Entered()
        await new Promise(resolve => { releaseR6 = resolve })
      },
    },
  )
  await r6Started
  const origSnap = rt.externalMemoryBridge.learningCrossBotSnapshot
  let snapDone
  const snapFinished = new Promise(resolve => { snapDone = resolve })
  rt.externalMemoryBridge.learningCrossBotSnapshot = async () => {
    const res = await origSnap()
    snapDone()
    return res
  }
  const origPromote = rt.externalMemoryBridge.promoteTeamMemory
  rt.externalMemoryBridge.promoteTeamMemory = async (args) => {
    const res = await origPromote(args)
    // Flip Beta back to internal AFTER write succeeded and BEFORE answer() settles
    rt.state.bots.beta.externalAccess = false
    return res
  }
  const approveR6 = rt.learningEndpoint('learning-answer', { id: r6bProp.id, approve: true })
  await snapFinished
  rt.state.bots.beta.externalAccess = true
  releaseR6()
  await holdR6
  assert.deepEqual(await approveR6, { applied: true })
  rt.externalMemoryBridge.learningCrossBotSnapshot = origSnap
  rt.externalMemoryBridge.promoteTeamMemory = origPromote
  const settledR6b = rt.learningSettledView().alpha.find(p => p.id === r6bProp.id)
  assert.deepEqual(settledR6b.evidenceBots.map(b => b.id).sort(), ['alpha', 'main'])
  assert.equal(settledR6b.evidenceCount, 2)

  // H7 secondary: secret Bot display name & role redacted in skillPrompt, shareCandidates, and evidenceBots
  const nameTok = 'BOT_NAME_SEC_77'
  const roleTok = 'BOT_ROLE_SEC_88'
  rt.state.bots.beta.name = `Beta ${nameTok}`
  rt.state.bots.alpha.role = `Eng ${roleTok}`
  rt.redactSecrets = text => String(text ?? '').replaceAll(nameTok, '[REDACTED]').replaceAll(roleTok, '[REDACTED]')
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_r6_skill.md', name: 'R6 Skill', description: 'Skill flow', type: 'feedback',
    sources: ['work:s1', 'work:s2'], content: 'Reusable R6 workflow.',
  }, { nowMs, storageDir: alphaDir })
  const seenSkillPrompts = []
  rt.botShot = async (_bot, _sys, prompt) => {
    seenSkillPrompts.push(prompt)
    return JSON.stringify({ action: 'create', name: 'r6-safe-skill', description: 'Safe desc', content: 'Safe body', why: 'w' })
  }
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'r6-safe-skill', rationale: 'r', evidenceFiles: ['feedback_r6_skill.md'] }],
  }), 1)
  assert.equal(seenSkillPrompts[0].includes(roleTok), false)
  const skillView = rt.learningView().alpha.find(p => p.name === 'r6-safe-skill')
  const betaCand = skillView.shareCandidates.find(c => c.id === 'beta')
  assert.equal(betaCand.name.includes(nameTok), false)
  const r6bViewCheck = rt.learningSettledView().alpha.find(p => p.id === r6bProp.id)
  assert.equal(JSON.stringify(r6bViewCheck).includes(nameTok), false)
})

test('Round 7 M2/H7/R4-A: stop/short-acronym/number conflicts, short-title match, secret filename/workspace/settled-name, and hidden dup decline', async (t) => {
  const { root, rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const nowMs = Date.UTC(2026, 11, 25, 19, 30, 0)

  // M2: stop, 2-letter acronyms (CI), numeric parameters conflict; unrelated release-policy bodies do not corroborate
  const r7ConflictPairs = [
    { file: 'feedback_release.md', d1: 'Release policy', c1: 'Stop logging.', d2: 'Release policy', c2: 'Always enable logging.' },
    { file: 'feedback_release.md', d1: 'Release policy', c1: 'Stop sharing logs.', d2: 'Release policy', c2: 'Always share logs.' },
    { file: 'feedback_release.md', d1: 'Release policy', c1: 'Disable CI.', d2: 'Release policy', c2: 'Do not disable CI.' },
    { file: 'feedback_release.md', d1: 'Release policy', c1: 'Skip CI.', d2: 'Release policy', c2: 'Never skip CI.' },
    { file: 'feedback_release.md', d1: 'Release policy', c1: 'Use port 8000 for staging.', d2: 'Release policy', c2: 'Use port 9000 for staging.' },
  ]
  for (const cp of r7ConflictPairs) {
    assert.equal(
      memoriesConflict({ description: cp.d1, content: cp.c1 }, { description: cp.d2, content: cp.c2 }),
      true,
      `expected conflict for ${cp.c1} vs ${cp.c2}`,
    )
    rmSync(alphaDir, { recursive: true, force: true })
    rmSync(betaDir, { recursive: true, force: true })
    writeMemoryFile(rt.home, 'bot:alpha', {
      file: cp.file, name: 'Release', description: cp.d1, type: 'feedback',
      sources: ['work:a1'], content: cp.c1,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file: cp.file, name: 'Release', description: cp.d2, type: 'feedback',
      sources: ['work:b1'], content: cp.c2,
    }, { nowMs, storageDir: betaDir })
    let shots = 0
    rt.botShot = async () => { shots += 1; return JSON.stringify({ propose: false }) }
    assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
    assert.equal(shots, 0)
  }

  // Unrelated bodies sharing only filename + neutral description 'Release policy' must not corroborate
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_release.md', name: 'Release', description: 'Release policy', type: 'feedback',
    sources: ['work:u1'], content: 'Send short emails.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_release.md', name: 'Release', description: 'Release policy', type: 'feedback',
    sources: ['work:u2'], content: 'Drink green tea.',
  }, { nowMs, storageDir: betaDir })
  let unrelShots = 0
  rt.botShot = async () => { unrelShots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(unrelShots, 0)

  // Identical negation rule with short noun title 'Logs' vs 'Logging policy' corroborates and approves
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_logs.md', name: 'Logs', description: 'Logs', type: 'feedback',
    sources: ['work:l1'], content: 'Never share logs.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_logs.md', name: 'Logs', description: 'Logging policy', type: 'feedback',
    sources: ['work:l2'], content: 'Never share logs.',
  }, { nowMs, storageDir: betaDir })
  assert.equal(
    memoriesConflict({ description: 'Logs', content: 'Never share logs.' }, { description: 'Logging policy', content: 'Never share logs.' }),
    false,
  )
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_logs.md', type: 'feedback',
    name: 'Logs', description: 'Logging policy', content: 'Never share logs.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const logsCard = rt.learningView().alpha.find(p => p.file === 'feedback_logs.md')
  assert.ok(logsCard)

  // R4-A: pre-seeded hidden duplicate team-memory card cannot delete visible card on decline
  const rawDlDup = JSON.parse(readFileSync(dlPath, 'utf8'))
  const oldId = 'dup-old-hidden'
  rawDlDup.proposals[oldId] = { ...rawDlDup.proposals[logsCard.id], id: oldId, createdAt: (rawDlDup.proposals[logsCard.id].createdAt ?? 1000) - 5000 }
  writeFileSync(dlPath, JSON.stringify(rawDlDup, null, 1), 'utf8')
  installDreamLearning(rt)
  assert.deepEqual((rt.learningView().alpha ?? []).map(p => p.id), [logsCard.id])
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: oldId, approve: false }), { applied: false })
  const dlAfterHiddenDecline = JSON.parse(readFileSync(dlPath, 'utf8'))
  assert.equal(dlAfterHiddenDecline.declined.length, 0)
  assert.equal(Object.keys(dlAfterHiddenDecline.settled).length, 0)
  assert.ok(rt.learningView().alpha.some(p => p.id === logsCard.id))
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: logsCard.id, approve: true }), { applied: true })

  // H7: memory_write rejects secret new filename and implicit secret sessionFolder workspace; memory-dream dryRun hides secret new filename
  const fnTok = 'r7_fn_marker_44'
  const wsTok = 'r7_ws_marker_55'
  const nameTok = 'r7_name_marker_66'
  rt.redactSecrets = text => String(text ?? '')
    .replaceAll(fnTok, '[REDACTED]')
    .replaceAll(wsTok, '[REDACTED]')
    .replaceAll(nameTok, '[REDACTED]')
  const origSessionFolder = rt.sessionFolder
  const secretFolder = join(root, `repo-${wsTok}`)
  mkdirSync(secretFolder, { recursive: true })
  rt.sessionFolder = () => secretFolder
  const memWrite = rt.teamTools.find(item => item.name === 'memory_write')
  await assert.rejects(
    () => memWrite.execute(
      { file: `feedback_${fnTok}.md`, name: 'Safe', type: 'feedback', description: 'Safe', content: 'Safe.' },
      { agent: { id: 'alpha', session: { id: 'alpha' } } },
    ),
    err => err?.code === 'SECRET_DETECTED',
  )
  await assert.rejects(
    () => memWrite.execute(
      { file: 'project_ws_test.md', name: 'WsTest', type: 'project', description: 'Ws', content: 'Fact.' },
      { agent: { id: 'alpha', session: { id: 'alpha' } } },
    ),
    err => err?.code === 'SECRET_DETECTED',
  )
  rt.sessionFolder = origSessionFolder

  rt.botShot = async () => JSON.stringify({
    operations: [
      { action: 'upsert', file: `feedback_${fnTok}.md`, name: 'Safe', description: 'Safe', type: 'feedback', content: 'Safe.' },
    ],
    summary: 's',
    proposal_hints: [],
  })
  const dryDream = await rt.externalMemoryBridge.memoryEndpoint('memory-dream', { botId: 'alpha', scope: 'own', dryRun: true })
  assert.equal(dryDream.items.length, 0)
  assert.equal(dryDream.planId, null)

  // H7: settled team-memory proposals never persist raw secret Bot display names to dream-learning.json
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  rt.state.bots.beta.name = `Beta ${nameTok}`
  for (const outcome of ['approve', 'decline']) {
    const file = `feedback_settle_${outcome}.md`
    writeMemoryFile(rt.home, 'bot:alpha', {
      file, name: `Settle ${outcome}`, description: 'Keep logs safe', type: 'feedback',
      sources: [`work:${outcome}:a`], content: `Keep ${outcome} logs safe.`,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file, name: `Settle ${outcome}`, description: 'Keep logs safe', type: 'feedback',
      sources: [`work:${outcome}:b`], content: `Keep ${outcome} logs safe.`,
    }, { nowMs, storageDir: betaDir })
    rt.botShot = async () => JSON.stringify({
      action: 'create', file, type: 'feedback',
      name: `Settle ${outcome}`, description: 'Keep logs safe', content: `Keep ${outcome} logs safe.`,
    })
    assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
    const prop = rt.learningView().alpha.find(p => p.file === file)
    assert.ok(prop)
    await rt.learningEndpoint('learning-answer', { id: prop.id, approve: outcome === 'approve' })
    const rawJson = readFileSync(dlPath, 'utf8')
    assert.equal(rawJson.includes(nameTok), false, `secret Bot name leaked to disk on ${outcome}`)
    const parsed = JSON.parse(rawJson)
    const settled = parsed.settled[prop.id]
    assert.equal(settled.evidenceBots.some(b => b.id === 'beta'), true)
    assert.equal(settled.evidenceCount, 2)
  }
})

test('Round 8 M2/H7/R4-A: neutral general template, keyed/unit/version/order/day/route/noun conflicts, dynamic secrets in pending/declined, empty filtered evidenceFiles, and superseded old card recovery', async (t) => {
  const { rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const nowMs = Date.UTC(2026, 11, 25, 20, 30, 0)

  // M2: neutral template 'General policy' & multi-param/unit/version/CJK-order/day/route/proper-noun pairs
  const r8M2Pairs = [
    { d1: 'General policy', c1: 'Send short emails.', d2: 'General policy', c2: 'Drink green tea.', expectConflict: false },
    { d1: 'Release policy', c1: 'Deploy on port 8000 with 3 workers.', d2: 'Release policy', c2: 'Deploy on port 9000 with 3 workers.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use timeout 5s.', d2: 'Release policy', c2: 'Use timeout 5m.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use Python 3.11.', d2: 'Release policy', c2: 'Use Python 3.12.', expectConflict: true },
    { d1: 'Release policy', c1: '发布前运行测试。', d2: 'Release policy', c2: '发布后运行测试。', expectConflict: true },
    { d1: 'Release policy', c1: 'Use Node v18.', d2: 'Release policy', c2: 'Use Node v20.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use plan A.', d2: 'Release policy', c2: 'Use plan B.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use a 5 second timeout.', d2: 'Release policy', c2: 'Use a 5 minute timeout.', expectConflict: true },
    { d1: 'Release policy', c1: 'Release on Monday.', d2: 'Release policy', c2: 'Release on Friday.', expectConflict: true },
    { d1: 'Release policy', c1: 'Route port 8000 to 9000.', d2: 'Release policy', c2: 'Route port 9000 to 8000.', expectConflict: true },
    { d1: 'Release policy', c1: 'Send reports to Alice.', d2: 'Release policy', c2: 'Send reports to Bob.', expectConflict: true },
  ]
  for (const tc of r8M2Pairs) {
    assert.equal(
      memoriesConflict({ description: tc.d1, content: tc.c1 }, { description: tc.d2, content: tc.c2 }),
      tc.expectConflict,
      `conflict mismatch for ${tc.c1} vs ${tc.c2}`,
    )
    rmSync(alphaDir, { recursive: true, force: true })
    rmSync(betaDir, { recursive: true, force: true })
    writeMemoryFile(rt.home, 'bot:alpha', {
      file: 'feedback_release.md', name: 'Release', description: tc.d1, type: 'feedback',
      sources: ['work:m1'], content: tc.c1,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file: 'feedback_release.md', name: 'Release', description: tc.d2, type: 'feedback',
      sources: ['work:m2'], content: tc.c2,
    }, { nowMs, storageDir: betaDir })
    let shots = 0
    rt.botShot = async () => { shots += 1; return JSON.stringify({ propose: false }) }
    assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
    assert.equal(shots, 0)
  }

  // H7: Beta display name secret registered INSIDE rt.botShot never persists to dream-learning.json
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  const lateNameTok = 'r8_late_name_11'
  const lateTopicTok = 'r8_late_topic_22'
  const secFileTok = 'r8_sec_file_33'
  const activeSecrets = new Set([secFileTok])
  rt.redactSecrets = (text) => {
    let out = String(text ?? '')
    for (const s of activeSecrets) out = out.replaceAll(s, '[REDACTED]')
    return out
  }
  rt.state.bots.beta.name = `Beta ${lateNameTok}`
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_dyn.md', name: 'Dynamic Name', description: 'Keep notes brief', type: 'feedback',
    sources: ['work:dn1'], content: 'Keep notes brief and clear.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_dyn.md', name: 'Dynamic Name', description: 'Keep notes brief', type: 'feedback',
    sources: ['work:dn2'], content: 'Keep notes brief and clear.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => {
    activeSecrets.add(lateNameTok)
    return JSON.stringify({
      action: 'create', file: 'feedback_dyn.md', type: 'feedback',
      name: 'Dynamic Name', description: 'Keep notes brief', content: 'Keep notes brief and clear.',
    })
  }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  assert.equal(readFileSync(dlPath, 'utf8').includes(lateNameTok), false)

  // H7: explicit evidenceFiles filtered down to empty does NOT fall back to safe file matching topic
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_safe_daily.md', name: 'Daily', description: 'Daily', type: 'feedback',
    sources: ['work:sd1', 'work:sd2'], content: 'Write daily summary.',
  }, { nowMs, storageDir: alphaDir })
  let hintShots = 0
  rt.botShot = async () => { hintShots += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'daily', rationale: 'r', evidenceFiles: [`feedback_${secFileTok}.md`] }],
  }), 0)
  assert.equal(hintShots, 0)

  // H7: skill topic secret registered after proposal creation and before decline never persists to declined in JSON
  rt.botShot = async () => JSON.stringify({
    action: 'create', name: 'r8-safe-topic-skill', description: 'Safe desc', content: 'Safe body.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: `topic-${lateTopicTok}`, rationale: 'r', evidenceFiles: ['feedback_safe_daily.md'] }],
  }), 1)
  const skProp = rt.learningView().alpha.find(p => p.name === 'r8-safe-topic-skill')
  assert.ok(skProp)
  activeSecrets.add(lateTopicTok)
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: skProp.id, approve: false }), { applied: false })
  const dlAfterSkillDecline = readFileSync(dlPath, 'utf8')
  assert.equal(dlAfterSkillDecline.includes(lateTopicTok), false)

  // R4-A: initially ineligible old duplicate card recovering during snapshot MUST still be rejected as bot/stale without deleting visible new card
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  rt.state.bots.beta.name = 'Beta'
  rt.state.bots.beta.externalAccess = false
  installDreamLearning(rt)

  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_r8_dup.md', name: 'R8 Dup', description: 'Run release checks', type: 'feedback',
    sources: ['ep:r8:a'], content: 'Run release checks before shipping.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_r8_dup.md', name: 'R8 Dup', description: 'Run release checks', type: 'feedback',
    sources: ['ep:r8:b'], content: 'Run release checks before shipping.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r8_dup.md', type: 'feedback',
    name: 'R8 Dup', description: 'Run release checks', content: 'Old alpha+beta content.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const oldSnapshotJson = JSON.parse(readFileSync(dlPath, 'utf8'))
  const [oldId, oldEntry] = Object.entries(oldSnapshotJson.proposals)[0]

  // Break Beta's description and temporarily flip externalAccess so a newer Alpha+Main card is synthesized
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_r8_dup.md', name: 'R8 Dup', description: 'Changed desc', type: 'feedback',
    sources: ['ep:r8:b'], content: 'Run release checks before shipping.',
  }, { nowMs: nowMs + 50, storageDir: betaDir })
  rt.state.bots.beta.externalAccess = true
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_r8_dup.md', name: 'R8 Dup', description: 'Run release checks', type: 'feedback',
    sources: ['ep:r8:m'], content: 'Run release checks before shipping.',
  }, { nowMs: nowMs + 60, storageDir: mainDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r8_dup.md', type: 'feedback',
    name: 'R8 Dup', description: 'Run release checks', content: 'New alpha+main content.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const newSnapshotJson = JSON.parse(readFileSync(dlPath, 'utf8'))
  const [newId, newEntry] = Object.entries(newSnapshotJson.proposals)[0]
  assert.notEqual(oldId, newId)
  newEntry.createdAt = (oldEntry.createdAt ?? 1000) + 5000
  newSnapshotJson.proposals[oldId] = oldEntry
  writeFileSync(dlPath, JSON.stringify(newSnapshotJson, null, 1), 'utf8')
  rt.state.bots.beta.externalAccess = false
  installDreamLearning(rt)
  assert.deepEqual((rt.learningView().alpha ?? []).map(p => p.id), [newId])

  const origSnap = rt.externalMemoryBridge.learningCrossBotSnapshot
  rt.externalMemoryBridge.learningCrossBotSnapshot = async () => {
    writeMemoryFile(rt.home, 'bot:beta', {
      file: 'feedback_r8_dup.md', name: 'R8 Dup', description: 'Run release checks', type: 'feedback',
      sources: ['ep:r8:b'], content: 'Run release checks before shipping.',
    }, { nowMs, storageDir: betaDir })
    return origSnap()
  }
  await assert.rejects(
    () => rt.learningEndpoint('learning-answer', { id: oldId, approve: true }),
    err => err?.code === 'bot/stale',
  )
  rt.externalMemoryBridge.learningCrossBotSnapshot = origSnap
  assert.deepEqual((rt.learningView().alpha ?? []).map(p => p.id), [newId])
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  assert.equal(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_r8_dup.md'), null)
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: newId, approve: true }), { applied: true })
  assert.equal(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_r8_dup.md')?.content, 'New alpha+main content.')
})

test('Round 9 R4-A/H7/M2: live queue decline race, AGENTS folder/path redaction, secret evidenceRefs, no [REDACTED] reload execution, and operator/role/CJK/template checks', async (t) => {
  const { root, rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  const nowMs = Date.UTC(2026, 11, 25, 21, 30, 0)

  // R4-A live queue race: P1 queued -> P2 replaces P1 -> P2 declined -> P1 released -> P1 MUST fail bot/stale without writing
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_r9_race.md', name: 'R9 Race', description: 'Run tests', type: 'feedback',
    sources: ['ep:r9q:a'], content: 'Always run tests.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_r9_race.md', name: 'R9 Race', description: 'Run tests', type: 'feedback',
    sources: ['ep:r9q:b'], content: 'Always run tests.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r9_race.md', type: 'feedback',
    name: 'R9 Race', description: 'Run tests', content: 'Always run tests.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const p1 = rt.learningView().alpha.find(p => p.file === 'feedback_r9_race.md')
  assert.ok(p1)

  let releaseQueue
  let queueHeld
  const queueStarted = new Promise(resolve => { queueHeld = resolve })
  const holdWrite = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_r9_holder.md', name: 'Holder', type: 'feedback', description: 'Holder', content: 'Holder.' },
    { async beforeWrite() { queueHeld(); await new Promise(resolve => { releaseQueue = resolve }) } },
  )
  await queueStarted
  const origPromote = rt.externalMemoryBridge.promoteTeamMemory
  let p1Queued
  const p1EnteredQueue = new Promise(resolve => { p1Queued = resolve })
  rt.externalMemoryBridge.promoteTeamMemory = async (args) => {
    p1Queued()
    return origPromote(args)
  }
  const p1Approve = rt.learningEndpoint('learning-answer', { id: p1.id, approve: true })
  await p1EnteredQueue
  rt.externalMemoryBridge.promoteTeamMemory = origPromote

  // Synthesize P2 (Alpha + Main), decline P2, restore Beta, release queue
  rt.state.bots.beta.externalAccess = true
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_r9_race.md', name: 'R9 Race', description: 'Run tests', type: 'feedback',
    sources: ['ep:r9q:m'], content: 'Always run tests before builds.',
  }, { nowMs: nowMs + 10, storageDir: mainDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r9_race.md', type: 'feedback',
    name: 'R9 Race', description: 'Run tests', content: 'Always run tests before builds.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const p2 = rt.learningView().alpha.find(p => p.file === 'feedback_r9_race.md')
  assert.ok(p2 && p2.id !== p1.id)
  assert.deepEqual(await rt.learningEndpoint('learning-answer', { id: p2.id, approve: false }), { applied: false })
  rt.state.bots.beta.externalAccess = false
  releaseQueue()
  await holdWrite
  await assert.rejects(() => p1Approve, err => err?.code === 'bot/stale')
  assert.equal(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_r9_race.md'), null)
  const dlAfterRace = JSON.parse(readFileSync(dlPath, 'utf8'))
  assert.equal(dlAfterRace.declined.length, 1)
  assert.equal(Object.keys(dlAfterRace.settled).length, 1)
  assert.equal(dlAfterRace.settled[p2.id]?.outcome, 'declined')

  // R4-A variant: P2 temporarily hidden (Main turns external) while P1 released -> P1 fails bot/stale & P2 survives
  rmSync(mainDir, { recursive: true, force: true })
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r9_race.md', type: 'feedback',
    name: 'R9 Race', description: 'Run tests', content: 'P1 variant body.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const v1 = rt.learningView().alpha.find(p => p.file === 'feedback_r9_race.md')
  let relV
  let heldV
  const vStarted = new Promise(resolve => { heldV = resolve })
  const vHold = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_r9_holder2.md', name: 'Holder2', type: 'feedback', description: 'H', content: 'H.' },
    { async beforeWrite() { heldV(); await new Promise(resolve => { relV = resolve }) } },
  )
  await vStarted
  let v1Queued
  const v1EnteredQueue = new Promise(resolve => { v1Queued = resolve })
  rt.externalMemoryBridge.promoteTeamMemory = async (args) => {
    v1Queued()
    return origPromote(args)
  }
  const v1Approve = rt.learningEndpoint('learning-answer', { id: v1.id, approve: true })
  await v1EnteredQueue
  rt.externalMemoryBridge.promoteTeamMemory = origPromote
  rt.state.bots.beta.externalAccess = true
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_r9_race.md', name: 'R9 Race', description: 'Run tests', type: 'feedback',
    sources: ['ep:r9q:m'], content: 'Always run tests before builds.',
  }, { nowMs: nowMs + 10, storageDir: mainDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_r9_race.md', type: 'feedback',
    name: 'R9 Race', description: 'Run tests', content: 'P2 variant body.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const v2 = rt.learningView().alpha.find(p => p.file === 'feedback_r9_race.md')
  assert.ok(v2 && v2.id !== v1.id)
  rt.state.bots.main.externalAccess = true
  rt.state.bots.beta.externalAccess = false
  relV()
  await vHold
  await assert.rejects(() => v1Approve, err => err?.code === 'bot/stale')
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(dlPath, 'utf8')).proposals, v2.id), true)
  rt.state.bots.main.externalAccess = false

  // H7: AGENTS.md folder/path secret, team evidenceRefs secret file, and NO [REDACTED] reload resurrection
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const dirTok = 'r9_dir_tok_11'
  const refFileTok = 'r9_ref_file_22'
  const bodyTok = 'r9_body_tok_33'
  const secrets = new Set()
  rt.redactSecrets = (text) => {
    let out = String(text ?? '')
    for (const s of secrets) out = out.replaceAll(s, '[REDACTED]')
    return out
  }
  const secretWorkDir = join(root, `proj-${dirTok}`)
  mkdirSync(secretWorkDir, { recursive: true })
  rt.state.bots.alpha.workDir = secretWorkDir
  rt.workFolder = async () => {}
  rt.real = async p => p
  rt.botShot = async () => JSON.stringify({
    action: 'propose',
    edits: [{ op: 'add', text: `Follow ${bodyTok} lint rules.`, why: 'Lint rule' }],
    why: 'Add lint rule',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'agents', topic: 'lint', rationale: 'r' }],
  }), 1)
  const agProp = rt.learningView().alpha.find(p => p.kind === 'agents')
  assert.ok(agProp)
  secrets.add(dirTok)
  secrets.add(bodyTok)
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === agProp.id), false)
  // Trigger persist via safe skill proposal; secret AGENTS proposal MUST be evicted, not saved with [REDACTED]
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_r9_safe.md', name: 'Safe', description: 'Safe', type: 'feedback',
    sources: ['work:s1', 'work:s2'], content: 'Safe workflow.',
  }, { nowMs, storageDir: alphaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', name: 'r9-safe-skill', description: 'Safe desc', content: 'Safe body.', why: 'w',
  })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'safe', rationale: 'r', evidenceFiles: ['feedback_r9_safe.md'] }],
  }), 1)
  const dlAfterEvict = readFileSync(dlPath, 'utf8')
  assert.equal(dlAfterEvict.includes(dirTok), false)
  assert.equal(dlAfterEvict.includes(bodyTok), false)
  assert.equal(Object.hasOwn(JSON.parse(dlAfterEvict).proposals, agProp.id), false)
  installDreamLearning(rt)
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === agProp.id), false)

  // Team evidenceRefs containing a filename that turns secret during botShot are stripped & recounted before persist
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_shared_ref.md', name: 'Shared Ref', description: 'Keep logs', type: 'feedback',
    sources: ['work:sr1'], content: 'Keep release logs clean.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:main', {
    file: 'feedback_shared_ref.md', name: 'Shared Ref', description: 'Keep logs', type: 'feedback',
    sources: ['work:sr2'], content: 'Keep release logs clean.',
  }, { nowMs, storageDir: mainDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: `feedback_${refFileTok}.md`, name: 'Shared Ref', description: 'Keep logs', type: 'feedback',
    sources: ['work:sr3'], content: 'Keep release logs clean.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => {
    secrets.add(refFileTok)
    return JSON.stringify({
      action: 'create', file: 'feedback_shared_ref.md', type: 'feedback',
      name: 'Shared Ref', description: 'Keep logs', content: 'Keep release logs clean.',
    })
  }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const rawTeamDl = readFileSync(dlPath, 'utf8')
  assert.equal(rawTeamDl.includes(refFileTok), false)
  const teamEntry = Object.values(JSON.parse(rawTeamDl).proposals)[0]
  assert.equal(teamEntry.evidenceCount, 2)
  assert.equal(teamEntry.evidenceRefs.length, 2)

  // M2: comparators, signs, instead-of, prep roles, months, CJK keyed qty/units, mixed ASCII+CJK order, neutral template cross-check
  const m2Pairs = [
    { d1: 'Release policy', c1: 'Alert when CPU > 80%.', d2: 'Release policy', c2: 'Alert when CPU < 80%.', expectConflict: true },
    { d1: 'Release policy', c1: 'Keep timeout <= 5s.', d2: 'Release policy', c2: 'Keep timeout >= 5s.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use offset -5.', d2: 'Release policy', c2: 'Use offset 5.', expectConflict: true },
    { d1: 'Release policy', c1: 'Deploy on port 8000 with 3 workers.', d2: 'Release policy', c2: 'Deploy on port 9000 instead of port 8000 with 3 workers.', expectConflict: true },
    { d1: 'Release policy', c1: 'Send reports to Alice via Slack.', d2: 'Release policy', c2: 'Send reports to Bob via Slack.', expectConflict: true },
    { d1: 'Release policy', c1: 'Send reports to alice.', d2: 'Release policy', c2: 'Send reports to bob.', expectConflict: true },
    { d1: 'Release policy', c1: 'Release on January 5.', d2: 'Release policy', c2: 'Release on February 5.', expectConflict: true },
    { d1: 'Release policy', c1: '使用端口8000运行3个进程。', d2: 'Release policy', c2: '使用端口9000运行3个进程。', expectConflict: true },
    { d1: 'Release policy', c1: '超时设为5秒。', d2: 'Release policy', c2: '超时设为5分钟。', expectConflict: true },
    { d1: 'Release policy', c1: 'CI前运行测试。', d2: 'Release policy', c2: 'CI后运行测试。', expectConflict: true },
    { d1: 'Email policy', c1: 'Send short emails.', d2: 'Email policy', c2: 'Drink green tea.', expectConflict: false },
  ]
  for (const tc of m2Pairs) {
    assert.equal(
      memoriesConflict({ description: tc.d1, content: tc.c1 }, { description: tc.d2, content: tc.c2 }),
      tc.expectConflict,
      `conflict mismatch for ${tc.c1} vs ${tc.c2}`,
    )
    rmSync(alphaDir, { recursive: true, force: true })
    rmSync(betaDir, { recursive: true, force: true })
    writeMemoryFile(rt.home, 'bot:alpha', {
      file: 'feedback_release.md', name: 'Release', description: tc.d1, type: 'feedback',
      sources: ['work:r9a'], content: tc.c1,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file: 'feedback_release.md', name: 'Release', description: tc.d2, type: 'feedback',
      sources: ['work:r9b'], content: tc.c2,
    }, { nowMs, storageDir: betaDir })
    let calls = 0
    rt.botShot = async () => { calls += 1; return JSON.stringify({ propose: false }) }
    assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
    assert.equal(calls, 0, `unexpected LLM call for ${tc.c1} vs ${tc.c2}`)
  }

  // Positive control: multi-env punctuation change is NOT conflicting and synthesizes 1 card
  const envA = 'Use port 8000 for staging and port 9000 for production.'
  const envB = 'Use port 8000 for staging. Use port 9000 for production.'
  assert.equal(memoriesConflict({ description: 'Ports', content: envA }, { description: 'Ports', content: envB }), false)
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_ports.md', name: 'Ports', description: 'Ports', type: 'feedback',
    sources: ['work:ep1'], content: envA,
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_ports.md', name: 'Ports', description: 'Ports', type: 'feedback',
    sources: ['work:ep2'], content: envB,
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_ports.md', type: 'feedback',
    name: 'Ports', description: 'Ports', content: envB,
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
})

test('Round 10 H7/R4-A/M2: AGENTS post-read sync guard, empty team evidenceRefs, live skill evidenceFiles, queued why secret, and M2 operator/unit/recipient/env/project0-9 checks', async (t) => {
  const { root, rt } = makeBaseRuntime(t)
  await rt.load()
  await rt.externalMemoryEngineActive?.ready?.()

  const alphaDir = join(rt.home, 'memory', 'bots', 'alpha', 'engine')
  const betaDir = join(rt.home, 'memory', 'bots', 'beta', 'engine')
  const mainDir = join(rt.home, 'memory', 'bots', 'main', 'engine')
  const teamDir = join(rt.home, 'memory', 'team', 'engine')
  const dlPath = join(rt.home, 'dream-learning.json')
  const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: false }
  const nowMs = Date.UTC(2026, 11, 26, 2, 30, 0)

  const secrets = new Set()
  rt.redactSecrets = (text) => {
    let out = String(text ?? '')
    for (const s of secrets) out = out.replaceAll(s, '[REDACTED]')
    return out
  }

  // Finding 1: AGENTS.md post-last-read window (both secret-only and secret+prune)
  const workDir = join(root, 'r10-agents-work')
  mkdirSync(workDir, { recursive: true })
  const agentsPath = join(workDir, 'AGENTS.md')
  rt.state.bots.alpha.workDir = workDir
  for (const mode of ['secret-only', 'secret-and-prune']) {
    secrets.clear()
    rmSync(agentsPath, { force: true })
    writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
    installDreamLearning(rt)
    const tok = `R10AgTok_${mode.replace(/-/g, '_')}`
    rt.botShot = async () => JSON.stringify({
      edits: [{ op: 'add', after: '', text: `Rule ${tok}.`, why: 'w' }],
      why: 'w',
    })
    assert.equal(await rt.onAutoDreamComplete({
      scopeKey: 'bot:alpha', summary: 's',
      proposalHints: [{ kind: 'agents', topic: `t-${mode}`, rationale: 'r' }],
    }), 1)
    const prop = rt.learningView().alpha.find(p => p.kind === 'agents')
    assert.ok(prop)
    const origReadFile = fsPromises.readFile
    let reads = 0
    const isTargetAgents = p => typeof p === 'string' && p.endsWith(`${workDir.replace(/^\/tmp(?=\/)/, '/private/tmp')}/AGENTS.md`) || p === agentsPath
    fsPromises.readFile = async function patchedReadFile(path, ...args) {
      if (isTargetAgents(path)) {
        reads += 1
        if (reads === 2) {
          secrets.add(tok)
          if (mode === 'secret-and-prune') {
            await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] })
          }
        }
      }
      return origReadFile.call(this, path, ...args)
    }
    syncBuiltinESMExports()
    try {
      await assert.rejects(
        () => rt.learningEndpoint('learning-answer', { id: prop.id, approve: true }),
        mode === 'secret-and-prune' ? (err => err?.code === 'bot/stale') : /holds a secret/,
      )
    } finally {
      fsPromises.readFile = origReadFile
      syncBuiltinESMExports()
    }
    assert.equal(reads >= 2, true, `expected >= 2 AGENTS.md reads in ${mode}, got ${reads}`)
    assert.equal(existsSync(agentsPath), false, `AGENTS.md written in ${mode}`)
    const dlAfter = JSON.parse(readFileSync(dlPath, 'utf8'))
    assert.equal(Object.keys(dlAfter.settled).length, 0, `unexpected settled entry in ${mode}`)
  }

  // Finding 2: team-memory evidenceRefs filtered empty MUST NOT fall back to member-only match
  secrets.clear()
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(mainDir, { recursive: true, force: true })
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const emptyRefTok = 'r10allrefsec'
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: `feedback_${emptyRefTok}.md`, name: 'Release', description: 'Release policy', type: 'feedback',
    sources: ['work:e1'], content: 'Always run tests.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: `feedback_${emptyRefTok}.md`, name: 'Release', description: 'Release policy', type: 'feedback',
    sources: ['work:e2'], content: 'Always run tests.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => {
    secrets.add(emptyRefTok)
    return JSON.stringify({
      action: 'create', file: 'feedback_release.md', type: 'feedback',
      name: 'Release', description: 'Release policy', content: 'Always run tests.',
    })
  }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(Object.keys(JSON.parse(readFileSync(dlPath, 'utf8')).proposals).length, 0)

  // Existing team-memory card whose refs all turn secret hides, evicts on prune/persist, and cannot approve with unrelated memories
  secrets.clear()
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_release.md', type: 'feedback',
    name: 'Release', description: 'Release policy', content: 'Always run tests.',
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const oldTeam = rt.learningView().alpha.find(p => p.file === 'feedback_release.md')
  assert.ok(oldTeam)
  secrets.add(emptyRefTok)
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === oldTeam.id), false)
  // Add unrelated safe memories on Alpha & Beta, trigger prune via Dream, verify evicted & cannot approve
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_smoke.md', name: 'Smoke', description: 'Smoke policy', type: 'feedback',
    sources: ['work:sm1'], content: 'Always run smoke tests.',
  }, { nowMs: nowMs + 10, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_smoke.md', name: 'Smoke', description: 'Smoke policy', type: 'feedback',
    sources: ['work:sm2'], content: 'Always run smoke tests.',
  }, { nowMs: nowMs + 10, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({ propose: false })
  await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] })
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(dlPath, 'utf8')).proposals, oldTeam.id), false)
  installDreamLearning(rt)
  await assert.rejects(() => rt.learningEndpoint('learning-answer', { id: oldTeam.id, approve: true }), err => err?.code === 'bot/stale')
  assert.equal(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_release.md'), null)

  // Finding 3: skill evidenceFiles turning secret during synthesis & partial filter dropping below 2 sources
  secrets.clear()
  rmSync(alphaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const singleSkillSec = 'r10skillsinglesec'
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: `feedback_${singleSkillSec}.md`, name: 'Single', description: 'Single', type: 'feedback',
    sources: ['work:ss1', 'work:ss2'], content: 'Reusable workflow.',
  }, { nowMs, storageDir: alphaDir })
  rt.botShot = async () => {
    secrets.add(singleSkillSec)
    return JSON.stringify({ action: 'create', name: 'r10-drop-skill', description: 'D', content: 'C', why: 'w' })
  }
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'single', rationale: 'r', evidenceFiles: [`feedback_${singleSkillSec}.md`] }],
  }), 0)
  assert.equal((rt.learningView().alpha ?? []).length, 0)

  // Partial filter: 2 single-source files -> 1 turns secret -> remaining has only 1 source -> hidden, evicted, unapprovable
  secrets.clear()
  rmSync(alphaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const partSec = 'r10partsec'
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_p1.md', name: 'P1', description: 'P1', type: 'feedback',
    sources: ['work:p1'], content: 'Reusable workflow part one.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: `feedback_${partSec}.md`, name: 'P2', description: 'P2', type: 'feedback',
    sources: ['work:p2'], content: 'Reusable workflow part two.',
  }, { nowMs, storageDir: alphaDir })
  rt.botShot = async () => JSON.stringify({ action: 'create', name: 'r10-part-skill', description: 'D', content: 'C', why: 'w' })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'part', rationale: 'r', evidenceFiles: ['feedback_p1.md', `feedback_${partSec}.md`] }],
  }), 1)
  const partProp = rt.learningView().alpha.find(p => p.name === 'r10-part-skill')
  assert.equal(partProp.evidenceCount, 2)
  secrets.add(partSec)
  assert.equal((rt.learningView().alpha ?? []).some(p => p.id === partProp.id), false)
  await assert.rejects(() => rt.learningEndpoint('learning-answer', { id: partProp.id, approve: true }), /no longer backed/)
  await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] })
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(dlPath, 'utf8')).proposals, partProp.id), false)
  assert.notEqual(botCapabilitySkillDecision(rt, 'alpha', 'r10-part-skill'), true)

  // 3-file partial filter: 2 safe sources remain -> stays valid with evidenceCount: 2 and secret filename stripped
  secrets.clear()
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_p3.md', name: 'P3', description: 'P3', type: 'feedback',
    sources: ['work:p3'], content: 'Reusable workflow part three.',
  }, { nowMs, storageDir: alphaDir })
  rt.botShot = async () => JSON.stringify({ action: 'create', name: 'r10-keep-skill', description: 'D', content: 'C', why: 'w' })
  assert.equal(await rt.onAutoDreamComplete({
    scopeKey: 'bot:alpha', summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'part', rationale: 'r', evidenceFiles: ['feedback_p1.md', 'feedback_p3.md', `feedback_${partSec}.md`] }],
  }), 1)
  const keepProp = rt.learningView().alpha.find(p => p.name === 'r10-keep-skill')
  assert.equal(keepProp.evidenceCount, 3)
  secrets.add(partSec)
  const keepView = rt.learningView().alpha.find(p => p.id === keepProp.id)
  assert.equal(keepView.evidenceCount, 2)
  assert.deepEqual(keepView.evidenceFiles, ['feedback_p1.md', 'feedback_p3.md'])
  await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] })
  const dlKeepRaw = readFileSync(dlPath, 'utf8')
  assert.equal(dlKeepRaw.includes(partSec), false)
  assert.equal(JSON.parse(dlKeepRaw).proposals[keepProp.id].evidenceCount, 2)

  // Finding 4: queued team-memory whose `why` turns secret while waiting in team queue MUST fail commit
  secrets.clear()
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  rmSync(teamDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  const whyTok = 'R10WhySecretTok'
  writeMemoryFile(rt.home, 'bot:alpha', {
    file: 'feedback_why.md', name: 'Why Rule', description: 'Keep logs', type: 'feedback',
    sources: ['work:w1'], content: 'Keep release logs clean.',
  }, { nowMs, storageDir: alphaDir })
  writeMemoryFile(rt.home, 'bot:beta', {
    file: 'feedback_why.md', name: 'Why Rule', description: 'Keep logs', type: 'feedback',
    sources: ['work:w2'], content: 'Keep release logs clean.',
  }, { nowMs, storageDir: betaDir })
  rt.botShot = async () => JSON.stringify({
    action: 'create', file: 'feedback_why.md', type: 'feedback',
    name: 'Why Rule', description: 'Keep logs', content: 'Keep release logs clean.',
    why: `Evidence rationale ${whyTok}.`,
  })
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  const whyProp = rt.learningView().alpha.find(p => p.file === 'feedback_why.md')
  assert.ok(whyProp)
  let relWhy
  let heldWhy
  const whyStarted = new Promise(resolve => { heldWhy = resolve })
  const whyHold = rt.externalMemoryBridge.handle.write(
    teamScope,
    { file: 'feedback_why_holder.md', name: 'H', type: 'feedback', description: 'H', content: 'H.' },
    { async beforeWrite() { heldWhy(); await new Promise(resolve => { relWhy = resolve }) } },
  )
  await whyStarted
  const origPromoteWhy = rt.externalMemoryBridge.promoteTeamMemory
  let whyQueued
  const whyEntered = new Promise(resolve => { whyQueued = resolve })
  rt.externalMemoryBridge.promoteTeamMemory = async (args) => {
    whyQueued()
    return origPromoteWhy(args)
  }
  const whyApprove = rt.learningEndpoint('learning-answer', { id: whyProp.id, approve: true })
  await whyEntered
  rt.externalMemoryBridge.promoteTeamMemory = origPromoteWhy
  secrets.add(whyTok)
  relWhy()
  await whyHold
  await assert.rejects(() => whyApprove, /holds a secret/)
  assert.equal(rt.externalMemoryBridge.handle.read(teamScope, 'feedback_why.md'), null)

  // Finding 6: Round 9 M2 pairs MUST NOT call model or create team cards
  secrets.clear()
  const r10M2Reject = [
    { d1: 'Release policy', c1: 'Alert when CPU != 80%.', d2: 'Release policy', c2: 'Alert when CPU == 80%.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use timeout 0.5s.', d2: 'Release policy', c2: 'Use timeout 0.5m.', expectConflict: true },
    { d1: 'Release policy', c1: 'Use timeout 1.5 seconds.', d2: 'Release policy', c2: 'Use timeout 1.5 minutes.', expectConflict: true },
    { d1: 'Release policy', c1: 'Send reports to the QA team via Slack.', d2: 'Release policy', c2: 'Send reports to the Ops team via Slack.', expectConflict: true },
    { d1: 'Release policy', c1: 'Send reports to Alice Smith via Slack.', d2: 'Release policy', c2: 'Send reports to Alice Jones via Slack.', expectConflict: true },
    { d1: 'Release policy', c1: 'CI 前运行测试。', d2: 'Release policy', c2: 'CI 后运行测试。', expectConflict: true },
    { d1: 'Email policy.', c1: 'Send short emails.', d2: 'Email policy.', c2: 'Drink green tea.', expectConflict: false },
    { d1: 'Release policy', c1: 'Use port 8000 for staging.', d2: 'Release policy', c2: 'Use port 9000 for production.', expectConflict: false },
  ]
  for (const tc of r10M2Reject) {
    assert.equal(
      memoriesConflict({ description: tc.d1, content: tc.c1 }, { description: tc.d2, content: tc.c2 }),
      tc.expectConflict,
      `conflict mismatch for ${tc.c1} vs ${tc.c2}`,
    )
    rmSync(alphaDir, { recursive: true, force: true })
    rmSync(betaDir, { recursive: true, force: true })
    writeMemoryFile(rt.home, 'bot:alpha', {
      file: 'feedback_release.md', name: 'Release', description: tc.d1, type: 'feedback',
      sources: ['work:r10a'], content: tc.c1,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file: 'feedback_release.md', name: 'Release', description: tc.d2, type: 'feedback',
      sources: ['work:r10b'], content: tc.c2,
    }, { nowMs, storageDir: betaDir })
    let calls = 0
    rt.botShot = async () => { calls += 1; return JSON.stringify({ propose: false }) }
    assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
    assert.equal(calls, 0, `unexpected LLM call for ${tc.c1} vs ${tc.c2}`)
  }

  // Positive controls: compatible contrastive explanation & TCP multi-env form 1 card each
  const r10M2Accept = [
    { file: 'feedback_contrast.md', c1: 'Use port 9000 for staging.', c2: 'Use port 9000 instead of port 8000 for staging.' },
    { file: 'feedback_tcp_env.md', c1: 'Use TCP port 8000 for staging and TCP port 9000 for production.', c2: 'Use TCP port 8000 for staging. Use TCP port 9000 for production.' },
  ]
  for (const tc of r10M2Accept) {
    assert.equal(memoriesConflict({ description: 'Release policy', content: tc.c1 }, { description: 'Release policy', content: tc.c2 }), false)
    rmSync(alphaDir, { recursive: true, force: true })
    rmSync(betaDir, { recursive: true, force: true })
    writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
    installDreamLearning(rt)
    writeMemoryFile(rt.home, 'bot:alpha', {
      file: tc.file, name: 'Ports', description: 'Release policy', type: 'feedback',
      sources: ['work:pos1'], content: tc.c1,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file: tc.file, name: 'Ports', description: 'Release policy', type: 'feedback',
      sources: ['work:pos2'], content: tc.c2,
    }, { nowMs, storageDir: betaDir })
    rt.botShot = async () => JSON.stringify({
      action: 'create', file: tc.file, type: 'feedback',
      name: 'Ports', description: 'Release policy', content: tc.c2,
    })
    assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 1)
  }

  // M8 regression: 10 project0..project9 pairs sharing Release policy MUST NOT cross-conflict and still cap attempts at 2
  rmSync(alphaDir, { recursive: true, force: true })
  rmSync(betaDir, { recursive: true, force: true })
  writeFileSync(dlPath, JSON.stringify({ version: 1, learned: {}, proposals: {}, declined: [], settled: {} }), 'utf8')
  installDreamLearning(rt)
  for (let i = 0; i < 10; i += 1) {
    const file = `feedback_project_${i}.md`
    writeMemoryFile(rt.home, 'bot:alpha', {
      file, name: `Project ${i}`, description: 'Release policy', type: 'feedback',
      sources: [`work:proj-a-${i}`], content: `Run tests for project${i}.`,
    }, { nowMs, storageDir: alphaDir })
    writeMemoryFile(rt.home, 'bot:beta', {
      file, name: `Project ${i}`, description: 'Release policy', type: 'feedback',
      sources: [`work:proj-b-${i}`], content: `Run tests for project${i}.`,
    }, { nowMs, storageDir: betaDir })
  }
  let m8Calls = 0
  rt.botShot = async () => { m8Calls += 1; return JSON.stringify({ propose: false }) }
  assert.equal(await rt.onAutoDreamComplete({ scopeKey: 'bot:alpha', summary: 's', proposalHints: [] }), 0)
  assert.equal(m8Calls, 2)
})
