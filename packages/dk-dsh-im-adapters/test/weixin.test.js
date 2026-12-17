import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'
import { createStandaloneContext, h, Status } from '../src/core-bridge.js'
import {
  createWeixinPlatform,
  loginStart,
  loginWait,
  parseWeixinAesKeys,
  quotedOf,
  trustedIlinkBase,
  trustedMediaUrl,
  WeixinAdapter,
} from '../src/adapters/weixin.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])

function startHttpServer(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, url: `http://127.0.0.1:${addr.port}` })
    })
  })
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('weixin SSRF trust helpers reject metadata IPs, downgrade attacks, userinfo, and blob schemes', () => {
  const relay = 'http://127.0.0.1:8787'
  assert.equal(trustedIlinkBase('https://ilinkai.weixin.qq.com/'), 'https://ilinkai.weixin.qq.com/')
  assert.equal(trustedIlinkBase('http://ilinkai.weixin.qq.com/'), undefined)
  assert.equal(trustedIlinkBase('http://169.254.169.254/', [relay]), undefined)
  assert.equal(trustedIlinkBase('http://user:pass@127.0.0.1:8787', [relay]), undefined)
  assert.equal(trustedIlinkBase('http://127.0.0.1:8787', [relay]), 'http://127.0.0.1:8787')

  assert.equal(trustedMediaUrl(new URL('https://novac2c.cdn.weixin.qq.com/c2c/download?x=1'), []), true)
  assert.equal(trustedMediaUrl(new URL('http://novac2c.cdn.weixin.qq.com/c2c/download'), []), false)
  assert.equal(trustedMediaUrl(new URL('blob:https://novac2c.cdn.weixin.qq.com/123'), ['https://novac2c.cdn.weixin.qq.com']), false)
  assert.equal(trustedMediaUrl(new URL('http://127.0.0.1:8787/upload?a=1'), [relay]), true)
  assert.equal(trustedMediaUrl(new URL('http://127.0.0.1:9999/upload'), [relay]), false)

  assert.deepEqual(quotedOf({ referenced_msg_id: 901, item_list: [{ ref_msg: { message_item: { text_item: { text: 'prev' } } } }] }), {
    ids: ['901'],
    text: 'prev',
  })
  const rawKey = randomBytes(16)
  assert.equal(parseWeixinAesKeys(rawKey.toString('base64'), '').length, 1)
  assert.equal(parseWeixinAesKeys('', rawKey.toString('hex')).length, 1)
})

test('weixin QR provision and check complete against mocked iLink endpoints', async () => {
  let statusCalls = 0
  const { server, url } = await startHttpServer(async (req, res) => {
    const reqUrl = new URL(req.url, url)
    if (reqUrl.pathname === '/ilink/bot/get_bot_qrcode') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ qrcode: 'ticket-1', qrcode_img_content: 'https://ilinkai.weixin.qq.com/qr/ticket-1' }))
      return
    }
    if (reqUrl.pathname === '/ilink/bot/get_qrcode_status') {
      statusCalls += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (statusCalls === 1) {
        res.end(JSON.stringify({ status: 'wait' }))
      } else if (statusCalls === 2) {
        res.end(JSON.stringify({ status: 'scaned', baseurl: url }))
      } else {
        res.end(JSON.stringify({
          status: 'confirmed',
          bot_token: 'wx-bot-token-99',
          baseurl: url,
          ilink_bot_id: 'wx-app-77',
          ilink_user_id: 'wx-owner-1',
        }))
      }
      return
    }
    if (reqUrl.pathname === '/ilink/bot/msg/notifystart') {
      const auth = req.headers.authorization
      if (auth === 'Bearer bad-token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: -14, errmsg: 'session expired' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
      return
    }
    res.writeHead(404).end()
  })

  try {
    const started = await loginStart({ qrBase: url })
    assert.equal(started.ticket, 'ticket-1')
    const wait1 = await loginWait({ ticket: started.ticket, qrBase: url })
    assert.equal(wait1.status, 'wait')
    statusCalls = 0

    const platform = createWeixinPlatform()
    const notices = []
    const provisioned = await platform.provision({
      options: platform.options({ qr: url, api: url }),
      label: 'My WeChat Bot',
      signal: AbortSignal.timeout(5000),
      notify: notice => notices.push(notice),
      prompt: async () => '',
    })
    assert.equal(provisioned.appId, 'wx-app-77')
    assert.equal(provisioned.secret, 'wx-bot-token-99')
    assert.equal(provisioned.owner, 'wx-owner-1')
    assert.equal(notices.length, 2)
    assert.match(notices[0].url, /ticket-1/)

    const ready = await platform.check({ appId: 'wx-app-77' }, { api: url }, 'wx-bot-token-99', AbortSignal.timeout(3000))
    assert.deepEqual(ready, { kind: 'ready' })

    const expired = await platform.check({ appId: 'wx-app-77' }, { api: url }, 'bad-token', AbortSignal.timeout(3000))
    assert.equal(expired.kind, 'incomplete')
    assert.equal(expired.issues[0].code, 'session_expired')
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('weixin polling, AES-128-ECB inbound/outbound images, context tokens, and -14 session expiry work end-to-end', async () => {
  const inboundKey = randomBytes(16)
  const cipher = createCipheriv('aes-128-ecb', inboundKey, null)
  const encryptedInbound = Buffer.concat([cipher.update(PNG_BYTES), cipher.final()])

  const sentMessages = []
  let pollStep = 0
  let lastAesHexFromUpload = ''
  let uploadedCiphertext

  const { server, url } = await startHttpServer(async (req, res) => {
    const reqUrl = new URL(req.url, url)
    if (reqUrl.pathname === '/ilink/bot/msg/notifystart') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
      return
    }
    if (reqUrl.pathname === '/ilink/bot/getupdates') {
      pollStep += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (pollStep === 1) {
        res.end(JSON.stringify({
          ret: 0,
          get_updates_buf: 'cursor-1',
          msgs: [
            {
              msg_id: 'm-1',
              from_user_id: 'wx-user-1',
              message_type: 1,
              create_time_ms: 1700000002000,
              context_token: 'ctx-newer',
              referenced_msg_id: 'orig-9',
              item_list: [
                { type: 1, text_item: { text: 'Hi WeChat' } },
                {
                  type: 2,
                  image_item: {
                    aeskey: inboundKey.toString('hex'),
                    media: { full_url: `${url}/cdn/in.enc`, aes_key: Buffer.from(inboundKey.toString('hex')).toString('base64') },
                  },
                },
              ],
            },
            {
              msg_id: 'm-stale',
              from_user_id: 'wx-user-1',
              message_type: 1,
              create_time_ms: 1700000001000,
              context_token: 'ctx-older-ignored',
              item_list: [{ type: 1, text_item: { text: 'Older message' } }],
            },
          ],
        }))
        return
      }
      if (pollStep === 2) {
        // Keep connection briefly until -14 test or disconnect triggers.
        await new Promise(r => setTimeout(r, 80))
        res.end(JSON.stringify({ ret: -14, errmsg: 'expired' }))
        return
      }
      res.end(JSON.stringify({ ret: 0, get_updates_buf: 'cursor-1', msgs: [] }))
      return
    }
    if (reqUrl.pathname === '/cdn/in.enc') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(encryptedInbound)
      return
    }
    if (reqUrl.pathname === '/ilink/bot/getuploadurl') {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      lastAesHexFromUpload = body.aeskey
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, upload_full_url: `${url}/cdn/upload?k=${body.filekey}` }))
      return
    }
    if (reqUrl.pathname === '/cdn/upload') {
      uploadedCiphertext = await readBody(req)
      res.writeHead(200, { 'x-encrypted-param': 'dl-param-999' })
      res.end()
      return
    }
    if (reqUrl.pathname === '/ilink/bot/sendmessage') {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      sentMessages.push(body.msg)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
      return
    }
    res.writeHead(404).end()
  })

  const ctx = createStandaloneContext()
  const received = []
  let offlineError
  ctx.on('message', session => received.push(session))
  ctx.on('login-updated', session => {
    if (session?.login?.status === Status.OFFLINE) offlineError = adapter.error
  })

  const adapter = new WeixinAdapter(ctx, {
    appId: 'wx-bot-1',
    token: 'wx-secret',
    api: url,
    baseUrl: url,
    cdn: `${url}/cdn`,
  })

  try {
    await adapter.connect()
    const deadline = Date.now() + 2000
    while (received.length < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(received.length, 2)
    assert.equal(received[0].message.chat.id, 'wx-user-1')
    assert.equal(received[0].message.quote.id, 'orig-9')
    // Monotonic context token keeps ctx-newer even though stale message arrived later.
    assert.equal(adapter.contextTokenFor('wx-user-1'), 'ctx-newer')

    const imgEl = received[0].message.content.children.find(el => el.type === 'img')
    assert.ok(imgEl?.attrs?.src)
    const routePath = imgEl.attrs.src.slice(imgEl.attrs.src.indexOf('/media/'))
    const routeResp = await adapter._internalHandler(routePath, { url: imgEl.attrs.src, headers: new Headers() })
    assert.equal(routeResp.status, 200)
    assert.deepEqual(Buffer.from(await routeResp.arrayBuffer()), PNG_BYTES)

    // Send outbound text + image using monotonic context token.
    await adapter.send({ chat: { id: 'wx-user-1', type: 'direct' } }, [
      h('p', 'Hello reply'),
      h('img', { src: 'data:image/png;base64,' + PNG_BYTES.toString('base64') }),
    ])
    assert.equal(sentMessages.length, 2)
    assert.equal(sentMessages[0].context_token, 'ctx-newer')
    assert.equal(sentMessages[0].item_list[0].text_item.text, 'Hello reply')
    assert.equal(sentMessages[1].item_list[0].image_item.media.encrypt_query_param, 'dl-param-999')

    // Verify AES-128-ECB uploaded bytes decrypt cleanly back to PNG_BYTES.
    const decipher = createDecipheriv('aes-128-ecb', Buffer.from(lastAesHexFromUpload, 'hex'), null)
    const decrypted = Buffer.concat([decipher.update(uploadedCiphertext), decipher.final()])
    assert.deepEqual(decrypted, PNG_BYTES)

    // Wait for pollStep 2 (-14 session expired) to transition adapter offline cleanly.
    const expDeadline = Date.now() + 2000
    while (adapter.status !== Status.OFFLINE && Date.now() < expDeadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(adapter.status, Status.OFFLINE)
    assert.match(String((adapter.error ?? offlineError)?.message ?? ''), /expired/i)
  } finally {
    await adapter.disconnect()
    await new Promise(r => server.close(r))
  }
})
