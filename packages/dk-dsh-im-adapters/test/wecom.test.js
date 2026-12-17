import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { createStandaloneContext, h, Status } from '../src/core-bridge.js'
import {
  createWecomPlatform,
  decodeDispositionFilename,
  decryptWecomMedia,
  WecomAdapter,
} from '../src/adapters/wecom.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])

function encryptWecomPkcs7(plaintext, key) {
  const blockSize = 32
  const rem = plaintext.byteLength % blockSize
  const pad = blockSize - rem
  const padded = Buffer.concat([plaintext, Buffer.alloc(pad, pad)])
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

test('wecom AES-256-CBC 32-byte PKCS7 decryption & content-disposition filename decoding', () => {
  const key = randomBytes(32)
  const aesKey = key.toString('base64').replace(/=+$/, '')
  const ciphertext = encryptWecomPkcs7(PNG_BYTES, key)
  assert.deepEqual(decryptWecomMedia(ciphertext, aesKey), PNG_BYTES)

  assert.equal(decodeDispositionFilename('attachment; filename*=utf-8\'\'hello%20world.pdf'), 'hello world.pdf')
  assert.equal(decodeDispositionFilename('attachment; filename="report.csv"'), 'report.csv')
})

test('wecom platform check handles subscribe ready & fatal errcode incomplete', async () => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise(r => wss.on('listening', r))
  const wsUrl = `ws://127.0.0.1:${wss.address().port}`

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8'))
      if (frame.cmd === 'aibot_subscribe') {
        const ok = frame.body?.secret === 'valid-secret'
        socket.send(JSON.stringify({
          headers: { req_id: frame.headers.req_id },
          errcode: ok ? 0 : 40014,
          errmsg: ok ? 'ok' : 'invalid secret',
        }))
      }
    })
  })

  try {
    const platform = createWecomPlatform()
    const ready = await platform.check({ appId: 'wc-bot' }, { wsUrl }, 'valid-secret', AbortSignal.timeout(2000))
    assert.deepEqual(ready, { kind: 'ready' })
    const bad = await platform.check({ appId: 'wc-bot' }, { wsUrl }, 'bad-secret', AbortSignal.timeout(2000))
    assert.equal(bad.kind, 'incomplete')
    assert.equal(bad.issues[0].code, 'invalid_credentials')
  } finally {
    await new Promise(r => wss.close(r))
  }
})

test('wecom WS subscribe, heartbeat, encrypted image & button events, and passive/active send paths', async () => {
  const aesRaw = randomBytes(32)
  const aesKeyStr = aesRaw.toString('base64').replace(/=+$/, '')
  const encImg = encryptWecomPkcs7(PNG_BYTES, aesRaw)

  const mediaServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="chart.png"',
    })
    res.end(encImg)
  })
  await new Promise(r => mediaServer.listen(0, '127.0.0.1', r))
  const mediaUrl = `http://127.0.0.1:${mediaServer.address().port}/media.bin`

  const wss = new WebSocketServer({ port: 0 })
  await new Promise(r => wss.on('listening', r))
  const wsUrl = `ws://127.0.0.1:${wss.address().port}`

  const receivedFrames = []
  let activeSocket
  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8'))
      receivedFrames.push(frame)
      if (frame.cmd === 'aibot_subscribe') {
        socket.send(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0 }))
        // Push inbound mixed text + encrypted image message.
        socket.send(JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'passive-req-1' },
          body: {
            msgid: 'wc-m-1',
            chattype: 'single',
            from: { userid: 'wxwork-user-1', name: 'Bob' },
            msgtype: 'mixed',
            mixed: {
              msg_item: [
                { msgtype: 'text', text: { content: 'Inspect chart' } },
                { msgtype: 'image', image: { url: mediaUrl, aeskey: aesKeyStr } },
              ],
            },
          },
        }))
        // Push template_card_event button click.
        socket.send(JSON.stringify({
          cmd: 'aibot_event_callback',
          headers: { req_id: 'passive-btn-1' },
          body: {
            chattype: 'group',
            chatid: 'wc-group-1',
            from: { userid: 'wxwork-user-1', name: 'Bob' },
            event: {
              eventtype: 'template_card_event',
              template_card_event: { event_key: 'confirm-action' },
            },
          },
        }))
        return
      }
      if (frame.cmd === 'ping') {
        socket.send(JSON.stringify({ cmd: 'pong', headers: { req_id: frame.headers.req_id }, errcode: 0 }))
        return
      }
      if (frame.cmd === 'aibot_respond_msg' || frame.cmd === 'aibot_send_msg') {
        socket.send(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0 }))
      }
    })
  })

  const ctx = createStandaloneContext()
  const messages = []
  const buttons = []
  ctx.on('message', s => messages.push(s))
  ctx.on('interaction/button', s => buttons.push(s))

  const adapter = new WecomAdapter(ctx, {
    appId: 'wc-bot-1',
    secret: 'wc-secret-1',
    wsUrl,
    heartbeatIntervalMs: 60,
  })

  try {
    await adapter.connect()
    const deadline = Date.now() + 2000
    while ((messages.length < 1 || buttons.length < 1 || !receivedFrames.some(f => f.cmd === 'ping')) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(adapter.status, Status.ONLINE)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].message.chat.id, 'wxwork-user-1')
    const imgNode = messages[0].message.content.children.find(el => el.type === 'img')
    assert.ok(imgNode?.attrs?.src)
    assert.equal(buttons.length, 1)
    assert.equal(buttons[0].button.data, 'confirm-action')

    // Send passive reply reusing remembered req_id with template_card buttons.
    await adapter.send({ chat: { id: 'wxwork-user-1', type: 'direct' } }, [
      h('p', [h('b', 'Choose'), h.text(' option')]),
      h('button-group', [h('button', { id: 'opt1', data: 'go' }, 'Proceed')]),
    ])
    const respond = receivedFrames.find(f => f.cmd === 'aibot_respond_msg')
    assert.ok(respond)
    assert.equal(respond.headers.req_id, 'passive-req-1')
    assert.equal(respond.body.msgtype, 'template_card')
    assert.equal(respond.body.template_card.button_selection.option_list[0].id, 'go')

    // Active send to a chat with no remembered passive req_id uses aibot_send_msg.
    await adapter.send({ chat: { id: 'wc-other-group', type: 'group' } }, 'Active alert')
    const active = receivedFrames.find(f => f.cmd === 'aibot_send_msg')
    assert.ok(active)
    assert.equal(active.body.chatid, 'wc-other-group')
    assert.equal(active.body.msgtype, 'markdown')

    activeSocket?.close()
  } finally {
    await adapter.disconnect()
    await new Promise(r => wss.close(r))
    await new Promise(r => mediaServer.close(r))
  }
})
