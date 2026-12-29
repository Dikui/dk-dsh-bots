// Regression tests for pending-review synchronization & cross-Bot attribution:
// 1. Direct manual grants via `updateBot` / `bot-capability` auto-settle matching
//    active config & access proposals and clear them from `inboxView()`.
// 2. Unrelated DSH edits / revocations leave non-granted access cards pending at
//    their original revision so `answerProposal` still rejects with `bot/stale`.
// 3. Cross-Bot config proposals initiated by a Main Bot attribute the Inbox item
//    to the executing Main Bot's chat (`ownerBotId`), and deleted target Bots are
//    hidden from `inboxView()`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { globalToolIdentity } from '../src/host/bot-access-policy.js'
import { answerProposal, reconcileBotProposals } from '../src/host/grant-approvals.js'
import { teamAvailabilityRoutes } from '../src/host/team-availability.js'
import { waitsOf } from '../src/client/inbox-summary.js'
import { fakeContext } from './fake-ctx.js'

const PRESET_SPECS = {
  'read-only': { value: 'read-only', name: 'Read only', description: 'Read only', sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { value: 'workspace-write', name: 'Workspace write', description: 'Workspace write', sandbox: 'workspace-write', approval: 'ask' },
}

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: {
      id: 'chief',
      sessionId: 'chief',
      name: 'Chief',
      permission: 'workspace-write',
      dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
      dshAccessRevision: 0,
      capabilities: [],
      createdAt: 1,
    },
    worker: {
      id: 'worker',
      sessionId: 'worker',
      name: 'Worker',
      permission: 'read-only',
      dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
      dshAccessRevision: 0,
      capabilities: [],
      createdAt: 2,
    },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  capabilities: { items: {} },
  revision: 1,
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pending-review-sync-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({
    services: {
      permissionPresets: {
        catalog: () => ({ options: Object.values(PRESET_SPECS) }),
        resolve: value => PRESET_SPECS[value],
        set: () => {},
        apply: () => {},
      },
    },
  })
  const delivered = []
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async id => ({ id, session: { id } })
  rt.deliver = async (msg) => { delivered.push(msg); return { ok: true } }
  rt.toolSources = name => (
    name === 'asset_search' || name === 'asset_catalog' || name === 'asset_extra'
      ? { pluginId: 'dsh-local-assets', version: '1.0' }
      : undefined
  )
  rt.ctx.tools.getAll = () => [
    { name: 'asset_search', description: 'Search assets', parameters: {} },
    { name: 'asset_catalog', description: 'Catalog assets', parameters: {} },
    { name: 'asset_extra', description: 'Extra assets', parameters: {} },
  ]
  const exec = (sessionId = 'worker', callId = 'call-1') => ({
    agent: { id: sessionId, session: { id: sessionId } },
    callId,
  })
  const tool = name => rt.teamTools.find(def => def.name === name)
  const call = (name, args, sessionId, callId) => tool(name).execute(args, exec(sessionId, callId))
  const answer = (id, approve, extraBody = {}) => answerProposal(rt, {
    body: { id, approve, ...extraBody },
    answerLegacy: async () => { throw new Error('unexpected legacy card') },
  })
  const close = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, call, answer, delivered, close }
}

test('manual DSH, shared capability, and permission grants auto-settle matching proposals; unrelated edits stay bot/stale', async (t) => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })

  // Create a merged access card (DSH tool + shared skill) and a standard permission proposal.
  const accessMsg = await env.call('propose_bot_config', {
    reason: 'Need asset_search and guide',
    changes: {
      dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] },
      capabilities: ['shared:skill:guide'],
    },
  }, 'worker', 'call-access')
  assert.match(accessMsg, /awaiting user approval/i)
  const permMsg = await env.call('propose_bot_config', {
    reason: 'Need workspace write',
    changes: { permission: 'workspace-write' },
  }, 'worker', 'call-perm')
  assert.match(permMsg, /awaiting user approval/i)

  const accessCard = rt.state.configProposals.worker.find(p => p.kind === 'access')
  const permCard = rt.state.configProposals.worker.find(p => p.kind !== 'access')
  assert.ok(accessCard && permCard)
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'config').length, 2)

  // Manual DSH grant satisfies only `dsh:tool:asset_search` while `shared:skill:guide` is still missing -> card remains pending.
  await rt.updateBot('worker', {
    dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: ['dsh:tool:asset_search'] },
    dshAccessExpectedRevision: rt.botOf('worker').dshAccessRevision,
  })
  assert.equal(accessCard.status, 'pending')
  assert.equal(accessCard.accessItems.find(i => i.capability === 'dsh:tool:asset_search').state, 'pending')
  assert.equal(accessCard.accessItems.find(i => i.capability === 'shared:skill:guide').state, 'pending')

  // Manual shared capability attach satisfies the last pending item (`shared:skill:guide`) -> card auto-settles to `approved` and notifies requester.
  await rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'guide', attached: true })
  assert.equal(accessCard.status, 'approved')
  assert.equal(accessCard.accessItems.find(i => i.capability === 'dsh:tool:asset_search').state, 'approved')
  assert.equal(accessCard.accessItems.find(i => i.capability === 'shared:skill:guide').state, 'approved')
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'config').length, 1)
  assert.ok(env.delivered.some(msg => msg.toId === 'worker' && /approved and applied/i.test(msg.text)))

  // Manual permission update auto-settles the standard permission card and empties config inbox items.
  await rt.updateBot('worker', { permission: 'workspace-write' })
  assert.equal(permCard.status, 'approved')
  assert.equal(permCard.applyProgress, 'settled')
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'config').length, 0)

  // S1: plain JSON `skipProposalReconcile: true` cannot bypass proposal reconciliation.
  const s1Msg = await env.call('propose_bot_config', {
    reason: 'Switch back to read-only',
    changes: { permission: 'read-only' },
  }, 'worker', 'call-s1-perm')
  assert.match(s1Msg, /awaiting user approval/i)
  const s1Card = rt.state.configProposals.worker.find(p => p.status === 'pending' && p.kind !== 'access')
  assert.ok(s1Card)
  await rt.updateBot('worker', { permission: 'read-only', skipProposalReconcile: true })
  assert.equal(s1Card.status, 'approved')
  assert.equal(s1Card.applyProgress, 'settled')

  // P2a: enabling a DSH tool team-wide via `team-capability-allowlist` auto-settles pending access cards.
  const p2Msg = await env.call('propose_bot_config', {
    reason: 'Need asset_catalog via allowlist',
    changes: {
      dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search', 'dsh:tool:asset_catalog'] },
    },
  }, 'worker', 'call-p2a')
  assert.match(p2Msg, /awaiting user approval/i)
  const p2Card = rt.state.configProposals.worker.find(p => p.status === 'pending' && p.kind === 'access')
  assert.ok(p2Card)
  const identity = globalToolIdentity(rt, 'dsh:tool:asset_catalog')
  assert.ok(identity)
  const routes = teamAvailabilityRoutes(rt)
  await routes['team-capability-allowlist'].handler({
    body: { id: 'dsh:tool:asset_catalog', enabled: true, identity, confirmed: true },
  })
  assert.equal(p2Card.status, 'approved')
  assert.equal(p2Card.accessItems[0].state, 'approved')

  // Security invariant: an unrelated DSH change while the requested tool is NOT granted keeps the card stale.
  const staleMsg = await env.call('propose_bot_config', {
    reason: 'Need asset_extra',
    changes: {
      dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search', 'dsh:tool:asset_extra'] },
    },
  }, 'worker', 'call-stale')
  assert.match(staleMsg, /awaiting user approval/i)
  const staleCard = rt.state.configProposals.worker.find(p => p.status === 'pending')
  assert.ok(staleCard)
  const revBefore = staleCard.revision
  // Unrelated edit bumps revision without granting `asset_extra`.
  await rt.updateBot('worker', {
    dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
    dshAccessExpectedRevision: rt.botOf('worker').dshAccessRevision,
  })
  assert.equal(staleCard.status, 'pending')
  assert.equal(staleCard.revision, revBefore)
  await assert.rejects(() => env.answer(staleCard.id, true, { version: staleCard.version }), { code: 'bot/stale' })
})

test('external proposal auto-reconcile delivers bodyPreview and payload in coordination inboxMessage (P1)', async (t) => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const resolvedWaits = []
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    isExternalRootStoppingOrTerminal: () => false,
    listWaits: () => [{ waitId: 'wt_cfg_ext_1', workId: 'w_ext_1' }],
    resolveWait: (args) => { resolvedWaits.push(args); return { workWoken: true } },
    evaluateExternalRootTransition: () => ({ changed: false }),
  })
  rt.state.configProposals.worker = [{
    id: 'ext_cfg_1',
    kind: 'access',
    botId: 'worker',
    ownerBotId: 'worker',
    requestedBy: 'worker',
    sessionId: 'ses_ext_1',
    rootWorkId: 'w_ext_1',
    externalContext: { threadId: 'thr_1', rootBotId: 'worker', isSubDelegation: false },
    status: 'pending',
    version: 1,
    revision: 0,
    changes: [{ key: 'dshAccess', before: [], after: [] }],
    accessItems: [{ id: 'ai_1', capability: 'dsh:tool:asset_search', state: 'pending' }],
    createdAt: 100,
  }]
  rt.botOf('worker').dshAccess.selected = ['dsh:tool:asset_search']
  const rec = reconcileBotProposals(rt, 'worker')
  assert.equal(rec.changed, true)
  rec.notify()
  assert.equal(resolvedWaits.length, 1)
  const msg = resolvedWaits[0].inboxMessage
  assert.equal(msg.kind, 'answer')
  assert.equal(msg.senderAddress, 'user')
  assert.equal(msg.dedupKey, 'config_proposal:ext_cfg_1:2')
  assert.match(msg.bodyPreview, /approved and applied/i)
  assert.equal(msg.payload?.proposalId, 'ext_cfg_1')
  assert.equal(msg.payload?.status, 'resolved')
  assert.match(msg.payload?.text ?? '', /approved and applied/i)
})

test('Main Bot cross-Bot proposal is attributed to the Main Bot chat in Inbox and hides deleted target or owner (P4)', async (t) => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()

  const reply = await env.call('propose_bot_config', {
    bot: 'worker',
    reason: 'Upgrade worker permission',
    changes: { permission: 'workspace-write' },
  }, 'chief', 'call-cross-perm')
  assert.match(reply, /awaiting user approval/i)
  assert.equal(rt.state.configProposals.chief?.length, 1)
  assert.equal(rt.state.configProposals.chief[0].botId, 'worker')

  const inboxItems = rt.inboxView().items.filter(item => item.kind === 'config')
  assert.equal(inboxItems.length, 1)
  assert.equal(inboxItems[0].botId, 'chief')

  // P4: deleting owner Bot must hide the orphaned proposal rather than falling back to target Bot.
  const chiefSaved = rt.state.bots.chief
  delete rt.state.bots.chief
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'config').length, 0)
  rt.state.bots.chief = chiefSaved
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'config').length, 1)

  delete rt.state.bots.worker
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'config').length, 0)
})

test('edited attached shared skill surfaces as extension-grant suggest item while Sidebar stays calm and Re-approve clears it', async (t) => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  // Attach without human-UI auto-approval so the newly mounted skill starts pending.
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'v1 steps' }, { ui: true })
  rt.state.bots.worker.capabilities = ['guide']

  // Mount the attached skill so extensionGrantSummary sees the live member.
  const agent = {
    id: 'worker',
    session: { id: 'worker' },
    ctx: {
      isolate: fakeContext().isolate,
      effect(execute) { execute() },
      plugin(plugin, config) {
        const scope = fakeContext()
        plugin.apply({ tools: { register: def => scope.tools.register(def) } }, config)
        return { await: async () => {}, dispose: async () => {} }
      },
    },
  }
  rt.resolveAgent = async () => agent
  await rt.ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')({ agent })

  const initialSummary = rt.extensionGrantSummary('worker')
  const guidePending = initialSummary.pending.find(entry => entry.key === 'guide')
  assert.ok(guidePending, 'newly mounted guide skill should be pending until approved')
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'extension-grant').length, 1)
  await rt.capabilityEndpoint('extension-grants-decide', { botId: 'worker', approve: [guidePending] })
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'extension-grant').length, 0)

  // Editing the attached skill outside human-UI auto-approve invalidates the approved digest.
  let inboxNotified = 0
  const offInbox = rt.onInboxChanged(() => { inboxNotified += 1 })
  t.after(offInbox)
  rt.state.capabilities.items.guide.content = 'v2 steps'
  rt.inboxChanged()
  assert.equal(inboxNotified, 1, 'in-memory digest invalidation notifies inbox change listeners')
  const changedSummary = rt.extensionGrantSummary('worker')
  const changedEntry = changedSummary.pending.find(entry => entry.key === 'guide')
  assert.ok(changedEntry)
  assert.equal(changedEntry.changed, true, 'digest mismatch against approved member must set changed: true')

  const inbox = rt.inboxView()
  const extItem = inbox.items.find(item => item.id === 'extension-grant:worker')
  assert.ok(extItem, 'extension-grant item appears in inboxView')
  assert.equal(extItem.group, 'suggest')
  assert.equal(extItem.botId, 'worker')
  assert.equal(extItem.capabilityCount, 1)
  assert.equal(extItem.changed, true)

  // Scheme A: Sidebar row stays calm while Inbox badge counts the item.
  assert.equal(waitsOf({ inbox }, { botId: 'worker' }).any, false)
  assert.equal(inbox.counts.suggest, 1)

  // Approving the changed digest clears the Inbox item.
  await rt.capabilityEndpoint('extension-grants-decide', { botId: 'worker', approve: [changedEntry] })
  assert.equal(rt.inboxView().items.filter(item => item.kind === 'extension-grant').length, 0)
})
