// Pluggable push dispatcher: Bark (private or public, optional AES-CBC E2E encryption,
// Web PWA `?bot=&run=` or Shortcuts deep link), Feishu interactive reminder cards
// (one-way AppLink push with minimal/preview privacy), and generic HMAC-signed Webhook.
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'

export const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'
export const DEFAULT_FEISHU_AUTHORIZE_BASE = 'https://accounts.feishu.cn'
const FEISHU_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{3,128}$/

const PUSH_TIMEOUT_MS = 5_000
const PREVIEW_MAX_CHARS = 80
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const FEISHU_RECEIVE_ID_TYPES = new Set(['open_id', 'chat_id', 'union_id', 'user_id'])
const FEISHU_ID_RE = /^[A-Za-z0-9_-]{3,128}$/
const FEISHU_URI_RE = /^feishu:\/\/(open_id|chat_id|union_id|user_id)\/([A-Za-z0-9_-]{3,128})$/
const FEISHU_TOKEN_ERROR_CODES = new Set([99991661, 99991663, 99991664])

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

function normalizeBotIdList(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const seen = new Set()
  const out = []
  for (const item of parts) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeNonNegativeQuota(raw, fallback = 0) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  return fallback
}

export function normalizeFeishuConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const appId = typeof raw.appId === 'string' ? raw.appId.trim() : ''
  const appSecret = typeof raw.appSecret === 'string' ? raw.appSecret.trim() : ''
  if (appId === '' || appSecret === '') return null
  const apiBaseUrl = typeof raw.apiBaseUrl === 'string' && raw.apiBaseUrl.trim() !== ''
    ? raw.apiBaseUrl.trim().replace(/\/+$/, '')
    : DEFAULT_FEISHU_API_BASE
  let authorizeBaseUrl
  if (typeof raw.authorizeBaseUrl === 'string' && raw.authorizeBaseUrl.trim() !== '') {
    authorizeBaseUrl = raw.authorizeBaseUrl.trim().replace(/\/+$/, '')
  } else if (apiBaseUrl === 'https://open.feishu.cn') {
    authorizeBaseUrl = DEFAULT_FEISHU_AUTHORIZE_BASE
  } else if (apiBaseUrl === 'https://open.larksuite.com') {
    authorizeBaseUrl = 'https://accounts.larksuite.com'
  } else {
    authorizeBaseUrl = apiBaseUrl
  }
  const linkMode = raw.linkMode === 'web_url' ? 'web_url' : 'web_app'
  const webBaseUrl = typeof raw.webBaseUrl === 'string' && raw.webBaseUrl.trim() !== ''
    ? raw.webBaseUrl.trim().replace(/\/+$/, '')
    : null
  const authOnly = raw.authOnly === true
  const autoProvision = raw.autoProvision === true
  const defaultBotIds = normalizeBotIdList(raw.defaultBotIds)
  const defaultRateLimitPerMin = normalizeNonNegativeQuota(raw.defaultRateLimitPerMin, 0)
  const defaultDailyQuota = normalizeNonNegativeQuota(raw.defaultDailyQuota, 0)
  const defaultMaxConcurrentRuns = normalizeNonNegativeQuota(raw.defaultMaxConcurrentRuns, 0)
  const defaultPushPrivacy = raw.defaultPushPrivacy === 'preview' ? 'preview' : 'minimal'
  return {
    appId,
    appSecret,
    apiBaseUrl,
    authorizeBaseUrl,
    linkMode,
    webBaseUrl,
    authOnly,
    autoProvision,
    defaultBotIds,
    defaultRateLimitPerMin,
    defaultDailyQuota,
    defaultMaxConcurrentRuns,
    defaultPushPrivacy,
  }
}

export async function exchangeFeishuOAuthUser({
  feishu,
  code,
  redirectUri,
  fetchFn = globalThis.fetch,
  allowInsecureLoopbackPush = false,
} = {}) {
  const feishuCfg = normalizeFeishuConfig(feishu)
  if (!feishuCfg) {
    return { ok: false, error: new Error('Feishu app credentials (appId/appSecret) are not configured.') }
  }
  if (!isAllowedPushUrl(feishuCfg.apiBaseUrl, { allowInsecureLoopback: allowInsecureLoopbackPush })) {
    return { ok: false, error: new Error('Feishu API base URL must use HTTPS') }
  }
  const cleanCode = typeof code === 'string' ? code.trim() : ''
  if (cleanCode === '') {
    return { ok: false, error: new Error('Missing OAuth authorization code') }
  }
  try {
    const tokenRes = await fetchFn(`${feishuCfg.apiBaseUrl}/open-apis/authen/v2/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: feishuCfg.appId,
        client_secret: feishuCfg.appSecret,
        code: cleanCode,
        ...(typeof redirectUri === 'string' && redirectUri.trim() !== '' ? { redirect_uri: redirectUri.trim() } : {}),
      }),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    })
    const tokenParsed = await readJsonSafe(tokenRes)
    if (!tokenRes.ok) {
      return { ok: false, error: new Error(`Feishu OAuth token HTTP ${tokenRes.status}`) }
    }
    if (tokenParsed && tokenParsed.code !== undefined && tokenParsed.code !== 0) {
      return { ok: false, error: new Error(`Feishu OAuth token error ${tokenParsed.code}: ${tokenParsed.msg || tokenParsed.error_description || 'exchange failed'}`) }
    }
    const accessToken = typeof tokenParsed?.access_token === 'string'
      ? tokenParsed.access_token.trim()
      : typeof tokenParsed?.data?.access_token === 'string'
        ? tokenParsed.data.access_token.trim()
        : ''
    if (accessToken === '') {
      return { ok: false, error: new Error('Feishu OAuth response missing access_token') }
    }

    const userRes = await fetchFn(`${feishuCfg.apiBaseUrl}/open-apis/authen/v1/user_info`, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    })
    const userParsed = await readJsonSafe(userRes)
    if (!userRes.ok) {
      return { ok: false, error: new Error(`Feishu user_info HTTP ${userRes.status}`) }
    }
    if (userParsed && userParsed.code !== undefined && userParsed.code !== 0) {
      return { ok: false, error: new Error(`Feishu user_info error ${userParsed.code}: ${userParsed.msg || 'failed'}`) }
    }
    const openId = typeof userParsed?.data?.open_id === 'string' ? userParsed.data.open_id.trim() : ''
    if (!FEISHU_OPEN_ID_RE.test(openId)) {
      return { ok: false, error: new Error('Feishu user_info response missing valid open_id') }
    }
    return {
      ok: true,
      openId,
      unionId: typeof userParsed.data?.union_id === 'string' ? userParsed.data.union_id : null,
      name: (typeof userParsed.data?.name === 'string' && userParsed.data.name.trim())
        || (typeof userParsed.data?.en_name === 'string' && userParsed.data.en_name.trim())
        || '',
    }
  } catch (error) {
    return { ok: false, error }
  }
}

export function parseFeishuRecipient(raw, explicitType) {
  const str = typeof raw === 'string' ? raw.trim() : ''
  if (str === '') return null
  const cleanExplicit = typeof explicitType === 'string' && explicitType.trim() !== ''
    ? explicitType.trim()
    : null
  if (cleanExplicit !== null && !FEISHU_RECEIVE_ID_TYPES.has(cleanExplicit)) return null

  const uriMatch = FEISHU_URI_RE.exec(str)
  if (uriMatch) {
    if (cleanExplicit && cleanExplicit !== uriMatch[1]) return null
    return {
      receiveIdType: uriMatch[1],
      receiveId: uriMatch[2],
      endpointUrl: `feishu://${uriMatch[1]}/${uriMatch[2]}`,
    }
  }

  if (!FEISHU_ID_RE.test(str)) return null
  let receiveIdType = cleanExplicit
  if (!receiveIdType) {
    if (str.startsWith('ou_')) receiveIdType = 'open_id'
    else if (str.startsWith('oc_')) receiveIdType = 'chat_id'
    else if (str.startsWith('on_')) receiveIdType = 'union_id'
    else return null
  }
  return {
    receiveIdType,
    receiveId: str,
    endpointUrl: `feishu://${receiveIdType}/${str}`,
  }
}

export function buildFeishuAppLink(feishuConfig, run, { test = false, allowInsecureLoopbackPush = false } = {}) {
  const hasRunDeepLink = !test && Boolean(run?.runId)
  const queryPath = hasRunDeepLink
    ? `/?bot=${encodeURIComponent(run.botId || '')}&run=${encodeURIComponent(run.runId)}`
    : ''

  if (
    feishuConfig?.linkMode === 'web_url'
    && typeof feishuConfig.webBaseUrl === 'string'
    && isAllowedPushUrl(feishuConfig.webBaseUrl, { allowInsecureLoopback: allowInsecureLoopbackPush })
  ) {
    const cleanBase = feishuConfig.webBaseUrl.trim().replace(/\/+$/, '')
    const targetUrl = hasRunDeepLink ? `${cleanBase}${queryPath}` : `${cleanBase}/`
    return `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(targetUrl)}`
  }

  if (!feishuConfig?.appId) return null
  const base = `https://applink.feishu.cn/client/web_app/open?appId=${encodeURIComponent(feishuConfig.appId)}&mode=appCenter`
  return hasRunDeepLink ? `${base}&path=${encodeURIComponent(queryPath)}` : base
}

export function buildFeishuCard({
  title,
  body,
  status,
  actionUrl,
  buttonText,
  privacyMode,
  test = false,
}) {
  const template = test
    ? 'blue'
    : status === 'failed'
      ? 'red'
      : status === 'waiting_human'
        ? 'orange'
        : 'blue'
  const noteText = test
    ? '飞书网页应用 + 单向推送通道连通正常'
    : privacyMode === 'minimal'
      ? '隐私模式（minimal）：正文未存飞书，仅保留在私有网关'
      : '摘要模式（preview）：完整回复与表格请在 DK Bot 中查看'

  const elements = [
    {
      tag: 'div',
      text: { tag: 'plain_text', content: body },
    },
  ]
  if (actionUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: buttonText },
          type: 'primary',
          url: actionUrl,
        },
      ],
    })
  }
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: noteText }],
  })

  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    elements,
  }
}

async function readJsonSafe(res) {
  if (!res) return null
  try {
    if (typeof res.json === 'function') return await res.json()
    if (typeof res.text === 'function') {
      const txt = await res.text()
      return txt ? JSON.parse(txt) : null
    }
  } catch {
    return null
  }
  return null
}

function buildFeishuNotificationContent(run, { privacyMode, test }) {
  if (test) {
    return {
      title: '[DK Bot] 飞书推送测试',
      body: '提醒卡片连通正常，点击下方按钮可打开网页应用。',
      buttonText: '打开 DK Bot',
    }
  }
  const botLabel = run.botName || 'Bot'
  if (run.status === 'waiting_human') {
    return {
      title: `[${botLabel}] 等待你的确认`,
      body: '任务需要确认，点击下方按钮进入 DK Bot 处理。',
      buttonText: '前往确认',
    }
  }
  if (run.status === 'failed') {
    const body = privacyMode === 'preview' && run.error?.message
      ? clipSummary(run.error.message)
      : '任务执行失败，点击下方按钮进入 DK Bot 查看详情。'
    return {
      title: `[${botLabel}] 任务失败`,
      body,
      buttonText: '查看详情',
    }
  }
  const body = privacyMode === 'preview' && run.status === 'completed' && run.replyText
    ? clipSummary(run.replyText)
    : '后台任务已完成，正文未存飞书，点击下方按钮查看。'
  return {
    title: `[${botLabel}] 任务已完成`,
    body,
    buttonText: '查看完整回复',
  }
}

export function createPushDispatcher({
  store,
  fetchFn = globalThis.fetch,
  allowInsecureLoopbackPush = false,
  feishu = null,
  now = Date.now,
  warn = () => {},
} = {}) {
  const feishuCfg = normalizeFeishuConfig(feishu)
  let cachedFeishuToken = null
  let cachedFeishuTokenExpiresAt = 0
  let feishuTokenPromise = null

  async function getFeishuTenantToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && cachedFeishuToken && now() < cachedFeishuTokenExpiresAt) {
      return cachedFeishuToken
    }
    if (feishuTokenPromise && !forceRefresh) return feishuTokenPromise

    const pending = (async () => {
      const res = await fetchFn(`${feishuCfg.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          app_id: feishuCfg.appId,
          app_secret: feishuCfg.appSecret,
        }),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      })
      const parsed = await readJsonSafe(res)
      if (!res.ok) {
        throw new Error(`Feishu auth HTTP ${res.status}`)
      }
      if (parsed && parsed.code !== undefined && parsed.code !== 0) {
        throw new Error(`Feishu auth error ${parsed.code}: ${parsed.msg || 'unknown error'}`)
      }
      const token = typeof parsed?.tenant_access_token === 'string' ? parsed.tenant_access_token.trim() : ''
      if (token === '') {
        throw new Error('Feishu auth response missing tenant_access_token')
      }
      const expireSeconds = Number(parsed?.expire) || 7200
      cachedFeishuToken = token
      cachedFeishuTokenExpiresAt = now() + Math.max(60, expireSeconds - 300) * 1000
      return token
    })()

    feishuTokenPromise = pending
    try {
      return await pending
    } finally {
      if (feishuTokenPromise === pending) feishuTokenPromise = null
    }
  }

  async function deliverFeishu(target, run, { test = false } = {}) {
    if (!feishuCfg) {
      return { ok: false, error: new Error('Feishu app credentials (appId/appSecret) are not configured.') }
    }
    if (!isAllowedPushUrl(feishuCfg.apiBaseUrl, { allowInsecureLoopback: allowInsecureLoopbackPush })) {
      return { ok: false, error: new Error('Feishu API base URL must use HTTPS') }
    }
    const recipient = parseFeishuRecipient(target.endpointUrl)
    if (!recipient) {
      return { ok: false, error: new Error('Invalid Feishu recipient target') }
    }

    const privacyMode = target.privacyMode === 'preview' ? 'preview' : 'minimal'
    const content = buildFeishuNotificationContent(run, { privacyMode, test })
    const effectiveWebBaseUrl = target.webBaseUrl || feishuCfg.webBaseUrl
    const actionUrl = buildFeishuAppLink(
      { ...feishuCfg, webBaseUrl: effectiveWebBaseUrl },
      run,
      { test, allowInsecureLoopbackPush },
    )
    const card = buildFeishuCard({
      title: content.title,
      body: content.body,
      status: run?.status,
      actionUrl,
      buttonText: content.buttonText,
      privacyMode,
      test,
    })

    const messageUrl = `${feishuCfg.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(recipient.receiveIdType)}`
    const bodyString = JSON.stringify({
      receive_id: recipient.receiveId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    })

    let lastError
    let forceRefresh = false
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const token = await getFeishuTenantToken({ forceRefresh })
        forceRefresh = false
        const res = await fetchFn(messageUrl, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json; charset=utf-8',
          },
          body: bodyString,
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
        })
        const parsed = await readJsonSafe(res)
        if (res.ok && (parsed === null || parsed.code === undefined || parsed.code === 0)) {
          return { ok: true, status: res.status }
        }
        const errCode = parsed?.code
        if (res.status === 401 || FEISHU_TOKEN_ERROR_CODES.has(errCode)) {
          cachedFeishuToken = null
          cachedFeishuTokenExpiresAt = 0
          forceRefresh = true
          lastError = new Error(errCode ? `Feishu API error ${errCode}: ${parsed?.msg || 'token expired'}` : `Feishu HTTP ${res.status}`)
          continue
        }
        if (errCode !== undefined && errCode !== 0) {
          lastError = new Error(`Feishu API error ${errCode}: ${parsed?.msg || 'message rejected'}`)
          break
        }
        lastError = new Error(`Feishu HTTP ${res.status}`)
        if (res.status >= 400 && res.status < 500 && res.status !== 429) break
      } catch (error) {
        lastError = error
      }
    }
    return { ok: false, error: lastError }
  }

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
    if (target.driver === 'feishu') {
      return deliverFeishu(target, run, { test })
    }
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
