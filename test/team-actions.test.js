import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSource } from '../src/client/sources.js'
import { sectionFoldWrites, teamActions } from '../src/client/team-actions.js'

// The requests the actions send, and how many of them read the team again after.
function bench() {
  const sent = []
  let pulls = 0
  const call = async (name, body) => { sent.push([name, body]); return { ok: name } }
  const after = promise => promise.then((value) => { pulls++; return value })
  const ui = createSource({ settings: null, menu: 'open', palette: null, newChat: null })
  const actions = teamActions({ call, after, partFor: id => id, roster: createSource({}), ui })
  return { actions, sent, ui, pulls: () => pulls }
}

test('rapid section folds save in order, keeping the latest intent visible until it settles', async () => {
  const roster = createSource({ sections: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }], revision: 1 })
  const ui = createSource({})
  const writes = [Promise.withResolvers(), Promise.withResolvers()]
  const sent = []
  const foldWrites = sectionFoldWrites()
  const actions = teamActions({
    roster, ui,
    call: (name, body) => { sent.push([name, body]); return writes[sent.length - 1].promise },
    after: () => assert.fail('folding should not pull the roster again'),
    foldWrites,
  })
  const first = actions.saveSection({ id: 'one', collapsed: true })
  const second = actions.saveSection({ id: 'one', collapsed: false })
  assert.deepEqual(ui.getSnapshot().sectionFolds, { one: false })
  await Promise.resolve()
  assert.deepEqual(sent, [['section-save', { id: 'one', collapsed: true, withRevision: true }]])

  const latestSections = [{ id: 'one', name: 'Renamed' }, { id: 'two', name: 'Two', collapsed: true }]
  roster.set({ sections: latestSections, revision: 2 })
  writes[0].resolve({ section: { id: 'one', name: 'One', collapsed: true }, revision: 3 })
  await first
  assert.deepEqual(ui.getSnapshot().sectionFolds, { one: false })
  assert.deepEqual(sent[1], ['section-save', { id: 'one', collapsed: false, withRevision: true }])
  writes[1].reject(new Error('save failed'))
  await assert.rejects(second, /save failed/)
  assert.deepEqual(ui.getSnapshot().sectionFolds, {})
  assert.deepEqual(roster.getSnapshot(), {
    sections: [{ id: 'one', name: 'Renamed', collapsed: true }, latestSections[1]], revision: 2,
  })
  assert.deepEqual(foldWrites.reconcile(latestSections, 2), roster.getSnapshot().sections)
  assert.equal(foldWrites.reconcile(latestSections, 3), latestSections)
})

test('section edits other than a standalone fold still refresh the roster', async () => {
  const { actions, sent, pulls } = bench()
  await actions.saveSection({})
  await actions.saveSection({ id: 'one', name: 'Renamed', collapsed: true })
  await actions.saveSection({ id: 'one', color: null })
  assert.deepEqual(sent, [
    ['section-save', {}],
    ['section-save', { id: 'one', name: 'Renamed', collapsed: true }],
    ['section-save', { id: 'one', color: null }],
  ])
  assert.equal(pulls(), 3)
})

test('Bots refresh the DSH catalog without exposing provider management', async () => {
  const { actions, sent, pulls } = bench()
  for (const key of ['providers', 'setProviderKey', 'addProvider', 'providerModels', 'testProvider', 'providerDetail', 'saveProvider', 'removeProvider']) {
    assert.equal(actions[key], undefined, key)
  }
  await actions.refreshModels()
  assert.deepEqual(sent, [['models', undefined]])
  assert.equal(pulls(), 1)
})

test('capability choices send the channel mode and refresh the roster after saving', async () => {
  const { actions, sent, pulls } = bench()
  await actions.setBotCapability('chief', 'echo', true)
  await actions.setBotCapability('chief', 'echo', true, 'catalog')
  await actions.setBotCapability('chief', 'echo', false)
  assert.deepEqual(sent, [
    ['bot-capability', { botId: 'chief', name: 'echo', attached: true, mode: 'always' }],
    ['bot-capability', { botId: 'chief', name: 'echo', attached: true, mode: 'catalog' }],
    ['bot-capability', { botId: 'chief', name: 'echo', attached: false, mode: 'always' }],
  ])
  assert.equal(pulls(), 3)
})

test('Retry after a failed turn asks the host to resume the Bot, with nothing but its id', async () => {
  const { actions, sent, pulls } = bench()
  await actions.resume('chief')
  assert.deepEqual(sent, [['resume', { botId: 'chief' }]])
  assert.equal(pulls(), 1)
})

test('openModels opens DS Bot settings on the Models page and closes the menus', () => {
  const { actions, ui } = bench()
  actions.openModels()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'models', id: null })
  assert.equal(ui.getSnapshot().menu, null)
  actions.openSettings()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'general', id: null })
})

test('the details status line asks the host for one Bot\'s current part', async () => {
  const { actions, sent, pulls } = bench()
  await actions.runStats('chief')
  assert.deepEqual(sent, [['run-stats', { botId: 'chief' }]])
  // A read: it does not pull the whole team again.
  assert.equal(pulls(), 0)
})

test('approval island stays mutually exclusive with goal panels (#1623)', () => {
  const { actions, ui } = bench()
  actions.composeGoal('r1')
  assert.equal(ui.getSnapshot().goalCompose, 'r1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
  actions.toggleApproval('r1')
  assert.equal(ui.getSnapshot().approvalOpen, 'r1')
  assert.equal(ui.getSnapshot().goalOpen, null)
  assert.equal(ui.getSnapshot().goalCompose, null)
  actions.toggleGoal('r1')
  assert.equal(ui.getSnapshot().goalOpen, 'r1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
})

test('draftInsert targets the current part through partFor', () => {
  const ui = createSource({ draft: null })
  const actions = teamActions({
    call: async () => ({}), after: promise => promise,
    partFor: id => (id === 'old-part' ? 'current-part' : id),
    roster: createSource({}), ui,
  })
  actions.draftInsert('old-part', ' revise this ')
  assert.equal(ui.getSnapshot().draft.sessionId, 'current-part')
  assert.equal(ui.getSnapshot().draft.text, ' revise this ')
})
