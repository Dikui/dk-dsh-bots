import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeApprovalHarness } from './grant-approvals-helpers.js'
import { grantIdentity } from '../src/host/grant-records.js'
import { publicConfigProposal } from '../src/host/tools.js'
import { ACCESS_CARD_TTL_MS } from '../src/host/grant-approvals.js'

const propose = (h, selected, opts = {}) => h.execTool({
  reason: opts.reason ?? 'Need tools to finish the task',
  changes: { dshAccess: { mode: 'restrict', selected } },
}, { sessionId: opts.sessionId ?? 'b1', callId: opts.callId ?? 'c1' })

test('access proposal creates one merged per-item card and never mutates access before approval', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  const reply = await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office', 'dsh:mcp:docs:mcp__docs__search'])
  assert.match(reply, /awaiting user approval/i)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  const cards = h.allProposals('b1')
  assert.equal(cards.length, 1)
  const card = cards[0]
  assert.equal(card.kind, 'access')
  assert.equal(card.status, 'pending')
  assert.equal(card.version, 1)
  assert.equal(card.revision, 0)
  assert.equal(card.accessItems.length, 3)
  assert.deepEqual(card.accessItems.map(item => item.capability), [
    'dsh:tool:asset_catalog', 'dsh:skill:office', 'dsh:mcp:docs:mcp__docs__search',
  ])
  assert.deepEqual(card.accessItems.map(item => item.kind), ['tool', 'skill', 'mcp'])
  assert.deepEqual(card.accessItems.map(item => item.state), ['pending', 'pending', 'pending'])
  for (const item of card.accessItems) {
    assert.match(item.id, /^ai_/)
    assert.equal(typeof item.source, 'string')
    assert.equal(typeof item.scope, 'string')
    assert.equal(typeof item.label, 'string')
  }
  const view0 = await h.proposalsView()
  for (const item of view0.b1[0].accessItems) assert.ok(!('identity' in item), 'identity digest must not leak to the client view')
  // View exposes the same card with per-item state and canReopen false while pending.
  const view = await h.proposalsView()
  assert.equal(view.b1.length, 1)
  assert.equal(view.b1[0].kind, 'access')
  assert.equal(view.b1[0].canReopen, false)
  assert.equal(view.b1[0].accessItems.length, 3)
  assert.equal(h.calls.yields.at(-1)?.reason, 'waiting_config_approval')
})

test('same bot/source/scope concurrent requests merge into one pending card; duplicates are a no-op', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'], { callId: 'c1' })
  const again = await propose(h, ['dsh:tool:asset_catalog'], { callId: 'c2' })
  assert.match(again, /already on screen/i)
  assert.equal(h.allProposals('b1').length, 1)
  assert.equal(h.allProposals('b1')[0].accessItems.length, 1)
  // A new missing item from the same session merges into the same card instead of asking twice.
  const more = await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'], { callId: 'c3' })
  assert.match(more, /already on screen/i)
  assert.equal(h.allProposals('b1').length, 1)
  const card = h.allProposals('b1')[0]
  assert.deepEqual(card.accessItems.map(item => item.capability), ['dsh:tool:asset_catalog', 'dsh:skill:office'])
  // Identical concurrent calls (Promise.all) still produce one card.
  const [r1, r2] = await Promise.all([
    h.execTool({ reason: 'x', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog', 'dsh:skill:office', 'dsh:mcp:docs:mcp__docs__search'] } } }, { sessionId: 'b1', callId: 'c4' }),
    h.execTool({ reason: 'x', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog', 'dsh:skill:office', 'dsh:mcp:docs:mcp__docs__search'] } } }, { sessionId: 'b1', callId: 'c5' }),
  ])
  assert.match(r1, /awaiting|already/i)
  assert.match(r2, /awaiting|already/i)
  assert.equal(h.allProposals('b1').length, 1)
  assert.equal(h.allProposals('b1')[0].accessItems.length, 3)
})

test('items already selected are not asked again; a different bot cannot reuse the approval', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  const card = h.allProposals('b1')[0]
  const item = card.accessItems.find(entry => entry.capability === 'dsh:tool:asset_catalog')
  const res = await h.answer(card.id, true, { version: card.version, items: [item.id] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.ok(h.rt.botOf('b1').dshAccess.selected.includes('dsh:tool:asset_catalog'))
  assert.ok(!h.rt.botOf('b1').dshAccess.selected.includes('dsh:tool:asset_search'))
  assert.deepEqual(h.rt.botOf('b2').dshAccess.selected, [])
  // The remaining item stays pending on the card (partially_approved).
  const after = h.allProposals('b1')[0]
  assert.equal(after.status, 'partially_approved')
  assert.equal(after.version, 2)
  // b2 (same-named capability) still needs its own approval and does not share the selection.
  const b2reply = await h.execTool({ reason: 'b2 needs catalog', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } } }, { sessionId: 'b2', callId: 'c2' })
  assert.match(b2reply, /awaiting user approval/i)
  assert.deepEqual(h.allProposals('b2').map(card => card.accessItems.map(i => i.capability)), [['dsh:tool:asset_catalog']])
})

test('partial approval commits only the chosen delta atomically with revision check; repeated answers are idempotent', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search', 'dsh:skill:office'])
  const card = h.allProposals('b1')[0]
  const [catalog, search, office] = card.accessItems
  // Approve only catalog.
  const r1 = await h.answer(card.id, true, { version: 1, items: [catalog.id] })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.value.applied, true)
  assert.deepEqual(r1.value.accepted, ['dsh:tool:asset_catalog'])
  assert.deepEqual(r1.value.remaining, ['dsh:tool:asset_search', 'dsh:skill:office'])
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  assert.equal(h.rt.botOf('b1').dshAccessRevision, 1)
  assert.equal(r1.value.proposal.status, 'partially_approved')
  assert.equal(r1.value.proposal.version, 2)
  // Duplicate click with the old version is stale; with the current version it is a settled no-op.
  const dupOld = await h.answer(card.id, true, { version: 1, items: [catalog.id] })
  assert.equal(dupOld.ok, false)
  // Second decision for the remaining items advances the version and only approves the rest.
  const r2 = await h.answer(card.id, true, { version: 2, items: [search.id, office.id] })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search', 'dsh:skill:office'])
  assert.equal(r2.value.proposal.status, 'approved')
  assert.equal(h.rt.botOf('b1').dshAccessRevision, 2)
  // Answering the settled card again is an idempotent no-op (no extra revision bump).
  const r3 = await h.answer(card.id, true, { version: 3 })
  assert.equal(r3.ok, true)
  assert.equal(r3.value.alreadySettled, true)
  assert.equal(r3.value.applied, false)
  assert.equal(h.rt.botOf('b1').dshAccessRevision, 2)
  // Persisted: approved selection survives a reload.
  const persisted = h.persisted()
  assert.deepEqual(persisted.bots.b1.dshAccess.selected, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search', 'dsh:skill:office'])
  assert.equal(persisted.bots.b1.dshAccessRevision, 2)
  // Notifications went to the requesting Bot.
  assert.ok(h.calls.deliveries.length >= 2)
})

test('stale version and concurrent answers cannot overwrite later decisions', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:skill:office'])
  const card = h.allProposals('b1')[0]
  const [catalog, office] = card.accessItems
  // Two concurrent answers with the same version: exactly one wins, the other is stale or a settled no-op.
  const [a, b] = await Promise.all([
    h.answer(card.id, true, { version: 1, items: [catalog.id] }),
    h.answer(card.id, true, { version: 1, items: [office.id] }),
  ])
  const wins = [a, b].filter(r => r.ok === true && r.value.applied === true)
  assert.equal(wins.length, 1, JSON.stringify([a, b]))
  assert.equal(h.rt.botOf('b1').dshAccess.selected.length, 1)
  assert.equal(h.rt.botOf('b1').dshAccessRevision, 1)
  const live = h.allProposals('b1')[0]
  // The stale answer was refused with a stale code, not applied.
  const loser = [a, b].find(r => r.ok === false)
  assert.ok(loser, 'one concurrent answer must fail')
  assert.match(JSON.stringify(loser), /bot\/stale/)
  // Version 2 is now current; approving the other item with it works.
  const other = live.accessItems.find(item => item.state === 'pending')
  const ok2 = await h.answer(card.id, true, { version: 2, items: [other.id] })
  assert.equal(ok2.ok, true, JSON.stringify(ok2))
})

test('approving does not resurrect a selection revoked after the card was shown', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  // X was approved earlier.
  await propose(h, ['dsh:tool:asset_catalog'])
  const c1 = h.allProposals('b1')[0]
  const ok1 = await h.answer(c1.id, true, { version: 1, items: [c1.accessItems[0].id] })
  assert.equal(ok1.ok, true)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  // Now the Bot requests Y; the card snapshot shows X still selected.
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'], { callId: 'c2' })
  const c2 = h.allProposals('b1').find(card => card.status === 'pending')
  assert.ok(c2)
  assert.deepEqual(c2.changes[0].before, ['dsh:tool:asset_catalog'])
  // The user revokes X meanwhile (direct edit, revision bumps).
  await h.rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] }, dshAccessExpectedRevision: 1 })
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // Approving the old card is refused as stale; X stays revoked.
  const stale = await h.answer(c2.id, true, { version: c2.version })
  assert.equal(stale.ok, false)
  assert.match(JSON.stringify(stale), /bot\/stale/)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // A fresh request for Y only (X deliberately left out) does NOT reuse the stale card: the
  // stale card is cancelled and a new card is built from the live state asking only Y.
  const again = await propose(h, ['dsh:tool:asset_search'], { callId: 'c3', sessionId: 'b1' })
  assert.match(again, /awaiting user approval/i)
  assert.equal(h.allProposals('b1').find(card => card.id === c2.id).status, 'cancelled')
  const c3 = h.allProposals('b1').find(card => card.status === 'pending')
  assert.ok(c3 && c3.id !== c2.id)
  assert.deepEqual(c3.accessItems.map(item => item.capability), ['dsh:tool:asset_search'])
  assert.deepEqual(c3.changes[0].before, [])
  // Approving the cancelled old card is a settled no-op: X stays revoked, nothing is granted.
  const settled = await h.answer(c2.id, true, { version: c2.version })
  assert.equal(settled.ok, true)
  assert.equal(settled.value.alreadySettled, true)
  assert.equal(settled.value.applied, false)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  const ok3 = await h.answer(c3.id, true, { version: 1, items: [c3.accessItems[0].id] })
  assert.equal(ok3.ok, true, JSON.stringify(ok3))
  // X is still denied after approving the newer card for Y.
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_search'])
})

test('same bot with a second card from another session is independent and its stale card is rejected', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'], { sessionId: 'b1', callId: 'c1' })
  // Same Bot but a different source session (e.g. after a chat split) asking for Y.
  await h.rt.chatOwners.set('b1s2', 'b1')
  const r = await h.execTool({ reason: 'need search', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] } } }, { sessionId: 'b1s2', callId: 'c2' })
  assert.match(r, /awaiting user approval/i)
  const cards = h.allProposals('b1')
  assert.equal(cards.length, 2)
  const first = cards.find(card => card.accessItems.some(i => i.capability === 'dsh:tool:asset_catalog'))
  const second = cards.find(card => card.accessItems.some(i => i.capability === 'dsh:tool:asset_search'))
  // Approve Y first (bumps revision), then the first card for X is now stale.
  const ry = await h.answer(second.id, true, { version: 1 })
  assert.equal(ry.ok, true)
  const rx = await h.answer(first.id, true, { version: 1 })
  assert.equal(rx.ok, false)
  assert.match(JSON.stringify(rx), /bot\/stale/)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_search'])
})

test('a rejection or expiry for one request does not block another requester on the same Bot', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  const first = await propose(h, ['dsh:tool:asset_catalog'], { sessionId: 'b1', callId: 'c1' })
  assert.match(first, /awaiting user approval/i)
  const card = h.allProposals('b1').find(item => item.status === 'pending')
  const rejected = await h.answer(card.id, false)
  assert.equal(rejected.ok, true)
  const again = await propose(h, ['dsh:tool:asset_catalog'], { sessionId: 'b1', callId: 'c2' })
  assert.match(again, /already rejected/i)
  // Same target and same requested ID, but another requester gets its own decision.
  const second = await h.execTool({ reason: 'another request', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } } }, { sessionId: 'b2', callId: 'c3' })
  assert.match(second, /awaiting user approval/i)
  await h.rt.chatOwners.set('b1s2', 'b1')
  // Direct request API with another requester (e.g. a Main Bot asking for Worker).
  const { proposeAccessApproval } = await import('../src/host/grant-approvals.js')
  const r = await proposeAccessApproval(h.rt, { target: h.rt.botOf('b1'), requestedBy: 'm1', sessionId: 'm1', ownerBotId: 'b1', reason: 'delegated ask', requested: ['dsh:tool:asset_search'], callId: 'c4' })
  assert.equal(r.ok, true)
  assert.match(r.message, /awaiting user approval/i)
  const cards = h.allProposals('b1')
  const mine = cards.find(item => item.kind === 'access' && item.requestedBy === 'm1')
  assert.ok(mine)
  const done = await h.answer(mine.id, true, { version: 1 })
  assert.equal(done.ok, true)
  // Both the requester and the target/owner Bot are notified on settlement.
  assert.ok(h.calls.deliveries.some(d => d.toId === 'm1'))
  assert.ok(h.calls.deliveries.some(d => d.toId === 'b1'))
})
