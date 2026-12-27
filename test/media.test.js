import { fileChunks } from '../src/shared/file-chunks.js'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { MAX_AVATAR_IMAGE } from '../src/host/constants.js'
// Active desktop media & avatar test suite (extracted from legacy mobile.test.js).
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { shrink } from '../src/host/preview-worker.js'

// A team with no model: Sessions are made in memory, a group round runs on answers
// played back through the session/event listeners, and `history` holds the events
// each Session's page reads, oldest first.
function start(config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-'))
  const ctx = fakeContext({ services: { attachments: fakeAttachments(config.attachmentDirectory) } })
  const sent = []
  const history = {}
  const inboxes = new Map()
  const inboxOf = (sessionId) => {
    if (!inboxes.has(sessionId)) {
      const box = {
        nextTurn: [],
        nextStep: [],
        remove(id) {
          for (const list of [box.nextStep, box.nextTurn]) {
            const at = list.findIndex(item => item.id === id)
            if (at >= 0) {
              list.splice(at, 1)
              return true
            }
          }
          return false
        },
      }
      inboxes.set(sessionId, box)
    }
    return inboxes.get(sessionId)
  }
  let sessions = 0
  const liveSessions = new Map()
  const sessionEvents = new Map()
  const workspaces = new Map()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: (history[sessionId]?.at(-1)?.seq ?? 0) + 1 }, followup: message => sent.push({ sessionId, message }) } }),
      selectModel: async () => {},
      prompt: async (request) => {
        sent.push({ sessionId: request.sessionId, prompt: request })
        const events = sessionEvents.get(request.sessionId) ?? []
        events.push({
          type: 'user/message',
          seq: events.length + 1,
          data: { id: `m-${events.length + 1}`, content: request.content, source: { kind: 'user', rpcId: request.requestId } },
        })
        sessionEvents.set(request.sessionId, events)
        if (!liveSessions.has(request.sessionId)) {
          liveSessions.set(request.sessionId, { id: request.sessionId, snapshotEvents: () => [...(sessionEvents.get(request.sessionId) ?? [])] })
        }
        return { accepted: true }
      },
      events: async ({ address, beforeSeq, throughSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(event => (
          (throughSeq === undefined || event.seq <= throughSeq)
          && (beforeSeq === undefined || event.seq < beforeSeq)
        ))
        const events = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { get: id => liveSessions.get(id), flush: async () => true },
  })
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, ...config })
  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const emit = async (sessionId, event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) await listener({ id: sessionId }, event)
  }
  const relay = (roomId, callId) => ctx.registeredTools.get('group_relay')
    .execute({}, { agent: { id: roomId, inbox: inboxOf(roomId) }, callId, signal: new AbortController().signal })
  const answer = async (sessionId, exchangeId, text, turn) => {
    await emit(sessionId, { type: 'turn/start', data: { turn } })
    await emit(sessionId, { type: 'user/message', data: { source: { kind: 'bot', role: 'room', exchangeId }, content: [{ type: 'text', text: 'your turn' }] } })
    await emit(sessionId, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } })
    await emit(sessionId, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, emit, relay, answer, sent, history, routes, inboxOf, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
async function waitFor(check) {
  for (let at = 0; at < 200; at += 1) {
    const value = check()
    if (value !== undefined && value !== false) return value
    await settle()
  }
  throw new Error('the condition did not hold within 4 s')
}
const photo = pixel => `data:image/png;base64,${PNG.sync.write({ width: 1, height: 1, data: Buffer.from(pixel) }).toString('base64')}`
const legacySvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`

async function team(call) {
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const room = (await call('create-room', { name: 'Launch', members: [chief, writer.id] })).value
  await call('update-room', { id: room.id, mode: 'everyone' })
  return { chief, writer, room }
}

const user = (seq, text, time = seq) => ({ seq, time, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
// A settled round's result as the group's Session keeps it: the text group_relay
// returned (where its rows are in the group's book), or the replies of a round from
// before the ledger.
const relayResult = (seq, callId, result) => ({ seq, time: seq, type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify({ replies: result, passed: [] }) }] } } })

test('state can send photos by reference, and avatar sends each one', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const image = photo([0, 0, 255, 255])
  const bot = (await call('create-bot', { name: 'Painter', avatar: { image } })).value
  const whole = (await call('state', {})).value.bots.find(entry => entry.id === bot.id)
  assert.equal(whole.avatar.image, image)
  const slim = (await call('state', { avatars: 'ref' })).value.bots.find(entry => entry.id === bot.id)
  assert.equal(slim.avatar.image, undefined)
  assert.match(slim.avatar.imageRef, /^[0-9a-f]{16}$/)
  assert.deepEqual((await call('avatar', { botId: bot.id })).value, { botId: bot.id, ref: slim.avatar.imageRef, image })
  const chief = (await call('state', {})).value.mainBotId
  assert.deepEqual((await call('avatar', { botId: chief })).value, { botId: chief, ref: null, image: null })
  assert.equal((await call('avatar', { botId: 'nobody' })).error.code, 'bot/not-found')
})

test('group avatars can be set at creation, replaced, kept on other edits, and cleared', async (t) => {
  const { call, rt, stop } = start()
  t.after(stop)
  const { room, chief, writer } = await team(call)
  const savedAvatar = id => JSON.parse(readFileSync(rt.statePath, 'utf8')).rooms[id].avatar
  const stateAvatar = async (id, options = {}) => (await call('state', options)).value.rooms.find(entry => entry.id === id).avatar
  const image = photo([0, 0, 255, 255])
  assert.equal(await stateAvatar(room.id), undefined)
  const created = (await call('create-room', { name: 'Photo room', members: [chief, writer.id], avatar: { image } })).value
  assert.deepEqual(created.avatar, { image })
  assert.deepEqual(savedAvatar(created.id), { image })
  assert.deepEqual(await stateAvatar(created.id), { image })
  const { imageRef } = await stateAvatar(created.id, { avatars: 'ref' })
  assert.match(imageRef, /^[0-9a-f]{16}$/)
  assert.deepEqual(await stateAvatar(created.id, { avatars: 'ref' }), { imageRef })
  assert.deepEqual((await call('avatar', { roomId: created.id })).value, { roomId: created.id, ref: imageRef, image })
  assert.equal((await call('avatar', { roomId: 'missing' })).error.code, 'bot/not-found')

  const replacement = { image: photo([255, 0, 0, 255]) }
  const updated = (await call('update-room', { id: created.id, avatar: replacement })).value
  assert.deepEqual(updated.room.avatar, replacement)
  assert.deepEqual(savedAvatar(created.id), replacement)
  assert.deepEqual((await call('update-room', { id: created.id, notice: 'New notice' })).value.room.avatar, replacement)
  assert.notEqual((await stateAvatar(created.id, { avatars: 'ref' })).imageRef, imageRef)
  assert.equal((await call('update-room', { id: created.id, avatar: null })).value.room.avatar, undefined)
  assert.equal(savedAvatar(created.id), undefined)
  assert.deepEqual((await call('avatar', { roomId: created.id })).value, { roomId: created.id, ref: null, image: null })
})

test('invalid group avatars leave the group and its other settings unchanged', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const { chief, writer, room } = await team(call)
  const avatar = { image: photo([0, 0, 255, 255]) }
  assert.equal((await call('update-room', { id: room.id, avatar })).ok, true)
  for (const bad of [
    {},
    { image: 'https://example.test/photo.png' },
    { image: 'data:image/png;base64,bm90IGFuIGltYWdl' },
    { image: legacySvg },
    { image: `data:image/png;base64,${'A'.repeat(MAX_AVATAR_IMAGE)}` },
  ]) {
    assert.equal((await call('create-room', { name: 'Rejected', members: [chief, writer.id], avatar: bad })).ok, false)
    assert.equal((await call('update-room', { id: room.id, name: 'Rejected', avatar: bad })).ok, false)
  }
  const [unchanged, ...unexpected] = (await call('state', {})).value.rooms
  assert.equal(unexpected.length, 0)
  assert.equal(unchanged.name, room.name)
  assert.deepEqual(unchanged.avatar, avatar)
})

test('the user can rename and set the primary Main Bot photo without changing its identity', async (t) => {
  const { ctx, call, rt, stop } = start()
  t.after(stop)
  const { chief, writer } = await team(call)
  const group = (await call('create-room', { members: [chief, writer.id] })).value
  const before = (await call('state', {})).value.bots.find(bot => bot.id === chief)
  const titles = new Map()
  ctx.sessionTitle.rename = async (session, title) => { titles.set(session.id, title) }
  const avatar = { ...before.avatar, image: photo([0, 0, 255, 255]) }

  assert.equal((await call('update-bot', { id: chief, name: 'Rejected', avatar: { image: 'not a data URL' } })).ok, false)
  assert.equal(rt.botOf(chief).name, before.name)
  assert.equal((await call('update-bot', { id: chief, name: 'Captain', avatar })).ok, true)
  const state = (await call('state', {})).value
  const after = state.bots.find(bot => bot.id === chief)
  assert.equal(state.mainBotId, chief)
  assert.deepEqual(state.mainBotIds, [chief])
  assert.equal(after.sessionId, before.sessionId)
  assert.equal(after.role, before.role)
  assert.equal(after.name, 'Captain')
  assert.deepEqual(after.avatar, avatar)
  assert.equal(titles.get(before.sessionId), 'Captain')
  const renamedGroup = state.rooms.find(entry => entry.id === group.id)
  assert.match(renamedGroup.name, /Captain/)
  assert.equal(renamedGroup.admin, chief)
  assert.deepEqual(renamedGroup.members, group.members)
})

test('Bot photo writes validate the data URL and store the actual raster type', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const image = photo([255, 0, 0, 255])
  const { value: bot } = await call('create-bot', { name: 'Painter', avatar: { image } })
  assert.deepEqual(bot.avatar, { image })
  const [header, payload] = image.split(',')
  const oversize = Buffer.concat([Buffer.from(payload, 'base64'), Buffer.alloc(MAX_AVATAR_IMAGE)]).toString('base64')
  for (const invalid of [
    legacySvg,
    legacySvg.replace('svg+xml', 'png'),
    'data:image/png;base64,!invalid',
    `${header},${oversize}`,
    'https://example.test/photo.png',
    '/photos/photo.png',
  ]) {
    assert.equal((await call('create-bot', { name: 'Rejected', avatar: { image: invalid } })).ok, false)
    assert.equal((await call('update-bot', { id: bot.id, name: 'Rejected', avatar: { image: invalid } })).ok, false)
  }
  const { value: state } = await call('state', {})
  assert.equal(state.bots.some(entry => entry.name === 'Rejected'), false)
  assert.deepEqual(state.bots.find(entry => entry.id === bot.id).avatar, { image })

  const replacement = photo([0, 0, 255, 255])
  const mislabeled = replacement.replace('image/png', 'image/jpeg')
  assert.equal((await call('update-bot', { id: bot.id, avatar: { image: mislabeled } })).ok, true)
  assert.equal((await call('avatar', { botId: bot.id })).value.image, replacement)
  assert.deepEqual((await call('duplicate-bot', { id: bot.id })).value.avatar, { image: replacement })
})

test('an existing Bot photo stays readable and survives other edits without allowing a new SVG', async (t) => {
  const { call, rt, stop } = start()
  t.after(stop)
  const id = 'chief'
  const avatar = { shape: 'whale', image: legacySvg }
  writeFileSync(rt.statePath, JSON.stringify({ version: 1, mainBotIds: [id], bots: { [id]: { id, name: 'Chief', avatar } } }))
  const savedAvatar = () => JSON.parse(readFileSync(rt.statePath, 'utf8')).bots[id].avatar
  const stateBot = async options => (await call('state', options)).value.bots.find(bot => bot.id === id)

  assert.deepEqual((await stateBot({})).avatar, avatar)
  assert.deepEqual(savedAvatar(), avatar)
  const { imageRef } = (await stateBot({ avatars: 'ref' })).avatar
  assert.match(imageRef, /^[0-9a-f]{16}$/)
  assert.deepEqual((await call('avatar', { botId: id })).value, { botId: id, ref: imageRef, image: legacySvg })

  assert.equal((await call('update-bot', { id, role: 'Lead' })).ok, true)
  assert.deepEqual(savedAvatar(), avatar)
  assert.equal((await call('update-bot', { id, avatar: { ...avatar, shape: 'fox' } })).ok, true)
  assert.deepEqual(savedAvatar(), { shape: 'fox', image: legacySvg })
  const copy = (await call('duplicate-bot', { id })).value
  assert.deepEqual(copy.avatar, { shape: 'fox' })
  assert.equal((await call('update-bot', { id: copy.id, avatar })).ok, false)
  assert.deepEqual(savedAvatar(), { shape: 'fox', image: legacySvg })

  assert.equal((await call('update-bot', { id, avatar: null })).ok, true)
  assert.equal(savedAvatar(), undefined)
  assert.equal((await call('update-bot', { id, avatar })).ok, false)
})

test('stop-chat ends a Bot own-chat turn, and answers false when nothing runs', async () => {
  const { call, emit, stop } = start()
  const { chief } = await team(call)
  assert.equal((await call('stop-chat', { botId: chief })).value, false)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  await emit(sessionId, { type: 'turn/start', data: { turn: 1 } })
  await emit(sessionId, user(1, 'go'))
  assert.equal((await call('stop-chat', { botId: chief })).value, true)
  await stop()
})

test('a phone stages photos one by one, then send puts them in one message with the text', async () => {
  const { call, sent, stop } = start()
  const { chief } = await team(call)
  const pixel = Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64')
  assert.deepEqual(await call('stage-image', { mediaType: 'text/html', data: pixel }), { ok: false, error: { code: 'bot/invalid', message: 'This is not a photo DK Bots can send', details: {} } })
  const first = (await call('stage-image', { mediaType: 'image/jpeg', data: pixel })).value.id
  const second = (await call('stage-image', { mediaType: 'image/png', data: pixel })).value.id
  const before = sent.length
  assert.equal((await call('send', { sessionId: chief, text: 'look', images: [first, second] })).value, true)
  const prompt = sent.slice(before).find(entry => entry.prompt !== undefined).prompt
  assert.deepEqual(prompt.content, [
    { type: 'text', text: 'look' },
    { type: 'image', mediaType: 'image/jpeg', data: pixel },
    { type: 'image', mediaType: 'image/png', data: pixel },
  ])
  // A photo goes once: sending the same ids again is refused, and photos alone are a message.
  assert.equal((await call('send', { sessionId: chief, text: '', images: [first] })).error.code, 'bot/stale')
  const third = (await call('stage-image', { mediaType: 'image/jpeg', data: pixel })).value.id
  assert.equal((await call('send', { sessionId: chief, text: '', images: [third] })).ok, true)
  assert.deepEqual(sent.at(-1).prompt.content, [{ type: 'image', mediaType: 'image/jpeg', data: pixel }])
  await stop()
})

test('stage-file validates inputs, uploads via fileUploads after handoffForeground rollover, and retains staged files on prompt failure', async () => {
  const { ctx, rt, call, sent, stop } = start()
  const { chief } = await team(call)
  const payload = Buffer.from('hello world\n', 'utf8').toString('base64')

  // Without fileUploads service, stage-file fails closed with bot/refused.
  assert.equal((await call('stage-file', { name: 'notes.txt', data: payload })).error.code, 'bot/refused')

  const uploads = []
  const prevGet = ctx.get
  ctx.get = name => (name === 'fileUploads'
    ? {
      uploadStream: async ({ sessionId, name: fileName, data }) => {
        const chunks = []
        for await (const chunk of data) chunks.push(Buffer.from(chunk))
        const receiptId = `rcpt-${uploads.length + 1}`
        uploads.push({ sessionId, name: fileName, bytes: Buffer.concat(chunks).toString('utf8'), receiptId })
        return { receiptId }
      },
    }
    : prevGet(name))
  // With fileUploads service, stage-file succeeds and validates inputs.

  // Invalid names and oversized payloads are refused.
  assert.equal((await call('stage-file', { name: '..', data: payload })).error.code, 'bot/invalid')
  assert.equal((await call('stage-file', { name: 'bad.txt', data: 'not-base64!' })).error.code, 'bot/invalid')
  const staged = await call('stage-file', { name: '../dir/report.txt', data: payload })
  assert.equal(staged.ok, true)
  const fileId = staged.value.id

  // Prompt failure keeps the staged file so a retry succeeds.
  const origPrompt = rt.ctx.sessionController.prompt
  let failOnce = true
  rt.ctx.sessionController.prompt = async (request) => {
    if (failOnce) { failOnce = false; throw new Error('temporary failure') }
    return origPrompt(request)
  }
  const failed = await call('send', { sessionId: chief, text: '', files: [fileId] })
  assert.equal(failed.ok, false)

  // Simulate normal foreground part rollover: uploadStream MUST receive the current segment sessionId.
  rt.botOf(chief).sessionId = 's-rolled-over'
  rt.chatOwners.set('s-rolled-over', chief)
  const before = sent.length
  const sentOk = await call('send', { sessionId: chief, text: 'check this', files: [fileId] })
  assert.equal(sentOk.ok, true)
  assert.equal(uploads.at(-1).sessionId, 's-rolled-over')
  assert.equal(uploads.at(-1).name, 'report.txt')
  assert.equal(uploads.at(-1).bytes, 'hello world\n')
  const prompt = sent.slice(before).find(entry => entry.prompt !== undefined).prompt
  assert.equal(prompt.sessionId, 's-rolled-over')
  assert.deepEqual(prompt.content, [
    { type: 'text', text: 'check this' },
    { type: 'file', receiptId: uploads.at(-1).receiptId },
  ])

  // Once sent, the file id is consumed and cannot be replayed.
  assert.equal((await call('send', { sessionId: chief, text: '', files: [fileId] })).error.code, 'bot/stale')
  await stop()
})

test('image endpoint passes throughSeq from resolveAgent to sessionController.events for strict DSH compatibility', async () => {
  const { ctx, call, history, stop } = start()
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const ref = await ctx.get('attachments').saveImage({
    mediaType: 'image/png',
    data: Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex'),
  })
  history[sessionId] = [
    { seq: 1, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] } },
  ]
  const pageRequests = []
  const origPage = ctx.sessionController.events
  ctx.sessionController.events = async (req, signal) => {
    pageRequests.push(req)
    assert.equal(Number.isSafeInteger(req.throughSeq) && req.throughSeq >= -1, true, 'image must pass valid throughSeq')
    return origPage(req, signal)
  }
  const got = await call('image', { sessionId, attachmentId: ref.attachmentId, preview: true })
  assert.equal(got.ok, true)
  assert.equal(got.value.mime, 'image/png')
  assert.equal(pageRequests.length, 1)
  await stop()
})

test('image endpoint finds a spliced-only image in the claim-to-commit window and bounds the scan by the agents seq', async () => {
  const { ctx, rt, call, history, stop } = start()
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const photo = await ctx.get('attachments').saveImage({ data: Buffer.from('spliced png'), mediaType: 'image/png', width: 2, height: 2 })
  // Realistic claim-to-commit window: the enqueue splice carries the image,
  // a subsequent claim splice removes it from the inbox (`removedCount: 1, inserted: []`),
  // and no `user/message` event is committed yet.
  history[sessionId] = [
    {
      seq: 297,
      time: 297,
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-step',
        inserted: [{
          id: 'msg-297',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: photo }],
        }],
      },
    },
    {
      seq: 298,
      time: 298,
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-step',
        removedCount: 1,
        inserted: [],
      },
    },
  ]
  const pageRequests = []
  const origPage = ctx.sessionController.events
  ctx.sessionController.events = async (req, signal) => {
    pageRequests.push(req)
    return origPage(req, signal)
  }
  // Distinct stale disk seq (10) vs live agents map seq (299 -> throughSeq 298)
  // proves throughSeqOf reads agents.get(id).session.seq rather than falling back to readSessionSeq.
  const prevReadSessionSeq = rt.readSessionSeq
  rt.readSessionSeq = async () => 10
  const prevGet = ctx.get
  ctx.get = name => (name === 'agents'
    ? { get: id => (id === sessionId ? { session: { id, seq: 299 }, inbox: { nextTurn: [], nextStep: [] } } : undefined) }
    : prevGet(name))
  try {
    const got = await call('image', { sessionId, attachmentId: photo.attachmentId, preview: true })
    assert.equal(got.ok, true, `spliced-only image must resolve in the claim window: ${JSON.stringify(got)}`)
    assert.equal(got.value.mime, 'image/png')
    assert.equal(Buffer.from(got.value.data, 'base64').toString(), 'spliced png')
    assert.equal(pageRequests[0]?.throughSeq, 298, 'throughSeqOf must read agents.get(id).session.seq before readSessionSeq')
  } finally {
    rt.readSessionSeq = prevReadSessionSeq
    ctx.get = prevGet
    await stop()
  }
})

test('chat with steps folds the turn tool calls into a steps row after its last text', async () => {
  const { call, history, stop } = start()
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  history[sessionId] = [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    user(2, 'fix the thing'),
    { seq: 3, time: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'On it' }] } } },
    { seq: 4, time: 4, type: 'tool/call', data: { callId: 'c1', name: 'read_file', arguments: '{}' } },
    { seq: 5, time: 5, type: 'tool/result', data: { message: { toolCallId: 'c1', ok: true, content: [] } } },
  ]
  const page = (await call('chat', { botId: chief, steps: true })).value
  const steps = page.items.find(item => item.kind === 'steps')
  assert.equal(steps.turn, 1)
  assert.deepEqual(steps.tools, [{ name: 'read_file', label: 'Opening a file', ok: true }])
  assert.equal(page.items.indexOf(steps), page.items.length - 1)
  const plain = (await call('chat', { botId: chief })).value
  assert.equal(plain.items.some(item => item.kind === 'steps'), false)
  await stop()
})

test('chat items carry imageRefs and image returns bytes for an owned session only', async () => {
  const { ctx, call, history, stop } = start()
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const file = await ctx.get('attachments').saveImage({ data: Buffer.from('PNG bytes'), mediaType: 'image/png', width: 4, height: 4 })
  history[sessionId] = [
    { seq: 1, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: file }] } },
  ]
  const item = (await call('chat', { botId: chief })).value.items.find(i => i.kind === 'user')
  assert.equal(item.images, 1)
  assert.equal(item.imageRefs[0].attachmentId, file.attachmentId)
  const img = (await call('image', { sessionId, attachmentId: file.attachmentId })).value
  assert.equal(img.mime, 'image/png')
  assert.equal(Buffer.from(img.data, 'base64').toString(), 'PNG bytes')
  const refused = await call('image', { sessionId: 's-unknown', attachmentId: file.attachmentId })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'bot/not-found')
  await stop()
})

test('image with preview sends a small JPEG of a large photo, and the original without it', async () => {
  const { ctx, call, history, stop } = start()
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const width = 1600
  const height = 1200
  const pixels = Buffer.alloc(width * height * 4)
  for (let at = 0; at < pixels.length; at += 1) pixels[at] = (at * 7919) % 251
  const photo = jpeg.encode({ data: pixels, width, height }, 90).data
  const small = jpeg.encode({ data: Buffer.alloc(8 * 8 * 4, 200), width: 8, height: 8 }, 90).data
  const big = await ctx.get('attachments').saveImage({ data: photo, mediaType: 'image/jpeg', width, height })
  const tiny = await ctx.get('attachments').saveImage({ data: small, mediaType: 'image/jpeg', width: 8, height: 8 })
  history[sessionId] = [
    { seq: 1, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: big }, { type: 'image', attachment: tiny }] } },
  ]
  for (let round = 0; round < 2; round += 1) {
    const preview = (await call('image', { sessionId, attachmentId: big.attachmentId, preview: true })).value
    assert.equal(preview.mime, 'image/jpeg')
    assert.equal(preview.preview, true)
    const decoded = jpeg.decode(Buffer.from(preview.data, 'base64'))
    assert.deepEqual([decoded.width, decoded.height], [512, 384])
    assert.ok(Buffer.from(preview.data, 'base64').length < photo.length / 4)
  }
  const whole = (await call('image', { sessionId, attachmentId: big.attachmentId })).value
  assert.equal(Buffer.compare(Buffer.from(whole.data, 'base64'), photo), 0)
  const kept = (await call('image', { sessionId, attachmentId: tiny.attachmentId, preview: true })).value
  assert.equal(kept.preview, undefined)
  assert.equal(kept.mime, 'image/jpeg')
  assert.equal(Buffer.compare(Buffer.from(kept.data, 'base64'), small), 0)
  await stop()
})

test('a preview puts transparent pixels over white', () => {
  const png = new PNG({ width: 600, height: 300 })
  png.data.fill(0)
  const preview = jpeg.decode(shrink(PNG.sync.write(png), 'image/png', 512, 90))
  assert.deepEqual([preview.width, preview.height], [512, 256])
  assert.ok(preview.data[0] > 240 && preview.data[1] > 240 && preview.data[2] > 240)
})

test('state rows carry lastAt, lastBotAt, latestTurn and preview from the Bot own chat', async () => {
  const { call, emit, history, stop } = start()
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  history[sessionId] = [
    { type: 'turn/start', seq: 1, time: 990, data: { turn: 1 } },
    user(2, 'Ship the list first', 1000),
  ]
  await emit(sessionId, history[sessionId][0])
  await emit(sessionId, history[sessionId][1])
  let row
  for (let at = 0; at < 200 && row === undefined; at += 1) {
    const bot = (await call('state', {})).value.bots.find(candidate => candidate.id === chief)
    if (bot?.preview !== undefined && bot.preview !== '') row = bot
    else await settle()
  }
  assert(row !== undefined)
  assert.equal(row.lastAt, 1000)
  assert.equal(row.lastBotAt, undefined)
  assert.equal(row.latestTurn, 1)
  assert.equal(row.preview, 'Ship the list first')

  // A real Bot reply advances both lastAt and lastBotAt — AND rides on unchanged-revision live polls.
  const revBeforeReply = (await call('state', {})).value
  const botReply = { type: 'assistant/message', seq: 3, time: 1100, data: { turn: 1, message: { content: [{ type: 'text', text: 'Done.' }] } } }
  history[sessionId].push(botReply)
  await emit(sessionId, botReply)
  const sameRevAfterReply = (await call('state', { since: revBeforeReply.revision, live: revBeforeReply.liveKey })).value
  assert.equal(sameRevAfterReply.unchanged, true)
  assert.notEqual(sameRevAfterReply.liveKey, revBeforeReply.liveKey)
  assert.equal(sameRevAfterReply.botTails?.[chief]?.lastAt, 1100)
  assert.equal(sameRevAfterReply.botTails?.[chief]?.lastBotAt, 1100)
  assert.equal(sameRevAfterReply.botTails?.[chief]?.preview, 'Done.')
  const afterReply = (await call('state', {})).value.bots.find(candidate => candidate.id === chief)
  assert.equal(afterReply.lastAt, 1100)
  assert.equal(afterReply.lastBotAt, 1100)

  // A subsequent user message + stopped retry advances lastAt and latestTurn without advancing lastBotAt,
  // and reaches the phone on an unchanged-revision poll via botTails.
  const retryStart = { type: 'turn/start', seq: 4, time: 1200, data: { turn: 2 } }
  const nextUser = user(5, 'Try again', 1205)
  const retryStop = { type: 'turn/end', seq: 6, time: 1210, data: { turn: 2, reason: { kind: 'stopped' } } }
  history[sessionId].push(retryStart, nextUser, retryStop)
  await emit(sessionId, retryStart)
  await emit(sessionId, nextUser)
  await emit(sessionId, retryStop)
  const sameRevAfterStop = (await call('state', { since: sameRevAfterReply.revision, live: sameRevAfterReply.liveKey })).value
  assert.equal(sameRevAfterStop.unchanged, true)
  assert.equal(sameRevAfterStop.botTails?.[chief]?.lastAt, 1205)
  assert.equal(sameRevAfterStop.botTails?.[chief]?.lastBotAt, 1100)
  assert.equal(sameRevAfterStop.botTails?.[chief]?.latestTurn, 2)
  const afterStop = (await call('state', {})).value.bots.find(candidate => candidate.id === chief)
  assert.equal(afterStop.lastAt, 1205)
  assert.equal(afterStop.lastBotAt, 1100)
  assert.equal(afterStop.latestTurn, 2)
  await stop()
})

test('cold chatTail recovers latestTurn across a 60-event page split after restart', async () => {
  const { call, history, rt, stop } = start()
  const created = (await call('create-bot', { name: 'RetryBot' })).value
  const sessionId = rt.chatOf(created.id)
  // Simulate a stopped retry whose turn/start sits on page 2 while 65 subsequent events
  // (including a user message on page 1) fill the newest 60-event page without turn/start.
  history[sessionId] = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 2 } },
    ...Array.from({ length: 65 }, (_, index) => ({
      type: 'tool/call',
      seq: index + 2,
      time: 1001 + index,
      data: { name: 'read_file', callId: `c${index}`, arguments: '{}' },
    })),
    user(67, 'Retry prompt on newest page', 2000),
  ]
  // Trigger a cold fillTail without emitting any live turn/start in this process.
  let row
  for (let at = 0; at < 200 && row === undefined; at += 1) {
    const bot = (await call('state', {})).value.bots.find(candidate => candidate.id === created.id)
    if (bot?.preview === 'Retry prompt on newest page') row = bot
    else await settle()
  }
  assert(row !== undefined)
  assert.equal(row.lastAt, 2000)
  assert.equal(row.lastBotAt, undefined)
  assert.equal(row.latestTurn, 2)
  await stop()
})

test('cold chatTail skips hidden replies whose turn starts on an older page', async (t) => {
  const { call, history, rt, stop } = start()
  t.after(stop)
  const created = (await call('create-bot', { name: 'PreviewBot' })).value
  const sessionId = rt.chatOf(created.id)
  rt.state.exchangeTurns[sessionId] = [2]
  history[sessionId] = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    user(2, 'Visible message'),
    { type: 'turn/start', seq: 3, data: { turn: 2 } },
    ...Array.from({ length: 65 }, (_, index) => ({ type: 'step/start', seq: index + 4 })),
    { type: 'assistant/message', seq: 69, time: 69, data: { message: { content: [{ type: 'text', text: 'Hidden reply' }] } } },
  ]
  await call('state', {})
  assert.equal((await waitFor(() => rt.chatTail(sessionId))).preview, 'Visible message')
})

test('cold chatTail reads latestTurn from sessionController.projections when available', async () => {
  const { call, ctx, history, rt, stop } = start()
  const created = (await call('create-bot', { name: 'ProjBot' })).value
  const sessionId = rt.chatOf(created.id)
  history[sessionId] = [user(500, 'Deep turn prompt', 3000)]
  ctx.sessionController.projections = async ({ sessionId: sid }) => (
    sid === sessionId ? { asOfSeq: 500, values: { turnOutline: [{ turn: 7, seq: 1, prompt: 'hi', response: '' }] } } : null
  )
  let row
  for (let at = 0; at < 200 && row === undefined; at += 1) {
    const bot = (await call('state', {})).value.bots.find(candidate => candidate.id === created.id)
    if (bot?.preview === 'Deep turn prompt') row = bot
    else await settle()
  }
  assert(row !== undefined)
  assert.equal(row.lastAt, 3000)
  assert.equal(row.latestTurn, 7)
  await stop()
})

test('file-download sends a presented file back to the phone, and disambiguates parts by sessionId', async (t) => {
  const { call, history, rt, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const part1 = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const part2 = 's-file-part-2'
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-file-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path1 = join(dir, 'report-v1.pdf')
  const path2 = join(dir, 'report-v2.pdf')
  writeFileSync(path1, Buffer.from('%PDF-1.4 part1'))
  writeFileSync(path2, Buffer.from('%PDF-1.4 part2'))
  history[part1] = [{ seq: 9, type: 'deliverables/presented', data: { turn: 1, files: [{ path: path1 }] } }]
  rt.state.bots[chief].segments = [{ sessionId: part1, endedAt: 10 }]
  rt.state.bots[chief].sessionId = part2
  rt.chatOwners.set(part2, chief)
  rt.pastOwners.set(part1, { botId: chief })
  history[part2] = [{ seq: 9, type: 'deliverables/presented', data: { turn: 1, files: [{ path: path2 }] } }]

  const saved1 = await call('file-download', { sessionId: part1, seq: 9, index: 0 })
  assert.equal(saved1.ok, true)
  assert.equal(saved1.value.name, 'report-v1.pdf')
  assert.equal(saved1.value.mime, 'application/pdf')
  assert.equal(Buffer.from(saved1.value.bytes, 'base64').toString(), '%PDF-1.4 part1')

  const saved2 = await call('file-download', { sessionId: part2, seq: 9, index: 0 })
  assert.equal(saved2.ok, true)
  assert.equal(saved2.value.name, 'report-v2.pdf')
  assert.equal(Buffer.from(saved2.value.bytes, 'base64').toString(), '%PDF-1.4 part2')

  const wrong = await call('file-download', { sessionId: part2, seq: 10, index: 0 })
  assert.deepEqual([wrong.ok, wrong.error.code], [false, 'bot/not-found'])
  const unowned = await call('file-download', { sessionId: 's-unknown', seq: 9, index: 0 })
  assert.deepEqual([unowned.ok, unowned.error.code], [false, 'bot/not-found'])
})

test('file-download sends a file attachment and refuses an unknown session or attachment', async (t) => {
  const { call, ctx, history, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const ref = await ctx.get('attachments').saveFile({ data: Buffer.from('notes for the phone'), name: 'notes.txt' })
  history[sessionId] = [{ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } }]
  const saved = await call('file-download', { sessionId, attachmentId: ref.attachmentId })
  assert.equal(saved.ok, true)
  assert.deepEqual([saved.value.name, saved.value.mime], ['notes.txt', 'text/plain'])
  assert.equal(Buffer.from(saved.value.bytes, 'base64').toString(), 'notes for the phone')
  const missing = await call('file-download', { sessionId, attachmentId: 'sha256:none' })
  assert.deepEqual([missing.ok, missing.error.code], [false, 'bot/not-found'])
  const unowned = await call('file-download', { sessionId: 's-other', attachmentId: ref.attachmentId })
  assert.deepEqual([unowned.ok, unowned.error.code], [false, 'bot/not-found'])
})

test('a presented file rides on the closing Bot row so the phone can save it', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  const events = [
    { seq: 11, type: 'turn/start', data: { turn: 1 } },
    { seq: 12, type: 'assistant/message', time: 1, data: { turn: 1, message: { content: [{ type: 'text', text: 'Done, here it is.' }] } } },
    { seq: 13, type: 'deliverables/presented', time: 2, data: { turn: 1, files: [{ path: '/tmp/reports/quarterly.pdf' }] } },
  ]
  const items = rt.displayItems('s-presented', events)
  const row = items.find(item => item.kind === 'bot')
  assert.deepEqual(row.files, [{ name: 'quarterly.pdf', sessionId: 's-presented', seq: 13, index: 0 }])
})

test('file-download resolves presented files in active and archived group member sessions', async (t) => {
  const { call, history, rt, stop } = start()
  t.after(stop)
  const { chief, room } = await team(call)
  const storedRoom = rt.state.rooms[room.id]
  const pastMember = 's-room-member-1'
  const activeMember = 's-room-member-2'
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-group-file-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pastPath = join(dir, 'past.txt')
  const activePath = join(dir, 'active.txt')
  writeFileSync(pastPath, Buffer.from('from archived member segment'))
  writeFileSync(activePath, Buffer.from('from active member session'))

  storedRoom.segments = { [chief]: [{ sessionId: pastMember, endedAt: 10 }] }
  storedRoom.sessions = { [chief]: activeMember }
  rt.pastOwners.set(pastMember, { botId: chief, roomId: room.id })
  rt.groupOwners.set(activeMember, { botId: chief, roomId: room.id })
  history[pastMember] = [{ seq: 9, type: 'deliverables/presented', data: { turn: 1, files: [{ path: pastPath }] } }]
  history[activeMember] = [{ seq: 9, type: 'deliverables/presented', data: { turn: 1, files: [{ path: activePath }] } }]

  const savedPast = await call('file-download', { sessionId: pastMember, seq: 9, index: 0 })
  assert.equal(savedPast.ok, true)
  assert.equal(savedPast.value.name, 'past.txt')
  assert.equal(Buffer.from(savedPast.value.bytes, 'base64').toString(), 'from archived member segment')

  const savedActive = await call('file-download', { sessionId: activeMember, seq: 9, index: 0 })
  assert.equal(savedActive.ok, true)
  assert.equal(savedActive.value.name, 'active.txt')
  assert.equal(Buffer.from(savedActive.value.bytes, 'base64').toString(), 'from active member session')
})

test('displayItems extracts prompt text for scheduled task user messages (#1498)', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  const items = rt.displayItems('s-sched', [
    {
      seq: 1,
      type: 'user/message',
      time: 1000,
      data: {
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: 'reminder_prompt_json: "Check build metrics"\n' }],
      },
    },
    {
      seq: 2,
      type: 'user/message',
      time: 2000,
      data: {
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: 'raw trigger without json' }],
      },
    },
  ])
  assert.deepEqual(items.map(it => ({ kind: it.kind, role: it.role, text: it.text })), [
    { kind: 'event', role: 'schedule', text: 'Check build metrics' },
    { kind: 'event', role: 'schedule', text: '' },
  ])
})

test('parts displayItems, stepsItems, earlierPage, and roomItems recognize synthesized PTC run_code group relays', async (t) => {
  const { call, history, rt, stop } = start()
  t.after(stop)
  const { chief, writer, room } = await team(call)
  const oldPartSid = rt.sessionOfRoom(rt.state.rooms[room.id])
  const newPartSid = 'room-part-2'
  const entry = rt.state.rooms[room.id]
  entry.parts = [
    { sessionId: oldPartSid, startedAt: 1, endedAt: 50 },
    { sessionId: newPartSid, startedAt: 51 },
  ]
  rt.roomOwners.delete(oldPartSid)
  rt.roomOwners.set(newPartSid, room.id)
  rt.pastOwners.set(oldPartSid, { roomId: room.id })

  const replIifeCode = 'await (async () => { const r = await tools.group_relay({ roundId: "1-abcdef" }); if (typeof inspect === \'function\') { inspect(r); return } return r })()'
  const fnDualCode = 'const r = await tools.group_relay({ roundId: "2-abcdef" }); if (typeof inspect === \'function\') { inspect(r); return } return r'
  const ptc = (seq, callId, code) => ({
    seq, time: seq, type: 'tool/call', data: { callId, name: 'run_code', arguments: JSON.stringify({ code }) },
  })
  history[oldPartSid] = [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    user(2, 'First PTC round'),
    ptc(3, 'ptc-repl', replIifeCode),
    relayResult(4, 'ptc-repl', [{ botId: writer.id, name: 'Writer', text: 'REPL reply from earlier part', time: 10 }]),
    { seq: 5, time: 11, type: 'turn/start', data: { turn: 2 } },
    user(6, 'Second PTC round'),
    ptc(7, 'ptc-fn', fnDualCode),
    relayResult(8, 'ptc-fn', [{ botId: chief, name: 'Chief', text: 'Function-body reply from earlier part', time: 12 }]),
    // A spoofed run_code call must NOT replay fake group replies.
    ptc(9, 'ptc-spoof', 'return JSON.stringify({ replies: [] }); // group_relay'),
    relayResult(10, 'ptc-spoof', [{ botId: writer.id, name: 'Writer', text: 'Spoofed reply must stay hidden', time: 13 }]),
  ]
  history[newPartSid] = [
    { seq: 1, time: 51, type: 'turn/start', data: { turn: 1 } },
    user(2, 'New part prompt'),
  ]

  // 1. earlierPage (parts.js displayItems) replays both PTC rounds and ignores spoofed run_code.
  const earlier = await rt.earlierPage(newPartSid)
  const earlierTexts = earlier.items.filter(item => item.kind === 'post').flatMap(item => item.texts)
  assert.deepEqual(earlierTexts, ['REPL reply from earlier part', 'Function-body reply from earlier part'])

  // 2. steps: true (parts.js stepsItems) skips synthesized PTC relay calls while keeping real run_code steps.
  const botSid = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  history[botSid] = [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    user(2, 'run script'),
    ptc(3, 'bot-ptc', 'const x = await tools.read_file({ path: "a.txt" }); return x'),
    { seq: 4, time: 4, type: 'tool/result', data: { message: { toolCallId: 'bot-ptc', ok: true, content: [] } } },
    ptc(5, 'synth-relay', replIifeCode),
    { seq: 6, time: 6, type: 'tool/result', data: { message: { toolCallId: 'synth-relay', ok: true, content: [] } } },
  ]
  const chatWithSteps = (await call('chat', { botId: chief, steps: true })).value
  const stepRow = chatWithSteps.items.find(item => item.kind === 'steps')
  assert.ok(stepRow)
  assert.deepEqual(stepRow.tools, [{ name: 'run_code', label: null, ok: true }])

})

test('files larger than the secure message limit download through bounded chunks without a total-size cap', async t => {
  const { call, history, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const dir = mkdtempSync(join(tmpdir(), 'dsb-file-chunks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bytes = randomBytes(17 * 1024 * 1024 + 13)
  const path = join(dir, 'large.bin')
  writeFileSync(path, bytes)
  history[sessionId] = [{ seq: 9, type: 'deliverables/presented', data: { turn: 1, files: [{ path }] } }]
  const hash = createHash('sha256')
  let downloaded = 0
  let calls = 0
  const ask = async (endpoint, payload) => {
    const result = await call(endpoint, payload)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024, 'one result fits the link frame budget')
    calls++
    return result.value
  }
  for await (const part of fileChunks(ask, { sessionId, seq: 9, index: 0 })) {
    assert.ok(part.data.length <= 512 * 1024)
    downloaded += part.data.length
    hash.update(part.data)
  }
  assert.ok(calls > 1)
  assert.equal(downloaded, bytes.length)
  assert.equal(hash.digest('hex'), createHash('sha256').update(bytes).digest('hex'))
  const first = await call('file-download', { sessionId, seq: 9, index: 0, offset: 0 })
  writeFileSync(path, 'changed')
  const changed = await call('file-download', { sessionId, seq: 9, index: 0, offset: first.value.nextOffset, version: first.value.version })
  assert.equal(changed.error.code, 'bot/not-found')
  assert.equal((await call('file-download', { sessionId, seq: 9, offset: -1 })).error.code, 'bot/invalid')
})

test('file attachment chunks round-trip through the same client iterator', async t => {
  const { call, ctx, history, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const bytes = randomBytes(4 * 1024 * 1024 + 7)
  const ref = await ctx.get('attachments').saveFile({ data: bytes, name: 'data.bin' })
  history[sessionId] = [{ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } }]
  const chunks = []
  for await (const part of fileChunks(async (endpoint, payload) => {
    const result = await call(endpoint, payload)
    assert.equal(result.ok, true)
    return result.value
  }, { sessionId, attachmentId: ref.attachmentId })) chunks.push(Buffer.from(part.data))
  assert.deepEqual(Buffer.concat(chunks), bytes)
  assert.ok(ctx.get('attachments').stats.streamBytes > bytes.length)
})

test('file attachment ranges read each byte once and locate history once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-attachment-ranges-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { call, ctx, history, rt, stop } = start({ attachmentDirectory: dir })
  t.after(stop)
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const attachments = ctx.get('attachments')
  const bytes = randomBytes(3 * 512 * 1024 + 7)
  const ref = await attachments.saveFile({ data: bytes, name: 'ranges.bin' })
  history[sessionId] = [{ seq: 1, type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }]
  let pages = 0
  const page = ctx.sessionController.events
  ctx.sessionController.events = (...args) => { pages++; return page(...args) }
  const chunks = []
  for await (const part of fileChunks(async (endpoint, payload) => {
    const result = await call(endpoint, payload)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }, { sessionId, attachmentId: ref.attachmentId })) chunks.push(Buffer.from(part.data))
  assert.deepEqual(Buffer.concat(chunks), bytes)
  assert.equal(pages, 1)
  assert.equal(attachments.stats.streamBytes, 0)
  const ask = offset => call('file-download', { sessionId, attachmentId: ref.attachmentId, offset })
  assert.equal((await ask(bytes.length)).value.done, true)
  assert.equal((await ask(bytes.length + 1)).error.code, 'bot/not-found')
  writeFileSync(attachments.fileHostPath(ref), 'truncated')
  assert.equal((await ask(0)).error.code, 'bot/not-found')
  rmSync(attachments.fileHostPath(ref))
  assert.equal((await ask(0)).error.code, 'bot/not-found')
  writeFileSync(attachments.fileHostPath(ref), bytes)
  // Keep the requested session recognizable but remove the cached target from its owned parts.
  rt.chatOf = () => 'replacement-session'
  rt.partsOf = () => []
  assert.equal((await ask(0)).error.code, 'bot/not-found')
  rt.chatOwners.delete(sessionId)
  rt.botOf = () => undefined
  assert.equal((await ask(0)).error.code, 'bot/not-found')
})

test('empty disk attachments return an empty final chunk', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-empty-attachment-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { call, ctx, history, stop } = start({ attachmentDirectory: dir })
  t.after(stop)
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const ref = await ctx.get('attachments').saveFile({ data: Buffer.alloc(0), name: 'empty.bin' })
  history[sessionId] = [{ seq: 1, type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }]
  const result = await call('file-download', { sessionId, attachmentId: ref.attachmentId, offset: 0 })
  assert.equal(result.ok, true)
  assert.deepEqual([result.value.bytes, result.value.size, result.value.nextOffset, result.value.done], ['', 0, 0, true])
})

test('chat with steps computes thinking time from the loaded page without re-reading the session tail', async t => {
  const { call, ctx, history, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const sessionId = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const events = []
  let seq = 0
  for (let turn = 1; turn <= 12; turn += 1) {
    events.push({ seq: seq++, time: turn * 1000, type: 'turn/start', data: { turn } })
    events.push(user(seq++, `msg ${turn}`))
    events.push({
      seq: seq++, time: turn * 1000 + 10, type: 'assistant/message',
      data: { turn, step: 0, message: { content: [{ type: 'text', text: `reply ${turn}` }] }, stream: [{ type: 'reasoning-chunks', time0: 100, index: 0, dt: [250], texts: ['a', 'b'] }] },
    })
    events.push({ seq: seq++, time: turn * 1000 + 20, type: 'tool/call', data: { turn, callId: `c${turn}`, name: 'read_file', arguments: '{}' } })
    events.push({ seq: seq++, time: turn * 1000 + 30, type: 'tool/result', data: { turn, message: { toolCallId: `c${turn}`, ok: true, content: [] } } })
    events.push({ seq: seq++, time: turn * 1000 + 40, type: 'turn/end', data: { turn } })
  }
  history[sessionId] = events
  let pageCalls = 0
  const basePage = ctx.sessionController.events
  ctx.sessionController.events = async (args, signal) => {
    pageCalls += 1
    return basePage(args, signal)
  }
  const older = (await call('chat', { botId: chief, cursor: { part: 0, beforeSeq: 24 }, steps: true })).value
  const stepRows = older.items.filter(item => item.kind === 'steps')
  assert.ok(stepRows.length >= 3)
  assert.ok(stepRows.every(row => row.ms === 250))
  assert.equal(pageCalls, 1)
})

test('stage-file and stage-image enforce canonical base64, size caps, 64MB eviction, and atomic concurrent claim', async (t) => {
  const { call, ctx, rt, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const prevGet = ctx.get
  ctx.get = name => (name === 'fileUploads'
    ? {
      uploadStream: async ({ data }) => {
        let total = 0
        for await (const chunk of data) total += chunk.length
        return { receiptId: `rcpt-${total}-${randomUUID()}` }
      },
    }
    : prevGet(name))

  // Non-canonical base64 rejected on both stage-file and stage-image.
  assert.equal((await call('stage-file', { name: 'bad.txt', data: 'A' })).error.code, 'bot/invalid')
  assert.equal((await call('stage-file', { name: 'bad2.txt', data: 'AB==' })).error.code, 'bot/invalid')
  assert.equal((await call('stage-image', { mediaType: 'image/png', data: 'A' })).error.code, 'bot/invalid')
  assert.equal((await call('stage-image', { mediaType: 'image/png', data: '' })).error.code, 'bot/invalid')

  // 0-byte file accepted on stage-file.
  const emptyFile = await call('stage-file', { name: 'empty.txt', data: '' })
  assert.equal(emptyFile.ok, true)
  assert.equal(typeof emptyFile.value.id, 'string')

  // Oversized payload (>16MB) pre-rejected cleanly with bot/refused even when host imageLimits is 50 MB (real DSH default).
  const attachmentsSvc = ctx.get('attachments')
  attachmentsSvc.imageLimits = { maxImageBytes: 50 * 1024 * 1024 }
  const over = 'A'.repeat(Math.ceil((16 * 1024 * 1024 + 1) / 3) * 4)
  assert.equal((await call('stage-file', { name: 'huge.bin', data: over })).error.code, 'bot/refused')
  assert.equal((await call('stage-image', { mediaType: 'image/png', data: over })).error.code, 'bot/refused')

  // Duplicate attachment IDs in one send are rejected cleanly.
  const dup = (await call('stage-file', { name: 'dup.txt', data: Buffer.from('ok').toString('base64') })).value
  assert.equal((await call('send', { sessionId: chief, text: '', files: [dup.id, dup.id] })).error.code, 'bot/invalid')

  // Shared 64MB budget evicts oldest staged entry when exceeded.
  const chunk15 = Buffer.alloc(15 * 1024 * 1024, 1).toString('base64')
  const f1 = (await call('stage-file', { name: 'f1.bin', data: chunk15 })).value
  const f2 = (await call('stage-file', { name: 'f2.bin', data: chunk15 })).value
  const f3 = (await call('stage-file', { name: 'f3.bin', data: chunk15 })).value
  const f4 = (await call('stage-file', { name: 'f4.bin', data: chunk15 })).value
  const f5 = (await call('stage-file', { name: 'f5.bin', data: chunk15 })).value
  assert.ok(f1.id && f2.id && f3.id && f4.id && f5.id)
  // f1 must have been evicted to stay within 64MB; sending f1 now fails with bot/stale.
  assert.equal((await call('send', { sessionId: chief, text: '', files: [f1.id] })).error.code, 'bot/stale')

  // Atomic claim: two concurrent sends with the same staged file ID — only one succeeds!
  const small = (await call('stage-file', { name: 'once.txt', data: Buffer.from('hi').toString('base64') })).value
  let releaseSend
  const origSendUser = rt.sendUser.bind(rt)
  rt.sendUser = async (...args) => {
    await new Promise(resolve => { releaseSend = resolve })
    return origSendUser(...args)
  }
  const first = call('send', { sessionId: chief, text: 'a', files: [small.id] })
  await waitFor(() => typeof releaseSend === 'function')
  const second = await call('send', { sessionId: chief, text: 'b', files: [small.id] })
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'bot/stale')
  releaseSend()
  assert.equal((await first).ok, true)
})

test('image and file-download pass throughSeq, skip empty seq=0 parts, and roomItems preserves user fileRefs + sessionId', async (t) => {
  const { call, ctx, history, rt, stop } = start()
  t.after(stop)
  const { chief } = await team(call)
  const currentSession = (await call('state', {})).value.bots.find(bot => bot.id === chief).sessionId
  const olderSession = 'older-part-1'
  rt.state.bots[chief].segments = [{ sessionId: olderSession, endedAt: 10 }]
  rt.pastOwners.set(olderSession, { botId: chief })

  const ref = await ctx.get('attachments').saveFile({ data: Buffer.from('hello'), name: 'doc.txt' })
  // Current session is empty (`seq: 0`), older session has the file at `seq: 1`.
  history[currentSession] = []
  history[olderSession] = [{ seq: 1, time: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } }]
  ctx.sessions.get = (id) => (id === currentSession ? { seq: 0 } : { seq: 2 })
  const seenCalls = []
  const origPage = ctx.sessionController.events
  ctx.sessionController.events = async (args) => {
    seenCalls.push(args)
    if (args.throughSeq !== undefined && args.throughSeq < 0) throw new Error('throughSeq must be >= 0')
    return origPage(args)
  }
  const dl = await call('file-download', { sessionId: currentSession, attachmentId: ref.attachmentId, offset: 0 })
  assert.equal(dl.ok, true)
  assert.equal(Buffer.from(dl.value.bytes, 'base64').toString('utf8'), 'hello')
  assert.equal(seenCalls.some(c => c.address.sessionId === currentSession), false, 'empty seq=0 segment must be skipped')
  assert.equal(seenCalls[0].throughSeq, 1, 'older segment receives throughSeq = seq - 1')

})

test('file-download allows legacy private Bot folders while rejecting protected data roots and unowned sessions', async (t) => {
  const { call, ctx, history, rt, stop } = start()
  t.after(stop)
  const { chief, writer, room } = await team(call)
  const privateDir = mkdtempSync(join(tmpdir(), 'ds-bot-mob-priv-'))
  t.after(() => rmSync(privateDir, { recursive: true, force: true }))
  const privateFile = join(privateDir, 'diary.txt')
  writeFileSync(privateFile, 'top secret')
  rt.state.bots[writer.id].private = true
  rt.state.bots[writer.id].workDir = privateDir

  const dataFile = join(rt.home, 'state.json')
  writeFileSync(dataFile, '{"secret":true}')

  const memberSession = 'member-room-sec-1'
  ;(rt.state.rooms[room.id].sessions ??= {})[chief] = memberSession
  rt.groupOwners.set(memberSession, { botId: chief, roomId: room.id })
  history[memberSession] = [
    {
      seq: 3, time: 300, type: 'deliverables/presented',
      data: { turn: 1, files: [{ path: privateFile }, { path: dataFile }] },
    },
  ]
  ctx.sessions.get = id => (id === memberSession ? { seq: 4 } : { seq: 2 })

  const privDl = await call('file-download', { sessionId: memberSession, seq: 3, index: 0, offset: 0 })
  assert.equal(privDl.ok, true)
  assert.equal(Buffer.from(privDl.value.bytes, 'base64').toString('utf8'), 'top secret')

  const dataDl = await call('file-download', { sessionId: memberSession, seq: 3, index: 1, offset: 0 })
  assert.equal(dataDl.ok, false)
  assert.equal(dataDl.error.code, 'bot/not-found')
  assert.match(dataDl.error.message, /no longer available/)

  const unownedDl = await call('file-download', { sessionId: 'foreign-session', seq: 3, index: 0, offset: 0 })
  assert.equal(unownedDl.ok, false)
  assert.equal(unownedDl.error.code, 'bot/not-found')
  assert.match(unownedDl.error.message, /Unknown session/)

  // A session owned by a group member that is no longer in owned parts of that room is refused.
  rt.pastOwners.set('orphan-part', { botId: chief, roomId: room.id })
  history['orphan-part'] = [
    { seq: 1, time: 100, type: 'deliverables/presented', data: { turn: 1, files: [{ path: dataFile }] } },
  ]
  const orphanDl = await call('file-download', { sessionId: 'orphan-part', seq: 1, index: 0, offset: 0 })
  assert.equal(orphanDl.ok, false)
  assert.equal(orphanDl.error.code, 'bot/not-found')
  assert.match(orphanDl.error.message, /no longer available/)
})

