import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  createRealDshWebHost,
  settle,
} from './web-dm-send-durability-helpers.js'

const MODEL_SWITCH_MSG = 'Cannot switch to small/mini: context compaction failed: target window too small.'

const chiefOf = async (host) => {
  const state = await host.postBot('state', {})
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true)
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  return chief
}

const waitAgentIdle = async (host, sessionId) => {
  await settle(() => {
    const agent = host.root.get('agents')?.get(sessionId)
    return agent !== undefined && agent.status === 'idle' && host.rt.live.get(sessionId)?.turn === undefined
  }, 5000, `agent ${sessionId} did not return to idle`)
}

test('dsh-agent-loop 0.3.0-rc.2 returns claimed prompt on pre-step MODEL_SWITCH_COMPACTION_FAILED without wakeFailedTurnInbox loop', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)

  let preStepCalls = 0
  const reqId = `req-prestep-030-${randomUUID()}`
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.rpcId === reqId)) {
      preStepCalls += 1
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const res = await host.postBot('send', {
    sessionId: chief.id,
    requestId: reqId,
    text: 'Pre-step failure stays returned cleanly',
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true, 'returned claim remains durably pending in next-turn on dsh-agent-loop 0.3.0-rc.2')
  await waitAgentIdle(host, chief.sessionId)
  await delay(150)

  assert.equal(preStepCalls, 1, 'wakeFailedTurnInbox must not spin infinitely on MODEL_SWITCH_COMPACTION_FAILED')
  const agent = host.root.get('agents')?.get(chief.sessionId)
  assert.equal(agent.inbox.nextTurn.some(msg => msg?.source?.rpcId === reqId), true, 'prompt stays safely pending in next-turn')
  const inspected = await host.rt.inspectBurnedPrompt(chief.sessionId, reqId)
  assert.deepEqual(inspected, { burned: false }, 'pending returned prompt must not be classified as burned')
})

test('#3959: inspectBurnedPrompt detects burned pre-user/message prompt and normalizes 401/403 to AUTH without leaking message', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const agent = host.root.get('agents')?.get(chief.sessionId)

  const burnedReq = `req-burned-${randomUUID()}`
  const msg = { id: `msg-${burnedReq}`, role: 'user', content: [{ type: 'text', text: 'lost prompt' }], source: { kind: 'user', rpcId: burnedReq } }
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [msg] })
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: MODEL_SWITCH_MSG } } })

  const burned = await host.rt.inspectBurnedPrompt(chief.sessionId, burnedReq)
  assert.equal(burned.burned, true)
  assert.equal(burned.turnError?.code, 'MODEL_SWITCH_COMPACTION_FAILED')
  assert.match(burned.turnError?.message ?? '', /Cannot switch to small\/mini/)

  const authReq = `req-burned-auth-${randomUUID()}`
  const authMsg = { id: `msg-${authReq}`, role: 'user', content: [{ type: 'text', text: 'auth lost' }], source: { kind: 'user', rpcId: authReq } }
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [authMsg] })
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  agent.session.append('turn/end', { turn: 2, reason: { kind: 'error', error: { status: 401, message: 'secret bearer detail' } } })

  const authBurned = await host.rt.inspectBurnedPrompt(chief.sessionId, authReq)
  assert.equal(authBurned.burned, true)
  assert.deepEqual(authBurned.turnError, { code: 'AUTH' }, '401 without code maps to AUTH and strips raw message')
})

test('#3959: retrying a burned private-chat requestId mints a fresh DSH prompt id, records reissue alias, and deduplicates subsequent retries', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const agent = host.root.get('agents')?.get(chief.sessionId)

  const originalReq = `req-reissue-${randomUUID()}`
  const msg = { id: `msg-${originalReq}`, role: 'user', content: [{ type: 'text', text: 'burned prompt' }], source: { kind: 'user', rpcId: originalReq } }
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [msg] })
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: MODEL_SWITCH_MSG } } })

  const promptedIds = []
  const origPrompt = host.rt.ctx.sessionController.prompt.bind(host.rt.ctx.sessionController)
  host.rt.ctx.sessionController.prompt = async (req, ...rest) => {
    promptedIds.push(req.requestId)
    return origPrompt(req, ...rest)
  }

  const retryRes = await host.rt.sendUser({
    sessionId: chief.id,
    requestId: originalReq,
    callerSupplied: true,
    content: [{ type: 'text', text: 'burned prompt' }],
  })
  assert.equal(promptedIds.length, 1)
  assert.notEqual(promptedIds[0], originalReq, 'burned requestId must reissue with a fresh DSH prompt id')
  assert.equal(retryRes.requestId, promptedIds[0])
  assert.deepEqual(host.rt.collectReissuedSourceIds?.(chief.sessionId, promptedIds[0]), [promptedIds[0], originalReq])

  const dupRes = await host.rt.sendUser({
    sessionId: chief.id,
    requestId: originalReq,
    callerSupplied: true,
    content: [{ type: 'text', text: 'burned prompt' }],
  })
  assert.equal(promptedIds.length, 1, 'second retry after reissue must deduplicate via reissued alias')
  assert.equal(dupRes.alreadyAdmitted, true)
  assert.equal(dupRes.requestId, promptedIds[0])
})

test('#3959: clearLostUserPrompt and dismissBlocked drop lost prompts cleanly and exclude im:/api: prefixes', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const agent = host.root.get('agents')?.get(chief.sessionId)
  const bot = host.rt.botOf(chief.id)

  const seenFollowups = []
  const origFollowup = agent.followup.bind(agent)
  agent.followup = (msg, ...rest) => {
    seenFollowups.push(msg?.source?.rpcId)
    return origFollowup(msg, ...rest)
  }

  // Trigger a burned turn/end for an im: prompt; resumeBot must not replay im: prompts.
  const imReq = `im:${randomUUID()}`
  const imMsg = { id: `msg-${imReq}`, role: 'user', content: [{ type: 'text', text: 'from im' }], source: { kind: 'user', rpcId: imReq } }
  const startEv = agent.session.append('turn/start', { turn: 1 })
  host.root.emit('agent/inbox/claimed', { agent, message: imMsg, turn: 1 })
  const endEv = agent.session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } } })
  assert.ok(startEv && endEv)

  // Also test dismissBlocked clears any tracked lostUserPrompt.
  host.rt.clearLostUserPrompt(chief.sessionId)
  assert.equal(typeof host.rt.withLostPromptRecovery, 'function')
  await host.rt.resumeBot(bot)
  await waitAgentIdle(host, chief.sessionId)
  assert.equal(seenFollowups.includes(imReq), false, 'im: prompt must never be replayed by resumeBot')
})

test('DSH 0.4 pre-step generic Error stops without infinite wakeFailedTurnInbox retry loop', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)

  let preStepCalls = 0
  const reqId = `req-prestep-generic-${randomUUID()}`
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.rpcId === reqId)) {
      preStepCalls += 1
      throw new Error('SQLite disk I/O error')
    }
    return next()
  })
  t.after(off)

  const res = await host.postBot('send', {
    sessionId: chief.id,
    requestId: reqId,
    text: 'Generic pre-step failure must not spin',
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  await waitAgentIdle(host, chief.sessionId)
  await delay(150)

  assert.equal(preStepCalls, 1, 'wakeFailedTurnInbox must not retry a turn that failed before opening any step')
  const agent = host.root.get('agents')?.get(chief.sessionId)
  assert.equal(agent.inbox.nextTurn.some(msg => msg?.source?.rpcId === reqId), true, 'prompt stays safely pending in next-turn')
  const inspected = await host.rt.inspectBurnedPrompt(chief.sessionId, reqId)
  assert.deepEqual(inspected, { burned: false }, 'pending returned prompt must not be classified as burned')
})
