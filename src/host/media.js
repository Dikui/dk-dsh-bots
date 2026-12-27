// Active media & avatar endpoints used by the DSH desktop client and host history scanners:
// - `avatar` + `rt.slimAvatars` (reference-cached Bot/group profile photos)
// - `image` (attachment image & preview reads with bounded chunking and subagent ancestry checks)
// - `file-download` (presented file & attachment downloads via `src/shared/file-chunks.js`)
// - `isUnreadableHistoryPartError` (permanent vs transient session-log error classifier)
import { createHash } from 'node:crypto'
import { open, readFile, stat } from 'node:fs/promises'
import { HISTORY_TIMEOUT_MS, SOURCE_KIND } from './constants.js'
import { PREVIEW_EDGE, previewImage } from './preview.js'
import { addressOf } from './session-follow.js'
import { serviceOf } from './services.js'

const RAW_BYTES = Symbol.for('dsbot.host.rawBytes')
// Chat photo previews kept in memory, about 50 KB each.
const PREVIEWS_KEPT = 200
const AVATAR_REF_MAX = 64
const IMAGE_LOCATOR_TTL = 5 * 60_000
const IMAGE_LOCATORS_KEPT = 500
const IMAGE_INLINE_MAX_BINARY = Math.floor(2.5 * 1024 * 1024)
const IMAGE_INLINE_MAX_BASE64 = Math.floor(2.2 * 1024 * 1024)
const MAX_SUBAGENT_DEPTH = 16
const FILE_DOWNLOAD_MAX = 16 * 1024 * 1024
const FILE_CHUNK_BYTES = 512 * 1024
const FILE_LOCATOR_TTL = 60_000
const FILE_LOCATORS_KEPT = 200
const FILE_MIMES = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
}

const ABORT_OR_TIMEOUT_CODES = new Set(['ABORT_ERR', 'SESSION_QUERY_ABORTED', 'gateway/cancelled', 'ETIMEDOUT'])
const UNREADABLE_HISTORY_CODES = new Set([
  'session/not-found',
  'SESSION_QUERY_SESSION_NOT_FOUND',
  'SESSION_QUERY_CORRUPT_SESSION',
  'SESSION_QUERY_INVALID_SURFACE',
  'SESSION_QUERY_SOURCE_CONFLICT',
  'session/log_unreadable',
])
const UNREADABLE_HISTORY_NAMES = new Set([
  'SessionPersistenceNotFoundError',
  'SessionPersistenceCorruptionError',
  'SessionFormatError',
  'SessionFormatUnsupportedError',
])
// Permanent on-disk header/identity corruption messages that DSH 0.2.2-rc.5
// `dsh-session-persistence-jsonl` throws as plain `Error` (no errno/code),
// which `dsh-session-query` wraps in `SESSION_QUERY_PERSISTENCE_FAILED`.
const PERMANENT_PERSISTENCE_CAUSE_RE = /^(?:corrupt session log\b|session generation filename identifies v\d+, but its header identifies v\d+|session header uses retired policy baseline fields)/i
const DUPLICATE_SESSION_ID_RE = /^duplicate JSONL session id "([\s\S]+)" appears in multiple project directories$/
const LEGACY_FLAT_LAYOUT_RE = /^session artifact "(?:\\.|[^"\\])+" uses the unsupported flat-file layout\b/
const ENCODING_MISMATCH_RE = /^session artifact "(?:\\.|[^"\\])+" uses \.jsonl(?:\.zstd)?, but this backend is configured for compression\b/
const RETIRED_POLICY_BASELINE_RE = /^session header uses retired policy baseline fields\b/i
const GENERATION_VERSION_MISMATCH_RE = /^session generation filename identifies v\d+, but its header identifies v\d+/i
const UNSUPPORTED_MIGRATION_RE = /(?:;\s*source v\d+ artifact remains unchanged\b|conflicts with its parent catalog\b)/i
const CORRUPT_LOG_PATH_RE = /^corrupt session log "([\s\S]+?)": /
const RAW_LOG_CAPTURE_RE = /\(raw log: ([\s\S]+?\.jsonl(?:\.zstd)?)\)$/
const GEN_VERSION_SUFFIX_RE = /\.v(\d+)\.jsonl(?:\.zstd)?$/
const SQLITE_TRANSIENT_OR_IO_CODE_RE = /^SQLITE_(?:BUSY|LOCKED|IOERR|NOMEM|FULL|PROTOCOL|INTERRUPT|ABORT|CANTOPEN|READONLY)/

function isHistoricalRawLog(rawPath) {
  const match = GEN_VERSION_SUFFIX_RE.exec(rawPath)
  if (match === null) return /\.jsonl(?:\.zstd)?$/.test(rawPath)
  return Number(match[1]) < 4
}

function collectErrorChain(error) {
  const nodes = []
  const seen = new Set()
  const stack = [error]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined || current === null || typeof current !== 'object') continue
    if (seen.has(current)) continue
    seen.add(current)
    nodes.push(current)
    if (Array.isArray(current.errors)) {
      for (let i = current.errors.length - 1; i >= 0; i -= 1) stack.push(current.errors[i])
    }
    if (current.cause !== undefined && current.cause !== null) stack.push(current.cause)
  }
  return nodes
}

function isCompressionDecodeError(node) {
  return typeof node?.code === 'string' && (
    node.code.startsWith('ZSTD_')
    || node.code.startsWith('ERR_ZSTD')
    || node.code.startsWith('Z_')
  )
}

function isAbortOrTimeoutNode(node) {
  if (node?.name === 'AbortError' || node?.name === 'TimeoutError') return true
  return typeof node?.code === 'string' && ABORT_OR_TIMEOUT_CODES.has(node.code)
}

function isSystemOrSqliteError(node) {
  if (node === undefined || node === null || typeof node !== 'object') return false
  if (isCompressionDecodeError(node)) return false
  if (typeof node.syscall === 'string') return true
  if (typeof node.errcode === 'number') return true
  if (typeof node.code === 'string') {
    if (node.code === 'ERR_SQLITE_ERROR' || SQLITE_TRANSIENT_OR_IO_CODE_RE.test(node.code)) return true
    if (/^E(?!RR_)[A-Z0-9_]+$/.test(node.code)) return true
  }
  return typeof node.errno === 'number'
}

// Distinguishes permanently unreadable/missing persisted session logs for the
// target `sessionId` from transient, timeout/abort, OS/SQLite I/O, whole-root
// misconfiguration (encoding mismatch / flat-file layout), or cross-session
// migration scan failures against DSH's `sessionController.events()` contract.
export function isUnreadableHistoryPartError(error, signal, sessionId) {
  if (signal?.aborted === true) return false
  if (error === undefined || error === null || typeof error !== 'object') return false

  const chain = collectErrorChain(error)
  // 1. Transient / abort / OS / SQLite failures anywhere in the cause chain ALWAYS win.
  for (const node of chain) {
    if (isAbortOrTimeoutNode(node) || isSystemOrSqliteError(node)) return false
  }

  // 2. Reject whole-root misconfiguration or cross-session corpus-scan failures.
  let historicalRawLogPath
  for (const node of chain) {
    const msg = String(node.message ?? '')
    const rawMatch = RAW_LOG_CAPTURE_RE.exec(msg)
    if (ENCODING_MISMATCH_RE.test(msg) || LEGACY_FLAT_LAYOUT_RE.test(msg)) return false
    if (node.name === 'SessionFormatUnsupportedError' || node.name === 'SessionFormatUnsupportedMigrationError') {
      const msgWithoutRawLog = rawMatch !== null ? msg.slice(0, rawMatch.index).trimEnd() : msg
      if (UNSUPPORTED_MIGRATION_RE.test(msgWithoutRawLog)) return false
      if (rawMatch !== null && isHistoricalRawLog(rawMatch[1])) return false
    }
    const dupMatch = DUPLICATE_SESSION_ID_RE.exec(msg)
    if (dupMatch !== null && typeof sessionId === 'string' && sessionId !== '' && dupMatch[1] !== sessionId) {
      return false
    }
    if (node.name === 'SessionPersistenceCorruptionError' && rawMatch !== null && isHistoricalRawLog(rawMatch[1])) {
      historicalRawLogPath = rawMatch[1]
    }
  }
  if (historicalRawLogPath !== undefined) {
    for (let i = 1; i < chain.length; i += 1) {
      const msg = String(chain[i].message ?? '')
      if (RETIRED_POLICY_BASELINE_RE.test(msg) || GENERATION_VERSION_MISMATCH_RE.test(msg)) {
        return false
      }
      const pathMatch = CORRUPT_LOG_PATH_RE.exec(msg)
      if (pathMatch !== null && pathMatch[1] !== historicalRawLogPath) {
        return false
      }
    }
  }

  const code = typeof error.code === 'string' ? error.code : undefined
  if (code !== undefined) {
    if (UNREADABLE_HISTORY_CODES.has(code)) return true
    if (code === 'SESSION_QUERY_PERSISTENCE_FAILED') {
      const cause = error.cause
      if (cause === undefined || cause === null || typeof cause !== 'object') return false
      if (typeof cause.name === 'string' && UNREADABLE_HISTORY_NAMES.has(cause.name)) return true
      if (typeof cause.code === 'string' && UNREADABLE_HISTORY_CODES.has(cause.code)) return true
      if (cause.code === undefined) {
        const causeMsg = String(cause.message ?? '')
        if (PERMANENT_PERSISTENCE_CAUSE_RE.test(causeMsg)) return true
        const dupMatch = DUPLICATE_SESSION_ID_RE.exec(causeMsg)
        if (dupMatch !== null && (typeof sessionId !== 'string' || sessionId === '' || dupMatch[1] === sessionId)) {
          return true
        }
      }
      return false
    }
    return false
  }

  return typeof error.name === 'string' && UNREADABLE_HISTORY_NAMES.has(error.name)
}

// DSH names an image's type `mediaType`; older records said `mime`.
const mediaOf = attachment => attachment?.mediaType ?? attachment?.mime ?? attachment?.mimeType
const avatarRefCache = new Map()
export const clearAvatarRefCache = () => { avatarRefCache.clear() }
export const avatarRef = (image) => {
  if (typeof image !== 'string') return createHash('sha256').update(image).digest('hex').slice(0, 16)
  let ref = avatarRefCache.get(image)
  if (ref !== undefined) {
    avatarRefCache.delete(image)
    avatarRefCache.set(image, ref)
    return ref
  }
  ref = createHash('sha256').update(image).digest('hex').slice(0, 16)
  avatarRefCache.set(image, ref)
  if (avatarRefCache.size > AVATAR_REF_MAX) avatarRefCache.delete(avatarRefCache.keys().next().value)
  return ref
}

const nameOf = value => String(value).split(/[\\/]/).pop() || 'file'
const mimeOf = value => FILE_MIMES[(nameOf(value).split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream'
const tooLarge = () => Object.assign(new Error('This file is too large to save here (over 16 MB)'), { code: 'bot/refused' })
const unavailable = () => Object.assign(new Error('This file is no longer available'), { code: 'bot/not-found' })

export function install(rt) {
  const { ctx } = rt

  ctx.effect?.(() => () => {
    clearAvatarRefCache()
  }, 'ds-bot: media cache cleanup')

  // A state answer with each photo replaced by its reference; `avatar` sends the image.
  const avatarByRef = entry => {
    const image = entry.avatar?.image
    return typeof image === 'string'
      ? { ...entry, avatar: { ...entry.avatar, image: undefined, imageRef: avatarRef(image) } }
      : entry
  }
  rt.slimAvatars = value => ({
    ...value,
    bots: value.bots.map(avatarByRef),
    rooms: value.rooms.map(avatarByRef),
  })

  function avatar(body) {
    if (body.botId === undefined && typeof body.roomId === 'string') {
      const room = rt.roomOf(body.roomId)
      if (room === undefined) throw Object.assign(new Error('Unknown group chat'), { code: 'bot/not-found' })
      const image = room.avatar?.image
      return typeof image === 'string' ? { roomId: room.id, ref: avatarRef(image), image } : { roomId: room.id, ref: null, image: null }
    }
    const bot = rt.botOf(String(body.botId ?? ''))
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const image = bot.avatar?.image
    return typeof image === 'string' ? { botId: bot.id, ref: avatarRef(image), image } : { botId: bot.id, ref: null, image: null }
  }

  // Previews by attachment id, least recently used first; null for a photo sent whole.
  const previews = new Map()
  const imageLocators = new Map()
  const fileLocators = new Map()
  const keep = (key, small) => {
    previews.delete(key)
    previews.set(key, small)
    while (previews.size > PREVIEWS_KEPT) previews.delete(previews.keys().next().value)
  }
  const keepImageLocator = (key, targetId, block) => {
    imageLocators.delete(key)
    imageLocators.set(key, { targetId, block, expires: Date.now() + IMAGE_LOCATOR_TTL })
    while (imageLocators.size > IMAGE_LOCATORS_KEPT) imageLocators.delete(imageLocators.keys().next().value)
  }
  const encodePayloadBytes = (field, buf, wantBinary) => (wantBinary
    ? { [RAW_BYTES]: buf }
    : { [field]: buf.toString('base64') })
  const shown = (key, wantBinary = false) => {
    const small = previews.get(key)
    keep(key, small)
    return { mime: 'image/jpeg', preview: true, ...encodePayloadBytes('data', small, wantBinary) }
  }

  const throughSeqOf = async (targetId) => {
    const live = ctx.sessions?.get?.(targetId) ?? serviceOf(ctx, 'agents')?.get?.(targetId)?.session
    const rawLive = live?.seq
    if (typeof rawLive === 'number' && Number.isSafeInteger(rawLive) && rawLive >= 0) return rawLive - 1
    if (rt.readSessionSeq !== undefined) {
      const seq = await rt.readSessionSeq(targetId).catch(() => undefined)
      return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq - 1 : undefined
    }
    if (typeof rt.resolveAgent !== 'function') return undefined
    const agent = await rt.resolveLiveAgent?.(targetId).catch(() => undefined)
    const rawSeq = agent?.session?.seq
    return typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq - 1 : undefined
  }

  const eventContentBlocks = (event) => {
    const out = []
    if (Array.isArray(event?.data?.content)) out.push(...event.data.content)
    if (Array.isArray(event?.data?.message?.content)) out.push(...event.data.message.content)
    if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
      for (const item of event.data.inserted) {
        if (Array.isArray(item?.content)) out.push(...item.content)
      }
    }
    return out
  }

  const resolveKnownOwner = (id) => {
    const room = rt.roomOf(id) ?? rt.roomOf(rt.pastOwners.get(id)?.roomId)
    const botId = room === undefined
      ? rt.chatOwners.get(id) ?? rt.pastOwners.get(id)?.botId ?? rt.taskOwners?.get(id)?.botId ?? rt.groupOwners?.get(id)?.botId
      : undefined
    const ok = botId !== undefined || room !== undefined
    return { room, botId, ok }
  }

  function encodeImageReply(field, bytes, mime, { wantBinary = false, offset, chunkable = false, remote = false, extra = {} } = {}) {
    const inlineMax = wantBinary ? IMAGE_INLINE_MAX_BINARY : IMAGE_INLINE_MAX_BASE64
    if (offset !== undefined) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
        throw Object.assign(new Error('Invalid image offset'), { code: 'bot/invalid' })
      }
      const nextOffset = Math.min(bytes.length, offset + FILE_CHUNK_BYTES)
      const slice = bytes.subarray(offset, nextOffset)
      return {
        mime,
        size: bytes.length,
        nextOffset,
        done: nextOffset === bytes.length,
        ...extra,
        ...encodePayloadBytes(field, slice, wantBinary),
      }
    }
    if (bytes.length > inlineMax && (chunkable || remote)) {
      if (chunkable) {
        const nextOffset = Math.min(bytes.length, FILE_CHUNK_BYTES)
        return {
          mime,
          size: bytes.length,
          nextOffset,
          done: nextOffset === bytes.length,
          ...extra,
          ...encodePayloadBytes(field, bytes.subarray(0, nextOffset), wantBinary),
        }
      }
      throw Object.assign(new Error('Image is too large for a single frame'), { code: 'bot/refused' })
    }
    return { mime, ...extra, ...encodePayloadBytes(field, bytes, wantBinary) }
  }

  async function serveImageBlock(block, wantPreview, attachments, wantBinary = false, chunkOpts = {}) {
    const key = String(block.attachment.attachmentId)
    const hasCachedPreview = wantPreview && chunkOpts.offset === undefined && previews.has(key)
    if (hasCachedPreview) {
      if (previews.get(key) !== null) return shown(key, wantBinary)
      keep(key, null)
    }
    const bytes = Buffer.from((await attachments.readImage(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))).data)
    const mime = mediaOf(block.attachment) ?? 'image/png'
    const { width, height } = block.attachment
    if (wantPreview && chunkOpts.offset === undefined && !hasCachedPreview && !(Math.max(width, height) <= PREVIEW_EDGE)) {
      let transientError = false
      const small = await previewImage(bytes, mime, `att:${key}`).catch(() => {
        transientError = true
        return null
      })
      if (!transientError) keep(key, small)
      if (small !== null) return shown(key, wantBinary)
    }
    return encodeImageReply('data', bytes, mime, {
      wantBinary,
      offset: chunkOpts.offset,
      chunkable: chunkOpts.chunkable === true,
      remote: chunkOpts.remote === true,
    })
  }

  async function scanAddressForImage(address, throughSeq, attachmentId, wantPreview, attachments, { wantBinary = false, onFound, chunkOpts = {}, skipUnreadable = false } = {}) {
    let beforeSeq
    for (;;) {
      const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
      let page
      try {
        page = await ctx.sessionController.events({
          address,
          ...(throughSeq !== undefined ? { throughSeq } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          maxMessages: 500,
        }, signal)
      } catch (error) {
        if (skipUnreadable && isUnreadableHistoryPartError(error, signal, address?.sessionId)) {
          rt.warn?.('ds-bot: skipping unreadable history part %s while scanning for image: %s', address?.sessionId, error?.message ?? error)
          return null
        }
        throw error
      }
      for (const record of page.records) {
        for (const block of eventContentBlocks(record.event)) {
          if (block?.type === 'image' && String(block.attachment?.attachmentId) === String(attachmentId)) {
            onFound?.(block)
            return await serveImageBlock(block, wantPreview, attachments, wantBinary, chunkOpts)
          }
        }
      }
      if (page.hasMore !== true) break
      beforeSeq = page.records[0]?.event?.seq
      if (beforeSeq === undefined) break
    }
    return null
  }

  async function verifySubagentAncestry(parent, rawAncestors) {
    if (resolveKnownOwner(parent).ok) return true

    let currentId = parent
    const seen = new Set()
    while (currentId && seen.size < MAX_SUBAGENT_DEPTH) {
      if (resolveKnownOwner(currentId).ok) return true
      if (seen.has(currentId)) break
      seen.add(currentId)
      const live = ctx.sessions?.get?.(currentId)
      const up = live?.header?.parentSession
      if (typeof up !== 'string' || up === '' || live?.header?.origin !== 'subagent') break
      currentId = up
    }

    if (!Array.isArray(rawAncestors) || rawAncestors.length < 2 || rawAncestors.length > MAX_SUBAGENT_DEPTH) {
      return false
    }
    const hops = rawAncestors.map((item) => {
      if (typeof item === 'string') return { sessionId: item.trim(), mode: undefined }
      return {
        sessionId: typeof item?.sessionId === 'string' ? item.sessionId.trim() : '',
        mode: typeof item?.mode === 'string' && item.mode.trim() !== '' ? item.mode.trim() : undefined,
      }
    })
    if (hops.some(hop => hop.sessionId === '') || hops.at(-1)?.sessionId !== parent) return false
    if (!resolveKnownOwner(hops[0].sessionId).ok) return false
    for (let i = 1; i < hops.length; i += 1) {
      const hopAddr = addressOf({ sessionId: hops[i].sessionId, parent: hops[i - 1].sessionId, mode: hops[i].mode })
      try {
        await ctx.sessionController.events({ address: hopAddr, maxMessages: 1 }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
      } catch {
        return false
      }
    }
    return true
  }

  async function image(body, options = {}) {
    const sessionId = String(body.sessionId ?? '')
    const parent = typeof body.parent === 'string' && body.parent.trim() !== '' ? body.parent.trim() : undefined
    const mode = typeof body.mode === 'string' && body.mode.trim() !== '' ? body.mode.trim() : undefined
    const wantBinary = options?.supportsBinary === true && body.binary === true
    const chunkOpts = { offset: body.offset, chunkable: body.chunkable === true, remote: options?.remote === true }
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) throw Object.assign(new Error('Attachments unavailable'), { code: 'bot/refused' })

    if (parent !== undefined) {
      const allowed = await verifySubagentAncestry(parent, body.ancestors)
      if (!allowed) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
      const address = addressOf({ sessionId, parent, mode })
      const found = await scanAddressForImage(address, undefined, body.attachmentId, body.preview === true, attachments, { wantBinary, chunkOpts })
      if (found) return found
      throw Object.assign(new Error('Unknown attachment'), { code: 'bot/not-found' })
    }

    const { room, botId, ok } = resolveKnownOwner(sessionId)
    if (!ok) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const wantedId = String(body.attachmentId)
    const sessions = [...new Set([
      ...(room !== undefined ? [rt.sessionOfRoom(room)] : []),
      sessionId,
      ...rt.partsOf(botId, room?.id).map(part => part.sessionId).reverse(),
    ])]
    const locatorKey = `${sessionId}\n${wantedId}`
    const cachedLocator = imageLocators.get(locatorKey)
    if (cachedLocator !== undefined && cachedLocator.expires > Date.now() && sessions.includes(cachedLocator.targetId)) {
      imageLocators.delete(locatorKey)
      imageLocators.set(locatorKey, cachedLocator)
      return await serveImageBlock(cachedLocator.block, body.preview === true, attachments, wantBinary, chunkOpts)
    }
    const liveAgents = serviceOf(ctx, 'agents')
    const projections = serviceOf(ctx, 'sessionProjections')
    const liveSessions = serviceOf(ctx, 'sessions')
    for (const targetId of sessions) {
      const liveAgent = liveAgents?.get?.(targetId)
      const queuedMsgs = liveAgent
        ? [...(liveAgent.inbox?.nextTurn ?? []), ...(liveAgent.inbox?.nextStep ?? [])]
        : (() => {
            const retained = liveSessions?.list?.()?.find?.(item => item?.id === targetId)
            if (!retained || typeof projections?.snapshot !== 'function') return []
            try {
              const inbox = projections.snapshot(retained, ['inbox']).values?.inbox
              return [...(inbox?.['next-turn'] ?? []), ...(inbox?.['next-step'] ?? [])]
            } catch {
              return []
            }
          })()
      for (const msg of queuedMsgs) {
        const content = Array.isArray(msg?.content) ? msg.content : []
        for (const block of content) {
          if (block?.type === 'image' && String(block.attachment?.attachmentId) === wantedId) {
            return await serveImageBlock(block, body.preview === true, attachments, wantBinary, chunkOpts)
          }
        }
      }
    }
    for (const targetId of sessions) {
      const throughSeq = await throughSeqOf(targetId)
      if (throughSeq !== undefined && throughSeq < 0) continue
      const found = await scanAddressForImage(
        { kind: 'session', sessionId: targetId },
        throughSeq,
        body.attachmentId,
        body.preview === true,
        attachments,
        {
          wantBinary,
          onFound: (block) => keepImageLocator(locatorKey, targetId, block),
          chunkOpts,
          skipUnreadable: true,
        },
      )
      if (found) return found
    }
    throw Object.assign(new Error('Unknown attachment'), { code: 'bot/not-found' })
  }

  async function attachmentChunk(attachments, ref, offset, wantBinary = false) {
    const path = attachments.fileHostPath?.(ref)
    if (path !== undefined) {
      const handle = await open(path, 'r').catch(error => {
        if (error.code === 'ENOENT') throw unavailable()
        throw error
      })
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size !== ref.bytes || offset > info.size) throw unavailable()
        const bytes = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, info.size - offset))
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
        if (bytesRead !== bytes.length) throw unavailable()
        return { name: nameOf(ref.name), mime: mediaOf(ref) ?? mimeOf(ref.name), ...encodePayloadBytes('bytes', bytes, wantBinary), size: info.size, version: ref.attachmentId, nextOffset: offset + bytesRead, done: offset + bytesRead === info.size }
      } finally { await handle.close() }
    }
    const chunks = []
    let seen = 0
    let length = 0
    for await (const chunk of attachments.readFileStream(ref, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
      const start = Math.max(0, offset - seen)
      seen += chunk.length
      const data = Buffer.from(chunk).subarray(start, start + FILE_CHUNK_BYTES - length)
      if (data.length > 0) { chunks.push(data); length += data.length }
      if (length === FILE_CHUNK_BYTES) break
    }
    const size = ref.bytes
    if (offset > size || (length === 0 && offset < size)) throw unavailable()
    const nextOffset = offset + length
    return { name: nameOf(ref.name), mime: mediaOf(ref) ?? mimeOf(ref.name), ...encodePayloadBytes('bytes', Buffer.concat(chunks), wantBinary), size, version: ref.attachmentId, nextOffset, done: nextOffset >= size }
  }

  async function fileDownload(body, options = {}) {
    await rt.load()
    const wantBinary = options?.supportsBinary === true && body.binary === true
    const chunked = body.offset !== undefined
    const offset = chunked ? body.offset : 0
    if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error('Invalid file offset'), { code: 'bot/invalid' })
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) throw Object.assign(new Error('Attachments unavailable'), { code: 'bot/refused' })
    const attachmentId = typeof body.attachmentId === 'string' ? body.attachmentId : undefined
    const presentedSeq = Number.isInteger(body.seq) ? body.seq : undefined
    const presentedIndex = Number.isInteger(body.index) ? body.index : 0
    if (attachmentId === undefined && presentedSeq === undefined) throw Object.assign(new Error('No file named'), { code: 'bot/invalid' })
    const sessionId = String(body.sessionId ?? '')
    const groupOwner = rt.groupOwners?.get(sessionId)
    const pastOwner = rt.pastOwners.get(sessionId)
    const memberBotId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
    const room = rt.roomOf(sessionId) ?? rt.roomOf(groupOwner?.roomId ?? pastOwner?.roomId)
    const projectDownload = async download => {
      const result = await download
      if (room === undefined) return result
      return { ...result, name: rt.redactGroupVault(rt.sessionOfRoom(room), result.name) }
    }
    const botId = memberBotId ?? (room === undefined
      ? rt.chatOwners.get(sessionId) ?? pastOwner?.botId ?? rt.botOf(sessionId)?.id
      : undefined)
    if (botId === undefined && room === undefined) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const owned = new Set([
      ...(room !== undefined && memberBotId === undefined ? [rt.sessionOfRoom(room)] : []),
      ...(room !== undefined && memberBotId !== undefined && room.sessions?.[memberBotId] ? [room.sessions[memberBotId]] : []),
      ...(room === undefined && botId !== undefined ? [rt.chatOf(botId)] : []),
      ...rt.partsOf(botId, room?.id).map(part => part.sessionId),
    ].filter(Boolean))
    if (presentedSeq !== undefined && !owned.has(sessionId)) throw unavailable()
    const sessions = presentedSeq !== undefined ? [sessionId] : [...owned].reverse()
    const overflowDownload = async ref => {
      const file = await rt.projectRoomOverflow(ref, FILE_DOWNLOAD_MAX).catch(() => undefined)
      if (file === undefined) throw unavailable()
      const { bytes, name } = file
      const result = { name: nameOf(name), mime: 'text/plain', size: bytes.length }
      if (!chunked) return { ...result, ...encodePayloadBytes('bytes', bytes, wantBinary) }
      const version = createHash('sha256').update(bytes).update('\0').update(name).digest('hex')
      if (offset > bytes.length || (body.version !== undefined && body.version !== version)) throw unavailable()
      const nextOffset = Math.min(bytes.length, offset + FILE_CHUNK_BYTES)
      return { ...result, version, nextOffset, done: nextOffset === bytes.length, ...encodePayloadBytes('bytes', bytes.subarray(offset, nextOffset), wantBinary) }
    }
    if (room !== undefined && attachmentId !== undefined && presentedSeq === undefined) {
      const overflow = rt.roomOverflow(room, attachmentId)
      if (overflow !== undefined) return overflowDownload(overflow)
    }
    const locatorKey = chunked && attachmentId !== undefined && presentedSeq === undefined ? `${sessionId}\n${attachmentId}` : undefined
    const locator = fileLocators.get(locatorKey)
    if (locator !== undefined && locator.expires > Date.now() && sessions.includes(locator.targetId)) {
      return projectDownload(attachmentChunk(attachments, locator.ref, offset, wantBinary))
    }
    for (const targetId of sessions) {
      const throughSeq = await throughSeqOf(targetId)
      if (throughSeq !== undefined && throughSeq < 0) continue
      let beforeSeq
      for (;;) {
        const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
        let page
        try {
          page = await ctx.sessionController.events({
            address: { kind: 'session', sessionId: targetId },
            ...(throughSeq !== undefined ? { throughSeq } : {}),
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            maxMessages: 500,
          }, signal)
        } catch (error) {
          if (isUnreadableHistoryPartError(error, signal, targetId)) {
            rt.warn?.('ds-bot: skipping unreadable history part %s while scanning for file: %s', targetId, error?.message ?? error)
            break
          }
          throw error
        }
        for (const record of page.records) {
          const event = record.event
          if (presentedSeq !== undefined && event?.type === 'deliverables/presented' && Number(event.seq) === presentedSeq) {
            const file = Array.isArray(event.data?.files) ? event.data.files[presentedIndex] : undefined
            if (typeof file?.path !== 'string') continue
            const realPath = await rt.real?.(file.path)
            if (realPath && await rt.inData?.(realPath)) throw unavailable()
            const info = await stat(realPath ?? file.path).catch(() => undefined)
            if (info?.isFile() !== true) throw unavailable()
            if (chunked) {
              const version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
              if (body.version !== undefined && body.version !== version) throw unavailable()
              if (offset > info.size) throw unavailable()
              const handle = await open(realPath ?? file.path, 'r')
              try {
                const bytes = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, info.size - offset))
                const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
                if (bytesRead !== bytes.length) throw unavailable()
                return projectDownload({ name: file.name || nameOf(file.path), mime: mimeOf(file.path), ...encodePayloadBytes('bytes', bytes, wantBinary), size: info.size, version, nextOffset: offset + bytesRead, done: offset + bytesRead === info.size })
              } finally { await handle.close() }
            }
            if (info.size > FILE_DOWNLOAD_MAX) throw tooLarge()
            const bytes = await readFile(realPath ?? file.path)
            return projectDownload({ name: typeof file.name === 'string' && file.name !== '' ? file.name : nameOf(file.path), mime: mimeOf(file.path), ...encodePayloadBytes('bytes', bytes, wantBinary), size: bytes.length })
          }
          if (attachmentId === undefined) continue
          const content = Array.isArray(event?.data?.content) ? event.data.content : []
          for (const block of content) {
            if (block?.type !== 'file' || String(block.attachment?.attachmentId) !== attachmentId) continue
            const source = event.data?.source
            if (room !== undefined && event.type === 'user/message' && source?.kind === SOURCE_KIND && source.role === 'post'
              && source.externalPost === true && Number.isInteger(source.length) && typeof source.fullText === 'string') {
              return overflowDownload(block.attachment)
            }
            if (chunked) {
              if (locatorKey !== undefined) {
                fileLocators.delete(locatorKey)
                fileLocators.set(locatorKey, { targetId, ref: block.attachment, expires: Date.now() + FILE_LOCATOR_TTL })
                if (fileLocators.size > FILE_LOCATORS_KEPT) fileLocators.delete(fileLocators.keys().next().value)
              }
              return projectDownload(attachmentChunk(attachments, block.attachment, offset, wantBinary))
            }
            const chunks = []
            let size = 0
            for await (const chunk of attachments.readFileStream(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
              size += chunk.length
              if (size > FILE_DOWNLOAD_MAX) throw tooLarge()
              chunks.push(Buffer.from(chunk))
            }
            const bytes = Buffer.concat(chunks)
            return projectDownload({ name: nameOf(block.attachment.name ?? 'file'), mime: mediaOf(block.attachment) ?? mimeOf(block.attachment.name ?? ''), ...encodePayloadBytes('bytes', bytes, wantBinary), size: bytes.length })
          }
        }
        if (page.hasMore !== true) break
        beforeSeq = page.records[0]?.event?.seq
        if (beforeSeq === undefined) break
      }
    }
    throw unavailable()
  }

  async function mediaEndpoint(endpoint, body, options) {
    switch (endpoint) {
      case 'avatar': return avatar(body)
      case 'image': return image(body, options)
      case 'file-download': return fileDownload(body, options)
      default: throw Object.assign(new Error(`Unknown endpoint ${endpoint}`), { code: 'bot/not-found' })
    }
  }

  Object.assign(rt, { mediaEndpoint })
}
