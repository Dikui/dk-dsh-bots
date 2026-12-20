// Pluggable push dispatcher: Bark (private or public, optional AES-CBC E2E encryption,
// Web PWA `?bot=&run=` or Shortcuts deep link) + generic HMAC-signed Webhook driver.
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'

const PUSH_TIMEOUT_MS = 5_000
const PREVIEW_MAX_CHARS = 80
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isAllowedPushUrl(rawUrl, { allowInsecureLoopback = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return false
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol === 'https:') return true
    if (allowInsecureLoopback && parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
      return true
    }
    return false
  } catch {
    return false
  }
}

export function encryptBarkPayload(payloadObj, secret) {
  const keyBuf = Buffer.from(String(secret), 'utf8')
  if (keyBuf.length !== 16 && keyBuf.length !== 32) {
    throw new Error('Bark AES secret must be exactly 16 bytes (AES-128) or 32 bytes (AES-256)')
  }
  const algo = keyBuf.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc'
  // Bark expects a printable 16-byte IV string paired with base64 PKCS7 ciphertext.
  const iv = randomBytes(8).toString('hex')
  const cipher = createCipheriv(algo, keyBuf, Buffer.from(iv, 'utf8'))
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payloadObj), 'utf8'),
    cipher.final(),
  ])
  return { ciphertext: encrypted.toString('base64'), iv }
}

export function signWebhookBody(bodyString, secret) {
  return `sha256=${createHmac('sha256', String(secret)).update(bodyString, 'utf8').digest('hex')}`
}

export function parseBarkEndpoint(rawUrl) {
  const parsed = new URL(rawUrl.trim())
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length >= 1 && segments[0] !== 'push') {
    const deviceKey = decodeURIComponent(segments[0])
    return { pushUrl: `${parsed.origin}/push`, deviceKey }
  }
  return { pushUrl: `${parsed.origin}/push`, deviceKey: null }
}

function buildNotificationText(run) {
  const botLabel = run.botName || 'Bot'
  const isFailed = run.status === 'failed'
  const isWaiting = run.status === 'waiting_human'
  if (isWaiting) return { title: `[${botLabel}] 等待你的确认`, body: '任务需要确认，点击查看详情。', level: 'timeSensitive' }
  if (isFailed) {
    const reason = run.error?.message ? String(run.error.message).slice(0, PREVIEW_MAX_CHARS) : '任务执行失败'
    return { title: `[${botLabel}] 任务失败`, body: reason, level: 'timeSensitive' }
  }
  return { title: `[${botLabel}] 任务已完成`, body: '任务已处理完成，点击查看结果。', level: 'active' }
}

function clipSummary(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= PREVIEW_MAX_CHARS) return flat
  return `${flat.slice(0, PREVIEW_MAX_CHARS)}…`
}

function buildBarkDeepLink(target, run, { allowInsecureLoopbackPush }) {
  if (!run?.runId) return null
  if (typeof target.webBaseUrl === 'string' && target.webBaseUrl.trim() !== '') {
    const base = target.webBaseUrl.trim().replace(/\/+$/, '')
    if (isAllowedPushUrl(base, { allowInsecureLoopback: allowInsecureLoopbackPush })) {
      return `${base}/?bot=${encodeURIComponent(run.botId || '')}&run=${encodeURIComponent(run.runId)}`
    }
  }
  const shortcutName = target.shortcutName || '看Bot结果'
  return `shortcuts://run-shortcut?name=${encodeURIComponent(shortcutName)}&input=${encodeURIComponent(run.runId)}`
}

export function createPushDispatcher({
  store,
  fetchFn = globalThis.fetch,
  allowInsecureLoopbackPush = false,
  warn = () => {},
} = {}) {
  async function postWithRetry(url, headers, bodyString) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers,
          body: bodyString,
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
        })
        if (res.ok) return { ok: true, status: res.status }
        lastError = new Error(`Push HTTP ${res.status}`)
        if (res.status >= 400 && res.status < 500 && res.status !== 429) break
      } catch (error) {
        lastError = error
      }
    }
    return { ok: false, error: lastError }
  }

  async function deliver(target, run, { test = false } = {}) {
    if (!target || !target.enabled) return { ok: false, skipped: true }
    if (!isAllowedPushUrl(target.endpointUrl, { allowInsecureLoopback: allowInsecureLoopbackPush })) {
      return { ok: false, error: new Error('Push endpoint URL must use HTTPS') }
    }

    const base = test
      ? { title: '[dsh-edge] 推送测试', body: '私有推送通道连通正常。', level: 'active' }
      : buildNotificationText(run)

    const bodyText = !test && target.privacyMode === 'preview' && run.status === 'completed' && run.replyText
      ? clipSummary(run.replyText)
      : base.body

    if (target.driver === 'webhook') {
      const eventObj = {
        event: test ? 'push.test' : run.status === 'failed' ? 'run.failed' : run.status === 'waiting_human' ? 'human.waiting' : 'run.completed',
        runId: run?.runId ?? null,
        botId: run?.botId ?? null,
        botName: run?.botName ?? null,
        status: run?.status ?? 'test',
        title: base.title,
        body: target.privacyMode === 'preview' || test ? bodyText : base.body,
        at: Date.now(),
      }
      const payloadStr = JSON.stringify(eventObj)
      const headers = { 'content-type': 'application/json' }
      if (target.secret) headers['x-dke-signature'] = signWebhookBody(payloadStr, target.secret)
      return postWithRetry(target.endpointUrl, headers, payloadStr)
    }

    const { pushUrl, deviceKey } = parseBarkEndpoint(target.endpointUrl)
    const deepLink = test ? null : buildBarkDeepLink(target, run, { allowInsecureLoopbackPush })
    const inner = {
      title: base.title,
      body: bodyText,
      group: run?.botName || 'dk-dsh-bots',
      level: base.level,
      ...(deepLink ? { url: deepLink } : {}),
    }

    let wireBody
    if (target.secret) {
      const { ciphertext, iv } = encryptBarkPayload(inner, target.secret)
      wireBody = {
        ...(deviceKey ? { device_key: deviceKey } : {}),
        ciphertext,
        iv,
      }
    } else {
      wireBody = {
        ...(deviceKey ? { device_key: deviceKey } : {}),
        ...inner,
      }
    }
    return postWithRetry(pushUrl, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify(wireBody))
  }

  async function notifyRunTerminal(run) {
    if (!run || !run.runId) return { ok: false, skipped: true }
    if (run.pushSentAt) return { ok: false, skipped: true }
    const target = store.getPushTarget(run.userId)
    if (!target || !target.enabled) return { ok: false, skipped: true }
    if (!store.markRunPushSent(run.runId)) return { ok: false, skipped: true }
    const result = await deliver(target, run)
    if (!result.ok && !result.skipped) {
      warn('edge-gateway: push failed for %s: %s', run.runId, result.error?.message ?? result.error)
    }
    return result
  }

  async function sendTestPush(userId) {
    const target = store.getPushTarget(userId)
    if (!target || !target.enabled) return { ok: false, error: new Error('No enabled push target configured') }
    return deliver(target, { botName: 'dsh-edge', status: 'completed' }, { test: true })
  }

  return { deliver, notifyRunTerminal, sendTestPush }
}
