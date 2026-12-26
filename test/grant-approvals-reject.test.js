import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeApprovalHarness } from './grant-approvals-helpers.js'

const propose = (h, selected, opts = {}) => h.execTool({
  reason: opts.reason ?? 'Need tools',
  changes: { dshAccess: { mode: 'restrict', selected } },
}, { sessionId: opts.sessionId ?? 'b1', callId: opts.callId ?? 'c1' })

test('reject settles the card; asking again never auto re-prompts; explicit user reopen brings it back', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'])
  const card = h.allProposals('b1')[0]
  const [catalog, office] = card.accessItems
  // Per-item reject: catalog rejected, office stays pending.
  const r1 = await h.answer(card.id, false, { version: 1, items: [catalog.id] })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.value.proposal.status, 'partially_approved')
  assert.deepEqual(r1.value.rejected, ['dsh:tool:asset_catalog'])
  assert.equal(h.rt.botOf('b1').dshAccess.selected.length, 0)
  // Reject the rest: card settled rejected.
  const r2 = await h.answer(card.id, false, { version: 2 })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.value.proposal.status, 'rejected')
  assert.equal(r2.value.proposal.canReopen, true)
  assert.equal(h.rt.botOf('b1').dshAccess.selected.length, 0)
  // Automatic task re-asks the same set: no new card, no prompt.
  const again = await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'], { callId: 'c2', reason: 'retry' })
  assert.match(again, /already rejected|Do not ask again/i)
  assert.equal(h.allProposals('b1').length, 1)
  // Reopen with a stale version is refused; with the current version it resets the rejected items.
  const stale = await h.reopen(card.id, 1)
  assert.equal(stale.ok, false)
  assert.match(JSON.stringify(stale), /bot\/stale/)
  const reopened = await h.reopen(card.id, 3)
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  assert.equal(reopened.value.reopened, true)
  assert.equal(reopened.value.proposal.status, 'pending')
  assert.equal(reopened.value.proposal.version, 4)
  assert.deepEqual(reopened.value.proposal.accessItems.map(i => i.state), ['pending', 'pending'])
  assert.equal(reopened.value.proposal.canReopen, false)
  // Approve one after reopen: committed, permanent.
  const ok = await h.answer(card.id, true, { version: 4, items: [card.accessItems[0].id] })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  assert.equal(ok.value.proposal.status, 'partially_approved')
  // Reopen is a no-op while the card is still active.
  const noop = await h.reopen(card.id, 5)
  assert.equal(noop.ok, true)
  assert.equal(noop.value.reopened, false)
})

test('access cards have no expiry time limit and remain approvable even with legacy past expiresAt', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  assert.equal(card.expiresAt, undefined)
  const initialView = await h.proposalsView()
  assert.equal(initialView.b1[0].expiresAt, undefined)
  // Legacy persisted expiresAt in the past must not expire or block approval.
  card.expiresAt = Date.now() - 24 * 60 * 60 * 1000
  const view = await h.proposalsView()
  assert.equal(view.b1[0].status, 'pending')
  assert.deepEqual(view.b1[0].accessItems.map(i => i.state), ['pending'])
  assert.equal(view.b1[0].expiresAt, undefined)
  const ok = await h.answer(card.id, true, { version: card.version })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
})

test('historically expired cards do not block re-proposing and can still be reopened', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  card.status = 'expired'
  card.expiresAt = Date.now() - 1000
  card.accessItems[0].state = 'expired'
  await h.rt.save()
  // Historical expired card must not deadlock automatic re-proposal.
  const again = await propose(h, ['dsh:tool:asset_catalog'], { callId: 'c2', reason: 'retry' })
  assert.match(again, /awaiting user approval/i)
  assert.equal(h.allProposals('b1').length, 2)
  const fresh = h.allProposals('b1').find(c => c.id !== card.id)
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.expiresAt, undefined)
  // Rejecting/removing the fresh card lets us verify reopening a historical expired card strips legacy expiresAt.
  const rej = await h.answer(fresh.id, false, { version: fresh.version })
  assert.equal(rej.ok, true, JSON.stringify(rej))
  const reopened = await h.reopen(card.id, card.version)
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  assert.equal(reopened.value.proposal.status, 'pending')
  assert.equal(reopened.value.proposal.expiresAt, undefined)
  assert.equal(card.expiresAt, undefined)
  const ok = await h.answer(card.id, true, { version: reopened.value.proposal.version })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
})

test('hard-conflict, unowned conflict, MCP aliases, and unregistered tools cannot be requested; team-paused existing selections do not block adding new tools; legacy SHA cards approve', async (t) => {
  const h = makeApprovalHarness(t, { strictSources: true, skillSources: [['office', { pluginId: 'bot-plugin:office', version: '1.0.0' }]] })
  await h.rt.load()
  // Hard conflict, unowned conflict, MCP tool alias, and unregistered ghost tools are refused.
  for (const bad of ['dsh:tool:subagent', 'dsh:tool:job_list', 'dsh:tool:mcp__docs__read', 'dsh:tool:ghost_tool']) {
    const reply = await propose(h, [bad])
    assert.match(reply, /conflicts|cannot be requested|Unsupported MCP tool alias|not currently available/i, bad)
  }
  assert.equal(h.allProposals('b1').length, 0)
  // Valid third-party tool is accepted without TOOL_PACKAGES/source verification.
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  const item = card.accessItems[0]
  assert.equal(item.identity, 'dsh:tool:asset_catalog')
  assert.equal(item.sourceUnavailable, undefined)
  // Pre-upgrade 64-hex SHA identity on a pending card approves cleanly without reject + reopen.
  item.identity = 'd'.repeat(64)
  h.setToolSource('asset_catalog', { pluginId: 'host', version: '9.9.9' })
  const accepted = await h.answer(card.id, true, { version: 1 })
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])

  // Retaining an existing team-paused selection (bash) does not deadlock requesting asset_search.
  h.rt.state.capabilities.disabledTools = ['bash']
  h.rt.botOf('b1').dshAccess = { mode: 'restrict', skills: false, deny: [], allow: [], selected: ['dsh:tool:bash'] }
  const pausedAdd = await propose(h, ['dsh:tool:bash', 'dsh:tool:asset_search'], { callId: 'c-paused' })
  assert.match(pausedAdd, /awaiting user approval/i)
  const pausedCard = h.allProposals('b1').find(p => p.status === 'pending')
  assert.deepEqual(pausedCard.accessItems.map(i => i.capability), ['dsh:tool:asset_search'])
})

test('single-item requests stay permanent with no per-use or session option; inherit/null/reset are refused', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  // inherit / null / reset attempts are refused at propose time.
  for (const bad of [
    { mode: 'inherit', selected: ['dsh:tool:asset_catalog'] },
    { mode: 'restrict', selected: ['dsh:tool:asset_catalog'], allow: ['asset_catalog'] },
    { mode: 'restrict', selected: ['dsh:tool:asset_catalog'], deny: ['bash'] },
    { mode: 'restrict', allow: ['asset_catalog'] },
    { selected: [] },
    { selected: ['bash', 'dsh:tool:nope:x'] },
  ]) {
    const r = await h.execTool({ reason: 'x', changes: { dshAccess: bad } }, { sessionId: 'b1', callId: 'c' })
    assert.match(r, /Could not propose config change/i, `expected refusal for ${JSON.stringify(bad)}, got ${r}`)
  }
  assert.equal(h.allProposals('b1').length, 0)
  // Per-use / session options are not part of the schema at all.
  for (const extra of [{ once: true }, { session: true }, { duration: 'session' }]) {
    await assert.rejects(() => h.execTool({ reason: 'x', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'], ...extra } } }, { sessionId: 'b1', callId: 'c' }), /must be an object|declared property|invalid/i)
  }
  // A plain valid request works; approval persists across reload (restart) without another prompt.
  const okPropose = await propose(h, ['dsh:tool:asset_catalog'])
  assert.match(okPropose, /awaiting user approval/i)
  const card = h.allProposals('b1')[0]
  const r = await h.answer(card.id, true, { version: 1 })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  // Simulate restart: fresh harness over the same state file.
  const persisted = h.persisted()
  assert.deepEqual(persisted.bots.b1.dshAccess, {
    mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:asset_catalog'],
  })
  assert.equal(persisted.bots.b1.dshAccessRevision, 1)
  // Already selected: nothing new is requested.
  const duplicate = await propose(h, ['dsh:tool:asset_catalog'], { callId: 'c2' })
  assert.match(duplicate, /already has these exact DSH selections|nothing new/i)
  assert.equal(h.allProposals('b1').length, 1)
  // Asking for a superset of already-selected + a new one only lists the new one.
  const more = await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'], { callId: 'c3' })
  assert.match(more, /awaiting user approval/i)
  const newCard = h.allProposals('b1').find(card => card.status === 'pending')
  assert.deepEqual(newCard.accessItems.map(i => i.capability), ['dsh:skill:office'])
  assert.deepEqual(newCard.changes[0].before, ['dsh:tool:asset_catalog'])
})

test('background task request becomes a card on the owning Bot entry and is not executed while waiting', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  // A background task session owned by b1.
  h.rt.taskOwners.set('b1task', { botId: 'b1', taskId: 'task-1' })
  h.rt.chatOwners.set('b1task', 'b1')
  const reply = await h.execTool({
    reason: 'Task needs catalog search',
    changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] } },
  }, { sessionId: 'b1task', callId: 't1' })
  assert.match(reply, /awaiting user approval/i)
  const cards = h.allProposals('b1')
  assert.equal(cards.length, 1)
  assert.equal(cards[0].ownerBotId, 'b1')
  assert.equal(cards[0].entryBotId, 'b1')
  assert.equal(cards[0].requestedBy, 'b1')
  assert.equal(cards[0].sessionId, 'b1task')
  assert.equal(cards[0].task, true)
  assert.equal(cards[0].taskId, 'task-1')
  // Not executed while waiting.
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // Visible on the owning Bot's entry through the state view.
  const view = await h.proposalsView()
  assert.equal(view.b1[0].task, true)
  assert.equal(view.b1[0].botId, 'b1')
  // Approval notifies the owning Bot (the requesting session's entry) not a dead task.
  const res = await h.answer(cards[0].id, true, { version: 1 })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_search'])
  assert.ok(h.calls.deliveries.some(d => d.toId === 'b1'))
})

test('legacy full-config cards can never grant dshAccess again; reject still settles them', async (t) => {
  const legacy = {
    configProposals: {
      b1: [
        {
          id: 'legacy-1', botId: 'b1', requestedBy: 'b1', sessionId: 'b1', callId: 'old',
          changes: [{ key: 'dshAccess', before: { mode: 'restrict', selected: [] }, after: { mode: 'inherit', skills: true, deny: [], allow: [] } }],
          riskKeys: [], riskNote: '', reason: 'old', status: 'pending', createdAt: 1,
        },
        {
          id: 'legacy-perm', botId: 'b1', requestedBy: 'b1', sessionId: 'b1', callId: 'old2',
          changes: [{ key: 'permission', before: 'read-only', after: 'workspace-write' }],
          riskKeys: [], riskNote: '', reason: 'old', status: 'pending', createdAt: 2,
        },
      ],
    },
  }
  const h = makeApprovalHarness(t, legacy)
  await h.rt.load()
  const view = await h.proposalsView()
  assert.equal(view.b1[0].kind, 'legacy')
  assert.equal(view.b1[1].kind, 'config')
  // Approving the historical dshAccess card is refused with bot/legacy-card.
  const refused = await h.answer('legacy-1', true)
  assert.equal(refused.ok, false)
  assert.match(JSON.stringify(refused), /bot\/legacy-card/)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  assert.equal(h.rt.botOf('b1').dshAccess.mode, 'restrict')
  // Rejecting it still settles the card.
  const rejected = await h.answer('legacy-1', false)
  assert.equal(rejected.ok, true, JSON.stringify(rejected))
  assert.equal(rejected.value.proposal.status, 'rejected')
  // Non-dshAccess legacy cards keep their confirmation flow.
  const perm = await h.answer('legacy-perm', true)
  assert.equal(perm.ok, true, JSON.stringify(perm))
  assert.equal(h.rt.botOf('b1').permission, 'workspace-write')
})

test('answer validation: unknown options, malformed items/version, unknown proposal, stale version are refused cleanly', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'])
  const card = h.allProposals('b1')[0]
  const [a, b] = card.accessItems
  assert.equal((await h.answer('nope', true)).ok, false)
  assert.equal((await h.answer(card.id, true, { version: 99 })).ok, false)
  assert.match(JSON.stringify(await h.answer(card.id, true, { version: 99 })), /bot\/stale/)
  assert.equal((await h.answer(card.id, true, { version: 1, items: [] })).ok, false)
  assert.equal((await h.answer(card.id, true, { version: 1, items: ['bogus'] })).ok, false)
  assert.equal((await h.answer(card.id, true, { version: '1' })).ok, false)
  assert.equal((await h.reopen(card.id, 1)).value?.reopened, false)
  // Approve one item, then try to approve it again with the new version: stale item guard.
  const ok1 = await h.answer(card.id, true, { version: 1, items: [a.id] })
  assert.equal(ok1.ok, true, JSON.stringify(ok1))
  const repeat = await h.answer(card.id, true, { version: 2, items: [a.id] })
  assert.equal(repeat.ok, false)
  assert.match(JSON.stringify(repeat), /bot\/stale/)
  // Approving both items after one was approved: the already-approved one is refused; nothing changes.
  const mixed = await h.answer(card.id, true, { version: 2, items: [a.id, b.id] })
  assert.equal(mixed.ok, false)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  // Old client (no version) on the current revision still works for the remaining item.
  const legacyCall = await h.answer(card.id, true)
  assert.equal(legacyCall.ok, true, JSON.stringify(legacyCall))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog', 'dsh:skill:office'])
})

test('reopen does not re-ask items already granted since rejection and drops them from the card', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'])
  const card = h.allProposals('b1')[0]
  const rejected = await h.answer(card.id, false, { version: 1 })
  assert.equal(rejected.ok, true)
  // Meanwhile the user grants catalog directly (direct edit).
  await h.rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: ['dsh:tool:asset_catalog'] }, dshAccessExpectedRevision: 0 })
  const reopened = await h.reopen(card.id, rejected.value.proposal.version)
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  const p = reopened.value.proposal
  assert.equal(p.status, 'pending')
  const states = Object.fromEntries(p.accessItems.map(i => [i.capability, i.state]))
  assert.deepEqual(states, { 'dsh:tool:asset_catalog': 'approved', 'dsh:skill:office': 'pending' })
  assert.equal(p.revision, 1)
  const ok = await h.answer(card.id, true, { version: p.version, items: [p.accessItems.find(i => i.capability === 'dsh:skill:office').id] })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog', 'dsh:skill:office'])
})

test('deny rules block only the denied item; a hard conflict cannot be approved, other items still can', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  // b1 denies `bash`; requesting bash alone is refused.
  await h.rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: false, deny: ['bash'], allow: [], selected: [] } })
  const denied = await propose(h, ['dsh:tool:bash', 'dsh:tool:asset_catalog'], { callId: 'c1' })
  assert.match(denied, /Could not propose config change.*denied|cannot be requested/i)
  assert.equal(h.allProposals('b1').length, 0)
  // A card with a hard conflict injected (e.g. card created before it became a conflict) cannot be approved.
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'], { callId: 'c2' })
  const card = h.allProposals('b1')[0]
  const [catalog, search] = card.accessItems
  search.capability = 'dsh:tool:subagent'
  const refused = await h.answer(card.id, true, { version: 1, items: [search.id] })
  assert.equal(refused.ok, false)
  assert.match(JSON.stringify(refused), /bot\/forbidden/)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // The other (non-conflicting) item still approves.
  const ok = await h.answer(card.id, true, { version: 1, items: [catalog.id] })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  // Deny rule added after card creation: the denied item cannot be approved either.
  search.capability = 'dsh:tool:asset_search'
  await h.rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: true, deny: ['asset_search'], allow: [], selected: ['dsh:tool:asset_catalog'] }, dshAccessExpectedRevision: h.rt.botOf('b1').dshAccessRevision })
  const ok2 = await h.answer(card.id, true, { version: card.version })
  assert.equal(ok2.ok, false)
  assert.match(JSON.stringify(ok2), /bot\/forbidden|bot\/stale/)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
})

test('UI-style reject: unchecked items {version, approve:false, items:[...]} rejects only those; whole-card reject without items rejects all pending', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  const card = h.allProposals('b1')[0]
  const [a, b] = card.accessItems
  // UI sends the explicitly unchecked item id.
  const r1 = await h.answer(card.id, false, { version: 1, items: [b.id] })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.deepEqual(r1.value.rejected, ['dsh:tool:asset_search'])
  assert.equal(r1.value.proposal.status, 'partially_approved')
  assert.equal(r1.value.proposal.accessItems.find(i => i.id === a.id).state, 'pending')
  assert.equal(r1.value.proposal.accessItems.find(i => i.id === b.id).state, 'rejected')
  // Whole-card reject with no items rejects every pending item and settles as rejected.
  const r2 = await h.answer(card.id, false, { version: r1.value.proposal.version })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.value.proposal.status, 'rejected')
  assert.deepEqual(r2.value.rejected, ['dsh:tool:asset_catalog'])
  assert.equal(r2.value.proposal.canReopen, true)
  // Reopen resets only missing items and bumps version.
  const reopened = await h.reopen(card.id, r2.value.proposal.version)
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  assert.deepEqual(reopened.value.proposal.accessItems.map(i => i.state), ['pending', 'pending'])
  assert.equal(reopened.value.proposal.canReopen, false)
})
