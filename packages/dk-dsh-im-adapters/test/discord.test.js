import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { createStandaloneContext, h, Status } from '../src/core-bridge.js'
import { createDiscordPlatform, DiscordAdapter } from '../src/adapters/discord.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 2, 2, 2])

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('discord platform check validates /users/@me token', async () => {
  const server = http.createServer((req, res) => {
    const ok = req.headers.authorization === 'Bot good-dc'
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
    res.end(ok ? JSON.stringify({ id: '1234', username: 'dc_bot', bot: true }) : JSON.stringify({ message: '401: Unauthorized' }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${server.address().port}`

  try {
    const platform = createDiscordPlatform()
    assert.deepEqual(await platform.check({ appId: '1234' }, { api }, 'good-dc', AbortSignal.timeout(2000)), { kind: 'ready' })
    const bad = await platform.check({ appId: '1234' }, { api }, 'bad-dc', AbortSignal.timeout(2000))
    assert.equal(bad.kind, 'incomplete')
    assert.equal(bad.issues[0].code, 'invalid_token')
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('discord Gateway WS identify, inbound message & button interaction, markdown/button send, edit, and delete work end-to-end', async () => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise(r => wss.on('listening', r))
  const wsPort = wss.address().port

  const restCalls = []
  const server = http.createServer(async (req, res) => {
    const contentType = req.headers['content-type'] || ''
    const raw = await readBody(req)
    const body = raw.byteLength > 0 && contentType.includes('application/json')
      ? JSON.parse(raw.toString('utf8'))
      : (raw.byteLength > 0 ? '<multipart>' : undefined)
    restCalls.push({ method: req.method, url: req.url, body })

    if (req.url === '/gateway/bot') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ url: `ws://127.0.0.1:${wsPort}` }))
      return
    }
    if (req.url.startsWith('/interactions/')) {
      res.writeHead(204).end()
      return
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: `msg-${restCalls.length}` }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${server.address().port}`

  const gatewayOps = []
  let activeWs
  wss.on('connection', (socket) => {
    activeWs = socket
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 80 } }))
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8'))
      gatewayOps.push(frame.op)
      if (frame.op === 2) {
        socket.send(JSON.stringify({
          op: 0,
          s: 1,
          t: 'READY',
          d: { user: { id: 'bot-dc-1', username: 'DiscordBot' }, session_id: 'sess-1' },
        }))
        socket.send(JSON.stringify({
          op: 0,
          s: 2,
          t: 'MESSAGE_CREATE',
          d: {
            id: 'dm-100',
            channel_id: 'chan-55',
            guild_id: 'guild-9',
            author: { id: 'usr-1', username: 'Charlie', bot: false },
            content: '<@bot-dc-1> status check',
            mentions: [{ id: 'bot-dc-1' }],
            attachments: [],
          },
        }))
        socket.send(JSON.stringify({
          op: 0,
          s: 3,
          t: 'INTERACTION_CREATE',
          d: {
            id: 'ix-1',
            token: 'ix-tok-1',
            type: 3,
            channel_id: 'chan-55',
            guild_id: 'guild-9',
            member: { user: { id: 'usr-1', username: 'Charlie' } },
            message: { id: 'dm-99', channel_id: 'chan-55' },
            data: { custom_id: 'dc-confirm' },
          },
        }))
      }
      if (frame.op === 1) {
        socket.send(JSON.stringify({ op: 11 }))
      }
    })
  })

  const ctx = createStandaloneContext()
  const messages = []
  const buttons = []
  ctx.on('message', s => messages.push(s))
  ctx.on('interaction/button', s => buttons.push(s))

  const adapter = new DiscordAdapter(ctx, { appId: 'bot-dc-1', token: 'dc-tok-1', api })

  try {
    await adapter.connect()
    const deadline = Date.now() + 2000
    while ((messages.length < 1 || buttons.length < 1) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(adapter.status, Status.ONLINE)
    assert.ok(gatewayOps.includes(2))
    assert.equal(messages[0].message.mentions.self, true)
    assert.equal(buttons[0].button.data, 'dc-confirm')

    const sent = await adapter.send({ chat: { id: 'chan-55', type: 'group' } }, [
      h('p', [h('b', 'Ready')]),
      h('button-group', [
        h('button', { id: 'go', theme: 'primary' }, 'Go'),
        h('button', { type: 'link', href: 'https://discord.com' }, 'Open'),
      ]),
    ])
    const postMsg = restCalls.find(c => c.url === '/channels/chan-55/messages' && c.method === 'POST')
    assert.ok(postMsg)
    assert.equal(postMsg.body.components[0].type, 1)
    assert.equal(postMsg.body.components[0].components[0].style, 1)
    assert.equal(postMsg.body.components[0].components[1].style, 5)

    await adapter.edit(sent.handle, 'Edited reply')
    const patchMsg = restCalls.find(c => c.method === 'PATCH')
    assert.ok(patchMsg)

    await adapter.delete(sent.handle)
    const delMsg = restCalls.find(c => c.method === 'DELETE')
    assert.ok(delMsg)

    await adapter.send({ chat: { id: 'chan-55', type: 'group' } }, [
      h('img', { src: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }),
    ])
    assert.equal(restCalls.at(-1).body, '<multipart>')

    activeWs?.close()
  } finally {
    await adapter.disconnect()
    await new Promise(r => wss.close(r))
    await new Promise(r => server.close(r))
  }
})
