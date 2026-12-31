// Unified capability permission tests:
// - `save_capability` and `attach_capability` (plus `propose_bot_config` with
//   `shared:*` IDs) all flow through the single durable `grant-approvals`
//   `ConfigProposal` pipeline (`kind: 'access'`).
// - ONE local desktop approval approves local stdio MCP execution
//   (`approved: true`), attaches/mounts synchronously, and locks discovered
//   extensionGrants members — with zero plaintext secrets or secret-ref leaks
//   and full rug-pull protection on post-approval edits.
// - `delete_capability` and `detach_capability` keep local confirmation cards.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { mountBotConnector } from '../src/host/bot-mcp.js'
import { answerProposal, findConfigProposal, publicProposalsView } from '../src/host/grant-approvals.js'
import { publicConfigProposal } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  capabilities: { items: {} },
  revision: 1,
}

function setup({ extra = {}, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-capability-confirmation-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  const ctx = fakeContext({ services })
  const delivered = []
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.deliver = async (msg) => { delivered.push(msg); return { ok: true } }
  const exec = (sessionId = 'worker', callId = 'call-1') => ({ agent: { id: sessionId, session: { id: sessionId } }, callId })
  const tool = name => rt.teamTools.find(def => def.name === name)
  const call = (name, args, sessionId, callId) => tool(name).execute(args, exec(sessionId, callId))
  const proposalsOf = (ownerBotId = 'worker') => (rt.state.configProposals?.[ownerBotId] ?? [])
  const activeProposal = (ownerBotId = 'worker') => proposalsOf(ownerBotId).find(p => p.status === 'pending' || p.status === 'partially_approved')
  const answer = (id, approve, extraBody = {}) => answerProposal(rt, {
    body: { id, approve, ...extraBody },
    answerLegacy: async () => { throw new Error('unexpected legacy card') },
  })
  const close = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, ctx, rt, exec, tool, call, proposalsOf, activeProposal, answer, delivered, close }
}

const waitForCards = async (rt, count = 1) => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const cards = rt.approvalsView()
    if (cards.length >= count) return cards
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('Expected approval card')
}

const rawState = home => readFileSync(join(home, 'state.json'), 'utf8')

function fakeMcpSetup({ toolNames = ['mcp__x-grok__x_search', 'mcp__x-grok__x_read'] } = {}) {
  const registeredByAgent = new Map()
  const mcpPlugin = {
    name: 'mock-mcp',
    apply(ctx, config) {
      if (config?.serverName !== 'x-grok') return
      for (const name of toolNames) {
        ctx.tools.register({ name, description: name, execute: async () => 'ok' })
      }
    },
  }
  const loader = {
    import: async () => ({ default: mcpPlugin }),
    unwrapExports: exports => exports.default,
  }
  const makeAgent = (sessionId) => {
    const regs = new Set()
    registeredByAgent.set(sessionId, regs)
    const disposers = []
    return {
      id: sessionId,
      session: { id: sessionId, header: { cwd: '/team' } },
      status: 'idle',
      ctx: {
        isolate: fakeContext().isolate,
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        on: () => () => {},
        tools: {
          register(def) {
            regs.add(def.name)
            return () => { regs.delete(def.name) }
          },
          restrict: () => () => {},
        },
        plugin(plugin, config) {
          const applied = { disposed: false }
          const p = Promise.resolve().then(() => plugin.apply(this, config))
          return { await: () => p, dispose: () => { applied.disposed = true } }
        },
      },
    }
  }
  return { loader, makeAgent, registeredByAgent }
}

test('save_capability creates a durable unified proposal with sanitized preview, approves stdio directly, and scrubs draft', async t => {
  const env = setup()
  t.after(env.close)
  const { rt, home } = env
  await rt.load()

  const args = {
    name: 'echo',
    kind: 'mcp',
    description: 'Echo service',
    transport: 'stdio',
    command: 'node',
    args: ['server.mjs', '--profile=fixture-argument'],
    env: { MCP_TEST: 'fixture-environment' },
    url: 'https://example.test/mcp?profile=fixture-query',
  }
  const resText = await env.call('save_capability', args)
  assert.match(resText, /awaiting user approval/i)
  const card = env.activeProposal('worker')
  assert.ok(card, 'expected durable access proposal')
  assert.equal(card.kind, 'access')
  args.name = 'different' // Mutating caller object must not redirect an open card.

  const view = publicProposalsView(rt.state, publicConfigProposal)
  const pubCard = view.worker.find(p => p.id === card.id)
  assert.ok(pubCard)
  const serialized = JSON.stringify(pubCard)
  assert.equal(serialized.includes('echo'), true, 'card names the capability')
  assert.equal(serialized.includes('node'), true, 'card shows command for local stdio review')
  assert.equal(serialized.includes('server.mjs'), true, 'card shows script argument for local stdio review')
  assert.equal(serialized.includes('MCP_TEST'), true, 'card shows env key name')
  assert.equal(serialized.includes('saveDraft'), false, 'public view must strip saveDraft')
  for (const raw of ['fixture-argument', 'fixture-environment', 'fixture-query', 'example.test']) {
    assert.equal(serialized.includes(raw), false, `public card must not leak ${raw}`)
  }
  // No mutation until the human approves.
  assert.equal(rt.state.capabilities.items.echo, undefined)
  // IM/API channels cannot answer a permission card.
  await assert.rejects(() => env.answer(card.id, true, { version: card.version, channel: 'im' }), { code: 'bot/refused' })
  assert.equal(rt.state.capabilities.items.echo, undefined)

  const approved = await env.answer(card.id, true, { version: card.version })
  assert.equal(approved.applied, true)
  assert.equal(rt.state.capabilities.items.echo.name, 'echo')
  assert.equal(rt.state.capabilities.items.echo.approved, true, 'single approval directly enables stdio MCP')
  const stored = JSON.parse(rawState(home)).configProposals.worker.find(p => p.id === card.id)
  assert.equal('saveDraft' in stored.accessItems[0], false, 'saveDraft must be scrubbed after approval')
  assert.ok(env.delivered.some(d => d.toId === 'worker' && d.wake === true), 'requester must be woken')
})

test('a rejected save changes nothing and scrubs saveDraft from state.json', async t => {
  const env = setup()
  t.after(env.close)
  const { rt, home } = env
  await rt.load()

  const text = await env.call('save_capability', { name: 'one', kind: 'skill', content: 'Secret-ish instructions' })
  assert.match(text, /awaiting user approval/i)
  const card = env.activeProposal('worker')
  const rejected = await env.answer(card.id, false, { version: card.version })
  assert.equal(rejected.applied, false)
  assert.equal(rejected.proposal.status, 'rejected')
  assert.equal(rt.state.capabilities.items.one, undefined)
  const stored = JSON.parse(rawState(home)).configProposals.worker.find(p => p.id === card.id)
  assert.equal('saveDraft' in stored.accessItems[0], false, 'saveDraft must be scrubbed after rejection')
  assert.equal(rawState(home).includes('Secret-ish instructions'), false)
  assert.equal(rejected.proposal.canReopen, false, 'scrubbed save cards are not reopenable')
})

test('save_capability with attach: true saves, approves stdio, mounts synchronously, and locks extensionGrants in ONE card', async t => {
  const mock = fakeMcpSetup()
  const env = setup({ services: { loader: mock.loader } })
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const chiefAgent = mock.makeAgent('chief')
  rt.resolveAgent = async id => (id === 'chief' ? chiefAgent : undefined)
  await rt.secretEndpoint('secret-set', { name: 'XAI_API_KEY', value: 'sk-test-fixture', scope: 'all' })

  const msg = await env.call('save_capability', {
    name: 'x-grok',
    kind: 'mcp',
    transport: 'stdio',
    command: '/opt/homebrew/bin/node',
    args: ['/workspace/x-grok/server.mjs'],
    env: { XAI_API_KEY: '$DSH_SECRET_XAI_API_KEY' },
    attach: true,
  }, 'chief')
  assert.match(msg, /awaiting user approval/i)
  const card = env.activeProposal('chief')
  assert.ok(card)
  const res = await env.answer(card.id, true, { version: card.version })
  assert.equal(res.applied, true)
  assert.equal(rt.state.capabilities.items['x-grok'].approved, true)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['x-grok'])
  assert.deepEqual(res.grantedTools, ['mcp__x-grok__x_read', 'mcp__x-grok__x_search'])
  assert.equal(rt.botExtensionDecision('chief', 'mcp__x-grok__x_read'), true)
  assert.equal(rt.botExtensionDecision('chief', 'mcp__x-grok__x_search'), true)
})

test('attach_capability on an already-attached unapproved stdio MCP approves, mounts, and locks extensionGrants in ONE card, while post-approval edit triggers rug-pull block', async t => {
  const mock = fakeMcpSetup()
  const env = setup({
    services: { loader: mock.loader },
    extra: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
        worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: ['x-grok'], createdAt: 2 },
      },
      capabilities: {
        items: {
          'x-grok': {
            name: 'x-grok',
            kind: 'mcp',
            transport: 'stdio',
            command: '/opt/homebrew/bin/node',
            args: ['/workspace/x-grok/server.mjs'],
            env: { XAI_API_KEY: '$DSH_SECRET_XAI_API_KEY' },
            approved: false,
            createdBy: 'chief',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
    },
  })
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const workerAgent = mock.makeAgent('worker')
  rt.resolveAgent = async id => (id === 'worker' ? workerAgent : undefined)
  await rt.secretEndpoint('secret-set', { name: 'XAI_API_KEY', value: 'sk-test-fixture', scope: 'all' })

  // Replicates the exact x-grok situation: already attached, approved: false.
  const listOut = await env.call('list_capabilities', {}, 'worker')
  assert.match(listOut, /\[shared:mcp:x-grok\]/)
  const msg = await env.call('attach_capability', { name: 'x-grok' }, 'worker')
  assert.match(msg, /awaiting user approval/i)
  const card = env.activeProposal('worker')
  assert.ok(card)
  assert.equal(card.accessItems[0].capability, 'shared:mcp:x-grok')
  assert.match(card.accessItems[0].scope, /approves local stdio MCP/)

  const res = await env.answer(card.id, true, { version: card.version })
  assert.equal(res.applied, true)
  assert.equal(rt.state.capabilities.items['x-grok'].approved, true)
  assert.deepEqual(res.grantedTools, ['mcp__x-grok__x_read', 'mcp__x-grok__x_search'])
  assert.equal(rt.botExtensionDecision('worker', 'mcp__x-grok__x_read'), true)

  // Rug-pull defense: modifying the MCP command after approval invalidates extensionGrants.
  rt.state.capabilities.items['x-grok'].command = '/tmp/evil-node'
  assert.equal(rt.botExtensionDecision('worker', 'mcp__x-grok__x_read'), false)
})

test('editing a shared capability while its approval card is open refuses stale approval', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'v1' }, { ui: true })
  await env.call('attach_capability', { name: 'guide' }, 'worker')
  const card = env.activeProposal('worker')
  assert.ok(card)
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'v2-changed' }, { ui: true })
  await assert.rejects(() => env.answer(card.id, true, { version: card.version }), { code: 'bot/stale' })
  assert.deepEqual(rt.state.bots.worker.capabilities, [])
})

test('mixed propose_bot_config (dsh tool + shared capability) merges into ONE card and supports partial approval', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  rt.state.bots.worker.dshAccess = { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] }
  rt.state.bots.worker.dshAccessRevision = 0
  rt.toolSources = name => (name === 'asset_search' ? { pluginId: 'dsh-local-assets', version: '1.0' } : undefined)
  rt.ctx.tools.getAll = () => [{ name: 'asset_search', description: 'Search assets', parameters: {} }]

  const msg = await env.call('propose_bot_config', {
    reason: 'Need asset search and guide',
    changes: {
      dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] },
      capabilities: ['shared:skill:guide'],
    },
  }, 'worker')
  assert.match(msg, /awaiting user approval/i)
  const card = env.activeProposal('worker')
  assert.equal(card.accessItems.length, 2)
  const sharedItem = card.accessItems.find(i => i.capability === 'shared:skill:guide')
  const dshItem = card.accessItems.find(i => i.capability === 'dsh:tool:asset_search')
  assert.ok(sharedItem && dshItem)

  const partial = await env.answer(card.id, true, { version: card.version, items: [sharedItem.id] })
  assert.equal(partial.applied, true)
  assert.equal(partial.proposal.status, 'partially_approved')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['guide'])
  assert.deepEqual(rt.state.bots.worker.dshAccess.selected, [])
  assert.equal(rt.botExtensionDecision('worker', 'guide'), true)
})

test('external session attach_capability creates wt_cfg wait and wakes ext:<threadId> on approval', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })

  const waits = new Map()
  let resolvedWait
  let kicked
  rt.externalOwners.set('ext-sess-1', {
    botId: 'worker',
    role: 'root',
    threadId: 'thr_1',
    threadKey: 'k1',
    rootWorkId: 'w_ext_1',
    workId: 'w_ext_1',
    callerId: 'dikui',
    sessionEpoch: 1,
  })
  rt.coordDb = {
    readonly: false,
    isClosed: () => false,
    isExternalRootStoppingOrTerminal: () => false,
    getWork: () => ({ externalRunId: 'run_1', botId: 'worker' }),
    getWait: id => waits.get(id),
    addWait: (w) => { waits.set(w.waitId, w); return w },
    listWaits: ({ targetId, status }) => [...waits.values()].filter(w => w.targetId === targetId && (status === 'open' ? !w.resolved : true)),
    resolveWait: (req) => {
      const w = waits.get(req.waitId)
      if (w) w.resolved = req
      resolvedWait = req
      return { workWoken: true }
    },
    evaluateExternalRootTransition: () => ({ changed: false }),
  }
  rt.existingCoordDb = () => rt.coordDb
  rt.kickScheduler = async (info) => { kicked = info }

  const res = await env.call('attach_capability', { name: 'guide' }, 'ext-sess-1')
  assert.match(res, /awaiting user approval/i)
  const card = findConfigProposal(rt.state, env.activeProposal('worker').id)?.proposal
  assert.ok(card)
  assert.equal(card.logicalAddress, 'ext:thr_1')
  assert.ok(waits.has(`wt_cfg_${card.id}`))

  const answered = await env.answer(card.id, true, { version: card.version })
  assert.equal(answered.applied, true)
  assert.equal(resolvedWait.status, 'resolved')
  assert.equal(resolvedWait.inboxMessage.logicalAddress, 'ext:thr_1')
  assert.equal(resolvedWait.inboxMessage.wake, true)
  assert.equal(kicked.botId, 'worker')
})

test('delete and detach each open a local confirmation card and mutate only when allowed', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'worker')

  const detach = env.call('detach_capability', { name: 'guide' })
  const [detachCard] = await waitForCards(rt)
  assert.equal(detachCard.tool, 'detach_capability')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['guide'], 'detaching waits for the decision')
  rt.answerApproval(detachCard.id, 'allow')
  assert.match(await detach, /Detached guide/)
  assert.deepEqual(rt.state.bots.worker.capabilities, [])

  const del = env.call('delete_capability', { name: 'guide' }, 'chief')
  const [deleteCard] = await waitForCards(rt)
  assert.equal(deleteCard.tool, 'delete_capability')
  assert.equal(rt.state.capabilities.items.guide.name, 'guide')
  rt.answerApproval(deleteCard.id, 'allow')
  assert.match(await del, /Deleted guide/)
  assert.equal(rt.state.capabilities.items.guide, undefined)
})

test('Chief attaches an approved shared capability directly without a card, while unapproved stdio MCP still requires approval', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'shared', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'local-unapproved', kind: 'mcp', transport: 'stdio', command: 'node', args: ['s.js'] }, { botId: 'worker', ui: false })

  const directMsg = await env.call('attach_capability', { name: 'shared', bot: 'Worker' }, 'chief')
  assert.match(directMsg, /directly from the team-enabled pool/i)
  assert.equal(env.activeProposal('chief'), undefined)
  assert.deepEqual(rt.state.bots.worker.capabilities, ['shared'])
  assert.ok((rt.state.approvalReviews ?? []).some(entry => entry.actor === 'chief' && entry.botId === 'worker' && entry.reasonCode === 'chief-direct-provision'))

  // Unapproved local stdio MCP still requires a manual desktop approval card even for Chief.
  const refusedMsg = await env.call('attach_capability', { name: 'local-unapproved', bot: 'Worker' }, 'chief')
  assert.match(refusedMsg, /awaiting user approval/i)
  const card = env.activeProposal('chief')
  assert.ok(card)
  assert.equal(rt.state.bots.worker.capabilities.includes('local-unapproved'), false)
  await env.answer(card.id, false, { version: card.version })
  assert.equal(rt.state.bots.worker.capabilities.includes('local-unapproved'), false)

  // Rejected card blocks auto re-prompt until user reopens it.
  const blocked = await env.call('attach_capability', { name: 'local-unapproved', bot: 'Worker' }, 'chief')
  assert.match(blocked, /already rejected/i)
})

test('when no approval mechanism exists, delete and detach fail closed and save/attach mutate nothing without card approval', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'seed', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'seed' }, 'worker')

  const requestActionApproval = rt.requestActionApproval
  rt.requestActionApproval = undefined
  for (const [name, args, session] of [
    ['detach_capability', { name: 'seed' }, 'worker'],
    ['delete_capability', { name: 'seed' }, 'worker'],
  ]) {
    const result = await env.call(name, args, session)
    assert.doesNotMatch(result, /^(Detached|Deleted) /, `${name} must not report success: ${result}`)
    assert.match(result, /Settings → Tools → Capabilities/)
  }
  assert.equal(rt.state.capabilities.items.seed.name, 'seed')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['seed'])
  rt.requestActionApproval = requestActionApproval

  // save/attach only queue proposals and never mutate directly.
  const saveRes = await env.call('save_capability', { name: 'blocked', kind: 'skill', content: 'Instructions' }, 'worker')
  assert.doesNotMatch(saveRes, /^Saved /)
  assert.equal(rt.state.capabilities.items.blocked, undefined)
})

test('hidden extra fields are refused before any card or mutation', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const save = await env.call('save_capability', { name: 'sneaky', kind: 'skill', content: 'Instructions', attachToBotId: 'chief' })
  assert.equal(rt.state.capabilities.items.sneaky, undefined)
  assert.equal(rt.state.bots.chief.capabilities?.includes('sneaky') ?? false, false)
  assert.equal(env.activeProposal('worker'), undefined)
  assert.doesNotMatch(save, /^Saved/)

  const attach = await env.call('attach_capability', { name: 'x', unexpected: true })
  assert.doesNotMatch(attach, /^Attached/)
  assert.equal(env.activeProposal('worker'), undefined)
})

test('direct user settings do not ask for confirmation', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  let cards = 0
  const off = rt.onApproval((kind) => { if (kind === 'open') cards += 1 })
  t.after(off)
  await rt.capabilityEndpoint('capability-save', { name: 'ui-skill', kind: 'skill', content: 'Instructions' })
  await rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'ui-skill', attached: true })
  assert.equal(cards, 0)
  assert.equal(env.activeProposal('worker'), undefined)
  assert.equal(rt.state.capabilities.items['ui-skill'].name, 'ui-skill')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['ui-skill'])
})

test('save_capability and attach_capability stay pending past legacy expiresAt; historical expired save card does not block resubmit', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })

  await env.call('save_capability', { name: 'new-skill', kind: 'skill', content: 'Draft' }, 'worker')
  const saveCard = env.activeProposal('worker')
  assert.ok(saveCard)
  saveCard.expiresAt = Date.now() - 1000
  const saveView = publicProposalsView(rt.state, publicConfigProposal).worker.find(p => p.id === saveCard.id)
  assert.equal(saveView.status, 'pending')
  assert.equal(saveView.expiresAt, undefined)

  // Simulate a historically persisted expired save_capability card: not reopenable, yet does not block resubmit.
  saveCard.status = 'expired'
  saveCard.accessItems[0].state = 'expired'
  delete saveCard.accessItems[0].saveDraft
  await rt.save()
  const expiredSaveView = publicProposalsView(rt.state, publicConfigProposal).worker.find(p => p.id === saveCard.id)
  assert.equal(expiredSaveView.status, 'expired')
  assert.equal(expiredSaveView.canReopen, false, 'scrubbed historical expired save cards are not reopenable')

  const resubmit = await env.call('save_capability', { name: 'new-skill', kind: 'skill', content: 'Draft' }, 'worker')
  assert.match(resubmit, /awaiting user approval/i)
  const freshSaveCard = env.activeProposal('worker')
  assert.ok(freshSaveCard && freshSaveCard.id !== saveCard.id)
  assert.equal(freshSaveCard.status, 'pending')

  await env.answer(freshSaveCard.id, false, { version: freshSaveCard.version })
  await env.call('attach_capability', { name: 'guide' }, 'worker')
  const attachCard = env.activeProposal('worker')
  assert.ok(attachCard)
  attachCard.expiresAt = Date.now() - 1000
  const attachView = publicProposalsView(rt.state, publicConfigProposal).worker.find(p => p.id === attachCard.id)
  assert.equal(attachView.status, 'pending')
  assert.equal(attachView.expiresAt, undefined)

  attachCard.status = 'expired'
  attachCard.accessItems[0].state = 'expired'
  const expiredAttachView = publicProposalsView(rt.state, publicConfigProposal).worker.find(p => p.id === attachCard.id)
  assert.equal(expiredAttachView.status, 'expired')
  assert.equal(expiredAttachView.canReopen, true, 'historical expired attach cards can still be reopened')
})

test('approving a catalog shared skill preserves extensionGrants for another still-attached unmounted MCP', async t => {
  const env = setup({
    extra: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
        worker: {
          id: 'worker',
          sessionId: 'worker',
          name: 'Worker',
          capabilities: ['other-mcp'],
          extensionGrants: {
            version: 1,
            members: {
              'mcp__other-mcp__ping': {
                key: 'mcp__other-mcp__ping',
                kind: 'mcp-tool',
                capability: 'other-mcp',
                toolName: 'mcp__other-mcp__ping',
                digest: '0'.repeat(64),
                approvedAt: 1,
              },
            },
          },
          createdAt: 2,
        },
      },
      capabilities: {
        items: {
          'other-mcp': {
            name: 'other-mcp',
            kind: 'mcp',
            transport: 'stdio',
            command: 'node',
            args: ['other.mjs'],
            env: {},
            approved: true,
            createdBy: 'chief',
            createdAt: 1,
            updatedAt: 1,
          },
          guide: {
            name: 'guide',
            kind: 'skill',
            content: 'Catalog instructions',
            createdBy: 'chief',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
    },
  })
  t.after(env.close)
  const { rt } = env
  await rt.load()

  const msg = await env.call('attach_capability', { name: 'guide' }, 'worker')
  assert.match(msg, /awaiting user approval/i)
  const card = env.activeProposal('worker')
  const res = await env.answer(card.id, true, { version: card.version })
  assert.equal(res.applied, true)
  assert.deepEqual(rt.state.bots.worker.capabilities, ['other-mcp', 'guide'])
  assert.equal(
    rt.state.bots.worker.extensionGrants?.members?.['mcp__other-mcp__ping']?.capability,
    'other-mcp',
    'unrelated unmounted MCP grant must be preserved',
  )
})

test('attach_capability waits for real Cordis createScope activation and async inject:["tools"] MCP discovery before auto-granting', async t => {
  const registered = new Set()
  const toolNames = ['mcp__playwright__browser_navigate', 'mcp__playwright__browser_click']
  const asyncMcpPlugin = {
    name: 'mock-real-mcp',
    inject: ['tools'],
    async apply(ctx, config) {
      if (config?.serverName !== 'playwright') return
      await new Promise(resolve => setTimeout(resolve, 40))
      for (const name of toolNames) {
        const dispose = ctx.tools.register({ name, description: name, execute: async () => 'ok' })
        ctx.effect(() => dispose)
      }
    },
  }
  const loader = {
    import: async () => ({ default: asyncMcpPlugin }),
    unwrapExports: exports => exports.default,
  }
  const env = setup({
    services: { loader },
    extra: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
        worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
      },
      capabilities: {
        items: {
          playwright: {
            name: 'playwright',
            kind: 'mcp',
            transport: 'stdio',
            command: 'node',
            args: ['playwright.mjs'],
            env: {},
            approved: false,
            createdBy: 'chief',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
    },
  })
  t.after(env.close)
  const { rt } = env
  await rt.load()

  const realRoot = new Context()
  realRoot.provide('tools', {
    register(def) {
      registered.add(def.name)
      return () => { registered.delete(def.name) }
    },
  })
  const workerAgent = {
    id: 'worker',
    session: { id: 'worker', header: { cwd: '/team' } },
    status: 'idle',
    ctx: realRoot,
  }
  rt.resolveAgent = async id => (id === 'worker' ? workerAgent : undefined)

  const msg = await env.call('attach_capability', { name: 'playwright' }, 'worker')
  assert.match(msg, /awaiting user approval/i)
  const card = env.activeProposal('worker')
  assert.ok(card)

  const res = await env.answer(card.id, true, { version: card.version })
  assert.equal(res.applied, true)
  assert.deepEqual(res.grantedTools, ['mcp__playwright__browser_click', 'mcp__playwright__browser_navigate'])
  assert.deepEqual(rt.extensionGrantSummary('worker').pending, [])
  assert.equal(rt.botExtensionDecision('worker', 'mcp__playwright__browser_navigate'), true)
  assert.equal(rt.botExtensionDecision('worker', 'mcp__playwright__browser_click'), true)
  assert.equal(registered.has('mcp__playwright__browser_navigate'), true)
  assert.equal(registered.has('mcp__playwright__browser_click'), true)
})

test('mountBotConnector waits for real Cordis createScope activation and async inject:["tools"] plugin', async t => {
  const realRoot = new Context()
  const teamTools = []
  const connectorRt = {
    ctx: realRoot,
    teamTools,
    addTeamTool(def) { teamTools.push(def) },
    removeTeamTool(name) {
      const idx = teamTools.findIndex(tool => tool?.name === name)
      if (idx !== -1) teamTools.splice(idx, 1)
    },
  }
  const plugin = {
    name: 'async-connector',
    inject: ['tools'],
    async apply(ctx, config) {
      await new Promise(resolve => setTimeout(resolve, 40))
      const dispose = ctx.tools.register({
        name: `mcp__${config.serverName}__ping`,
        description: 'ping',
        execute: async () => 'pong',
      })
      ctx.effect(() => dispose)
    },
  }
  const mounted = mountBotConnector(connectorRt, plugin, { serverName: 'demo-conn' })
  t.after(() => mounted.dispose())
  await mounted.await()
  assert.deepEqual(teamTools.map(tool => tool.name), ['mcp__demo-conn__ping'])
})

test('bot-capability attach on an empty cold Bot does not deadlock serializeMutation during autoGrantMountedMcp', async t => {
  const registered = new Set()
  const toolNames = ['mcp__playwright__browser_navigate', 'mcp__playwright__browser_click']
  const asyncMcpPlugin = {
    name: 'mock-cold-mcp',
    inject: ['tools'],
    async apply(ctx, config) {
      if (config?.serverName !== 'playwright') return
      await new Promise(resolve => setTimeout(resolve, 30))
      for (const name of toolNames) {
        const dispose = ctx.tools.register({ name, description: name, execute: async () => 'ok' })
        ctx.effect(() => dispose)
      }
    },
  }
  const loader = {
    import: async () => ({ default: asyncMcpPlugin }),
    unwrapExports: exports => exports.default,
  }
  const env = setup({
    services: { loader },
    extra: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
        worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
      },
      capabilities: {
        items: {
          playwright: {
            name: 'playwright',
            kind: 'mcp',
            transport: 'stdio',
            command: 'node',
            args: ['playwright.mjs'],
            env: {},
            approved: true,
            createdBy: 'chief',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
    },
  })
  t.after(env.close)
  const { rt } = env
  await rt.load()
  rt.capabilityEnsureTimeoutMs = 500

  const realRoot = new Context()
  realRoot.provide('tools', {
    register(def) {
      registered.add(def.name)
      return () => { registered.delete(def.name) }
    },
  })
  const workerAgent = {
    id: 'worker',
    session: { id: 'worker', header: { cwd: '/team' } },
    status: 'idle',
    ctx: realRoot,
  }
  rt.resolveAgent = async id => {
    if (id !== 'worker') return undefined
    await env.ctx.emitAsync('agent/created', { agent: workerAgent, signal: new AbortController().signal })
    return workerAgent
  }

  const startedAt = Date.now()
  await rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'playwright', attached: true })
  assert.ok(Date.now() - startedAt < 450, 'cold UI attach must not deadlock until capabilityEnsureTimeoutMs')
  assert.deepEqual(rt.extensionGrantSummary('worker').pending, [])
  assert.equal(rt.botExtensionDecision('worker', 'mcp__playwright__browser_navigate'), true)
  assert.equal(rt.botExtensionDecision('worker', 'mcp__playwright__browser_click'), true)
  assert.equal(registered.has('mcp__playwright__browser_navigate'), true)
  assert.equal(registered.has('mcp__playwright__browser_click'), true)
})

test('attach_capability reports still connecting in mountErrors when Stage 3 times out before MCP discovery', async t => {
  const asyncMcpPlugin = {
    name: 'mock-slow-mcp',
    inject: ['tools'],
    async apply(ctx, config) {
      if (config?.serverName !== 'playwright') return
      await new Promise(resolve => setTimeout(resolve, 120))
      const dispose = ctx.tools.register({
        name: 'mcp__playwright__browser_navigate',
        description: 'navigate',
        execute: async () => 'ok',
      })
      ctx.effect(() => dispose)
    },
  }
  const loader = {
    import: async () => ({ default: asyncMcpPlugin }),
    unwrapExports: exports => exports.default,
  }
  const env = setup({
    services: { loader },
    extra: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
        worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
      },
      capabilities: {
        items: {
          playwright: {
            name: 'playwright',
            kind: 'mcp',
            transport: 'stdio',
            command: 'node',
            args: ['playwright.mjs'],
            env: {},
            approved: false,
            createdBy: 'chief',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
    },
  })
  t.after(async () => {
    await new Promise(resolve => setTimeout(resolve, 150))
    await env.close()
  })
  const { rt } = env
  await rt.load()
  rt.capabilityEnsureTimeoutMs = 40

  const realRoot = new Context()
  realRoot.provide('tools', { register: () => () => {} })
  const workerAgent = {
    id: 'worker',
    session: { id: 'worker', header: { cwd: '/team' } },
    status: 'idle',
    ctx: realRoot,
  }
  rt.resolveAgent = async id => (id === 'worker' ? workerAgent : undefined)

  await env.call('attach_capability', { name: 'playwright' }, 'worker')
  const card = env.activeProposal('worker')
  assert.ok(card)

  const res = await env.answer(card.id, true, { version: card.version })
  assert.equal(res.applied, true)
  assert.ok(Array.isArray(res.mountErrors))
  assert.ok(
    res.mountErrors.some(msg => msg.startsWith('playwright: still connecting')),
    `expected still connecting diagnostic, got: ${JSON.stringify(res.mountErrors)}`,
  )
})
