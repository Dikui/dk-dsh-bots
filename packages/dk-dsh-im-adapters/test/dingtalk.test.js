import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { createStandaloneContext, h, Status } from '../src/core-bridge.js'
import { createDingtalkPlatform, DingtalkAdapter } from '../src/adapters/dingtalk.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('dingtalk platform check validates /gettoken credentials', async () => {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1')
    res.writeHead(200, { 'content-type': 'application/json' })
    if (reqUrl.searchParams.get('appsecret') === 'good') {
      res.end(JSON.stringify({ errcode: 0, access_token: 'tok-1', expires_in: 7200 }))
    } else {
      res.end(JSON.stringify({ errcode: 40089, errmsg: 'bad secret' }))
    }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    const platform = createDingtalkPlatform()
    const ready = await platform.check({ appId: 'dt-app' }, { oapiUrl: baseUrl }, 'good', AbortSignal.timeout(2000))
    assert.deepEqual(ready, { kind: 'ready' })
    const bad = await platform.check({ appId: 'dt-app' }, { oapiUrl: baseUrl }, 'bad', AbortSignal.timeout(2000))
    assert.equal(bad.kind, 'incomplete')
    assert.equal(bad.issues[0].code, 'invalid_credentials')
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('dingtalk Stream WS gateway inbound ACK, sessionWebhook eviction fallback to OpenAPI, and media upload', async () => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise(r => wss.on('listening', r))
  const wsPort = wss.address().port

  const acks = []
  const openApiCalls = []
  let webhookHits = 0
  let uploadedMedia = false

  const httpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1')
    if (reqUrl.pathname === '/gettoken') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, access_token: 'dt-access-1', expires_in: 7200 }))
      return
    }
    if (reqUrl.pathname === '/v1.0/gateway/connections/open') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ endpoint: `ws://127.0.0.1:${wsPort}/stream`, ticket: 'tkt-1' }))
      return
    }
    if (reqUrl.pathname === '/webhook/dead') {
      webhookHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      // First webhook hit returns 300001 (expired sessionWebhook) so adapter evicts & falls back to OpenAPI.
      res.end(JSON.stringify({ errcode: 300001, errmsg: 'session webhook expired' }))
      return
    }
    if (reqUrl.pathname === '/webhook/live') {
      webhookHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0 }))
      return
    }
    if (reqUrl.pathname === '/v1.0/robot/oToMessages/batchSend' || reqUrl.pathname === '/v1.0/robot/groupMessages/send') {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      openApiCalls.push({ path: reqUrl.pathname, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ processQueryKey: 'q-123' }))
      return
    }
    if (reqUrl.pathname === '/media/upload') {
      uploadedMedia = true
      await readBody(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, media_id: '@lADP-media-1' }))
      return
    }
    if (reqUrl.pathname === '/v1.0/robot/messageFiles/download') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ downloadUrl: `http://127.0.0.1:${httpServer.address().port}/files/pic.png` }))
      return
    }
    if (reqUrl.pathname === '/files/pic.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG_BYTES)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => httpServer.listen(0, '127.0.0.1', r))
  const httpBase = `http://127.0.0.1:${httpServer.address().port}`

  let wsSocket
  wss.on('connection', (socket) => {
    wsSocket = socket
    socket.on('message', (data) => {
      acks.push(JSON.parse(data.toString('utf8')))
    })
    socket.send(JSON.stringify({
      type: 'SYSTEM',
      headers: { topic: 'ping', messageId: 'sys-1' },
      data: 'opaque',
    }))
    socket.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { messageId: 'cb-1' },
      data: JSON.stringify({
        conversationType: '2',
        conversationId: 'cid-group-1',
        conversationTitle: 'Dev Room',
        senderStaffId: 'staff-1',
        senderNick: 'Alice',
        isInAtList: true,
        msgtype: 'text',
        msgId: 'dt-msg-1',
        text: { content: 'ping bot' },
        sessionWebhook: `${httpBase}/webhook/dead`,
        sessionWebhookExpiredTime: Date.now() + 60_000,
      }),
    }))
  })

  const ctx = createStandaloneContext()
  const received = []
  ctx.on('message', session => received.push(session))

  const adapter = new DingtalkAdapter(ctx, {
    appId: 'dt-app-1',
    clientSecret: 'dt-secret-1',
    gatewayUrl: httpBase,
    oapiUrl: httpBase,
  })

  try {
    await adapter.connect()
    const deadline = Date.now() + 2000
    while ((received.length < 1 || acks.length < 2) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(adapter.status, Status.ONLINE)
    assert.equal(received.length, 1)
    assert.equal(received[0].message.chat.id, 'cid-group-1')
    assert.equal(received[0].message.chat.type, 'group')
    assert.equal(received[0].message.mentions.self, true)
    assert.equal(acks[0].code, 200)
    assert.equal(acks[1].headers.messageId, 'cb-1')

    // First send hits /webhook/dead -> gets 300001 -> evicts stale webhook -> falls back to groupMessages/send!
    await adapter.send({ chat: { id: 'cid-group-1', type: 'group' } }, [h('p', [h('b', 'Hi'), h.text(' group')])])
    assert.equal(webhookHits, 1)
    assert.equal(openApiCalls.length, 1)
    assert.equal(openApiCalls[0].path, '/v1.0/robot/groupMessages/send')
    assert.equal(openApiCalls[0].body.msgKey, 'sampleMarkdown')

    // Image upload -> /media/upload + sampleImageMsg on oToMessages/batchSend.
    await adapter.send({ chat: { id: 'user-9', type: 'direct' } }, [
      h('img', { src: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }),
    ])
    assert.equal(uploadedMedia, true)
    assert.equal(openApiCalls.length, 2)
    assert.equal(openApiCalls[1].path, '/v1.0/robot/oToMessages/batchSend')
    assert.equal(openApiCalls[1].body.msgKey, 'sampleImageMsg')
    assert.match(openApiCalls[1].body.msgParam, /@lADP-media-1/)

    wsSocket?.close()
  } finally {
    await adapter.disconnect()
    await new Promise(r => wss.close(r))
    await new Promise(r => httpServer.close(r))
  }
})
