// Discord Gateway v10 + REST Satori Adapter & ImConnectorPlatform descriptor.
import { createHash } from 'node:crypto'
import {
  Adapter, createEditDriver, defineMode, ElementRegistry, h, normalize, PlatformError, Status, z,
} from '../core-bridge.js'
import { chunkMarkdown } from '../format.js'
import { classifyCommonError, parseRetryAfterMs, resolveFetch } from '../http-utils.js'
import {
  BLOCK, block, buttonGroupNodes, buttonNode, flattenNodes, joinTextRuns, mediaNode, renderFence, renderList, wrapInline,
} from '../mode-utils.js'
import { discardBody, fetchTimeoutOf, FILE_LIMIT, IMAGE_LIMIT, mediaSignal, readCappedBytes } from '../transport/media.js'
import { retryDelay } from '../transport/retry.js'
import { boundPeerClose, CLOSE_GRACE_MS, closeOrTerminate, socketClass, terminateSocket } from '../transport/socket.js'

const API = 'https://discord.com/api/v10'
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json'
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)
const TEXT_LIMIT = 2000
const CHANNEL_TITLES_MAX = 500
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])
const NON_RESUMABLE_CLOSE_CODES = new Set([4003, 4007, 4009])
const SOCKET_TIMEOUT = 30_000

export const DiscordOptions = z.object({
  api: z.string().default(API),
  gateway: z.string().default(GATEWAY),
  intents: z.natural().default(INTENTS),
  fetchTimeoutMs: z.natural().default(30_000),
  socketTimeoutMs: z.natural().default(SOCKET_TIMEOUT),
  connectSocket: z.boolean().default(true),
})

export const DiscordConfig = z.object({
  appId: z.string().default(''),
  token: z.string().required(),
  api: z.string().default(API),
  gateway: z.string().default(GATEWAY),
  intents: z.natural().default(INTENTS),
  fetchTimeoutMs: z.natural().default(30_000),
  socketTimeoutMs: z.natural().default(SOCKET_TIMEOUT),
  connectSocket: z.boolean().default(true),
  fetch: z.any(),
  WebSocket: z.any(),
})

const apiBaseOf = config => String(config?.api ?? API).replace(/\/+$/, '')
const wsBaseOf = config => String(config?.gateway ?? GATEWAY)

const deriveAppId = (config) => {
  if (typeof config?.appId === 'string' && config.appId.trim() !== '') return config.appId.trim()
  return createHash('sha256').update(String(config?.token ?? 'discord')).digest('hex').slice(0, 12)
}

const gatewaySocketUrl = (base) => {
  try {
    const url = new URL(base)
    url.searchParams.set('v', '10')
    url.searchParams.set('encoding', 'json')
    return url.href
  } catch {
    return undefined
  }
}

const discordErrorOf = (body, status, headers) => {
  const error = new Error(String(body?.message ?? `Discord answered ${status}`))
  error.status = status
  const retryAfterMs = parseRetryAfterMs(headers, body?.retry_after ?? body?.errors?.retry_after)
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  error.permanent = status >= 400 && status < 500 && status !== 429
  error.published = status >= 400 && status < 500 ? 'no' : 'unknown'
  return error
}

function buildDiscordComponents(buttons = []) {
  if (!buttons.length) return []
  const rows = []
  const rowMap = new Map()
  for (const button of buttons) {
    const component = button.buttonType === 'link'
      ? { type: 2, style: 5, label: button.label.slice(0, 80), url: button.url }
      : {
          type: 2,
          style: button.theme === 'danger' ? 4 : button.theme === 'success' ? 3 : 1,
          label: button.label.slice(0, 80),
          custom_id: String(button.data ?? button.id).slice(0, 100),
        }
    if (button.row) {
      let row = rowMap.get(button.row)
      if (!row) {
        row = []
        rowMap.set(button.row, row)
        rows.push(row)
      }
      if (row.length < 5) row.push(component)
    } else {
      rows.push([component])
    }
  }
  return rows.slice(0, 5).map(components => ({ type: 1, components }))
}

function createDiscordMarkdownMode() {
  const elements = new ElementRegistry()
    .register('text', el => String(el.attrs.content ?? ''))
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')
    .register('b', (el, ctx) => wrapInline(ctx.render(el.children), '**', '**'))
    .register('i', (el, ctx) => wrapInline(ctx.render(el.children), '*', '*'))
    .register('s', (el, ctx) => wrapInline(ctx.render(el.children), '~~', '~~'))
    .register('spoiler', (el, ctx) => wrapInline(ctx.render(el.children), '||', '||'))
    .register('code', (el, ctx) => {
      const inner = ctx.text(el.children)
      return inner.includes('`') ? `\`\` ${inner} \`\`` : `\`${inner}\``
    })
    .register('h1', (el, ctx) => block(ctx.render(el.children), text => `# ${text}`))
    .register('h2', (el, ctx) => block(ctx.render(el.children), text => `## ${text}`))
    .register('h3', (el, ctx) => block(ctx.render(el.children), text => `### ${text}`))
    .register('ul', (el, ctx) => renderList(el, ctx))
    .register('ol', (el, ctx) => renderList(el, ctx))
    .register('li', (el, ctx) => {
      const prefix = typeof el.attrs.checked === 'boolean' ? (el.attrs.checked ? '☑ ' : '☐ ') : ''
      return prefix ? [prefix, ...ctx.render(el.children)] : ctx.render(el.children)
    }, { variants: ['checked', 'nested'] })
    .register('blockquote', (el, ctx) => {
      const inner = joinTextRuns(ctx.render(el.children))
      return inner ? [BLOCK, inner.split('\n').map(l => `> ${l}`).join('\n'), BLOCK] : []
    })
    .register('pre', (el, ctx) => renderFence(el, ctx), { variants: ['lang'] })
    .register('a', (el, ctx) => {
      const label = joinTextRuns(ctx.render(el.children)) || el.attrs.href
      return `[${label}](${el.attrs.href})`
    })
    .register('at', (el) => {
      if (el.attrs.type === 'all') return '@everyone'
      if (el.attrs.type === 'here') return '@here'
      if (el.attrs.type === 'role') return `<@&${el.attrs.id ?? ''}>`
      return `<@${el.attrs.id ?? ''}>`
    }, { variants: ['user', 'all', 'here', 'role'] })
    .register('channel', el => `<#${el.attrs.id ?? ''}>`)
    .register('img', mediaNode, { variants: ['inline'] })
    .register('audio', mediaNode)
    .register('video', mediaNode)
    .register('file', mediaNode)
    .register('button', (el, ctx) => buttonNode(el, ctx), { variants: ['action', 'link', 'theme', 'inline'] })
    .register('button-group', (el, ctx) => buttonGroupNodes(el, ctx))

  return defineMode()({
    id: 'markdown',
    elements,
    limits: {
      'limit.text.chars': TEXT_LIMIT,
      'limit.buttons.row': 5,
      'limit.buttons.rows': 5,
      'limit.stream.interval': 1000,
    },
    assemble(nodes) {
      const { text, media, buttons } = flattenNodes(nodes)
      const chunks = text ? chunkMarkdown(text, TEXT_LIMIT, { unit: 'utf16' }) : []
      const drafts = chunks.map((chunk, index) => ({
        kind: 'message',
        content: chunk,
        ...(index === chunks.length - 1 && buttons.length > 0 ? { buttons } : {}),
      }))
      if (drafts.length === 0 && buttons.length > 0) {
        drafts.push({ kind: 'message', content: '', buttons })
      }
      for (const item of media) drafts.push({ kind: 'media', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'message', content: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'media') {
        const resolved = msg.resolved.get(msg.draft.ref)
        return {
          kind: 'multipart',
          content: msg.draft.alt || '',
          media: resolved,
          ...(ctx.index === 0 && ctx.quote ? { message_reference: { message_id: ctx.quote, fail_if_not_exists: false } } : {}),
        }
      }
      return {
        kind: 'message',
        content: msg.draft.content,
        components: buildDiscordComponents(msg.draft.buttons),
        ...(ctx.index === 0 && ctx.quote ? { message_reference: { message_id: ctx.quote, fail_if_not_exists: false } } : {}),
      }
    },
  })
}

function createDiscordTextMode() {
  const elements = new ElementRegistry()
    .register('text', el => String(el.attrs.content ?? ''))
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')
    .register('img', mediaNode, { variants: ['inline'] })
    .register('audio', mediaNode)
    .register('video', mediaNode)
    .register('file', mediaNode)

  return defineMode()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': TEXT_LIMIT, 'limit.stream.interval': 1000 },
    assemble(nodes) {
      const { text, media } = flattenNodes(nodes)
      const drafts = text ? chunkMarkdown(text, TEXT_LIMIT, { unit: 'utf16' }).map(content => ({ kind: 'message', content })) : []
      for (const item of media) drafts.push({ kind: 'media', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'message', content: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'media') {
        return { kind: 'multipart', content: msg.draft.alt || '', media: msg.resolved.get(msg.draft.ref) }
      }
      return {
        kind: 'message',
        content: msg.draft.content,
        components: [],
        ...(ctx.index === 0 && ctx.quote ? { message_reference: { message_id: ctx.quote, fail_if_not_exists: false } } : {}),
      }
    },
  })
}

export class DiscordAdapter extends Adapter {
  static Config = DiscordConfig
  static inject = ['satori']

  modeOrder = ['markdown', 'text']

  constructor(ctx, config = {}) {
    const resolved = DiscordConfig(config)
    const appId = deriveAppId(resolved)
    super(ctx, resolved, { id: `discord:${appId}`, platform: 'discord', adapter: 'discord' })
    this.token = String(resolved.token).trim()
    this.apiBase = apiBaseOf(resolved)
    this.gatewayDefault = wsBaseOf(resolved)
    this.fetchImpl = resolveFetch(resolved)
    this.wsEnv = { WebSocket: resolved.WebSocket, config: resolved }
    this.stopping = new AbortController()
    this.stopped = false
    this.socket = undefined
    this.heartbeatTimer = undefined
    this.helloTimer = undefined
    this.reconnectTimer = undefined
    this.pendingDrop = undefined
    this.socketAttempts = new WeakMap()
    this.heartbeatAcked = true
    this.sequence = undefined
    this.sessionId = undefined
    this.resumeUrl = undefined
    this.gatewayUrl = undefined
    this.generation = 0
    this.reconnectAttempt = 0
    this.channelTitles = new Map()
    this.inboundQueue = Promise.resolve()
    this._modes = undefined
    this._driver = undefined
  }

  get modes() {
    return (this._modes ??= { markdown: createDiscordMarkdownMode(), text: createDiscordTextMode() })
  }

  resourceScope() {
    return this.id
  }

  async upload(ref, _scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const data = Buffer.isBuffer(fetched.data) ? fetched.data : Buffer.from(fetched.data)
    if (data.byteLength === 0) {
      throw new PlatformError('invalid', 'discord: empty media resource', { published: 'no' })
    }
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 16)
    return {
      key: `discord:${ref.kind}:${digest}`,
      extra: {
        data,
        mime: ref.meta?.mime ?? fetched.mime ?? (ref.kind === 'image' ? 'image/png' : 'application/octet-stream'),
        name: ref.meta?.name ?? fetched.name ?? `${ref.kind}.bin`,
        kind: ref.kind,
      },
    }
  }

  idempotentSend(_target, ctx) {
    return ctx.options?.idempotencyKey !== undefined
  }

  async rest(path, options = {}) {
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : options.background
        ? AbortSignal.any([this.stopping.signal, timeout])
        : timeout
    const response = await this.fetchImpl(`${this.apiBase}${path}`, {
      method: options.method ?? 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bot ${this.token}` },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal,
    })
    if (response.status === 204) {
      await discardBody(response)
      return {}
    }
    const body = await response.json().catch((error) => {
      if (response.ok && (error?.name === 'AbortError' || error?.name === 'TimeoutError')) throw error
      return {}
    })
    if (!response.ok) throw discordErrorOf(body, response.status, response.headers)
    return body
  }

  async sendPayload(payload, target, ctx) {
    if (payload.kind === 'multipart') {
      const extra = payload.media?.extra ?? {}
      const bytes = Buffer.isBuffer(extra.data) ? extra.data : Buffer.from(extra.data ?? [])
      const form = new FormData()
      form.append('payload_json', JSON.stringify({
        content: payload.content ?? '',
        ...(payload.message_reference ? { message_reference: payload.message_reference } : {}),
      }))
      form.append('files[0]', new Blob([bytes], { type: extra.mime || 'application/octet-stream' }), extra.name || 'file.bin')
      const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
      let response
      try {
        response = await this.fetchImpl(`${this.apiBase}/channels/${target.chat.id}/messages`, {
          method: 'POST',
          headers: { authorization: `Bot ${this.token}` },
          body: form,
          signal: ctx.options?.signal ? AbortSignal.any([ctx.options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw Object.assign(new Error('Discord did not answer the upload in time'), { unknown: true, cause: error })
        }
        throw error
      }
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw discordErrorOf(body, response.status, response.headers)
      return { id: String(body?.id ?? ''), kind: 'multipart', time: this.now(), raw: body }
    }
    try {
      const sent = await this.rest(`/channels/${target.chat.id}/messages`, {
        body: {
          content: payload.content,
          components: payload.components ?? [],
          ...(payload.message_reference ? { message_reference: payload.message_reference } : {}),
        },
        signal: ctx.options?.signal,
      })
      return { id: String(sent?.id ?? ''), kind: 'message', time: this.now(), raw: sent }
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw Object.assign(new Error('Discord did not answer in time'), { unknown: true, cause: error })
      }
      throw error
    }
  }

  async editPayload(part, payload, handle, signal) {
    if (payload.kind !== 'message') {
      throw new PlatformError('invalid', 'discord: multipart payloads cannot be edited in place', { published: 'no' })
    }
    await this.rest(`/channels/${handle.target.chat.id}/messages/${part.id}`, {
      method: 'PATCH',
      body: { content: payload.content, components: payload.components ?? [] },
      signal,
    })
  }

  async deletePart(part, handle) {
    await this.rest(`/channels/${handle.target.chat.id}/messages/${part.id}`, { method: 'DELETE' })
  }

  streamDriver(mode) {
    if (mode !== 'markdown' && mode !== 'text') return undefined
    return (this._driver ??= createEditDriver(this, { state: () => ({ kind: mode }) }))
  }

  classify(error) {
    return classifyCommonError(error)
  }

  async channelTitle(id) {
    if (!id) return ''
    const known = this.channelTitles.get(id)
    if (known) return known
    const pending = this.rest(`/channels/${id}`, { method: 'GET', background: true }).then((ch) => {
      const name = typeof ch?.name === 'string' ? ch.name : ''
      if (!name && this.channelTitles.get(id) === pending) this.channelTitles.delete(id)
      return name
    }, () => {
      if (this.channelTitles.get(id) === pending) this.channelTitles.delete(id)
      return ''
    })
    this.channelTitles.set(id, pending)
    if (this.channelTitles.size > CHANNEL_TITLES_MAX) {
      this.channelTitles.delete(this.channelTitles.keys().next().value)
    }
    return pending
  }

  async decodeMessageEvent(data) {
    if (!data || data.author?.bot === true) return []
    const direct = data.guild_id === undefined
    const mentioned = !direct && (data.mentions ?? []).some(u => String(u.id) === this.selfId)
    const channelId = String(data.channel_id ?? '')
    const title = direct
      ? String(data.author?.username ?? '')
      : String(data.channel?.name ?? '') || await this.channelTitle(channelId)
    const chatRef = { id: channelId, type: direct ? 'direct' : 'group', ...(title ? { name: title } : {}) }
    let text = String(data.content ?? '')
    if (mentioned && this.selfId) {
      text = text.replaceAll(`<@${this.selfId}>`, '').replaceAll(`<@!${this.selfId}>`, '').trim()
    }
    const children = []
    if (text) children.push(h('p', text))
    for (const item of data.attachments ?? []) {
      const mime = String(item.content_type ?? '')
      const tag = mime.startsWith('image/') ? 'img' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'file'
      children.push(h(tag, { src: item.url, ...(item.filename ? { name: item.filename } : {}), ...(mime ? { mime } : {}) }))
    }
    if (children.length === 0) children.push(h('p', '[empty]'))
    const time = data.timestamp ? Date.parse(data.timestamp) || this.now() : this.now()
    const inbound = {
      id: String(data.id ?? ''),
      chat: chatRef,
      sender: { id: String(data.author?.id ?? ''), name: String(data.author?.username ?? '') },
      content: normalize(children),
      ...(data.message_reference?.message_id ? { quote: { id: String(data.message_reference.message_id) } } : {}),
      mentions: {
        self: mentioned,
        all: data.mention_everyone === true,
        users: (data.mentions ?? []).map(u => ({ id: String(u.id), ...(u.username ? { name: u.username } : {}) })),
      },
      time,
      referrer: { channelId, messageId: String(data.id ?? '') },
      raw: data,
    }
    return [this.session({ type: 'message', id: inbound.id, timestamp: time, message: inbound, referrer: inbound.referrer, raw: data })]
  }

  async decodeInteractionEvent(data) {
    if (data?.type !== 3) return []
    const channelId = String(data.channel_id ?? data.channel?.id ?? '')
    const group = data.guild_id !== undefined
    const title = group ? (String(data.channel?.name ?? '') || await this.channelTitle(channelId)) : ''
    const chatRef = { id: channelId, type: group ? 'group' : 'direct', ...(title ? { name: title } : {}) }
    const from = data.user ?? data.member?.user ?? {}
    const customId = String(data.data?.custom_id ?? '')
    const button = {
      id: customId,
      data: customId,
      bot: this,
      user: { id: String(from.id ?? ''), name: String(from.username ?? '') },
      chat: chatRef,
      ...(data.message?.id ? { message: { id: String(data.message.id), chat: chatRef } } : {}),
      referrer: { interactionId: data.id, token: data.token },
      time: this.now(),
    }
    return [this.session({ type: 'interaction/button', id: String(data.id ?? ''), timestamp: button.time, button, referrer: button.referrer, raw: data })]
  }

  enqueueInbound(work) {
    const run = this.inboundQueue.then(work)
    this.inboundQueue = run.catch(() => {})
    return run
  }

  async fetchAttachmentBytes(url, asImage) {
    const limit = asImage ? IMAGE_LIMIT : FILE_LIMIT
    const response = await this.fetchImpl(url, { signal: mediaSignal(this.stopping.signal) })
    if (!response.ok) {
      await discardBody(response)
      return undefined
    }
    const got = await readCappedBytes(response, limit)
    return got.overLimit || !got.bytes?.length ? undefined : got.bytes
  }

  async connect() {
    this.stopped = false
    if (this.stopping.signal.aborted) this.stopping = new AbortController()
    if (this.config.connectSocket === false) {
      this.online()
      return
    }
    void this.startGateway()
  }

  async startGateway() {
    try {
      const gw = await this.rest('/gateway/bot', { method: 'GET', background: true })
      this.gatewayUrl = gatewaySocketUrl(gw?.url) ?? gatewaySocketUrl(this.gatewayDefault)
    } catch {
      this.gatewayUrl = gatewaySocketUrl(this.gatewayDefault)
    }
    if (this.stopped) return
    if (this.gatewayUrl === undefined) {
      this.offline(new Error('Discord gave no usable gateway URL'))
      return
    }
    void this.openSocket(false)
  }

  forgetDeadResume(target) {
    const attempt = this.socketAttempts.get(target)
    if (attempt?.resuming !== true || attempt.established === true) return
    if (this.resumeUrl === attempt.dialedUrl) this.resumeUrl = undefined
  }

  scheduleReconnect(gen) {
    if (this.stopped || this.generation !== gen) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped && this.generation === gen) void this.openSocket(this.sessionId !== undefined)
    }, retryDelay(this.reconnectAttempt++))
    this.reconnectTimer.unref?.()
  }

  fatalClose(event) {
    this.pendingDrop = undefined
    this.generation += 1
    clearTimeout(this.heartbeatTimer)
    clearTimeout(this.helloTimer)
    clearTimeout(this.reconnectTimer)
    this.sessionId = undefined
    this.resumeUrl = undefined
    this.sequence = undefined
    const prev = this.socket
    this.socket = undefined
    closeOrTerminate(prev, 1000, 'fatal close')
    this.offline(new Error(`Discord closed the gateway (${event?.code}${event?.reason ? `: ${event.reason}` : ''})`))
  }

  dropSocket(gen, target, reason) {
    if (this.stopped || this.generation !== gen || this.socket !== target) return
    const nextGen = ++this.generation
    const attempt = this.reconnectAttempt++
    clearTimeout(this.heartbeatTimer)
    clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    clearTimeout(this.reconnectTimer)
    this.socket = undefined
    this.pendingDrop = { target, gen: nextGen, attempt }
    if (target.readyState === 1) closeOrTerminate(target, 4000, reason)
    else terminateSocket(target, 4000, reason)
    this.status = Status.RECONNECT
    if (typeof target.terminate !== 'function') {
      this.reconnectTimer = setTimeout(() => {
        if (!this.stopped && this.generation === nextGen) {
          this.forgetDeadResume(target)
          void this.openSocket(this.sessionId !== undefined)
        }
      }, CLOSE_GRACE_MS + retryDelay(attempt))
      this.reconnectTimer.unref?.()
    }
  }

  sendGateway(gen, target, packet) {
    if (this.stopped || this.generation !== gen || this.socket !== target) return false
    if (target?.readyState !== 1) {
      this.dropSocket(gen, target, 'Socket closing')
      return false
    }
    try {
      target.send(JSON.stringify(packet))
      return true
    } catch {
      this.dropSocket(gen, target, 'Send failed')
      return false
    }
  }

  scheduleHeartbeat(interval, gen, next) {
    clearTimeout(this.heartbeatTimer)
    this.heartbeatAcked = true
    const beat = () => {
      if (this.stopped || this.generation !== gen || this.socket !== next) return
      if (next.readyState !== 1) { this.dropSocket(gen, next, 'Socket closing'); return }
      if (!this.heartbeatAcked) { this.dropSocket(gen, next, 'Heartbeat lost'); return }
      this.heartbeatAcked = false
      if (!this.sendGateway(gen, next, { op: 1, d: this.sequence ?? null })) return
      if (this.stopped || this.generation !== gen || this.socket !== next) return
      this.heartbeatTimer = setTimeout(beat, interval)
      this.heartbeatTimer.unref?.()
    }
    this.heartbeatTimer = setTimeout(beat, interval * Math.random())
    this.heartbeatTimer.unref?.()
  }

  async openSocket(resume) {
    if (this.stopped) return
    const gen = ++this.generation
    clearTimeout(this.heartbeatTimer)
    clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    clearTimeout(this.reconnectTimer)
    this.pendingDrop = undefined
    const previous = this.socket
    this.socket = undefined
    closeOrTerminate(previous, 1000, 'replaced')
    const resuming = resume === true && this.resumeUrl !== undefined
    const url = resuming ? this.resumeUrl : this.gatewayUrl
    let next
    try {
      const Socket = await socketClass(this.wsEnv)
      if (this.stopped || this.generation !== gen) return
      next = new Socket(url)
      this.socket = next
      this.socketAttempts.set(next, { resuming, dialedUrl: url, sessionAtDial: this.sessionId, established: false })
      boundPeerClose(next)
    } catch {
      if (this.stopped || this.generation !== gen) return
      if (resuming) this.resumeUrl = undefined
      this.status = Status.RECONNECT
      this.scheduleReconnect(gen)
      return
    }
    next.addEventListener('message', (event) => {
      if (this.stopped || this.generation !== gen || this.socket !== next) return
      let packet
      try { packet = JSON.parse(String(event.data)) } catch { return }
      if (Number.isSafeInteger(packet.s)) this.sequence = packet.s
      if (packet.op === 10) {
        clearTimeout(this.helloTimer)
        this.helloTimer = undefined
        this.sendGateway(gen, next, resume && this.sessionId
          ? { op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.sequence ?? null } }
          : { op: 2, d: { token: this.token, intents: this.config.intents ?? INTENTS, properties: { os: process.platform, browser: 'dk-dsh-im-adapters', device: 'dk-dsh-im-adapters' } } })
        if (!this.stopped && this.generation === gen && this.socket === next) {
          this.scheduleHeartbeat(Number(packet.d?.heartbeat_interval) || 40_000, gen, next)
        }
        return
      }
      if (packet.op === 11) { this.heartbeatAcked = true; return }
      if (packet.op === 1) { this.sendGateway(gen, next, { op: 1, d: this.sequence ?? null }); return }
      if (packet.op === 7) { this.dropSocket(gen, next, 'Reconnect requested'); return }
      if (packet.op === 9) {
        if (packet.d !== true) { this.sessionId = undefined; this.resumeUrl = undefined; this.sequence = undefined }
        this.dropSocket(gen, next, 'Invalid session')
        return
      }
      if (packet.op !== 0) return
      if (packet.t === 'READY') {
        this.reconnectAttempt = 0
        const attempt = this.socketAttempts.get(next)
        if (attempt) attempt.established = true
        this.sessionId = packet.d?.session_id
        this.resumeUrl = gatewaySocketUrl(packet.d?.resume_gateway_url)
        this.selfId = String(packet.d?.user?.id ?? this.selfId)
        const name = String(packet.d?.user?.username ?? '')
        this.user = { id: this.selfId, ...(name ? { name: `@${name}` } : {}), isBot: true }
        this.online()
      } else if (packet.t === 'RESUMED') {
        this.reconnectAttempt = 0
        const attempt = this.socketAttempts.get(next)
        if (attempt) attempt.established = true
        this.online()
      } else if (packet.t === 'MESSAGE_CREATE') {
        void this.enqueueInbound(async () => {
          for (const session of await this.decodeMessageEvent(packet.d)) await this.receive(session)
        }).catch(() => {})
      } else if (packet.t === 'INTERACTION_CREATE') {
        if (packet.d?.type === 3 && packet.d.id !== undefined && packet.d.token !== undefined) {
          void this.rest(`/interactions/${packet.d.id}/${packet.d.token}/callback`, { body: { type: 6 }, background: true }).catch(() => {})
        }
        void this.enqueueInbound(async () => {
          for (const session of await this.decodeInteractionEvent(packet.d)) await this.receive(session)
        }).catch(() => {})
      }
    })
    next.addEventListener('close', (event) => {
      if (this.socket !== next) {
        if (this.stopped) return
        if (FATAL_CLOSE_CODES.has(event?.code)) { this.fatalClose(event); return }
        if (NON_RESUMABLE_CLOSE_CODES.has(event?.code) && this.pendingDrop?.target === next) {
          this.sessionId = undefined; this.resumeUrl = undefined; this.sequence = undefined
        }
        if (this.pendingDrop?.target === next) {
          const { gen: dGen, attempt } = this.pendingDrop
          this.pendingDrop = undefined
          this.forgetDeadResume(next)
          clearTimeout(this.reconnectTimer)
          this.reconnectTimer = setTimeout(() => {
            if (!this.stopped && this.generation === dGen) void this.openSocket(this.sessionId !== undefined)
          }, retryDelay(attempt))
          this.reconnectTimer.unref?.()
        }
        return
      }
      if (this.stopped || this.generation !== gen) return
      const nextGen = ++this.generation
      clearTimeout(this.heartbeatTimer)
      clearTimeout(this.helloTimer)
      this.helloTimer = undefined
      clearTimeout(this.reconnectTimer)
      this.socket = undefined
      if (FATAL_CLOSE_CODES.has(event?.code)) { this.fatalClose(event); return }
      this.forgetDeadResume(next)
      if (NON_RESUMABLE_CLOSE_CODES.has(event?.code)) {
        this.sessionId = undefined; this.resumeUrl = undefined; this.sequence = undefined
      }
      this.status = Status.RECONNECT
      this.scheduleReconnect(nextGen)
    })
    next.addEventListener('error', () => {})
    const socketTimeoutMs = Number(this.config.socketTimeoutMs) > 0 ? Number(this.config.socketTimeoutMs) : SOCKET_TIMEOUT
    clearTimeout(this.helloTimer)
    this.helloTimer = setTimeout(() => this.dropSocket(gen, next, 'Hello timed out'), socketTimeoutMs)
    this.helloTimer.unref?.()
  }

  async disconnect() {
    this.stopped = true
    this.stopping.abort()
    this.generation += 1
    clearTimeout(this.heartbeatTimer)
    clearTimeout(this.helloTimer)
    clearTimeout(this.reconnectTimer)
    this.pendingDrop = undefined
    this.channelTitles.clear()
    const prev = this.socket
    this.socket = undefined
    closeOrTerminate(prev, 1000, 'stop')
  }
}

export function createDiscordPlatform(deps = {}) {
  return {
    id: 'discord',
    options: DiscordOptions,
    adapter: DiscordAdapter,
    satoriId: appId => `discord:${appId}`,
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        token: secret,
        api: options.api,
        gateway: options.gateway,
        intents: options.intents,
        fetchTimeoutMs: options.fetchTimeoutMs,
        socketTimeoutMs: options.socketTimeoutMs,
        connectSocket: options.connectSocket,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.WebSocket ? { WebSocket: deps.WebSocket } : {}),
      }
    },
    async check(bot, options, secret, signal) {
      const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args))
      try {
        const res = await fetchImpl(`${apiBaseOf(options)}/users/@me`, {
          headers: { authorization: `Bot ${String(secret).trim()}` },
          signal,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok || json?.id === undefined || json?.bot !== true) {
          return {
            kind: 'incomplete',
            issues: [{ code: 'invalid_token', message: String(json?.message ?? `Discord rejected bot token (${res.status})`) }],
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

export const discordPlatform = createDiscordPlatform()
export { buildDiscordComponents, gatewaySocketUrl }
export default DiscordAdapter
