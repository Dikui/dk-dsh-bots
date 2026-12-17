import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createStandaloneContext, h, Status } from '../src/core-bridge.js'
import { createTelegramPlatform, TelegramAdapter } from '../src/adapters/telegram.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1, 1, 1])

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('telegram platform check validates getMe endpoint', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url.includes('good-tok') ? 200 : 401, { 'content-type': 'application/json' })
    res.end(req.url.includes('good-tok')
      ? JSON.stringify({ ok: true, result: { id: 99, username: 'demo_bot' } })
      : JSON.stringify({ ok: false, description: 'Unauthorized' }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${server.address().port}`

  try {
    const platform = createTelegramPlatform()
    assert.deepEqual(await platform.check({ appId: '99' }, { api }, '99:good-tok', AbortSignal.timeout(2000)), { kind: 'ready' })
    const bad = await platform.check({ appId: '99' }, { api }, '99:bad-tok', AbortSignal.timeout(2000))
    assert.equal(bad.kind, 'incomplete')
    assert.equal(bad.issues[0].code, 'invalid_token')
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('telegram polling, HTML fallback, PHOTO_INVALID_DIMENSIONS fallback, edit, and delete work end-to-end', async () => {
  const apiCalls = []
  let pollCount = 0

  const server = http.createServer(async (req, res) => {
    const method = req.url.split('/').pop()
    const contentType = req.headers['content-type'] || ''
    const raw = await readBody(req)
    const body = contentType.includes('application/json') ? JSON.parse(raw.toString('utf8')) : raw

    if (method === 'getMe') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { id: 42, username: 'test_bot' } }))
      return
    }
    if (method === 'getUpdates') {
      pollCount += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (pollCount === 1) {
        res.end(JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 100,
              message: {
                message_id: 501,
                date: 1700000000,
                chat: { id: -1001, type: 'supergroup', title: 'TG Group' },
                from: { id: 777, username: 'alice' },
                text: '@test_bot hello world',
                entities: [{ type: 'mention', offset: 0, length: 9 }],
              },
            },
            {
              update_id: 101,
              callback_query: {
                id: 'cq-1',
                from: { id: 777, first_name: 'Alice' },
                data: 'accept-btn',
                message: { message_id: 501, chat: { id: -1001, type: 'supergroup' } },
              },
            },
          ],
        }))
        return
      }
      await new Promise(r => setTimeout(r, 80))
      res.end(JSON.stringify({ ok: true, result: [] }))
      return
    }
    if (method === 'answerCallbackQuery') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: true }))
      return
    }
    if (method === 'sendMessage') {
      apiCalls.push({ method, body })
      if (body.parse_mode === 'HTML' && /TRIGGER_HTML_ERROR/.test(body.text)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { message_id: 800 + apiCalls.length } }))
      return
    }
    if (method === 'sendPhoto') {
      apiCalls.push({ method, body: '<multipart>' })
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }))
      return
    }
    if (method === 'sendDocument' || method === 'editMessageText' || method === 'deleteMessage') {
      apiCalls.push({ method, body: typeof body === 'object' && !Buffer.isBuffer(body) ? body : '<multipart>' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: method === 'sendDocument' ? { message_id: 901 } : true }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${server.address().port}`

  const ctx = createStandaloneContext()
  const messages = []
  const buttons = []
  ctx.on('message', s => messages.push(s))
  ctx.on('interaction/button', s => buttons.push(s))

  const adapter = new TelegramAdapter(ctx, { appId: '42', token: '42:good', api, pollTimeout: 1 })

  try {
    await adapter.connect()
    const deadline = Date.now() + 2000
    while ((messages.length < 1 || buttons.length < 1) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(adapter.status, Status.ONLINE)
    assert.equal(messages[0].message.mentions.self, true)
    assert.equal(buttons[0].button.data, 'accept-btn')

    // Send with HTML parse_mode failure -> plainFallback retries without parse_mode.
    const sent = await adapter.send({ chat: { id: '-1001', type: 'group' } }, [h('p', [h('b', 'TRIGGER_HTML_ERROR')])])
    assert.equal(apiCalls[0].method, 'sendMessage')
    assert.equal(apiCalls[0].body.parse_mode, 'HTML')
    assert.equal(apiCalls[1].method, 'sendMessage')
    assert.equal(apiCalls[1].body.parse_mode, undefined)

    // Edit & Delete sent handle.
    await adapter.edit(sent.handle, 'Updated text')
    assert.equal(apiCalls.at(-1).method, 'editMessageText')
    await adapter.delete(sent.handle)
    assert.equal(apiCalls.at(-1).method, 'deleteMessage')

    // Image upload falling back from sendPhoto -> sendDocument on PHOTO_INVALID_DIMENSIONS.
    await adapter.send({ chat: { id: '-1001', type: 'group' } }, [
      h('img', { src: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }),
    ])
    assert.equal(apiCalls.at(-2).method, 'sendPhoto')
    assert.equal(apiCalls.at(-1).method, 'sendDocument')
  } finally {
    await adapter.disconnect()
    await new Promise(r => server.close(r))
  }
})
