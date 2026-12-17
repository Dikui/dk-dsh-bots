// Shared production WebSocket transport for stream-based IM platforms.
// Routes `ws` connections through HTTP(S)_PROXY / no_proxy with HTTP CONNECT
// tunneling and bounded close/terminate teardown so blackholed peers never leak sockets.
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { connect as connectTcp, isIP } from 'node:net'
import { connect as connectTls } from 'node:tls'

export const CONNECT_TIMEOUT_MS = 15_000
export const CLOSE_GRACE_MS = 1_000
const MAX_PROXY_HEADER_BYTES = 16 * 1024

const envEntry = (env, lower) => env[lower] ?? env[lower.toUpperCase()]
const stripHostBrackets = (host) => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host)
const formatHost = (host) => (host.includes(':') ? `[${host}]` : host)

export const resolveProxyEnv = (env, secure) => {
  const slot = (lower) => {
    const raw = envEntry(env, lower)
    if (typeof raw !== 'string' || raw.trim() === '') return { present: false }
    return { present: true, raw: raw.trim() }
  }
  const parse = (raw) => {
    let parsed
    try { parsed = new URL(raw.includes('://') ? raw : `http://${raw}`) } catch { return undefined }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (!parsed.hostname) return undefined
    let username = ''
    let password = ''
    try {
      username = parsed.username ? decodeURIComponent(parsed.username) : ''
      password = parsed.password ? decodeURIComponent(parsed.password) : ''
    } catch { return undefined }
    return {
      protocol: parsed.protocol,
      host: stripHostBrackets(parsed.hostname),
      port: parsed.port !== '' ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
      username,
      password,
    }
  }
  const own = slot(secure ? 'https_proxy' : 'http_proxy')
  if (own.present) return parse(own.raw)
  if (!secure) return undefined
  const fallback = slot('http_proxy')
  return fallback.present ? parse(fallback.raw) : undefined
}

const canonicalHost = (raw) => {
  const host = stripHostBrackets(String(raw ?? '').toLowerCase().replace(/\.$/u, ''))
  if (host === '') return ''
  if (isIP(host) === 6) {
    try { return stripHostBrackets(new URL(`http://[${host}]/`).hostname) } catch { return '' }
  }
  return host
}

const parseValidPort = (text) => {
  if (!/^\d+$/u.test(text)) return undefined
  const port = Number(text)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

const splitRuleHostPort = (entry) => {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']')
    if (end === -1) return null
    const host = entry.slice(1, end).toLowerCase()
    if (host === '' || isIP(host) !== 6) return null
    const rest = entry.slice(end + 1)
    if (rest === '') return { host, port: undefined }
    if (!rest.startsWith(':')) return null
    const port = parseValidPort(rest.slice(1))
    if (port === undefined) return null
    return { host, port }
  }
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) {
    const port = parseValidPort(entry.slice(colon + 1))
    if (port === undefined) return null
    return { host: entry.slice(0, colon).toLowerCase(), port }
  }
  return { host: entry.toLowerCase(), port: undefined }
}

export const proxyBypassed = (noProxy, host, port) => {
  if (typeof noProxy !== 'string' || noProxy.trim() === '') return false
  const target = canonicalHost(host)
  if (!target) return false
  for (const raw of noProxy.split(/[,\s]+/u)) {
    const entry = raw.trim()
    if (!entry) continue
    const parsedRule = splitRuleHostPort(entry)
    if (parsedRule === null) continue
    const { host: ruleHostRaw, port: rulePort } = parsedRule
    if (rulePort !== undefined && Number(port) !== rulePort) continue
    const rule = canonicalHost(ruleHostRaw.replace(/^\*?\./u, ''))
    if (!rule) continue
    if (rule === '*') return true
    if (target === rule || target.endsWith(`.${rule}`)) return true
  }
  return false
}

export const proxyForTarget = (target, env = process.env) => {
  if (proxyBypassed(envEntry(env, 'no_proxy'), target.host, target.port)) return undefined
  return resolveProxyEnv(env, target.secure)
}

export const parseSocketTarget = (address) => {
  if (typeof address !== 'string' && !(address instanceof URL)) return undefined
  let parsed
  try { parsed = new URL(address instanceof URL ? address.href : address) } catch { return undefined }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined
  const secure = parsed.protocol === 'wss:'
  return {
    secure,
    host: stripHostBrackets(parsed.hostname),
    port: parsed.port !== '' ? Number(parsed.port) : (secure ? 443 : 80),
  }
}

const waitSocketEvent = (socket, event, failure) => new Promise((resolve, reject) => {
  const done = (fn, value) => {
    cleanup()
    fn(value)
  }
  const onEvent = () => done(resolve, socket)
  const onError = error => done(reject, error)
  const onClose = () => done(reject, new Error(failure))
  function cleanup() {
    socket.off(event, onEvent)
    socket.off('error', onError)
    socket.off('close', onClose)
  }
  socket.once(event, onEvent)
  socket.once('error', onError)
  socket.once('close', onClose)
})

const readProxyStatus = (socket) => new Promise((resolve, reject) => {
  let buf = Buffer.allocUnsafe(2048)
  let len = 0
  const finish = (fn, value) => {
    cleanup()
    fn(value)
  }
  const drain = () => {
    let chunk
    while ((chunk = socket.read(1)) !== null) {
      if (len === buf.length) {
        const grown = Buffer.allocUnsafe(Math.min(buf.length * 2, MAX_PROXY_HEADER_BYTES + 1))
        buf.copy(grown, 0, 0, len)
        buf = grown
      }
      buf[len] = chunk[0]
      len += 1
      if (len >= 4
        && buf[len - 4] === 0x0d && buf[len - 3] === 0x0a
        && buf[len - 2] === 0x0d && buf[len - 1] === 0x0a) {
        const head = buf.subarray(0, len - 4).toString('latin1')
        const match = /^HTTP\/\d\.\d (\d{3})(?:[ \t].*)?$/u.exec(head.split('\r\n')[0] ?? '')
        if (!match) {
          finish(reject, new Error('the proxy answered the CONNECT with a malformed response'))
          return
        }
        finish(resolve, Number(match[1]))
        return
      }
      if (len > MAX_PROXY_HEADER_BYTES) {
        finish(reject, new Error('the proxy CONNECT response headers exceed the size cap'))
        return
      }
    }
  }
  const onError = error => finish(reject, error)
  const onClose = () => finish(reject, new Error('the proxy closed before answering the CONNECT'))
  function cleanup() {
    socket.off('readable', drain)
    socket.off('error', onError)
    socket.off('close', onClose)
    socket.off('end', onClose)
  }
  socket.on('readable', drain)
  socket.once('error', onError)
  socket.once('close', onClose)
  socket.once('end', onClose)
  drain()
})

const dialTunnel = async (proxy, options, secureTarget, tlsOptions, state) => {
  const servername = isIP(proxy.host) === 0 ? proxy.host : undefined
  const clientTls = {}
  for (const key of ['ca', 'rejectUnauthorized', 'cert', 'key', 'passphrase']) {
    if (tlsOptions[key] !== undefined) clientTls[key] = tlsOptions[key]
  }
  const raw = proxy.protocol === 'https:'
    ? connectTls({ ...clientTls, host: proxy.host, port: proxy.port, ...(servername !== undefined ? { servername } : {}) })
    : connectTcp({ host: proxy.host, port: proxy.port })
  state.socket = raw
  raw.setNoDelay(true)
  const timeout = setTimeout(() => raw.destroy(new Error('the proxy CONNECT timed out')), CONNECT_TIMEOUT_MS)
  timeout.unref?.()
  try {
    await waitSocketEvent(raw, proxy.protocol === 'https:' ? 'secureConnect' : 'connect', 'the proxy connection closed before connecting')
    const authority = `${formatHost(options.host)}:${String(options.port)}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    if (proxy.username !== '' || proxy.password !== '') {
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}`)
    }
    lines.push('Proxy-Connection: Keep-Alive', '', '')
    raw.write(lines.join('\r\n'))
    const status = await readProxyStatus(raw)
    if (status < 200 || status >= 300) {
      throw new Error(`the proxy rejected the CONNECT with status ${String(status)}`)
    }
    if (!secureTarget) return raw
    const targetHost = stripHostBrackets(String(options.host ?? ''))
    const targetServername = isIP(targetHost) === 0 && targetHost !== '' ? targetHost : undefined
    const secure = connectTls({
      ...tlsOptions,
      socket: raw,
      host: targetHost,
      servername: targetServername,
      path: undefined,
    })
    state.socket = secure
    await waitSocketEvent(secure, 'secureConnect', 'the TLS handshake over the proxy tunnel closed early')
    return secure
  } catch (error) {
    state.socket?.destroy()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

const connectAgentClass = (base) => class extends base {
  constructor(proxy, secureTarget) {
    super()
    this.proxyTarget = { proxy, secureTarget }
  }
  createSocket(req, options, callback) {
    const { proxy, secureTarget } = this.proxyTarget
    if (req.destroyed || req.aborted) {
      callback(new Error('the proxy CONNECT request was aborted'))
      return
    }
    const state = { socket: undefined }
    let adopted = false
    const orphan = () => {
      if (!adopted) state.socket?.destroy()
    }
    const release = () => {
      req.off('abort', orphan)
      req.off('close', orphan)
      req.off('socket', onAssigned)
    }
    const onAssigned = () => {
      adopted = true
      release()
    }
    req.once('abort', orphan)
    req.once('close', orphan)
    req.once('socket', onAssigned)
    dialTunnel(proxy, options, secureTarget, options, state).then(
      (socket) => {
        if (req.destroyed || req.aborted) {
          release()
          socket.destroy()
          callback(new Error('the proxy CONNECT request was aborted'))
          return
        }
        const onFree = () => {
          if (!adopted) {
            release()
            socket.destroy()
          }
        }
        socket.once('free', onFree)
        req.once('socket', () => socket.off('free', onFree))
        callback(null, socket)
        if (!adopted && (req.destroyed || req.aborted)) {
          release()
          socket.off('free', onFree)
          socket.destroy()
        }
      },
      (error) => {
        release()
        callback(error)
      },
    )
  }
}

const HttpConnectAgent = connectAgentClass(HttpAgent)
const HttpsConnectAgent = connectAgentClass(HttpsAgent)

export const proxiedSocketClass = (WsClass) => class extends WsClass {
  constructor(address, protocols, options) {
    let protos = protocols
    let opts = options
    if (protos === undefined) protos = []
    else if (!Array.isArray(protos)) {
      if (typeof protos === 'object' && protos !== null) {
        opts = protos
        protos = []
      } else {
        protos = [protos]
      }
    }
    if (address !== null && opts?.agent === undefined && opts?.createConnection === undefined) {
      const target = parseSocketTarget(address)
      const proxy = target === undefined ? undefined : proxyForTarget(target)
      if (proxy !== undefined) {
        const AgentClass = target.secure ? HttpsConnectAgent : HttpConnectAgent
        super(address, protos, { ...opts, agent: new AgentClass(proxy, target.secure) })
        return
      }
    }
    super(address, protos, opts)
  }
}

export const cacheSettled = (produce) => {
  let cached
  return () => {
    cached ??= produce().then(
      value => value,
      (error) => { cached = undefined; throw error },
    )
    return cached
  }
}

export const loadWs = cacheSettled(() => import('ws').then(mod => proxiedSocketClass(mod.default)))

export const socketClass = (env) => env?.WebSocket !== undefined && env.WebSocket !== null && env.WebSocket !== globalThis.WebSocket
  ? Promise.resolve(env.WebSocket)
  : loadWs()

export const closeOrTerminate = (target, code, reason, graceMs = CLOSE_GRACE_MS) => {
  if (target === undefined || target === null) return
  try { target.close(code, reason) } catch { /* already gone */ }
  if (typeof target.terminate !== 'function') return
  if (target.readyState === 3) return
  let timer
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (typeof target.removeEventListener === 'function') target.removeEventListener('close', cancel)
    else if (typeof target.removeListener === 'function') target.removeListener('close', cancel)
  }
  if (typeof target.addEventListener === 'function') target.addEventListener('close', cancel, { once: true })
  else if (typeof target.once === 'function') target.once('close', cancel)
  else if (typeof target.on === 'function') target.on('close', cancel)
  timer = setTimeout(() => {
    cancel()
    try {
      if (target.readyState !== 3) target.terminate()
    } catch { /* already gone */ }
  }, graceMs)
  timer.unref?.()
}

export const terminateSocket = (target, code, reason) => {
  try {
    if (typeof target?.terminate === 'function') target.terminate()
    else target?.close?.(code, reason)
  } catch { /* already gone */ }
}

export const boundPeerClose = (target) => {
  if (typeof target?.addEventListener !== 'function') return
  target.addEventListener('open', () => {
    if (typeof target._receiver?.on !== 'function') return
    target._receiver.on('conclude', () => closeOrTerminate(target, 1000, 'peer closing'))
  }, { once: true })
}
