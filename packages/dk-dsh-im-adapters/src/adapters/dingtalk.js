// DingTalk Stream & Robot OpenAPI Satori Adapter & ImConnectorPlatform descriptor.
import { createHash } from 'node:crypto'
import {
  Adapter, h, normalize, PlatformError, Status, z,
} from '../core-bridge.js'
import { classifyCommonError, isAbortOrTimeout, resolveFetch } from '../http-utils.js'
import { createMarkdownMode, createPlainTextMode } from '../mode-utils.js'
import {
  boundPeerClose, closeOrTerminate, socketClass, terminateSocket,
} from '../transport/socket.js'
import {
  createChatQueue, detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline, fileExtension,
  IMAGE_LIMIT, FILE_LIMIT, raceSignal, readCappedBytes, readJson,
} from '../transport/media.js'
import { retryDelay, retryWait } from '../transport/retry.js'

const GATEWAY = 'https://api.dingtalk.com'
const OAPI = 'https://oapi.dingtalk.com'
const TEXT_LIMIT = 5000
const SOCKET_TIMEOUT_MS = 30_000
const IDLE_TIMEOUT_MS = 10 * 60_000
const SESSION_WEBHOOKS_MAX = 500
const SESSION_WEBHOOK_FALLBACK_MS = 20 * 60_000
const SESSION_WEBHOOK_DEAD_ERRCODE = 300001
const TOKEN_MARGIN_S = 300

export const DingtalkOptions = z.object({
  gatewayUrl: z.string().default(GATEWAY),
  oapiUrl: z.string().default(OAPI),
  fetchTimeoutMs: z.natural().default(30_000),
  socketTimeoutMs: z.natural().default(SOCKET_TIMEOUT_MS),
  idleTimeoutMs: z.natural().default(IDLE_TIMEOUT_MS),
  connect: z.boolean().default(true),
})

export const DingtalkConfig = z.object({
  appId: z.string().default(''),
  clientId: z.string().default(''),
  clientSecret: z.string().required(),
  gatewayUrl: z.string().default(GATEWAY),
  oapiUrl: z.string().default(OAPI),
  fetchTimeoutMs: z.natural().default(30_000),
  socketTimeoutMs: z.natural().default(SOCKET_TIMEOUT_MS),
  idleTimeoutMs: z.natural().default(IDLE_TIMEOUT_MS),
  connect: z.boolean().default(true),
  fetch: z.any(),
  WebSocket: z.any(),
})

const gatewayBaseOf = (config) => String(config?.gatewayUrl ?? GATEWAY).replace(/\/+$/, '')
const oapiBaseOf = (config) => String(config?.oapiUrl ?? OAPI).replace(/\/+$/, '')

function dingtalkFailure(message, status, code, { permanent = false, unknown = false, cause } = {}) {
  return Object.assign(new Error(message), { status, code, permanent, unknown, ...(cause ? { cause } : {}) })
}

function normalizeWebhookExpiry(rawExpiry, now = Date.now()) {
  const num = Number(rawExpiry)
  if (!Number.isFinite(num) || num <= 0) return now + SESSION_WEBHOOK_FALLBACK_MS
  return num < 1e11 ? num * 1000 : num
}

function createDingtalkMarkdownMode() {
  return createMarkdownMode({
    id: 'markdown',
    textLimit: TEXT_LIMIT,
    chunkUnit: 'code-point',
    dialect: 'commonmark',
    buttons: false,
    mediaTags: true,
    limits: { 'limit.text.chars': TEXT_LIMIT, 'limit.media.count': 4 },
    serializeText(draft) {
      const text = draft.text || ' '
      return {
        kind: 'markdown',
        title: text.slice(0, 30) || 'reply',
        text,
      }
    },
    serializeMedia(draft, resolved) {
      return {
        kind: 'media',
        tag: draft.tag,
        mediaId: resolved?.extra?.mediaId ?? resolved?.key,
        name: draft.alt || resolved?.extra?.name || 'file.bin',
        fileType: fileExtension(resolved?.extra?.name ?? draft.alt) || 'bin',
        media: resolved,
      }
    },
  })
}

function createDingtalkTextMode() {
  return createPlainTextMode({
    id: 'text',
    textLimit: TEXT_LIMIT,
    chunkUnit: 'code-point',
    mediaTags: true,
    limits: { 'limit.text.chars': TEXT_LIMIT },
    serializeText(draft) {
      return { kind: 'text', text: draft.text || ' ' }
    },
    serializeMedia(draft, resolved) {
      return {
        kind: 'media',
        tag: draft.tag,
        mediaId: resolved?.extra?.mediaId ?? resolved?.key,
        name: draft.alt || resolved?.extra?.name || 'file.bin',
        fileType: fileExtension(resolved?.extra?.name ?? draft.alt) || 'bin',
        media: resolved,
      }
    },
  })
}

export class DingtalkAdapter extends Adapter {
  static Config = DingtalkConfig
  static inject = ['satori']

  modeOrder = ['markdown', 'text']
  readonlyModeOrder = ['markdown', 'text']

  constructor(ctx, config = {}) {
    const resolved = DingtalkConfig(config)
    const clientId = String(resolved.clientId || resolved.appId || '').trim()
    if (!clientId) {
      throw new PlatformError('invalid', 'dingtalk: appId/clientId is required', { published: 'no' })
    }
    super(ctx, resolved, { id: `dingtalk:${clientId}`, platform: 'dingtalk', adapter: 'dingtalk' })
    this.clientId = clientId
    this.clientSecret = String(resolved.clientSecret).trim()
    this.gatewayUrl = gatewayBaseOf(resolved)
    this.oapiUrl = oapiBaseOf(resolved)
    this.fetchImpl = resolveFetch(resolved)
    this.wsEnv = { WebSocket: resolved.WebSocket, config: resolved }
    this.stopping = new AbortController()
    this.stopped = false
    this.tokenCache = undefined
    this.tokenPending = undefined
    this.sessionWebhooks = new Map()
    this.inboundMedia = new Map()
    this.inOrder = createChatQueue()
    this.socket = undefined
    this.generation = 0
    this.reconnectTimer = undefined
    this.idleTimer = undefined
    this.reconnectAttempt = 0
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
    return (this._modes ??= { markdown: createDingtalkMarkdownMode(), text: createDingtalkTextMode() })
  }

  resourceScope() {
    return this.id
  }

  async appToken({ signal, forceRefresh = false } = {}) {
    if (!forceRefresh && this.tokenCache && Date.now() < this.tokenCache.expiresAt) {
      return this.tokenCache.token
    }
    if (this.tokenPending) return this.tokenPending

    this.tokenPending = (async () => {
      const query = new URLSearchParams({ appkey: this.clientId, appsecret: this.clientSecret })
      const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
      return await fetchWithDeadline(this.fetchImpl, `${this.oapiUrl}/gettoken?${query}`, {
        method: 'GET',
        signal: signal ?? this.stopping.signal,
      }, async (response, deadlineSignal) => {
        const { value: body } = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
        if (!response.ok || !body || body.errcode !== 0 || !body.access_token) {
          const msg = body?.errmsg ?? `HTTP ${response.status}`
          const permanent = response.status === 401 || response.status === 403 || body?.errcode === 40089 || body?.errcode === 40096
          throw dingtalkFailure(`DingTalk gettoken failed: ${msg}`, response.status, body?.errcode, { permanent })
        }
        const ttlMs = Math.max(60, Number(body.expires_in ?? 7200) - TOKEN_MARGIN_S) * 1000
        this.tokenCache = { token: String(body.access_token), expiresAt: Date.now() + ttlMs }
        return this.tokenCache.token
      }, timeoutMs)
    })()

    try {
      return await this.tokenPending
    } finally {
      this.tokenPending = undefined
    }
  }

  async gatewayApi(path, body, { signal } = {}) {
    const token = await this.appToken({ signal })
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    const call = async (accessToken) => await fetchWithDeadline(this.fetchImpl, `${this.gatewayUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify(body),
      signal: signal ?? this.stopping.signal,
    }, async (response, deadlineSignal) => {
      const { value: json } = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
      if (!response.ok) {
        const errCode = json?.code ?? json?.errcode
        const msg = json?.message ?? json?.errmsg ?? `HTTP ${response.status}`
        throw dingtalkFailure(msg, response.status, errCode, {
          permanent: response.status >= 400 && response.status < 500 && response.status !== 429 && response.status !== 408,
        })
      }
      return json ?? {}
    }, timeoutMs)

    try {
      return await call(token)
    } catch (error) {
      if (error?.status === 401 || String(error?.code) === 'InvalidAuthentication') {
        const freshToken = await this.appToken({ signal, forceRefresh: true })
        return await call(freshToken)
      }
      throw error
    }
  }

  async uploadMedia(bytes, { mime = 'image/png', name = 'image.png', type = 'image', signal } = {}) {
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    const uploadOnce = async (accessToken) => {
      const form = new FormData()
      form.append('media', new Blob([bytes], { type: mime }), name)
      const query = new URLSearchParams({ access_token: accessToken, type })
      return await fetchWithDeadline(this.fetchImpl, `${this.oapiUrl}/media/upload?${query}`, {
        method: 'POST',
        body: form,
        signal: signal ?? this.stopping.signal,
      }, async (response, deadlineSignal) => {
        const { value: body } = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
        if (!response.ok || !body || (body.errcode !== undefined && body.errcode !== 0) || !body.media_id) {
          throw dingtalkFailure(body?.errmsg ?? `HTTP ${response.status}`, response.status, body?.errcode, {
            permanent: response.status >= 400 && response.status < 500 && response.status !== 429,
          })
        }
        return String(body.media_id)
      }, timeoutMs)
    }

    const token = await this.appToken({ signal })
    try {
      return await uploadOnce(token)
    } catch (error) {
      if (error?.code === 40014 || error?.code === 42001 || error?.status === 401) {
        const fresh = await this.appToken({ signal, forceRefresh: true })
        return await uploadOnce(fresh)
      }
      throw error
    }
  }

  async upload(ref, _scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const bytes = Buffer.isBuffer(fetched.data) ? fetched.data : Buffer.from(fetched.data)
    if (bytes.byteLength === 0) {
      throw new PlatformError('invalid', 'dingtalk: empty media resource', { published: 'no' })
    }
    const mediaType = ref.kind === 'image' ? 'image' : 'file'
    const limit = mediaType === 'image' ? IMAGE_LIMIT : FILE_LIMIT
    if (bytes.byteLength > limit) {
      throw new PlatformError('invalid', `dingtalk: ${mediaType} exceeds size limit`, { published: 'no' })
    }
    const mime = ref.meta?.mime ?? fetched.mime ?? (mediaType === 'image' ? 'image/png' : 'application/octet-stream')
    const name = ref.meta?.name ?? fetched.name ?? (mediaType === 'image' ? 'image.png' : 'file.bin')
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    return {
      key: `dingtalk:${mediaType}:${digest}`,
      extra: { data: bytes, digest, mediaType, mime, name, size: bytes.byteLength },
    }
  }

  async resolveMediaId(media, signal) {
    const extra = media?.extra ?? {}
    if (extra.mediaId) return extra.mediaId
    this.uploadedMedia ??= new Map()
    const cacheKey = `${extra.mediaType || 'image'}:${extra.digest || ''}`
    if (extra.digest && this.uploadedMedia.has(cacheKey)) {
      return this.uploadedMedia.get(cacheKey)
    }
    const bytes = Buffer.isBuffer(extra.data) ? extra.data : Buffer.from(extra.data ?? [])
    const mediaId = await this.uploadMedia(bytes, {
      mime: extra.mime || 'application/octet-stream',
      name: extra.name || 'file.bin',
      type: extra.mediaType || 'image',
      signal,
    })
    if (extra.digest) {
      this.uploadedMedia.set(cacheKey, mediaId)
      while (this.uploadedMedia.size > 128) {
        this.uploadedMedia.delete(this.uploadedMedia.keys().next().value)
      }
    }
    return mediaId
  }

  rememberWebhook(chatKey, url, rawExpiry) {
    if (!chatKey || !url) return
    const expiresAt = normalizeWebhookExpiry(rawExpiry)
    this.sessionWebhooks.delete(chatKey)
    this.sessionWebhooks.set(chatKey, { url, expiresAt })
    while (this.sessionWebhooks.size > SESSION_WEBHOOKS_MAX) {
      const oldest = this.sessionWebhooks.keys().next().value
      this.sessionWebhooks.delete(oldest)
    }
  }

  liveWebhook(chatKey) {
    const entry = this.sessionWebhooks.get(chatKey)
    if (!entry) return undefined
    if (Date.now() >= entry.expiresAt) {
      this.sessionWebhooks.delete(chatKey)
      return undefined
    }
    return entry
  }

  async sendViaWebhook(webhook, body, { signal } = {}) {
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    return await fetchWithDeadline(this.fetchImpl, webhook.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ?? this.stopping.signal,
    }, async (response, deadlineSignal) => {
      const { value: json } = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
      return { status: response.status, ok: response.ok, body: json ?? {} }
    }, timeoutMs)
  }

  async sendOpenApiMessage(target, msgKey, msgParam, { signal } = {}) {
    const isDirect = target.chat.type === 'direct' || target.chat.type === 1
    const path = isDirect ? '/v1.0/robot/oToMessages/batchSend' : '/v1.0/robot/groupMessages/send'
    const body = isDirect
      ? { robotCode: this.clientId, userIds: [target.chat.id], msgKey, msgParam: JSON.stringify(msgParam) }
      : { robotCode: this.clientId, openConversationId: target.chat.id, msgKey, msgParam: JSON.stringify(msgParam) }
    return await this.gatewayApi(path, body, { signal })
  }

  async sendPayload(payload, target, ctx) {
    const signal = ctx?.signal
    if (payload.kind === 'media') {
      const mediaId = await this.resolveMediaId(payload.media, signal)
      const msgKey = payload.tag === 'img' ? 'sampleImageMsg' : 'sampleFile'
      const msgParam = payload.tag === 'img'
        ? { photoURL: mediaId }
        : { mediaId, fileName: payload.name || 'file.bin', fileType: payload.fileType || 'bin' }
      const raw = await this.sendOpenApiMessage(target, msgKey, msgParam, { signal })
      return { id: String(raw?.processQueryKey ?? `dt:${Date.now()}`), kind: msgKey, time: this.now(), raw }
    }

    const webhookBody = payload.kind === 'text'
      ? { msgtype: 'text', text: { content: payload.text } }
      : { msgtype: 'markdown', markdown: { title: payload.title, text: payload.text } }

    const webhook = this.liveWebhook(target.chat.id)
    if (webhook) {
      const result = await this.sendViaWebhook(webhook, webhookBody, { signal })
      if (result.ok && result.body?.errcode === 0) {
        return { id: String(result.body?.processQueryKey ?? `dt:${Date.now()}`), kind: 'sessionWebhook', time: this.now(), raw: result.body }
      }
      if (result.body?.errcode === SESSION_WEBHOOK_DEAD_ERRCODE) {
        if (this.sessionWebhooks.get(target.chat.id) === webhook) {
          this.sessionWebhooks.delete(target.chat.id)
        }
      } else {
        throw dingtalkFailure(
          result.body?.errmsg ?? `DingTalk webhook HTTP ${result.status}`,
          result.status,
          result.body?.errcode,
          { permanent: result.status < 500 && result.status !== 429 },
        )
      }
    }

    const msgKey = payload.kind === 'text' ? 'sampleText' : 'sampleMarkdown'
    const msgParam = payload.kind === 'text'
      ? { content: payload.text }
      : { title: payload.title, text: payload.text }
    const raw = await this.sendOpenApiMessage(target, msgKey, msgParam, { signal })
    return { id: String(raw?.processQueryKey ?? `dt:${Date.now()}`), kind: msgKey, time: this.now(), raw }
  }

  classify(error) {
    return classifyCommonError(error)
  }

  async downloadInboundMedia(downloadCode, { signal } = {}) {
    const res = await this.gatewayApi('/v1.0/robot/messageFiles/download', {
      downloadCode,
      robotCode: this.clientId,
    }, { signal })
    const downloadUrl = res?.downloadUrl
    if (!downloadUrl) return undefined
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    return await fetchWithDeadline(this.fetchImpl, String(downloadUrl), {
      method: 'GET',
      signal: signal ?? this.stopping.signal,
    }, async (response, deadlineSignal) => {
      if (!response.ok) {
        await discardBody(response)
        throw dingtalkFailure(`DingTalk file download HTTP ${response.status}`, response.status)
      }
      const got = await raceSignal(readCappedBytes(response, FILE_LIMIT), deadlineSignal)
      if (got.overLimit || !got.bytes) {
        throw dingtalkFailure('DingTalk file exceeded size limit', 413)
      }
      const bytes = got.bytes
      const sniffed = detectImageMediaType(bytes)
      const mime = sniffed || response.headers?.get?.('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
      return { bytes, mime }
    }, timeoutMs)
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

  async decodeCallback(data) {
    if (!data || typeof data !== 'object') return undefined
    const direct = data.conversationType === '1'
    const senderId = String(data.senderStaffId ?? data.senderId ?? '')
    const chatKey = direct ? senderId : String(data.conversationId ?? '')
    if (!chatKey) return undefined

    if (data.sessionWebhook) {
      this.rememberWebhook(chatKey, String(data.sessionWebhook), data.sessionWebhookExpiredTime)
    }

    const elements = []
    const msgtype = data.msgtype ?? 'text'
    if (msgtype === 'text') {
      const text = String(data.text?.content ?? '')
      if (text) elements.push(h.text(text))
    } else if (msgtype === 'richText' && Array.isArray(data.content?.richText)) {
      for (const item of data.content.richText) {
        if (item?.text) elements.push(h.text(String(item.text)))
        if (item?.downloadCode) {
          const downloaded = await this.downloadInboundMedia(item.downloadCode).catch(() => undefined)
          if (downloaded) {
            const ext = fileExtension(downloaded.mime) || 'png'
            elements.push(h.image(this.registerInboundMedia(downloaded.bytes, downloaded.mime, ext), { mime: downloaded.mime }))
          }
        }
      }
    } else if (msgtype === 'picture' && data.content?.downloadCode) {
      const downloaded = await this.downloadInboundMedia(data.content.downloadCode).catch(() => undefined)
      if (downloaded && downloaded.bytes.byteLength <= IMAGE_LIMIT) {
        const ext = fileExtension(downloaded.mime) || 'png'
        elements.push(h.image(this.registerInboundMedia(downloaded.bytes, downloaded.mime, ext), { mime: downloaded.mime }))
      }
    } else if (msgtype === 'file' && data.content?.downloadCode) {
      const downloaded = await this.downloadInboundMedia(data.content.downloadCode).catch(() => undefined)
      if (downloaded) {
        const name = String(data.content.fileName ?? 'file.bin')
        elements.push(h.file(this.registerInboundMedia(downloaded.bytes, downloaded.mime, fileExtension(name) || 'bin'), {
          name,
          mime: downloaded.mime,
        }))
      }
    }

    if (elements.length === 0) return undefined
    const normalized = normalize(elements)
    const mentioned = !direct && data.isInAtList === true
    const senderName = String(data.senderNick ?? senderId)
    const chatName = direct ? senderName : String(data.conversationTitle ?? chatKey)
    const chatRef = { id: chatKey, type: direct ? 'direct' : 'group', name: chatName }
    const quoteId = data.originalMsgId ? String(data.originalMsgId) : undefined
    const msgId = String(data.msgId ?? `dt:${Date.now()}`)
    const timestamp = Number(data.createAt ?? Date.now()) || this.now()
    const referrer = { chatId: chatKey, messageId: msgId }

    return this.session({
      type: 'message',
      id: msgId,
      timestamp,
      message: {
        id: msgId,
        chat: chatRef,
        sender: { id: senderId || chatKey, name: senderName },
        content: normalized,
        ...(quoteId ? { quote: { id: quoteId } } : {}),
        mentions: { self: mentioned, all: false, users: [] },
        time: timestamp,
        referrer,
        raw: data,
      },
      referrer,
      raw: data,
    })
  }

  touchIdleTimer(ws, generation) {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const idleMs = Number(this.config.idleTimeoutMs ?? IDLE_TIMEOUT_MS)
    if (!(idleMs > 0)) return
    this.idleTimer = setTimeout(() => {
      if (this.stopped || generation !== this.generation) return
      terminateSocket(ws)
    }, idleMs)
    this.idleTimer.unref?.()
  }

  clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  async openGatewayUrl() {
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    return await fetchWithDeadline(this.fetchImpl, `${this.gatewayUrl}/v1.0/gateway/connections/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        ua: 'dk-dsh-im-adapters',
        subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
      }),
      signal: this.stopping.signal,
    }, async (response, deadlineSignal) => {
      const { value: body } = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
      if (!response.ok || !body?.endpoint || !body?.ticket) {
        throw dingtalkFailure(body?.message ?? `DingTalk gateway open HTTP ${response.status}`, response.status, body?.code, {
          permanent: response.status === 401 || response.status === 403,
        })
      }
      const sep = String(body.endpoint).includes('?') ? '&' : '?'
      return `${body.endpoint}${sep}ticket=${encodeURIComponent(String(body.ticket))}`
    }, timeoutMs)
  }

  async connectSocket() {
    if (this.stopped) return
    const generation = ++this.generation
    try {
      const wsUrl = await this.openGatewayUrl()
      if (this.stopped || generation !== this.generation) return
      const Ws = await socketClass(this.wsEnv)
      if (this.stopped || generation !== this.generation) return

      const socket = new Ws(wsUrl)
      boundPeerClose(socket)
      this.socket = socket
      const openTimeout = setTimeout(() => {
        if (this.stopped || generation !== this.generation) return
        terminateSocket(socket)
      }, Number(this.config.socketTimeoutMs ?? SOCKET_TIMEOUT_MS))
      openTimeout.unref?.()

      socket.on('open', () => {
        clearTimeout(openTimeout)
        if (this.stopped || generation !== this.generation) {
          closeOrTerminate(socket)
          return
        }
        this.reconnectAttempt = 0
        this.selfId = this.clientId
        this.user = { id: this.clientId, name: this.clientId, isBot: true }
        this.online()
        this.touchIdleTimer(socket, generation)
      })

      socket.on('message', (raw) => {
        if (this.stopped || generation !== this.generation) return
        this.touchIdleTimer(socket, generation)
        let packet
        try {
          packet = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
        } catch {
          return
        }
        if (packet?.type === 'SYSTEM') {
          try {
            socket.send(JSON.stringify({
              code: 200,
              headers: packet.headers ?? {},
              message: 'OK',
              data: packet.data ?? '',
            }))
          } catch {}
          if (packet.headers?.topic === 'disconnect') closeOrTerminate(socket)
          return
        }
        if (packet?.type === 'CALLBACK' || packet?.type === 'EVENT') {
          try {
            socket.send(JSON.stringify({
              specVersion: '1.0',
              code: 200,
              headers: {
                appType: 'STREAM',
                clientId: this.clientId,
                messageId: packet.headers?.messageId ?? '',
                contentType: 'application/json',
                time: String(Date.now()),
              },
              message: 'OK',
              data: JSON.stringify({ ok: true }),
            }))
          } catch {}

          let payload = packet.data
          if (typeof payload === 'string') {
            try { payload = JSON.parse(payload) } catch { return }
          }
          const chatKey = payload?.conversationType === '1'
            ? String(payload.senderStaffId ?? payload.senderId ?? '')
            : String(payload?.conversationId ?? '')
          if (!chatKey) return
          void this.inOrder(chatKey, async () => {
            if (this.stopped) return
            const session = await this.decodeCallback(payload)
            if (session) await this.receive(session)
          })
        }
      })

      socket.on('close', () => {
        clearTimeout(openTimeout)
        this.clearTimers()
        if (this.stopped || generation !== this.generation) return
        this.scheduleReconnect()
      })

      socket.on('error', (error) => {
        clearTimeout(openTimeout)
        if (!this.stopped && generation === this.generation) {
          this.error = error
        }
      })
    } catch (error) {
      if (this.stopped || generation !== this.generation || isAbortOrTimeout(error)) return
      if (error?.permanent) {
        this.offline(error)
        return
      }
      this.error = error
      this.scheduleReconnect()
    }
  }

  scheduleReconnect() {
    if (this.stopped) return
    this.status = Status.RECONNECT
    const delay = retryDelay(this.reconnectAttempt++)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connectSocket()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  async connect() {
    this.stopped = false
    if (this.stopping.signal.aborted) this.stopping = new AbortController()
    if (this.config.connect === false) {
      this.selfId = this.clientId
      this.user = { id: this.clientId, name: this.clientId, isBot: true }
      this.online()
      return
    }
    this.status = Status.CONNECT
    await retryWait(0, this.stopping.signal).catch(() => {})
    if (!this.stopped) void this.connectSocket()
  }

  async disconnect() {
    this.stopped = true
    this.generation += 1
    this.clearTimers()
    this.stopping.abort(Object.assign(new Error('stopped'), { stopped: true, published: 'no' }))
    if (this.socket) {
      closeOrTerminate(this.socket)
      this.socket = undefined
    }
  }
}

export function createDingtalkPlatform(deps = {}) {
  return {
    id: 'dingtalk',
    options: DingtalkOptions,
    adapter: DingtalkAdapter,
    satoriId: appId => `dingtalk:${appId}`,
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        clientId: bot.appId,
        clientSecret: secret,
        gatewayUrl: options.gatewayUrl,
        oapiUrl: options.oapiUrl,
        fetchTimeoutMs: options.fetchTimeoutMs,
        socketTimeoutMs: options.socketTimeoutMs,
        idleTimeoutMs: options.idleTimeoutMs,
        connect: options.connect,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.WebSocket ? { WebSocket: deps.WebSocket } : {}),
      }
    },
    async check(bot, options, secret, signal) {
      const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args))
      const oapiUrl = oapiBaseOf(options)
      try {
        const query = new URLSearchParams({ appkey: String(bot.appId).trim(), appsecret: String(secret).trim() })
        const res = await fetchImpl(`${oapiUrl}/gettoken?${query}`, { method: 'GET', signal })
        const body = await res.json().catch(() => ({}))
        if (!res.ok || body?.errcode !== 0 || !body?.access_token) {
          return {
            kind: 'incomplete',
            issues: [{ code: 'invalid_credentials', message: String(body?.errmsg ?? `DingTalk rejected app credentials (${res.status})`) }],
          }
        }
        return { kind: 'ready' }
      } catch (error) {
        if (signal?.aborted) throw error
        return { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

export const dingtalkPlatform = createDingtalkPlatform()
export { IMAGE_LIMIT, FILE_LIMIT }
export default DingtalkAdapter
