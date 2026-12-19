import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assembleTeamActions,
  clearFailedSends,
  createDraftFiles,
  createNavigationActions,
  createTeamPull,
  createTeamStore,
  diffLiveRosterFields,
  hasPendingFailedAttachments,
  indexRoster,
  partForRoster,
  pendingFailedByChat,
  persistPrefs,
  pruneRemovedChatDrafts,
  seenKeyOf,
  SETTINGS_PANEL_IDS,
  teamActions,
} from '../src/client/team-core/index.js'
import { sectionFoldWrites } from '../src/client/team-actions.js'
import { readRescuedForChat } from '../src/client/question-draft.js'
import { legacyKeys, STORAGE } from '../src/client/storage.js'

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: k => { map.delete(k) },
  }
}

test('the removed team default Agent preset is not cached before the first roster pull', () => {
  const storage = makeStorage()
  persistPrefs({ defaultBotPreset: 'research' }, storage)
  assert.equal(createTeamStore({ storage }).roster.getSnapshot().prefs.defaultBotPreset, undefined)
  persistPrefs({}, storage)
  assert.equal(createTeamStore({ storage }).roster.getSnapshot().prefs.defaultBotPreset, undefined)
})

test('team-core roster helpers resolve multi-part bots, rooms, and seenKey consistently', () => {
  const indexed = indexRoster({
    revision: 2,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p2'] }],
    rooms: [{ id: 'room-1', sessionId: 'room-1-p2', ownParts: ['room-1', 'room-1-p2'] }],
    agents: [{ id: 'agent-1', sessions: ['cs-1'] }],
  })
  assert.equal(partForRoster(indexed, 'bot-a'), 'bot-a-p2')
  assert.equal(partForRoster(indexed, 'bot-a-p2'), 'bot-a-p2')
  assert.equal(partForRoster(indexed, 'room-1'), 'room-1-p2')
  assert.equal(partForRoster(indexed, 'room-1-p2'), 'room-1-p2')
  assert.equal(partForRoster(indexed, 'unknown'), 'unknown')
  // Group room segments resolve to the stable room id for visit tracking.
  assert.equal(seenKeyOf(indexed, 'bot-a-p2'), 'bot-a')
  assert.equal(seenKeyOf(indexed, 'room-1-p2'), 'room-1')
})

test('team-core pull serializes out-of-order replies, short-circuits unchanged liveKey, and notifies removed chats', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const removedLog = []
  const hydratedLog = []
  const foldWrites = sectionFoldWrites()

  const p1 = Promise.withResolvers()
  const p2 = Promise.withResolvers()
  let callCount = 0
  const call = async (endpoint) => {
    if (endpoint !== 'state') return {}
    callCount += 1
    if (callCount === 1) return p1.promise
    if (callCount === 2) return p2.promise
    if (callCount === 3) {
      return { revision: 2, unchanged: true, liveKey: 'lk-2b', botTails: { 'bot-a': { lastAt: 100, preview: 'Saved reply' } } }
    }
    if (callCount === 4) return { revision: 2, unchanged: true, liveKey: 'lk-2b' }
    return {
      revision: 3,
      modelsKey: 'm1',
      liveKey: 'lk-3',
      bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
      agents: [],
      sections: [],
      prefs: { theme: 'ember' },
    }
  }
  const { pull } = createTeamPull({
    call,
    store,
    foldWrites,
    storage,
    onChatsRemoved: gone => removedLog.push(gone),
    onHydrated: indexed => hydratedLog.push(indexed.revision),
  })

  const first = pull()
  const second = pull()
  p2.resolve({
    revision: 2,
    modelsKey: 'm1',
    liveKey: 'lk-2',
    bots: [
      { id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] },
      { id: 'bot-b', sessionId: 'bot-b', parts: ['bot-b'] },
    ],
    rooms: [],
    agents: [],
    sections: [],
    connectors: [{ id: 'c1' }],
    prefs: { theme: 'deepseek' },
  })
  assert.equal(await second, true)
  p1.resolve({ revision: 1, modelsKey: 'm1', liveKey: 'lk-1', bots: [], rooms: [] })
  assert.equal(await first, false)
  assert.equal(store.roster.getSnapshot().revision, 2)

  // A cold tail can arrive after the roster without a state revision change.
  assert.equal(await pull(), true)
  assert.deepEqual(store.roster.getSnapshot().botTails, { 'bot-a': { lastAt: 100, preview: 'Saved reply' } })

  // Same liveKey + unchanged revision returns false without touching roster.
  const beforeSnap = store.roster.getSnapshot()
  assert.equal(await pull(), false)
  assert.equal(store.roster.getSnapshot(), beforeSnap)

  // Revision 3 removes bot-b and persists prefs.
  assert.equal(await pull(), true)
  assert.deepEqual(removedLog, [['bot-b']])
  assert.deepEqual(hydratedLog, [2, 3])
  assert.equal(JSON.parse(storage.getItem('dk-dsh-bots:ds-bot:prefs')).theme, 'ember')

  // diffLiveRosterFields detects boolean, nullable, and JSON live fields including speech and memoryReviews.
  const diff = diffLiveRosterFields(
    { readOnly: 'locked', speech: true, memoryReviews: { 'bot-a': { status: 'pending' } } },
    { readOnly: null, speech: false, memoryReviews: {} },
  )
  assert.deepEqual(diff, {
    readOnly: 'locked',
    speech: true,
    memoryReviews: { 'bot-a': { status: 'pending' } },
  })
})



test('team-core drafts manage draft files, failed-send reload guard, and removed chat pruning', () => {
  clearFailedSends()
  const pool = createDraftFiles()
  const img = { name: 'shot.png', size: 12, type: 'image/png' }
  const doc = { name: 'notes.txt', size: 4, type: 'text/plain' }
  const ids = pool.restoreDraftFiles('bot-a', [img, { kind: 'file', file: doc }, null, {}])
  assert.equal(ids.length, 2)
  assert.deepEqual(pool.draftFiles(ids), [
    { kind: 'image', file: img },
    { kind: 'file', file: doc },
  ])
  pool.pruneBySessions(sid => sid !== 'bot-a')
  assert.deepEqual(pool.draftFiles(ids), [])

  const storage = makeStorage({ 'dk-dsh-bots:ds-bot:drafts': JSON.stringify({ 'bot-a': 'hello', 'bot-b': 'keep' }) })
  const prunedChats = []
  const questionDrafts = { pruneChats: chats => prunedChats.push(...chats) }
  pendingFailedByChat.set('bot-a', [{ text: 'failed', items: [{ previewUrl: 'blob:a' }] }])
  assert.equal(hasPendingFailedAttachments(), true)
  pruneRemovedChatDrafts(['bot-a'], questionDrafts, { storage })
  assert.deepEqual(prunedChats, ['bot-a'])
  assert.equal(hasPendingFailedAttachments(), false)
  assert.deepEqual(JSON.parse(storage.getItem('dk-dsh-bots:ds-bot:drafts')), { 'bot-b': 'keep' })
})

test('team-core navigation actions serialize recoverOpening and landOn across async pulls', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p1', parts: ['bot-a-p1'] }],
    rooms: [],
  }))
  const landed = []
  const recovered = []
  const retried = []
  const pullDeferred = Promise.withResolvers()
  const nav = createNavigationActions({
    call: async (name) => {
      if (name === 'recover-session') {
        store.roster.set(indexRoster({
          revision: 2,
          bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a-p1', 'bot-a-p2'] }],
          rooms: [],
        }))
      }
      return {}
    },
    after: p => p,
    pull: async () => {
      await pullDeferred.promise
      store.roster.set(indexRoster({
        revision: 3,
        bots: [{ id: 'bot-a', sessionId: 'bot-a-p3', parts: ['bot-a-p1', 'bot-a-p2', 'bot-a-p3'] }],
        rooms: [],
      }))
    },
    store,
    onRetry: target => retried.push(target),
    onRecovered: sid => recovered.push(sid),
    onLand: target => landed.push(target),
  })

  nav.actions.retryOpening('bot-a-p1')
  assert.deepEqual(retried, ['bot-a-p1'])

  await nav.actions.recoverOpening('bot-a')
  assert.deepEqual(recovered, ['bot-a-p2'])

  // Stale expectedSeq does not land.
  nav.actions.landOn('bot-a', null, nav.actions.navSeq() - 1)
  assert.deepEqual(landed, [])

  // Async landOn waits for pull, then lands on the new part unless superseded.
  const pendingLand = nav.actions.landOn('bot-a', { kind: 'bot', botId: 'bot-a', sessionId: 'bot-a-p2' })
  pullDeferred.resolve()
  await pendingLand
  assert.deepEqual(landed, ['bot-a-p3'])
})


test('team-core assembleTeamActions orchestrates openChanges, steerQueued, openSession, and host hooks uniformly', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p2'] }],
    rooms: [],
    agents: [{ id: 'agent-1', sessions: ['cs-1'] }],
  }))
  const openedTeam = []
  const openedAgent = []
  const openedChanges = []
  let closedPanelCount = 0
  let fallbackSteerCalls = 0
  const nav = createNavigationActions({
    call: async () => ({}),
    after: p => p,
    pull: async () => false,
    store,
    onRetry: () => {},
    onRecovered: () => {},
    onLand: () => {},
  })
  const actions = assembleTeamActions({
    call: async (endpoint, body) => {
      if (endpoint === 'changes-check') return body.seq === 5
      if (endpoint === 'bot-steer-queue') return body.ids.includes('q-fallback') ? { fallback: true } : { ok: true }
      return {}
    },
    after: p => p,
    store,
    foldWrites: sectionFoldWrites(),
    panelFolded: () => false,
    nav,
    host: {
      afterClosePanel: () => { closedPanelCount += 1 },
      openChanges: changes => openedChanges.push(changes),
      isAgentSession: id => id === 'cs-1',
      openTeamSession: args => openedTeam.push(args),
      openAgentSession: sid => openedAgent.push(sid),
      steerQueued: async (sid, { tryBotBatch }) => {
        const res = await tryBotBatch(sid === 'bot-a-p2' ? ['q-fallback'] : ['q-1'])
        if (res === 'fallback') fallbackSteerCalls += 1
      },
    },
  })

  // openSession routes agent sessions to openAgentSession and bots to openTeamSession with partFor resolution.
  actions.openSession('cs-1')
  assert.deepEqual(openedAgent, ['cs-1'])
  actions.openSession('bot-a')
  assert.equal(openedTeam.length, 1)
  assert.equal(openedTeam[0].target, 'bot-a-p2')

  // openChanges checks availability via host and notices when unavailable.
  await actions.openChanges({ sessionId: 'bot-a-p2', seq: 5, turn: 1 })
  assert.equal(openedChanges.length, 1)
  await actions.openChanges({ sessionId: 'bot-a-p2', seq: 99, turn: 1 })
  assert.equal(openedChanges.length, 1)
  assert.ok(store.ui.getSnapshot().toast?.text)

  // steerQueued delegates bot batch and falls back when host signals fallback: true.
  await actions.steerQueued('bot-a-p2')
  assert.equal(fallbackSteerCalls, 1)

  // closePanel triggers host cleanup hook; defaults for holdSettingsLook & SETTINGS_PANEL_IDS work.
  actions.closePanel()
  assert.equal(closedPanelCount, 1)
  assert.equal(typeof actions.holdSettingsLook(), 'function')
  assert.equal(SETTINGS_PANEL_IDS.has('models'), true)
})

test('team-core pull preserves question drafts for rescue when session recovery replaces a surviving Bot part', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const removedLog = []
  store.roster.subscribe(() => {
    store.questionDrafts.reconcileRoster(store.roster.getSnapshot())
  })
  let step = 0
  const { pull } = createTeamPull({
    call: async () => {
      step += 1
      if (step === 1) {
        return {
          revision: 1,
          modelsKey: 'm1',
          liveKey: 'lk-1',
          bots: [{
            id: 'bot-a',
            sessionId: 'bot-a-p2',
            parts: ['bot-a', 'bot-a-p2'],
          }],
          questions: { 'bot-a-p2': { id: 'q1', question: 'Confirm?' } },
          rooms: [],
          agents: [],
        }
      }
      if (step === 2) {
        // Session recovery drops missing part bot-a-p2 and creates bot-a-p3 on surviving bot-a.
        return {
          revision: 2,
          modelsKey: 'm1',
          liveKey: 'lk-2',
          bots: [{
            id: 'bot-a',
            sessionId: 'bot-a-p3',
            parts: ['bot-a', 'bot-a-p3'],
          }],
          questions: {},
          rooms: [],
          agents: [],
        }
      }
      // Deleting bot-a removes both its stable id and its remaining parts.
      return {
        revision: 3,
        modelsKey: 'm1',
        liveKey: 'lk-3',
        bots: [],
        questions: {},
        rooms: [],
        agents: [],
      }
    },
    store,
    storage,
    onChatsRemoved: (gone) => {
      removedLog.push(gone)
      store.questionDrafts.pruneChats(gone)
    },
  })

  await pull()
  store.questionDrafts.noteDraft({
    kind: 'ask_user',
    id: 'q1',
    sessionId: 'bot-a-p2',
    chatId: 'bot-a',
    text: 'my unsent custom answer',
  })

  await pull()
  assert.deepEqual(removedLog, [])
  assert.equal(readRescuedForChat(store.questionDrafts.rescued.getSnapshot(), 'bot-a', 'bot-a-p3'), 'my unsent custom answer')

  await pull()
  assert.deepEqual(removedLog.length, 1)
  assert.equal(removedLog[0].includes('bot-a'), true)
  assert.equal(removedLog[0].includes('bot-a-p3'), true)
})

test('team-core pull does not drop live roster fields on overlapping pulls while avatar hydration is pending', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const slowHydrate = Promise.withResolvers()
  let hydrateCount = 0
  const avatarRefs = {
    hydrate: async (state) => {
      hydrateCount += 1
      if (hydrateCount === 1) return { state, incomplete: true }
      if (hydrateCount === 2) {
        await slowHydrate.promise
        return { state, incomplete: false }
      }
      return { state, incomplete: false }
    },
    clear: () => {},
  }
  let callNum = 0
  const { pull } = createTeamPull({
    call: async () => {
      callNum += 1
      if (callNum === 1) {
        return {
          revision: 1,
          modelsKey: 'm1',
          liveKey: 'lk-1',
          readOnly: null,
          inbox: null,
          bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
          rooms: [],
          agents: [],
        }
      }
      return {
        revision: 1,
        modelsKey: 'm1',
        liveKey: 'lk-2',
        readOnly: 'locked',
        inbox: { unread: 2 },
        bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
        rooms: [],
        agents: [],
      }
    },
    store,
    storage,
    avatarRefs,
  })

  // Initial pull leaves avatarIncomplete = true at revision 1, liveKey lk-1.
  await pull()
  assert.equal(store.roster.getSnapshot().readOnly, null)

  // Pull #1 receives liveKey lk-2 and stalls inside avatarRefs.hydrate().
  const p1 = pull()
  await new Promise(resolve => setImmediate(resolve))
  // Pull #2 starts concurrently, hydrates immediately with sameState && !avatarsChanged.
  const p2 = pull()
  await p2
  slowHydrate.resolve()
  await p1

  // Live roster fields MUST be applied (never skipped due to premature liveKey advance).
  assert.equal(store.roster.getSnapshot().readOnly, 'locked')
  assert.deepEqual(store.roster.getSnapshot().inbox, { unread: 2 })
})

test('team-core store uses injected storage for migration, sharedMap writes, storage sync events, and pagehide visits', () => {
  const legacyUnreadKey = legacyKeys(STORAGE.unread)[0]
  const storage = makeStorage({
    [legacyUnreadKey]: JSON.stringify({ 'bot-legacy': true }),
  })
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p2'] }],
    rooms: [],
  }))

  // Legacy key migrated inside injected storage and read into ui.unread.
  assert.equal(store.ui.getSnapshot().unread['bot-legacy'], true)
  assert.equal(storage.getItem(legacyUnreadKey), null)

  // Writes go to injected storage.
  store.writeUnread('bot-a', true)
  assert.equal(JSON.parse(storage.getItem('dk-dsh-bots:ds-bot:unread'))['bot-a'], true)
  store.toggleReaction('msg-1', 0, '👍')
  assert.deepEqual(JSON.parse(storage.getItem('dk-dsh-bots:ds-bot:reactions'))['msg-1']['0'], ['👍'])

  // attachWindowListeners syncs unread, reactions, seen, rescuedDrafts and records visits on pagehide.
  const listeners = new Map()
  const fakeWin = {
    addEventListener: (type, fn) => { listeners.set(type, fn) },
    removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type) },
  }
  const detach = store.attachWindowListeners(fakeWin)
  try {
    store.beginVisit('bot-a-p2')
    listeners.get('pagehide')()
    const seenAfterHide = JSON.parse(storage.getItem('dk-dsh-bots:ds-bot:seen'))
    assert.equal(typeof seenAfterHide['bot-a'], 'number')

    // Simulate another window updating unread, reactions, seen, and rescuedDrafts.
    storage.setItem('dk-dsh-bots:ds-bot:unread', JSON.stringify({ 'bot-other': true }))
    listeners.get('storage')({ key: 'dk-dsh-bots:ds-bot:unread', storageArea: storage })
    assert.deepEqual(store.ui.getSnapshot().unread, { 'bot-other': true })

    storage.setItem('dk-dsh-bots:ds-bot:reactions', JSON.stringify({ 'msg-2': { 0: ['🔥'] } }))
    listeners.get('storage')({ key: 'dk-dsh-bots:ds-bot:reactions', storageArea: storage })
    assert.deepEqual(store.ui.getSnapshot().reactions, { 'msg-2': { 0: ['🔥'] } })

    const futureSeen = Date.now() + 60_000
    storage.setItem('dk-dsh-bots:ds-bot:seen', JSON.stringify({ 'bot-a': futureSeen }))
    listeners.get('storage')({ key: 'dk-dsh-bots:ds-bot:seen', storageArea: storage })
    store.beginVisit('bot-a-p2')
    assert.equal(store.ui.getSnapshot().visits['bot-a-p2']?.seen, futureSeen)

    storage.setItem('dk-dsh-bots:ds-bot:rescued-drafts', JSON.stringify({ 'bot-a': 'rescued from tab 2' }))
    listeners.get('storage')({ key: 'dk-dsh-bots:ds-bot:rescued-drafts', storageArea: storage })
    assert.equal(readRescuedForChat(store.questionDrafts.rescued.getSnapshot(), 'bot-a', 'bot-a-p2'), 'rescued from tab 2')
  } finally {
    detach()
  }
  assert.equal(listeners.size, 0)
})




test('team-core navigation landOn always returns a Promise even on early exit', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
    rooms: [],
  }))
  const nav = createNavigationActions({
    call: async () => ({}),
    after: p => p,
    pull: async () => false,
    store,
    onRetry: () => {},
    onRecovered: () => {},
    onLand: () => {},
  })
  const earlyMismatch = nav.actions.landOn('bot-a', null, 999)
  assert.equal(typeof earlyMismatch?.then, 'function', 'landOn must return a Promise on expectedSeq mismatch')
  await earlyMismatch
  const fastLand = nav.actions.landOn('bot-a', null)
  assert.equal(typeof fastLand?.then, 'function', 'landOn must return a Promise on direct land')
  await fastLand
})

test('team-core assembleTeamActions rejects extra keys colliding with shared actions and forwards openSession message', () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
    rooms: [],
  }))
  const call = async () => ({})
  const after = p => p
  const nav = createNavigationActions({
    call,
    after,
    pull: async () => false,
    store,
    onRetry: () => {},
    onRecovered: () => {},
    onLand: () => {},
  })
  const baseArgs = { call, after, store, foldWrites: sectionFoldWrites(), panelFolded: () => false, nav }

  assert.throws(
    () => assembleTeamActions({ ...baseArgs, extra: { openSettings: () => {} } }),
    /openSettings/,
    'assembleTeamActions must throw when extra collides with a shared action key',
  )
  assert.throws(
    () => assembleTeamActions({ ...baseArgs, extra: { toggleDetails: () => {} } }),
    /toggleDetails/,
    'assembleTeamActions must throw when extra collides with an assembled shared action key',
  )

  let seenMessage = null
  const actions = assembleTeamActions({
    ...baseArgs,
    host: { openTeamSession: ({ message }) => { seenMessage = message } },
    extra: { hostOnlyHelper: () => 'ok' },
  })
  assert.equal(actions.hostOnlyHelper(), 'ok')
  const jump = { seq: 5, text: 'hello' }
  actions.openSession('bot-a', jump)
  assert.deepEqual(seenMessage, jump)
})

test('team-core actions stageImage and stageFile forward optional AbortSignal to call', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const calls = []
  const actions = teamActions({
    call: async (endpoint, payload, signal) => {
      calls.push({ endpoint, payload, signal })
      return { id: `${endpoint}-1` }
    },
    after: p => p,
    partFor: store.partFor,
    roster: store.roster,
    ui: store.ui,
    live: store.live,
    cards: store.cards,
    heldCards: store.heldCards,
    turnClock: store.turnClock,
  })
  const imgController = new AbortController()
  const fileController = new AbortController()

  assert.deepEqual(
    await actions.stageImage('image/png', 'AQID', 'shot.png', imgController.signal),
    { id: 'stage-image-1' },
  )
  assert.deepEqual(
    await actions.stageFile('notes.txt', 'aGk=', 'text/plain', fileController.signal),
    { id: 'stage-file-1' },
  )
  await actions.stageImage('image/jpeg', 'BAUG')

  assert.deepEqual(calls[0], {
    endpoint: 'stage-image',
    payload: { mediaType: 'image/png', data: 'AQID', name: 'shot.png' },
    signal: imgController.signal,
  })
  assert.deepEqual(calls[1], {
    endpoint: 'stage-file',
    payload: { name: 'notes.txt', data: 'aGk=', mediaType: 'text/plain' },
    signal: fileController.signal,
  })
  assert.deepEqual(calls[2], {
    endpoint: 'stage-image',
    payload: { mediaType: 'image/jpeg', data: 'BAUG' },
    signal: undefined,
  })
})

test('team-core sends include a request ID and retry an unconfirmed Web send with the returned ID', async () => {
  const calls = []
  const actions = teamActions({
    call: async (endpoint, payload) => {
      assert.equal(endpoint, 'send')
      calls.push(payload)
      if (calls.length === 1) {
        throw Object.assign(new Error('Not stored yet'), { code: 'bot/unavailable', details: { requestId: 'host-id' } })
      }
      return true
    },
    after: p => p,
    partFor: id => `${id}-part`,
  })
  assert.equal(await actions.send('bot-a', 'hello'), true)
  assert.ok(calls[0].requestId)
  assert.equal(calls[0].fresh, true)
  const { fresh: _firstFresh, ...firstWithoutFresh } = calls[0]
  assert.deepEqual(calls[1], { ...firstWithoutFresh, requestId: 'host-id' })
  assert.equal(calls[1].fresh, undefined)
  assert.equal(await actions.send('bot-a', 'hello'), true)
  assert.notEqual(calls[2].requestId, calls[0].requestId)
  assert.equal(calls[2].fresh, true)
  assert.equal(await actions.send('bot-a', 'hello', { requestId: 'explicit-id' }), true)
  assert.equal(calls[3].requestId, 'explicit-id')
  assert.equal(calls[3].fresh, undefined)
})

test('team-core send resolves on host confirmation without waiting on a slow background pull', async () => {
  let pullCalls = 0
  let resolvePull
  let failSend = false
  const actions = teamActions({
    call: async (endpoint) => {
      assert.equal(endpoint, 'send')
      if (failSend) throw new Error('offline')
      return true
    },
    after: (p) => p.then(async (value) => {
      pullCalls += 1
      await new Promise((resolve) => { resolvePull = resolve })
      return value
    }),
    partFor: id => id,
  })
  const result = await actions.send('bot-a', 'hello')
  assert.equal(result, true)
  assert.equal(pullCalls, 1)
  resolvePull()

  failSend = true
  await assert.rejects(() => actions.send('bot-a', 'hello'), /offline/)
  assert.equal(pullCalls, 1)
})
