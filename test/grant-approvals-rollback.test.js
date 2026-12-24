import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeApprovalHarness } from './grant-approvals-helpers.js'
import { expireAccessCardsPersisted as expirePersisted, permissionApprovalInternals } from '../src/host/grant-approvals.js'

const propose = (h, selected, opts = {}) => h.execTool({
  reason: opts.reason ?? 'Need tools',
  changes: { dshAccess: { mode: 'restrict', selected } },
}, { sessionId: opts.sessionId ?? 'b1', callId: opts.callId ?? 'c1' })

function failNextSave(h) {
  const orig = h.rt.save
  const state = { fail: true }
  h.rt.save = async (...args) => {
    if (state.fail) {
      state.fail = false
      throw new Error('simulated disk write failure')
    }
    return orig(...args)
  }
  return {
    restore: () => { h.rt.save = orig },
    state,
  }
}

test('accept then card-save failure rolls back the committed Bot delta exactly (no partial decision)', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  const card = h.allProposals('b1')[0]
  const [a, b] = card.accessItems
  const before = {
    selected: [...h.rt.botOf('b1').dshAccess.selected],
    revision: h.rt.botOf('b1').dshAccessRevision ?? 0,
    records: structuredClone(h.rt.botOf('b1').grantRecords ?? []),
    status: card.status,
    version: card.version,
    itemStates: card.accessItems.map(item => item.state),
  }
  // Fail the card settlement save (the save inside answerProposal after updateBotUnlocked).
  const sv = failNextSave(h)
  try {
    const res = await h.answer(card.id, true, { version: 1, items: [a.id] })
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.match(JSON.stringify(res), /simulated disk write failure/)
  } finally {
    sv.restore()
  }
  // Bot access, revision and records are back to the pre-decision state: no leftover grant.
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, before.selected)
  assert.equal(h.rt.botOf('b1').dshAccessRevision ?? 0, before.revision)
  assert.deepEqual(h.rt.botOf('b1').grantRecords ?? [], before.records)
  // Card is still pending at the same version, items unchanged, nothing persisted.
  assert.equal(card.status, before.status)
  assert.equal(card.version, before.version)
  assert.deepEqual(card.accessItems.map(item => item.state), before.itemStates)
  const persisted = h.persisted()
  assert.deepEqual(persisted.bots.b1.dshAccess.selected ?? [], before.selected)
  assert.equal(persisted.bots.b1.dshAccessRevision ?? 0, before.revision)
  // Retry with the same version now succeeds and applies exactly once.
  const retry = await h.answer(card.id, true, { version: 1, items: [a.id] })
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  assert.equal(retry.value.proposal.status, 'partially_approved')
})

test('first save succeeds and second (card settlement) save fails: rolls back Bot selected and grantRecords', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  const card = h.allProposals('b1')[0]
  const [a] = card.accessItems
  const beforeSelected = [...h.rt.botOf('b1').dshAccess.selected]
  const beforeRecords = structuredClone(h.rt.botOf('b1').grantRecords ?? [])
  const orig = h.rt.save
  let saveCalls = 0
  h.rt.save = async (...args) => {
    saveCalls += 1
    if (saveCalls === 2) throw new Error('card settlement save failure')
    return orig(...args)
  }
  try {
    const res = await h.answer(card.id, true, { version: 1, items: [a.id] })
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.match(JSON.stringify(res), /card settlement save failure/)
  } finally {
    h.rt.save = orig
  }
  assert.ok(saveCalls >= 2, `expected at least 2 saves (got ${saveCalls})`)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, beforeSelected)
  assert.deepEqual(h.rt.botOf('b1').grantRecords ?? [], beforeRecords)
  assert.equal(card.status, 'pending')
  assert.equal(card.accessItems[0].state, 'pending')
  const persisted = h.persisted()
  assert.deepEqual(persisted.bots.b1.dshAccess.selected ?? [], beforeSelected)
  assert.deepEqual(persisted.bots.b1.grantRecords ?? [], beforeRecords)
})

test('accept rollback keeps earlier approved items and only reverts the IDs this decision added', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  const card = h.allProposals('b1')[0]
  const [a, b] = card.accessItems
  const first = await h.answer(card.id, true, { version: 1, items: [a.id] })
  assert.equal(first.ok, true)
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  const revAfterFirst = h.rt.botOf('b1').dshAccessRevision
  // Fail the settlement save of the second decision.
  const sv = failNextSave(h)
  try {
    const res = await h.answer(card.id, true, { version: first.value.proposal.version, items: [b.id] })
    assert.equal(res.ok, false)
  } finally {
    sv.restore()
  }
  // The first approval stays; the second item was reverted and stays pending on the card.
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
  assert.equal(h.rt.botOf('b1').dshAccessRevision >= revAfterFirst, true)
  assert.equal(card.status, 'partially_approved')
  assert.equal(card.version, first.value.proposal.version)
  assert.equal(card.accessItems.find(item => item.id === a.id).state, 'approved')
  assert.equal(card.accessItems.find(item => item.id === b.id).state, 'pending')
  // Retry approves the second item only.
  const retry = await h.answer(card.id, true, { version: card.version, items: [b.id] })
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  assert.equal(retry.value.proposal.status, 'approved')
})

test('reject and reopen save failures restore the card exactly (no partial settle)', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  const item = card.accessItems[0]
  // Reject save fails: card stays pending at version 1, item stays pending.
  const sv1 = failNextSave(h)
  try {
    const res = await h.answer(card.id, false, { version: 1, items: [item.id] })
    assert.equal(res.ok, false)
  } finally {
    sv1.restore()
  }
  assert.equal(card.status, 'pending')
  assert.equal(card.version, 1)
  assert.equal(card.accessItems[0].state, 'pending')
  assert.equal(card.settledAt, undefined)
  // Reject succeeds now.
  const rejected = await h.answer(card.id, false, { version: 1, items: [item.id] })
  assert.equal(rejected.ok, true, JSON.stringify(rejected))
  assert.equal(rejected.value.proposal.status, 'rejected')
  assert.equal(card.accessItems[0].state, 'rejected')
  const settledVersion = card.version
  // Reopen save fails: the card stays rejected at the same version and items stay rejected.
  const sv2 = failNextSave(h)
  try {
    const reopened = await h.reopen(card.id, settledVersion)
    assert.equal(reopened.ok, false)
  } finally {
    sv2.restore()
  }
  assert.equal(card.status, 'rejected')
  assert.equal(card.version, settledVersion)
  assert.equal(card.accessItems[0].state, 'rejected')
  assert.ok(card.settledAt !== undefined)
  // Reopen retry works and reopens the rejected item.
  const reopened = await h.reopen(card.id, settledVersion)
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  assert.equal(reopened.value.proposal.status, 'pending')
  assert.equal(reopened.value.proposal.accessItems[0].state, 'pending')
})

test('failed lazy-expiry persistence leaves the card pending in memory and retry behaves consistently', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  card.expiresAt = Date.now() - 1
  // Answering an expired card persists the expiry first; if that save fails the card
  // must not be left as a half-expired in-memory state and the request fails without grant.
  const sv = failNextSave(h)
  try {
    const res = await h.answer(card.id, true, { version: 1 })
    assert.equal(res.ok, false)
  } finally {
    sv.restore()
  }
  assert.equal(card.status, 'pending')
  assert.equal(card.accessItems[0].state, 'pending')
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // The card is still expired by time: the next answer persists the expiry and refuses.
  const res2 = await h.answer(card.id, true, { version: 1 })
  assert.equal(res2.ok, false)
  assert.match(JSON.stringify(res2), /bot\/expired/)
  assert.equal(card.status, 'expired')
  assert.equal(card.accessItems[0].state, 'expired')
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // Reopen afterwards works.
  const reopened = await h.reopen(card.id, card.version)
  assert.equal(reopened.ok, true, JSON.stringify(reopened))
  assert.equal(card.status, 'pending')
})

test('propose save failure leaves no card, no merge and no cancel behind', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const first = h.allProposals('b1')[0]
  // Merging a new item into the existing card: the save fails -> the added item is rolled back.
  const sv = failNextSave(h)
  try {
    const res = await h.execTool({ reason: 'more', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'] } } }, { sessionId: 'b1', callId: 'c2' })
    assert.match(res, /Could not propose|failed/i)
  } finally {
    sv.restore()
  }
  assert.equal(first.accessItems.length, 1)
  assert.equal(first.version, 1)
  assert.equal(first.status, 'pending')
  // A brand-new card from another session: save fails -> no card, no lingering state.
  const sv2 = failNextSave(h)
  try {
    const res = await h.execTool({ reason: 'other', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] } } }, { sessionId: 'b2', callId: 'c3' })
    assert.match(res, /Could not propose|failed/i)
  } finally {
    sv2.restore()
  }
  assert.equal((h.rt.state.configProposals.b2 ?? []).length, 0)
  // Retry works.
  const res = await h.execTool({ reason: 'other', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] } } }, { sessionId: 'b2', callId: 'c3' })
  assert.match(res, /awaiting user approval/i)
  assert.equal((h.rt.state.configProposals.b2 ?? []).length, 1)
})

test('stale-revision card re-proposal save failure keeps the old card pending (not left cancelled)', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'])
  const old = h.allProposals('b1')[0]
  // Approve/select then revoke another cap so the revision bumps: the old card is now stale.
  await h.rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: ['dsh:tool:asset_catalog'] }, dshAccessExpectedRevision: 0 })
  await h.rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] }, dshAccessExpectedRevision: 1 })
  assert.equal(h.rt.botOf('b1').dshAccessRevision, 2)
  assert.equal(old.revision, 0)
  const sv = failNextSave(h)
  try {
    const res = await h.execTool({ reason: 'new', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } } }, { sessionId: 'b1', callId: 'c2' })
    assert.match(res, /Could not propose|failed/i)
  } finally {
    sv.restore()
  }
  // The old card is still pending at its original version (not cancelled, not duplicated).
  assert.equal(old.status, 'pending')
  assert.equal(old.version, 1)
  assert.equal(h.allProposals('b1').length, 1)
  // Next attempt cancels the stale card and creates the fresh one.
  const ok = await h.execTool({ reason: 'new', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } } }, { sessionId: 'b1', callId: 'c2' })
  assert.match(ok, /awaiting user approval/i)
  assert.equal(old.status, 'cancelled')
  const fresh = h.allProposals('b1').find(card => card.status === 'pending')
  assert.ok(fresh && fresh.id !== old.id)
})

test('answer while expiry-persist fails leaves every pending card un-expired and grants nothing', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  // A second card for another Bot + another card for the same Bot from a second session.
  await h.execTool({ reason: 'need search', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] } } }, { sessionId: 'b2', callId: 'c2' })
  const other = h.allProposals('b2')[0]
  await h.rt.chatOwners.set('b1s2', 'b1')
  await h.execTool({ reason: 'need search', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_search'] } } }, { sessionId: 'b1s2', callId: 'c3' })
  const sibling = h.allProposals('b1').find(c => c.status === 'pending' && c.id !== card.id)
  assert.ok(other && sibling)
  // Expire every pending card lazily in memory (no write yet).
  for (const c of [card, other, sibling]) c.expiresAt = Date.now() - 1
  // Answering card persists lazy expiry for all expired cards; fail that save.
  const sv = failNextSave(h)
  try {
    const res = await h.answer(card.id, true, { version: 1 })
    assert.equal(res.ok, false, JSON.stringify(res))
  } finally {
    sv.restore()
  }
  // All cards are back to pending/pending (no half-expired in-memory state) and nothing granted.
  for (const c of [card, other, sibling]) {
    assert.equal(c.status, 'pending')
    assert.equal(c.accessItems[0].state, 'pending')
    assert.equal(c.version, 1)
    assert.equal(c.settledAt, undefined)
  }
  assert.deepEqual(h.rt.botOf('b1').dshAccess.selected, [])
  // Retry succeeds in persisting expiry and refuses with bot/expired.
  const res2 = await h.answer(card.id, true, { version: 1 })
  assert.equal(res2.ok, false)
  assert.match(JSON.stringify(res2), /bot\/expired/)
  assert.equal(card.status, 'expired')
  assert.equal(other.status, 'expired')
  assert.equal(sibling.status, 'expired')
  for (const c of [card, other, sibling]) assert.equal(h.persisted().configProposals[c.ownerBotId].find(x => x.id === c.id).status, 'expired')
})

test('expireAccessCardsPersisted returns true when nothing is expired and restores on failure', async (t) => {
  const h = makeApprovalHarness(t)
  await h.rt.load()
  await propose(h, ['dsh:tool:asset_catalog'])
  const card = h.allProposals('b1')[0]
  assert.equal(await expirePersisted(h.rt), true)
  assert.equal(card.status, 'pending')
  card.expiresAt = Date.now() - 1
  const before = permissionApprovalInternals.snapshotProposal(card)
  const sv = failNextSave(h)
  try {
    await assert.rejects(() => expirePersisted(h.rt), /simulated disk write failure/)
  } finally {
    sv.restore()
  }
  // In-memory card matches the pre-expiry snapshot exactly; a direct restore gives the same state.
  assert.equal(card.status, 'pending')
  assert.equal(card.accessItems[0].state, 'pending')
  assert.equal(card.version, before.version)
  const copy = permissionApprovalInternals.snapshotProposal(card)
  assert.deepEqual(copy.accessItems.map(i => i.state), before.accessItems.map(i => i.state))
  assert.equal(await expirePersisted(h.rt), true)
  assert.equal(card.status, 'expired')
})
