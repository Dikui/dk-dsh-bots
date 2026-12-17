import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import {
  DEFAULT_MAX_TOOLS_LIST_BYTES,
  ResponseTooLargeError,
  ConnectorUrlError,
  loopbackHttp,
  isAllowedConnectorUrl,
  redactGatewayText,
  createGateway,
  createBearerGateway,
} from '../src/gateway.js'

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => {
          server.closeAllConnections?.()
          return new Promise((done) => server.close(() => done()))
        },
      })
    })
  })
}

test('createBearerGateway exports alias and injects real bearer token without exposing it to callers', async () => {
  assert.equal(createBearerGateway, createGateway)
  assert.equal(DEFAULT_MAX_TOOLS_LIST_BYTES, 16 * 1024 * 1024)

  const seenAuth = []
  let upstreamToken = 'real-secret-token-1'
  const upstream = await startHttpServer((req, res) => {
    seenAuth.push(req.headers.authorization || '')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (seenAuth.length === 1) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'expired' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-42' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true, method: body.method } }))
    })
  })

  let refreshCount = 0
  const gw = createBearerGateway({
    credential: (id) => id === 'demo'
      ? { url: `${upstream.url}/mcp`, token: upstreamToken }
      : undefined,
    onUnauthorized: async () => {
      refreshCount++
      upstreamToken = 'real-secret-token-2'
      return true
    },
  })

  try {
    await gw.listen()
    const clientUrl = gw.urlFor('demo')
    const clientHeaders = gw.headers()

    assert.match(clientUrl, /^http:\/\/127\.0\.0\.1:\d+\/c\/demo$/)
    assert.equal(clientHeaders.Authorization, `Bearer ${gw.nonce}`)
    assert.ok(!clientHeaders.Authorization.includes(upstreamToken))

    const res = await fetch(clientUrl, {
      method: 'POST',
      headers: {
        ...clientHeaders,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })

    assert.equal(res.status, 200)
    const json = await res.json()
    assert.deepEqual(json.result, { ok: true, method: 'ping' })
    assert.equal(refreshCount, 1)
    assert.deepEqual(seenAuth, [
      'Bearer real-secret-token-1',
      'Bearer real-secret-token-2',
    ])
    assert.ok(!seenAuth.some((h) => h.includes(gw.nonce)))
  } finally {
    await gw.close()
    await upstream.close()
  }
})

test('gateway hides wrong nonce with 404 and maps unrefreshed 401 to JSON-RPC -32001', async () => {
  const upstream = await startHttpServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
  })

  const gw = createBearerGateway({
    credential: () => ({ url: `${upstream.url}/mcp`, headers: { authorization: 'Bearer secret' } }),
    onUnauthorized: async () => false,
  })

  try {
    await gw.listen()
    const wrongNonce = await fetch(gw.urlFor('svc'), {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    })
    assert.equal(wrongNonce.status, 404)

    const unrefreshed = await fetch(gw.urlFor('svc'), {
      method: 'POST',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
    })
    assert.equal(unrefreshed.status, 200)
    const payload = await unrefreshed.json()
    assert.equal(payload.id, 8)
    assert.equal(payload.error.code, -32001)
  } finally {
    await gw.close()
    await upstream.close()
  }
})

test('SSRF guards validate loopback/HTTPS URLs strictly and reject unsafe URLs before network egress', async () => {
  assert.equal(loopbackHttp('http://127.0.0.1:8080/mcp'), true)
  assert.equal(loopbackHttp('http://localhost:3000/mcp'), true)
  assert.equal(loopbackHttp('http://[::1]:3000/mcp'), true)
  assert.equal(loopbackHttp('http://localhost.evil.com/mcp'), false)
  assert.equal(loopbackHttp('http://127.0.0.1:8080@evil.com/mcp'), false)
  assert.equal(loopbackHttp('http://[::ffff:127.0.0.1]/mcp'), false)

  assert.equal(isAllowedConnectorUrl('https://mcp.example.com/v1'), true)
  assert.equal(isAllowedConnectorUrl('http://127.0.0.1:3000/mcp'), true)
  assert.equal(isAllowedConnectorUrl('http://127.0.0.1:3000/mcp', { allowLoopbackHttp: false }), false)
  assert.equal(isAllowedConnectorUrl('http://169.254.169.254/latest/meta-data/'), false)
  assert.equal(isAllowedConnectorUrl('http://remote.example.com/mcp'), false)
  assert.equal(isAllowedConnectorUrl('file:///etc/passwd'), false)

  let egressHits = 0
  let targetUrl = 'http://127.0.0.1:1/unused'
  const upstream = await startHttpServer((_req, res) => {
    egressHits++
    res.writeHead(401)
    res.end()
  })
  targetUrl = `${upstream.url}/mcp`

  const gw = createBearerGateway({
    credential: () => ({ url: targetUrl, token: 'tok' }),
    onUnauthorized: async () => {
      targetUrl = 'http://169.254.169.254/latest/meta-data/'
      return true
    },
  })

  try {
    await gw.listen()
    const res = await fetch(gw.urlFor('pivot'), {
      method: 'POST',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    })
    assert.equal(res.status, 502)
    const msg = await res.text()
    assert.match(msg, /connector address must be https/)
    assert.equal(egressHits, 1)

    const cErr = new ConnectorUrlError('https://bad.test')
    assert.equal(cErr.name, 'ConnectorUrlError')
  } finally {
    await gw.close()
    await upstream.close()
  }
})

test('gateway does not follow upstream redirects and redacts tokens/keys in logs', async () => {
  let seenApiKey = null
  const upstream = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    seenApiKey = u.searchParams.get('api_key')
    res.writeHead(302, {
      location: 'https://redirected.example.com/?api_key=super-secret-qkey',
      'content-type': 'text/plain',
    })
    res.end('redirecting with secret Bearer secret-inline')
  })

  const logs = []
  const gw = createBearerGateway({
    credential: () => ({
      url: `${upstream.url}/mcp`,
      apiKey: 'super-secret-qkey',
      queryParam: 'api_key',
    }),
    redact: (s) => s.replaceAll('custom-secret', '[CUSTOM-REDACTED]'),
    log: (msg) => logs.push(msg),
  })

  try {
    await gw.listen()
    const res = await fetch(gw.urlFor('q'), {
      method: 'POST',
      redirect: 'manual',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    })
    assert.equal(seenApiKey, 'super-secret-qkey')
    assert.equal(res.status, 302)
    assert.equal(logs.length, 0)

    const redacted = redactGatewayText(
      'Failed Bearer secret-inline api_key=super-secret-qkey Basic dXNlcjpwYXNz custom-secret',
      {
        url: 'https://mcp.example.com/mcp?api_key=super-secret-qkey',
        headers: { authorization: 'Bearer secret-inline', 'x-basic': 'Basic dXNlcjpwYXNz' },
      },
      (s) => s.replaceAll('custom-secret', '[CUSTOM]'),
    )
    assert.ok(!redacted.includes('secret-inline'))
    assert.ok(!redacted.includes('super-secret-qkey'))
    assert.ok(!redacted.includes('dXNlcjpwYXNz'))
    assert.ok(!redacted.includes('custom-secret'))
  } finally {
    await gw.close()
    await upstream.close()
  }
})

test('readOnly filters tools/list, blocks write tools/call, and caps oversized tools/list payloads', async () => {
  const upstream = await startHttpServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'read_item', annotations: { readOnlyHint: true } },
              { name: 'write_item', annotations: { readOnlyHint: false } },
              { name: 'read_destructive', annotations: { readOnlyHint: true, destructiveHint: true } },
            ],
          },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { executed: body.params?.name } }))
    })
  })

  const gw = createBearerGateway({
    credential: () => ({ url: `${upstream.url}/mcp`, token: 'tok' }),
    readOnly: () => true,
  })

  const smallCapGw = createBearerGateway({
    credential: () => ({ url: `${upstream.url}/mcp`, token: 'tok' }),
    maxToolsListBytes: 40,
  })

  try {
    await gw.listen()
    const listRes = await fetch(gw.urlFor('ro'), {
      method: 'POST',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
    })
    const listJson = await listRes.json()
    assert.deepEqual(listJson.result.tools.map((t) => t.name), ['read_item'])
    assert.equal(gw.toolCount('ro'), 3)

    const blockedCall = await fetch(gw.urlFor('ro'), {
      method: 'POST',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'write_item' } }),
    })
    assert.equal(blockedCall.status, 200)
    const blockedJson = await blockedCall.json()
    assert.equal(blockedJson.error.code, -32600)

    const okCall = await fetch(gw.urlFor('ro'), {
      method: 'POST',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'read_item' } }),
    })
    const okJson = await okCall.json()
    assert.equal(okJson.result.executed, 'read_item')

    await smallCapGw.listen()
    const capRes = await fetch(smallCapGw.urlFor('ro'), {
      method: 'POST',
      headers: { ...smallCapGw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list' }),
    })
    assert.equal(capRes.status, 502)
    assert.deepEqual(await capRes.json(), { error: 'connector upstream failed' })
    const largeErr = new ResponseTooLargeError(100)
    assert.equal(largeErr.name, 'ResponseTooLargeError')
  } finally {
    await gw.close()
    await smallCapGw.close()
    await upstream.close()
  }
})
