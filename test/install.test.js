import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { reviewContext } from '../src/host/approval-review.js'

let rt
function start(state, { config = {}, services } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-install-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home, ...config })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, call, stop, rt }
}

test('approval context reads full group messages through the ledger interface', async t => {
  const { rt, stop } = start()
  t.after(async () => { await rt.ledger.flush(); await stop() })
  await rt.load()
  const room = { id: 'r', name: 'Ops', members: [], sessions: {}, log: [], seq: 0 }
  rt.state.rooms.r = room
  const text = 'Report context. '.repeat(200) + 'Send only to Alice.'
  // The write path carries the original message's identity: the review binds
  // the ledger line to its source event, never to lookalike text.
  rt.logRoom(room, { who: 'User', text, messageId: 'm-1', eventSeq: 41, eventSession: rt.sessionOfRoom(room) })
  rt.resolveAgent = async id => ({ session: { id }, inbox: { nextStep: [], nextTurn: [] } })
  rt.eventsBackwards = async function* () {
    yield { type: 'user/message', seq: 41, data: { id: 'm-1', source: { kind: 'user' }, content: [{ type: 'text', text }] } }
  }
  const context = await reviewContext(rt, { roomId: 'r' })
  assert.deepEqual(context.filter(line => line.source !== 'snapshot'), [
    { source: 'user', text, id: 'u41' },
  ])
})

// Listeners run in registration order; the team tools are not in this list
// because they are registered per Bot session scope, not globally.
test('apply registers listeners and effects in a fixed order', (t) => {
  const { ctx, stop } = start()
  t.after(stop)
  assert.deepEqual(ctx.calls, [
    'effect Bots: local agent registry',
    'effect ds-bot: diagnostics log',
    'effect ds-bot: state lock',
    'on skills/change',
    'effect ds-bot: session recovery',
    'on workspace/session-archived',
    'on workspace/session-unarchiving',
    'effect ds-bot: session lifecycle',
    'effect ds-bot: coordination db',
    'effect ds-bot: ledger',
    'on session/event',
    'on agent/inbox/claimed',
    'on agent/pre-step',
    'effect ds-bot: dsh adapter',
    'on agent/pre-step (prepend)',
    'on agent/assistant-stream',
    'on session/event',
    'on agent/inbox/claimed',
    'on agent/inbox/discarded',
    'on agent/error',
    'on agent/request-error (prepend)',
    'on agent/request-finish (prepend)',
    'on llm/adapters-updated',
    'on credentials/reference-updated',
    'on credentials/record-updated',
    'on settings/document-updated',
    'on agent/disposed',
    'effect ds-bot: auxiliary llm retry',
    'on tools/pre-execute (prepend)',
    'on subagent/start',
    'on subagent/end',
    'on agent/inbox/claimed',
    'on agent/assistant-stream',
    'on session/event',
    'on subagent/start',
    'on subagent/end',
    'on tools/result',
    'on agent/disposed',
    'on agent/inbox/inserted',
    'on agent/assistant-stream',
    'on session/event',
    'effect ds-bot: lost hand-offs',
    'effect ds-bot: requests dedup cache',
    'on session/event',
    'on agent/status',
    'on agent/disposed',
    'on workspace/session-archived',
    'on workspace/session-stop',
    'effect ds-bot: session pool',
    'effect ds-bot: host-guard cache',
    'on tools/execute',
    'effect ds-bot: identity section',
    'prompt bot-team-rules 640',
    'prompt bot-identity 10300',
    'on agent/pre-step (prepend)',
    'on session/event',
    'on agent/created',
    'effect ds-bot: built-in pack roles',
    'prompt bot-skills 10311',
    'on tools/execute',
    'effect ds-bot: scoped team tools',
    'on tools/change',
    'tools guard',
    'on tools/pre-execute',
    'on tools/execute',
    'on tools/execute',
    'on agent/created',
    'on agent/pre-step',
    'on system-prompt/assemble',
    'on session/event',
    'on agent/disposed',
    'effect ds-bot: chat index',
    'effect ds-bot: group rounds',
    'on session/event',
    'effect ds-bot: group step lines',
    'effect ds-bot: clean room scan cache on agent dispose',
    'on agent/disposed',
    'on agent/created',
    'on session/event',
    'on agent/status',
    'on agent/pre-step',
    'on agent/created',
    'on agent/disposed',
    'on commands/change',
    'effect ds-bot: command shield cleanup',
    'on session/event',
    'on tools/pre-execute (prepend)',
    'on tools/result',
    'on approval/request (prepend)',
    'effect ds-bot: approval review',
    'on tools/execute',
    'on approval/request (prepend)',
    'effect ds-bot: extra folders section',
    'prompt bot-extra-folders 10315',
    'effect ds-bot: resume lifecycle',
    'on session/event',
    'effect ds-bot: memory section',
    'prompt bot-memory 10320',
    'on agent/pre-step',
    'on agent/status',
    'effect ds-bot: private memory engine',
    'effect ds-bot: dream-learning',
    'on agent/inbox/inserted',
    'effect ds-bot: idle compaction cleanup',
    'effect ds-bot: Bot compaction',
    'on agent/created',
    'on session/event',
    'effect ds-bot: wake parts that wait for their run mode',
    'on agent/pre-step (prepend)',
    'on system-prompt/assemble (prepend)',
    'on agent/request-error (prepend)',
    'on agent/request-finish (prepend)',
    'on agent/request-error (prepend)',
    'on agent/request-finish (prepend)',
    'effect ds-bot: hand on input kept in earlier parts',
    'on workspace/session-archived',
    'on workspace/session-activity',
    'on agent/status',
    'on session/event',
    'on agent/disposed',
    'effect ds-bot: retired bot-tasks cleanup',
    'on agent/inbox/inserted',
    'on agent/inbox/discarded',
    'on session/event',
    'on session/event',
    'on session/event',
    'on agent/disposed',
    'on agent/status',
    'effect ds-bot: images cleanup',
    'on tools/execute',
    'effect ds-bot: load secrets',
    'effect ds-bot: ocr',
    'on workspace/session-archived',
    'prompt feature-packs 10310',
    'on session/event',
    'on agent/created',
    'effect ds-bot: capabilities',
    'effect ds-bot: private scheduler',
    'effect ds-bot: script schedules lifecycle',
    'on tools/pre-execute',
    'on tools/execute',
    'on agent/inbox/inserted',
    'on agent/created',
    'effect ds-bot: inbox',
    'effect ds-bot: provider concurrency gate',
    'effect ds-bot: request tags',
    'on session/event',
    'on session-manager/session-deleted',
    'on workspace/session-deleted',
    'on session/disposed',
    'on agent/disposed',
    'on session-telemetry/record',
    'effect ds-bot: media cache cleanup',
    'on session/event',
    'effect ds-bot: session controls',
    'effect ds-bot: deep-view rich asset route',
    'route GET /api/bot/deep-view-rich.js',
    'effect ds-bot: deep-view html frame route',
    'route GET /api/bot/deep-view-html-frame.html',
    'effect ds-bot: session follow route',
    'route GET /api/bot/session',
    'effect ds-bot: session follows',
    'effect ds-bot: background jobs',
    'on agent/inbox/discarded',
    'on agent/disposed',
    'effect ds-bot: api route',
    'route POST /api/bot/upload',
    'route POST /api/bot',
    'effect ds-bot: load state',
    'on session/event',
    'effect ds-bot: dkBots service',
    'tools guard',
    'on tools/pre-execute (prepend)',
    'effect dk-bots: private workers',
    'on agent/request',
    'on llm/stream (prepend)',
  ])
})

test('the client channel answers from the saved state', async (t) => {
  const { call, stop } = start({
    version: 1,
    mainBotId: 'm1',
    revision: 4,
    bots: {
      m1: { id: 'm1', name: 'Chief', role: 'Chief of Staff', lab: 'deepseek', appliedModel: 'ollama/deepseek-v4.1-flash', instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Writer', role: '写作', lab: 'kimi', instructions: 'Kimi-style long reads', createdAt: 2 },
    },
    rooms: {},
    exchanges: [{ id: 'x', from: 'm1', to: 'b2', text: 'hi', role: 'request', time: 3 }],
    exchangeTurns: {},
    questions: {},
  })
  t.after(stop)
  // A team saved before the whale was stored gets it on its first Main Bot when loaded.
  // A team saved with labs keeps the model each Bot last ran on and loses the lab.
  const loaded = (await call('state')).value
  const [chief, writer] = ['m1', 'b2'].map(id => loaded.bots.find(bot => bot.id === id))
  assert.deepEqual(loaded.mainBotIds, ['m1'])
  assert.deepEqual([chief.model, chief.color, chief.avatar?.shape], ['ollama/deepseek-v4.1-flash', 'deepseek', 'dk-pebble'])
  assert.deepEqual([writer.role, writer.model, writer.color, writer.avatar, writer.instructions], ['写作', undefined, undefined, undefined, 'Kimi-style long reads'])
  const saved = (await call('state')).value.bots
  assert.equal(saved.some(bot => 'lab' in bot), false)
  assert.equal('labs' in (await call('state')).value, false)
  assert.deepEqual((await call('exchange', { a: 'b2', b: 'm1' })).value.map(entry => entry.id), ['x'])
  assert.deepEqual(await call('room-progress', { roomId: 'r' }), { ok: true, value: [] })
  assert.deepEqual(await call('send', { text: ' ' }), { ok: false, error: { code: 'bot/invalid', message: 'Nothing to send', details: {} } })
  assert.deepEqual(await call('nope'), { ok: false, error: { code: 'bot/not-found', message: 'Unknown endpoint nope', details: {} } })
  assert.deepEqual(await call('set-prefs', { accent: 'red' }), { ok: false, error: { code: 'bot/invalid', message: 'Accent must be a #rrggbb color', details: {} } })
  // The motion level is kept unless it is the default, and only the three levels pass.
  assert.equal((await call('set-prefs', { motion: 'lively' })).value.motion, 'lively')
  assert.equal('motion' in (await call('set-prefs', { motion: 'normal' })).value, false)
  assert.deepEqual((await call('set-prefs', { motion: 'wild' })).error, { code: 'bot/invalid', message: 'Motion must be quiet, normal or lively', details: {} })
  // So are the message layout and width, each with only its own values.
  assert.equal((await call('set-prefs', { layout: 'flat' })).value.layout, 'flat')
  assert.equal('layout' in (await call('set-prefs', { layout: 'bubble' })).value, false)
  assert.deepEqual((await call('set-prefs', { layout: 'grid' })).error, { code: 'bot/invalid', message: 'Layout must be bubble or flat', details: {} })
  assert.equal((await call('set-prefs', { width: 95 })).value.width, 95)
  assert.equal('width' in (await call('set-prefs', { width: 80 })).value, false)
  for (const width of [120, 49, 72.5, '90']) {
    assert.deepEqual((await call('set-prefs', { width })).error, { code: 'bot/invalid', message: 'Width must be a whole percent from 50 to 100', details: {} }, String(width))
  }
  assert.equal((await call('set-prefs', { flatWidth: 70 })).value.flatWidth, 70)
  assert.equal('flatWidth' in (await call('set-prefs', { flatWidth: 100 })).value, false)
  assert.deepEqual((await call('set-prefs', { flatWidth: 40 })).error, { code: 'bot/invalid', message: 'Flat text width must be a whole percent from 50 to 100', details: {} })
  // The thinking switch stores only true; false, null and unknown values leave nothing.
  assert.equal('thinking' in (await call('set-prefs', { thinking: 'yes' })).value, false)
  assert.equal('thinking' in (await call('set-prefs', { thinking: 1 })).value, false)
  assert.equal((await call('set-prefs', { thinking: true })).value.thinking, true)
  assert.equal((await call('set-prefs', { thinking: 'yes' })).value.thinking, true)
  assert.equal('thinking' in (await call('set-prefs', { thinking: false })).value, false)
  await call('set-prefs', { thinking: true })
  assert.equal('thinking' in (await call('set-prefs', { thinking: null })).value, false)
  // Enter sends by default; false persists until the user turns it back on.
  assert.equal((await call('set-prefs', { enterToSend: false })).value.enterToSend, false)
  assert.equal((await call('set-prefs', { enterToSend: 'no' })).value.enterToSend, false)
  assert.equal('enterToSend' in (await call('set-prefs', { enterToSend: true })).value, false)
  await call('set-prefs', { enterToSend: false })
  assert.equal('enterToSend' in (await call('set-prefs', { enterToSend: null })).value, false)
  // A refusal from the team code keeps its message for the user.
  assert.deepEqual((await call('delete-bot', { id: 'nobody' })).error, { code: 'bot/refused', message: 'Unknown Bot', details: {} })
})

const TEAM = {
  version: 1,
  mainBotId: 'm1',
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', lab: 'deepseek', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: '写作', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('config.browser turns Bot browsers off even in the Desktop profile', (t) => {
  const { stop } = start(TEAM, { config: { browser: false }, services: { profileContext: { name: 'desktop' } } })
  t.after(stop)
  assert.ok(!rt.teamTools.some(d => d.name === 'read_browser'))
})

// Local-agent routes have their own prefix (#1059): a Bot on DSH's own OpenCode
// provider stays there, and DS Bot never registers a name another provider has.
test('a Bot on DSH\'s opencode provider is not taken for a local agent', async (t) => {
  const bot = { id: 'b1', name: 'Zen', model: 'opencode/glm-5', appliedModel: 'opencode/glm-5' }
  const { ctx, stop, rt } = start({ version: 1, bots: { b1: bot }, localAgents: { custom: [], sessions: {} } })
  t.after(stop)
  await rt.load()
  assert.equal(rt.state.bots.b1.model, 'opencode/glm-5')
  assert.equal(rt.isLocalAgentRef('opencode/glm-5'), false)
  const routes = (ctx.adapters ?? []).flatMap(entry => entry.routes)
  assert.ok(!routes.includes('opencode'), 'DS Bot does not register the name DSH\'s provider uses')
})
