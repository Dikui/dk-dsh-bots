import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { generateToken } from '../src/auth.js'
import { createEdgeGatewayServer } from '../src/server.js'
import { apply as applyEdgeGateway } from '../index.js'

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
    createEdgeBot: async fields => {
      const bot = { ...fields, id: `b${bots.length + 1}` }
      bots.push(bot)
      return bot
    },
    getBot: async id => bots.find(b => b.id === id) ?? null,
    copyEdgeBot: async (id, name) => backend.createEdgeBot({ name, role: (await backend.getBot(id)).role }),
    deleteEdgeBot: async id => { bots.splice(bots.findIndex(bot => bot.id === id), 1); return { ok: true } },
    updateEdgeAdminSettings: async (id, patch) => backend.updateBotSettings(id, patch),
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
          dshAccess: bot.dshAccess ?? { mode: 'inherit', skills: true, deny: [], allow: [] },
        },
        models: [{ ref: 'deepseek/deepseek-v4', provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-v4', name: 'DeepSeek V4', needsKey: false, reasoning: null }],
        defaultModel: 'deepseek/deepseek-v4',
        permissions: { defaultPreset: 'workspace', options: [{ value: 'workspace', name: 'Workspace', description: 'Safe workspace write' }] },
        capabilities: [{ name: 'search', kind: 'skill', description: 'Web search', builtin: false }, { name: 'notion', kind: 'mcp' }],
        equipment: {
          governanceTools: bot.isMain ? ['create_bot', 'stop_bot'] : ['delegate_work'],
          hardConflictTools: ['ask_user_question'],
          dshSkillsInherited: true,
          skills: [{ id: 'search', name: 'search', source: 'custom', mode: (bot.capabilities ?? []).includes('search') ? 'always' : 'off', effective: (bot.capabilities ?? []).includes('search') }],
          tools: [{ id: 'mcp:notion', name: 'notion', kind: 'mcp', source: 'dsh', enabled: true }],
        },
        secretsInScope: ['TEAM_API_KEY'],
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
      if (patch.hidden !== undefined) bot.hidden = patch.hidden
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
    listenerCount: () => listeners.size,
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
  for (const required of [
    'id="detail-view-overview"',
    'id="detail-view-settings"',
    'id="detail-tabs"',
    'data-detail-tab="details"',
    'data-detail-tab="capabilities"',
    'data-detail-tab="memory"',
    'id="detail-tab-details"',
    'id="detail-tab-capabilities"',
    'id="detail-tab-memory"',
    'data-equip-section="skills"',
    'data-equip-section="tools"',
    'data-equip-section="runtime"',
    'id="btn-security-toggle"',
    'id="equip-skills-toolbar"',
    'id="equip-skill-search"',
    'id="btn-equip-skills-active"',
    'id="btn-dsh-skills-toggle"',
    'id="btn-equip-skills-more"',
    'id="btn-equip-tools-more"',
    'id="btn-conflict-toggle"',
    'id="bot-context-menu"',
    'id="bot-filter-hidden"',
    'id="bot-admin-settings"',
    '/admin.css',
    '/styles.css?v=7',
    '/app.js?v=8',
    '/icon.svg?v=4',
  ]) {
    assert.equal(indexHtml.includes(required), true, `expected ${required} in index.html`)
  }
  assert.equal(indexHtml.includes('id="detail-view-memory"'), false)
  assert.equal(indexHtml.includes('id="detail-view-schedules"'), false)
  assert.equal(indexHtml.includes('id="detail-pane-caps"'), false)

  for (const asset of ['/manifest.webmanifest', '/icon.svg', '/icon.svg?v=4', '/styles.css', '/styles.css?v=3', '/styles.css?v=4', '/styles.css?v=5', '/styles.css?v=6', '/styles.css?v=7', '/markdown.js', '/app.js', '/app.js?v=3', '/app.js?v=4', '/app.js?v=5', '/app.js?v=6', '/app.js?v=8']) {
    const res = await fetch(`${base}${asset}`)
    assert.equal(res.status, 200, `expected 200 for ${asset}`)
  }
  const appJs = await (await fetch(`${base}/app.js`)).text()
  assert.ok(appJs.includes("from '/admin.js'"))
  for (const path of ['/admin.js', '/admin.css']) assert.equal((await fetch(`${base}${path}`)).status, 200)
  assert.equal(appJs.includes('M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8'), true)
  assert.equal(appJs.includes('M21 3v5h-5'), true)
  assert.equal(appJs.includes('M20 11a8 8 0 1 0 2.3 5.7'), false)

  // 0b. /v1/ui-kit unauthenticated shared DS-Bot visual catalog without business leakage
  const kitRes = await fetch(`${base}/v1/ui-kit`)
  assert.equal(kitRes.status, 200)
  const kitRaw = await kitRes.text()
  assert.equal(kitRaw.includes('PrivateBot'), false)
  assert.equal(kitRaw.includes('SecretOtherBot'), false)
  const kit = JSON.parse(kitRaw)
  assert.ok(kit.themes && typeof kit.themes === 'object')
  assert.ok(kit.inks?.deepseek)
  assert.ok(kit.shapes?.['dk-pebble'])
  assert.ok(Array.isArray(kit.pickerShapes) && kit.pickerShapes.length > 0)
  assert.ok(Array.isArray(kit.characterColors) && kit.characterColors.includes('deepseek'))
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

  // 7d. A grant alone never authorizes deletion.
  const getSettingsRes = await fetch(`${base}/v1/bots/b1/settings`, { headers: { cookie: sessionCookiePair } })
  assert.equal(getSettingsRes.status, 200)
  const getSettingsBody = await getSettingsRes.json()
  assert.deepEqual(getSettingsBody.bot.dshAccess, { mode: 'inherit', skills: true, deny: [], allow: [] })
  assert.ok(getSettingsBody.equipment?.governanceTools?.includes('create_bot'))
  assert.deepEqual(getSettingsBody.secretsInScope, ['TEAM_API_KEY'])
  assert.deepEqual(getSettingsBody.edgeGrants, ['已授权（专属）'])
  assert.equal((await fetch(`${base}/v1/bots/b3/settings`, { headers: { cookie: sessionCookiePair } })).status, 404)
  assert.equal((await fetch(`${base}/v1/bots/b1/settings`, {
    method: 'PATCH',
    headers: { cookie: sessionCookiePair, 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'NoCsrf' }),
  })).status, 403)
  const patched = await fetch(`${base}/v1/bots/b1/settings`, {
    method: 'PATCH',
    headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'RenamedBot', role: '架构师', instructions: 'Be crisp', color: 'violet', avatar: { shape: 'whale' }, model: 'deepseek/deepseek-v4', pinned: true }),
  }).then(r => r.json())
  assert.equal(patched.bot.name, 'RenamedBot')
  assert.equal(patched.bot.role, '架构师')
  assert.equal(patched.bot.pinned, true)
  assert.equal(Object.hasOwn(patched.bot, 'private'), false)
  assert.equal(Object.hasOwn(patched.bot, 'codeMode'), false)
  for (const restricted of [{ permission: 'full' }, { workDir: '/tmp/other' }, { extraDirs: ['/etc'] }, { isMain: false }, { dshAccess: { mode: 'inherit', skills: true } }]) {
    const blocked = await fetch(`${base}/v1/bots/b1/settings`, {
      method: 'PATCH',
      headers: { cookie: sessionCookiePair, 'x-dke-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify(restricted),
    })
    assert.equal(blocked.status, 403)
    const errBody = await blocked.json()
    assert.equal(errBody.errorCode, 'edge/forbidden')
  }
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

test('Feishu auto-provision: team member direct OAuth login, shared public Bot with sender prefix, full settings access, unlimited quotas, and disable kill-switch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-feishu-auto-'))
  const fake = createFakeBackend()
  let nextUser = { open_id: 'ou_teammate01', name: '张三' }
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
      autoProvision: true,
      defaultBotIds: ['b2'],
    },
    fetchFn: async (url) => {
      if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, access_token: 'u_tok_mock' }) }
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: nextUser }) }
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

  // Pre-existing whitelisted user with manual grant to b1
  gw.store.createUser({ id: 'u1', name: 'Alice' })
  gw.store.setUserFeishuOpenId('u1', 'ou_alice01')
  gw.store.grantBot({ userId: 'u1', botId: 'b1' })

  const loginViaOAuth = async (userInfo) => {
    nextUser = userInfo
    const startRes = await fetch(`${base}/v1/auth/feishu/start`, { redirect: 'manual' })
    const state = new URL(startRes.headers.get('location')).searchParams.get('state')
    const stateCookie = startRes.headers.getSetCookie()[0].split(';')[0]
    return fetch(
      `${base}/v1/auth/feishu/callback?code=c_auto&state=${encodeURIComponent(state)}`,
      { redirect: 'manual', headers: { cookie: stateCookie } },
    )
  }

  // 1. Auth discovery exposes feishuAutoProvision: true
  const authCfg = await fetch(`${base}/v1/auth/config`).then(r => r.json())
  assert.deepEqual(authCfg, { authMode: 'feishu', feishuEnabled: true, feishuAutoProvision: true })

  // 2. Brand-new teammate logs in directly via Feishu OAuth
  const mateCb = await loginViaOAuth({ open_id: 'ou_teammate01', name: '张三' })
  assert.equal(mateCb.status, 302)
  assert.equal(mateCb.headers.get('location'), '/')
  const mateCookie = mateCb.headers.getSetCookie().find(c => c.startsWith('dke_session=')).split(';')[0]

  const created = gw.store.getUserByFeishuOpenId('ou_teammate01')
  assert.equal(created.id, 'feishu_ou_teammate01')
  assert.equal(created.name, '张三')
  assert.equal(created.rateLimitPerMin, 0)
  assert.equal(created.dailyQuota, 0)
  assert.equal(created.maxConcurrentRuns, 0)
  const matePush = gw.store.getPushTarget(created.id)
  assert.equal(matePush.driver, 'feishu')
  assert.equal(matePush.endpointUrl, 'feishu://open_id/ou_teammate01')
  assert.equal(matePush.privacyMode, 'minimal')

  // 3. Teammate sees only shared public bot b2 (not b1 or b3)
  const mateSync = await fetch(`${base}/v1/sync`, { headers: { cookie: mateCookie } }).then(r => r.json())
  assert.deepEqual(mateSync.bots.map(b => b.id), ['b2'])

  // 4. Unlimited concurrency/rate/daily quotas allow 3 concurrent turns with [张三] prefix even as first user
  for (let i = 1; i <= 3; i += 1) {
    const turnRes = await fetch(`${base}/v1/bots/b2/turns`, {
      method: 'POST',
      headers: { cookie: mateCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ text: `msg ${i}`, waitMs: 0 }),
    })
    assert.equal(turnRes.status, 202)
  }
  assert.deepEqual(
    fake.sentMessages.map(m => ({ botId: m.botId, text: m.text })),
    [
      { botId: 'b2', text: '[张三] msg 1' },
      { botId: 'b2', text: '[张三] msg 2' },
      { botId: 'b2', text: '[张三] msg 3' },
    ],
  )

  // 5. Full settings page endpoints succeed on b2; b1/b3 are 404; restricted keys are 403
  const mateSettingsRes = await fetch(`${base}/v1/bots/b2/settings`, { headers: { cookie: mateCookie } })
  assert.equal(mateSettingsRes.status, 200)
  const mateSettings = await mateSettingsRes.json()
  assert.deepEqual(mateSettings.edgeGrants, ['飞书团队公开共享'])
  assert.equal(JSON.stringify(mateSettings.edgeGrants).includes('ou_alice01'), false)
  assert.equal((await fetch(`${base}/v1/bots/b2/settings`, {
    method: 'PATCH',
    headers: { cookie: mateCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ role: '团队助手' }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b2/capabilities`, {
    method: 'POST',
    headers: { cookie: mateCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'search', attached: true, mode: 'always' }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b2/memory`, { headers: { cookie: mateCookie } })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b2/memory`, {
    method: 'POST',
    headers: { cookie: mateCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'add', scope: 'own', text: 'team note' }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b2/schedules`, { headers: { cookie: mateCookie } })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b2/schedules`, {
    method: 'POST',
    headers: { cookie: mateCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'create', title: 'Standup', prompt: 'hi', when: { kind: 'daily', time: '09:30' } }),
  })).status, 200)
  assert.equal((await fetch(`${base}/v1/bots/b2/new-part`, {
    method: 'POST',
    headers: { cookie: mateCookie, 'x-dke-csrf': '1' },
  })).status, 200)

  for (const deniedBot of ['b1', 'b3']) {
    assert.equal((await fetch(`${base}/v1/bots/${deniedBot}/settings`, { headers: { cookie: mateCookie } })).status, 404)
  }
  for (const restricted of [{ permission: 'full' }, { workDir: '/tmp/other' }, { extraDirs: ['/etc'] }, { isMain: true }, { dshAccess: { mode: 'inherit', skills: true } }]) {
    const blocked = await fetch(`${base}/v1/bots/b2/settings`, {
      method: 'PATCH',
      headers: { cookie: mateCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify(restricted),
    })
    assert.equal(blocked.status, 403)
  }

  assert.equal(mateSync.canCreateBot, true)
  const create = (body, csrf = true) => fetch(`${base}/v1/bots`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { cookie: mateCookie, 'content-type': 'application/json', ...(csrf ? { 'x-dke-csrf': '1' } : {}) },
  })
  assert.equal((await create({ name: 'Helper' }, false)).status, 403)
  assert.equal((await create({ name: '  ' })).status, 400)
  assert.equal((await create({ name: 'Helper', main: true })).status, 403)
  fake.setWritable(false)
  assert.equal((await create({ name: 'Helper' })).status, 503)
  fake.setWritable(true)
  const createRes = await create({ name: ' Helper ', role: '研究', instructions: '简洁回答' })
  assert.equal(createRes.status, 201)
  assert.deepEqual(await createRes.json(), { id: 'b4' })
  const refreshed = await fetch(`${base}/v1/sync`, { headers: { cookie: mateCookie } }).then(r => r.json())
  assert.equal(refreshed.bots.find(bot => bot.id === 'b4').name, 'Helper')

  // 6. Existing user Alice sees both b1 and b2; b1 has no sender prefix, b2 carries [Alice]
  const aliceCb = await loginViaOAuth({ open_id: 'ou_alice01', name: 'Alice' })
  assert.equal(aliceCb.status, 302)
  const aliceCookie = aliceCb.headers.getSetCookie().find(c => c.startsWith('dke_session=')).split(';')[0]
  const aliceSync = await fetch(`${base}/v1/sync`, { headers: { cookie: aliceCookie } }).then(r => r.json())
  assert.deepEqual(aliceSync.bots.map(b => b.id), ['b1', 'b2'])
  fake.sentMessages.length = 0
  assert.equal((await fetch(`${base}/v1/bots/b1/turns`, {
    method: 'POST',
    headers: { cookie: aliceCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'private msg', waitMs: 0 }),
  })).status, 202)
  assert.equal((await fetch(`${base}/v1/bots/b2/turns`, {
    method: 'POST',
    headers: { cookie: aliceCookie, 'x-dke-csrf': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'shared msg', waitMs: 0 }),
  })).status, 202)
  assert.deepEqual(fake.sentMessages.map(m => ({ botId: m.botId, text: m.text })), [
    { botId: 'b1', text: 'private msg' },
    { botId: 'b2', text: '[Alice] shared msg' },
  ])

  const manage = (cookie, path, method = 'GET', body) => fetch(`${base}/v1/bots/${path}`, {
    method, headers: { cookie, 'x-dke-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal(refreshed.isAdmin, false)
  assert.equal(refreshed.bots.find(bot => bot.id === 'b4').canManage, true)
  assert.equal((await manage(mateCookie, 'b2/members')).status, 404)
  assert.equal((await manage(mateCookie, 'b4/admin', 'PATCH', { isMain: true })).status, 404)
  const directory = (await (await manage(mateCookie, 'b4/members')).json()).members
  assert.equal(JSON.stringify(directory).includes('ou_teammate01'), false)
  const self = directory.find(m => m.self)
  assert.equal((await manage(mateCookie, 'b4/members', 'PUT', { userId: self.id, granted: false })).status, 403)
  const alice = directory.find(m => m.name === 'Alice')
  const share = granted => manage(mateCookie, 'b4/members', 'PUT', { userId: alice.id, granted })
  const members = (await (await share(true)).json()).members
  assert.equal(members.find(m => m.id === alice.id).granted, true)
  assert.equal((await manage(aliceCookie, 'b4/settings')).status, 200)
  assert.equal((await manage(aliceCookie, 'b4/members')).status, 404)
  assert.equal((await manage(aliceCookie, 'b4', 'DELETE')).status, 404)
  assert.equal((await manage(aliceCookie, 'b4/settings', 'PATCH', { hidden: true })).status, 403)
  assert.equal((await share(false)).status, 200)
  assert.equal((await manage(aliceCookie, 'b4/settings')).status, 404)
  for (const hidden of [true, false]) {
    const result = await manage(mateCookie, 'b4/settings', 'PATCH', { hidden })
    assert.equal((await result.json()).bot.hidden, hidden)
  }
  const attachMcp = () => manage(aliceCookie, 'b1/capabilities', 'POST', { name: 'notion', attached: true, mode: 'always' })
  assert.equal((await attachMcp()).status, 403)
  gw.store.setAdmin('u1', true)
  assert.equal((await attachMcp()).status, 200)
  assert.equal((await manage(aliceCookie, 'b4/admin', 'PATCH', { isMain: true })).status, 404)
  assert.equal((await manage(aliceCookie, 'b1/admin', 'PATCH', { permission: 'workspace' })).status, 200)
  assert.equal((await manage(aliceCookie, 'b1', 'DELETE')).status, 409)
  gw.store.setAdmin('u1', false)
  assert.equal((await manage(aliceCookie, 'b1/admin', 'PATCH', { permission: 'workspace' })).status, 404)
  assert.equal((await manage(mateCookie, 'b2/copy', 'POST', { name: 'Copy', workDir: '/' })).status, 400)
  const copy = await manage(mateCookie, 'b2/copy', 'POST', { name: 'Copy' })
  assert.deepEqual(await copy.json(), { id: 'b5' })
  assert.equal(gw.store.ownerOf('b5'), created.id)
  fake.setWritable(false)
  assert.equal((await manage(mateCookie, 'b5', 'DELETE')).status, 503)
  fake.setWritable(true)
  assert.equal((await manage(mateCookie, 'b5', 'DELETE')).status, 200)
  assert.equal(gw.store.ownerOf('b5'), null)
  assert.equal(gw.store.hasGrant(created.id, 'b5'), false)

  // 7. Disable kill-switch invalidates cookie immediately and blocks re-login with user_disabled
  assert.equal(gw.store.setUserEnabled('feishu_ou_teammate01', false), true)
  const disabledSync = await fetch(`${base}/v1/sync`, { headers: { cookie: mateCookie } })
  assert.equal(disabledSync.status, 401)
  assert.equal((await disabledSync.json()).errorCode, 'edge/user-disabled')
  const reloginRes = await loginViaOAuth({ open_id: 'ou_teammate01', name: '张三' })
  assert.equal(reloginRes.status, 302)
  assert.equal(reloginRes.headers.get('location'), '/?auth_error=user_disabled')
  assert.equal(reloginRes.headers.getSetCookie().some(c => c.startsWith('dke_session=') && !c.includes('Max-Age=0')), false)
})

test('dk-dsh-edge-gateway plugin stays inert when disabled, consumes ctx.dkBots when enabled, and serves backend.getUiKit()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-plugin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let effects = 0
  const inert = applyEdgeGateway({ dkBots: createFakeBackend().backend, effect: () => { effects += 1 } }, { enabled: false, configPath: join(dir, 'config.json') })
  assert.equal(inert.enabled, false)
  assert.equal(effects, 0)
  assert.equal(existsSync(join(dir, 'gateway.sqlite')), false)

  const fake = createFakeBackend()
  fake.backend.getUiKit = () => ({ themes: { custom: {} }, inks: { deepseek: ['#111', '#222'] }, gradients: {}, shapes: { whale: { body: 'M0 0' } }, aliases: {}, pickerShapes: ['whale'], characterColors: ['deepseek'], defaults: { shapes: ['whale'], colors: ['deepseek'], fallbackShape: 'whale' } })
  const cleanups = []
  const ctx = {
    get: name => (name === 'dkBots' ? fake.backend : undefined),
    effect: fn => {
      const disposer = fn()
      if (typeof disposer === 'function') cleanups.push(disposer)
    },
    logger: { info: () => {}, warn: () => {} },
  }
  const handle = applyEdgeGateway(ctx, { enabled: true, host: '127.0.0.1', port: 0, dbPath: join(dir, 'gateway.sqlite') })
  assert.equal(handle.enabled, true)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(existsSync(join(dir, 'gateway.sqlite')), true)
  assert.ok(handle.gateway.listening)
  assert.equal(fake.listenerCount(), 1)
  const kit = await fetch(`http://127.0.0.1:${handle.gateway.port}/v1/ui-kit`).then(r => r.json())
  assert.ok(kit.themes?.custom)
  assert.ok(kit.shapes?.whale)
  for (const cleanup of cleanups) await cleanup()
  assert.equal(handle.gateway.listening, false)
  assert.equal(fake.listenerCount(), 0)
})

test('delayed warmup after dispose never re-listens and closed gateway rejects start()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-warmup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = createFakeBackend()
  fake.setWritable(false)
  const warmup = Promise.withResolvers()
  fake.backend.listBots = () => warmup.promise
  const cleanups = []
  const ctx = {
    get: name => (name === 'dkBots' ? fake.backend : undefined),
    effect: fn => {
      const disposer = fn()
      if (typeof disposer === 'function') cleanups.push(disposer)
    },
    logger: { info: () => {}, warn: () => {} },
  }
  const handle = applyEdgeGateway(ctx, { enabled: true, host: '127.0.0.1', port: 0, dbPath: join(dir, 'gateway.sqlite') })
  fake.setWritable(true)
  for (const cleanup of cleanups) await cleanup()
  warmup.resolve([])
  await new Promise(r => setTimeout(r, 40))
  assert.equal(handle.gateway.listening, false)
  assert.equal(fake.listenerCount(), 0)
  await assert.rejects(() => handle.gateway.start(), /closed/)
})

test('EADDRINUSE does not poison gateway lifecycle queue and close() always releases resources', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-eaddr-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const blocker = createServer()
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const busyPort = blocker.address().port
  t.after(() => new Promise(resolve => blocker.close(() => resolve())))

  const fake = createFakeBackend()
  const gw = createEdgeGatewayServer({
    dbPath: join(dir, 'retry.sqlite'),
    backend: fake.backend,
    host: '127.0.0.1',
    port: busyPort,
    info: () => {},
    warn: () => {},
  })
  await assert.rejects(() => gw.start(), err => err?.code === 'EADDRINUSE')
  await new Promise(resolve => blocker.close(() => resolve()))
  const bound = await gw.start()
  assert.equal(bound, busyPort)
  assert.equal(gw.listening, true)
  await gw.close()
  assert.equal(gw.listening, false)
  assert.equal(fake.listenerCount(), 0)

  const blocker2 = createServer()
  await new Promise(resolve => blocker2.listen(0, '127.0.0.1', resolve))
  const busyPort2 = blocker2.address().port
  t.after(() => new Promise(resolve => blocker2.close(() => resolve())))
  const gw2 = createEdgeGatewayServer({
    dbPath: join(dir, 'close-after-fail.sqlite'),
    backend: fake.backend,
    host: '127.0.0.1',
    port: busyPort2,
    info: () => {},
    warn: () => {},
  })
  await assert.rejects(() => gw2.start(), err => err?.code === 'EADDRINUSE')
  await gw2.close()
  assert.equal(gw2.listening, false)
  assert.equal(fake.listenerCount(), 0)
  assert.throws(() => gw2.store.listUsers())
})
