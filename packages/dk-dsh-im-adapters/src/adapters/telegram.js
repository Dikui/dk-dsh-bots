// Telegram Bot API Satori Adapter & ImConnectorPlatform descriptor.
import { createHash } from 'node:crypto'
import {
  Adapter, createEditDriver, defineMode, ElementRegistry, h, normalize, PlatformError, Status, z,
} from '../core-bridge.js'
import { chunkMarkdown, chunkTelegram, escapeHtml } from '../format.js'
import { classifyCommonError, resolveFetch } from '../http-utils.js'
import {
  BLOCK, block, buttonGroupNodes, buttonNode, flattenNodes, joinTextRuns, mediaNode, renderList, verbatim, wrapInline,
} from '../mode-utils.js'
import { discardBody, FILE_LIMIT, IMAGE_LIMIT, readCappedBytes } from '../transport/media.js'
import { retryDelay, retryWait } from '../transport/retry.js'

const CLOUD_API = 'https://api.telegram.org'
const TEXT_LIMIT = 4096
const POLL_TIMEOUT_S = 50
const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024
const UPDATES = ['message', 'callback_query']

export const TelegramOptions = z.object({
  api: z.string().default(CLOUD_API),
  pollTimeout: z.natural().default(POLL_TIMEOUT_S),
  fetchTimeoutMs: z.natural().default(60_000),
  poll: z.boolean().default(true),
})

export const TelegramConfig = z.object({
  appId: z.string().default(''),
  token: z.string().required(),
  api: z.string().default(CLOUD_API),
  pollTimeout: z.natural().default(POLL_TIMEOUT_S),
  fetchTimeoutMs: z.natural().default(60_000),
  poll: z.boolean().default(true),
  fetch: z.any(),
  runtime: z.any(),
})

const apiBaseOf = (config) => String(config?.api ?? CLOUD_API).replace(/\/+$/, '')

const deriveAppId = (config) => {
  if (typeof config?.appId === 'string' && config.appId.trim() !== '') return config.appId.trim()
  const token = String(config?.token ?? '').trim()
  const prefix = token.split(':')[0]?.trim()
  if (prefix && /^\d+$/.test(prefix)) return prefix
  return createHash('sha256').update(token || 'telegram').digest('hex').slice(0, 12)
}

const senderNameOf = (from) => {
  const full = [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim()
  return from?.username ? `@${from.username}` : (full || String(from?.id ?? ''))
}

function splitHtmlTextChunks(html, plain, limit = TEXT_LIMIT) {
  if (html.length <= limit && plain.length <= limit) return [{ html, plain }]
  const plainChunks = chunkMarkdown(plain || html.replace(/<[^>]*>/g, ''), limit)
  if (plainChunks.length <= 1) return [{ html: html.slice(0, limit), plain: plain.slice(0, limit) }]
  // When splitting multi-part HTML exceeds limit, escape each plain chunk safely so tags never tear mid-entity.
  return plainChunks.map(part => ({ html: escapeHtml(part), plain: part }))
}

function buildInlineKeyboard(buttons = []) {
  if (!buttons.length) return undefined
  const rows = []
  const rowMap = new Map()
  for (const button of buttons) {
    const entry = button.buttonType === 'link'
      ? { text: button.label.slice(0, 64), url: button.url }
      : { text: button.label.slice(0, 64), callback_data: String(button.data ?? button.id).slice(0, 64) }
    if (button.row) {
      let bucket = rowMap.get(button.row)
      if (!bucket) {
        bucket = []
        rowMap.set(button.row, bucket)
        rows.push(bucket)
      }
      if (bucket.length < 8) bucket.push(entry)
    } else {
      rows.push([entry])
    }
  }
  return rows.length > 0 ? { inline_keyboard: rows.slice(0, 10) } : undefined
}

function createHtmlMode() {
  const renderFenceHtml = (el, ctx) => {
    const body = ctx.text(el.children).replace(/\n$/, '')
    const lang = String(el.attrs.lang ?? '').replace(/[^\w+#.-]/g, '')
    const open = lang ? `<pre><code class="language-${escapeHtml(lang)}">` : '<pre><code>'
    return [BLOCK, verbatim(`${open}${escapeHtml(body)}</code></pre>`), BLOCK]
  }
  const elements = new ElementRegistry()
    .register('text', el => escapeHtml(String(el.attrs.content ?? '')))
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')
    .register('b', (el, ctx) => wrapInline(ctx.render(el.children), '<b>', '</b>'))
    .register('i', (el, ctx) => wrapInline(ctx.render(el.children), '<i>', '</i>'))
    .register('u', (el, ctx) => wrapInline(ctx.render(el.children), '<u>', '</u>'))
    .register('s', (el, ctx) => wrapInline(ctx.render(el.children), '<s>', '</s>'))
    .register('spoiler', (el, ctx) => wrapInline(ctx.render(el.children), '<tg-spoiler>', '</tg-spoiler>'))
    .register('code', (el, ctx) => `<code>${escapeHtml(ctx.text(el.children))}</code>`)
    .register('pre', renderFenceHtml, { variants: ['lang'] })
    .register('blockquote', (el, ctx) => {
      const rendered = ctx.render(el.children)
      const inner = joinTextRuns(rendered)
      const objs = rendered.filter(node => typeof node === 'object' && node !== null && (node.kind === 'button' || node.kind === 'media'))
      return [...(inner ? [BLOCK, `<blockquote>${inner}</blockquote>`, BLOCK] : []), ...objs]
    })
    .register('a', (el, ctx) => {
      const rendered = ctx.render(el.children)
      const inner = joinTextRuns(rendered) || escapeHtml(el.attrs.href)
      const objs = rendered.filter(node => typeof node === 'object' && node !== null && (node.kind === 'button' || node.kind === 'media'))
      const anchor = `<a href="${escapeHtml(el.attrs.href)}">${inner}</a>`
      return objs.length > 0 ? [anchor, ...objs] : anchor
    })
    .register('ul', (el, ctx) => renderList(el, ctx))
    .register('ol', (el, ctx) => renderList(el, ctx))
    .register('li', (el, ctx) => {
      const prefix = typeof el.attrs.checked === 'boolean' ? (el.attrs.checked ? '☑ ' : '☐ ') : ''
      return prefix ? [prefix, ...ctx.render(el.children)] : ctx.render(el.children)
    }, { variants: ['checked', 'nested'] })
    .register('img', mediaNode, { variants: ['inline'] })
    .register('audio', mediaNode)
    .register('video', mediaNode)
    .register('file', mediaNode)
    .register('button', (el, ctx) => buttonNode(el, ctx), { variants: ['action', 'link', 'theme', 'inline'] })
    .register('button-group', (el, ctx) => buttonGroupNodes(el, ctx))

  return defineMode()({
    id: 'html',
    elements,
    limits: {
      'limit.text.chars': TEXT_LIMIT,
      'limit.buttons.row': 8,
      'limit.buttons.rows': 10,
      'limit.stream.interval': 1000,
    },
    assemble(nodes) {
      const { text: htmlText, media, buttons } = flattenNodes(nodes)
      const plain = htmlText.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
      const chunks = htmlText ? splitHtmlTextChunks(htmlText, plain, TEXT_LIMIT) : []
      const drafts = chunks.map((chunk, index) => ({
        kind: 'message',
        html: chunk.html,
        text: chunk.plain,
        ...(index === chunks.length - 1 && buttons.length > 0 ? { buttons } : {}),
      }))
      if (drafts.length === 0 && buttons.length > 0) {
        drafts.push({ kind: 'message', html: '', text: '', buttons })
      }
      for (const item of media) drafts.push({ kind: 'media', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'message', html: '', text: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'media') {
        const resolved = msg.resolved.get(msg.draft.ref)
        const mime = resolved?.extra?.mime ?? msg.draft.ref.meta?.mime ?? ''
        const method = msg.draft.tag === 'img'
          ? (mime === 'image/gif' ? 'sendAnimation' : 'sendPhoto')
          : msg.draft.tag === 'audio'
            ? 'sendAudio'
            : msg.draft.tag === 'video'
              ? 'sendVideo'
              : 'sendDocument'
        const field = method === 'sendPhoto' ? 'photo'
          : method === 'sendAnimation' ? 'animation'
            : method === 'sendAudio' ? 'audio'
              : method === 'sendVideo' ? 'video' : 'document'
        return {
          method,
          field,
          chat_id: ctx.target.chat.id,
          media: resolved,
          caption: msg.draft.alt || undefined,
          ...(ctx.index === 0 && ctx.quote ? { reply_parameters: { message_id: Number(ctx.quote) || ctx.quote } } : {}),
        }
      }
      const replyMarkup = buildInlineKeyboard(msg.draft.buttons)
      const text = msg.draft.html || msg.draft.text || ' '
      return {
        method: 'sendMessage',
        params: {
          chat_id: ctx.target.chat.id,
          text,
          parse_mode: 'HTML',
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          ...(ctx.index === 0 && ctx.quote ? { reply_parameters: { message_id: Number(ctx.quote) || ctx.quote } } : {}),
        },
        plainFallback: msg.draft.text || text.replace(/<[^>]*>/g, ''),
      }
    },
  })
}

function createPlainMode() {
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
      const drafts = text ? chunkMarkdown(text, TEXT_LIMIT).map(chunk => ({ kind: 'message', text: chunk })) : []
      for (const item of media) drafts.push({ kind: 'media', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'message', text: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'media') {
        const resolved = msg.resolved.get(msg.draft.ref)
        return {
          method: msg.draft.tag === 'img' ? 'sendPhoto' : 'sendDocument',
          field: msg.draft.tag === 'img' ? 'photo' : 'document',
          chat_id: ctx.target.chat.id,
          media: resolved,
          caption: msg.draft.alt || undefined,
        }
      }
      return {
        method: 'sendMessage',
        params: {
          chat_id: ctx.target.chat.id,
          text: msg.draft.text,
          ...(ctx.index === 0 && ctx.quote ? { reply_parameters: { message_id: Number(ctx.quote) || ctx.quote } } : {}),
        },
        plainFallback: msg.draft.text,
      }
    },
  })
}

export class TelegramAdapter extends Adapter {
  static Config = TelegramConfig
  static inject = ['satori']

  readonlyModeOrder = ['html', 'text']
  modeOrder = ['html', 'text']

  constructor(ctx, config = {}) {
    const resolved = TelegramConfig(config)
    const appId = deriveAppId(resolved)
    super(ctx, resolved, { id: `telegram:${appId}`, platform: 'telegram', adapter: 'telegram' })
    this.token = String(resolved.token).trim()
    this.apiBase = apiBaseOf(resolved)
    this.isCloudApi = this.apiBase === CLOUD_API
    this.fetchImpl = resolveFetch(resolved)
    this.inFlight = new Set()
    this.stopped = false
    this.runtimeState = resolved.runtime ?? { offset: 0 }
    this._modes = undefined
    this._driver = undefined
    this.selfName = ''

    this.defineInternalRoute('/files/:fileId', async (request) => {
      const file = await this.callApi('getFile', { file_id: request.params.fileId }, { signal: request.signal })
      if (!file?.file_path) return new Response(null, { status: 404 })
      const bytes = await this.downloadFile(file.file_path, { signal: request.signal })
      return new Response(bytes, { status: 200 })
    })
  }

  get modes() {
    return (this._modes ??= { html: createHtmlMode(), text: createPlainMode() })
  }

  resourceScope() {
    return this.id
  }

  async upload(ref, _scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const data = Buffer.isBuffer(fetched.data) ? fetched.data : Buffer.from(fetched.data)
    if (data.byteLength === 0) {
      throw new PlatformError('invalid', 'telegram: empty media resource', { published: 'no' })
    }
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 16)
    return {
      key: `tg:${ref.kind}:${digest}`,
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

  async sendPayload(payload, target) {
    if (payload.method === 'sendMessage') {
      try {
        const sent = await this.callApi('sendMessage', payload.params)
        return { id: String(sent?.message_id ?? ''), kind: 'sendMessage', time: this.now(), raw: sent }
      } catch (error) {
        if (payload.plainFallback && /can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
          const { parse_mode: _dropped, ...rest } = payload.params
          const sent = await this.callApi('sendMessage', { ...rest, text: payload.plainFallback })
          return { id: String(sent?.message_id ?? ''), kind: 'sendMessage', time: this.now(), raw: sent }
        }
        throw error
      }
    }
    const uploadMethod = async (method, field) => {
      const extra = payload.media?.extra ?? {}
      const bytes = Buffer.isBuffer(extra.data) ? extra.data : Buffer.from(extra.data ?? [])
      const form = new FormData()
      form.append('chat_id', String(payload.chat_id ?? target.chat.id))
      if (payload.caption) form.append('caption', payload.caption)
      form.append(field, new Blob([bytes], { type: extra.mime || 'image/png' }), extra.name || 'file.bin')
      const res = await this.postForm(method, form)
      return { id: String(res?.message_id ?? ''), kind: method, time: this.now(), raw: res }
    }
    try {
      return await uploadMethod(payload.method, payload.field)
    } catch (error) {
      if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_SAVE_FILE_INVALID/i.test(String(error?.message ?? ''))) {
        return await uploadMethod('sendDocument', 'document')
      }
      throw error
    }
  }

  async editPayload(part, payload, handle, signal) {
    if (payload.method !== 'sendMessage') {
      throw new PlatformError('invalid', 'telegram: only text/html messages support editPayload', { published: 'no' })
    }
    const params = {
      chat_id: handle.target.chat.id,
      message_id: Number(part.id) || part.id,
      text: payload.params.text,
      ...(payload.params.parse_mode ? { parse_mode: payload.params.parse_mode } : {}),
      ...(payload.params.reply_markup ? { reply_markup: payload.params.reply_markup } : {}),
    }
    try {
      await this.callApi('editMessageText', params, { signal })
    } catch (error) {
      if (payload.plainFallback && /can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
        const { parse_mode: _dropped, ...rest } = params
        await this.callApi('editMessageText', { ...rest, text: payload.plainFallback }, { signal })
        return
      }
      throw error
    }
  }

  async deletePart(part, handle) {
    await this.callApi('deleteMessage', {
      chat_id: handle.target.chat.id,
      message_id: Number(part.id) || part.id,
    })
  }

  streamDriver(mode) {
    if (mode !== 'html' && mode !== 'text') return undefined
    return (this._driver ??= createEditDriver(this, { state: () => ({ kind: mode }) }))
  }

  classify(error) {
    return classifyCommonError(error)
  }

  async callApi(method, params = {}, { timeout = 30_000, signal: outerSignal } = {}) {
    const abort = new AbortController()
    this.inFlight.add(abort)
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true, published: 'no' })
    if (this.stopped) abort.abort(stoppedError())
    const timer = setTimeout(() => abort.abort(new DOMException('Telegram did not answer in time', 'TimeoutError')), timeout)
    timer.unref?.()
    const signal = outerSignal ? AbortSignal.any([outerSignal, abort.signal]) : abort.signal
    try {
      const response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal,
      })
      const body = await response.json().catch(() => ({}))
      if (!body.ok) {
        const err = new Error(String(body.description ?? `Telegram answered ${response.status}`))
        err.status = body.error_code ?? response.status
        if (body.parameters?.retry_after !== undefined) err.retryAfter = Number(body.parameters.retry_after)
        err.permanent = err.status >= 400 && err.status < 500 && err.status !== 429
        err.published = 'no'
        throw err
      }
      return body.result
    } catch (error) {
      if (this.stopped) throw stoppedError()
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw Object.assign(new Error('Telegram did not answer in time'), { unknown: true, cause: error })
      }
      throw error
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(abort)
    }
  }

  async postForm(method, form, timeout = 30_000) {
    const abort = new AbortController()
    this.inFlight.add(abort)
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true, published: 'no' })
    if (this.stopped) abort.abort(stoppedError())
    const timer = setTimeout(() => abort.abort(new DOMException('Telegram did not answer in time', 'TimeoutError')), timeout)
    timer.unref?.()
    try {
      const response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: 'POST',
        body: form,
        signal: abort.signal,
      })
      const body = await response.json().catch(() => ({}))
      if (!body.ok) {
        const err = new Error(String(body.description ?? `Telegram answered ${response.status}`))
        err.status = body.error_code ?? response.status
        if (body.parameters?.retry_after !== undefined) err.retryAfter = Number(body.parameters.retry_after)
        err.permanent = err.status >= 400 && err.status < 500 && err.status !== 429
        err.published = 'no'
        throw err
      }
      return body.result
    } catch (error) {
      if (this.stopped) throw stoppedError()
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw Object.assign(new Error('Telegram did not answer in time'), { unknown: true, cause: error })
      }
      throw error
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(abort)
    }
  }

  async downloadFile(filePath, { timeout = 60_000, limit = FILE_LIMIT, signal: outerSignal } = {}) {
    const abort = new AbortController()
    this.inFlight.add(abort)
    const timer = setTimeout(() => abort.abort(new DOMException('Telegram download timed out', 'TimeoutError')), timeout)
    timer.unref?.()
    const signal = outerSignal ? AbortSignal.any([outerSignal, abort.signal]) : abort.signal
    try {
      const response = await this.fetchImpl(`${this.apiBase}/file/bot${this.token}/${filePath}`, { signal })
      if (!response.ok) {
        await discardBody(response)
        throw Object.assign(new Error(`Telegram answered ${response.status}`), {
          status: response.status,
          permanent: response.status >= 400 && response.status < 500 && response.status !== 429,
        })
      }
      const got = await readCappedBytes(response, limit)
      if (got.overLimit || got.bytes === undefined) {
        throw Object.assign(new Error(`exceeds ${Math.round(limit / (1024 * 1024))} MB download limit`), { permanent: true })
      }
      return got.bytes
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(abort)
    }
  }

  stripMention(text) {
    if (this.selfName === '') return text
    const field = /(?:^|\n)\d+:/.exec(text)?.index ?? text.length
    const header = text.slice(0, field).replace(/(?<![\w.@])@\w+(?![\w.-])/g, mention => (mention === this.selfName ? '' : mention))
    return header.trimStart() + text.slice(field)
  }

  async decodeUpdate(update) {
    if (!update || typeof update !== 'object') return []
    if (update.message && typeof update.message === 'object') {
      const message = update.message
      const chat = (message.chat && typeof message.chat === 'object') ? message.chat : {}
      const kind = chat.type === 'private' ? 'direct' : 'group'
      const from = (message.from && typeof message.from === 'object') ? message.from : {}
      const raw = String(message.text ?? message.caption ?? '')
      const entities = Array.isArray(message.entities) ? message.entities : []
      const mentioned = kind === 'group' && (
        (this.selfName !== '' && raw.includes(this.selfName))
        || entities.some(e => e?.type === 'mention' && raw.slice(e.offset, e.offset + e.length) === this.selfName)
        || (message.reply_to_message?.from?.is_bot === true && this.selfName !== '' && message.reply_to_message?.from?.username === this.selfName.slice(1))
        || (/^\/\w+@/.test(raw) && raw.toLowerCase().includes(this.selfName.toLowerCase()))
      )
      const bodyText = kind === 'group' ? this.stripMention(raw) : raw
      const children = []
      if (bodyText) children.push(h('p', bodyText))

      const photoItems = Array.isArray(message.photo) ? message.photo.filter(item => item && typeof item === 'object') : []
      const photo = photoItems.length > 0 ? photoItems.reduce((a, b) => ((b?.file_size ?? 0) > (a?.file_size ?? 0) ? b : a)) : undefined
      if (photo?.file_id && !(this.isCloudApi && Number(photo.file_size) > TELEGRAM_MAX_FILE_BYTES)) {
        children.push(h('img', { src: this.getInternalUrl(`/files/${encodeURIComponent(photo.file_id)}`), mime: 'image/jpeg' }))
      }
      const media = [
        ['video', message.video],
        ['file', message.animation],
        ['video', message.video_note],
        ['file', message.document],
        ['audio', message.voice],
        ['audio', message.audio],
      ].find(([, item]) => item?.file_id !== undefined)
      if (media) {
        const [tag, item] = media
        if (!(this.isCloudApi && Number(item.file_size) > TELEGRAM_MAX_FILE_BYTES)) {
          children.push(h(tag, {
            src: this.getInternalUrl(`/files/${encodeURIComponent(item.file_id)}`),
            ...(item.file_name ? { name: item.file_name } : {}),
            ...(item.mime_type ? { mime: item.mime_type } : {}),
          }))
        }
      }
      if (children.length === 0) children.push(h('p', '[empty]'))
      const chatRef = { id: String(chat.id), type: kind, ...(chat.title ? { name: chat.title } : { name: senderNameOf(from) }) }
      const msgId = String(message.message_id ?? update.update_id ?? '')
      const inbound = {
        id: msgId,
        chat: chatRef,
        sender: { id: String(from.id ?? ''), name: senderNameOf(from) },
        content: normalize(children),
        ...(message.reply_to_message?.message_id !== undefined ? { quote: { id: String(message.reply_to_message.message_id) } } : {}),
        mentions: { self: mentioned, all: false, users: [] },
        time: typeof message.date === 'number' ? message.date * 1000 : this.now(),
        referrer: { chatId: chatRef.id, messageId: msgId },
        raw: update,
      }
      return [this.session({
        type: 'message',
        id: String(update.update_id ?? msgId),
        timestamp: inbound.time,
        message: inbound,
        referrer: inbound.referrer,
        raw: update,
      })]
    }
    if (update.callback_query && typeof update.callback_query === 'object') {
      const query = update.callback_query
      const message = (query.message && typeof query.message === 'object') ? query.message : {}
      const chat = (message.chat && typeof message.chat === 'object') ? message.chat : {}
      const from = (query.from && typeof query.from === 'object') ? query.from : {}
      await this.callApi('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {})
      if (this.stopped) return []
      const chatRef = { id: String(chat.id ?? ''), type: chat.type === 'private' ? 'direct' : 'group', ...(chat.title ? { name: chat.title } : {}) }
      const data = String(query.data ?? '')
      const button = {
        id: data,
        data,
        bot: this,
        user: { id: String(from.id ?? ''), name: senderNameOf(from) },
        chat: chatRef,
        ...(message.message_id !== undefined ? { message: { id: String(message.message_id), chat: chatRef } } : {}),
        referrer: { queryId: query.id, messageId: message.message_id },
        time: this.now(),
      }
      return [this.session({
        type: 'interaction/button',
        id: String(query.id ?? update.update_id ?? ''),
        timestamp: button.time,
        button,
        referrer: button.referrer,
        raw: update,
      })]
    }
    return []
  }

  async connect() {
    this.stopped = false
    if (this.config.poll === false) {
      this.online()
      return
    }
    void this.pollLoop()
  }

  async pollLoop() {
    let attempt = 0
    let ready = false
    while (!this.stopped) {
      try {
        if (!ready) {
          const me = await this.callApi('getMe', {})
          if (this.stopped) return
          this.selfId = String(me?.id ?? this.selfId)
          this.selfName = me?.username ? `@${me.username}` : ''
          this.user = { id: this.selfId, name: this.selfName || this.selfId, isBot: true }
          ready = true
          attempt = 0
          this.online()
        }
        const pollTimeout = Number(this.config.pollTimeout ?? POLL_TIMEOUT_S)
        const updates = await this.callApi('getUpdates', {
          offset: this.runtimeState.offset ?? 0,
          timeout: pollTimeout,
          allowed_updates: UPDATES,
        }, { timeout: (pollTimeout + 15) * 1000 })
        if (!Array.isArray(updates)) throw new Error('Telegram answered a malformed update list')
        for (const update of updates) {
          if (this.stopped) return
          const sessions = await this.decodeUpdate(update)
          for (const session of sessions) await this.receive(session)
          if (typeof update?.update_id === 'number') this.runtimeState.offset = update.update_id + 1
        }
        attempt = 0
      } catch (error) {
        if (this.stopped || error?.stopped) return
        if (error?.status === 409 || error?.permanent) {
          this.offline(error)
          return
        }
        this.status = Status.RECONNECT
        this.error = error
        const waitMs = error?.retryAfter !== undefined ? Math.max(0, Number(error.retryAfter)) * 1000 : retryDelay(attempt++)
        await retryWait(waitMs)
      }
    }
  }

  async disconnect() {
    this.stopped = true
    const stoppedError = Object.assign(new Error('stopped'), { stopped: true, published: 'no' })
    for (const abort of this.inFlight) abort.abort(stoppedError)
    this.inFlight.clear()
  }
}

export function createTelegramPlatform(deps = {}) {
  return {
    id: 'telegram',
    options: TelegramOptions,
    adapter: TelegramAdapter,
    satoriId: appId => `telegram:${appId}`,
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        token: secret,
        api: options.api,
        pollTimeout: options.pollTimeout,
        fetchTimeoutMs: options.fetchTimeoutMs,
        poll: options.poll,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      }
    },
    async check(bot, options, secret, signal) {
      const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args))
      const base = apiBaseOf(options)
      try {
        const res = await fetchImpl(`${base}/bot${String(secret).trim()}/getMe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok || !json?.ok || typeof json?.result?.id !== 'number') {
          return {
            kind: 'incomplete',
            issues: [{ code: 'invalid_token', message: String(json?.description ?? `Telegram rejected bot token (${res.status})`) }],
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

export const telegramPlatform = createTelegramPlatform()
export { chunkTelegram, IMAGE_LIMIT, FILE_LIMIT }
export default TelegramAdapter
