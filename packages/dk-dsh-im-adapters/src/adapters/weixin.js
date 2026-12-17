// WeChat iLink Satori Adapter & ImConnectorPlatform descriptor with QR provisioning.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import {
  Adapter, h, normalize, PlatformError, Status, z,
} from '../core-bridge.js'
import { chunkMarkdown } from '../format.js'
import { classifyCommonError, isAbortOrTimeout, parseRetryAfterMs, resolveFetch } from '../http-utils.js'
import { createPlainTextMode } from '../mode-utils.js'
import {
  createChatQueue, detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline, fileExtension,
  FILE_LIMIT, IMAGE_LIMIT, isHttpUrl, raceSignal, readCappedBytes,
} from '../transport/media.js'
import { retryDelay, retryWait } from '../transport/retry.js'

const QR_BASE = 'https://ilinkai.weixin.qq.com/'
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c'
const CDN_HOSTS = new Set(['novac2c.cdn.weixin.qq.com'])
const BOT_TYPE = '3'
const TEXT_LIMIT = 1800
const POLL_TIMEOUT_MS = 35_000
const LOGIN_TIMEOUT_MS = 15_000
const CONTROL_BODY_LIMIT = 4 * 1024 * 1024
const CONTEXT_TOKENS_MAX = 500
const ILINK_APP_ID = 'bot'
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6
const SESSION_EXPIRED = -14
const START_RETRY_DELAYS_MS = [250, 1000, 3000]
const STRICT_B64 = /^[A-Za-z0-9+/]+={0,2}$/

export const WeixinOptions = z.object({
  api: z.string().default(QR_BASE),
  qr: z.string().default(QR_BASE),
  cdn: z.string().default(CDN_BASE),
  baseUrl: z.string().default(''),
  userId: z.string().default(''),
  pollTimeoutMs: z.natural().default(POLL_TIMEOUT_MS),
  fetchTimeoutMs: z.natural().default(30_000),
  poll: z.boolean().default(true),
})

export const WeixinConfig = z.object({
  appId: z.string().default(''),
  token: z.string().required(),
  api: z.string().default(QR_BASE),
  qr: z.string().default(QR_BASE),
  cdn: z.string().default(CDN_BASE),
  baseUrl: z.string().default(''),
  userId: z.string().default(''),
  pollTimeoutMs: z.natural().default(POLL_TIMEOUT_MS),
  fetchTimeoutMs: z.natural().default(30_000),
  poll: z.boolean().default(true),
  fetch: z.any(),
  runtime: z.any(),
})

export function isOfficialWeixinHost(hostname) {
  return /(^|\.)(wechat|weixin)\.qq\.com$/i.test(hostname) || /(^|\.)wechat\.com$/i.test(hostname)
}

export function hasMatchingOrigin(url, bases) {
  for (const raw of bases) {
    try {
      if (!raw) continue
      const candidate = new URL(String(raw))
      if ((candidate.protocol === 'http:' || candidate.protocol === 'https:')
        && candidate.username === '' && candidate.password === ''
        && candidate.origin === url.origin) {
        return true
      }
    } catch {}
  }
  return false
}

export function trustedIlinkBase(raw, configuredBases = []) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('?') || trimmed.includes('#')) return undefined
  let url
  try { url = new URL(trimmed) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.search !== '' || url.hash !== '') return undefined
  const official = isOfficialWeixinHost(url.hostname)
    && url.protocol === 'https:'
    && (url.port === '' || url.port === '443')
  return official || hasMatchingOrigin(url, configuredBases) ? trimmed : undefined
}

export function trustedMediaUrl(url, customBases = []) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const allowedCustomOrigin = hasMatchingOrigin(url, customBases)
  const trustedProdHost = (CDN_HOSTS.has(url.hostname) || isOfficialWeixinHost(url.hostname))
    && url.protocol === 'https:'
    && (url.port === '' || url.port === '443')
  return url.username === '' && url.password === '' && (allowedCustomOrigin || trustedProdHost)
}

export function parseWeixinAesKeys(rawKey, fallbackHex) {
  const keys = []
  const seen = new Set()
  const add = (buf) => {
    const id = buf.toString('hex')
    if (seen.has(id)) return
    seen.add(id)
    keys.push(buf)
  }
  const candidates = [rawKey, fallbackHex].filter(value => typeof value === 'string' && value.trim() !== '')
  for (const raw of candidates) {
    const trimmed = raw.trim()
    if (/^[0-9a-f]{32}$/i.test(trimmed)) { add(Buffer.from(trimmed, 'hex')); continue }
    if (trimmed.length % 4 !== 0 || !STRICT_B64.test(trimmed)) continue
    const decoded = Buffer.from(trimmed, 'base64')
    if (decoded.length === 16) { add(decoded); continue }
    const text = decoded.toString('utf8').trim()
    if (/^[0-9a-f]{32}$/i.test(text)) add(Buffer.from(text, 'hex'))
  }
  return keys
}

export function decryptWeixinAesEcb(bytes, keys) {
  if (!keys.length) return bytes
  let lastError
  for (const key of keys) {
    try {
      const decipher = createDecipheriv('aes-128-ecb', key, null)
      return Buffer.concat([decipher.update(bytes), decipher.final()])
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('WeChat media decryption failed')
}

const withSlash = value => `${String(value || QR_BASE).replace(/\/+$/, '')}/`
const randomUin = () => Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64')
const baseInfo = () => ({ channel_version: 'dk-dsh-im-adapters' })
const ilinkHeaders = (token) => ({
  'iLink-App-Id': ILINK_APP_ID,
  'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
  'content-type': 'application/json',
  'X-WECHAT-UIN': randomUin(),
  ...(token ? { authorization: `Bearer ${token}`, AuthorizationType: 'ilink_bot_token' } : {}),
})

function weixinFailure(message, { permanent = false, unknown = false, status, code, retryAfter, cause } = {}) {
  return Object.assign(new Error(message), {
    permanent,
    unknown,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(cause ? { cause } : {}),
  })
}

async function readControlJson(response, signal, { requireJson = false } = {}) {
  const got = await raceSignal(readCappedBytes(response, CONTROL_BODY_LIMIT), signal)
  if (got.overLimit) {
    throw Object.assign(new Error('WeChat control response exceeded size limit'), { overLimit: true, afterHeaders: true })
  }
  const text = (got.bytes ?? Buffer.alloc(0)).toString('utf8')
  let parsed
  try { parsed = text === '' ? {} : JSON.parse(text) } catch { parsed = undefined }
  const json = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  if (json === undefined) {
    if (requireJson) throw weixinFailure('WeChat answered an unreadable response', { status: response.status })
    return {}
  }
  return json
}

function addQuoteId(ids, value) {
  if (value === undefined || value === null) return
  const id = String(value).trim()
  if (id === '' || id === '0') return
  if (!ids.includes(id)) ids.push(id)
}

export function quotedOf(msg) {
  const ids = []
  let text = ''
  addQuoteId(ids, msg?.referenced_msg_id)
  for (const item of Array.isArray(msg?.item_list) ? msg.item_list : []) {
    const ref = item?.ref_msg
    if (!ref || typeof ref !== 'object') continue
    addQuoteId(ids, ref.message_item?.msg_id)
    addQuoteId(ids, ref.msg_id)
    addQuoteId(ids, ref.title)
    if (!text && typeof ref.message_item?.text_item?.text === 'string') text = ref.message_item.text_item.text
    if (!text && typeof ref.content === 'string') text = ref.content
  }
  return ids.length > 0 || text ? { ids, text } : undefined
}

const deriveAppId = (config) => {
  if (typeof config?.appId === 'string' && config.appId.trim() !== '') return config.appId.trim()
  return createHash('sha256').update(String(config?.token ?? 'weixin')).digest('hex').slice(0, 12)
}

function createWeixinTextMode() {
  return createPlainTextMode({
    id: 'text',
    textLimit: TEXT_LIMIT,
    chunkUnit: 'utf16',
    mediaTags: true,
    limits: { 'limit.text.chars': TEXT_LIMIT, 'limit.media.count': 4 },
    serializeText(draft) {
      return { kind: 'text', text: draft.text || ' ' }
    },
    serializeMedia(draft, resolved) {
      return {
        kind: 'image',
        tag: draft.tag,
        media: resolved,
        alt: draft.alt,
      }
    },
  })
}

export async function loginStart({ qrBase = QR_BASE, fetchImpl = globalThis.fetch, signal, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const baseUrl = withSlash(qrBase)
  const url = `${baseUrl}ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`
  return await fetchWithDeadline(fetchImpl, url, {
    method: 'POST',
    headers: ilinkHeaders(),
    body: JSON.stringify({ local_token_list: [], base_info: baseInfo() }),
    redirect: 'error',
    ...(signal ? { signal } : {}),
  }, async (response, deadlineSignal) => {
    const json = await readControlJson(response, deadlineSignal, { requireJson: true })
    if (!response.ok || !json?.qrcode) {
      throw weixinFailure(json?.errmsg ?? `WeChat QR start HTTP ${response.status}`, { status: response.status })
    }
    return {
      ticket: String(json.qrcode),
      qrUrl: String(json.qrcode_img_content ?? ''),
      qrBase: baseUrl,
    }
  }, timeoutMs)
}

export async function loginWait({ ticket, qrBase = QR_BASE, fetchImpl = globalThis.fetch, signal, timeoutMs = POLL_TIMEOUT_MS } = {}) {
  const baseUrl = withSlash(qrBase)
  const url = `${baseUrl}ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(String(ticket))}`
  return await fetchWithDeadline(fetchImpl, url, {
    method: 'GET',
    headers: ilinkHeaders(),
    redirect: 'error',
    ...(signal ? { signal } : {}),
  }, async (response, deadlineSignal) => {
    const json = await readControlJson(response, deadlineSignal, { requireJson: true })
    if (!response.ok) {
      throw weixinFailure(json?.errmsg ?? `WeChat QR status HTTP ${response.status}`, { status: response.status })
    }
    const status = String(json.status ?? 'wait')
    if (status === 'confirmed') {
      const botToken = String(json.bot_token ?? '').trim()
      if (!botToken) throw weixinFailure('WeChat login confirmed without bot_token', { permanent: true })
      const resolvedBase = trustedIlinkBase(json.baseurl, [baseUrl]) ?? baseUrl
      return {
        status: 'confirmed',
        botToken,
        baseUrl: withSlash(resolvedBase),
        appId: String(json.ilink_bot_id ?? '').trim(),
        owner: String(json.ilink_user_id ?? '').trim(),
      }
    }
    if (status === 'scaned' || status === 'scaned_but_redirect' || status === 'binded_redirect') {
      const redirectBase = trustedIlinkBase(json.baseurl, [baseUrl])
      return { status: 'scanned', ...(redirectBase ? { baseUrl: withSlash(redirectBase) } : {}) }
    }
    if (status === 'expired' || status === 'invalid') {
      return { status: 'expired' }
    }
    return { status: 'wait' }
  }, timeoutMs)
}

export class WeixinAdapter extends Adapter {
  static Config = WeixinConfig
  static inject = ['satori']

  modeOrder = ['text']
  readonlyModeOrder = ['text']

  constructor(ctx, config = {}) {
    const resolved = WeixinConfig(config)
    const appId = deriveAppId(resolved)
    super(ctx, resolved, { id: `weixin:${appId}`, platform: 'weixin', adapter: 'weixin' })
    this.token = String(resolved.token).trim()
    this.fetchImpl = resolveFetch(resolved)
    this.qrBase = withSlash(resolved.qr || resolved.api || resolved.baseUrl || QR_BASE)
    const customBases = [resolved.api, resolved.qr, resolved.baseUrl, resolved.cdn].filter(Boolean)
    this.configuredBases = customBases
    const resolvedBase = resolved.baseUrl
      ? (trustedIlinkBase(resolved.baseUrl, customBases) ?? resolved.api ?? QR_BASE)
      : (resolved.api || QR_BASE)
    this.apiBase = withSlash(resolvedBase)
    this.cdnBase = String(resolved.cdn || CDN_BASE).replace(/\/+$/, '')
    this.mediaTrustBases = [this.apiBase, ...customBases]
    this.runtimeState = resolved.runtime ?? { syncCursor: '', contextTokens: {}, contextTokenTimes: {} }
    if (!this.runtimeState.contextTokens) this.runtimeState.contextTokens = {}
    if (!this.runtimeState.contextTokenTimes) this.runtimeState.contextTokenTimes = {}
    this.liveTokens = new Map()
    this.liveTokenTimes = new Map()
    this.deliveredTimes = new Map()
    this.inboundMedia = new Map()
    this.inOrder = createChatQueue()
    this.stopping = new AbortController()
    this.stopped = false
    this._modes = undefined

    this.defineInternalRoute('/media/:mediaId', async (request) => {
      const mediaId = String(request.params.mediaId ?? '').replace(/\.[^.]+$/, '')
      const entry = this.inboundMedia.get(mediaId)
      if (!entry) return new Response(null, { status: 404 })
      return new Response(entry.bytes, {
        status: 200,
        headers: { 'content-type': entry.mime || 'application/octet-stream' },
      })
    })
  }

  get modes() {
    return (this._modes ??= { text: createWeixinTextMode() })
  }

  resourceScope(target) {
    return target.chat.id
  }

  recordContextToken(chatKey, token, messageTime) {
    if (!chatKey || !token) return
    const ts = Number.isFinite(messageTime) ? messageTime : Date.now()
    const prevLive = this.liveTokenTimes.get(chatKey)
    if (prevLive !== undefined && ts < prevLive) return

    this.liveTokens.delete(chatKey)
    this.liveTokens.set(chatKey, String(token))
    this.liveTokenTimes.set(chatKey, ts)
    while (this.liveTokens.size > CONTEXT_TOKENS_MAX) {
      const oldest = this.liveTokens.keys().next().value
      this.liveTokens.delete(oldest)
      this.liveTokenTimes.delete(oldest)
    }

    const persistTokens = this.runtimeState.contextTokens
    const persistTimes = this.runtimeState.contextTokenTimes
    const prevPersist = persistTimes[chatKey]
    if (prevPersist === undefined || ts >= prevPersist) {
      delete persistTokens[chatKey]
      persistTokens[chatKey] = String(token)
      persistTimes[chatKey] = ts
      const keys = Object.keys(persistTokens)
      while (keys.length > CONTEXT_TOKENS_MAX) {
        const oldestKey = keys.shift()
        delete persistTokens[oldestKey]
        delete persistTimes[oldestKey]
      }
    }
  }

  contextTokenFor(chatKey) {
    return this.liveTokens.get(chatKey) ?? this.runtimeState.contextTokens?.[chatKey]
  }

  async ilinkCall(endpoint, body = {}, timeoutMs, { requireJson = false, signal } = {}) {
    const effectiveTimeout = timeoutMs ?? fetchTimeoutOf({ config: this.config }, 30_000)
    const callerSignal = signal ?? this.stopping.signal
    let headersReceived = false
    try {
      return await fetchWithDeadline(this.fetchImpl, `${this.apiBase}ilink/bot/${endpoint}`, {
        method: 'POST',
        headers: ilinkHeaders(this.token),
        body: JSON.stringify({ ...body, base_info: baseInfo() }),
        redirect: 'error',
        signal: callerSignal,
      }, async (response, deadlineSignal) => {
        headersReceived = true
        if (response.status === 429) {
          const ms = parseRetryAfterMs(response.headers)
          throw weixinFailure('WeChat rate limited the request', {
            status: 429,
            ...(ms !== undefined ? { retryAfter: ms / 1000 } : {}),
          })
        }
        if (response.status === 401 || response.status === 403) {
          throw weixinFailure('WeChat refused the token', { permanent: true, status: response.status })
        }
        if (!response.ok) {
          await discardBody(response)
          throw weixinFailure(`WeChat answered ${response.status}`, { status: response.status })
        }
        const json = await readControlJson(response, deadlineSignal, { requireJson })
        if (json?.ret === 429) {
          const ms = parseRetryAfterMs(response.headers)
          throw weixinFailure('WeChat rate limited the request', {
            status: 429,
            ...(ms !== undefined ? { retryAfter: ms / 1000 } : {}),
          })
        }
        return json
      }, effectiveTimeout)
    } catch (error) {
      if (headersReceived) {
        if (error?.overLimit || error?.afterHeaders) error.afterHeaders = true
        throw error
      }
      if (isAbortOrTimeout(error) || isAbortOrTimeout(error?.cause)) {
        throw Object.assign(new Error('timeout', { cause: error }), { timeout: true })
      }
      throw error
    }
  }

  async upload(ref, scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const bytes = Buffer.isBuffer(fetched.data) ? fetched.data : Buffer.from(fetched.data)
    if (bytes.byteLength === 0) {
      throw new PlatformError('invalid', 'weixin: empty media resource', { published: 'no' })
    }
    const mime = ref.meta?.mime ?? fetched.mime ?? (ref.kind === 'image' ? 'image/png' : 'application/octet-stream')
    const name = ref.meta?.name ?? fetched.name ?? `${ref.kind}.bin`
    if (ref.kind !== 'image') {
      return {
        key: `wx:${ref.kind}:${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`,
        extra: { unsupportedMedia: true, kind: ref.kind, name, mime },
      }
    }
    if (bytes.byteLength > IMAGE_LIMIT) {
      throw new PlatformError('invalid', 'Image too large for WeChat', { published: 'no' })
    }
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    return {
      key: `weixin:image:${digest}`,
      extra: { data: bytes, digest, scope: String(scope), mime, name, kind: ref.kind },
    }
  }

  async uploadImageToCdn(extra, toUserId, signal) {
    if (extra.downloadParam) return extra
    this.uploadedImages ??= new Map()
    const cacheKey = `${toUserId}:${extra.digest || ''}`
    if (extra.digest && this.uploadedImages.has(cacheKey)) {
      return this.uploadedImages.get(cacheKey)
    }

    const bytes = Buffer.isBuffer(extra.data) ? extra.data : Buffer.from(extra.data ?? [])
    const fileKey = randomBytes(16).toString('hex')
    const aesKey = randomBytes(16)
    const padded = Math.ceil((bytes.byteLength + 1) / 16) * 16
    const upload = await this.ilinkCall('getuploadurl', {
      filekey: fileKey,
      media_type: 1,
      to_user_id: String(toUserId),
      rawsize: bytes.byteLength,
      rawfilemd5: createHash('md5').update(bytes).digest('hex'),
      filesize: padded,
      no_need_thumb: true,
      aeskey: aesKey.toString('hex'),
    }, undefined, { signal })

    const upCode = upload?.ret ?? upload?.errcode
    if (upCode !== undefined && Number(upCode) !== 0) {
      throw weixinFailure(`WeChat refused the image upload (${upload.errmsg ?? upCode})`, { permanent: true, code: upCode })
    }
    const full = String(upload?.upload_full_url ?? '').trim()
    const param = String(upload?.upload_param ?? '').trim()
    let uploadUrl
    try {
      if (full !== '') uploadUrl = new URL(full)
      else if (param !== '') {
        uploadUrl = new URL(`${this.cdnBase}/upload`)
        uploadUrl.searchParams.set('encrypted_query_param', param)
        uploadUrl.searchParams.set('filekey', fileKey)
      } else {
        throw weixinFailure('WeChat returned no upload address', { permanent: true })
      }
    } catch (error) {
      if (error?.permanent) throw error
      throw weixinFailure('WeChat returned an invalid upload address', { permanent: true, cause: error })
    }

    if (!trustedMediaUrl(uploadUrl, this.mediaTrustBases)) {
      throw weixinFailure(`Untrusted upload address (${uploadUrl.hostname})`, { permanent: true })
    }

    const cipher = createCipheriv('aes-128-ecb', aesKey, null)
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    const downloadParam = await fetchWithDeadline(this.fetchImpl, uploadUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(encrypted.byteLength),
      },
      body: encrypted,
      redirect: 'error',
      signal: signal ?? this.stopping.signal,
    }, (response) => {
      if (!response.ok) {
        const ms = response.status === 429 ? parseRetryAfterMs(response.headers) : undefined
        throw weixinFailure(`WeChat image upload failed (HTTP ${response.status})`, {
          status: response.status,
          permanent: response.status >= 400 && response.status < 500 && response.status !== 429,
          ...(ms !== undefined ? { retryAfter: ms / 1000 } : {}),
        })
      }
      return response.headers.get('x-encrypted-param')
    }, timeoutMs)

    if (!downloadParam) {
      throw weixinFailure('WeChat upload returned no download parameter', { permanent: true })
    }

    const result = {
      downloadParam: String(downloadParam),
      aesKeyBase64: Buffer.from(aesKey.toString('hex')).toString('base64'),
      encryptedSize: encrypted.byteLength,
      mime: extra.mime,
      name: extra.name,
    }
    if (extra.digest) {
      this.uploadedImages.set(cacheKey, result)
      while (this.uploadedImages.size > 128) {
        this.uploadedImages.delete(this.uploadedImages.keys().next().value)
      }
    }
    return result
  }

  async sendPayload(payload, target, ctx) {
    const chatKey = String(target.chat.id)
    const clientId = `ds-bot-${randomBytes(8).toString('hex')}`
    const contextToken = this.contextTokenFor(chatKey)

    if (payload.kind === 'image') {
      const rawExtra = payload.media?.extra ?? {}
      if (rawExtra.unsupportedMedia) {
        const fallback = rawExtra.name ? `[${rawExtra.kind}: ${rawExtra.name}]` : `[${rawExtra.kind}]`
        const res = await this.sendTextRaw(chatKey, fallback, clientId, contextToken, ctx?.signal)
        return { id: clientId, kind: 'sendmessage', time: this.now(), raw: res }
      }
      const extra = await this.uploadImageToCdn(rawExtra, chatKey, ctx?.signal)
      let answer
      try {
        answer = await this.ilinkCall('sendmessage', {
          msg: {
            from_user_id: '',
            to_user_id: chatKey,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: [{
              type: 2,
              image_item: {
                media: {
                  encrypt_query_param: extra.downloadParam,
                  aes_key: extra.aesKeyBase64,
                  encrypt_type: 1,
                },
                mid_size: extra.encryptedSize,
              },
            }],
            ...(contextToken ? { context_token: contextToken } : {}),
          },
        }, undefined, { signal: ctx?.signal })
      } catch (error) {
        if (error?.timeout || error?.afterHeaders || error?.overLimit) error.unknown = true
        throw error
      }
      const sendCode = answer?.ret ?? answer?.errcode
      if (sendCode !== undefined && Number(sendCode) !== 0) {
        throw weixinFailure(`WeChat refused the image (${answer.errmsg ?? sendCode})`, { permanent: true, code: sendCode })
      }
      return { id: clientId, kind: 'sendmessage', time: this.now(), raw: answer }
    }

    const answer = await this.sendTextRaw(chatKey, String(payload.text ?? ' '), clientId, contextToken, ctx?.signal)
    return { id: clientId, kind: 'sendmessage', time: this.now(), raw: answer }
  }

  async sendTextRaw(chatKey, text, clientId, contextToken, signal) {
    let answer
    try {
      answer = await this.ilinkCall('sendmessage', {
        msg: {
          from_user_id: '',
          to_user_id: chatKey,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          item_list: [{ type: 1, text_item: { text } }],
          ...(contextToken ? { context_token: contextToken } : {}),
        },
      }, undefined, { signal })
    } catch (error) {
      if (error?.timeout || error?.afterHeaders || error?.overLimit) error.unknown = true
      throw error
    }
    const sendCode = answer?.ret ?? answer?.errcode
    if (sendCode !== undefined && Number(sendCode) !== 0) {
      throw weixinFailure(`WeChat refused the message (${answer.errmsg ?? sendCode})`, { permanent: true, code: sendCode })
    }
    return answer
  }

  classify(error) {
    return classifyCommonError(error)
  }

  registerInboundMedia(bytes, mime, ext = 'bin') {
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 20)
    this.inboundMedia.set(id, { bytes, mime })
    while (this.inboundMedia.size > 128) {
      const oldest = this.inboundMedia.keys().next().value
      this.inboundMedia.delete(oldest)
    }
    return this.getInternalUrl(`/media/${id}.${ext}`)
  }

  async downloadInboundMedia(media, fallbackHex, limit) {
    if (!media || typeof media !== 'object') return undefined
    let rawUrl = String(media.full_url ?? media.url ?? '').trim()
    if (!rawUrl && media.encrypt_query_param) {
      rawUrl = `${this.cdnBase}/download?encrypted_query_param=${encodeURIComponent(String(media.encrypt_query_param))}`
    }
    if (!isHttpUrl(rawUrl)) return undefined
    let parsed
    try { parsed = new URL(rawUrl) } catch { return undefined }
    if (!trustedMediaUrl(parsed, this.mediaTrustBases)) return undefined

    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    return await fetchWithDeadline(this.fetchImpl, parsed, {
      method: 'GET',
      redirect: 'error',
      signal: this.stopping.signal,
    }, async (response, deadlineSignal) => {
      if (!response.ok) {
        await discardBody(response)
        throw new Error(`WeChat media download HTTP ${response.status}`)
      }
      const got = await raceSignal(readCappedBytes(response, limit), deadlineSignal)
      if (got.overLimit || !got.bytes) {
        throw new Error('WeChat media exceeded size limit')
      }
      const rawBytes = got.bytes
      const keys = parseWeixinAesKeys(media.aes_key, fallbackHex)
      const bytes = keys.length > 0 ? decryptWeixinAesEcb(rawBytes, keys) : rawBytes
      const sniffed = detectImageMediaType(bytes)
      const mime = sniffed || response.headers?.get?.('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
      return { bytes, mime }
    }, timeoutMs)
  }

  async decodeMessage(msg) {
    if (!msg || typeof msg !== 'object') return undefined
    const senderId = String(msg.from_user_id ?? '').trim()
    if (!senderId) return undefined
    if (msg.message_type === 2) return undefined

    const ts = typeof msg.create_time_ms === 'number' ? msg.create_time_ms : this.now()
    if (msg.context_token) {
      this.recordContextToken(senderId, String(msg.context_token), ts)
    }

    const items = Array.isArray(msg.item_list) ? msg.item_list : []
    const elements = []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 1 && item.text_item?.text) {
        elements.push(h.text(String(item.text_item.text)))
      } else if (item.type === 3 && item.voice_item?.text) {
        elements.push(h.text(String(item.voice_item.text)))
      } else if (item.type === 2 && item.image_item) {
        const downloaded = await this.downloadInboundMedia(
          item.image_item.media,
          item.image_item.aeskey,
          IMAGE_LIMIT,
        ).catch(() => undefined)
        if (downloaded) {
          const ext = fileExtension(downloaded.mime) || 'png'
          elements.push(h('img', { src: this.registerInboundMedia(downloaded.bytes, downloaded.mime, ext), mime: downloaded.mime }))
        }
      } else if (item.type === 4 && item.file_item) {
        const downloaded = await this.downloadInboundMedia(
          item.file_item.media,
          item.file_item.aeskey,
          FILE_LIMIT,
        ).catch(() => undefined)
        if (downloaded) {
          const name = String(item.file_item.file_name ?? 'file.bin')
          elements.push(h('file', {
            src: this.registerInboundMedia(downloaded.bytes, downloaded.mime, fileExtension(name) || 'bin'),
            name,
            mime: downloaded.mime,
          }))
        }
      }
    }

    if (elements.length === 0) return undefined
    const normalized = normalize(elements)
    const msgId = String(msg.msg_id ?? msg.client_id ?? `wx:${Date.now()}`)
    const chatRef = { id: senderId, type: 'direct', name: senderId }
    const referrer = { chatId: senderId, messageId: msgId }
    const quoted = quotedOf(msg)

    return this.session({
      type: 'message',
      id: msgId,
      timestamp: ts,
      message: {
        id: msgId,
        chat: chatRef,
        sender: { id: senderId, name: senderId },
        content: normalized,
        ...(quoted ? { quote: { id: quoted.ids[0] ?? '', ...(quoted.text ? { content: quoted.text } : {}) } } : {}),
        mentions: { self: false, all: false, users: [] },
        time: ts,
        referrer,
        raw: msg,
      },
      referrer,
      raw: msg,
    })
  }

  async notifyStart() {
    let attempt = 0
    while (!this.stopped) {
      try {
        const answer = await this.ilinkCall('msg/notifystart', {}, 15_000, { requireJson: false })
        const code = answer?.ret ?? answer?.errcode
        if (code === undefined || Number(code) === 0) return true
        if (Number(code) === SESSION_EXPIRED || Number(code) === 401 || Number(code) === 403) {
          this.offline(new PlatformError('permission', `WeChat session expired (${code})`, { code, published: 'no' }))
          return false
        }
        throw weixinFailure(`WeChat notifystart returned ${code}`, { code })
      } catch (error) {
        if (this.stopped) return false
        if (error?.permanent) {
          this.offline(error)
          return false
        }
        this.status = Status.RECONNECT
        this.error = error
        const delay = START_RETRY_DELAYS_MS[Math.min(attempt++, START_RETRY_DELAYS_MS.length - 1)]
        await retryWait(delay, this.stopping.signal).catch(() => {})
      }
    }
    return false
  }

  async pollLoop() {
    const started = await this.notifyStart()
    if (!started || this.stopped) return
    const ownerId = String(this.config.userId || '').trim()
    this.selfId = ownerId || deriveAppId(this.config)
    this.user = { id: this.selfId, name: this.selfId, isBot: true }
    this.online()

    let attempt = 0
    let pollTimeoutMs = Number(this.config.pollTimeoutMs ?? POLL_TIMEOUT_MS)
    while (!this.stopped) {
      try {
        const answer = await this.ilinkCall('getupdates', {
          get_updates_buf: this.runtimeState.syncCursor ?? '',
        }, pollTimeoutMs + 5000, { requireJson: true })
        if (this.stopped) return

        const retCode = answer?.ret ?? answer?.errcode
        if (Number(retCode) === SESSION_EXPIRED) {
          this.offline(new PlatformError('permission', 'WeChat session expired (-14)', { code: SESSION_EXPIRED, published: 'no' }))
          return
        }
        if (retCode !== undefined && Number(retCode) !== 0) {
          throw weixinFailure(`WeChat getupdates error ${retCode}: ${answer?.errmsg ?? ''}`, { code: retCode })
        }

        if (typeof answer?.longpolling_timeout_ms === 'number' && answer.longpolling_timeout_ms > 0) {
          pollTimeoutMs = answer.longpolling_timeout_ms
        }

        const messages = Array.isArray(answer?.msgs) ? answer.msgs : []
        const tasks = messages.map((msg) => {
          const senderId = String(msg?.from_user_id ?? '').trim()
          if (!senderId) return Promise.resolve()
          return this.inOrder(senderId, async () => {
            if (this.stopped) return
            const session = await this.decodeMessage(msg)
            if (session) await this.receive(session)
          })
        })
        await Promise.all(tasks)
        if (this.stopped) return

        if (typeof answer?.get_updates_buf === 'string') {
          this.runtimeState.syncCursor = answer.get_updates_buf
        }
        attempt = 0
      } catch (error) {
        if (this.stopped) return
        if (error?.permanent) {
          this.offline(error)
          return
        }
        this.status = Status.RECONNECT
        this.error = error
        const waitMs = error?.retryAfter !== undefined ? Math.max(0, Number(error.retryAfter)) * 1000 : retryDelay(attempt++)
        await retryWait(waitMs, this.stopping.signal).catch(() => {})
      }
    }
  }

  async connect() {
    this.stopped = false
    if (this.stopping.signal.aborted) this.stopping = new AbortController()
    if (this.config.poll === false) {
      this.selfId = String(this.config.userId || '').trim() || deriveAppId(this.config)
      this.user = { id: this.selfId, name: this.selfId, isBot: true }
      this.online()
      return
    }
    this.status = Status.CONNECT
    void this.pollLoop()
  }

  async disconnect() {
    this.stopped = true
    this.stopping.abort(Object.assign(new Error('stopped'), { stopped: true, published: 'no' }))
  }
}

export function createWeixinPlatform(deps = {}) {
  return {
    id: 'weixin',
    options: WeixinOptions,
    adapter: WeixinAdapter,
    satoriId: appId => `weixin:${appId}`,
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        token: secret,
        api: options.api,
        qr: options.qr,
        cdn: options.cdn,
        baseUrl: options.baseUrl,
        userId: options.userId || bot.owner || '',
        pollTimeoutMs: options.pollTimeoutMs,
        fetchTimeoutMs: options.fetchTimeoutMs,
        poll: options.poll,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      }
    },
    async provision(session) {
      const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args))
      const qrBase = withSlash(session.options?.qr || session.options?.api || session.options?.baseUrl || QR_BASE)
      let currentBase = qrBase
      const started = await loginStart({ qrBase, fetchImpl, signal: session.signal })
      session.notify({
        message: 'Scan the QR code in WeChat to connect your bot.',
        url: started.qrUrl,
        code: started.ticket,
      })

      let notifiedScanned = false
      let attempt = 0
      while (!session.signal.aborted) {
        try {
          const state = await loginWait({
            ticket: started.ticket,
            qrBase: currentBase,
            fetchImpl,
            signal: session.signal,
          })
          if (state.baseUrl) currentBase = state.baseUrl
          if (state.status === 'confirmed') {
            const finalAppId = state.appId || createHash('sha256').update(state.botToken).digest('hex').slice(0, 12)
            return {
              appId: finalAppId,
              secret: state.botToken,
              ...(state.owner ? { owner: state.owner } : {}),
              options: {
                baseUrl: state.baseUrl,
                api: state.baseUrl,
                ...(state.owner ? { userId: state.owner } : {}),
              },
            }
          }
          if (state.status === 'expired') {
            throw weixinFailure('WeChat QR code expired', { permanent: true })
          }
          if (state.status === 'scanned' && !notifiedScanned) {
            notifiedScanned = true
            session.notify({
              message: 'QR code scanned, please confirm login in WeChat.',
              url: started.qrUrl,
              code: started.ticket,
            })
          }
          attempt = 0
          await retryWait(500, session.signal)
        } catch (error) {
          if (session.signal.aborted) throw error
          if (error?.permanent) throw error
          await retryWait(retryDelay(attempt++), session.signal)
        }
      }
      throw session.signal.reason instanceof Error ? session.signal.reason : new Error('aborted')
    },
    async check(bot, options, secret, signal) {
      const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args))
      const customBases = [options?.api, options?.qr, options?.baseUrl, options?.cdn].filter(Boolean)
      const resolvedBase = options?.baseUrl
        ? (trustedIlinkBase(options.baseUrl, customBases) ?? options?.api ?? QR_BASE)
        : (options?.api || QR_BASE)
      const baseUrl = withSlash(resolvedBase)
      try {
        const res = await fetchImpl(`${baseUrl}ilink/bot/msg/notifystart`, {
          method: 'POST',
          headers: ilinkHeaders(String(secret).trim()),
          body: JSON.stringify({ base_info: baseInfo() }),
          redirect: 'error',
          signal,
        })
        const json = await res.json().catch(() => ({}))
        const code = json?.ret ?? json?.errcode
        if (res.status === 401 || res.status === 403 || Number(code) === SESSION_EXPIRED) {
          return {
            kind: 'incomplete',
            issues: [{ code: 'session_expired', message: String(json?.errmsg ?? `WeChat rejected session (${code ?? res.status})`) }],
          }
        }
        if (!res.ok) {
          return { kind: 'unknown', error: `WeChat returned HTTP ${res.status}` }
        }
        return { kind: 'ready' }
      } catch (error) {
        if (signal?.aborted) throw error
        return { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

export const weixinPlatform = createWeixinPlatform()
export { chunkMarkdown as chunkWeixin, IMAGE_LIMIT, FILE_LIMIT }
export default WeixinAdapter
