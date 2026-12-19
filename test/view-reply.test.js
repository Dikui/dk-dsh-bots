import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { normalizeView, VIEW_BYTE_LIMIT, viewBytes } from '../src/deep-view/core.js'
import { fakeContext } from './fake-ctx.js'

let rt

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    writer: {
      id: 'writer', name: 'Writer', role: 'Write', sessionId: 'writer-now', createdAt: 2,
      segments: [{ sessionId: 'writer-old', endedAt: 1 }],
    },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['writer'], mode: 'admin', admin: 'writer', named: true, sessions: { writer: 'writer-group' } } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const CHOICES = { type: 'options', id: 'pick', options: [{ label: 'A' }, { label: 'B' }] }
const METER = { type: 'metric', label: '进度', value: '70%' }

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const sent = []
  let flushError
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup(message) { sent.push({ sessionId, message }) } } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => { if (flushError !== undefined) throw flushError } },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  // show_view lives in the agent scope; a Bot agent appearing registers it.
  await ctx.emitAsync('agent/created', { agent: ctx.scopeAgent('writer-now') })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const show = async (sessionId, args, callId = 'call-1') => {
    let concluded = false
    const text = await rt.teamTools.find(d => d.name === 'show_view').execute(args, {
      agent: { id: sessionId }, callId, concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const team = async () => (await call('state', {})).value
  return {
    ctx, emit, show, call, team, sent,
    failFlush(error) { flushError = error },
    stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) },
  }
}

const text = value => [{ type: 'text', text: value }]

test('show_view permits display, choice and typed views in IM-origin groups', async (t) => {
  const { emit, show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })

  const group = await show('writer-group', { title: 'Pick', view: CHOICES })
  assert.equal(group.text, 'View cards only work in your own chat. In a group, ask in your message instead.')
  assert.equal(group.concluded, false)
  rt.roomHasImOrigin = () => true
  const interactiveGroup = await show('writer-group', { title: 'Pick', view: CHOICES })
  assert.match(interactiveGroup.text, /user's answer arrives/)
  assert.equal(interactiveGroup.concluded, true)
  assert.ok(rt.state.views['writer-group'])
  const typedGroup = await show('writer-group', { title: 'Details', view: { type: 'form', id: 'details', fields: [{ id: 'name', label: 'Name' }] } })
  assert.match(typedGroup.text, /user's answer arrives/)
  assert.equal(typedGroup.concluded, true)
  const multiGroup = await show('writer-group', { title: 'Several', view: { ...CHOICES, multi: true } })
  assert.match(multiGroup.text, /user's answer arrives/)
  assert.equal(multiGroup.concluded, true)
  delete rt.state.views['writer-group']
  const displayGroup = await show('writer-group', { title: 'Meter', view: METER })
  assert.equal(displayGroup.text, 'The view is on screen.')
  assert.equal(displayGroup.concluded, false)
  assert.equal(rt.state.views['writer-group'], undefined)
  assert.match(rt.roomOf('r1').log.at(-1).text, /70%/)
  const stranger = await show('outsider', { title: 'Pick', view: CHOICES })
  assert.match(stranger.text, /^Only Bots on the team can use show_view\. Use ask_user_question if it is available in this session, or ask the user in your reply\.$/)
  assert.equal(stranger.concluded, false)

  const waiting = await show('writer-now', { title: 'Meter', view: METER, await_reply: true })
  assert.equal(waiting.text, 'This view has nothing to submit; call show_view with await_reply: false.')
  assert.equal(waiting.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  // An interactive card cannot be told not to wait: refused, nothing stored.
  const skipped = await show('writer-now', { title: 'Pick', view: CHOICES, await_reply: false })
  assert.equal(skipped.text, 'This view has controls to submit, so it waits for the user\'s answer; call show_view without await_reply: false.')
  assert.equal(skipped.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  // `__proto__` is no id: the answer object would lose the value to its prototype.
  const protoCall = await show('writer-now', { title: 'Pick', view: { ...CHOICES, id: '__proto__' } })
  assert.equal(protoCall.text, 'view.id: "__proto__" cannot be an id')
  const protoField = await show('writer-now', { title: 'Ask', view: { type: 'form', id: 'ask', fields: [{ id: '__proto__', label: 'Name' }] } })
  assert.equal(protoField.text, 'view.fields[0].id: "__proto__" cannot be an id')
  assert.equal((await team()).views['writer-now'], undefined)

  const shown = await show('writer-now', { title: 'Meter', view: METER })
  assert.equal(shown.text, 'The view is on screen.')
  assert.equal(shown.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  // A question card and a view card in the same chat do not replace each other.
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  const asked = await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal(asked.text, 'The view is on screen; the user\'s answer arrives as their next message.')
  assert.equal(asked.concluded, true)
  const open = await team()
  assert.equal(open.questions['writer-now'].question, 'Which name?')
  assert.equal(open.views['writer-now'].title, 'Pick')
  assert.equal(open.views['writer-now'].callId, 'call-1')
  assert.equal(typeof open.views['writer-now'].id, 'string')
  assert.equal(typeof open.views['writer-now'].askedAt, 'number')
  assert.deepEqual(open.views['writer-now'].view, CHOICES)

  // A hidden Bot-to-Bot turn keeps both the card and its call id.
  emit('writer-now', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('writer-now', 'turn/start', { turn: 2 })
  emit('writer-now', 'user/message', { content: text('[Message from Chief]\nAsk them'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  const hidden = await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-hidden')
  assert.equal(hidden.concluded, true)
  assert.equal((await team()).views['writer-now'].callId, 'call-hidden')
  assert.equal((await team()).views['writer-now'].title, 'Pick')

  const body = JSON.stringify(METER)
  const room = VIEW_BYTE_LIMIT - viewBytes('', METER)
  const exact = await show('writer-now', { title: 'x'.repeat(room), view: METER, await_reply: false })
  assert.equal(exact.text, 'The view is on screen.')
  const over = await show('writer-now', { title: `${'x'.repeat(room)}y`, view: METER })
  assert.equal(over.text, `The view is ${viewBytes(`${'x'.repeat(room)}y`, METER)} bytes; the limit is ${VIEW_BYTE_LIMIT}.`)
  assert.equal(over.concluded, false)
  assert.equal((await team()).views['writer-now'].title, 'Pick')
  assert.ok(body.length > 0)
})

test('view-reply claims the card, refuses a stale or invalid answer, and restores the card when queueing fails', async (t) => {
  const { show, call, team, sent, failFlush, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Keep me', options: [{ label: 'Yes' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view')
  const pending = (await team()).views['writer-now']

  const stale = await call('view-reply', { sessionId: 'writer-now', viewId: 'gone', action: 'pick', values: { selected: ['A'] } })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'bot/stale')
  assert.equal(stale.error.message, 'This view is no longer open')
  assert.equal((await team()).views['writer-now'].id, pending.id)

  const invalid = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: [] } })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bot/invalid')
  assert.match(invalid.error.message, /select at least one option/)
  assert.equal((await team()).views['writer-now'].id, pending.id)
  assert.equal(sent.length, 0)

  failFlush(new Error('flush failed'))
  const failed = await call('view-reply', { sessionId: 'writer', viewId: pending.id, action: 'pick', values: { selected: ['B', 'A'] } })
  assert.equal(failed.ok, false)
  assert.match(failed.error.message, /flush failed/)
  assert.equal(sent.length, 1)
  assert.equal((await team()).views['writer-now'].id, pending.id)
  sent.length = 0

  failFlush(undefined)
  // A Bot id, and an earlier part, both mean the current part.
  const answered = await call('view-reply', { sessionId: 'writer-old', viewId: pending.id, action: 'pick', values: { selected: ['B', 'nope'] } })
  assert.equal(answered.ok, true)
  assert.equal((await team()).views['writer-now'], undefined)
  // The question card is a different store; answering the view does not claim it.
  assert.equal((await team()).questions['writer-now'].question, 'Keep me')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].sessionId, 'writer-now')
  const message = sent[0].message
  assert.equal(message.source.kind, 'user-question-reply')
  assert.equal(message.source.callId, 'call-view')
  assert.equal(message.source.outcome, 'answered')
  const payload = JSON.parse(message.content[0].text)
  assert.equal(payload.kind, 'answer_to_pending_view')
  assert.equal(payload.tool, 'show_view')
  assert.deepEqual(payload.answers, [{ id: pending.id, action: 'pick', values: { selected: ['B'] } }])
  assert.equal(payload.views[0].title, 'Pick')
  assert.deepEqual(payload.views[0].view, CHOICES)

  const again = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })
  assert.equal(again.error.message, 'This view is no longer open')
})

test('dismiss-view drops the open view, keeps it as a closed card, and leaves a question card alone', async (t) => {
  const { show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Keep me', options: [{ label: 'Yes' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  const open = await team()
  assert.equal(open.views['writer-now'], undefined)
  assert.equal(open.questions['writer-now'].question, 'Keep me')
  assert.deepEqual(open.closedCards, { 'writer-now': { 'call-1': 'dismissed' } })
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  assert.equal((await call('dismiss-question', { sessionId: 'writer-now' })).ok, true)
  assert.deepEqual((await team()).closedCards, { 'writer-now': { 'call-1': 'dismissed', 'q-call': 'dismissed' } })
})

test('a view shown over one still open closes the earlier view instead of dropping it (#2172)', async (t) => {
  const { show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'v-first')
  await show('writer-now', { title: 'Pick again', view: CHOICES }, 'v-second')
  const open = await team()
  assert.equal(open.views['writer-now'].callId, 'v-second')
  assert.deepEqual(open.closedCards, { 'writer-now': { 'v-first': 'dismissed' } })
})

test('an answered view is not kept as a closed card: its reply message carries it', async (t) => {
  const { show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await show('writer-now', { title: 'Pick', view: CHOICES })
  const pending = (await team()).views['writer-now']
  assert.equal((await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })).ok, true)
  assert.deepEqual((await team()).closedCards, {})
})

test('a user message drops the open question and the open view together', async (t) => {
  const { emit, show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal((await team()).questions['writer-now'].question, 'Which name?')
  assert.equal((await team()).views['writer-now'].title, 'Pick')
  emit('writer-now', 'user/message', { content: text('never mind'), source: { kind: 'user' } })
  const open = await team()
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  // Both cards stay in the chat as answered by that message; nothing stays in a dock store.
  assert.deepEqual(open.closedCards, { 'writer-now': { 'q-call': 'replied', 'call-1': 'replied' } })
  assert.equal(open.closedViews, undefined)
})

test('a hidden-turn card closes into closedCards at its call, never into a dock record', async (t) => {
  const { emit, show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  emit('writer-now', 'turn/start', { turn: 1 })
  emit('writer-now', 'user/message', { content: text('[Message from Chief]\nAsk them'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-hidden', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'v-hidden')
  emit('writer-now', 'user/message', { content: text('never mind'), source: { kind: 'user' } })
  let open = await team()
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-now': { 'q-hidden': 'replied', 'v-hidden': 'replied' } })
  assert.equal(open.closedViews, undefined)

  await show('writer-now', { title: 'Next', view: CHOICES }, 'v-hidden-2')
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  open = await team()
  assert.equal(open.views['writer-now'], undefined)
  assert.equal(open.closedCards['writer-now']['v-hidden-2'], 'dismissed')
})

test('show_view measures the bytes the model sent, before unwrapping the provider encoding', async (t) => {
  const { show, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  // Nested { item: ... } wrappers all disappear in normalization: measured after
  // unwrapping this card would pass with a fraction of the bytes it was sent with.
  let children = [{ type: 'text', text: 'x' }]
  while (viewBytes('', { type: 'stack', children }) <= VIEW_BYTE_LIMIT) children = { item: children }
  const wrapped = { type: 'stack', children }
  assert.ok(viewBytes('Meter', normalizeView(wrapped)) < VIEW_BYTE_LIMIT)
  const over = await show('writer-now', { title: 'Meter', view: wrapped, await_reply: false })
  assert.equal(over.text, `The view is ${viewBytes('Meter', wrapped)} bytes; the limit is ${VIEW_BYTE_LIMIT}.`)
  assert.equal(over.concluded, false)
})

test('a card carried from an earlier part records its close on the part that asked it, and legacy closedViews is dropped', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-legacy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    questions: { 'writer-now': { id: 'q1', callId: 'q-old', callSessionId: 'writer-old', question: 'Keep me', options: [{ label: 'Yes' }], askedAt: 1 } },
    views: { 'writer-now': { id: 'v1', callId: 'v-old', callSessionId: 'writer-old', title: 'First', view: CHOICES, askedAt: 1 } },
    closedViews: { 'writer-now': { id: 'stale', title: 'Stuck', closed: 'replied' } },
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const host = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  let open = (await call('state')).value
  assert.equal(open.closedViews, undefined)
  assert.equal('closedViews' in host.state, false)
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'writer-now' }, { type: 'user/message', seq: 1, data: { content: text('never mind'), source: { kind: 'user' } } })
  }
  open = (await call('state')).value
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-old': { 'q-old': 'replied', 'v-old': 'replied' } })
})

test('show_view closes an earlier-segment card as dismissed even when the new card reuses the same callId', async (t) => {
  const { show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  rt.state.views['writer-now'] = {
    id: 'v-carried',
    callId: 'v-dup',
    callSessionId: 'writer-old',
    title: 'Old View',
    view: CHOICES,
    askedAt: 1,
  }
  await show('writer-now', { title: 'New View', view: CHOICES }, 'v-dup')
  const open = await team()
  assert.equal(open.views['writer-now'].title, 'New View')
  assert.deepEqual(open.closedCards, { 'writer-old': { 'v-dup': 'dismissed' } })

  // Same-segment same-callId re-entry must NOT dismiss itself.
  await show('writer-now', { title: 'New View Again', view: CHOICES }, 'v-dup')
  assert.equal((await team()).closedCards['writer-now'], undefined)
})

test('displayItems emits a pending show_view inline for visible turns, and omits hidden-turn or rolled-over pending views', async (t) => {
  const eventsByPart = {
    'writer-now': [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1001, type: 'user/message', data: { content: text('Show options'), source: { kind: 'user' } } },
      { seq: 3, time: 1002, type: 'tool/call', data: { name: 'show_view', callId: 'call-visible', arguments: { title: 'Pick', view: CHOICES } } },
      { seq: 4, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, time: 2001, type: 'user/message', data: { content: text('[Message from Chief]\nAsk privately'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } } },
      { seq: 7, time: 2002, type: 'tool/call', data: { name: 'show_view', callId: 'call-hidden', arguments: { title: 'Hidden', view: CHOICES } } },
    ],
  }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-inline-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    exchangeTurns: { 'writer-now': [2] },
    views: { 'writer-now': { id: 'v-vis', callId: 'call-visible', callSeq: 3, title: 'Pick', view: CHOICES, askedAt: 1002 } },
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }),
      selectModel: async () => {},
      page: async ({ address }) => ({
        records: (eventsByPart[address.sessionId] ?? []).map(event => ({ event })),
      }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const host = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()

  // Visible turn: pending view appears inline at its call site with turn stamped,
  // and show_view is excluded from stepsItems so no stray tool-step row sits above it.
  const first = (await call('chat', { botId: 'writer', steps: true })).value
  const inline = first.items.filter(item => item.kind === 'view')
  assert.equal(inline.length, 1)
  assert.equal(inline[0].id, 'v-vis')
  assert.equal(inline[0].callId, 'call-visible')
  assert.equal(inline[0].pending, true)
  assert.equal(inline[0].turn, 1)
  assert.equal(inline[0].title, 'Pick')
  assert.equal(first.items.filter(item => item.kind === 'steps').length, 0)

  // Dismissing the pending view replaces the inline view with a closed card.
  await call('dismiss-view', { sessionId: 'writer-now' })
  const afterDismiss = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterDismiss.items.filter(item => item.kind === 'view').length, 0)
  const closedRows = afterDismiss.items.filter(item => item.kind === 'closed')
  assert.equal(closedRows.length, 1)
  assert.equal(closedRows[0].closed, 'dismissed')
  assert.equal(closedRows[0].title, 'Pick')

  // Answering a pending view removes the inline pending view and emits the answer row.
  delete host.state.closedCards?.['writer-now']
  delete host.state.closedCardSeqs?.['writer-now']
  host.state.views['writer-now'] = { id: 'v-vis', callId: 'call-visible', callSeq: 3, title: 'Pick', view: CHOICES, askedAt: 1002 }
  const sentFollowups = []
  host.ctx.sessionController.resolveAgent = async sessionId => ({
    agent: { session: { id: sessionId }, followup: msg => sentFollowups.push(msg) },
  })
  const replied = await call('view-reply', { sessionId: 'writer-now', viewId: 'v-vis', action: 'pick', values: { selected: ['A'] } })
  assert.equal(replied.ok, true)
  assert.equal(sentFollowups.length, 1)
  eventsByPart['writer-now'].push({
    seq: 8,
    time: 1005,
    type: 'user/message',
    data: { content: sentFollowups[0].content, source: sentFollowups[0].source },
  })
  const afterReply = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterReply.items.filter(item => item.kind === 'view').length, 0)
  const answerRows = afterReply.items.filter(item => item.kind === 'answer')
  assert.equal(answerRows.length, 1)
  assert.equal(answerRows[0].views?.[0]?.id, 'v-vis')

  // Refused / invalid show_view calls emit no row at all.
  eventsByPart['writer-now'].push({
    seq: 9,
    time: 1006,
    type: 'tool/call',
    data: { name: 'show_view', callId: 'call-bad', arguments: { title: 'Bad', view: { type: 'unknown-widget' } } },
  })
  const afterBad = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterBad.items.filter(item => item.kind === 'view').length, 0)

  // Hidden turn: pending view must NOT be emitted into the transcript (stays in Dock).
  host.state.views['writer-now'] = { id: 'v-hid', callId: 'call-hidden', callSeq: 7, title: 'Hidden', view: CHOICES, askedAt: 2002 }
  const second = (await call('chat', { botId: 'writer' })).value
  assert.equal(second.items.filter(item => item.kind === 'view').length, 0)

  // Rolled-over card from an earlier part: must NOT match the current part's transcript.
  host.state.views['writer-now'] = { id: 'v-roll', callId: 'call-visible', callSeq: 3, callSessionId: 'writer-old', title: 'Rolled', view: CHOICES, askedAt: 3000 }
  const third = (await call('chat', { botId: 'writer' })).value
  assert.equal(third.items.filter(item => item.kind === 'view').length, 0)

  // Reused short callId ("call_0") across turns: callSeq pins pending projection to the exact
  // tool/call event so an earlier display view with the same callId is never hijacked.
  eventsByPart['writer-now'].push(
    { seq: 10, time: 4000, type: 'turn/start', data: { turn: 3 } },
    { seq: 11, time: 4001, type: 'tool/call', data: { name: 'show_view', callId: 'call_0', arguments: { title: 'Metric', view: METER } } },
    { seq: 12, time: 4002, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
    { seq: 13, time: 5000, type: 'turn/start', data: { turn: 4 } },
    { seq: 14, time: 5001, type: 'tool/call', data: { name: 'show_view', callId: 'call_0', arguments: { title: 'Pick again', view: CHOICES } } },
  )
  // Real show_view execution after turns.js observes tool/call records callSeq automatically.
  await ctx.emitAsync('agent/created', { agent: ctx.scopeAgent('writer-now') })
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'writer-now' }, eventsByPart['writer-now'].at(-2))
    if (listener.length >= 2) listener({ id: 'writer-now' }, eventsByPart['writer-now'].at(-1))
  }
  await host.teamTools.find(d => d.name === 'show_view').execute(
    { title: 'Pick again', view: CHOICES },
    { agent: { id: 'writer-now' }, callId: 'call_0', concludeTurn() {} },
  )
  assert.equal(host.state.views['writer-now']?.callSeq, 14)
  const reused = (await call('chat', { botId: 'writer' })).value.items.filter(item => item.kind === 'view')
  assert.equal(reused.length, 2)
  assert.equal(reused[0].title, 'Metric')
  assert.equal(reused[0].pending, undefined)
  assert.equal(reused[1].title, 'Pick again')
  assert.equal(reused[1].pending, true)
  assert.equal(reused[1].seq, 14)

  // Legacy persisted pending view without callSeq: never hijacks historical rows (falls back to Dock).
  delete host.state.views['writer-now'].callSeq
  const legacy = (await call('chat', { botId: 'writer' })).value.items.filter(item => item.kind === 'view')
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].title, 'Metric')
  assert.equal(legacy[0].pending, undefined)

  // Dismissing a sequenced call_0 records closedCardSeqs under call_0@14 so a subsequent
  // reused call_0 at seq 16 (even a legacy pending record without callSeq) is never rendered as closed.
  host.state.views['writer-now'].callSeq = 14
  await call('dismiss-view', { sessionId: 'writer-now' })
  assert.equal(host.state.closedCardSeqs['writer-now']?.['call_0@14'], 'dismissed')
  eventsByPart['writer-now'].push(
    { seq: 15, time: 6000, type: 'turn/start', data: { turn: 5 } },
    { seq: 16, time: 6001, type: 'tool/call', data: { name: 'show_view', callId: 'call_0', arguments: { title: 'Still pending', view: CHOICES } } },
  )
  host.state.views['writer-now'] = { id: 'v-leg2', callId: 'call_0', title: 'Still pending', view: CHOICES, askedAt: 6001 }
  const afterSeqDismiss = (await call('chat', { botId: 'writer' })).value
  const closedAfterSeq = afterSeqDismiss.items.filter(item => item.kind === 'closed')
  assert.equal(closedAfterSeq.length, 1)
  assert.equal(closedAfterSeq[0].title, 'Pick again')

  // Legacy un-sequenced closedCards for call_0 + legacy pending view reusing call_0:
  // ambiguous legacy closed outcome is suppressed so the pending Dock card is never contradicted.
  delete host.state.closedCardSeqs['writer-now']
  const afterLegacyAmbiguous = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterLegacyAmbiguous.items.filter(item => item.kind === 'closed').length, 0)
})
