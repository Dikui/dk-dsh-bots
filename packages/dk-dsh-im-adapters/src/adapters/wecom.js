// WeCom (Enterprise WeChat) AI Bot WebSocket Satori Adapter & ImConnectorPlatform descriptor.
import { createDecipheriv, createHash, randomUUID } from 'node:crypto'
import {
  Adapter, h, normalize, PlatformError, Status, z,
} from '../core-bridge.js'
import { classifyCommonError, isAbortOrTimeout, resolveFetch } from '../http-utils.js'
import { buttonNode, createMarkdownMode, createPlainTextMode } from '../mode-utils.js'
import {
  boundPeerClose, closeOrTerminate, loadWs, terminateSocket,
} from '../transport/socket.js'
import {
  createChatQueue, detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline, fileExtension,
  FILE_LIMIT, IMAGE_LIMIT, raceSignal, readCappedBytes,
} from '../transport/media.js'
import { retryDelay, retryWait } from '../transport/retry.js'

const WSS = 'wss://openws.work.weixin.qq.com'
const TEXT_LIMIT = 4000
const LAST_REQ_ID_MAX = 1000
const PASSIVE_REPLY_TTL_MS = 5 * 60_000
const PASSIVE_REPLY_MARGIN_MS = 30_000
const SUBSCRIBE_TIMEOUT_MS = 15_000
const SEND_TIMEOUT_MS = 15_000
const HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_MISS_LIMIT = 2

export const FATAL_SUBSCRIBE_ERRCODES = new Set([40001, 40013, 40014, 40056, 41002, 41004, 48002, 60111])
export const TRANSIENT_SEND_ERRCODES = new Set([-1, 45009, 45011])

export const WecomOptions = z.object({
  wsUrl: z.string().default(WSS),
  heartbeatIntervalMs: z.natural().default(HEARTBEAT_INTERVAL_MS),
  subscribeTimeoutMs: z.natural().default(SUBSCRIBE_TIMEOUT_MS),
  sendTimeoutMs: z.natural().default(SEND_TIMEOUT_MS),
  fetchTimeoutMs: z.natural().default(30_000),
  connect: z.boolean().default(true),
})

export const WecomConfig = z.object({
  appId: z.string().default(''),
  botId: z.string().default(''),
  secret: z.string().required(),
  wsUrl: z.string().default(WSS),
  heartbeatIntervalMs: z.natural().default(HEARTBEAT_INTERVAL_MS),
  subscribeTimeoutMs: z.natural().default(SUBSCRIBE_TIMEOUT_MS),
  sendTimeoutMs: z.natural().default(SEND_TIMEOUT_MS),
  fetchTimeoutMs: z.natural().default(30_000),
  connect: z.boolean().default(true),
  fetch: z.any(),
  WebSocket: z.any(),
})

function wecomFailure(message, errcode, { permanent = false, unknown = false, cause } = {}) {
  return Object.assign(new Error(message), {
    code: errcode,
    permanent,
    unknown,
    ...(errcode === 45009 ? { status: 429 } : {}),
    ...(cause ? { cause } : {}),
  })
}

export function decryptWecomMedia(ciphertext, aesKey) {
  const normalized = String(aesKey ?? '').trim()
  const key = Buffer.from(normalized.endsWith('=') ? normalized : `${normalized}=`, 'base64')
  if (key.byteLength !== 32) {
    throw new Error(`WeCom AES key must decode to 32 bytes (got ${key.byteLength})`)
  }
  const iv = key.subarray(0, 16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  decipher.setAutoPadding(false)
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  if (padded.byteLength === 0) throw new Error('WeCom decrypted payload is empty')
  const pad = padded[padded.byteLength - 1]
  if (pad < 1 || pad > 32 || pad > padded.byteLength) {
    throw new Error(`WeCom PKCS7 padding invalid (${pad})`)
  }
  for (let i = padded.byteLength - pad; i < padded.byteLength; i += 1) {
    if (padded[i] !== pad) throw new Error('WeCom PKCS7 padding bytes corrupted')
  }
  return padded.subarray(0, padded.byteLength - pad)
}

export function decodeDispositionFilename(headerValue) {
  const raw = String(headerValue ?? '')
  const utf8Match = /filename\*\s*=\s*utf-8''([^;\s]+)/i.exec(raw)
  if (utf8Match?.[1]) {
    try { return decodeURIComponent(utf8Match[1].replace(/^["']|["']$/g, '')) } catch {}
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(raw)
  const candidate = plainMatch?.[1] ?? plainMatch?.[2] ?? plainMatch?.[3]
  return candidate ? candidate.trim() : undefined
}

function buildTemplateCardBody(text, buttons = []) {
  const actions = buttons.filter(button => button.buttonType === 'action').slice(0, 10)
  if (actions.length === 0) {
    return { msgtype: 'markdown', markdown: { content: text || ' ' } }
  }
  const lines = String(text ?? '').split('\n').filter(Boolean)
  const title = (lines[0] || 'Action').slice(0, 100)
  const desc = lines.slice(1).join(' ').slice(0, 200)
  const linkBtn = buttons.find(button => button.buttonType === 'link' && button.url)
  return {
    msgtype: 'template_card',
    template_card: {
      card_type: 'text_notice',
      main_title: { title, ...(desc ? { desc } : {}) },
      card_action: { type: 2, url: linkBtn?.url || 'https://work.weixin.qq.com' },
      button_selection: {
        question_key: 'choice',
        option_list: actions.map(button => ({
          id: String(button.data ?? button.id).slice(0, 128),
          text: String(button.label || button.id).slice(0, 30),
        })),
      },
    },
  }
}

function createWecomMarkdownMode() {
  const baseMode = createMarkdownMode({
    id: 'markdown',
    textLimit: TEXT_LIMIT,
    chunkUnit: 'code-point',
    dialect: 'commonmark',
    buttons: false,
    mediaTags: false,
    limits: { 'limit.text.chars': TEXT_LIMIT },
    extraTags(registry) {
      const renderWecomButton = (el, ctx, row = '') => {
        if (el.attrs.type === 'link') {
          const label = ctx.text(el.children).trim() || String(el.attrs.id ?? el.attrs.href ?? 'link')
          return `[${label}](${String(el.attrs.href ?? '')})`
        }
        return buttonNode(el, ctx, { row })
      }
      registry
        .register('button', (el, ctx) => renderWecomButton(el, ctx), { variants: ['action', 'link', 'theme', 'inline'] })
        .register('button-group', (el, ctx) => {
          const row = ctx.stableId(el)
          const out = []
          const linkTexts = []
          for (const child of el.children) {
            if (child.type !== 'button') continue
            const rendered = renderWecomButton(child, ctx, row)
            if (typeof rendered === 'string') linkTexts.push(rendered)
            else out.push(rendered)
          }
          if (linkTexts.length > 0) out.unshift(linkTexts.join(' · '))
          return out
        })
    },
    serializeText(draft) {
      if (Array.isArray(draft.buttons) && draft.buttons.length > 0) {
        return { kind: 'frame', body: buildTemplateCardBody(draft.text, draft.buttons) }
      }
      return { kind: 'frame', body: { msgtype: 'markdown', markdown: { content: draft.text || ' ' } } }
    },
  })

  return {
    ...baseMode,
    assemble(nodes) {
      const rawDrafts = baseMode.assemble(nodes)
      const drafts = []
      for (const draft of rawDrafts) {
        if (!Array.isArray(draft.buttons) || draft.buttons.length === 0) {
          drafts.push(draft)
          continue
        }
        const lines = String(draft.text ?? '').split('\n').filter(Boolean)
        const fitsInCard = lines.length <= 2
          && (lines[0]?.length ?? 0) <= 100
          && (lines[1]?.length ?? 0) <= 200
        if (fitsInCard) {
          drafts.push(draft)
        } else {
          if (draft.text) drafts.push({ kind: 'text', text: draft.text })
          drafts.push({ kind: 'text', text: 'Actions', buttons: draft.buttons })
        }
      }
      return drafts
    },
  }
}

function createWecomTextMode() {
  return createPlainTextMode({
    id: 'text',
    textLimit: TEXT_LIMIT,
    chunkUnit: 'code-point',
    mediaTags: false,
    limits: { 'limit.text.chars': TEXT_LIMIT },
    serializeText(draft) {
      return { kind: 'frame', body: { msgtype: 'markdown', markdown: { content: draft.text || ' ' } } }
    },
  })
}

export class WecomAdapter extends Adapter {
  static Config = WecomConfig
  static inject = ['satori']

  modeOrder = ['markdown', 'text']
  readonlyModeOrder = ['markdown', 'text']

  constructor(ctx, config = {}) {
    const resolved = WecomConfig(config)
    const botId = String(resolved.botId || resolved.appId || '').trim()
    if (!botId) {
      throw new PlatformError('invalid', 'wecom: appId/botId is required', { published: 'no' })
    }
    super(ctx, resolved, { id: `wecom:${botId}`, platform: 'wecom', adapter: 'wecom' })
    this.botId = botId
    this.secret = String(resolved.secret).trim()
    this.wsUrl = String(resolved.wsUrl ?? WSS).trim()
    this.fetchImpl = resolveFetch(resolved)
    this.stopping = new AbortController()
    this.stopped = false
    this.socket = undefined
    this.subscribed = false
    this.generation = 0
    this.reconnectTimer = undefined
    this.subscribeTimer = undefined
    this.heartbeatTimer = undefined
    this.missedPongs = 0
    this.reconnectAttempt = 0
    this.reqCounter = 0
    this.pingPrefix = `ping-${randomUUID().slice(0, 8)}-`
    this.pending = new Map()
    this.lastReqIds = new Map()
    this.passiveQueues = new Map()
    this.inOrder = createChatQueue()
    this.inboundMedia = new Map()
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
    return (this._modes ??= { markdown: createWecomMarkdownMode(), text: createWecomTextMode() })
  }

  resourceScope() {
    return this.id
  }

  async upload(ref, _scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const data = Buffer.isBuffer(fetched.data) ? fetched.data : Buffer.from(fetched.data)
    if (data.byteLength === 0) {
      throw new PlatformError('invalid', 'wecom: empty media resource', { published: 'no' })
    }
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 16)
    return {
      key: `wecom:${ref.kind}:${digest}`,
      extra: {
        data,
        mime: ref.meta?.mime ?? fetched.mime ?? (ref.kind === 'image' ? 'image/png' : 'application/octet-stream'),
        name: ref.meta?.name ?? fetched.name ?? `${ref.kind}.bin`,
        kind: ref.kind,
      },
    }
  }

  rememberReqId(chatKey, reqId, receivedAt = Date.now()) {
    if (!chatKey || !reqId) return
    this.lastReqIds.delete(chatKey)
    this.lastReqIds.set(chatKey, { reqId: String(reqId), receivedAt })
    while (this.lastReqIds.size > LAST_REQ_ID_MAX) {
      const oldest = this.lastReqIds.keys().next().value
      this.lastReqIds.delete(oldest)
    }
  }

  passiveReqId(chatKey) {
    const entry = this.lastReqIds.get(chatKey)
    if (!entry) return undefined
    if (Date.now() - entry.receivedAt >= PASSIVE_REPLY_TTL_MS - PASSIVE_REPLY_MARGIN_MS) {
      this.lastReqIds.delete(chatKey)
      return undefined
    }
    return entry.reqId
  }

  retireReqId(chatKey, reqId) {
    const entry = this.lastReqIds.get(chatKey)
    if (entry && entry.reqId === reqId) this.lastReqIds.delete(chatKey)
  }

  async serializePassive(reqId, fn) {
    const prev = this.passiveQueues.get(reqId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tracked = next.finally(() => {
      if (this.passiveQueues.get(reqId) === tracked) {
        this.passiveQueues.delete(reqId)
      }
    })
    this.passiveQueues.set(reqId, tracked)
    return next
  }

  sendFrame(cmd, headers, body, { signal, retireOnAmbiguous } = {}) {
    if (!this.socket || !this.subscribed || this.socket.readyState !== 1) {
      return Promise.reject(wecomFailure('WeCom socket not connected', undefined))
    }
    const reqId = String(headers?.req_id ?? `${cmd}-${++this.reqCounter}-${randomUUID().slice(0, 6)}`)
    const frame = JSON.stringify({ cmd, headers: { ...headers, req_id: reqId }, body })
    const timeoutMs = Number(this.config.sendTimeoutMs ?? SEND_TIMEOUT_MS)

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        return
      }
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        this.pending.delete(reqId)
      }
      const fail = (err) => {
        if (settled) return
        settled = true
        cleanup()
        if (err?.unknown && retireOnAmbiguous) retireOnAmbiguous()
        reject(err)
      }
      const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('aborted'), { name: 'AbortError' }))
      const timer = setTimeout(() => {
        fail(wecomFailure(`WeCom frame ${cmd} timed out`, undefined, { unknown: true }))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener?.('abort', onAbort, { once: true })

      this.pending.set(reqId, {
        resolve: (receipt) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(receipt)
        },
        reject: (err) => fail(err),
      })

      try {
        this.socket.send(frame)
      } catch (error) {
        fail(wecomFailure(error?.message ?? 'WeCom socket send failed', undefined, { cause: error }))
      }
    })
  }

  async sendPayload(payload, target, ctx) {
    const chatKey = String(target.chat.id)
    const passiveId = this.passiveReqId(chatKey)
    if (passiveId) {
      const receipt = await this.serializePassive(passiveId, () => this.sendFrame(
        'aibot_respond_msg',
        { req_id: passiveId },
        payload.body,
        {
          signal: ctx?.signal,
          retireOnAmbiguous: () => this.retireReqId(chatKey, passiveId),
        },
      ))
      return { id: String(receipt?.headers?.req_id ?? passiveId), kind: 'aibot_respond_msg', time: this.now(), raw: receipt }
    }

    const activeReqId = `send-${++this.reqCounter}-${randomUUID().slice(0, 8)}`
    const receipt = await this.sendFrame(
      'aibot_send_msg',
      { req_id: activeReqId },
      { ...payload.body, chatid: chatKey },
      { signal: ctx?.signal },
    )
    return { id: String(receipt?.headers?.req_id ?? activeReqId), kind: 'aibot_send_msg', time: this.now(), raw: receipt }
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

  async fetchAndDecryptMedia(url, aesKey) {
    if (!url) return undefined
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    return await fetchWithDeadline(this.fetchImpl, String(url), {
      method: 'GET',
      signal: this.stopping.signal,
    }, async (response, deadlineSignal) => {
      if (!response.ok) {
        await discardBody(response)
        throw new Error(`WeCom media download HTTP ${response.status}`)
      }
      const got = await raceSignal(readCappedBytes(response, FILE_LIMIT), deadlineSignal)
      if (got.overLimit || !got.bytes) {
        throw new Error('WeCom media exceeded size limit')
      }
      const rawBytes = got.bytes
      const bytes = aesKey ? decryptWecomMedia(rawBytes, aesKey) : rawBytes
      const dispositionName = decodeDispositionFilename(response.headers?.get?.('content-disposition'))
      const sniffed = detectImageMediaType(bytes)
      const mime = sniffed || response.headers?.get?.('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
      return { bytes, mime, name: dispositionName }
    }, timeoutMs)
  }

  async appendItemElements(item, elements) {
    if (!item || typeof item !== 'object') return
    const type = item.msgtype
    if (type === 'text' && item.text?.content) {
      elements.push(h.text(String(item.text.content)))
    } else if (type === 'voice' && item.voice?.content) {
      elements.push(h.text(String(item.voice.content)))
    } else if (type === 'image' && item.image?.url) {
      const media = await this.fetchAndDecryptMedia(item.image.url, item.image.aeskey).catch(() => undefined)
      if (media && media.bytes.byteLength <= IMAGE_LIMIT) {
        const ext = fileExtension(media.mime) || 'png'
        elements.push(h('img', { src: this.registerInboundMedia(media.bytes, media.mime, ext), mime: media.mime }))
      }
    } else if (type === 'file' && item.file?.url) {
      const media = await this.fetchAndDecryptMedia(item.file.url, item.file.aeskey).catch(() => undefined)
      if (media) {
        const name = String(item.file.filename ?? media.name ?? 'file.bin')
        elements.push(h('file', {
          src: this.registerInboundMedia(media.bytes, media.mime, fileExtension(name) || 'bin'),
          name,
          mime: media.mime,
        }))
      }
    } else if (type === 'video' && item.video?.url) {
      const media = await this.fetchAndDecryptMedia(item.video.url, item.video.aeskey).catch(() => undefined)
      if (media) {
        const name = String(media.name ?? 'video.mp4')
        elements.push(h('video', {
          src: this.registerInboundMedia(media.bytes, media.mime, fileExtension(name) || 'mp4'),
          name,
          mime: media.mime,
        }))
      }
    } else if (type === 'mixed' && Array.isArray(item.mixed?.msg_item)) {
      for (const child of item.mixed.msg_item) {
        await this.appendItemElements(child, elements)
      }
    }
  }

  async decodeMessageCallback(packet) {
    const body = packet?.body
    if (!body || typeof body !== 'object') return undefined
    const direct = body.chattype === 'single'
    const senderId = String(body.from?.userid ?? '')
    const chatKey = direct ? senderId : String(body.chatid ?? '')
    if (!chatKey) return undefined

    const reqId = packet?.headers?.req_id ? String(packet.headers.req_id) : undefined
    if (reqId) this.rememberReqId(chatKey, reqId)

    const elements = []
    await this.appendItemElements(body, elements)
    if (elements.length === 0) return undefined

    const normalized = normalize(elements)
    const msgId = String(body.msgid ?? reqId ?? `wecom:${Date.now()}`)
    const chatRef = { id: chatKey, type: direct ? 'direct' : 'group', name: chatKey }
    const senderName = String(body.from?.name ?? senderId)
    const timestamp = body.create_time ? Number(body.create_time) * 1000 : this.now()
    const referrer = { chatId: chatKey, messageId: msgId, ...(reqId ? { reqId } : {}) }
    const quoteText = body.quote?.text?.content ? String(body.quote.text.content) : undefined

    return this.session({
      type: 'message',
      id: msgId,
      timestamp,
      message: {
        id: msgId,
        chat: chatRef,
        sender: { id: senderId || chatKey, name: senderName },
        content: normalized,
        ...(body.quote?.msgid || quoteText ? { quote: { id: String(body.quote?.msgid ?? ''), ...(quoteText ? { content: quoteText } : {}) } } : {}),
        mentions: { self: !direct && body.mention_robot === true, all: false, users: [] },
        time: timestamp,
        referrer,
        raw: packet,
      },
      referrer,
      raw: packet,
    })
  }

  decodeEventCallback(packet) {
    const body = packet?.body
    const event = body?.event
    if (!event || event.eventtype !== 'template_card_event') return undefined
    const cardEvent = event.template_card_event ?? {}
    const selected = cardEvent.selected_items?.selected_item?.[0]?.option_ids?.option_id?.[0]
    const data = String(cardEvent.event_key ?? selected ?? '')
    if (!data) return undefined

    const direct = body.chattype === 'single'
    const senderId = String(body.from?.userid ?? '')
    const chatKey = direct ? senderId : String(body.chatid ?? '')
    if (!chatKey) return undefined

    const reqId = packet?.headers?.req_id ? String(packet.headers.req_id) : undefined
    if (reqId) this.rememberReqId(chatKey, reqId)

    const chatRef = { id: chatKey, type: direct ? 'direct' : 'group', name: chatKey }
    const time = this.now()
    const referrer = { chatId: chatKey, ...(reqId ? { reqId } : {}) }
    return this.session({
      type: 'interaction/button',
      id: reqId ?? `wecom-btn:${Date.now()}`,
      timestamp: time,
      button: {
        id: data,
        data,
        bot: this,
        user: { id: senderId || chatKey, name: String(body.from?.name ?? senderId) },
        chat: chatRef,
        referrer,
        time,
      },
      referrer,
      raw: packet,
    })
  }

  clearTimers() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    if (this.subscribeTimer) { clearTimeout(this.subscribeTimer); this.subscribeTimer = undefined }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined }
  }

  rejectPending(reason) {
    for (const entry of this.pending.values()) entry.reject(reason)
    this.pending.clear()
  }

  startHeartbeat(ws, generation) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.missedPongs = 0
    const intervalMs = Number(this.config.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
    if (!(intervalMs > 0)) return
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || generation !== this.generation || ws.readyState !== 1) return
      if (this.missedPongs >= HEARTBEAT_MISS_LIMIT) {
        terminateSocket(ws)
        return
      }
      this.missedPongs += 1
      try {
        ws.send(JSON.stringify({ cmd: 'ping', headers: { req_id: `${this.pingPrefix}${++this.reqCounter}` } }))
      } catch {}
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  async connectSocket() {
    if (this.stopped) return
    const generation = ++this.generation
    this.subscribed = false
    try {
      const Ws = this.config.WebSocket ?? await loadWs()
      if (this.stopped || generation !== this.generation) return
      const socket = new Ws(this.wsUrl)
      boundPeerClose(socket)
      this.socket = socket
      const subReqId = `sub-${++this.reqCounter}-${randomUUID().slice(0, 6)}`

      socket.on('open', () => {
        if (this.stopped || generation !== this.generation) {
          closeOrTerminate(socket)
          return
        }
        try {
          socket.send(JSON.stringify({
            cmd: 'aibot_subscribe',
            headers: { req_id: subReqId },
            body: { secret: this.secret, bot_id: this.botId },
          }))
        } catch (error) {
          this.error = error
          terminateSocket(socket)
          return
        }
        this.subscribeTimer = setTimeout(() => {
          if (this.stopped || generation !== this.generation || this.subscribed) return
          terminateSocket(socket)
        }, Number(this.config.subscribeTimeoutMs ?? SUBSCRIBE_TIMEOUT_MS))
        this.subscribeTimer.unref?.()
      })

      socket.on('message', (raw) => {
        if (this.stopped || generation !== this.generation) return
        let packet
        try {
          packet = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
        } catch {
          return
        }

        const cmd = packet?.cmd
        const reqId = packet?.headers?.req_id ? String(packet.headers.req_id) : undefined
        if (cmd === 'pong' || (reqId && reqId.startsWith(this.pingPrefix))) {
          this.missedPongs = 0
          return
        }

        if (reqId === subReqId && !this.subscribed) {
          clearTimeout(this.subscribeTimer)
          this.subscribeTimer = undefined
          const errcode = packet?.errcode ?? 0
          if (errcode === 0) {
            this.subscribed = true
            this.reconnectAttempt = 0
            this.selfId = this.botId
            this.user = { id: this.botId, name: this.botId, isBot: true }
            this.online()
            this.startHeartbeat(socket, generation)
          } else if (FATAL_SUBSCRIBE_ERRCODES.has(errcode)) {
            this.stopped = true
            this.offline(new PlatformError('permission', `WeCom subscribe rejected (${errcode}): ${packet?.errmsg ?? 'forbidden'}`, {
              code: errcode,
              published: 'no',
            }))
            closeOrTerminate(socket)
          } else {
            this.error = wecomFailure(`WeCom subscribe error (${errcode}): ${packet?.errmsg ?? ''}`, errcode)
            closeOrTerminate(socket)
          }
          return
        }

        if (cmd === 'aibot_msg_callback') {
          const body = packet.body ?? {}
          const chatKey = body.chattype === 'single' ? String(body.from?.userid ?? '') : String(body.chatid ?? '')
          if (!chatKey) return
          void this.inOrder(chatKey, async () => {
            if (this.stopped) return
            const session = await this.decodeMessageCallback(packet)
            if (session) await this.receive(session)
          })
          return
        }

        if (cmd === 'aibot_event_callback') {
          const session = this.decodeEventCallback(packet)
          if (session) void this.receive(session)
          return
        }

        if (reqId && this.pending.has(reqId)) {
          const waiter = this.pending.get(reqId)
          const errcode = packet?.errcode ?? 0
          if (errcode === 0) {
            waiter.resolve(packet)
          } else {
            const permanent = !TRANSIENT_SEND_ERRCODES.has(errcode)
            waiter.reject(wecomFailure(`WeCom error ${errcode}: ${packet?.errmsg ?? ''}`, errcode, { permanent }))
          }
        }
      })

      socket.on('close', (code) => {
        this.clearTimers()
        this.subscribed = false
        this.rejectPending(wecomFailure(`WeCom socket closed (${code})`, code, { unknown: true }))
        if (this.stopped || generation !== this.generation) return
        this.scheduleReconnect()
      })

      socket.on('error', (error) => {
        if (!this.stopped && generation === this.generation) this.error = error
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
      this.subscribed = true
      this.selfId = this.botId
      this.user = { id: this.botId, name: this.botId, isBot: true }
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
    this.subscribed = false
    this.clearTimers()
    const stoppedError = Object.assign(new Error('stopped'), { stopped: true, published: 'no' })
    this.rejectPending(stoppedError)
    this.stopping.abort(stoppedError)
    if (this.socket) {
      closeOrTerminate(this.socket)
      this.socket = undefined
    }
  }
}

export function createWecomPlatform(deps = {}) {
  return {
    id: 'wecom',
    options: WecomOptions,
    adapter: WecomAdapter,
    satoriId: appId => `wecom:${appId}`,
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        botId: bot.appId,
        secret,
        wsUrl: options.wsUrl,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        subscribeTimeoutMs: options.subscribeTimeoutMs,
        sendTimeoutMs: options.sendTimeoutMs,
        fetchTimeoutMs: options.fetchTimeoutMs,
        connect: options.connect,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.WebSocket ? { WebSocket: deps.WebSocket } : {}),
      }
    },
    async check(bot, options, secret, signal) {
      const wsUrl = String(options?.wsUrl ?? WSS).trim()
      const timeoutMs = Number(options?.subscribeTimeoutMs ?? SUBSCRIBE_TIMEOUT_MS)
      let ws
      try {
        const Ws = deps.WebSocket ?? await loadWs()
        return await new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
            return
          }
          let done = false
          const reqId = `check-${randomUUID().slice(0, 8)}`
          const timer = setTimeout(() => {
            if (done) return
            done = true
            closeOrTerminate(ws)
            resolve({ kind: 'unknown', error: 'WeCom subscribe timed out' })
          }, timeoutMs)
          timer.unref?.()
          const onAbort = () => {
            if (done) return
            done = true
            clearTimeout(timer)
            closeOrTerminate(ws)
            reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
          }
          signal?.addEventListener?.('abort', onAbort, { once: true })

          ws = new Ws(wsUrl)
          ws.on('open', () => {
            ws.send(JSON.stringify({
              cmd: 'aibot_subscribe',
              headers: { req_id: reqId },
              body: { secret: String(secret).trim(), bot_id: String(bot.appId).trim() },
            }))
          })
          ws.on('message', (raw) => {
            if (done) return
            let packet
            try { packet = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) } catch { return }
            if (packet?.headers?.req_id !== reqId) return
            done = true
            clearTimeout(timer)
            signal?.removeEventListener?.('abort', onAbort)
            closeOrTerminate(ws)
            const errcode = packet.errcode ?? 0
            if (errcode === 0) {
              resolve({ kind: 'ready' })
            } else if (FATAL_SUBSCRIBE_ERRCODES.has(errcode)) {
              resolve({
                kind: 'incomplete',
                issues: [{ code: 'invalid_credentials', message: String(packet.errmsg ?? `WeCom rejected credentials (${errcode})`) }],
              })
            } else {
              resolve({ kind: 'unknown', error: String(packet.errmsg ?? `WeCom temporary error (${errcode})`) })
            }
          })
          ws.on('error', (error) => {
            if (done) return
            done = true
            clearTimeout(timer)
            signal?.removeEventListener?.('abort', onAbort)
            closeOrTerminate(ws)
            resolve({ kind: 'unknown', error: error instanceof Error ? error.message : String(error) })
          })
          ws.on('close', (code) => {
            if (done) return
            done = true
            clearTimeout(timer)
            signal?.removeEventListener?.('abort', onAbort)
            resolve({ kind: 'unknown', error: `WeCom closed WS during check (${code})` })
          })
        })
      } catch (error) {
        if (signal?.aborted) throw error
        return { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

export const wecomPlatform = createWecomPlatform()
export { IMAGE_LIMIT, FILE_LIMIT }
export default WecomAdapter
