import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { generateToken } from '../src/edge/auth.js'
import { createEdgeGatewayServer } from '../src/edge/server.js'
import {
  createRtBackend,
  decodeMessageCursor,
  decodeOlderCursor,
  encodeMessageCursor,
  encodeOlderCursor,
  install as installEdgeGateway,
} from '../src/host/edge-gateway.js'

function createFakeBackend() {
  const listeners = new Set()
  const sentMessages = []
  const stoppedBots = []
  let writable = true
  const bots = [
    { id: 'b1', name: 'PrivateBot', role: '助理', color: 'blue', avatarShape: 'whale', isMain: true, capabilities: ['search'], model: 'deepseek-v4', running: false, lastPreview: 'hi', cursor: 'cur-1' },
    { id: 'b2', name: 'SharedBot', role: '团队', color: 'emerald', avatarShape: 'leaf', running: false, lastPreview: '', cursor: 'cur-2' },
    { id: 'b3', name: 'SecretOtherBot', role: '机密', color: 'red', running: false, lastPreview: 'nope', cursor: 'cur-3' },
  ]
  const backend = {
    kind: 'fake',
    apiVersion: 1,
    getHostState: () => ({ writable, readOnlyReason: writable ? null : 'readonly', revision: 7 }),
    onWriteLeaseChanged: () => () => {},
    listBots: async () => bots,
    getBot: async id => bots.find(b => b.id === id) ?? null,
    sendMessage: async (req) => {
      sentMessages.push(req)
      return { botId: req.botId, sessionId: `sess-${req.botId}`, requestId: req.requestId, alreadyAdmitted: false, durable: true }
    },
    stopBot: async (botId) => { stoppedBots.push(botId); return true },
    listMessagesAfter: async (botId, opts) => {
      if (opts.cursor === 'bad-cursor' || opts.before === 'bad-cursor') {
        throw Object.assign(new Error('Invalid cursor'), { code: 'bot/invalid' })
      }
      return {
        botId,
        sessionId: 'sess-new',
        sessionChanged: Boolean(opts.cursor === 'old-cursor'),
        items: [{ kind: 'bot', seq: 5, turn: 1, text: 'delta reply', time: 123 }],
        cursor: 'new-cursor',
        hasMore: false,
        olderCursor: null,
        hasOlder: false,
        running: false,
      }
    },
    getBotSettings: async (botId) => {
      const bot = bots.find(b => b.id === botId)
      if (!bot) return null
      return {
        bot: {
          ...bot,
          instructions: bot.instructions ?? '',
          workDir: bot.workDir ?? '',
          extraDirs: [],
          onlyMain: Boolean(bot.isMain),
          pinned: Boolean(bot.pinned),
          hidden: Boolean(bot.hidden),
          packs: bot.packs ?? [],
        },
        models: [{ ref: 'deepseek/deepseek-v4', provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-v4', name: 'DeepSeek V4', needsKey: false, reasoning: null }],
        defaultModel: 'deepseek/deepseek-v4',
        permissions: { defaultPreset: 'workspace', options: [{ value: 'workspace', name: 'Workspace', description: 'Safe workspace write' }] },
        capabilities: [{ name: 'search', kind: 'skill', description: 'Web search', builtin: false }],
        memoryEnabled: true,
        schedulesAvailable: true,
      }
    },
    updateBotSettings: async (botId, patch) => {
      const bot = bots.find(b => b.id === botId)
      if (!bot) return null
      if (patch.name !== undefined) bot.name = patch.name
      if (patch.role !== undefined) bot.role = patch.role
      if (patch.instructions !== undefined) bot.instructions = patch.instructions
      if (patch.color !== undefined) bot.color = patch.color
      if (patch.avatar?.shape) bot.avatarShape = patch.avatar.shape
      if (patch.model !== undefined) bot.model = patch.model
      if (patch.permission !== undefined) bot.permission = patch.permission
      if (patch.pinned !== undefined) bot.pinned = patch.pinned
      if (patch.isMain !== undefined) bot.isMain = patch.isMain
      return backend.getBotSettings(botId)
    },
    setBotCapability: async (botId, body) => {
      const bot = bots.find(b => b.id === botId)
      if (!bot) return null
      const caps = new Set(bot.capabilities ?? [])
      if (body.attached && body.mode !== 'catalog') caps.add(body.name)
      else caps.delete(body.name)
      bot.capabilities = [...caps]
      return backend.getBotSettings(botId)
    },
    listBotMemory: async () => ({ enabled: true, entries: [{ scope: 'own', file: 'm1.md', name: 'Pref', text: 'Chinese', pinned: false }] }),
    mutateBotMemory: async (_botId, body) => ({ enabled: true, entries: body.action === 'forget' ? [] : [{ scope: body.scope ?? 'own', file: 'm1.md', name: 'Pref', text: body.text || 'Chinese', pinned: body.pin === true }] }),
    listBotSchedules: async botId => ({ available: true, canPause: true, tasks: [{ id: `t-${botId}`, botId, sessionId: `sess-${botId}`, title: 'Daily', prompt: 'hi', kind: 'daily', status: 'active' }] }),
    mutateBotSchedule: async (botId, body) => ({ available: true, canPause: true, tasks: body.action === 'delete' ? [] : [{ id: `t-${botId}`, botId, sessionId: `sess-${botId}`, title: body.title || 'Daily', status: body.active === false ? 'paused' : 'active' }] }),
    startNewPart: async botId => ({ ok: true, botId }),
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
  }
  return {
    backend,
    sentMessages,
    stoppedBots,
    setWritable: (v) => { writable = v },
    emit: (ev) => { for (const fn of listeners) fn(ev) },
  }
}

test('full HTTP contract: 7 /v1/* endpoints, safe static PWA routes, CSP headers, and strict 404s', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-http-'))
  const fake = createFakeBackend()
  const pushes = []
  const gw = createEdgeGatewayServer({
    dbPath: join(dir, 'gateway.sqlite'),
    backend: fake.backend,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackPush: true,
    fetchFn: async (url, init) => {
      pushes.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200 }
    },
  })
  const port = await gw.start()
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 0. Static PWA shell served unauthenticated with strict CSP and no data leakage
  const indexRes = await fetch(`${base}/`)
  assert.equal(indexRes.status, 200)
  assert.equal(indexRes.headers.get('cache-control'), 'no-store')
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/)
  assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(indexRes.headers.get('referrer-policy'), 'no-referrer')
  assert.match(indexRes.headers.get('content-security-policy') || '', /script-src 'self'/)
  assert.match(indexRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/)
  const indexHtml = await indexRes.text()
  assert.equal(indexHtml.includes('SecretOtherBot'), false)
  assert.equal(indexHtml.includes('PrivateBot'), false)
  assert.equal(indexHtml.includes('id="login-form"'), true)
  assert.equal(/\sstyle=/i.test(indexHtml), false)
  assert.equal(/<style[\s>]/i.test(indexHtml), false)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false)

  for (const asset of ['/manifest.webmanifest', '/icon.svg', '/styles.css', '/styles.css?v=3', '/markdown.js', '/app.js', '/app.js?v=3']) {
    const res = await fetch(`${base}${asset}`)
    assert.equal(res.status, 200, `expected 200 for ${asset}`)
  }

  // 0b. /v1/ui-kit unauthenticated shared DS-Bot visual catalog without business leakage
  const kitRes = await fetch(`${base}/v1/ui-kit`)
  assert.equal(kitRes.status, 200)
  const kitRaw = await kitRes.text()
  assert.equal(kitRaw.includes('PrivateBot'), false)
  assert.equal(kitRaw.includes('SecretOtherBot'), false)
  const kit = JSON.parse(kitRaw)
  assert.ok(kit.themes?.deepseek && kit.themes?.paper)
  assert.ok(kit.inks?.deepseek)
  assert.ok(kit.shapes?.['dk-pebble'] && kit.shapes?.whale)
  assert.ok(Array.isArray(kit.pickerShapes) && kit.pickerShapes.length > 0)
  assert.ok(Array.isArray(kit.characterColors) && kit.characterColors.includes('aurora'))
  assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405)
  const webRedirect = await fetch(`${base}/web/?bot=b1&run=r1`, { redirect: 'manual' })
  assert.equal(webRedirect.status, 302)
  assert.equal(webRedirect.headers.get('location'), '/?bot=b1&run=r1')
  assert.equal((await fetch(`${base}/../package.json`)).status, 404)
  assert.equal((await fetch(`${base}/api/bot`)).status, 404)
  assert.equal((await fetch(`${base}/admin`)).status, 404)

  gw.store.createUser({ id: 'u1', name: 'Alice' })
  gw.store.createUser({ id: 'u2', name: 'Bob' })
  const aliceTok = generateToken()
  gw.store.createToken({ id: 'ta', userId: 'u1', label: 'iphone', tokenHash: aliceTok.tokenHash, tokenPrefix: aliceTok.tokenPrefix })
  gw.store.grantBot({ userId: 'u1', botId: 'b1' })
  gw.store.grantBot({ userId: 'u1', botId: 'b2', shared: true })
  gw.store.grantBot({ userId: 'u2', botId: 'b2', shared: true })
  const headers = { authorization: `Bearer ${aliceTok.raw}`, 'content-type': 'application/json' }

  // 1. /v1/health unauthenticated
  const health = await fetch(`${base}/v1/health`).then(r => r.json())
  assert.deepEqual(health, { ok: true, writable: true })

  // 2. /v1/sync returns only authorized Bots with safe display metadata
  const sync = await fetch(`${base}/v1/sync`, { headers }).then(r => r.json())
  assert.deepEqual(sync.bots.map(b => b.id), ['b1', 'b2'])
  assert.equal(sync.bots[0].color, 'blue')
  assert.equal(sync.bots[0].role, '助理')
  assert.equal(sync.bots[0].isMain, true)
  assert.deepEqual(sync.bots[0].capabilities, ['search'])
  assert.deepEqual(sync.activeRuns, [])
  assert.equal('workDir' in sync.bots[0], false)

  // 3. Unauthorized Bot and config routes return 404
  assert.equal((await fetch(`${base}/v1/bots/b3/turns`, { method: 'POST', headers, body: '{"text":"hi"}' })).status, 404)
  assert.equal((await fetch(`${base}/v1/bots`, { method: 'POST', headers, body: '{"name":"x"}' })).status, 404)
  assert.equal((await fetch(`${base}/v1/bots/b1`, { method: 'PATCH', headers, body: '{"name":"y"}' })).status, 404)
  assert.equal((await fetch(`${base}/v1/bots/b1`, { method: 'DELETE', headers })).status, 404)
  const unconfFeishu = await fetch(`${base}/v1/push/target`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ driver: 'feishu', openId: 'ou_alice01' }),
  })
  assert.equal(unconfFeishu.status, 400)
  assert.equal((await unconfFeishu.json()).errorCode, 'edge/feishu-not-configured')

  // 4. Bind Bark push target with webBaseUrl + test flag
  const pushRes = await fetch(`${base}/v1/push/target`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      url: 'http://127.0.0.1:9999/key1',
      webBaseUrl: 'http://127.0.0.1:17910',
      privacyMode: 'preview',
      test: true,
    }),
  }).then(r => r.json())
  assert.equal(pushRes.testSent, true)
  assert.equal(pushRes.webBaseUrl, 'http://127.0.0.1:17910')
  assert.equal(pushes.length, 1)

  // 5. Fast sync turn returns 200 immediately and suppresses duplicate Bark push
  const syncTurnPromise = fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'idem-fast-1' },
    body: JSON.stringify({
      text: 'quick question',
      mode: 'steer',
      imageBase64: Buffer.from('fakeimg').toString('base64'),
      imageMime: 'image/png',
      waitMs: 5000,
    }),
  })
  await new Promise(r => setTimeout(r, 30))
  const fastMsg = fake.sentMessages.at(-1)
  assert.equal(fastMsg.mode, 'steer')
  assert.equal(fastMsg.text, 'quick question')
  assert.equal(fastMsg.images.length, 1)
  fake.emit({
    type: 'turn.completed',
    botId: 'b1',
    sessionId: 'sess-b1',
    turn: 1,
    requestIds: [fastMsg.requestId],
    reply: 'fast answer',
    seq: 10,
  })
  const syncTurnRes = await syncTurnPromise
  assert.equal(syncTurnRes.status, 200)
  const syncTurnBody = await syncTurnRes.json()
  assert.equal(syncTurnBody.reply, 'fast answer')
  assert.equal(pushes.length, 1)

  // Idempotency replay
  const replay = await fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'idem-fast-1' },
    body: JSON.stringify({ text: 'quick question' }),
  }).then(r => r.json())
  assert.equal(replay.runId, syncTurnBody.runId)
  assert.equal(fake.sentMessages.length, 1)

  // 6. Slow turn returns 202 and sends Bark push with Web PWA deep link
  const slowRes = await fetch(`${base}/v1/bots/b2/turns`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'slow task', waitMs: 50 }),
  })
  assert.equal(slowRes.status, 202)
  const slowBody = await slowRes.json()
  const slowMsg = fake.sentMessages.at(-1)
  assert.equal(slowMsg.text, '[Alice] slow task')
  fake.emit({
    type: 'turn.completed',
    botId: 'b2',
    sessionId: 'sess-b2',
    turn: 2,
    requestIds: [slowMsg.requestId],
    reply: 'done in background',
    seq: 20,
  })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(pushes.length, 2)
  assert.equal(pushes[1].body.url, `http://127.0.0.1:17910/?bot=b2&run=${slowBody.runId}`)
  const plainText = await fetch(`${base}/v1/runs/${slowBody.runId}?format=text`, { headers }).then(r => r.text())
  assert.equal(plainText, 'done in background')

  // 6b. Bind Bark push target with AES secret and verify GET /v1/push/target redacts secret and deviceKey
  const encRes = await fetch(`${base}/v1/push/target`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      url: 'http://127.0.0.1:9999/key1',
      webBaseUrl: 'http://127.0.0.1:17910',
      privacyMode: 'preview',
      secret: '16-byte-secret!!',
      test: false,
    }),
  }).then(r => r.json())
  assert.equal(encRes.ok, true)
  const pushGetRaw = await fetch(`${base}/v1/push/target`, { headers }).then(r => r.text())
  assert.equal(pushGetRaw.includes('16-byte-secret!!'), false)
  assert.equal(pushGetRaw.includes('key1'), false)
  const pushGet = JSON.parse(pushGetRaw)
  assert.equal(pushGet.configured, true)
  assert.equal(pushGet.driver, 'bark')
  assert.equal(pushGet.hasSecret, true)
  assert.equal(pushGet.endpointConfigured, true)

  // 7. Cancel running turn
  const cancelTarget = await fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'to cancel', waitMs: 0 }),
  }).then(r => r.json())
  const cancelled = await fetch(`${base}/v1/runs/${cancelTarget.runId}/cancel`, { method: 'POST', headers }).then(r => r.json())
  assert.equal(cancelled.status, 'stopped')
  assert.deepEqual(fake.stoppedBots, ['b1'])

  // 8. Forward delta messages with sessionChanged rollover & invalid query checks
  const msgs = await fetch(`${base}/v1/bots/b1/messages?after=old-cursor`, { headers }).then(r => r.json())
  assert.equal(msgs.sessionChanged, true)
  assert.equal(msgs.items[0].text, 'delta reply')

  const bothRes = await fetch(`${base}/v1/bots/b1/messages?after=a&before=b`, { headers })
  assert.equal(bothRes.status, 400)
  assert.equal((await bothRes.json()).errorCode, 'edge/invalid-query')

  const badBeforeRes = await fetch(`${base}/v1/bots/b1/messages?before=bad-cursor`, { headers })
  assert.equal(badBeforeRes.status, 400)
  assert.equal((await badBeforeRes.json()).errorCode, 'bot/invalid')

  const badAfterRes = await fetch(`${base}/v1/bots/b1/messages?after=bad-cursor`, { headers })
  assert.equal(badAfterRes.status, 400)
  assert.equal((await badAfterRes.json()).errorCode, 'bot/invalid')

  // 9. Read-only host refuses writes with 503
  fake.setWritable(false)
  assert.equal((await fetch(`${base}/v1/health`).then(r => r.json())).writable, false)
  assert.equal((await fetch(`${base}/v1/bots/b1/turns`, { method: 'POST', headers, body: '{"text":"blocked"}' })).status, 503)
})

test('Feishu Mode C HTTP integration: CSP frame-ancestors, target binding, test card, and minimal async push', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-http-feishu-'))
  const fake = createFakeBackend()
  const feishuCalls = []
  const gw = createEdgeGatewayServer({
    dbPath: join(dir, 'gateway.sqlite'),
    backend: fake.backend,
    host: '127.0.0.1',
    port: 0,
    feishu: {
      appId: 'cli_mode_c',
      appSecret: 'secret_mode_c',
      linkMode: 'web_app',
      webBaseUrl: 'https://bot.example.com',
    },
    fetchFn: async (url, init) => {
      feishuCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      if (url.endsWith('/tenant_access_token/internal')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok_mc', expire: 7200 }) }
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, msg: 'ok' }) }
    },
  })
  const port = await gw.start()
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const indexRes = await fetch(`${base}/`)
  assert.equal(indexRes.status, 200)
  assert.match(
    indexRes.headers.get('content-security-policy') || '',
    /frame-ancestors 'self' https:\/\/\*\.feishu\.cn https:\/\/\*\.larksuite\.com/,
  )

  gw.store.createUser({ id: 'u1', name: 'Alice' })
  const aliceTok = generateToken()
  gw.store.createToken({ id: 'ta', userId: 'u1', label: 'feishu', tokenHash: aliceTok.tokenHash, tokenPrefix: aliceTok.tokenPrefix })
  gw.store.grantBot({ userId: 'u1', botId: 'b1' })
  const headers = { authorization: `Bearer ${aliceTok.raw}`, 'content-type': 'application/json' }

  const badTarget = await fetch(`${base}/v1/push/target`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ driver: 'feishu', openId: 'not_valid_id' }),
  })
  assert.equal(badTarget.status, 400)
  assert.equal((await badTarget.json()).errorCode, 'edge/invalid-feishu-recipient')

  const bindRes = await fetch(`${base}/v1/push/target`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ driver: 'feishu', openId: 'ou_alice01', test: true }),
  }).then(r => r.json())
  assert.equal(bindRes.ok, true)
  assert.equal(bindRes.driver, 'feishu')
  assert.equal(bindRes.receiveId, 'ou_alice01')
  assert.equal(bindRes.receiveIdType, 'open_id')
  assert.equal(bindRes.privacyMode, 'minimal')
  assert.equal(bindRes.testSent, true)
  assert.equal(feishuCalls.length, 2)

  const slowRes = await fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'async research', waitMs: 40 }),
  })
  assert.equal(slowRes.status, 202)
  const slowBody = await slowRes.json()
  const slowMsg = fake.sentMessages.at(-1)
  fake.emit({
    type: 'turn.completed',
    botId: 'b1',
    sessionId: 'sess-b1',
    turn: 1,
    requestIds: [slowMsg.requestId],
    reply: 'TOP_SECRET_REPORT_BODY',
    seq: 11,
  })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(feishuCalls.length, 3)
  const pushed = feishuCalls.at(-1)
  assert.equal(pushed.url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id')
  assert.equal(pushed.body.content.includes('TOP_SECRET_REPORT_BODY'), false)
  const card = JSON.parse(pushed.body.content)
  assert.equal(
    card.elements[1].actions[0].url,
    `https://applink.feishu.cn/client/web_app/open?appId=cli_mode_c&mode=appCenter&path=${encodeURIComponent(`/?bot=b1&run=${slowBody.runId}`)}`,
  )
})

test('host edge-gateway stays completely inert when disabled and binds cleanly when enabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-host-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Cursor roundtrip
  const cur = encodeMessageCursor('sess-1', 12)
  assert.deepEqual(decodeMessageCursor(cur), { sessionId: 'sess-1', afterSeq: 12 })
  assert.equal(decodeMessageCursor('not-valid'), null)

  // Disabled by default: creates no sqlite DB and registers no effect
  let effects = 0
  const inertRt = {
    dshHome: dir,
    config: {},
    ctx: { effect: () => { effects += 1 } },
  }
  installEdgeGateway(inertRt)
  assert.equal(effects, 0)
  assert.equal(existsSync(join(dir, 'dk-dsh-gateway', 'gateway.sqlite')), false)

  // Direct rt backend strips sensitive host paths and exposes display metadata
  const sessionEvents = new Set()
  const fakeRt = {
    dshHome: dir,
    config: { edgeGateway: { enabled: true, host: '127.0.0.1', port: 0, dbPath: join(dir, 'gw.sqlite') } },
    state: {
      revision: 3,
      bots: {
        b1: { id: 'b1', name: 'Helper', role: '问答', color: 'blue', avatar: { shape: 'whale' }, workDir: '/secret/mac/path' },
      },
    },
    readOnly: () => undefined,
    load: async () => {},
    onSaved: () => () => {},
    onAdopted: () => () => {},
    botOf: id => fakeRt.state.bots[id],
    chatOf: () => 'sess-b1',
    partsOf: () => [{ sessionId: 'sess-b1', throughSeq: 10 }],
    workView: () => ({}),
    live: new Map(),
    chatOwners: new Map([['sess-b1', 'b1']]),
    taskOwners: new Map(),
    groupOwners: new Map(),
    sendUser: async req => ({ sessionId: 'sess-b1', requestId: req.requestId, alreadyAdmitted: false, durable: true }),
    stopChat: async () => true,
    resolveLiveAgent: async () => ({ session: { seq: 11 } }),
    displayItems: () => [{ id: 'm1', kind: 'bot', seq: 5, turn: 1, text: 'hello', time: 100, images: 2 }],
    ctx: {
      on: (_ev, fn) => { sessionEvents.add(fn); return () => sessionEvents.delete(fn) },
      sessionController: {
        page: async () => ({ hasMore: false, records: [{ event: { seq: 5, type: 'assistant/message' } }] }),
      },
      effect: (fn) => { cleanups.push(fn()) },
      logger: { info: () => {}, warn: () => {} },
    },
  }
  const cleanups = []
  const backend = createRtBackend(fakeRt)
  const listed = await backend.listBots()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].color, 'blue')
  assert.equal(listed[0].avatarShape, 'whale')
  assert.equal('workDir' in listed[0], false)
  const delta = await backend.listMessagesAfter('b1', { limit: 10 })
  assert.equal(delta.items[0].imageCount, 2)
  backend.dispose()

  installEdgeGateway(fakeRt)
  assert.equal(cleanups.length, 1)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(existsSync(join(dir, 'gw.sqlite')), true)
  for (const cleanup of cleanups) await cleanup()
})

function createPagedFakeRt(partSpecs, { errorBySession = {} } = {}) {
  const eventsBySession = new Map(partSpecs.map(spec => [spec.sessionId, spec.events]))
  const parts = partSpecs.map(spec => ({
    sessionId: spec.sessionId,
    ...(Number.isInteger(spec.throughSeq) ? { throughSeq: spec.throughSeq } : {}),
    ...(Number.isFinite(spec.startedAt) ? { startedAt: spec.startedAt } : {}),
  }))
  const headId = parts.at(-1)?.sessionId
  const rt = {
    dshHome: tmpdir(),
    config: {},
    state: {
      revision: 1,
      bots: { b1: { id: 'b1', name: 'Pager', role: '历史', color: 'blue' } },
    },
    warn: () => {},
    readOnly: () => undefined,
    load: async () => {},
    onSaved: () => () => {},
    onAdopted: () => () => {},
    botOf: id => rt.state.bots[id],
    chatOf: () => headId,
    partsOf: () => parts,
    workView: () => ({}),
    live: new Map(),
    chatOwners: new Map(parts.map(p => [p.sessionId, 'b1'])),
    taskOwners: new Map(),
    groupOwners: new Map(),
    sendUser: async req => ({ sessionId: headId, requestId: req.requestId, alreadyAdmitted: false, durable: true }),
    stopChat: async () => true,
    resolveLiveAgent: async (sid) => {
      const list = eventsBySession.get(sid) ?? []
      const lastSeq = list.at(-1)?.seq ?? -1
      return { session: { seq: lastSeq + 1 } }
    },
    displayItems: (_sid, events) => events.flatMap((ev) => {
      if (ev.type === 'tool/call') return []
      if (Array.isArray(ev.blocks)) {
        return ev.blocks.map(text => ({ kind: 'bot', seq: ev.seq, turn: 1, text, time: ev.time }))
      }
      return [{ kind: ev.kind ?? 'bot', seq: ev.seq, turn: 1, text: ev.text, time: ev.time }]
    }),
    ctx: {
      on: () => () => {},
      sessionController: {
        page: async ({ address, throughSeq, beforeSeq, maxMessages = 100 }) => {
          const err = errorBySession[address.sessionId]
          if (err) throw err
          const all = eventsBySession.get(address.sessionId) ?? []
          const filtered = all.filter(ev => (
            (throughSeq === undefined || ev.seq <= throughSeq)
            && (beforeSeq === undefined || ev.seq < beforeSeq)
          ))
          const start = Math.max(0, filtered.length - maxMessages)
          return {
            hasMore: start > 0,
            records: filtered.slice(start).map(event => ({ event })),
          }
        },
      },
    },
  }
  return rt
}

test('bidirectional history pagination: cursors, latest-first single part, multi-part dividers, atomic seq, silent budgets, unreadable skip, and forward catch-up', async () => {
  // 1. Cursor roundtrips & validation
  const ocTail = encodeOlderCursor('sess-p0', null)
  assert.deepEqual(decodeOlderCursor(ocTail), { sessionId: 'sess-p0', beforeSeq: null })
  const ocSeq = encodeOlderCursor('sess-p1', 42)
  assert.deepEqual(decodeOlderCursor(ocSeq), { sessionId: 'sess-p1', beforeSeq: 42 })
  assert.equal(decodeOlderCursor('invalid'), null)
  assert.equal(decodeOlderCursor(encodeMessageCursor('sess-p1', 10)), null)
  assert.equal(encodeOlderCursor('sess-p1', -1), null)
  assert.equal(decodeOlderCursor(Buffer.from(JSON.stringify({ d: 'b', s: 'p1', b: -5 })).toString('base64url')), null)

  // 2. Single part with 75 messages: initial latest 30, then backward 30, then remaining 15
  const events75 = Array.from({ length: 75 }, (_, i) => ({
    seq: i + 1,
    kind: i % 2 === 0 ? 'user' : 'bot',
    text: `m${i + 1}`,
    time: 1000 + i,
  }))
  const singleBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: events75 }]))
  const page1 = await singleBackend.listMessagesAfter('b1', { limit: 30 })
  assert.equal(page1.items.length, 30)
  assert.equal(page1.items[0].seq, 46)
  assert.equal(page1.items.at(-1).seq, 75)
  assert.equal(page1.hasOlder, true)
  assert.ok(page1.olderCursor)
  assert.deepEqual(decodeMessageCursor(page1.cursor), { sessionId: 'p0', afterSeq: 75 })

  const page2 = await singleBackend.listMessagesAfter('b1', { before: page1.olderCursor, limit: 30 })
  assert.equal(page2.items.length, 30)
  assert.equal(page2.items[0].seq, 16)
  assert.equal(page2.items.at(-1).seq, 45)
  assert.equal(page2.hasOlder, true)

  const page3 = await singleBackend.listMessagesAfter('b1', { before: page2.olderCursor, limit: 30 })
  assert.equal(page3.items.length, 15)
  assert.equal(page3.items[0].seq, 1)
  assert.equal(page3.items.at(-1).seq, 15)
  assert.equal(page3.hasOlder, false)
  assert.equal(page3.olderCursor, null)

  const mergedSeqs = [...page3.items, ...page2.items, ...page1.items].map(item => item.seq)
  assert.deepEqual(mergedSeqs, Array.from({ length: 75 }, (_, i) => i + 1))

  // Forward catch-up with hasMore pagination
  const fwdStart = encodeMessageCursor('p0', 0)
  const fwd1 = await singleBackend.listMessagesAfter('b1', { after: fwdStart, limit: 30 })
  assert.equal(fwd1.items.length, 30)
  assert.equal(fwd1.hasMore, true)
  assert.equal(fwd1.items.at(-1).seq, 30)
  const fwd2 = await singleBackend.listMessagesAfter('b1', { after: fwd1.cursor, limit: 30 })
  assert.equal(fwd2.items.length, 30)
  assert.equal(fwd2.hasMore, true)
  assert.equal(fwd2.items[0].seq, 31)
  const fwd3 = await singleBackend.listMessagesAfter('b1', { after: fwd2.cursor, limit: 30 })
  assert.equal(fwd3.items.length, 15)
  assert.equal(fwd3.hasMore, false)
  assert.equal(fwd3.items.at(-1).seq, 75)
  singleBackend.dispose()

  // Invalid cursors reject with status 400
  const invalidBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: events75 }]))
  await assert.rejects(() => invalidBackend.listMessagesAfter('b1', { after: 'a', before: 'b' }), err => err.status === 400 && err.code === 'bot/invalid')
  await assert.rejects(() => invalidBackend.listMessagesAfter('b1', { before: 'bad' }), err => err.status === 400 && err.code === 'bot/invalid')
  await assert.rejects(() => invalidBackend.listMessagesAfter('b1', { after: 'bad' }), err => err.status === 400 && err.code === 'bot/invalid')
  invalidBackend.dispose()

  // 3. Multi-part merged page (P0: 25, P1: 10, limit: 30) -> [P0 6..25, divider(P1), P1 1..10]
  const mkEvents = (count, prefix) => Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    kind: 'bot',
    text: `${prefix}-${i + 1}`,
    time: 2000 + i,
  }))
  const multiBackend = createRtBackend(createPagedFakeRt([
    { sessionId: 'p0', startedAt: 100, events: mkEvents(25, 'p0') },
    { sessionId: 'p1', startedAt: 200, events: mkEvents(10, 'p1') },
  ]))
  const merged = await multiBackend.listMessagesAfter('b1', { limit: 30 })
  const mergedMsgs = merged.items.filter(item => item.kind !== 'divider')
  const mergedDivs = merged.items.filter(item => item.kind === 'divider')
  assert.equal(mergedMsgs.length, 30)
  assert.equal(mergedDivs.length, 1)
  assert.equal(mergedDivs[0].id, 'divider:p1')
  assert.equal(merged.items[0].text, 'p0-6')
  assert.equal(merged.items[20].kind, 'divider')
  assert.equal(merged.items.at(-1).text, 'p1-10')
  assert.equal(merged.hasOlder, true)
  const rest = await multiBackend.listMessagesAfter('b1', { before: merged.olderCursor, limit: 30 })
  assert.deepEqual(rest.items.map(i => i.text), ['p0-1', 'p0-2', 'p0-3', 'p0-4', 'p0-5'])
  assert.equal(rest.hasOlder, false)

  // Exact part boundary (limit: 10) points olderCursor to P0 tail (beforeSeq: null)
  const exact = await multiBackend.listMessagesAfter('b1', { limit: 10 })
  assert.equal(exact.items.length, 10)
  assert.equal(exact.items[0].text, 'p1-1')
  assert.deepEqual(decodeOlderCursor(exact.olderCursor), { sessionId: 'p0', beforeSeq: null })
  const prevExact = await multiBackend.listMessagesAfter('b1', { before: exact.olderCursor, limit: 10 })
  assert.equal(prevExact.items.length, 10)
  assert.equal(prevExact.items[0].text, 'p0-16')
  assert.equal(prevExact.items.at(-1).text, 'p0-25')
  multiBackend.dispose()

  // 4. Atomic multi-block same seq (must not split or drop sibling block)
  const atomicEvents = [
    { seq: 1, kind: 'user', text: 'u1', time: 1 },
    { seq: 2, blocks: ['block-a', 'block-b'], time: 2 },
    { seq: 3, kind: 'user', text: 'u3', time: 3 },
  ]
  const atomicBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: atomicEvents }]))
  const atomicPage = await atomicBackend.listMessagesAfter('b1', { limit: 2 })
  assert.equal(atomicPage.items.length, 3)
  assert.deepEqual(atomicPage.items.map(i => i.text), ['block-a', 'block-b', 'u3'])
  assert.notEqual(atomicPage.items[0].id, atomicPage.items[1].id)
  const atomicPrev = await atomicBackend.listMessagesAfter('b1', { before: atomicPage.olderCursor, limit: 2 })
  assert.deepEqual(atomicPrev.items.map(i => i.text), ['u1'])
  assert.equal(atomicPrev.hasOlder, false)
  // Forward atomic cut
  const atomicFwd = await atomicBackend.listMessagesAfter('b1', { after: encodeMessageCursor('p0', 1), limit: 1 })
  assert.deepEqual(atomicFwd.items.map(i => i.text), ['block-a', 'block-b'])
  assert.equal(atomicFwd.hasMore, true)
  atomicBackend.dispose()

  // 5. Silent tool-call gap exceeding BACKWARD_SCAN_MAX_PAGES (20 * 100 = 2000 events)
  const gapEvents = [
    { seq: 1, kind: 'bot', text: 'ancient-visible', time: 1 },
    ...Array.from({ length: 2200 }, (_, i) => ({ seq: i + 2, type: 'tool/call', time: i + 2 })),
  ]
  const gapBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: gapEvents }]))
  const gap1 = await gapBackend.listMessagesAfter('b1', { limit: 10 })
  assert.equal(gap1.items.length, 0)
  assert.equal(gap1.hasOlder, true)
  assert.ok(gap1.olderCursor)
  const gap2 = await gapBackend.listMessagesAfter('b1', { before: gap1.olderCursor, limit: 10 })
  assert.deepEqual(gap2.items.map(i => i.text), ['ancient-visible'])
  assert.equal(gap2.hasOlder, false)
  gapBackend.dispose()

  // 6. Unreadable archived part is skipped safely to reach intact earlier part
  const corruptErr = Object.assign(
    new Error('corrupt session log "/sessions/v3/2026-01-01/part-bad.jsonl.zst": torn record'),
    { name: 'SessionPersistenceCorruptionError' },
  )
  const skipBackend = createRtBackend(createPagedFakeRt([
    { sessionId: 'p0-intact', startedAt: 10, events: mkEvents(2, 'intact') },
    { sessionId: 'p1-bad', startedAt: 20, events: [] },
    { sessionId: 'p2-head', startedAt: 30, events: mkEvents(1, 'head') },
  ], { errorBySession: { 'p1-bad': corruptErr } }))
  const skipped = await skipBackend.listMessagesAfter('b1', { limit: 10 })
  assert.deepEqual(skipped.items.filter(i => i.kind !== 'divider').map(i => i.text), ['intact-1', 'intact-2', 'head-1'])
  assert.equal(skipped.items.some(i => i.kind === 'divider' && i.id === 'divider:p2-head'), true)
  assert.equal(skipped.hasOlder, false)
  skipBackend.dispose()
})

test('Feishu-only auth flow: redirect unauthenticated /, OAuth state check, whitelist enforcement, HttpOnly cookie, CSRF guard, and logout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-http-fsauth-'))
  const fake = createFakeBackend()
  let nextOpenId = 'ou_stranger'
  const gw = createEdgeGatewayServer({
    dbPath: join(dir, 'gateway.sqlite'),
    backend: fake.backend,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackPush: true,
    feishu: {
      appId: 'cli_auth_only',
      appSecret: 'sec_auth_only',
      apiBaseUrl: 'https://open.feishu.cn',
      authorizeBaseUrl: 'https://accounts.feishu.cn',
      webBaseUrl: 'https://bot.example.com',
      authOnly: true,
    },
    fetchFn: async (url) => {
      if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, access_token: 'u_tok_mock' }) }
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { open_id: nextOpenId, name: 'Test User' } }) }
      }
      return { ok: true, status: 200, json: async () => ({ code: 0 }) }
    },
  })
  const port = await gw.start()
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  gw.store.createUser({ id: 'u1', name: 'Alice' })
  gw.store.setUserFeishuOpenId('u1', 'ou_alice01')
  gw.store.grantBot({ userId: 'u1', botId: 'b1' })
  const legacyTok = generateToken()
  gw.store.createToken({ id: 'tl', userId: 'u1', label: 'old', tokenHash: legacyTok.tokenHash, tokenPrefix: legacyTok.tokenPrefix })

  // 0. Auth discovery reports feishu mode
  const authCfg = await fetch(`${base}/v1/auth/config`).then(r => r.json())
  assert.deepEqual(authCfg, { authMode: 'feishu', feishuEnabled: true })

  // 1. Unauthenticated GET / redirects straight to Feishu start preserving bot/run
  const rootRedir = await fetch(`${base}/?bot=b1&run=r9`, { redirect: 'manual' })
  assert.equal(rootRedir.status, 302)
  assert.equal(rootRedir.headers.get('location'), '/v1/auth/feishu/start?bot=b1&run=r9')

  // 2. Start endpoint sets HttpOnly state cookie and redirects to Feishu authorize
  const startRes = await fetch(`${base}/v1/auth/feishu/start?bot=b1&run=r9`, { redirect: 'manual' })
  assert.equal(startRes.status, 302)
  const authorizeUrl = new URL(startRes.headers.get('location'))
  assert.equal(authorizeUrl.origin, 'https://accounts.feishu.cn')
  assert.equal(authorizeUrl.pathname, '/open-apis/authen/v1/authorize')
  assert.equal(authorizeUrl.searchParams.get('client_id'), 'cli_auth_only')
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), 'https://bot.example.com/v1/auth/feishu/callback')
  const stateParam = authorizeUrl.searchParams.get('state')
  const stateSetCookie = startRes.headers.getSetCookie()[0]
  assert.match(stateSetCookie, /dke_oauth_state=/)
  assert.match(stateSetCookie, /HttpOnly/i)

  // 3. Missing state cookie rejected
  const badStateRes = await fetch(`${base}/v1/auth/feishu/callback?code=c1&state=${encodeURIComponent(stateParam)}`, { redirect: 'manual' })
  assert.equal(badStateRes.status, 302)
  assert.equal(badStateRes.headers.get('location'), '/?auth_error=invalid_state')

  // 4. Non-whitelisted open_id rejected without setting dke_session
  const start2 = await fetch(`${base}/v1/auth/feishu/start?bot=b1&run=r9`, { redirect: 'manual' })
  const state2 = new URL(start2.headers.get('location')).searchParams.get('state')
  const stateCookie2 = start2.headers.getSetCookie()[0].split(';')[0]
  nextOpenId = 'ou_stranger'
  const deniedRes = await fetch(
    `${base}/v1/auth/feishu/callback?code=c2&state=${encodeURIComponent(state2)}`,
    { redirect: 'manual', headers: { cookie: stateCookie2 } },
  )
  assert.equal(deniedRes.status, 302)
  assert.equal(deniedRes.headers.get('location'), '/?auth_error=not_authorized')
  assert.equal(deniedRes.headers.getSetCookie().some(c => c.startsWith('dke_session=') && !c.includes('Max-Age=0')), false)

  // 5. Whitelisted open_id succeeds, sets HttpOnly SameSite=Lax cookie, returns to deep link
  const start3 = await fetch(`${base}/v1/auth/feishu/start?bot=b1&run=r9`, { redirect: 'manual' })
  const state3 = new URL(start3.headers.get('location')).searchParams.get('state')
  const stateCookie3 = start3.headers.getSetCookie()[0].split(';')[0]
  nextOpenId = 'ou_alice01'
  const okRes = await fetch(
    `${base}/v1/auth/feishu/callback?code=c3&state=${encodeURIComponent(state3)}`,
    { redirect: 'manual', headers: { cookie: stateCookie3 } },
  )
  assert.equal(okRes.status, 302)
  assert.equal(okRes.headers.get('location'), '/?bot=b1&run=r9')
  const sessionSetCookie = okRes.headers.getSetCookie().find(c => c.startsWith('dke_session='))
  assert.ok(sessionSetCookie)
  assert.match(sessionSetCookie, /HttpOnly/i)
  assert.match(sessionSetCookie, /SameSite=Lax/i)
  const sessionCookiePair = sessionSetCookie.split(';')[0]

  // 6. Bearer token rejected; Cookie grants access to / and /v1/sync
  const legacyRes = await fetch(`${base}/v1/sync`, { headers: { authorization: `Bearer ${legacyTok.raw}` } })
  assert.equal(legacyRes.status, 401)
  assert.equal((await legacyRes.json()).errorCode, 'edge/feishu-auth-required')

  const authedHtmlRes = await fetch(`${base}/`, { redirect: 'manual', headers: { cookie: sessionCookiePair } })
  assert.equal(authedHtmlRes.status, 200)
  const syncRes = await fetch(`${base}/v1/sync`, { headers: { cookie: sessionCookiePair } })
  assert.equal(syncRes.status, 200)
  const syncBody = await syncRes.json()
  assert.deepEqual(syncBody.bots.map(b => b.id), ['b1'])
  assert.equal(Object.hasOwn(syncBody.bots[0], 'private'), false)

  // 7. Cookie write without x-dke-csrf rejected with 403; allowed with x-dke-csrf: 1
  const noCsrfRes = await fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'blocked' }),
  })
  assert.equal(noCsrfRes.status, 403)
  assert.equal((await noCsrfRes.json()).errorCode, 'edge/csrf-required')

  const csrfTurnRes = await fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello via cookie', waitMs: 0 }),
  })
  assert.equal(csrfTurnRes.status, 202)
  const csrfTurnBody = await csrfTurnRes.json()

  // 7b. /v1/sync exposes only current user's activeRuns
  const syncWithRun = await fetch(`${base}/v1/sync`, { headers: { cookie: sessionCookiePair } }).then(r => r.json())
  assert.equal(syncWithRun.activeRuns.length, 1)
  assert.equal(syncWithRun.activeRuns[0].runId, csrfTurnBody.runId)

  // 7c. Feishu push PUT without openId falls back to bound feishuOpenId, GET returns redacted target
  const pushPutRes = await fetch(`${base}/v1/push/target`, {
    method: 'PUT',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ driver: 'feishu', privacyMode: 'preview', enabled: true }),
  }).then(r => r.json())
  assert.equal(pushPutRes.ok, true)
  assert.equal(pushPutRes.receiveId, 'ou_alice01')
  assert.equal(pushPutRes.privacyMode, 'preview')
  const pushGetAfter = await fetch(`${base}/v1/push/target`, { headers: { cookie: sessionCookiePair } }).then(r => r.json())
  assert.equal(pushGetAfter.driver, 'feishu')
  assert.equal(pushGetAfter.privacyMode, 'preview')
  assert.equal(pushGetAfter.receiveId, 'ou_alice01')
  assert.equal(pushGetAfter.enabled, true)

  // 7d. Bot settings endpoints enforce grants, CSRF, read-only, and keep DELETE /v1/bots/:id 404
  assert.equal((await fetch(`${base}/v1/bots/b1/settings`, { headers: { cookie: sessionCookiePair } })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b3/settings`, { headers: { cookie: sessionCookiePair } })).status, 404)
  assert.equal((await fetch(`${base}/v1/bots/b1/settings`, {
    method: 'PATCH',
    headers: { cookie: sessionCookiePair, 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'NoCsrf' }),
  })).status, 403)
  const patched = await fetch(`${base}/v1/bots/b1/settings`, {
    method: 'PATCH',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'RenamedBot', role: '架构师', instructions: 'Be crisp', color: 'violet', avatar: { shape: 'whale' }, model: 'deepseek/deepseek-v4', permission: 'workspace', pinned: true, isMain: true }),
  }).then(r => r.json())
  assert.equal(patched.bot.name, 'RenamedBot')
  assert.equal(patched.bot.role, '架构师')
  assert.equal(patched.bot.pinned, true)
  assert.equal(Object.hasOwn(patched.bot, 'private'), false)
  assert.equal(Object.hasOwn(patched.bot, 'codeMode'), false)
  assert.equal((await fetch(`${base}/v1/bots/b1`, { method: 'DELETE', headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1' } })).status, 404)

  assert.equal((await fetch(`${base}/v1/bots/b1/capabilities`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'search', attached: true, mode: 'always' }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b3/capabilities`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'search', attached: true, mode: 'always' }),
  })).status, 404)

  assert.equal((await fetch(`${base}/v1/bots/b1/memory`, { headers: { cookie: sessionCookiePair } })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b1/memory`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'add', scope: 'own', text: 'remember me' }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b1/schedules`, { headers: { cookie: sessionCookiePair } })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b1/schedules`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'create', title: 'Morning', prompt: 'hi', when: { kind: 'daily', time: '09:00' } }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b1/new-part`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1' },
  })).status, 200)

  fake.setWritable(false)
  assert.equal((await fetch(`${base}/v1/bots/b1/settings`, {
    method: 'PATCH',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'Blocked' }),
  })).status, 503)
  fake.setWritable(true)

  // 8. Logout revokes session and invalidates cookie
  const logoutNoCsrf = await fetch(`${base}/v1/auth/logout`, { method: 'POST', headers: { cookie: sessionCookiePair } })
  assert.equal(logoutNoCsrf.status, 403)
  const logoutOk = await fetch(`${base}/v1/auth/logout`, {
    method: 'POST',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1' },
  })
  assert.equal(logoutOk.status, 200)
  const afterLogout = await fetch(`${base}/v1/sync`, { headers: { cookie: sessionCookiePair } })
  assert.equal(afterLogout.status, 401)
})

test('createRtBackend redacts capability secrets, drops obsolete private/codeMode settings, and scopes schedule mutations to owning Bot', async () => {
  const b1 = { id: 'b1', name: 'Chief', role: 'Lead', capabilities: ['mcp-a'], packs: [], private: true, codeMode: 'script' }
  const b2 = { id: 'b2', name: 'Other', role: 'Helper', capabilities: [], packs: [] }
  const updateCalls = []
  const rt = {
    ctx: { on: () => () => {} },
    state: { revision: 1, mainBotIds: ['b1'], bots: { b1, b2 } },
    load: async () => {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    chatOf: id => `sess-${id}`,
    updateBot: async (id, patch) => { updateCalls.push({ id, patch }) },
    cachedCatalog: () => [{ ref: 'p/m1', provider: 'p', providerName: 'P', id: 'm1', name: 'M1' }],
    cachedDefault: () => 'p/m1',
    permissionCatalog: () => ({ defaultPreset: 'workspace', options: [] }),
    capabilityLibraryView: () => [{
      name: 'mcp-a',
      kind: 'mcp',
      description: 'Safe desc',
      builtin: false,
      env: { SECRET_KEY: 'SUPER_SECRET' },
      headers: { Authorization: 'Bearer SECRET_HDR' },
      command: '/bin/sh',
      args: ['-c', 'echo'],
      url: 'https://secret.example/mcp',
      ownedSecrets: ['SECRET_KEY'],
    }],
    scheduleEndpoint: async (endpoint) => {
      if (endpoint === 'schedules') {
        return {
          available: true,
          canPause: true,
          tasks: [
            { id: 't1', botId: 'b1', sessionId: 'sess-b1', title: 'Mine', status: 'active' },
            { id: 't2', botId: 'b2', sessionId: 'sess-b2', title: 'Others', status: 'active' },
          ],
        }
      }
      throw new Error(`Unexpected schedule endpoint: ${endpoint}`)
    },
  }
  const backend = createRtBackend(rt)
  const settings = await backend.getBotSettings('b1')
  const rawSettings = JSON.stringify(settings)
  assert.equal(rawSettings.includes('SUPER_SECRET'), false)
  assert.equal(rawSettings.includes('SECRET_HDR'), false)
  assert.equal(rawSettings.includes('/bin/sh'), false)
  assert.equal(rawSettings.includes('secret.example'), false)
  assert.equal(rawSettings.includes('ownedSecrets'), false)
  assert.deepEqual(settings.capabilities, [{ name: 'mcp-a', kind: 'mcp', description: 'Safe desc', builtin: false }])
  assert.equal(Object.hasOwn(settings.bot, 'private'), false)
  assert.equal(Object.hasOwn(settings.bot, 'codeMode'), false)
  const listed = await backend.listBots()
  assert.equal(Object.hasOwn(listed[0], 'private'), false)
  const updated = await backend.updateBotSettings('b1', { role: 'Architect', private: true, codeMode: 'script' })
  assert.deepEqual(updateCalls, [{ id: 'b1', patch: { role: 'Architect' } }])
  assert.equal(Object.hasOwn(updated.bot, 'private'), false)
  assert.equal(Object.hasOwn(updated.bot, 'codeMode'), false)

  const list = await backend.listBotSchedules('b1')
  assert.deepEqual(list.tasks.map(t => t.id), ['t1'])

  await assert.rejects(
    () => backend.mutateBotSchedule('b1', { action: 'create', mode: 'script', title: 'x', prompt: 'y' }),
    (err) => err.status === 400,
  )
  await assert.rejects(
    () => backend.mutateBotSchedule('b1', { action: 'delete', id: 't2' }),
    (err) => err.status === 404,
  )
  backend.dispose()
})
