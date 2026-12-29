import { randomUUID } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const OFFICIAL_ORIGIN = 'https://api.deepseek.com'
export const OCR_ENDPOINT_PATH = '/v1/tools/ocr'
export const DEFAULT_KEY_REF = 'DEEPSEEK_API_KEY'
export const OCR_PURPOSES = Object.freeze(['text_recognition', 'rich_layout_recognition'])

export const OCR_MAX_BYTES = 100 * 1024 * 1024
export const OCR_TIMEOUT_MS = 175_000
export const OCR_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
export const OCR_MAX_PAGES = 1000
export const OCR_INLINE_MAX = 8_000

export const OCR_PROMPT = [
  'Transcribe all text in this image exactly, in its original language, keeping line breaks and reading order; use Markdown tables for tables.',
  'Then add a line starting with "Image:" that describes in one to three sentences what is not text (photo, chart, diagram, screen layout).',
  'Reply with only that. If there is no text, reply with only the "Image:" line.',
].join(' ')

export const OCR_MIMES = Object.freeze({
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
})

// Upstream errors map to fixed phrases so response bodies never echo keys or payloads.
const STATUS_TEXT = Object.freeze({
  400: 'the request was refused',
  401: 'the DeepSeek API key was not accepted',
  402: 'the account balance is not enough for this call',
  408: 'the upload took too long',
  413: 'the file is too large',
  429: 'too many calls in progress — try again',
  500: 'the service could not process the file',
  503: 'the service is busy — try again later',
  504: 'the service ran out of time',
})

/** Structured error thrown by Bots OCR operations. */
export class OcrError extends Error {
  constructor(message, code = 'ocr/error') {
    super(message)
    this.name = 'OcrError'
    this.code = code
  }
}

function makeErrors(errorCodes) {
  return {
    invalid: message => new OcrError(message, errorCodes?.invalid ?? 'ocr/invalid'),
    unavailable: message => new OcrError(message, errorCodes?.unavailable ?? 'ocr/unavailable'),
    refused: message => new OcrError(message, errorCodes?.refused ?? 'ocr/refused'),
  }
}

const isPlainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function assertPositiveInteger(label, value, invalid) {
  if (!Number.isInteger(value) || value < 1) {
    throw invalid(`${label} must be a positive integer`)
  }
  return value
}

function assertPositiveFinite(label, value, invalid) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalid(`${label} must be a positive finite number`)
  }
  return value
}

function normalizeOrigin(raw, invalid) {
  if (raw === undefined) return OFFICIAL_ORIGIN
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('origin must be a non-empty URL')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw invalid(`Invalid OCR origin URL: ${raw}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw invalid(`Unsupported OCR origin protocol: ${url.protocol}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw invalid('OCR origin URL must not include credentials')
  }
  return raw.replace(/\/+$/, '')
}

function normalizeEndpointPath(raw, invalid) {
  if (raw === undefined) return OCR_ENDPOINT_PATH
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) {
    throw invalid('endpoint path must start with a single "/"')
  }
  return raw
}

function normalizeKeyRef(raw, invalid) {
  if (raw === undefined) return DEFAULT_KEY_REF
  if (typeof raw !== 'string' || raw.trim() === '' || /\s/.test(raw)) {
    throw invalid('keyRef must be a non-empty credential reference name')
  }
  return raw.trim()
}

const statusDetail = status => ` — ${STATUS_TEXT[status] ?? 'the service reported an error'}`

const formatByteLimit = bytes => (bytes >= 1024 * 1024
  ? `${Math.floor(bytes / 1024 / 1024)} MiB`
  : `${bytes} bytes`)

/** Safe filename extracted from a path or display label. */
export const nameOfPath = value => basename(String(value ?? '')) || 'document'

/** Infer MIME type from a filename extension, falling back to `application/octet-stream`. */
export const mimeOfName = (value) => {
  const base = nameOfPath(value)
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return 'application/octet-stream'
  return OCR_MIMES[base.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}

/** Trim text to at most `max` UTF-16 code units without splitting a surrogate pair. */
export const sliceSafe = (text, max) => {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

function concatChunks(chunks) {
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function sanitizeSpillName(name) {
  const safeStem = String(name ?? '')
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64) || 'document'
  return `${safeStem}.ocr.txt`
}

function isSafeSegment(segment) {
  return typeof segment === 'string'
    && segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0')
}

function isWithinPath(baseDir, candidatePath) {
  const rel = relative(resolve(baseDir), resolve(candidatePath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function serviceOf(ctx, override, name) {
  if (override !== undefined) return override
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

/**
 * Build an isolated credential resolver for DeepSeek OCR.
 *
 * When an explicit `resolveKey`, `describeKey`, `credentials`, or
 * `getCredentials` option is passed, it never falls back to `ctx.credentials`,
 * environment variables, or host model routes.
 */
export function createCredentialResolver(options = {}) {
  const errors = makeErrors(options.errorCodes)
  const keyRef = normalizeKeyRef(options.keyRef, errors.invalid)
  const hasExplicitResolver = typeof options.resolveKey === 'function'
  const hasExplicitDescribe = typeof options.describeKey === 'function'
  const hasExplicitStore = options.credentials !== undefined || typeof options.getCredentials === 'function'

  const storeGetter = hasExplicitStore
    ? (typeof options.getCredentials === 'function' ? () => options.getCredentials() : () => options.credentials)
    : () => serviceOf(options.ctx, undefined, 'credentials')

  async function describeKey() {
    if (hasExplicitDescribe) {
      const info = await options.describeKey(keyRef).catch(() => undefined)
      return {
        ref: keyRef,
        configured: info?.configured === true,
        ...(typeof info?.reason === 'string' && info.reason !== '' ? { reason: info.reason } : {}),
      }
    }
    if (hasExplicitResolver) {
      return { ref: keyRef, configured: true }
    }
    const store = storeGetter()
    if (store === undefined || store === null) {
      return { ref: keyRef, configured: false, reason: 'This DSH has no credential store.' }
    }
    if (typeof store.describe === 'function') {
      const info = await store.describe(keyRef).catch(() => undefined)
      return {
        ref: keyRef,
        configured: info?.configured === true,
        ...(typeof info?.reason === 'string' && info.reason !== '' ? { reason: info.reason } : {}),
      }
    }
    if (typeof store.resolve === 'function') {
      return { ref: keyRef, configured: true }
    }
    return { ref: keyRef, configured: false, reason: 'This DSH has no credential store.' }
  }

  async function resolveKey(signal) {
    signal?.throwIfAborted?.()
    if (hasExplicitResolver) {
      if (hasExplicitDescribe) {
        const key = await describeKey()
        if (key.configured !== true) {
          throw errors.unavailable(key.reason ?? `The DeepSeek API key (${key.ref}) is not set. Add it under Settings → Models; these services bill that key directly on api.deepseek.com.`)
        }
      }
      const resolved = await options.resolveKey({ ref: keyRef, signal })
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      if (typeof value !== 'string' || value.trim() === '') {
        throw errors.unavailable(`The DeepSeek API key (${keyRef}) is not set. Add it under Settings → Models; these services bill that key directly on api.deepseek.com.`)
      }
      return value
    }

    const store = storeGetter()
    if (store === undefined || store === null) {
      throw errors.unavailable('This DSH has no credential store.')
    }
    if (typeof store.describe === 'function') {
      const info = await store.describe(keyRef).catch(() => undefined)
      if (info?.configured !== true) {
        throw errors.unavailable(info?.reason ?? `The DeepSeek API key (${keyRef}) is not set. Add it under Settings → Models; these services bill that key directly on api.deepseek.com.`)
      }
    }
    if (typeof store.resolve !== 'function') {
      throw errors.unavailable('This DSH has no credential store.')
    }
    const resolved = await store.resolve(keyRef).catch(() => undefined)
    const value = typeof resolved === 'string' ? resolved : resolved?.value
    if (typeof value !== 'string' || value.trim() === '') {
      throw errors.unavailable(`The DeepSeek API key (${keyRef}) could not be read.`)
    }
    return value
  }

  return { keyRef, describeKey, resolveKey }
}

async function readBoundedResponse(response, maxBytes, refused) {
  const reader = response.body?.getReader?.()
  if (reader === undefined) {
    const whole = new Uint8Array(await response.arrayBuffer())
    if (whole.byteLength > maxBytes) {
      throw refused(`DeepSeek returned more data than expected (over ${formatByteLimit(maxBytes)})`)
    }
    return whole
  }
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        throw refused(`DeepSeek returned more data than expected (over ${formatByteLimit(maxBytes)})`)
      }
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock?.()
  }
  return concatChunks(chunks)
}

/** Format parsed OCR pages into numbered text sections and summary counts. */
export function formatOcrPages(pages, { maxPages = OCR_MAX_PAGES, errorCodes } = {}) {
  const errors = makeErrors(errorCodes)
  if (!Array.isArray(pages) || pages.length === 0) {
    throw errors.refused('Document recognition returned no pages')
  }
  if (pages.length > maxPages) {
    throw errors.refused(`Document recognition returned too many pages (${pages.length}; max ${maxPages})`)
  }
  let charCount = 0
  let hasIncompletePages = false
  const sections = pages.map((page) => {
    const index = typeof page?.index === 'number' ? page.index : '?'
    const cut = page?.finish_reason === 'length'
    if (cut) hasIncompletePages = true
    const text = typeof page?.text === 'string' ? page.text : ''
    charCount += text.length
    return `[page ${index}${cut ? ' — possibly incomplete' : ''}]\n${text}`
  })
  return {
    rawText: sections.join('\n\n'),
    charCount,
    hasIncompletePages,
  }
}

/** Create a standalone `/v1/tools/ocr` HTTP client with credential isolation and size/page bounds. */
export function createOcrClient(options = {}) {
  const errors = makeErrors(options.errorCodes)
  const origin = normalizeOrigin(options.origin, errors.invalid)
  const path = normalizeEndpointPath(options.path, errors.invalid)
  const timeoutMs = assertPositiveFinite('timeoutMs', options.timeoutMs ?? OCR_TIMEOUT_MS, errors.invalid)
  const maxBytes = assertPositiveInteger('maxBytes', options.maxBytes ?? OCR_MAX_BYTES, errors.invalid)
  const maxResponseBytes = assertPositiveInteger('maxResponseBytes', options.maxResponseBytes ?? OCR_MAX_RESPONSE_BYTES, errors.invalid)
  const maxPages = assertPositiveInteger('maxPages', options.maxPages ?? OCR_MAX_PAGES, errors.invalid)
  const lifetimeSignal = options.signal
  const credentialResolver = options.credentialResolver ?? createCredentialResolver(options)

  async function recognize({ bytes, name = 'document', mediaType, purpose = 'text_recognition', signal } = {}) {
    lifetimeSignal?.throwIfAborted?.()
    signal?.throwIfAborted?.()
    const resolvedPurpose = purpose === undefined ? 'text_recognition' : String(purpose)
    if (!OCR_PURPOSES.includes(resolvedPurpose)) {
      throw errors.invalid(`purpose must be ${OCR_PURPOSES.join(' or ')}`)
    }
    if (!(bytes instanceof Uint8Array)) {
      throw errors.invalid('Document bytes must be a Uint8Array')
    }
    if (bytes.byteLength === 0) {
      throw errors.invalid('The document is empty')
    }
    if (bytes.byteLength > maxBytes) {
      throw errors.invalid(`The file is larger than ${formatByteLimit(maxBytes)}`)
    }

    const fetchImpl = options.fetch ?? globalThis.fetch
    if (typeof fetchImpl !== 'function') {
      throw errors.unavailable('Fetch implementation is unavailable')
    }

    const key = await credentialResolver.resolveKey(signal)
    const safeName = nameOfPath(name)
    const resolvedMime = typeof mediaType === 'string' && mediaType !== '' ? mediaType : mimeOfName(safeName)
    const form = new FormData()
    form.append('purpose', resolvedPurpose)
    form.append('file', new Blob([bytes], { type: resolvedMime }), safeName)

    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new Error('DeepSeek did not answer in time')), timeoutMs)
    timer?.unref?.()
    const signals = [lifetimeSignal, deadline.signal, signal].filter(Boolean)
    const combined = signals.length === 1 ? signals[0] : AbortSignal.any(signals)

    let response
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: combined,
        redirect: 'error',
      })
    } catch (error) {
      clearTimeout(timer)
      throw error
    }

    const done = () => {
      clearTimeout(timer)
      void response.body?.cancel?.().catch(() => {})
    }

    if (!response.ok) {
      done()
      throw errors.refused(`Document recognition failed (HTTP ${response.status})${statusDetail(response.status)}`)
    }

    let payloadBytes
    try {
      payloadBytes = await readBoundedResponse(response, maxResponseBytes, errors.refused)
    } finally {
      done()
    }

    let body
    try {
      body = JSON.parse(new TextDecoder().decode(payloadBytes).trim())
    } catch {
      body = undefined
    }
    if (body?.error !== undefined) {
      throw errors.refused('Document recognition failed — the service reported an error')
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw errors.refused(`Document recognition failed: DeepSeek returned no usable answer (HTTP ${response.status})`)
    }

    const pages = Array.isArray(body.pages) ? body.pages : []
    const formatted = formatOcrPages(pages, { maxPages, errorCodes: options.errorCodes })
    if (body.page_count !== undefined && (typeof body.page_count !== 'number' || !Number.isInteger(body.page_count) || body.page_count < 0 || body.page_count > maxPages)) {
      throw errors.refused(`Document recognition reported an invalid page count (${String(body.page_count)}; max ${maxPages})`)
    }
    const pageCount = typeof body.page_count === 'number' ? body.page_count : pages.length

    return {
      id: body.id,
      purpose: body.purpose ?? resolvedPurpose,
      pageCount,
      pages,
      usage: body.usage,
      ...formatted,
    }
  }

  return {
    origin,
    path,
    keyRef: credentialResolver.keyRef,
    timeoutMs,
    maxBytes,
    maxResponseBytes,
    maxPages,
    describeKey: credentialResolver.describeKey,
    resolveKey: credentialResolver.resolveKey,
    recognize,
  }
}

function findSessionAttachment(session, attachmentId, errors) {
  if (session === undefined || typeof session.eventAt !== 'function') {
    throw errors.refused('This file is not an upload in this conversation')
  }
  for (const seq of session.surface?.nodes ?? []) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage?.(event)
    for (const block of message?.content ?? []) {
      if ((block?.type === 'file' || block?.type === 'image') && String(block.attachment?.attachmentId) === attachmentId) {
        return { kind: block.type, ref: block.attachment }
      }
    }
  }
  throw errors.invalid('That attachment is not in this conversation; upload the file or image to the chat, or give a path in your working folder')
}

function isInsideDefaultDataDir(processPath, dshHome, cwd) {
  if (typeof dshHome !== 'string' || dshHome.trim() === '') return false
  const resolvedHome = resolve(dshHome)
  const resolvedTarget = resolve(processPath)
  if (!isWithinPath(resolvedHome, resolvedTarget)) return false
  if (typeof cwd === 'string' && cwd !== '') {
    const resolvedCwd = resolve(cwd)
    if (resolvedCwd !== resolvedHome && isWithinPath(resolvedHome, resolvedCwd) && isWithinPath(resolvedCwd, resolvedTarget)) {
      return false
    }
  }
  return true
}

function validateToolArgs(args, errors) {
  if (!isPlainRecord(args)) {
    throw errors.invalid('Arguments must be a JSON object')
  }
  if (args.path !== undefined && typeof args.path !== 'string') {
    throw errors.invalid('path must be a string')
  }
  if (args.attachment_id !== undefined && typeof args.attachment_id !== 'string') {
    throw errors.invalid('attachment_id must be a string')
  }
  if (typeof args.path === 'string' && args.path.includes('\0')) {
    throw errors.invalid('Invalid path')
  }
  if (typeof args.attachment_id === 'string' && args.attachment_id.includes('\0')) {
    throw errors.invalid('Invalid attachment_id')
  }
  const path = typeof args.path === 'string' && args.path.trim() !== '' ? args.path : undefined
  const attachmentId = typeof args.attachment_id === 'string' && args.attachment_id !== '' ? args.attachment_id : undefined
  if ((path === undefined) === (attachmentId === undefined)) {
    throw errors.invalid('Give exactly one of path or attachment_id')
  }
  const purpose = args.purpose === undefined ? 'text_recognition' : String(args.purpose)
  if (!OCR_PURPOSES.includes(purpose)) {
    throw errors.invalid(`purpose must be ${OCR_PURPOSES.join(' or ')}`)
  }
  return { path, attachmentId, purpose }
}

async function readOcrInput({ path, attachmentId, exec, ctx, options, maxBytes, errors }) {
  const signal = exec?.signal
  if (attachmentId !== undefined) {
    const attachments = serviceOf(ctx, options.attachments, 'attachments')
    if (attachments === undefined) {
      throw errors.unavailable('This DSH cannot read uploaded files')
    }
    const found = findSessionAttachment(exec?.agent?.session, attachmentId, errors)
    if (found.kind === 'image') {
      if (typeof attachments.readImage !== 'function') {
        throw errors.unavailable('This DSH cannot read uploaded images')
      }
      const { data, ref } = await attachments.readImage(found.ref, signal)
      if (!(data instanceof Uint8Array) || data.byteLength === 0) {
        throw errors.invalid('The uploaded image is empty')
      }
      if (data.byteLength > maxBytes) {
        throw errors.invalid(`The image is larger than ${formatByteLimit(maxBytes)}`)
      }
      const mediaType = typeof ref?.mediaType === 'string' && ref.mediaType !== '' ? ref.mediaType : 'image/png'
      const ext = mediaType.split('/')[1]?.replace(/[^a-z]+/g, '') || 'png'
      return { bytes: data, name: nameOfPath(ref?.name ?? `image.${ext}`), mediaType }
    }
    if (typeof attachments.readFileStream !== 'function') {
      throw errors.unavailable('This DSH cannot read uploaded files')
    }
    const chunks = []
    let size = 0
    for await (const chunk of attachments.readFileStream(found.ref, signal)) {
      size += chunk.byteLength
      if (size > maxBytes) {
        throw errors.invalid(`The file is larger than ${formatByteLimit(maxBytes)}`)
      }
      chunks.push(chunk)
    }
    if (size === 0) throw errors.invalid('The uploaded file is empty')
    return {
      bytes: concatChunks(chunks),
      name: nameOfPath(found.ref?.name ?? 'document'),
      mediaType: mimeOfName(found.ref?.name ?? ''),
    }
  }

  const fs = serviceOf(ctx, options.fs, 'fs')
  if (fs === undefined) {
    throw errors.unavailable('This DSH cannot read workspace files here')
  }
  const workingDirectory = serviceOf(ctx, options.workingDirectory, 'workingDirectory')
  const cwd = typeof workingDirectory?.ensure === 'function' && exec?.agent !== undefined
    ? await workingDirectory.ensure(exec.agent, signal)
    : undefined
  const target = await fs.resolve(path, { ...(cwd !== undefined ? { cwd } : {}), signal })
  const info = await fs.stat(target, signal)
  if (info === undefined) throw errors.invalid(`There is no file at ${path}`)
  if (info.type !== 'file') throw errors.invalid(`${path} is not a file`)
  if (typeof info.size === 'number' && info.size > maxBytes) {
    throw errors.invalid(`The file is larger than ${formatByteLimit(maxBytes)}`)
  }
  const processPath = typeof fs.processPath === 'function' ? fs.processPath(target) : target.displayPath
  const blocked = typeof options.inData === 'function'
    ? await options.inData(processPath)
    : isInsideDefaultDataDir(processPath, options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), cwd)
  if (blocked) {
    throw errors.invalid(`${path} is inside DeepSeek Harness or team data, which cannot be read`)
  }
  if (typeof options.allowPath === 'function') {
    const allowed = await options.allowPath(processPath, { exec, cwd })
    if (allowed !== true) {
      throw errors.invalid(`${path} is outside this Bot's allowed workspace folders — ask the user to add or drag the file into the chat, or share its folder in settings; do not probe with other tools`)
    }
  }
  const bytes = await fs.readBytes(target, signal, maxBytes)
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw errors.invalid(`${path} is empty`)
  }
  if (bytes.byteLength > maxBytes) {
    throw errors.invalid(`The file is larger than ${formatByteLimit(maxBytes)}`)
  }
  return { bytes, name: nameOfPath(processPath), mediaType: mimeOfName(processPath) }
}

async function writeContainedSpillFile({ baseDir, targetDir, text, suggestedName, warn }) {
  if (!isWithinPath(baseDir, targetDir)) return undefined
  const locator = join(targetDir, `${randomUUID()}-${suggestedName}`)
  if (!isWithinPath(targetDir, locator) || resolve(dirname(locator)) !== resolve(targetDir)) return undefined
  try {
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
    const [realBase, realTarget] = await Promise.all([realpath(baseDir), realpath(targetDir)])
    if (!isWithinPath(realBase, realTarget)) {
      throw new Error('OCR spill target escaped base directory')
    }
    await writeFile(locator, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return {
      locator,
      bytes: Buffer.byteLength(text, 'utf8'),
      retrievalHint: 'Use read with offset/limit, or grep this path to search within it.',
    }
  } catch (error) {
    warn?.('ds-bot: OCR result spill into private workspace failed: %s', error)
    return undefined
  }
}

async function spillPrivate({ ownerId, sessionId, workDir, readOnly, text, suggestedName, warn }) {
  if (readOnly === true) return { privateTruncated: true }
  if (typeof workDir !== 'string' || workDir.trim() === '') return { privateTruncated: true }
  if (!isSafeSegment(ownerId) || !isSafeSegment(sessionId)) return { privateTruncated: true }
  const dir = join(workDir, '.ocr', ownerId, sessionId)
  if (resolve(dir) === resolve(workDir)) return { privateTruncated: true }
  const written = await writeContainedSpillFile({ baseDir: workDir, targetDir: dir, text, suggestedName, warn })
  if (written === undefined) return { privateTruncated: true }
  return written
}

async function spillOcrResult({ exec, ctx, options, text, name, spillPolicy, warn }) {
  const sessionId = exec?.agent?.session?.id
  const isPrivate = spillPolicy?.isPrivate === true
  if (sessionId === undefined) return isPrivate ? { privateTruncated: true } : undefined
  const suggestedName = sanitizeSpillName(name)

  // Private spills stay isolated under the caller's own work directory and never
  // touch the shared spill store even if a private owner is removed mid-flight.
  if (isPrivate) {
    return spillPrivate({
      ownerId: spillPolicy.ownerId,
      sessionId,
      workDir: spillPolicy.workDir,
      readOnly: spillPolicy.readOnly,
      text,
      suggestedName,
      warn,
    })
  }

  const store = serviceOf(ctx, options.spillStore, 'spillStore')
  if (store !== undefined && typeof store.saveText === 'function') {
    try {
      return await store.saveText({
        owner: { sessionId },
        source: { kind: 'tool', toolName: 'read_document', callId: exec?.callId ?? 'read_document', label: name },
        suggestedName,
        content: text,
      })
    } catch (error) {
      warn?.('ds-bot: OCR result spill failed: %s', error)
      return undefined
    }
  }

  if (typeof options.spillDir === 'string' && options.spillDir.trim() !== '' && isSafeSegment(sessionId)) {
    return writeContainedSpillFile({
      baseDir: options.spillDir,
      targetDir: join(options.spillDir, sessionId),
      text,
      suggestedName,
      warn,
    })
  }

  return undefined
}

/**
 * Create the DSH `read_document` tool backed by DeepSeek `/v1/tools/ocr`.
 */
export function createOcrTool(options = {}) {
  const errors = makeErrors(options.errorCodes)
  const client = options.client ?? createOcrClient(options)
  const maxBytes = assertPositiveInteger('maxBytes', options.maxBytes ?? client.maxBytes ?? OCR_MAX_BYTES, errors.invalid)
  const inlineMaxChars = assertPositiveInteger('inlineMaxChars', options.inlineMaxChars ?? OCR_INLINE_MAX, errors.invalid)
  const timeoutMs = assertPositiveFinite('timeoutMs', options.timeoutMs ?? client.timeoutMs ?? OCR_TIMEOUT_MS, errors.invalid)
  const warn = options.warn ?? ((format, ...args) => options.ctx?.logger?.warn?.(format, ...args))

  const parametersPropMap = {
    path: {
      type: 'string',
      description: 'Path of a file in your working folder; a relative path starts in that folder. For an uploaded file or image, use attachment_id',
    },
    attachment_id: {
      type: 'string',
      description: 'attachmentId of a file or image uploaded to this conversation; the only way to read an upload with this tool',
    },
    purpose: {
      type: 'string',
      enum: [...OCR_PURPOSES],
      description: '"text_recognition" (default): direct text extraction for text documents, page recognition otherwise. "rich_layout_recognition": every page recognized with layout and figure locations',
    },
  }

  const output = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }

  const description = 'Read the text of a document or scanned file — PDF, Word, PowerPoint, or an image of a page — with DeepSeek\'s document recognition (a paid call on your DeepSeek API key). Give exactly one of path or attachment_id. The text comes back page by page; a long result is also written to a file you can read.'

  async function execute(args, exec = {}) {
    if (typeof options.isEnabled === 'function' && await options.isEnabled(exec) !== true) {
      throw errors.unavailable('DeepSeek document recognition is off. Ask the user to turn it on in settings.')
    }
    if (typeof options.authorize === 'function') {
      const refusal = await options.authorize(exec)
      if (typeof refusal === 'string' && refusal !== '') return refusal
    }

    const parsed = validateToolArgs(args, errors)
    // Snapshot privacy ownership before network I/O so an in-flight deletion
    // cannot downgrade private spill containment to a shared store.
    const spillPolicy = typeof options.resolveSpillPolicy === 'function'
      ? await options.resolveSpillPolicy(exec)
      : undefined
    const input = await readOcrInput({
      path: parsed.path,
      attachmentId: parsed.attachmentId,
      exec,
      ctx: options.ctx,
      options,
      maxBytes,
      errors,
    })

    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
    const redactedName = typeof options.redactName === 'function'
      ? options.redactName(sessionId, input.name)
      : input.name
    const displayName = typeof redactedName === 'string' && redactedName.trim() !== ''
      ? redactedName
      : 'document'

    const result = await client.recognize({
      bytes: input.bytes,
      name: displayName,
      mediaType: input.mediaType,
      purpose: parsed.purpose,
      signal: exec?.signal,
    })

    const whole = typeof options.redactText === 'function'
      ? options.redactText(sessionId, result.rawText)
      : result.rawText
    const head = [
      `Recognized ${displayName} on ${client.origin.replace(/^https?:\/\//, '')}: ${result.pageCount} page${result.pageCount === 1 ? '' : 's'}, ${result.charCount} characters.`,
    ]
    if (result.hasIncompletePages) {
      head.push('Pages marked "possibly incomplete" were cut at the service\'s per-page output limit.')
    }
    if (whole.length <= inlineMaxChars) return `${head.join(' ')}\n\n${whole}`

    const spilled = await spillOcrResult({
      exec,
      ctx: options.ctx,
      options,
      text: whole,
      name: displayName,
      spillPolicy,
      warn,
    })

    if (spilled?.privateTruncated === true) {
      const preview = sliceSafe(whole, inlineMaxChars)
      const label = spillPolicy?.privateLabel ?? 'private session'
      return `${head.join(' ')} Showing the first ${preview.length} characters; the rest was omitted because this ${label} could not save a private copy.\n\n${preview}\n\n[... ${whole.length - preview.length} more characters omitted]`
    }
    if (spilled === undefined) {
      return `${head.join(' ')} The full result is below; this DSH could not file a copy for later.\n\n${whole}`
    }

    const preview = sliceSafe(whole, inlineMaxChars)
    const hint = typeof spilled.retrievalHint === 'string' && spilled.retrievalHint !== ''
      ? ` ${spilled.retrievalHint}`
      : ''
    return `${head.join(' ')} The full result was saved to ${JSON.stringify(String(spilled.locator))} (${spilled.bytes} bytes).${hint}\n\n${preview}\n\n[... ${whole.length - preview.length} more characters in the saved result]`
  }

  if (typeof options.defineTool === 'function') {
    return options.defineTool({
      name: 'read_document',
      description,
      parameters: parametersPropMap,
      output,
      timeoutMs,
      ...(options.host !== undefined ? { host: options.host } : {}),
      execute,
    })
  }

  return {
    name: 'read_document',
    description,
    parameters: {
      type: 'object',
      properties: parametersPropMap,
    },
    output,
    timeoutMs,
    ...(options.host !== undefined ? { host: options.host } : {}),
    execute,
  }
}
