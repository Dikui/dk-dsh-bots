// Slack Socket Mode + Web API Satori Adapter & ImConnectorPlatform descriptor.
import { createHash } from 'node:crypto'
import {
  Adapter, createEditDriver, defineMode, ElementRegistry, h, normalize, PlatformError, Status, z,
} from '../core-bridge.js'
import { chunkMarkdown } from '../format.js'
import { classifyCommonError, parseRetryAfterMs, resolveFetch } from '../http-utils.js'
import {
  BLOCK, block, buttonGroupNodes, buttonNode, flattenNodes, joinTextRuns, mediaNode, renderFence, renderList, wrapInline,
} from '../mode-utils.js'
import { discardBody, fetchTimeoutOf, fetchWithDeadline, readJson } from '../transport/media.js'
import { retryDelay } from '../transport/retry.js'
import { closeOrTerminate, socketClass, terminateSocket } from '../transport/socket.js'

const API = 'https://slack.com/api/'
const TEXT_LIMIT = 4000
const SECTION_LIMIT = 3000
const CHANNEL_TITLES_MAX = 500
const SOCKET_TIMEOUT = 30_000
const FENCE = '```'

const TRANSIENT_CODES = new Set([
  'ratelimited', 'rate_limited', 'fatal_error', 'internal_error',
  'service_unavailable', 'request_timeout',
])

export const SlackOptions = z.object({
  api: z.string().default(API),
  appToken: z.string().default(''),
  fetchTimeoutMs: z.natural().default(30_000),
  socketTimeoutMs: z.natural().default(SOCKET_TIMEOUT),
  connectSocket: z.boolean().default(true),
})

export const SlackConfig = z.object({
  appId: z.string().default(''),
  appToken: z.string().default(''),
  botToken: z.string().required(),
  api: z.string().default(API),
  fetchTimeoutMs: z.natural().default(30_000),
  socketTimeoutMs: z.natural().default(SOCKET_TIMEOUT),
  connectSocket: z.boolean().default(true),
  fetch: z.any(),
  WebSocket: z.any(),
})

const apiBaseOf = config => `${String(config?.api ?? API).replace(/\/+$/, '')}/`

const deriveAppId = (config) => {
  if (typeof config?.appId === 'string' && config.appId.trim() !== '') return config.appId.trim()
  return createHash('sha256').update(String(config?.botToken ?? 'slack')).digest('hex').slice(0, 12)
}

export function resolveSlackTokens(options = {}, secret = '') {
  const rawSecret = String(secret ?? '').trim()
  let appToken = String(options.appToken ?? '').trim()
  let botToken = rawSecret
  if (rawSecret.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawSecret)
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.botToken === 'string') botToken = parsed.botToken.trim()
        if (typeof parsed.appToken === 'string') appToken = parsed.appToken.trim()
      }
    } catch {}
  }
  return { appToken, botToken }
}

const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff

export function clipSlackText(text, limit = TEXT_LIMIT) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  const at = isHighSurrogate(value.charCodeAt(limit - 1)) ? limit - 1 : limit
  return value.slice(0, at)
}

function cutAt(text, limit) {
  const newline = text.lastIndexOf('\n', limit)
  let at = newline > limit / 2 ? newline : limit
  if (at > 1 && isHighSurrogate(text.charCodeAt(at - 1))) at -= 1
  return at
}

function fenceAt(text, at) {
  let open = null
  for (const line of text.slice(0, at).split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith(FENCE)) continue
    if (trimmed.slice(FENCE.length).includes(FENCE)) continue
    open = open === null ? trimmed.trim() : null
  }
  return open
}

export function sectionsOf(text) {
  const parts = []
  let rest = String(text ?? '')
  const closingMarker = `\n${FENCE}`
  while (rest.length > SECTION_LIMIT) {
    let at = cutAt(rest, SECTION_LIMIT)
    let fence = fenceAt(rest, at)
    for (let pass = 0; pass < 3 && fence !== null; pass += 1) {
      if (fence.length + 1 + closingMarker.length >= SECTION_LIMIT) {
        fence = null
        at = cutAt(rest, SECTION_LIMIT)
        break
      }
      const budget = SECTION_LIMIT - closingMarker.length
      if (at <= budget) break
      at = cutAt(rest, budget)
      fence = fenceAt(rest, at)
    }
    if (fence !== null) fence = fenceAt(rest, at)
    const closing = fence === null || at + closingMarker.length > SECTION_LIMIT ? '' : closingMarker
    const reopen = fence === null ? null : (fence.length + 1 < at ? `${fence}\n` : `${FENCE}\n`)
    const opening = reopen !== null && reopen.length < at ? reopen : ''
    const piece = `${rest.slice(0, at).replace(/\n+$/, '')}${closing}`
    if (piece !== '') parts.push(piece)
    rest = `${opening}${rest.slice(at).replace(/^\n+/, '')}`
  }
  if (rest.trim() !== '' || parts.length === 0) parts.push(rest)
  return parts
}

function buildSlackBlocks(text, buttons = []) {
  const blocks = sectionsOf(String(text ?? '')).map(section => ({ type: 'section', text: { type: 'mrkdwn', text: section } }))
  if (buttons.length > 0) {
    blocks.push({
      type: 'actions',
      elements: buttons.slice(0, 5).map((button, index) => (
        button.buttonType === 'link'
          ? { type: 'button', action_id: `b${index}`, text: { type: 'plain_text', text: button.label.slice(0, 75) }, url: button.url }
          : { type: 'button', action_id: `b${index}`, text: { type: 'plain_text', text: button.label.slice(0, 75) }, value: String(button.data ?? button.id) }
      )),
    })
  }
  return blocks
}

const slackFailure = (reason, status, headers) => {
  const code = String(reason ?? '')
  const bare = /^HTTP (\d+)$/.exec(code)
  const http = Number.isFinite(status) ? status : (bare === null ? undefined : Number(bare[1]))
  const transient = TRANSIENT_CODES.has(code) || (http !== undefined && (http >= 500 || http === 429 || http === 408))
  const permanent = !transient && ((http !== undefined && http >= 400 && http < 500) || (bare === null && code !== ''))
  const error = new Error(`Slack answered ${code.replaceAll('_', ' ')}`)
  error.code = code || undefined
  error.permanent = permanent
  error.published = permanent ? 'no' : 'unknown'
  if (http !== undefined && http !== 408) error.status = http
  if (!permanent) {
    const retryAfterMs = parseRetryAfterMs(headers)
    if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  }
  return error
}

function createSlackMrkdwnMode() {
  const elements = new ElementRegistry()
    .register('text', el => String(el.attrs.content ?? ''))
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')
    .register('b', (el, ctx) => wrapInline(ctx.render(el.children), '*', '*'))
    .register('i', (el, ctx) => wrapInline(ctx.render(el.children), '_', '_'))
    .register('s', (el, ctx) => wrapInline(ctx.render(el.children), '~', '~'))
    .register('code', (el, ctx) => `\`${ctx.text(el.children)}\``)
    .register('h1', (el, ctx) => block(ctx.render(el.children), text => `*${text}*`))
    .register('h2', (el, ctx) => block(ctx.render(el.children), text => `*${text}*`))
    .register('h3', (el, ctx) => block(ctx.render(el.children), text => `*${text}*`))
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
      return `<${el.attrs.href}|${label}>`
    })
    .register('at', (el) => {
      if (el.attrs.type === 'all') return '<!channel>'
      if (el.attrs.type === 'here') return '<!here>'
      return `<@${el.attrs.id ?? ''}>`
    }, { variants: ['user', 'all', 'here'] })
    .register('channel', el => `<#${el.attrs.id ?? ''}>`)
    .register('img', mediaNode, { variants: ['inline'] })
    .register('audio', mediaNode)
    .register('video', mediaNode)
    .register('file', mediaNode)
    .register('button', (el, ctx) => buttonNode(el, ctx), { variants: ['action', 'link', 'theme', 'inline'] })
    .register('button-group', (el, ctx) => buttonGroupNodes(el, ctx))

  return defineMode()({
    id: 'mrkdwn',
    elements,
    limits: {
      'limit.text.chars': TEXT_LIMIT,
      'limit.buttons.row': 5,
      'limit.buttons.rows': 1,
      'limit.stream.interval': 1000,
    },
    assemble(nodes) {
      const { text, media, buttons } = flattenNodes(nodes)
      const chunks = text ? chunkMarkdown(text, TEXT_LIMIT) : []
      const drafts = chunks.map((chunk, index) => ({
        kind: 'message',
        text: chunk,
        ...(index === chunks.length - 1 && buttons.length > 0 ? { buttons } : {}),
      }))
      if (drafts.length === 0 && buttons.length > 0) {
        drafts.push({ kind: 'message', text: '', buttons })
      }
      for (const item of media) drafts.push({ kind: 'file', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'message', text: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'file') {
        const resolved = msg.resolved.get(msg.draft.ref)
        return {
          kind: 'file',
          file_id: resolved.extra?.fileId,
          media: resolved,
          title: msg.draft.alt || resolved?.extra?.title || 'file',
          channel_id: ctx.target.chat.id,
        }
      }
      const text = clipSlackText(msg.draft.text, TEXT_LIMIT)
      return {
        kind: 'message',
        text,
        blocks: buildSlackBlocks(text, msg.draft.buttons),
        ...(ctx.index === 0 && ctx.quote ? { thread_ts: ctx.quote } : {}),
      }
    },
  })
}

function createSlackTextMode() {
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
      const drafts = text ? chunkMarkdown(text, TEXT_LIMIT).map(part => ({ kind: 'message', text: part })) : []
      for (const item of media) drafts.push({ kind: 'file', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'message', text: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'file') {
        const resolved = msg.resolved.get(msg.draft.ref)
        return {
          kind: 'file',
          file_id: resolved.extra?.fileId,
          media: resolved,
          title: msg.draft.alt || resolved?.extra?.title || 'file',
          channel_id: ctx.target.chat.id,
        }
      }
      return {
        kind: 'message',
        text: clipSlackText(msg.draft.text, TEXT_LIMIT),
        ...(ctx.index === 0 && ctx.quote ? { thread_ts: ctx.quote } : {}),
      }
    },
  })
}

export class SlackAdapter extends Adapter {
  static Config = SlackConfig
  static inject = ['satori']

  modeOrder = ['mrkdwn', 'text']

  constructor(ctx, config = {}) {
    const resolved = SlackConfig(config)
    const appId = deriveAppId(resolved)
    super(ctx, resolved, { id: `slack:${appId}`, platform: 'slack', adapter: 'slack' })
    this.appToken = String(resolved.appToken ?? '').trim()
    this.botToken = String(resolved.botToken).trim()
    this.apiBase = apiBaseOf(resolved)
    this.fetchImpl = resolveFetch(resolved)
    this.wsEnv = { WebSocket: resolved.WebSocket, config: resolved }
    this.stopping = new AbortController()
    this.stopped = false
    this.socket = undefined
    this.generation = 0
    this.reconnectTimer = undefined
    this.helloTimer = undefined
    this.reconnectAttempt = 0
    this.channelTitles = new Map()
    this.inboundQueue = Promise.resolve()
    this._modes = undefined
    this._driver = undefined
  }

  get modes() {
    return (this._modes ??= { mrkdwn: createSlackMrkdwnMode(), text: createSlackTextMode() })
  }

  resourceScope(target) {
    return target.chat.id
  }

  async readSlackJson(response, signal, { unknownOnOkError } = {}) {
    let value
    try {
      ({ value } = await readJson(response, { allowInvalid: true, signal }))
    } catch (error) {
      if (!response.ok) {
        const failure = slackFailure(`HTTP ${response.status}`, response.status, response.headers)
        failure.cause = error
        throw failure
      }
      if (unknownOnOkError !== undefined) {
        throw Object.assign(new Error(unknownOnOkError), { unknown: true, cause: error })
      }
      throw error
    }
    return value && typeof value === 'object' ? value : {}
  }

  async api(method, params = {}, { encoding = 'post', signal, token = this.botToken } = {}) {
    const get = encoding === 'get'
    const url = `${this.apiBase}${method}${get ? `?${new URLSearchParams(params)}` : ''}`
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    return await fetchWithDeadline(this.fetchImpl, url, {
      method: get ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(get ? {} : { 'content-type': 'application/json; charset=utf-8' }),
      },
      ...(get ? {} : { body: JSON.stringify(params) }),
      ...(signal ? { signal } : {}),
    }, async (response, deadlineSignal) => {
      const body = await this.readSlackJson(response, deadlineSignal, {
        unknownOnOkError: method === 'chat.postMessage' ? 'Slack accepted HTTP request but did not finish response body' : undefined,
      })
      if (!response.ok || !body.ok) throw slackFailure(body.error ?? `HTTP ${response.status}`, response.status, response.headers)
      return body
    }, timeoutMs)
  }

  async upload(ref, _scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const bytes = Buffer.isBuffer(fetched.data) ? fetched.data : Buffer.from(fetched.data)
    if (bytes.byteLength === 0) {
      throw new PlatformError('invalid', 'slack: empty media resource', { published: 'no' })
    }
    const name = ref.meta?.name ?? fetched.name ?? `${ref.kind}.bin`
    const mime = ref.meta?.mime ?? fetched.mime ?? 'application/octet-stream'
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    return {
      key: `slack:${ref.kind}:${digest}`,
      extra: { data: bytes, digest, name, mime, title: ref.meta?.name ?? name, kind: ref.kind },
    }
  }

  async uploadExternalFile(media, signal) {
    const extra = media?.extra ?? {}
    if (extra.fileId) return extra.fileId
    this.uploadedFiles ??= new Map()
    if (extra.digest && this.uploadedFiles.has(extra.digest)) {
      return this.uploadedFiles.get(extra.digest)
    }

    const bytes = Buffer.isBuffer(extra.data) ? extra.data : Buffer.from(extra.data ?? [])
    const name = extra.name || 'file.bin'
    const mime = extra.mime || 'application/octet-stream'
    const timeoutMs = fetchTimeoutOf({ config: this.config }, 30_000)
    const { response: metaResp, body: meta } = await fetchWithDeadline(this.fetchImpl, `${this.apiBase}files.getUploadURLExternal`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.botToken}`,
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: new URLSearchParams({ filename: name, length: String(bytes.byteLength) }),
      signal,
    }, async (response, deadlineSignal) => ({
      response,
      body: await this.readSlackJson(response, deadlineSignal),
    }), timeoutMs)

    let uploadUrl
    try { uploadUrl = meta?.upload_url ? new URL(String(meta.upload_url)) : undefined } catch { uploadUrl = undefined }
    const customApiHost = (() => { try { return this.config.api ? new URL(String(this.config.api)).host : '' } catch { return '' } })()
    const trustedSlackHost = uploadUrl !== undefined && uploadUrl.username === '' && uploadUrl.password === ''
      && ((customApiHost !== '' && uploadUrl.host === customApiHost && (uploadUrl.protocol === 'http:' || uploadUrl.protocol === 'https:'))
        || (uploadUrl.protocol === 'https:' && (uploadUrl.port === '' || uploadUrl.port === '443')
          && /(^|\.)(slack\.com|slack-edge\.com|slack-files\.com)$/i.test(uploadUrl.hostname)))
    if (!metaResp.ok || !meta?.ok || !meta.file_id || !trustedSlackHost) {
      throw slackFailure(meta?.error ?? (!trustedSlackHost && meta?.ok ? 'untrusted_upload_url' : `HTTP ${metaResp.status}`), metaResp.status, metaResp.headers)
    }

    await fetchWithDeadline(this.fetchImpl, uploadUrl, {
      method: 'POST',
      headers: { 'content-type': mime },
      body: bytes,
      redirect: 'error',
      signal,
    }, async (upResp) => {
      try {
        if (!upResp.ok) throw slackFailure(`HTTP ${upResp.status}`, upResp.status, upResp.headers)
      } finally {
        await discardBody(upResp)
      }
    }, timeoutMs)

    const fileId = String(meta.file_id)
    if (extra.digest) {
      this.uploadedFiles.set(extra.digest, fileId)
      while (this.uploadedFiles.size > 128) {
        this.uploadedFiles.delete(this.uploadedFiles.keys().next().value)
      }
    }
    return fileId
  }

  idempotentSend(_target, ctx) {
    return ctx.options?.idempotencyKey !== undefined
  }

  async sendPayload(payload, target, ctx) {
    if (payload.kind === 'file') {
      const fileId = payload.file_id || await this.uploadExternalFile(payload.media, ctx?.options?.signal)
      const done = await this.api('files.completeUploadExternal', {
        files: [{ id: fileId, title: payload.title }],
        channel_id: payload.channel_id ?? target.chat.id,
      }, { signal: ctx?.options?.signal })
      return { id: String(fileId), kind: 'file', time: this.now(), raw: done }
    }
    const result = await this.api('chat.postMessage', {
      channel: target.chat.id,
      text: payload.text,
      ...(payload.blocks ? { blocks: payload.blocks } : {}),
      ...(payload.thread_ts ? { thread_ts: payload.thread_ts } : {}),
    }, { signal: ctx.options?.signal })
    return { id: String(result?.ts ?? ''), kind: 'message', time: this.now(), raw: result }
  }

  async editPayload(part, payload, handle, signal) {
    if (payload.kind !== 'message') {
      throw new PlatformError('invalid', 'slack: file payloads cannot be edited via chat.update', { published: 'no' })
    }
    await this.api('chat.update', {
      channel: handle.target.chat.id,
      ts: part.id,
      text: payload.text,
      ...(payload.blocks ? { blocks: payload.blocks } : {}),
    }, { signal })
  }

  async deletePart(part, handle) {
    await this.api('chat.delete', { channel: handle.target.chat.id, ts: part.id })
  }

  streamDriver(mode) {
    if (mode !== 'mrkdwn' && mode !== 'text') return undefined
    return (this._driver ??= createEditDriver(this, { state: () => ({ kind: mode }) }))
  }

  classify(error) {
    if (PlatformError.is(error)) return error
    const code = String(error?.code ?? '')
    if (code === 'invalid_auth' || code === 'not_authed' || code === 'token_revoked' || code === 'missing_scope') {
      return new PlatformError('permission', error.message, { code, published: 'no', cause: error })
    }
    if (code === 'channel_not_found' || code === 'message_not_found') {
      return new PlatformError('not-found', error.message, { code, published: 'no', cause: error })
    }
    return classifyCommonError(error)
  }

  async channelTitle(id) {
    if (!id) return ''
    const known = this.channelTitles.get(id)
    if (known) return known
    const pending = this.api('conversations.info', { channel: id }, { encoding: 'get', signal: this.stopping.signal }).then((info) => {
      const name = typeof info?.channel?.name === 'string' ? info.channel.name : ''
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

  async decodeEvent(event) {
    if (!event || event.bot_id !== undefined || (event.subtype !== undefined && event.subtype !== 'file_share')) return []
    const direct = event.type === 'message' && event.channel_type === 'im'
    const mentioned = event.type === 'app_mention'
    if (!direct && !mentioned) return []
    const key = String(event.channel ?? '')
    const title = direct || key.startsWith('D') ? '' : (await this.channelTitle(key)) || key
    const text = String(event.text ?? '').replaceAll(`<@${this.selfId}>`, '').trim()
    const children = []
    if (text) children.push(h('p', text))
    for (const file of event.files ?? []) {
      const mime = String(file.mimetype ?? '')
      const tag = mime.startsWith('image/') ? 'img' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'file'
      children.push(h(tag, { src: file.url_private, ...(file.name ? { name: file.name } : {}), ...(mime ? { mime } : {}) }))
    }
    if (children.length === 0) children.push(h('p', '[empty]'))
    const chatRef = { id: key, type: direct ? 'direct' : 'group', ...(title ? { name: title } : {}) }
    const time = event.ts ? Math.floor(Number(event.ts) * 1000) || this.now() : this.now()
    const inbound = {
      id: String(event.ts ?? ''),
      chat: chatRef,
      sender: { id: String(event.user ?? ''), name: String(event.user ?? '') },
      content: normalize(children),
      ...(event.thread_ts && event.thread_ts !== event.ts ? { quote: { id: String(event.thread_ts) } } : {}),
      mentions: { self: mentioned, all: false, users: [] },
      time,
      referrer: { channelId: key, ts: String(event.ts ?? '') },
      raw: event,
    }
    return [this.session({ type: 'message', id: inbound.id, timestamp: time, message: inbound, referrer: inbound.referrer, raw: event })]
  }

  async decodeInteractive(payload) {
    if (payload?.type !== 'block_actions') return []
    const action = payload.actions?.[0]
    if (!action) return []
    const key = String(payload.channel?.id ?? payload.container?.channel_id ?? '')
    const group = /^[CG]/.test(key)
    const named = typeof payload.channel?.name === 'string' ? payload.channel.name : ''
    const title = group ? (named !== '' ? named : (await this.channelTitle(key)) || key) : ''
    const chatRef = { id: key, type: group ? 'group' : 'direct', ...(title ? { name: title } : {}) }
    const data = String(action.value ?? action.action_id ?? '')
    const button = {
      id: data,
      data,
      bot: this,
      user: { id: String(payload.user?.id ?? ''), name: String(payload.user?.name ?? payload.user?.id ?? '') },
      chat: chatRef,
      ...(payload.message?.ts ? { message: { id: String(payload.message.ts), chat: chatRef } } : {}),
      referrer: { channelId: key, ts: payload.message?.ts },
      time: this.now(),
    }
    return [this.session({ type: 'interaction/button', id: String(action.action_id ?? data), timestamp: button.time, button, referrer: button.referrer, raw: payload })]
  }

  enqueueInbound(work) {
    const run = this.inboundQueue.then(work)
    this.inboundQueue = run.catch(() => {})
    return run
  }

  async connect() {
    this.stopped = false
    if (this.stopping.signal.aborted) this.stopping = new AbortController()
    if (this.config.connectSocket === false) {
      this.online()
      return
    }
    void this.startSocketMode()
  }

  async startSocketMode() {
    try {
      const me = await this.api('auth.test', {}, { signal: this.stopping.signal })
      this.selfId = String(me?.user_id ?? this.selfId)
      this.user = { id: this.selfId, ...(me?.user ? { name: `@${me.user}` } : {}), isBot: true }
    } catch { /* socket still connects */ }
    if (!this.stopped && this.appToken !== '') void this.openSocket()
    else if (!this.stopped) this.online()
  }

  scheduleReconnect(gen, error) {
    clearTimeout(this.reconnectTimer)
    const wait = typeof error?.retryAfterMs === 'number' && error.retryAfterMs > 0
      ? error.retryAfterMs
      : retryDelay(this.reconnectAttempt++)
    this.reconnectTimer = setTimeout(() => { if (!this.stopped && this.generation === gen) void this.openSocket() }, wait)
    this.reconnectTimer.unref?.()
  }

  helloTimedOut(gen, next) {
    if (this.stopped || this.generation !== gen || this.socket !== next) return
    this.generation += 1
    clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    const prev = this.socket
    this.socket = undefined
    terminateSocket(prev, 4001, 'hello timeout')
    this.status = Status.RECONNECT
    this.scheduleReconnect(this.generation)
  }

  async openSocket() {
    if (this.stopped) return
    const gen = ++this.generation
    const prev = this.socket
    this.socket = undefined
    terminateSocket(prev, 1000, 'replaced')
    clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    let url
    try {
      const body = await this.api('apps.connections.open', {}, { token: this.appToken, signal: this.stopping.signal })
      url = body.url
    } catch (error) {
      if (this.stopped || this.generation !== gen) return
      if (error?.retryAfterMs === undefined && error?.permanent) {
        this.offline(error)
        return
      }
      this.status = Status.RECONNECT
      this.scheduleReconnect(gen, error)
      return
    }
    if (this.stopped || this.generation !== gen) return
    let next
    try {
      const Socket = await socketClass(this.wsEnv)
      if (this.stopped || this.generation !== gen) return
      next = new Socket(url)
      this.socket = next
    } catch {
      if (this.stopped || this.generation !== gen) return
      this.status = Status.RECONNECT
      this.scheduleReconnect(gen)
      return
    }
    next.addEventListener('message', (event) => {
      if (this.stopped || this.generation !== gen) return
      let packet
      try { packet = JSON.parse(String(event.data)) } catch { return }
      if (packet.type === 'hello') {
        clearTimeout(this.helloTimer)
        this.helloTimer = undefined
        this.reconnectAttempt = 0
        this.online()
        return
      }
      if (packet.envelope_id !== undefined && next.readyState === 1) {
        try { next.send(JSON.stringify({ envelope_id: packet.envelope_id })) } catch {}
      }
      if (packet.type === 'disconnect') { closeOrTerminate(next, 4000, 'disconnect'); return }
      if (packet.type === 'events_api' && packet.payload?.type === 'event_callback') {
        void this.enqueueInbound(async () => {
          for (const session of await this.decodeEvent(packet.payload.event ?? {})) await this.receive(session)
        }).catch(() => {})
      } else if (packet.type === 'interactive') {
        void this.enqueueInbound(async () => {
          for (const session of await this.decodeInteractive(packet.payload ?? {})) await this.receive(session)
        }).catch(() => {})
      }
    })
    next.addEventListener('close', () => {
      if (this.stopped || this.generation !== gen || this.socket !== next) return
      clearTimeout(this.helloTimer)
      this.helloTimer = undefined
      this.status = Status.RECONNECT
      this.scheduleReconnect(gen)
    })
    next.addEventListener('error', () => {})
    const socketTimeoutMs = Number(this.config.socketTimeoutMs) > 0 ? Number(this.config.socketTimeoutMs) : SOCKET_TIMEOUT
    clearTimeout(this.helloTimer)
    this.helloTimer = setTimeout(() => this.helloTimedOut(gen, next), socketTimeoutMs)
    this.helloTimer.unref?.()
  }

  async disconnect() {
    this.stopped = true
    this.stopping.abort()
    this.generation += 1
    this.channelTitles.clear()
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.helloTimer)
    this.helloTimer = undefined
    const prev = this.socket
    this.socket = undefined
    terminateSocket(prev, 1000, 'stop')
  }
}

export function createSlackPlatform(deps = {}) {
  return {
    id: 'slack',
    options: SlackOptions,
    adapter: SlackAdapter,
    satoriId: appId => `slack:${appId}`,
    adapterConfig(bot, options, secret) {
      const { appToken, botToken } = resolveSlackTokens(options, secret)
      return {
        appId: bot.appId,
        appToken,
        botToken,
        api: options.api,
        fetchTimeoutMs: options.fetchTimeoutMs,
        socketTimeoutMs: options.socketTimeoutMs,
        connectSocket: options.connectSocket,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.WebSocket ? { WebSocket: deps.WebSocket } : {}),
      }
    },
    async check(bot, options, secret, signal) {
      const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args))
      const { botToken } = resolveSlackTokens(options, secret)
      try {
        const res = await fetchImpl(`${apiBaseOf(options)}auth.test`, {
          method: 'POST',
          headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json; charset=utf-8' },
          body: '{}',
          signal,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok || !json?.ok || json?.user_id === undefined) {
          return {
            kind: 'incomplete',
            issues: [{ code: 'invalid_token', message: String(json?.error ?? `Slack rejected bot token (${res.status})`) }],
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

export const slackPlatform = createSlackPlatform()
export default SlackAdapter
