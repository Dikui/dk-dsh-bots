import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createPushDispatcher,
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

