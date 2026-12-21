import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseEffort, startActivity } from '../src/host/model-activity.js'
import { install } from '../src/host/request-tags.js'
import { diffLiveRosterFields } from '../src/client/team-core/pull.js'

const info = { reasoning: { efforts: ['off', 'low', 'high'].map(id => ({ id })) } }

test('automatic effort respects latency, consolidation and explicit overrides', () => {
  for (const purpose of ['select', 'expand']) assert.equal(chooseEffort(info, undefined, purpose), 'off')
  for (const purpose of ['extract', 'summary', 'ask', 'approval']) assert.equal(chooseEffort(info, undefined, purpose), 'low')
  for (const purpose of ['dream', 'learning']) assert.equal(chooseEffort(info, undefined, purpose), 'high')
  assert.equal(chooseEffort(info, 'off', 'dream'), 'off')
  assert.equal(chooseEffort(info, 'high', 'select'), 'high')
  assert.equal(chooseEffort(info, 'unavailable', 'approval'), 'low')
  assert.equal(chooseEffort({}, 'high', 'approval'), undefined)
})

test('overlapping calls update totals once, without persisting private data or changing roster revision', () => {
  const rt = {}
  const metadata = { model: 'mock/fast', effort: 'low', purpose: 'extract', prompt: 'private' }
  const a = startActivity(rt, 'memory', metadata)
  const b = startActivity(rt, 'memory', { ...metadata, fallback: true })
  b({ status: 'timeout' })
  const first = rt.modelActivity
  assert.equal(first.memory.tokens, null)
  b({ status: 'failed' })
  a({ status: 'ok', usage: { inputTokens: 5, outputTokens: 4, reasoningTokens: 2 } })
  const { modelActivity } = diffLiveRosterFields(rt, { modelActivity: first })
  assert.equal(modelActivity.memory.tokens, 9)
  assert.equal(modelActivity.memory.count, 2)
  assert.equal(modelActivity.memory.failures, 0)
  assert.equal(modelActivity.memory.timeouts, 1)
  assert.equal(modelActivity.memory.fallbacks, 1)
  assert.equal(JSON.stringify(modelActivity).includes('private'), false)
  assert.deepEqual(diffLiveRosterFields(rt, rt), {})
})

test('Bot stream accounting preserves chunks and excludes tagged auxiliary calls and unrelated sessions', async () => {
  const hooks = new Map()
  const rt = { ctx: { on: (event, fn) => hooks.set(event, fn) }, isBotSession: id => id === 'bot' }
  install(rt)
  const chunks = [{ type: 'usage', usage: { totalTokens: 42 } }, { type: 'finish', reason: { kind: 'stop' } }]
  const next = async function* () { yield* chunks }
  const options = { sessionId: 'bot', provider: 'mock', model: 'fast', reasoningEffort: 'low', messages: [] }
  const stream = hooks.get('llm/stream')
  assert.deepEqual(await Array.fromAsync(stream(options, next)), chunks)
  await Array.fromAsync(stream({ ...options, sessionId: 'other' }, next))
  rt.tagUsage(options.messages, { kind: 'memory' })
  await Array.fromAsync(stream(options, next))
  assert.equal(rt.modelActivity.bot.count, 1)
  assert.equal(rt.modelActivity.bot.tokens, 42)
  assert.equal(rt.modelActivity.bot.effort, 'low')
  assert.equal(rt.modelActivity.bot.status, 'ok')
  for (const id of ['bot', 'other']) hooks.get('session/disposed')({ id })
})
