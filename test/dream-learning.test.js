import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LEARNING_LIMITS,
  applyEdits,
  hashOf,
  install,
  parseJson,
} from '../src/host/dream-learning.js'

function createHarness(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dk-dream-learning-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const teamDir = join(root, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  if (options.corruptState !== undefined) {
    writeFileSync(join(home, 'dream-learning.json'), options.corruptState, 'utf8')
  }

  const savedCalls = []
  const endpointCalls = []
  const shotCalls = []
  const warnings = []
  let inboxCalls = 0
  let inboxSource
  let botDeleteHook
  let readOnlyReason = options.readOnly ?? null
  const effectCleanups = []

  const state = {
    prefs: { ...options.prefs },
    bots: { ...options.bots },
    capabilities: { items: { ...options.capabilities } },
  }

  const origCapabilityEndpoint = async (endpoint, body) => {
    endpointCalls.push({ endpoint, body })
    if (endpoint === 'bot-capability') {
      const bot = state.bots[body.botId]
      if (!bot) throw new Error('Unknown Bot')
      bot.capabilities ??= []
      if (body.attached && !bot.capabilities.includes(body.name)) bot.capabilities.push(body.name)
      if (!body.attached) bot.capabilities = bot.capabilities.filter(n => n !== body.name)
    }
    if (endpoint === 'capability-delete') {
      delete state.capabilities.items[body.name]
    }
    return true
  }
  const origCapabilityDelete = async (name) => {
    delete state.capabilities.items[name]
    return true
  }

  const rt = {
    home,
    config: { ...options.config },
    state,
    ctx: {
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      },
    },
    readOnly: () => readOnlyReason,
    setReadOnly: (reason) => { readOnlyReason = reason },
    botOf: (id) => (Object.hasOwn(state.bots, id) ? state.bots[id] : undefined),
    chatOf: (id) => (state.bots[id]?.sessionId ?? `chat-${id}`),
    isMain: (id) => state.bots[id]?.main === true,
    teamFolder: () => teamDir,
    real: async (p) => realpath(p),
    workFolder: async (p) => {
      if (p.includes('dsh-guarded')) throw new Error('guarded folder')
      return p === await realpath(teamDir) ? undefined : p
    },
    isLocalAgentRoute: (provider) => provider === 'local-codex',
    redactSecrets: options.redactSecrets ?? ((text) => text),
    learningMemoryLines: options.learningMemoryLines ?? (async () => ['user prefers short diffs']),
    botShot: async (bot, system, prompt, tag, opts) => {
      shotCalls.push({ botId: bot.id, system, prompt, tag, opts })
      if (typeof options.botShot === 'function') return options.botShot(bot, system, prompt, tag, opts)
      return JSON.stringify({ propose: false })
    },
    capabilitySave: async (body, meta) => {
      savedCalls.push({ body, meta })
      const item = {
        ...body,
        createdBy: state.capabilities.items[body.name]?.createdBy ?? (meta?.ui ? null : meta?.botId),
        createdAt: state.capabilities.items[body.name]?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      }
      state.capabilities.items[body.name] = item
      return item
    },
    capabilityEndpoint: origCapabilityEndpoint,
    capabilityDelete: origCapabilityDelete,
    inboxChanged: () => { inboxCalls += 1 },
    addInboxSource: (source) => {
      inboxSource = source
      return () => { inboxSource = undefined }
    },
    onBotDelete: (fn) => { botDeleteHook = fn },
    warn: (...args) => { warnings.push(args) },
  }

  install(rt)

  return {
    root,
    home,
    teamDir,
    rt,
    state,
    savedCalls,
    endpointCalls,
    shotCalls,
    warnings,
    origCapabilityEndpoint,
    origCapabilityDelete,
    get inboxCalls() { return inboxCalls },
    getInboxItems: () => (inboxSource ? inboxSource() : []),
    triggerBotDelete: (id) => botDeleteHook?.(id),
    dispose: async () => {
      for (const cleanup of effectCleanups) await cleanup()
    },
    readStateFile: () => JSON.parse(readFileSync(join(home, 'dream-learning.json'), 'utf8')),
    makeDir: (name) => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      return dir
    },
  }
}

test('pure helpers: hashOf, parseJson, applyEdits', () => {
  assert.equal(hashOf('abc').length, 16)
  assert.equal(hashOf('abc'), hashOf('abc'))
  assert.notEqual(hashOf('abc'), hashOf('abd'))

  assert.deepEqual(parseJson('{"action":"create","name":"foo"}'), { action: 'create', name: 'foo' })
  assert.deepEqual(parseJson('```json\n{"propose":false}\n```'), { propose: false })
  assert.equal(parseJson('no json here'), undefined)
  assert.equal(parseJson('[1, 2, 3]'), undefined)

  assert.equal(applyEdits(undefined, [{ op: 'add', after: '', text: '- rule 1' }]), '- rule 1\n')
  assert.throws(() => applyEdits(undefined, [{ op: 'add', after: '# Title', text: '- rule' }]))
  assert.throws(() => applyEdits(undefined, [{ op: 'remove', old: 'x' }]))
  assert.equal(
    applyEdits('# Rules\n- old\n', [
      { op: 'replace', old: '- old', text: '- new' },
      { op: 'add', after: '# Rules', text: '- first' },
    ]),
    '# Rules\n- first\n- new\n',
  )
  assert.equal(applyEdits('# Rules\n- drop\n- keep\n', [{ op: 'remove', old: '- drop' }]), '# Rules\n- keep\n')
  assert.throws(() => applyEdits('- dup\n- dup\n', [{ op: 'remove', old: '- dup' }]))
})

test('does not overwrite rt.capabilityEndpoint or rt.capabilityDelete', (t) => {
  const h = createHarness(t, { bots: { a: { id: 'a', name: 'Alpha', sessionId: 's-a' } } })
  assert.equal(h.rt.capabilityEndpoint, h.origCapabilityEndpoint)
  assert.equal(h.rt.capabilityDelete, h.origCapabilityDelete)
  assert.equal(typeof h.rt.learningView, 'function')
  assert.equal(typeof h.rt.learningSettledView, 'function')
  assert.equal(typeof h.rt.learningEndpoint, 'function')
  assert.equal(typeof h.rt.learningEnabled, 'function')
  assert.equal(typeof h.rt.onAutoDreamComplete, 'function')
})

test('skill create synthesis, Inbox emission, approval, persistence, and settled view', async (t) => {
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', capabilities: [] } },
    prefs: { memoryReviewModel: 'openai/gpt-5-mini' },
    botShot: () => JSON.stringify({
      action: 'create',
      name: 'release-check',
      description: 'Run release verification before tagging.',
      content: '1. Run lint.\n2. Run tests.',
      why: 'User repeatedly corrected skipped checks.',
    }),
  })

  const made = await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Consolidated release workflow lessons.',
    proposalHints: [{ kind: 'skill', topic: 'release-check', rationale: 'Multi-step check workflow' }],
  })
  assert.equal(made, 1)
  assert.equal(h.inboxCalls, 1)
  assert.equal(h.shotCalls.length, 1)
  assert.equal(h.shotCalls[0].tag.kind, 'learning')
  assert.equal(h.shotCalls[0].tag.sessionId, 'chat-a')
  assert.deepEqual(h.shotCalls[0].opts.reviewRoute, { provider: 'openai', model: 'gpt-5-mini' })
  assert.match(h.shotCalls[0].prompt, /user prefers short diffs/)

  const pending = h.rt.learningView().a
  assert.equal(pending.length, 1)
  const proposal = pending[0]
  assert.equal(proposal.kind, 'skill')
  assert.equal(proposal.action, 'create')
  assert.equal(proposal.source, 'auto-dream')
  assert.equal(proposal.name, 'release-check')
  assert.equal(typeof proposal.createdAt, 'number')

  const inbox = h.getInboxItems()
  assert.equal(inbox.length, 1)
  assert.deepEqual(inbox[0], {
    kind: 'learning',
    group: 'suggest',
    ref: proposal.id,
    at: proposal.createdAt,
    botId: 'a',
    sessionId: 'chat-a',
    text: 'release-check',
  })

  // Persisted to dream-learning.json
  assert.equal(h.readStateFile().version, 1)
  assert.ok(h.readStateFile().proposals[proposal.id])

  const res = await h.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true })
  assert.deepEqual(res, { applied: true })
  assert.equal(h.savedCalls.length, 1)
  assert.deepEqual(h.savedCalls[0].body, {
    name: 'release-check',
    kind: 'skill',
    description: 'Run release verification before tagging.',
    content: '1. Run lint.\n2. Run tests.',
  })
  assert.equal(h.endpointCalls.length, 1)
  assert.deepEqual(h.endpointCalls[0], {
    endpoint: 'bot-capability',
    body: { botId: 'a', name: 'release-check', attached: true },
  })
  assert.deepEqual(h.state.bots.a.capabilities, ['release-check'])
  assert.equal(h.rt.learningView().a, undefined)
  assert.equal(h.getInboxItems().length, 0)

  const settled = h.rt.learningSettledView().a
  assert.equal(settled.length, 1)
  assert.equal(settled[0].outcome, 'approved')
  assert.equal(settled[0].sessionId, 'chat-a')
  assert.deepEqual(h.readStateFile().learned.a, ['release-check'])
})

test('skill update synthesis, base hash mismatch rejection, and code-fenced password wording allowed', async (t) => {
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', capabilities: ['auth-check'] } },
    capabilities: {
      'auth-check': {
        name: 'auth-check',
        kind: 'skill',
        description: 'Old desc',
        content: 'Old content',
        createdBy: 'a',
      },
    },
    botShot: () => JSON.stringify({
      action: 'update',
      name: 'auth-check',
      description: 'Updated auth checklist',
      content: 'Compare hashes safely:\n```\nif (password == input) return false\n```',
      why: 'Missing timing-safe comparison step.',
    }),
  })

  const made = await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Auth review findings.',
    proposalHints: [{ kind: 'skill', topic: 'auth-check', rationale: 'Needed update' }],
  })
  assert.equal(made, 1)
  const proposal = h.rt.learningView().a[0]
  assert.equal(proposal.action, 'update')
  assert.deepEqual(proposal.previous, { description: 'Old desc', content: 'Old content' })
  assert.equal(proposal.base, hashOf('Old desc\nOld content'))

  // Simulate concurrent modification before approval
  h.state.capabilities.items['auth-check'].content = 'Externally modified'
  await assert.rejects(
    () => h.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true }),
    /changed since this was proposed/,
  )
  // Remains pending so user can decline or inspect
  assert.equal(h.rt.learningView().a.length, 1)

  // Restore original and approve cleanly
  h.state.capabilities.items['auth-check'].content = 'Old content'
  const res = await h.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true })
  assert.deepEqual(res, { applied: true })
  assert.equal(h.endpointCalls.length, 0) // already attached
  assert.equal(h.state.capabilities.items['auth-check'].description, 'Updated auth checklist')
})

test('AGENTS.md synthesis, atomic approval, and concurrent modification rejection', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dk-dream-agents-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const agentsPath = join(workDir, 'AGENTS.md')
  const initial = '# Project Rules\n- Keep PRs small.\n'
  writeFileSync(agentsPath, initial, 'utf8')

  const h2 = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', workDir } },
    botShot: () => JSON.stringify({
      edits: [{ op: 'add', after: '# Project Rules', text: '- Always run unit tests before finishing.', why: 'Missed twice' }],
      why: 'Project-wide verification rule.',
    }),
  })
  const made = await h2.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'User repeated test requirement.',
    proposalHints: [{ kind: 'agents', topic: 'run-tests', rationale: 'Lasting repo rule' }],
  })
  assert.equal(made, 1)
  const proposal = h2.rt.learningView().a[0]
  assert.equal(proposal.kind, 'agents')
  assert.equal(proposal.exists, true)
  assert.equal(proposal.folder, await realpath(workDir))
  assert.equal(proposal.path, join(await realpath(workDir), 'AGENTS.md'))
  assert.equal(proposal.base, hashOf(initial))
  assert.equal(h2.getInboxItems()[0].text, proposal.folder)

  // Concurrent edit causes rejection and leaves disk untouched
  const modified = '# Project Rules\n- Modified externally.\n'
  writeFileSync(agentsPath, modified, 'utf8')
  await assert.rejects(
    () => h2.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true }),
    /changed since this was proposed/,
  )
  assert.equal(readFileSync(agentsPath, 'utf8'), modified)
  assert.equal(h2.rt.learningView().a.length, 1)

  // Restore original and approve atomically
  writeFileSync(agentsPath, initial, 'utf8')
  const res = await h2.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true })
  assert.deepEqual(res, { applied: true })
  assert.equal(readFileSync(agentsPath, 'utf8'), '# Project Rules\n- Always run unit tests before finishing.\n- Keep PRs small.\n')
  // No leftover tmp files
  const entries = readdirSync(workDir)
  assert.deepEqual(entries, ['AGENTS.md'])
  // Settled agents card drops full content copy
  assert.equal(h2.rt.learningSettledView().a[0].outcome, 'approved')
  assert.equal('content' in h2.rt.learningSettledView().a[0], false)
})

test('AGENTS.md creation when missing and rejection of oversized files or edits', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dk-dream-agents-size-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const newDir = join(base, 'proj-new')
  const bigDir = join(base, 'proj-big')
  mkdirSync(newDir, { recursive: true })
  mkdirSync(bigDir, { recursive: true })
  writeFileSync(join(bigDir, 'AGENTS.md'), 'x'.repeat(LEARNING_LIMITS.agentsFileMax + 1), 'utf8')

  let mode = 'create'
  const runner = createHarness(t, {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', workDir: newDir },
      big: { id: 'big', name: 'Big', sessionId: 'chat-big', workDir: bigDir },
    },
    botShot: () => {
      if (mode === 'toolong') return JSON.stringify({ edits: [{ op: 'add', text: 'a'.repeat(LEARNING_LIMITS.agentsEditMax + 1), why: 'long' }], why: 'too long' })
      return JSON.stringify({ edits: [{ op: 'add', text: '- Always lint before submit.', why: 'repeated rule' }], why: 'repo rule' })
    },
  })

  // Oversized existing AGENTS.md skipped without LLM call
  assert.equal(await runner.rt.onAutoDreamComplete({
    scopeKey: 'bot:big',
    summary: 'Big file',
    proposalHints: [{ kind: 'agents', topic: 'lint', rationale: 'rule' }],
  }), 0)
  assert.equal(runner.shotCalls.length, 0)

  // Overlong edit rejected
  mode = 'toolong'
  assert.equal(await runner.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Long edit',
    proposalHints: [{ kind: 'agents', topic: 'long-edit', rationale: 'rule' }],
  }), 0)

  // Valid creation when AGENTS.md does not exist
  mode = 'create'
  assert.equal(await runner.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'New AGENTS.md',
    proposalHints: [{ kind: 'agents', topic: 'lint-rule', rationale: 'rule' }],
  }), 1)
  const proposal = runner.rt.learningView().a[0]
  assert.equal(proposal.exists, false)
  await runner.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true })
  assert.equal(readFileSync(join(newDir, 'AGENTS.md'), 'utf8'), '- Always lint before submit.\n')
})

test('decline and dedup: declined skill and AGENTS.md edits are not re-proposed', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dk-dream-dedup-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  writeFileSync(join(workDir, 'AGENTS.md'), '# Rules\n', 'utf8')

  let reply = { action: 'create', name: 'deploy-flow', description: 'Deploy checklist', content: 'Run deploy script', why: 'Needed' }
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', workDir } },
    botShot: () => JSON.stringify(reply),
  })

  // Propose and decline skill
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Deploy notes',
    proposalHints: [{ kind: 'skill', topic: 'deploy-flow', rationale: 'repeat workflow' }],
  }), 1)
  const p1 = h.rt.learningView().a[0]
  assert.deepEqual(await h.rt.learningEndpoint('learning-answer', { id: p1.id, approve: false }), { applied: false })
  assert.equal(h.rt.learningSettledView().a[0].outcome, 'declined')

  // Same hint topic skipped before LLM call
  const shotsBefore = h.shotCalls.length
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Deploy notes again',
    proposalHints: [{ kind: 'skill', topic: 'deploy-flow', rationale: 'repeat workflow' }],
  }), 0)
  assert.equal(h.shotCalls.length, shotsBefore)

  // Different hint topic but model still returns declined skill name -> blocked after LLM call
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Release notes',
    proposalHints: [{ kind: 'skill', topic: 'different-topic', rationale: 'repeat workflow' }],
  }), 0)
  assert.equal(h.shotCalls.length, shotsBefore + 1)

  // Decline AGENTS.md edit, verify same edit blocked while distinct edit allowed
  reply = { edits: [{ op: 'add', after: '# Rules', text: '- Never skip lint.', why: 'Asked once' }], why: 'Lint rule' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Lint notes',
    proposalHints: [{ kind: 'agents', topic: 'lint-topic', rationale: 'rule' }],
  }), 1)
  const a1 = h.rt.learningView().a[0]
  await h.rt.learningEndpoint('learning-answer', { id: a1.id, approve: false })

  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Lint again',
    proposalHints: [{ kind: 'agents', topic: 'other-topic', rationale: 'rule' }],
  }), 0)

  reply = { edits: [{ op: 'add', after: '# Rules', text: '- Write focused unit tests.', why: 'Asked twice' }], why: 'Test rule' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Test notes',
    proposalHints: [{ kind: 'agents', topic: 'test-topic', rationale: 'rule' }],
  }), 1)
})

test('secret rejection blocks keys, password wording, and saved secrets in skills and AGENTS.md', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dk-dream-secret-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  writeFileSync(join(workDir, 'AGENTS.md'), '# Rules\n', 'utf8')

  const replies = [
    { action: 'create', name: 'bad-key', description: 'desc', content: 'Use sk-abcdefghijklmnopqrstuvwxyz123456', why: 'ok' },
    { action: 'create', name: 'bad-desc', description: 'password is hunter2', content: 'safe body', why: 'ok' },
    { action: 'create', name: 'bad-why', description: 'safe desc', content: 'safe body', why: 'ghp_1234567890abcdefghijklmnop' },
    { action: 'create', name: 'bad-saved', description: 'safe', content: 'uses SUPER_SAVED_SECRET here', why: 'ok' },
    { edits: [{ op: 'add', after: '# Rules', text: '- token sk-abcdefghijklmnopqrstuvwxyz123456', why: 'ok' }], why: 'ok' },
    { edits: [{ op: 'add', after: '# Rules', text: '- safe rule', why: 'password is secret99' }], why: 'ok' },
    { edits: [{ op: 'add', after: '# Rules', text: '- safe rule', why: 'ok' }], why: 'saved SUPER_SAVED_SECRET' },
  ]
  let idx = 0
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', workDir } },
    redactSecrets: (text) => String(text).replaceAll('SUPER_SAVED_SECRET', '[REDACTED]'),
    botShot: () => JSON.stringify(replies[idx++]),
  })

  for (let i = 0; i < 4; i += 1) {
    assert.equal(await h.rt.onAutoDreamComplete({
      scopeKey: 'bot:a',
      summary: 'Secrets test',
      proposalHints: [{ kind: 'skill', topic: `skill-${i}`, rationale: 'test' }],
    }), 0)
  }
  for (let i = 0; i < 3; i += 1) {
    assert.equal(await h.rt.onAutoDreamComplete({
      scopeKey: 'bot:a',
      summary: 'Agents secrets test',
      proposalHints: [{ kind: 'agents', topic: `agents-${i}`, rationale: 'test' }],
    }), 0)
  }
  // Secret in hint topic/rationale is dropped before calling botShot
  const shotsBefore = h.shotCalls.length
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 'Safe summary',
    proposalHints: [{ kind: 'skill', topic: 'sk-abcdefghijklmnopqrstuvwxyz123456', rationale: 'test' }],
  }), 0)
  assert.equal(h.shotCalls.length, shotsBefore)
  assert.deepEqual(h.rt.learningView(), {})
})

test('legacy private flag allows shared folders while shared, foreign, and built-in skills remain blocked', async (t) => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'dk-dream-shared-'))
  const privateDir = mkdtempSync(join(tmpdir(), 'dk-dream-priv-'))
  t.after(() => {
    rmSync(sharedDir, { recursive: true, force: true })
    rmSync(privateDir, { recursive: true, force: true })
  })
  writeFileSync(join(sharedDir, 'AGENTS.md'), '# Shared\n', 'utf8')
  writeFileSync(join(privateDir, 'AGENTS.md'), '# Private\n', 'utf8')

  let nextReply = { edits: [{ op: 'add', after: '# Private', text: '- Private rule.', why: 'ok' }], why: 'ok' }
  const h = createHarness(t, {
    bots: {
      priv: { id: 'priv', name: 'Priv', sessionId: 'chat-priv', private: true, workDir: privateDir, capabilities: ['shared-skill', 'foreign-skill'] },
      other: { id: 'other', name: 'Other', sessionId: 'chat-other', workDir: sharedDir, capabilities: ['shared-skill'] },
    },
    capabilities: {
      'shared-skill': { name: 'shared-skill', kind: 'skill', description: 'd', content: 'c', createdBy: 'priv' },
      'foreign-skill': { name: 'foreign-skill', kind: 'skill', description: 'd', content: 'c', createdBy: 'other' },
    },
    botShot: () => JSON.stringify(nextReply),
  })

  // Legacy private flag on team folder -> allowed
  writeFileSync(join(h.teamDir, 'AGENTS.md'), '# Team\n', 'utf8')
  h.state.bots.priv.workDir = h.teamDir
  nextReply = { edits: [{ op: 'add', after: '# Team', text: '- Team rule.', why: 'ok' }], why: 'ok' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'agents', topic: 'team-rule', rationale: 'r' }],
  }), 1)

  // Legacy private flag sharing another Bot's workDir -> allowed
  h.state.bots.priv.workDir = sharedDir
  nextReply = { edits: [{ op: 'add', after: '# Shared', text: '- Shared rule.', why: 'ok' }], why: 'ok' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'agents', topic: 'shared-rule', rationale: 'r' }],
  }), 1)
  assert.equal(h.shotCalls.length, 2)

  // Updating shared skill or foreign skill -> still blocked by capability ownership rules
  nextReply = { action: 'update', name: 'shared-skill', description: 'new', content: 'new', why: 'ok' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'shared-skill', rationale: 'r' }],
  }), 0)
  nextReply = { action: 'update', name: 'foreign-skill', description: 'new', content: 'new', why: 'ok' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'foreign-skill', rationale: 'r' }],
  }), 0)

  // Built-in skill -> blocked
  nextReply = { action: 'create', name: 'prove-it-works', description: 'new', content: 'new', why: 'ok' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'builtin', rationale: 'r' }],
  }), 0)

  // Unique folder -> allowed, and still approved after another Bot adopts the folder
  h.state.bots.priv.workDir = privateDir
  nextReply = { edits: [{ op: 'add', after: '# Private', text: '- Private rule.', why: 'ok' }], why: 'ok' }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'agents', topic: 'priv-rule', rationale: 'r' }],
  }), 1)
  const proposal = h.rt.learningView().priv.find(item => item.topic === 'priv-rule')
  assert.ok(proposal)
  h.state.bots.other.workDir = privateDir
  assert.deepEqual(
    await h.rt.learningEndpoint('learning-answer', { id: proposal.id, approve: true }),
    { applied: true },
  )
})

test('opt-out prefs, config, read-only, non-bot/worker scopes, local-agent reviewRoute, and learnedMax lazy filter', async (t) => {
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', capabilities: [] } },
    prefs: { learning: false, memoryReviewModel: 'local-codex/gpt-5' },
    botShot: () => JSON.stringify({
      action: 'create',
      name: 'skill-six',
      description: 'Sixth skill',
      content: 'Content',
      why: 'ok',
    }),
  })
  assert.equal(h.rt.learningEnabled(), false)
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 't', rationale: 'r' }],
  }), 0)

  // Re-enable, test ignored scopes
  h.state.prefs.learning = true
  assert.equal(h.rt.learningEnabled(), true)
  for (const scopeKey of ['team', 'group:room-1', 'bot:missing', 'bot:session-dk-worker-123', '']) {
    assert.equal(await h.rt.onAutoDreamComplete({
      scopeKey,
      summary: 's',
      proposalHints: [{ kind: 'skill', topic: 't', rationale: 'r' }],
    }), 0)
  }
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    sessionId: 'session-dk-worker-99',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 't', rationale: 'r' }],
  }), 0)

  // Read-only refuses synthesis and approval
  h.rt.setReadOnly('locked by another host')
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 't', rationale: 'r' }],
  }), 0)
  h.rt.setReadOnly(null)

  // Local-agent reviewRoute is ignored (undefined passed to botShot)
  await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 't', rationale: 'r' }],
  })
  assert.equal(h.shotCalls[0].opts.reviewRoute, undefined)

  // Config learning: false disables completely
  const off = createHarness(t, {
    config: { learning: false },
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a' } },
  })
  assert.equal(off.rt.learningEnabled(), false)
  assert.equal(await off.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 't', rationale: 'r' }],
  }), 0)

  // learnedMax = 5 with lazy filtering after deleting a skill from capabilities.items
  let counter = 0
  const cap = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', capabilities: [] } },
    botShot: () => {
      counter += 1
      return JSON.stringify({
        action: 'create',
        name: `learned-${counter}`,
        description: `Desc ${counter}`,
        content: `Body ${counter}`,
        why: 'ok',
      })
    },
  })
  for (let i = 1; i <= LEARNING_LIMITS.learnedMax; i += 1) {
    assert.equal(await cap.rt.onAutoDreamComplete({
      scopeKey: 'bot:a',
      summary: 's',
      proposalHints: [{ kind: 'skill', topic: `learned-${i}`, rationale: 'r' }],
    }), 1)
    const p = cap.rt.learningView().a[0]
    await cap.rt.learningEndpoint('learning-answer', { id: p.id, approve: true })
  }
  // 6th skill blocked while all 5 exist
  assert.equal(await cap.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'learned-6', rationale: 'r' }],
  }), 0)
  // Deleting one skill directly (no rt.capabilityDelete overwrite!) frees a slot lazily
  await cap.rt.capabilityDelete('learned-1')
  assert.equal(await cap.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'learned-7', rationale: 'r' }],
  }), 1)
})

test('onBotDelete cleans pending, settled, learned state and notifies inbox', async (t) => {
  let n = 0
  const h = createHarness(t, {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'chat-a', capabilities: [] },
      b: { id: 'b', name: 'Beta', sessionId: 'chat-b', capabilities: [] },
    },
    botShot: (bot) => {
      n += 1
      return JSON.stringify({ action: 'create', name: `sk-${bot.id}-${n}`, description: 'd', content: 'c', why: 'w' })
    },
  })

  await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'one', rationale: 'r' }],
  })
  const first = h.rt.learningView().a[0]
  await h.rt.learningEndpoint('learning-answer', { id: first.id, approve: true })
  await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'two', rationale: 'r' }],
  })
  await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:b',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'three', rationale: 'r' }],
  })

  const callsBefore = h.inboxCalls
  await h.triggerBotDelete('a')
  assert.ok(h.inboxCalls > callsBefore)
  assert.equal(h.rt.learningView().a, undefined)
  assert.equal(h.rt.learningSettledView().a, undefined)
  assert.equal(h.rt.learningView().b.length, 1)
  const disk = h.readStateFile()
  assert.equal('a' in disk.learned, false)
  assert.ok(Object.values(disk.proposals).every(p => p.botId === 'b'))
  assert.ok(Object.values(disk.settled).every(p => p.botId === 'b'))
})

test('corrupt dream-learning.json enters fail-closed stuck state', async (t) => {
  const h = createHarness(t, {
    corruptState: '{not valid json',
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a' } },
    botShot: () => JSON.stringify({ action: 'create', name: 'ok-skill', description: 'd', content: 'c', why: 'w' }),
  })
  assert.deepEqual(h.rt.learningView(), {})
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'ok-skill', rationale: 'r' }],
  }), 0)
  await assert.rejects(
    () => h.rt.learningEndpoint('learning-answer', { id: 'x', approve: false }),
    /unreadable/,
  )
  // Original corrupt file was preserved and backed up
  assert.equal(readFileSync(join(h.home, 'dream-learning.json'), 'utf8'), '{not valid json')
  assert.ok(readdirSync(h.home).some(f => f.startsWith('dream-learning.json.broken-')))
  assert.equal(existsSync(join(h.home, 'dream-learning.json')), true)
})

test('pendingPerBotMax cap and inFlight deduplication per botId', async (t) => {
  let n = 0
  let releaseShot
  const gate = new Promise(resolve => { releaseShot = resolve })
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-a' } },
    botShot: async () => {
      n += 1
      if (n === 1) await gate
      return JSON.stringify({ action: 'create', name: `cap-skill-${n}`, description: 'd', content: 'c', why: 'w' })
    },
  })

  const p1 = h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [
      { kind: 'skill', topic: 't1', rationale: 'r' },
      { kind: 'skill', topic: 't2', rationale: 'r' },
      { kind: 'skill', topic: 't3', rationale: 'r' },
      { kind: 'skill', topic: 't4', rationale: 'r' },
    ],
  })
  // Concurrent call for same botId ignored while inFlight
  const p2 = await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 't5', rationale: 'r' }],
  })
  assert.equal(p2, 0)
  releaseShot()
  assert.equal(await p1, LEARNING_LIMITS.pendingPerBotMax)
  assert.equal(h.rt.learningView().a.length, LEARNING_LIMITS.pendingPerBotMax)

  await assert.rejects(() => h.rt.learningEndpoint('unknown-op', {}), /Unknown endpoint/)
})

test('concurrent double-answer returns bot/busy and declined/settled archives stay capped', async (t) => {
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  let n = 0
  let sessionId = 'chat-a'
  const h = createHarness(t, {
    bots: { a: { id: 'a', name: 'Alpha', get sessionId() { return sessionId }, capabilities: [] } },
    botShot: () => {
      n += 1
      return JSON.stringify({ action: 'create', name: `archive-${n}`, description: `Desc ${n}`, content: 'body', why: 'ok' })
    },
  })
  const origSave = h.rt.capabilitySave
  h.rt.capabilitySave = async (body, meta) => {
    await saveGate
    return origSave(body, meta)
  }

  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'busy-test', rationale: 'r' }],
  }), 1)
  const p = h.rt.learningView().a[0]
  const first = h.rt.learningEndpoint('learning-answer', { id: p.id, approve: true })
  await assert.rejects(
    () => h.rt.learningEndpoint('learning-answer', { id: p.id, approve: true }),
    err => err?.code === 'bot/busy',
  )
  releaseSave()
  assert.deepEqual(await first, { applied: true })

  // Move to a new chat part so settled proposals archive, and verify declined/settled caps
  sessionId = 'chat-b'
  h.rt.capabilitySave = origSave
  const totalDeclines = LEARNING_LIMITS.declinedMax + 5
  for (let i = 0; i < totalDeclines; i += 1) {
    await h.rt.onAutoDreamComplete({
      scopeKey: 'bot:a',
      summary: 's',
      proposalHints: [{ kind: 'skill', topic: `dec-${i}`, rationale: 'r' }],
    })
    const cur = h.rt.learningView().a[0]
    await h.rt.learningEndpoint('learning-answer', { id: cur.id, approve: false })
  }
  assert.equal(h.readStateFile().declined.length, LEARNING_LIMITS.declinedMax)

  // Real store.js returns undefined when writable (not null)
  h.rt.setReadOnly(undefined)
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'undef-rw', rationale: 'r' }],
  }), 1)

  // Verify settled archive cap via direct pre-populated archived entries
  await h.dispose()
  const archived = {}
  for (let i = 0; i < LEARNING_LIMITS.settledArchiveMax + 10; i += 1) {
    archived[`old-${i}`] = { id: `old-${i}`, kind: 'skill', botId: 'a', sessionId: 'old-chat', outcome: 'declined', settledAt: i }
  }
  const h2 = createHarness(t, {
    corruptState: JSON.stringify({ version: 1, proposals: {}, settled: archived, learned: {}, declined: [] }),
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'chat-new', capabilities: [] } },
    botShot: () => JSON.stringify({ action: 'create', name: 'trigger-prune', description: 'd', content: 'c', why: 'w' }),
  })
  await h2.rt.onAutoDreamComplete({
    scopeKey: 'bot:a',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'trigger-prune', rationale: 'r' }],
  })
  const next = h2.rt.learningView().a[0]
  await h2.rt.learningEndpoint('learning-answer', { id: next.id, approve: false })
  const archivedCount = Object.values(h2.readStateFile().settled).filter(e => e.sessionId === 'old-chat').length
  assert.equal(archivedCount, LEARNING_LIMITS.settledArchiveMax)
})

test('pack-shared skill cannot be updated by non-main private Bot', async (t) => {
  const h = createHarness(t, {
    bots: {
      priv: { id: 'priv', name: 'Priv', sessionId: 'chat-priv', private: true, capabilities: ['my-skill'] },
      other: { id: 'other', name: 'Other', sessionId: 'chat-other', packs: ['team-pack'] },
    },
    capabilities: {
      'my-skill': { name: 'my-skill', kind: 'skill', description: 'old', content: 'old', createdBy: 'priv' },
      'team-pack': { name: 'team-pack', kind: 'pack', description: 'pack', items: ['my-skill'] },
    },
    botShot: () => JSON.stringify({ action: 'update', name: 'my-skill', description: 'new', content: 'new', why: 'ok' }),
  })
  assert.equal(await h.rt.onAutoDreamComplete({
    scopeKey: 'bot:priv',
    summary: 's',
    proposalHints: [{ kind: 'skill', topic: 'my-skill', rationale: 'r' }],
  }), 0)
  assert.deepEqual(h.rt.learningView(), {})
})
