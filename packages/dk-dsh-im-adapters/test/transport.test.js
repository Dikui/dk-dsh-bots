import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { chunkMarkdown, chunkTelegram, escapeHtml, hasVisibleTelegramText, telegramHtmlText } from '../src/format.js'
import {
  createChatQueue,
  detectImageMediaType,
  fetchWithDeadline,
  fileExtension,
  isHttpUrl,
  readCappedBytes,
} from '../src/transport/media.js'
import { retryDelay, retryWait } from '../src/transport/retry.js'
import {
  cacheSettled,
  closeOrTerminate,
  loadWs,
  parseSocketTarget,
  proxyBypassed,
  proxyForTarget,
  resolveProxyEnv,
  socketClass,
} from '../src/transport/socket.js'

test('retryDelay grows monotonically within jitter bounds and retryWait aborts promptly', async () => {
  const first = retryDelay(0)
  assert.equal(first, 250)
  assert.equal(retryDelay(1), 500)
  assert.equal(retryDelay(20), 30_000)

  const ac = new AbortController()
  const started = Date.now()
  setTimeout(() => ac.abort(new Error('cancel')), 20)
  await assert.rejects(() => retryWait(5000, ac.signal), /cancel/)
  assert.ok(Date.now() - started < 1000)
})

test('media helpers detect image signatures, cap oversized streams, enforce deadlines, and serialize chat queues', async () => {
  assert.equal(detectImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
  assert.equal(detectImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectImageMediaType(Buffer.from('GIF89a...')), 'image/gif')
  assert.equal(detectImageMediaType(Buffer.from('RIFF\0\0\0\0WEBP')), 'image/webp')
  assert.equal(fileExtension('photo.tar.PNG'), 'png')
  assert.equal(fileExtension('clip.jpg'), 'jpg')
  assert.equal(fileExtension('noext'), '')
  assert.equal(isHttpUrl('https://example.com/a'), true)
  assert.equal(isHttpUrl('file:///etc/passwd'), false)

  const over = new Response(Buffer.alloc(200, 65))
  assert.equal((await readCappedBytes(over, 100)).overLimit, true)

  const okResp = new Response(Buffer.from('hello world'))
  const capped = await readCappedBytes(okResp, 100)
  assert.equal(capped.bytes.toString('utf8'), 'hello world')

  await assert.rejects(() => fetchWithDeadline(async (_url, opts) => {
    await new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)))
  }, 'https://example.com', {}, () => {}, 25), (err) => err?.name === 'TimeoutError' || /abort|timeout/i.test(err.message))

  const order = []
  const queue = createChatQueue()
  await Promise.all([
    queue('c1', async () => {
      await new Promise(r => setTimeout(r, 20))
      order.push('c1-first')
    }),
    queue('c1', async () => {
      order.push('c1-second')
    }).catch(() => {}),
    queue('c2', async () => {
      order.push('c2-parallel')
    }),
  ])
  assert.equal(order[0], 'c2-parallel')
  assert.deepEqual(order.slice(1), ['c1-first', 'c1-second'])
})

test('format helpers escape HTML, chunk Telegram HTML & markdown cleanly, and detect visible text', () => {
  assert.equal(escapeHtml('a & <b> "c"'), 'a &amp; &lt;b&gt; "c"')
  assert.equal(hasVisibleTelegramText('   \n  '), false)
  assert.equal(hasVisibleTelegramText('<i>ok</i>'), true)
  assert.equal(telegramHtmlText('<b>Hi &amp; bye</b>'), 'Hi & bye')

  const long = 'Hello world! '.repeat(25)
  const mdChunks = chunkMarkdown(long, 60)
  assert.ok(mdChunks.length > 3)
  assert.ok(mdChunks.every(c => c.length <= 60))

  const tgMd = `**${'word '.repeat(30)}**`
  const tgChunks = chunkTelegram(tgMd, 40)
  assert.ok(tgChunks.length > 1)
  assert.ok(tgChunks.every(c => typeof c.html === 'string' && c.html.includes('<b>') && c.html.includes('</b>')))
})

test('socket proxy parsing, bypass rules, cacheSettled, and CONNECT proxy WS connection work end-to-end', async () => {
  assert.deepEqual(resolveProxyEnv({ https_proxy: 'http://127.0.0.1:8080' }, true), {
    protocol: 'http:',
    host: '127.0.0.1',
    port: 8080,
    username: '',
    password: '',
  })
  assert.equal(proxyBypassed('localhost,.internal', 'api.internal', 443), true)
  assert.equal(proxyBypassed('localhost,.internal', 'discord.com', 443), false)
  assert.equal(proxyForTarget(parseSocketTarget('wss://discord.com'), { https_proxy: 'http://127.0.0.1:9999' }).port, 9999)
  assert.equal(parseSocketTarget('wss://example.com/ws').port, 443)

  let calls = 0
  let failNext = true
  const loader = cacheSettled(async () => {
    calls += 1
    if (failNext) throw new Error('temp-fail')
    return 'ok'
  })
  await assert.rejects(() => loader(), /temp-fail/)
  failNext = false
  assert.equal(await loader(), 'ok')
  assert.equal(await loader(), 'ok')
  assert.equal(calls, 2)

  // Real loopback CONNECT proxy + WebSocketServer check.
  const wss = new WebSocketServer({ port: 0 })
  await new Promise(resolve => wss.on('listening', resolve))
  const wsPort = wss.address().port
  wss.on('connection', (client) => {
    client.on('message', (data) => client.send(`echo:${data.toString('utf8')}`))
  })

  let tunneled = false
  const proxyServer = http.createServer((_req, res) => res.end())
  proxyServer.on('connect', (req, clientSocket, head) => {
    tunneled = true
    const [host, portStr] = req.url.split(':')
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.byteLength) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
  })
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
  const proxyPort = proxyServer.address().port

  const RealWs = await loadWs()
  assert.equal(typeof RealWs, 'function')

  const prevHttpProxy = process.env.http_proxy
  const prevUpperHttpProxy = process.env.HTTP_PROXY
  process.env.http_proxy = `http://127.0.0.1:${proxyPort}`
  delete process.env.HTTP_PROXY

  let ws
  try {
    const ProxiedWs = await socketClass()
    ws = new ProxiedWs(`ws://127.0.0.1:${wsPort}`)
    const reply = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send('ping-tunnel'))
      ws.on('message', (data) => resolve(data.toString('utf8')))
      ws.on('error', reject)
    })
    assert.equal(tunneled, true)
    assert.equal(reply, 'echo:ping-tunnel')
  } finally {
    if (prevHttpProxy === undefined) delete process.env.http_proxy
    else process.env.http_proxy = prevHttpProxy
    if (prevUpperHttpProxy !== undefined) process.env.HTTP_PROXY = prevUpperHttpProxy
    closeOrTerminate(ws)
    await new Promise(r => wss.close(r))
    await new Promise(r => proxyServer.close(r))
  }
})
