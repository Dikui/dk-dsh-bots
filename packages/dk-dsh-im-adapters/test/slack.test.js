import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createStandaloneContext, h, Status } from '../src/core-bridge.js'
import { createSlackPlatform, SlackAdapter } from '../src/adapters/slack.js'
import { WebSocketServer } from 'ws'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3, 3, 3, 3])

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('slack platform check validates auth.test & untrusted upload_url guard rejects foreign upload hosts', async () => {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1')
    if (reqUrl.pathname === '/auth.test') {
      const ok = req.headers.authorization === 'Bearer xoxb-good'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(ok ? JSON.stringify({ ok: true, bot_id: 'B1', user_id: 'U_BOT' }) : JSON.stringify({ ok: false, error: 'invalid_auth' }))
      return
    }
    if (reqUrl.pathname === '/files.getUploadURLExternal') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, file_id: 'F1', upload_url: 'http://169.254.169.254/evil' }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${server.address().port}/`

  try {
    const platform = createSlackPlatform()
    assert.deepEqual(
      await platform.check({ appId: 'sl-1' }, { api }, JSON.stringify({ botToken: 'xoxb-good', appToken: 'xapp-1' }), AbortSignal.timeout(2000)),
      { kind: 'ready' },
    )
    const bad = await platform.check({ appId: 'sl-1' }, { api }, JSON.stringify({ botToken: 'xoxb-bad', appToken: 'xapp-1' }), AbortSignal.timeout(2000))
    assert.equal(bad.kind, 'incomplete')

    const ctx = createStandaloneContext()
    const adapter = new SlackAdapter(ctx, { appId: 'sl-1', botToken: 'xoxb-good', appToken: 'xapp-1', api, connect: false })
    await assert.rejects(
      () => adapter.send({ chat: { id: 'C1', type: 'group' } }, [
        h('img', { src: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }),
      ]),
      /untrusted upload url/i,
    )
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('slack Socket Mode WS inbound events & actions, mrkdwn/blocks send, file upload, edit, and delete work end-to-end', async () => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise(r => wss.on('listening', r))
  const wsPort = wss.address().port

  const apiCalls = []
  let uploadedFileBytes
  let baseUrl = ''

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1')
    const raw = await readBody(req)
    const contentType = req.headers['content-type'] || ''
    const body = contentType.includes('application/json') ? JSON.parse(raw.toString('utf8')) : raw

    if (reqUrl.pathname === '/auth.test') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, user_id: 'U_SL_BOT', bot_id: 'B_SL_1', user: 'slackbot' }))
      return
    }
    if (reqUrl.pathname === '/apps.connections.open') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${wsPort}/sock` }))
      return
    }
    if (reqUrl.pathname === '/files.getUploadURLExternal') {
      apiCalls.push({ method: 'files.getUploadURLExternal', body: raw.toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, file_id: 'F_999', upload_url: `${baseUrl}upload-bin` }))
      return
    }
    if (reqUrl.pathname === '/upload-bin') {
      uploadedFileBytes = raw
      res.writeHead(200).end()
      return
    }
    if (reqUrl.pathname === '/files.completeUploadExternal') {
      apiCalls.push({ method: 'files.completeUploadExternal', body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, files: [{ id: 'F_999' }] }))
      return
    }
    const method = reqUrl.pathname.slice(1)
    apiCalls.push({ method, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, ts: '1700000001.000200', channel: 'C100' }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${server.address().port}/`

  const acks = []
  let activeWs
  wss.on('connection', (socket) => {
    activeWs = socket
    socket.on('message', (raw) => acks.push(JSON.parse(raw.toString('utf8'))))
    socket.send(JSON.stringify({ type: 'hello' }))
    socket.send(JSON.stringify({
      envelope_id: 'env-1',
      type: 'events_api',
      payload: {
        type: 'event_callback',
        event: {
          type: 'app_mention',
          channel: 'C100',
          channel_type: 'channel',
          user: 'U_HUMAN',
          text: '<@U_SL_BOT> hello *there*',
          ts: '1700000000.000100',
        },
      },
    }))
    socket.send(JSON.stringify({
      envelope_id: 'env-2',
      type: 'interactive',
      payload: {
        type: 'block_actions',
        user: { id: 'U_HUMAN', name: 'Dan' },
        channel: { id: 'C100', name: 'general' },
        message: { ts: '1700000000.000100' },
        actions: [{ action_id: 'sl-act-1', value: 'sl-val-1' }],
      },
    }))
  })

  const ctx = createStandaloneContext()
  const messages = []
  const buttons = []
  ctx.on('message', s => messages.push(s))
  ctx.on('interaction/button', s => buttons.push(s))

  const adapter = new SlackAdapter(ctx, { appId: 'sl-app-1', botToken: 'xoxb-1', appToken: 'xapp-1', api: baseUrl })

  try {
    await adapter.connect()
    const deadline = Date.now() + 2000
    while ((messages.length < 1 || buttons.length < 1 || acks.length < 2) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(adapter.status, Status.ONLINE)
    assert.equal(acks[0].envelope_id, 'env-1')
    assert.equal(acks[1].envelope_id, 'env-2')
    assert.equal(messages[0].message.mentions.self, true)
    assert.equal(buttons[0].button.data, 'sl-val-1')

    const sent = await adapter.send({ chat: { id: 'C100', type: 'group' } }, [
      h('p', [h('b', 'Slack'), h.text(' status')]),
      h('button-group', [h('button', { id: 'ok', data: 'yes' }, 'Confirm')]),
    ])
    const postCall = apiCalls.find(c => c.method === 'chat.postMessage')
    assert.ok(postCall)
    assert.match(postCall.body.text, /\*Slack\*/)
    assert.equal(postCall.body.blocks.at(-1).type, 'actions')

    await adapter.edit(sent.handle, 'Edited slack msg')
    assert.equal(apiCalls.at(-1).method, 'chat.update')

    await adapter.delete(sent.handle)
    assert.equal(apiCalls.at(-1).method, 'chat.delete')

    await adapter.send({ chat: { id: 'C100', type: 'group' } }, [
      h('img', { src: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }),
    ])
    assert.deepEqual(uploadedFileBytes, PNG_BYTES)
    assert.equal(apiCalls.at(-1).method, 'files.completeUploadExternal')

    activeWs?.close()
  } finally {
    await adapter.disconnect()
    await new Promise(r => wss.close(r))
    await new Promise(r => server.close(r))
  }
})
