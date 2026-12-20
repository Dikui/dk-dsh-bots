import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildFeishuAppLink,
  createPushDispatcher,
  parseFeishuRecipient,
  signWebhookBody,
} from '../src/edge/push.js'
import { createGatewayStore } from '../src/edge/store.js'

function withTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dke-push-'))
  const store = createGatewayStore(join(dir, 'gateway.sqlite'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

test('Bark driver supports private URL, preview vs minimal, Shortcuts & Web PWA deep links, and AES-128-CBC encryption', async (t) => {
  const store = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice' })
  const secret16 = '0123456789abcdef'
  store.setPushTarget({
    userId: 'u1',
    driver: 'bark',
    endpointUrl: 'https://push.example.com/devkey123',
    privacyMode: 'preview',
    secret: secret16,
    shortcutName: '看Bot结果',
  })

  const sent = []
  const dispatcher = createPushDispatcher({
    store,
    fetchFn: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body), headers: init.headers })
      return { ok: true, status: 200 }
    },
  })

  const run = store.createRun({
    runId: 'run_abc123',
    userId: 'u1',
    botId: 'b1',
    botName: '研究助理',
    requestId: 'edge:1',
    status: 'completed',
    replyText: '这是完整的总结正文',
  })
  const res = await dispatcher.notifyRunTerminal(run)
  assert.equal(res.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, 'https://push.example.com/push')
  assert.equal(sent[0].body.device_key, 'devkey123')
  assert.ok(sent[0].body.ciphertext && sent[0].body.iv)

  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(secret16, 'utf8'), Buffer.from(sent[0].body.iv, 'utf8'))
  const plain = Buffer.concat([
    decipher.update(Buffer.from(sent[0].body.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8')
  const inner = JSON.parse(plain)
  assert.equal(inner.title, '[研究助理] 任务已完成')
  assert.equal(inner.body, '这是完整的总结正文')
  assert.equal(inner.group, '研究助理')
  assert.equal(inner.url, `shortcuts://run-shortcut?name=${encodeURIComponent('看Bot结果')}&input=run_abc123`)

  // Duplicate notification suppressed
  const dup = await dispatcher.notifyRunTerminal(store.getRun('run_abc123'))
  assert.equal(dup.skipped, true)
  assert.equal(sent.length, 1)

  // Web PWA deep link takes priority when webBaseUrl is set; minimal privacy omits reply content
  store.setPushTarget({
    userId: 'u1',
    driver: 'bark',
    endpointUrl: 'https://push.example.com/devkey123',
    privacyMode: 'minimal',
    secret: null,
    webBaseUrl: 'https://bot.example.com/',
  })
  const run2 = store.createRun({
    runId: 'run_min',
    userId: 'u1',
    botId: 'research bot',
    botName: '研究助理',
    requestId: 'edge:2',
    status: 'completed',
    replyText: '敏感机密内容',
  })
  await dispatcher.notifyRunTerminal(run2)
  assert.equal(sent[1].body.body.includes('敏感机密内容'), false)
  assert.equal(sent[1].body.url, 'https://bot.example.com/?bot=research%20bot&run=run_min')
})

test('Webhook driver sends HMAC-SHA256 signature header', async (t) => {
  const store = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice' })
  store.setPushTarget({
    userId: 'u1',
    driver: 'webhook',
    endpointUrl: 'https://hooks.example.com/notify',
    privacyMode: 'preview',
    secret: 'whsec_test',
  })
  let captured
  const dispatcher = createPushDispatcher({
    store,
    fetchFn: async (url, init) => {
      captured = { url, headers: init.headers, rawBody: init.body }
      return { ok: true, status: 200 }
    },
  })
  const run = store.createRun({
    runId: 'run_wh',
    userId: 'u1',
    botId: 'b1',
    botName: 'BotA',
    requestId: 'edge:3',
    status: 'failed',
    error: { code: 'TIMEOUT', message: 'upstream timeout' },
  })
  const res = await dispatcher.notifyRunTerminal(run)
  assert.equal(res.ok, true)
  assert.equal(captured.headers['x-dke-signature'], signWebhookBody(captured.rawBody, 'whsec_test'))
})

test('parseFeishuRecipient and buildFeishuAppLink validate prefixes, URIs, and link modes', () => {
  assert.deepEqual(parseFeishuRecipient('ou_alice123'), {
    receiveIdType: 'open_id',
    receiveId: 'ou_alice123',
    endpointUrl: 'feishu://open_id/ou_alice123',
  })
  assert.deepEqual(parseFeishuRecipient('oc_chat999'), {
    receiveIdType: 'chat_id',
    receiveId: 'oc_chat999',
    endpointUrl: 'feishu://chat_id/oc_chat999',
  })
  assert.deepEqual(parseFeishuRecipient('on_union88'), {
    receiveIdType: 'union_id',
    receiveId: 'on_union88',
    endpointUrl: 'feishu://union_id/on_union88',
  })
  assert.deepEqual(parseFeishuRecipient('emp_1024', 'user_id'), {
    receiveIdType: 'user_id',
    receiveId: 'emp_1024',
    endpointUrl: 'feishu://user_id/emp_1024',
  })
  assert.deepEqual(parseFeishuRecipient('feishu://open_id/ou_uri_01'), {
    receiveIdType: 'open_id',
    receiveId: 'ou_uri_01',
    endpointUrl: 'feishu://open_id/ou_uri_01',
  })
  // Rejects ambiguous, conflicting, malformed, or HTTP URL inputs
  assert.equal(parseFeishuRecipient('emp_1024'), null)
  assert.equal(parseFeishuRecipient('feishu://open_id/ou_uri_01', 'chat_id'), null)
  assert.equal(parseFeishuRecipient('ou_bad', 'invalid_type'), null)
  assert.equal(parseFeishuRecipient('https://push.example.com/dev1'), null)
  assert.equal(parseFeishuRecipient('ou_bad/slash'), null)

  // web_app default link mode
  const run = { botId: 'research bot', runId: 'run_42' }
  assert.equal(
    buildFeishuAppLink({ appId: 'cli_app1', linkMode: 'web_app' }, run),
    `https://applink.feishu.cn/client/web_app/open?appId=cli_app1&mode=appCenter&path=${encodeURIComponent('/?bot=research%20bot&run=run_42')}`,
  )
  assert.equal(
    buildFeishuAppLink({ appId: 'cli_app1', linkMode: 'web_app' }, run, { test: true }),
    'https://applink.feishu.cn/client/web_app/open?appId=cli_app1&mode=appCenter',
  )
  // web_url mode and fallback when webBaseUrl is missing
  assert.equal(
    buildFeishuAppLink({ appId: 'cli_app1', linkMode: 'web_url', webBaseUrl: 'https://bot.example.com/' }, run),
    `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://bot.example.com/?bot=research%20bot&run=run_42')}`,
  )
  assert.equal(
    buildFeishuAppLink({ appId: 'cli_app1', linkMode: 'web_url', webBaseUrl: null }, run),
    `https://applink.feishu.cn/client/web_app/open?appId=cli_app1&mode=appCenter&path=${encodeURIComponent('/?bot=research%20bot&run=run_42')}`,
  )
})

test('Feishu driver caches token, respects minimal vs preview privacy, refreshes expired token, and reports API errors', async (t) => {
  const store = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice' })
  store.setPushTarget({
    userId: 'u1',
    driver: 'feishu',
    endpointUrl: 'feishu://open_id/ou_alice01',
    privacyMode: 'minimal',
  })

  let authCalls = 0
  let msgCalls = 0
  const calls = []
  let nowMs = 1_000_000
  let nextMsgResponse = () => ({ ok: true, status: 200, json: async () => ({ code: 0, msg: 'ok' }) })

  const feishu = {
    appId: 'cli_test_app',
    appSecret: 'sec_very_secret',
    linkMode: 'web_app',
    webBaseUrl: 'https://bot.example.com',
  }
  const dispatcher = createPushDispatcher({
    store,
    feishu,
    now: () => nowMs,
    fetchFn: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        authCalls += 1
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, tenant_access_token: `tok_${authCalls}`, expire: 7200 }),
        }
      }
      msgCalls += 1
      return nextMsgResponse(msgCalls)
    },
  })

  // 1. Minimal completed run hides replyText, uses plain_text and web_app AppLink
  const r1 = store.createRun({
    runId: 'run_fs_1',
    userId: 'u1',
    botId: 'research',
    botName: '深度调研',
    requestId: 'edge:fs1',
    status: 'completed',
    replyText: '机密报告正文不可泄露',
  })
  assert.equal((await dispatcher.notifyRunTerminal(r1)).ok, true)
  assert.equal(authCalls, 1)
  assert.equal(msgCalls, 1)
  const msg1 = calls.at(-1)
  assert.equal(msg1.url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id')
  assert.equal(msg1.headers.authorization, 'Bearer tok_1')
  assert.equal(msg1.body.receive_id, 'ou_alice01')
  assert.equal(msg1.body.msg_type, 'interactive')
  const card1 = JSON.parse(msg1.body.content)
  assert.equal(card1.header.template, 'blue')
  assert.equal(card1.elements[0].text.tag, 'plain_text')
  assert.equal(msg1.body.content.includes('机密报告正文不可泄露'), false)
  assert.equal(
    card1.elements[1].actions[0].url,
    `https://applink.feishu.cn/client/web_app/open?appId=cli_test_app&mode=appCenter&path=${encodeURIComponent('/?bot=research&run=run_fs_1')}`,
  )

  // 2. Minimal failed run hides error.message and reuses cached token
  const r2 = store.createRun({
    runId: 'run_fs_2',
    userId: 'u1',
    botId: 'research',
    botName: '深度调研',
    requestId: 'edge:fs2',
    status: 'failed',
    error: { code: 'ERR', message: 'secret stack detail' },
  })
  assert.equal((await dispatcher.notifyRunTerminal(r2)).ok, true)
  assert.equal(authCalls, 1)
  assert.equal(msgCalls, 2)
  const card2 = JSON.parse(calls.at(-1).body.content)
  assert.equal(card2.header.template, 'red')
  assert.equal(calls.at(-1).body.content.includes('secret stack detail'), false)

  // 3. waiting_human uses orange template
  const rWait = store.createRun({
    runId: 'run_fs_w',
    userId: 'u1',
    botId: 'research',
    botName: '深度调研',
    requestId: 'edge:fsw',
    status: 'waiting_human',
  })
  assert.equal((await dispatcher.notifyRunTerminal(rWait)).ok, true)
  assert.equal(JSON.parse(calls.at(-1).body.content).header.template, 'orange')

  // 4. Preview mode clips replyText to 80 chars and keeps plain_text
  const longText = '摘'.repeat(120)
  store.setPushTarget({
    userId: 'u1',
    driver: 'feishu',
    endpointUrl: 'feishu://open_id/ou_alice01',
    privacyMode: 'preview',
  })
  const r3 = store.createRun({
    runId: 'run_fs_3',
    userId: 'u1',
    botId: 'research',
    botName: '深度调研',
    requestId: 'edge:fs3',
    status: 'completed',
    replyText: longText,
  })
  assert.equal((await dispatcher.notifyRunTerminal(r3)).ok, true)
  const card3 = JSON.parse(calls.at(-1).body.content)
  assert.equal(card3.elements[0].text.tag, 'plain_text')
  assert.equal(card3.elements[0].text.content, `${'摘'.repeat(80)}…`)

  // 5. Expired token (code 99991663 on HTTP 200) refreshes token and retries once
  nextMsgResponse = (count) => count === 5
    ? { ok: true, status: 200, json: async () => ({ code: 99991663, msg: 'invalid token' }) }
    : { ok: true, status: 200, json: async () => ({ code: 0, msg: 'ok' }) }
  const r4 = store.createRun({
    runId: 'run_fs_4',
    userId: 'u1',
    botId: 'research',
    botName: '深度调研',
    requestId: 'edge:fs4',
    status: 'completed',
    replyText: '重试成功',
  })
  assert.equal((await dispatcher.notifyRunTerminal(r4)).ok, true)
  assert.equal(authCalls, 2)
  assert.equal(calls.at(-1).headers.authorization, 'Bearer tok_2')

  // 6. Business error on HTTP 200 fails loudly without retrying
  nextMsgResponse = () => ({ ok: true, status: 200, json: async () => ({ code: 230001, msg: 'bot not visible' }) })
  const callsBeforeErr = msgCalls
  const errRes = await dispatcher.sendTestPush('u1')
  assert.equal(errRes.ok, false)
  assert.match(errRes.error.message, /230001/)
  assert.equal(msgCalls, callsBeforeErr + 1)

  // 7. sendTestPush succeeds with home AppLink (no bot/run query)
  nextMsgResponse = () => ({ ok: true, status: 200, json: async () => ({ code: 0, msg: 'ok' }) })
  const testRes = await dispatcher.sendTestPush('u1')
  assert.equal(testRes.ok, true)
  const testCard = JSON.parse(calls.at(-1).body.content)
  assert.equal(testCard.elements[1].actions[0].url, 'https://applink.feishu.cn/client/web_app/open?appId=cli_test_app&mode=appCenter')

  // 8. Missing credentials returns explicit error
  const unconfigured = createPushDispatcher({ store })
  const missingRes = await unconfigured.sendTestPush('u1')
  assert.equal(missingRes.ok, false)
  assert.match(missingRes.error.message, /not configured/i)

  // 9. web_url link mode works end-to-end
  const webUrlDispatcher = createPushDispatcher({
    store,
    feishu: { ...feishu, linkMode: 'web_url' },
    fetchFn: async (url, init) => {
      if (url.endsWith('/tenant_access_token/internal')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok_w', expire: 7200 }) }
      }
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ code: 0 }) }
    },
  })
  const r5 = store.createRun({
    runId: 'run_fs_5',
    userId: 'u1',
    botId: 'b1',
    botName: 'B1',
    requestId: 'edge:fs5',
    status: 'completed',
    replyText: 'ok',
  })
  assert.equal((await webUrlDispatcher.notifyRunTerminal(r5)).ok, true)
  const card5 = JSON.parse(calls.at(-1).body.content)
  assert.equal(
    card5.elements[1].actions[0].url,
    `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://bot.example.com/?bot=b1&run=run_fs_5')}`,
  )
})
