// Bridges DSH runtime peer packages (@deepseek-ai/cordis-plugin-im-core,
// @deepseek-ai/satori-element, @deepseek-ai/schemastery, @deepseek-ai/cordis)
// when present in the host profile, falling back cleanly to contract-accurate
// standalone implementations when running offline/isolated (e.g. `node --test`).
import { createHash } from 'node:crypto'

async function tryImport(specifier) {
  try {
    return await import(specifier)
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message ?? '').includes(specifier)) {
      return undefined
    }
    throw error
  }
}

const [imCoreMod, elementMod, schemaMod, cordisMod] = await Promise.all([
  tryImport('@deepseek-ai/cordis-plugin-im-core'),
  tryImport('@deepseek-ai/satori-element'),
  tryImport('@deepseek-ai/schemastery'),
  tryImport('@deepseek-ai/cordis'),
])

// ---------------------------------------------------------------------------
// Standalone fallback implementations (only used when @deepseek-ai/* peers
// are absent outside a DSH runtime).
// ---------------------------------------------------------------------------

function createStandaloneSchemastery() {
  const wrap = (validate, meta = {}) => {
    const fn = Object.assign((value) => validate(value), {
      _meta: meta,
      default(def) {
        return wrap((value) => validate(value === undefined ? (typeof def === 'function' ? def() : structuredCloneSafe(def)) : value), { ...meta, default: def })
      },
      required() {
        return wrap((value) => {
          if (value === undefined || value === null || value === '') throw new TypeError('missing required configuration field')
          return validate(value)
        }, { ...meta, required: true })
      },
      role() { return fn },
      description() { return fn },
    })
    return fn
  }
  const structuredCloneSafe = (value) => (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value)
  const string = () => wrap((value) => {
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new TypeError(`expected string, got ${typeof value}`)
    return value
  })
  const boolean = () => wrap((value) => {
    if (value === undefined) return undefined
    if (typeof value !== 'boolean') throw new TypeError(`expected boolean, got ${typeof value}`)
    return value
  })
  const number = () => wrap((value) => {
    if (value === undefined) return undefined
    const num = Number(value)
    if (!Number.isFinite(num)) throw new TypeError(`expected finite number, got ${value}`)
    return num
  })
  const natural = () => wrap((value) => {
    if (value === undefined) return undefined
    const num = Number(value)
    if (!Number.isInteger(num) || num < 0) throw new TypeError(`expected natural number, got ${value}`)
    return num
  })
  const union = (variants) => wrap((value) => {
    if (value === undefined) return undefined
    if (!variants.includes(value)) throw new TypeError(`expected one of ${variants.join(', ')}`)
    return value
  })
  const array = (item) => wrap((value) => {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) throw new TypeError('expected array')
    return item ? value.map(entry => item(entry)) : [...value]
  })
  const any = () => wrap((value) => value)
  const object = (shape) => wrap((input = {}) => {
    const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
    const out = { ...src }
    for (const [key, field] of Object.entries(shape ?? {})) {
      const resolved = field(src[key])
      if (resolved !== undefined) out[key] = resolved
      else delete out[key]
    }
    return out
  })
  const dict = (valueSchema) => wrap((input = {}) => {
    const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
    const out = {}
    for (const [key, value] of Object.entries(src)) {
      out[key] = valueSchema ? valueSchema(value) : value
    }
    return out
  })
  return { string, boolean, number, natural, union, array, any, object, dict }
}

const STANDALONE_INLINE_TAGS = new Set(['text', 'b', 'i', 'u', 's', 'spoiler', 'code', 'a', 'at', 'channel', 'emoji', 'span', 'br'])
const STANDALONE_PHRASING_CONTAINERS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'b', 'i', 'u', 's', 'spoiler', 'a', 'span', 'summary', 'small', 'button', 'forward', 'raw', 'title'])
const STANDALONE_FLOW_CONTAINERS = new Set(['message', 'li', 'td', 'th', 'blockquote', 'details', 'form'])
const STANDALONE_STRUCTURAL = {
  ul: ['li'],
  ol: ['li'],
  table: ['tr'],
  tr: ['th', 'td'],
  'button-group': ['button'],
  select: ['option'],
}

function makeEl(type, attrs = {}, children = [], key) {
  const cleanAttrs = {}
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v !== undefined && v !== null) cleanAttrs[k] = v
  }
  const el = {
    type,
    attrs: cleanAttrs,
    children,
    ...(key !== undefined ? { key } : {}),
    toString() {
      if (this.type === 'text') return String(this.attrs.content ?? '')
      return this.children.map(child => child.toString()).join('')
    },
  }
  return el
}

function standaloneIsElement(value) {
  return Boolean(value && typeof value === 'object' && typeof value.type === 'string' && value.attrs && typeof value.attrs === 'object' && Array.isArray(value.children))
}

function standaloneToChildren(child, out = []) {
  if (child === null || child === undefined || typeof child === 'boolean') return out
  if (typeof child === 'string' || typeof child === 'number') {
    const content = String(child)
    if (content) out.push(makeEl('text', { content }, []))
  } else if (Array.isArray(child)) {
    for (const item of child) standaloneToChildren(item, out)
  } else if (standaloneIsElement(child)) {
    if (child.type === '') standaloneToChildren(child.children, out)
    else out.push(child)
  } else {
    throw new TypeError(`invalid element child: ${Object.prototype.toString.call(child)}`)
  }
  return out
}

function standaloneToCases(items) {
  const out = []
  for (const item of items) {
    if (item === null || item === undefined || typeof item === 'boolean') continue
    if (standaloneIsElement(item) && item.type === 'case') out.push(item)
    else out.push(makeEl('case', {}, standaloneToChildren(item)))
  }
  return out
}

const standaloneH = Object.assign((type, ...args) => {
  let attrs = {}
  let key
  if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !standaloneIsElement(args[0])) {
    const { key: k, ...rest } = args.shift()
    attrs = rest
    if (k !== undefined && k !== null) key = String(k)
  }
  return makeEl(type, attrs, type === 'fallback' ? standaloneToCases(args) : standaloneToChildren(args), key)
}, {
  text: (content) => makeEl('text', { content: String(content) }, []),
  markdown: (source) => makeEl('markdown', { content: String(source) }, []),
})

function standaloneToText(fragment) {
  const nodes = standaloneToChildren(fragment)
  return nodes.map((node) => {
    if (node.type === 'text') return String(node.attrs.content ?? '')
    if (node.type === 'br') return '\n'
    if (node.type === 'at') return node.attrs.type === 'all' ? '@all' : node.attrs.type === 'here' ? '@here' : `@${node.attrs.name ?? node.attrs.id ?? ''}`
    return standaloneToText(node.children)
  }).join('')
}

function standaloneNormalizeChildren(content, parent = 'message') {
  const nodes = standaloneToChildren(content)
  if (!STANDALONE_FLOW_CONTAINERS.has(parent)) {
    return nodes.map((node) => {
      if (node.type === 'fallback') {
        return makeEl('fallback', {}, node.children.map(c => makeEl('case', {}, standaloneNormalizeChildren(c.children, parent))), node.key)
      }
      return node.children?.length ? makeEl(node.type, node.attrs, standaloneNormalizeChildren(node.children, node.type), node.key) : node
    })
  }
  const out = []
  let inlineRun = []
  const flushRun = () => {
    if (inlineRun.length === 0) return
    const onlyBlank = inlineRun.every(n => n.type === 'text' && !String(n.attrs.content ?? '').trim())
    if (!onlyBlank) out.push(makeEl('p', {}, inlineRun))
    inlineRun = []
  }
  for (const node of nodes) {
    if (STANDALONE_INLINE_TAGS.has(node.type)) {
      inlineRun.push(node)
    } else if (node.type === 'quote' || node.type === 'title') {
      flushRun()
      out.push(node)
    } else {
      flushRun()
      if (node.type === 'fallback') {
        out.push(makeEl('fallback', {}, node.children.map(c => makeEl('case', {}, standaloneNormalizeChildren(c.children, parent))), node.key))
      } else {
        out.push(node.children?.length ? makeEl(node.type, node.attrs, standaloneNormalizeChildren(node.children, node.type), node.key) : node)
      }
    }
  }
  flushRun()
  return out
}

function standaloneNormalize(content) {
  const nodes = standaloneToChildren(content)
  if (nodes.length === 1 && nodes[0].type === 'message') {
    const root = nodes[0]
    return makeEl('message', root.attrs, standaloneNormalizeChildren(root.children, 'message'), root.key)
  }
  return makeEl('message', {}, standaloneNormalizeChildren(nodes, 'message'))
}

function standaloneVariantsOf(el, ancestors = []) {
  const out = []
  const parent = ancestors.at(-1)
  const inPhrasing = parent !== undefined && STANDALONE_PHRASING_CONTAINERS.has(parent.type)
  if (el.type === 'at' && el.attrs.type) out.push(el.attrs.type)
  if (el.type === 'pre' && el.attrs.lang) out.push('lang')
  if (el.type === 'span' && el.attrs.color) out.push('color')
  if (el.type === 'li') {
    if (typeof el.attrs.checked === 'boolean') out.push('checked')
    if (el.children.some(c => c.type === 'ul' || c.type === 'ol')) out.push('nested')
  }
  if (el.type === 'img' && inPhrasing) out.push('inline')
  if (el.type === 'button') {
    if (el.attrs.type) out.push(el.attrs.type)
    if (el.attrs.theme) out.push('theme')
    if (inPhrasing) out.push('inline')
  }
  if (el.type === 'input' && el.attrs.type) out.push(el.attrs.type)
  if (el.type === 'select' && el.attrs.multiple) out.push('multiple')
  return out
}

const StandaloneStatus = Object.freeze({ OFFLINE: 0, ONLINE: 1, CONNECT: 2, DISCONNECT: 3, RECONNECT: 4 })

class StandalonePlatformError extends Error {
  name = 'PlatformError'
  constructor(kind, message, init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.kind = kind
    this.code = init.code
    this.retryAfterMs = init.retryAfterMs
    this.published = init.published ?? 'unknown'
  }
  static is(error) { return error instanceof StandalonePlatformError }
}

class StandaloneStreamLimitError extends Error {
  name = 'StreamLimitError'
  constructor(violation, handle) {
    super(`stream limit: ${violation.message}`)
    this.violation = violation
    this.handle = handle
  }
}

class StandaloneStrictRenderError extends Error {
  name = 'StrictRenderError'
  constructor(report) {
    super('strict send rejected: content would be degraded')
    this.report = report
  }
}

class StandalonePartialSendError extends Error {
  name = 'PartialSendError'
  constructor(handle, cause, report) {
    super(`partial send: ${handle.parts.length} part(s) published before failure`, { cause })
    this.handle = handle
    this.cause = cause
    this.report = report
  }
}

class StandaloneResourceRef {
  constructor(kind, src, meta = {}) {
    this.kind = kind
    this.src = src
    this.meta = meta
  }
}

class StandaloneMemoryResourceCache {
  constructor(options = {}) {
    this.options = options
    this.max = options.max ?? 512
    this.now = options.now ?? Date.now
    this.entries = new Map()
  }
  get(key) {
    const value = this.entries.get(key)
    if (!value) return undefined
    if (value.expiresAt !== undefined && value.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }
  set(key, value) {
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }
}

function createStandaloneReport() {
  return {
    degraded: [],
    moved: [],
    split: 0,
    folded: 0,
    dropped: [],
    fallbacks: [],
    summary(locale = 'en') {
      return locale === 'zh' ? '' : ''
    },
  }
}

const STANDALONE_SEVERE = new Set(['img', 'audio', 'video', 'file', 'at', 'details', 'summary', 'button', 'button-group', 'table'])
const STANDALONE_INLINE = new Set(['b', 'i', 'u', 's', 'code', 'a'])
const STANDALONE_PRESERVING = new Set(['li.checked', 'li.nested', 'pre.lang', 'span.color', 'table.align', 'td.block', 'button.theme', 'button.submit'])

function standaloneDegradationScore(report, costs = {}) {
  const forbidden = new Set(costs.forbidden ?? [])
  let score = 0
  let inline = false
  for (const entry of report.degraded) {
    if (forbidden.has(entry.tag)) score += 1000
    else if (STANDALONE_INLINE.has(entry.tag)) inline = true
    else score += costs.cost?.[entry.tag] ?? (STANDALONE_SEVERE.has(entry.tag) ? 5 : 1)
  }
  if (inline) score += 1
  for (const entry of report.moved) score += costs.cost?.[entry.tag] ?? 1
  for (const entry of report.fallbacks) score += entry.candidate
  for (const entry of report.dropped) {
    const tag = entry.what.split(':')[0]
    score += forbidden.has(tag) ? 1000 : costs.cost?.[tag] ?? 5
  }
  return score
}

const standaloneFallbacks = {
  quote: () => [],
  title: (el) => [el.children.length ? standaloneH('p', standaloneH('b', ...el.children)) : null, el.attrs.subtitle ? standaloneH('small', el.attrs.subtitle) : null].filter(Boolean),
  b: el => el.children,
  i: el => el.children,
  u: el => el.children,
  s: el => el.children,
  spoiler: el => el.children,
  code: el => el.children,
  a: (el) => {
    const text = standaloneToText(el.children)
    return !text || text === el.attrs.href ? el.attrs.href : [...el.children, ` (${el.attrs.href})`]
  },
  at: el => (el.attrs.type === 'all' ? '@所有人' : el.attrs.type === 'here' ? '@在线成员' : `@${el.attrs.name ?? el.attrs.id ?? ''}`),
  channel: el => `#${el.attrs.name ?? el.attrs.id}`,
  emoji: el => `[${el.attrs.name ?? el.attrs.id}]`,
  span: el => el.children,
  h1: el => standaloneH('p', standaloneH('b', ...el.children)),
  h2: el => standaloneH('p', standaloneH('b', ...el.children)),
  h3: el => standaloneH('p', standaloneH('b', ...el.children)),
  h4: el => standaloneH('p', standaloneH('b', ...el.children)),
  h5: el => standaloneH('p', standaloneH('b', ...el.children)),
  h6: el => standaloneH('p', standaloneH('b', ...el.children)),
  ul: el => el.children.filter(c => c.type === 'li').map(li => standaloneH('p', '• ', ...standaloneToText(li.children).split('\n').flatMap((line, idx) => (idx ? [standaloneH('br'), line] : [line])))),
  ol: (el) => {
    let n = typeof el.attrs.start === 'number' ? el.attrs.start : 1
    return el.children.filter(c => c.type === 'li').map(li => standaloneH('p', `${n++}. `, standaloneToText(li.children)))
  },
  li: el => el.children,
  blockquote: el => standaloneH('p', '> ', standaloneToText(el.children)),
  pre: el => standaloneH('p', standaloneToText(el.children).replace(/\n$/, '')),
  hr: () => standaloneH('p', '────────'),
  table: el => el.children.filter(r => r.type === 'tr').map(r => standaloneH('p', r.children.map(c => standaloneToText(c.children)).join(' | '))),
  tr: el => standaloneH('p', standaloneToText(el)),
  th: el => el.children,
  td: el => el.children,
  details: el => el.children,
  summary: el => standaloneH('p', standaloneH('b', ...el.children)),
  small: el => standaloneH('p', '— ', ...el.children),
  img: el => `[图片${el.attrs.alt ? `: ${el.attrs.alt}` : ''}]${/^https?:\/\//i.test(el.attrs.src ?? '') ? ` (${el.attrs.src})` : ''}`,
  audio: (el, ctx) => (ctx.renders('element.file') ? standaloneH('file', { src: el.attrs.src, name: el.attrs.name }) : `[语音${el.attrs.name ? `: ${el.attrs.name}` : ''}]`),
  video: (el, ctx) => (ctx.renders('element.file') ? standaloneH('file', { src: el.attrs.src, name: el.attrs.name }) : `[视频${el.attrs.name ? `: ${el.attrs.name}` : ''}]`),
  file: el => `[文件${el.attrs.name ? `: ${el.attrs.name}` : ''}]${/^https?:\/\//i.test(el.attrs.src ?? '') ? ` (${el.attrs.src})` : ''}`,
  button: (el, ctx) => {
    const label = standaloneToText(el.children).trim()
    if (el.attrs.type === 'link') return standaloneH('a', { href: el.attrs.href }, ...(label ? el.children : [el.attrs.href]))
    ctx.report.dropped.push({ what: `button:${el.attrs.id ?? label}`, reason: 'interaction-dropped' })
    return ['[', ...(label ? el.children : [el.attrs.id ?? 'button']), ']']
  },
  'button-group': (el, ctx) => (ctx.renders('element.button') ? el.children : standaloneH('p', ...el.children)),
  markdown: el => el.attrs.content ?? '',
  form: el => el.children,
  input: (el, ctx) => { ctx.report.dropped.push({ what: `input:${el.attrs.name}`, reason: 'interaction-dropped' }); return standaloneH('p', standaloneToText(el)) },
  select: (el, ctx) => { ctx.report.dropped.push({ what: `select:${el.attrs.id ?? el.attrs.name ?? 'select'}`, reason: 'interaction-dropped' }); return standaloneH('p', standaloneToText(el)) },
  option: el => el.children,
  forward: () => '[合并转发]',
  raw: el => el.children,
}

class StandaloneElementRegistry {
  constructor() {
    this._entries = new Map()
    this._overrides = new Map()
    this._envelope = new Set()
  }
  register(tag, handler, options = {}) {
    this._entries.set(tag, { tag, handler, options })
    return this
  }
  envelope(tag) {
    this._envelope.add(tag)
    return this
  }
  fallback(tag, fn) {
    this._overrides.set(tag, fn)
    return this
  }
  tags() { return [...this._entries.keys(), ...this._envelope] }
  keys() {
    const out = []
    for (const [tag, entry] of this._entries) {
      out.push(`element.${tag}`)
      for (const variant of entry.options.variants ?? []) out.push(`element.${tag}.${variant}`)
    }
    for (const tag of this._envelope) out.push(`element.${tag}`)
    return out
  }
  has(key) {
    const parts = String(key).split('.')
    if (parts[0] !== 'element') return false
    const tag = parts[1]
    if (this._envelope.has(tag)) return parts.length === 2
    const entry = this._entries.get(tag)
    if (!entry) return false
    if (parts.length === 2) return true
    return (entry.options.variants ?? []).includes(parts[2])
  }
  inEnvelope(tag) { return this._envelope.has(tag) }
  entry(tag) { return this._entries.get(tag) }
  override(tag) { return this._overrides.get(tag) }
}

const STANDALONE_BASE_TAGS = new Set(['text', 'p', 'br'])

function renderTree(nodes, mode, bot, target, report, ancestors, pathPrefix, actions, stream) {
  const ctx = {
    bot,
    target,
    mode: mode.id,
    limits: mode.limits,
    ancestors,
    report,
    stream,
    renders: key => mode.elements.has(key),
    limit: key => mode.limits?.[key],
    text: children => standaloneToText(children),
    resource: (kind, src, meta) => new StandaloneResourceRef(kind, src, meta),
    stableId: el => el.key ?? pathPrefix,
    render: (children) => renderTree(children, mode, bot, target, report, ancestors, pathPrefix, actions, stream),
    transform: (content) => renderTree(standaloneToChildren(content), mode, bot, target, report, ancestors, pathPrefix, actions, stream),
  }
  const out = []
  nodes.forEach((el, index) => {
    const path = `${pathPrefix}/${el.type}[${index}]`
    if (el.type === 'fallback') {
      const chosen = el.children[el.children.length - 1]
      if (chosen) out.push(...renderTree(chosen.children, mode, bot, target, report, ancestors, path, actions, stream))
      return
    }
    const entry = mode.elements.entry(el.type)
    const variants = standaloneVariantsOf(el, ancestors)
    const declared = entry?.options?.variants ?? []
    const unsupported = variants.find(v => !declared.includes(v))
    const fixed = STANDALONE_STRUCTURAL[el.type]
    const structuralOk = !fixed || el.children.every((child) => {
      if (!fixed.includes(child.type)) return true
      const ce = mode.elements.entry(child.type)
      if (!ce) return false
      return standaloneVariantsOf(child, [...ancestors, el]).every(v => (ce.options.variants ?? []).includes(v) || STANDALONE_PRESERVING.has(`${child.type}.${v}`))
    })
    if ((STANDALONE_BASE_TAGS.has(el.type) || (entry && !unsupported && structuralOk))) {
      const innerCtx = { ...ctx, ancestors: [...ancestors, el], render: ch => renderTree(ch, mode, bot, target, report, [...ancestors, el], path, actions, stream) }
      if (el.type === 'button' && el.attrs.onClick && el.attrs.id !== undefined) {
        actions.push({ kind: 'button', id: el.attrs.id, callback: el.attrs.onClick })
      }
      const res = entry.handler(el, innerCtx)
      if (Array.isArray(res)) out.push(...res)
      else if (res !== undefined) out.push(res)
      return
    }
    const fb = mode.elements.override(el.type) ?? standaloneFallbacks[el.type]
    if (!fb) throw new Error(`mode "${mode.id}" cannot render <${el.type}>`)
    const parentTag = ancestors.at(-1)?.type ?? 'message'
    const lowered = standaloneNormalizeChildren(fb(el, { renders: key => mode.elements.has(key), variant: unsupported, ancestors, report }), parentTag)
    report.degraded.push({ tag: el.type, ...(unsupported ? { variant: unsupported } : {}), via: 'fallback', path })
    out.push(...renderTree(lowered, mode, bot, target, report, ancestors, `${path}>`, actions, stream))
  })
  return out
}

function collectStandaloneResources(value, out = [], seen = new Set()) {
  if (value instanceof StandaloneResourceRef) {
    if (!seen.has(value)) { seen.add(value); out.push(value) }
    return out
  }
  if (!value || typeof value !== 'object' || seen.has(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return out
  seen.add(value)
  for (const item of Array.isArray(value) ? value : Object.values(value)) collectStandaloneResources(item, out, seen)
  return out
}

async function standalonePrepare(drafts, { adapter, target, cache, fetch, skipUpload = false, signal }) {
  const resolvedMap = new Map()
  for (const draft of drafts) {
    for (const ref of collectStandaloneResources(draft)) {
      if (skipUpload) {
        resolvedMap.set(ref, { key: `dryrun:${ref.kind}:${ref.src}` })
      } else {
        const scope = adapter.resourceScope(target, ref.kind)
        const cacheKey = `${adapter.id}|${scope}|${ref.kind}|${createHash('sha256').update(ref.src).digest('hex')}`
        let resolved = cache.get(cacheKey)
        if (!resolved) {
          resolved = await adapter.upload(ref, scope, { target, signal: signal ?? new AbortController().signal, fetch, cache })
          cache.set(cacheKey, resolved)
        }
        resolvedMap.set(ref, resolved)
      }
    }
  }
  return drafts.map((draft) => {
    const map = new Map()
    for (const ref of collectStandaloneResources(draft)) map.set(ref, resolvedMap.get(ref))
    return { draft, resolved: map }
  })
}

async function standaloneDefaultFetch(src) {
  const dataMatch = /^data:([^,]*),([\s\S]*)$/.exec(src)
  if (dataMatch) {
    const [, meta, payload] = dataMatch
    return meta.endsWith(';base64')
      ? { data: new Uint8Array(Buffer.from(payload, 'base64')), mime: meta.slice(0, -7) || undefined }
      : { data: new TextEncoder().encode(decodeURIComponent(payload)), mime: meta || undefined }
  }
  const b64Match = /^base64:(?:\/\/)?([\s\S]*)$/.exec(src)
  if (b64Match) return { data: new Uint8Array(Buffer.from(b64Match[1], 'base64')) }
  const res = await globalThis.fetch(src)
  return {
    data: new Uint8Array(await res.arrayBuffer()),
    mime: res.headers.get('content-type')?.split(';')[0]?.trim() || undefined,
  }
}

class StandaloneCallbackRegistry {
  constructor() {
    this.buttons = new Map()
    this.selects = new Map()
    this.checks = new Map()
  }
  registerButton(id, cb) { this.buttons.set(id, cb); return () => this.buttons.delete(id) }
  registerSelect(id, cb) { this.selects.set(id, cb); return () => this.selects.delete(id) }
  registerCheck(id, cb) { this.checks.set(id, cb); return () => this.checks.delete(id) }
  async dispatchButton(event) { const cb = this.buttons.get(event.id); if (!cb) return false; await cb(event); return true }
  async dispatchSelect(event) { const cb = this.selects.get(event.id); if (!cb) return false; await cb(event); return true }
  async dispatchCheck(event) { const cb = this.checks.get(event.id); if (!cb) return false; await cb(event); return true }
  clear() { this.buttons.clear(); this.selects.clear(); this.checks.clear() }
}

class StandaloneSession {
  constructor(bot, event = {}) {
    this.bot = bot
    this.ctx = bot.ctx
    this.app = bot.ctx
    this.sn = ++bot.ctx.satori._sessionSeq
    this.event = { timestamp: Date.now(), type: 'message', ...event }
  }
  get type() { return this.event.type }
  set type(v) { this.event.type = v }
  get timestamp() { return this.event.timestamp }
  get message() { return this.event.message }
  get button() { return this.event.button }
  get select() { return this.event.select }
  get check() { return this.event.check }
  get reaction() { return this.event.reaction }
  get referrer() { return this.event.referrer }
  toJSON() { return { ...this.event, sn: this.sn, login: this.bot.toJSON() } }
}

const StandaloneServiceSymbol = { init: Symbol.for('cordis.init'), tracker: Symbol.for('cordis.tracker') }

class StandaloneBot {
  static inject = ['satori']
  constructor(ctx, config, init) {
    this.ctx = ctx
    this.config = config
    this.id = init.id
    this.platform = init.platform
    this.adapterName = init.adapter ?? init.platform
    this.selfId = ''
    this._status = StandaloneStatus.OFFLINE
    this.callbacks = new StandaloneCallbackRegistry()
    this.resourceCache = new StandaloneMemoryResourceCache({ now: () => this.now() })
    this.context = ctx
    this.sn = ++ctx.satori._loginSeq
    ctx.bots?.push?.(this)
  }
  get adapterHooks() { return this }
  get status() { return this._status }
  set status(v) { this._status = v; this.ctx.emit?.('login-updated', this.session({ type: 'login-updated', login: this.toJSON() })) }
  get isActive() { return this._status !== StandaloneStatus.OFFLINE && this._status !== StandaloneStatus.DISCONNECT }
  now() { return Date.now() }
  get sid() { return `${this.platform}:${this.selfId}` }
  getInternalUrl(path, init) {
    let search = new URLSearchParams(init).toString()
    if (search) search = `?${search}`
    return `satori:${this.platform}/${this.selfId}${path}${search}`
  }
  defineInternalRoute(path, handler) {
    this._internalRoutes ??= []
    const regex = new RegExp(`^${String(path).replace(/:([A-Za-z0-9_]+)/g, '(?<$1>[^/?]+)')}$`)
    const entry = { path, regex, handler }
    this._internalRoutes.push(entry)
    return () => {
      const idx = this._internalRoutes.indexOf(entry)
      if (idx >= 0) this._internalRoutes.splice(idx, 1)
    }
  }
  async _internalHandler(routePath, init = {}) {
    const cleanPath = String(routePath).split('?')[0]
    for (const route of this._internalRoutes ?? []) {
      const match = route.regex.exec(cleanPath)
      if (match) {
        return await route.handler({ ...init, params: match.groups ?? {}, signal: init.signal })
      }
    }
    return new Response(null, { status: 404 })
  }
  online() { this.error = undefined; this.status = StandaloneStatus.ONLINE }
  offline(err) { this.error = err; this.status = StandaloneStatus.OFFLINE }
  async connect() {}
  async disconnect() {}
  async start() { if (!this.isActive) { this.status = StandaloneStatus.CONNECT; await this.connect() } }
  async stop() { if (this.isActive) { this.status = StandaloneStatus.DISCONNECT; try { await this.disconnect() } finally { this.offline() } } }
  async dispose() { await this.stop() }
  session(event = {}) { return new StandaloneSession(this, event) }
  async receive(session) { await this.ctx.parallel?.(session, 'satori/receive', session); this.dispatch(session) }
  dispatch(session) {
    this.ctx.emit?.('internal/session', session)
    if (session.type === 'internal' && session.event.internal) {
      this.ctx.emit?.(session.event.internal.type, session.event.internal.data, this)
      return
    }
    this.ctx.emit?.(session, session.type, session)
  }
  toJSON() {
    return { sn: this.sn, id: this.id, platform: this.platform, adapter: this.adapterName, selfId: this.selfId, user: this.user, status: this.status, hidden: false }
  }
  _resolveMode(target, content) {
    const order = this.modeOrder ?? Object.keys(this.modes)
    let best
    for (const id of order) {
      const mode = this.modes[id]
      if (!mode) continue
      const report = createStandaloneReport()
      const actions = []
      const nodes = renderTree(content.children.filter(c => c.type !== 'quote' && !(c.type === 'title' && mode.elements.inEnvelope('title'))), mode, this, target, report, [content], 'message', actions)
      const envelope = {
        quote: content.children.find(c => c.type === 'quote')?.attrs?.id,
        title: mode.elements.inEnvelope('title') ? content.children.find(c => c.type === 'title') : undefined,
      }
      const msgs = mode.assemble(nodes, envelope, {
        bot: this, target, mode: mode.id, limits: mode.limits, ancestors: [content], report,
        renders: key => mode.elements.has(key), limit: key => mode.limits?.[key], text: ch => standaloneToText(ch),
        resource: (kind, src, meta) => new StandaloneResourceRef(kind, src, meta), stableId: el => el.key ?? 'message',
        render: ch => renderTree(ch, mode, this, target, report, [content], 'message', actions),
        transform: ch => renderTree(standaloneToChildren(ch), mode, this, target, report, [content], 'message', actions),
      })
      const score = standaloneDegradationScore(report, mode.degradation)
      if (!best || score < best.score) best = { mode, msgs, envelope, report, actions, score }
    }
    if (!best) throw new StandalonePlatformError('invalid', `${this.id}: no mode could render content`, { published: 'no' })
    return best
  }
  async render(target, content, options = {}) {
    const normalized = standaloneNormalize(content)
    const { mode, msgs, envelope, report } = this._resolveMode(target, normalized)
    if (options.strict && (report.degraded.length || report.dropped.length || report.folded > 0)) {
      throw new StandaloneStrictRenderError(report)
    }
    const prepared = await standalonePrepare(msgs, { adapter: this, target, cache: this.resourceCache, fetch: standaloneDefaultFetch, skipUpload: true })
    const payloads = prepared.map((msg, index) => mode.serialize(msg, {
      bot: this, target, mode: mode.id, index, count: prepared.length,
      ...(envelope.quote !== undefined ? { quote: envelope.quote } : {}),
      options,
    }))
    return { mode: mode.id, payloads, report }
  }
  async send(target, content, options = {}) {
    const normalized = standaloneNormalize(content)
    const { mode, msgs, envelope, report, actions } = this._resolveMode(target, normalized)
    if (options.strict && (report.degraded.length || report.dropped.length || report.folded > 0)) {
      throw new StandaloneStrictRenderError(report)
    }
    const prepared = await standalonePrepare(msgs, { adapter: this, target, cache: this.resourceCache, fetch: standaloneDefaultFetch, skipUpload: false, signal: options.signal })
    const payloads = prepared.map((msg, index) => mode.serialize(msg, {
      bot: this, target, mode: mode.id, index, count: prepared.length,
      ...(envelope.quote !== undefined ? { quote: envelope.quote } : {}),
      options,
    }))
    const parts = []
    for (let index = 0; index < payloads.length; index += 1) {
      const sendCtx = {
        index,
        ...(index === 0 && envelope.quote !== undefined ? { quote: envelope.quote } : {}),
        options,
        previous: [...parts],
      }
      try {
        const part = await this.sendPayload(payloads[index], target, sendCtx)
        parts.push(part)
      } catch (error) {
        const classified = StandalonePlatformError.is(error) ? error : this.classify(error)
        if (parts.length > 0) {
          throw new StandalonePartialSendError({ bot: this.id, target, mode: mode.id, parts, createdAt: this.now(), edits: 0, content: normalized }, classified, report)
        }
        throw classified
      }
    }
    for (const action of actions) this.callbacks.registerButton(action.id, action.callback)
    const handle = { bot: this.id, target, mode: mode.id, parts, createdAt: this.now(), edits: 0, content: normalized }
    const result = { handle, report }
    this.ctx.emit?.('send', this, result)
    return result
  }
  async edit(handle, content, options = {}) {
    const mode = this.modes[handle.mode]
    if (!mode) throw new StandalonePlatformError('invalid', `${this.id}: unknown mode "${handle.mode}"`)
    if (typeof this.editPayload !== 'function') {
      if (options.strategy === 'in-place') throw new StandalonePlatformError('invalid', `${this.id}: editPayload not supported`)
      await this.delete(handle)
      return await this.send(handle.target, content, options)
    }
    const normalized = standaloneNormalize(content)
    const report = createStandaloneReport()
    const actions = []
    const nodes = renderTree(normalized.children.filter(c => c.type !== 'quote'), mode, this, handle.target, report, [normalized], 'message', actions)
    const msgs = mode.assemble(nodes, {}, {
      bot: this, target: handle.target, mode: mode.id, limits: mode.limits, ancestors: [normalized], report,
      renders: key => mode.elements.has(key), limit: key => mode.limits?.[key], text: ch => standaloneToText(ch),
      resource: (kind, src, meta) => new StandaloneResourceRef(kind, src, meta), stableId: el => el.key ?? 'message',
      render: ch => renderTree(ch, mode, this, handle.target, report, [normalized], 'message', actions),
      transform: ch => renderTree(standaloneToChildren(ch), mode, this, handle.target, report, [normalized], 'message', actions),
    })
    const prepared = await standalonePrepare(msgs, { adapter: this, target: handle.target, cache: this.resourceCache, fetch: standaloneDefaultFetch, skipUpload: false, signal: options.signal })
    if (prepared.length !== handle.parts.length) {
      if (options.strategy === 'in-place') throw new StandalonePlatformError('invalid', `${this.id}: part count changed`)
      await this.delete(handle)
      return await this.send(handle.target, content, options)
    }
    for (let i = 0; i < prepared.length; i += 1) {
      const payload = mode.serialize(prepared[i], { bot: this, target: handle.target, mode: mode.id, index: i, count: prepared.length, options })
      await this.editPayload(handle.parts[i], payload, handle, options.signal)
      handle.edits += 1
    }
    handle.content = normalized
    const result = { handle, report }
    this.ctx.emit?.('send', this, result)
    return result
  }
  async delete(handle) {
    if (typeof this.deletePart !== 'function') return
    const parts = Array.isArray(handle.parts) ? handle.parts : [{ id: handle.id, kind: 'message', time: this.now() }]
    for (const part of parts) await this.deletePart(part, handle)
  }
}

class StandaloneAdapter extends StandaloneBot {}

function standaloneCreateEditDriver(adapter, options = {}) {
  return {
    strategy: 'edit',
    async open(_first, payload, ctx) {
      const part = await adapter.sendPayload(payload, ctx.target, { index: 0, options: ctx.options, previous: [], ...(ctx.quote ? { quote: ctx.quote } : {}) })
      return { bot: adapter.id, target: ctx.target, mode: ctx.mode, parts: [part], createdAt: options.now?.() ?? Date.now(), edits: 0, content: ctx.content, state: options.state?.(part, payload) }
    },
    async tick(handle, change, ctx) {
      handle.edits += 1
      await adapter.editPayload(handle.parts[0], change.payload, handle, ctx.signal)
    },
    async close(handle, last, ctx) {
      handle.edits += 1
      await adapter.editPayload(handle.parts[0], last.payload, handle, ctx.signal)
    },
    budget(handle) {
      return options.limit === undefined ? {} : { updatesLeft: Math.max(0, options.limit - handle.edits) }
    },
  }
}

// ---------------------------------------------------------------------------
// Export resolved real DSH modules or standalone fallbacks.
// ---------------------------------------------------------------------------

export const hasRealImCore = imCoreMod !== undefined
export const hasRealElement = elementMod !== undefined
export const hasRealSchemastery = schemaMod !== undefined
export const hasRealCordis = cordisMod !== undefined

export const z = schemaMod?.default ?? schemaMod ?? createStandaloneSchemastery()
export const Service = cordisMod?.Service ?? imCoreMod?.Service ?? class { constructor(ctx, name) { this.ctx = ctx; this.name = name } }
Service.init ??= StandaloneServiceSymbol.init
Service.tracker ??= StandaloneServiceSymbol.tracker

export const h = elementMod?.h ?? imCoreMod?.h ?? standaloneH
export const isElement = elementMod?.isElement ?? imCoreMod?.isElement ?? standaloneIsElement
export const normalize = elementMod?.normalize ?? imCoreMod?.normalize ?? standaloneNormalize
export const normalizeChildren = elementMod?.normalizeChildren ?? imCoreMod?.normalizeChildren ?? standaloneNormalizeChildren
export const toText = elementMod?.toText ?? imCoreMod?.toText ?? standaloneToText

export const Adapter = imCoreMod?.Adapter ?? StandaloneAdapter
export const Bot = imCoreMod?.Bot ?? StandaloneBot
export const Status = imCoreMod?.Status ?? StandaloneStatus
export const PlatformError = imCoreMod?.PlatformError ?? StandalonePlatformError
export const StreamLimitError = imCoreMod?.StreamLimitError ?? StandaloneStreamLimitError
export const StrictRenderError = imCoreMod?.StrictRenderError ?? StandaloneStrictRenderError
export const PartialSendError = imCoreMod?.PartialSendError ?? StandalonePartialSendError
export const ResourceRef = imCoreMod?.ResourceRef ?? StandaloneResourceRef
export const MemoryResourceCache = imCoreMod?.MemoryResourceCache ?? StandaloneMemoryResourceCache
export const ElementRegistry = imCoreMod?.ElementRegistry ?? StandaloneElementRegistry
export const defineMode = imCoreMod?.defineMode ?? (() => spec => spec)
export const createEditDriver = imCoreMod?.createEditDriver ?? standaloneCreateEditDriver
export const CallbackRegistry = imCoreMod?.CallbackRegistry ?? StandaloneCallbackRegistry
export const Session = imCoreMod?.Session ?? StandaloneSession
export const Satori = imCoreMod?.Satori

export function createStandaloneContext() {
  const listeners = new Map()
  const services = new Map()
  const effects = []
  const bots = new Proxy([], {
    get(target, prop) {
      if (prop in target || typeof prop === 'symbol') return Reflect.get(target, prop)
      return target.find(bot => bot.id === prop || bot.sid === prop)
    },
  })
  const satori = { uid: 'standalone', _loginSeq: 0, _sessionSeq: 0, bots, elements: new Map() }
  services.set('satori', satori)
  const ctx = {
    satori,
    bots,
    logger: { warn() {}, error() {}, info() {}, debug() {} },
    get: name => services.get(name),
    setService: (name, value) => { services.set(name, value); ctx[name] = value },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(...args) {
      const event = typeof args[0] === 'string' ? args[0] : args[1]
      const payload = typeof args[0] === 'string' ? args.slice(1) : [args[0], ...args.slice(2)]
      for (const fn of Array.from(listeners.get(event) ?? [])) fn(...payload)
    },
    async parallel(...args) {
      const event = typeof args[0] === 'string' ? args[0] : args[1]
      const payload = typeof args[0] === 'string' ? args.slice(1) : [args[0], ...args.slice(2)]
      for (const fn of Array.from(listeners.get(event) ?? [])) await fn(...payload)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    inject(deps, cb) {
      const names = Array.isArray(deps) ? deps : Object.keys(deps ?? {})
      if (names.every(name => services.has(name) || ctx[name] !== undefined)) {
        return cb(ctx)
      }
      return () => {}
    },
    async dispose() {
      for (const fn of effects.splice(0).reverse()) await fn()
    },
  }
  return ctx
}
