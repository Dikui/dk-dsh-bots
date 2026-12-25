// Zero-dependency streaming attachment upload/download & scoped transfer-ticket service
// for dk-dsh-edge-gateway. Keeps Gateway RAM O(1) for up to 64 MiB binary uploads and
// downloads, enforces magic-byte sniffing, strict ownership, quotas, TTL sweeps, and
// short-lived scoped transfer tickets (dke_xfer_...) so OAuth 2.1 clients transfer files
// with zero reconfiguration.
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, unlinkSync } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import {
  generateTransferTicket,
  hasSecretQueryParam,
  hashToken,
  TRANSFER_TICKET_PREFIX,
  verifyTokenHash,
} from './auth.js'

export const MAX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024
export const MAX_INLINE_TOTAL_BYTES = 3 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 10
export const USER_STAGING_QUOTA_BYTES = 256 * 1024 * 1024
export const GLOBAL_STAGING_QUOTA_BYTES = 512 * 1024 * 1024
export const MAX_CONCURRENT_UPLOADS_PER_USER = 6
export const UPLOAD_TTL_MS = 30 * 60_000
export const TRANSFER_TICKET_TTL_MS = 5 * 60_000
export const GET_FILE_DEFAULT_BYTES = 64 * 1024
export const GET_FILE_MAX_BYTES = 256 * 1024
const SWEEP_INTERVAL_MS = 5 * 60_000
const MAX_JSON_BODY_BYTES = 64 * 1024

const MIME_BY_EXT = Object.freeze({
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.log': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.sh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
})

const OFFICE_EXT_MIMES = Object.freeze({
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
})

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml',
  '.toml', '.ini', '.log', '.html', '.htm', '.css', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp',
  '.sh', '.sql', '.svg',
])

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

const DOWNLOAD_SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; sandbox",
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  res.end(payload)
  return status
}

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra })
}

export function sanitizeFileName(raw, fallback = 'upload.bin') {
  if (typeof raw !== 'string') return fallback
  let decoded = raw
  if (raw.includes('%')) {
    try { decoded = decodeURIComponent(raw) } catch { decoded = raw }
  }
  const leaf = decoded.replaceAll('\\', '/').split('/').pop() ?? ''
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned.slice(0, 180)
}

export function mimeFromFilename(filename) {
  const ext = extname(String(filename ?? '')).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export function isTextMime(mime, filename = '') {
  const base = String(mime ?? '').split(';')[0].trim().toLowerCase()
  if (base.startsWith('text/')) return true
  if (
    base === 'application/json'
    || base === 'application/xml'
    || base === 'application/yaml'
    || base === 'application/toml'
    || base === 'application/sql'
    || base === 'application/javascript'
    || base === 'image/svg+xml'
  ) {
    return true
  }
  return TEXT_EXTENSIONS.has(extname(String(filename ?? '')).toLowerCase())
}

export function encodeContentDisposition(filename) {
  const safe = sanitizeFileName(filename, 'download.bin').replace(/[\r\n"]/g, '_')
  const asciiFallback = safe.replace(/[^\x20-\x7E]/g, '_') || 'download.bin'
  const utf8Encoded = encodeURIComponent(safe).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`
}

export function sniffFileHeader(headBytes, declaredMime = '', filename = '', totalBytes = 0) {
  const buf = Buffer.isBuffer(headBytes) ? headBytes : Buffer.from(headBytes ?? [])
  const cleanDeclared = String(declaredMime ?? '').split(';')[0].trim().toLowerCase()
  const ext = extname(String(filename ?? '')).toLowerCase()

  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', kind: totalBytes > MAX_IMAGE_BYTES ? 'file' : 'image' }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', kind: totalBytes > MAX_IMAGE_BYTES ? 'file' : 'image' }
  }
  if (buf.length >= 6) {
    const sig6 = buf.subarray(0, 6).toString('ascii')
    if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
      return { mime: 'image/gif', kind: totalBytes > MAX_IMAGE_BYTES ? 'file' : 'image' }
    }
  }
  if (buf.length >= 12) {
    const riff = buf.subarray(0, 4).toString('ascii')
    const webp = buf.subarray(8, 12).toString('ascii')
    if (riff === 'RIFF' && webp === 'WEBP') {
      return { mime: 'image/webp', kind: totalBytes > MAX_IMAGE_BYTES ? 'file' : 'image' }
    }
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { mime: 'application/pdf', kind: 'file' }
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return { mime: OFFICE_EXT_MIMES[ext] ?? 'application/zip', kind: 'file' }
  }

  // Never trust a spoofed raster image MIME when magic bytes do not match.
  const spoofedRaster = cleanDeclared === 'image/png'
    || cleanDeclared === 'image/jpeg'
    || cleanDeclared === 'image/gif'
    || cleanDeclared === 'image/webp'
  const byExt = MIME_BY_EXT[ext]
  if (byExt && !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(byExt)) {
    return { mime: byExt, kind: 'file' }
  }
  if (cleanDeclared && !spoofedRaster && cleanDeclared !== 'application/octet-stream' && cleanDeclared !== 'multipart/form-data') {
    return { mime: cleanDeclared, kind: 'file' }
  }
  return { mime: 'application/octet-stream', kind: 'file' }
}

function parseMultipartBoundary(contentType) {
  if (typeof contentType !== 'string') return null
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = match?.[1] ?? match?.[2] ?? ''
  return boundary && boundary.length <= 200 ? boundary : null
}

function parsePartDisposition(headerBlock) {
  let filename = null
  let partMime = 'application/octet-stream'
  const lines = headerBlock.split(/\r?\n/)
  for (const line of lines) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = line.slice(idx + 1).trim()
    if (key === 'content-disposition') {
      const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(val)
      if (extMatch) {
        try { filename = decodeURIComponent(extMatch[1]) } catch { filename = extMatch[1] }
      } else {
        const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(val)
        if (quoted) filename = quoted[1].replace(/\\(.)/g, '$1')
        else {
          const bare = /filename\s*=\s*([^;\s]+)/i.exec(val)
          if (bare) filename = bare[1]
        }
      }
    } else if (key === 'content-type') {
      const mime = val.split(';')[0].trim().toLowerCase()
      if (mime) partMime = mime
    }
  }
  return { filename, partMime }
}

function safeUnlinkAsync(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return Promise.resolve()
  return unlink(filePath).catch(() => {})
}

function safeUnlinkSync(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return
  try { unlinkSync(filePath) } catch { /* ignore */ }
}

function decodeCanonicalBase64(raw, maxBytes) {
  if (typeof raw !== 'string') throw httpError(400, 'edge/invalid-attachment', 'content_base64 must be a string.')
  const compact = raw.replace(/\s+/g, '')
  if (compact === '') return Buffer.alloc(0)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw httpError(400, 'edge/invalid-attachment', 'content_base64 is not valid base64.')
  }
  const estimated = Math.floor((compact.length * 3) / 4) - (compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0)
  if (estimated > maxBytes) {
    throw httpError(413, 'edge/inline-too-large', 'Inline attachments exceed 3 MB total limit.')
  }
  const buf = Buffer.from(compact, 'base64')
  if (buf.byteLength > maxBytes) {
    throw httpError(413, 'edge/inline-too-large', 'Inline attachments exceed 3 MB total limit.')
  }
  return buf
}

function parseSingleRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== 'string' || rangeHeader.trim() === '') return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) return { invalid: true }
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return { invalid: true }
  if (totalSize === 0) return { invalid: true }
  let start
  let end
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true }
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? totalSize - 1 : Number(rawEnd)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= totalSize) {
      return { invalid: true }
    }
    if (end >= totalSize) end = totalSize - 1
  }
  return { start, end, length: end - start + 1 }
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) throw httpError(413, 'edge/payload-too-large', 'Request JSON body is too large.')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw httpError(400, 'edge/invalid-json', 'Expected a JSON object.')
    }
    return parsed
  } catch (err) {
    if (err?.status) throw err
    throw httpError(400, 'edge/invalid-json', 'Invalid JSON body.')
  }
}

async function writeAll(handle, buf, position) {
  let written = 0
  while (written < buf.byteLength) {
    const { bytesWritten } = await handle.write(buf, written, buf.byteLength - written, position + written)
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
      throw new Error('Short write while writing upload staging file.')
    }
    written += bytesWritten
  }
}

async function streamUploadBodyToFile(req, {
  filePath,
  maxBytes,
  declaredName,
  declaredMime,
  contentTypeHeader,
}) {
  const isMultipart = /^multipart\/form-data/i.test(contentTypeHeader)
  const boundary = isMultipart
    ? parseMultipartBoundary(contentTypeHeader)
    : null
  if (isMultipart && !boundary) {
    throw httpError(400, 'edge/invalid-multipart', 'Missing multipart/form-data boundary.')
  }

  const handle = await open(filePath, 'w', 0o600)
  const hash = createHash('sha256')
  const headChunks = []
  let headBytes = 0
  let totalBytes = 0
  let resolvedName = sanitizeFileName(declaredName, 'upload.bin')
  let resolvedDeclaredMime = String(declaredMime ?? '').split(';')[0].trim().toLowerCase()

  const writeBodyBytes = async (chunk) => {
    if (!chunk || chunk.byteLength === 0) return
    totalBytes += chunk.byteLength
    if (totalBytes > maxBytes) {
      throw httpError(413, 'edge/payload-too-large', `Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`)
    }
    if (headBytes < 32) {
      const slice = chunk.subarray(0, Math.min(chunk.byteLength, 32 - headBytes))
      headChunks.push(Buffer.from(slice))
      headBytes += slice.byteLength
    }
    hash.update(chunk)
    await writeAll(handle, chunk, totalBytes - chunk.byteLength)
  }

  try {
    if (!boundary) {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        await writeBodyBytes(buf)
      }
    } else {
      const delim = Buffer.from(`--${boundary}`, 'ascii')
      const crlfDelim = Buffer.from(`\r\n--${boundary}`, 'ascii')
      const headerEndMarker = Buffer.from('\r\n\r\n', 'ascii')
      let buf = Buffer.alloc(0)
      let state = 'preamble' // preamble -> headers -> body -> skip_body -> done
      let foundFile = false

      const processBuffer = async () => {
        for (;;) {
          if (state === 'done') return
          if (state === 'preamble') {
            const idx = buf.indexOf(delim)
            if (idx === -1) {
              if (buf.byteLength > delim.byteLength + 4) {
                buf = buf.subarray(buf.byteLength - (delim.byteLength + 4))
              }
              return
            }
            const after = idx + delim.byteLength
            if (buf.byteLength < after + 2) return
            if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
              state = 'done'
              return
            }
            if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
              buf = buf.subarray(after + 2)
              state = 'headers'
              continue
            }
            buf = buf.subarray(after)
            continue
          }
          if (state === 'headers') {
            const endIdx = buf.indexOf(headerEndMarker)
            if (endIdx === -1) {
              if (buf.byteLength > 16 * 1024) {
                throw httpError(400, 'edge/invalid-multipart', 'Multipart part headers are too large.')
              }
              return
            }
            const headerStr = buf.subarray(0, endIdx).toString('utf8')
            buf = buf.subarray(endIdx + 4)
            const { filename, partMime } = parsePartDisposition(headerStr)
            if (filename !== null) {
              foundFile = true
              resolvedName = sanitizeFileName(filename, resolvedName)
              if (partMime) resolvedDeclaredMime = partMime
              state = 'body'
            } else {
              state = 'skip_body'
            }
            continue
          }
          if (state === 'body' || state === 'skip_body') {
            const idx = buf.indexOf(crlfDelim)
            if (idx !== -1) {
              if (state === 'body' && idx > 0) {
                await writeBodyBytes(buf.subarray(0, idx))
              }
              const after = idx + crlfDelim.byteLength
              if (buf.byteLength < after + 2) return
              if (state === 'body') {
                state = 'done'
                return
              }
              if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
                state = 'done'
                return
              }
              if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
                buf = buf.subarray(after + 2)
                state = 'headers'
                continue
              }
              buf = buf.subarray(after)
              continue
            }
            const keep = crlfDelim.byteLength + 4
            if (buf.byteLength > keep) {
              const flushLen = buf.byteLength - keep
              if (state === 'body') {
                await writeBodyBytes(buf.subarray(0, flushLen))
              }
              buf = buf.subarray(flushLen)
            }
            return
          }
        }
      }

      for await (const chunk of req) {
        if (state === 'done') continue
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        buf = buf.byteLength === 0 ? part : Buffer.concat([buf, part])
        await processBuffer()
      }
      if (state === 'body' && buf.byteLength > 0) {
        throw httpError(400, 'edge/invalid-multipart', 'Truncated multipart/form-data upload.')
      }
      if (!foundFile) {
        throw httpError(400, 'edge/missing-file', 'Multipart upload must include a file field.')
      }
    }
  } finally {
    await handle.close()
  }

  const head = Buffer.concat(headChunks)
  const sniffed = sniffFileHeader(head, resolvedDeclaredMime, resolvedName, totalBytes)
  return {
    filename: resolvedName,
    mime: sniffed.mime,
    kind: sniffed.kind,
    size: totalBytes,
    sha256: hash.digest('hex'),
  }
}

export function createAttachmentService({
  store,
  auth,
  backend,
  stagingDir,
  getPublicBaseUrl = () => null,
  now = Date.now,
  warn = () => {},
} = {}) {
  const resolvedStagingDir = resolve(stagingDir)
  let dirEnsured = false
  let disposed = false

  const ensureStagingDir = () => {
    if (dirEnsured) return
    mkdirSync(resolvedStagingDir, { recursive: true, mode: 0o700 })
    dirEnsured = true
  }

  const isInsideStaging = (filePath) => {
    if (typeof filePath !== 'string' || filePath === '') return false
    const resolved = resolve(filePath)
    return resolved.startsWith(resolvedStagingDir + sep)
  }

  const makeUrl = (path) => {
    const base = getPublicBaseUrl()
    if (!base) return null
    return `${String(base).replace(/\/+$/, '')}${path}`
  }

  const formatUploadResponse = (rec) => ({
    upload_id: rec.uploadId,
    attachment_id: rec.attachmentId,
    name: rec.filename,
    mime: rec.mime,
    kind: rec.kind,
    size: rec.receivedBytes,
    status: rec.status,
    ...(rec.sha256 ? { sha256: rec.sha256 } : {}),
    expires_at: rec.expiresAt,
  })

  const formatPublicFile = (row) => {
    const downloadPath = `/v1/files/${row.fileId}`
    const downloadUrl = makeUrl(downloadPath)
    return {
      file_id: row.fileId,
      name: row.name,
      mime: row.mime,
      size: row.size,
      kind: row.sourceKind === 'image' ? 'image' : 'file',
      role: row.role,
      download_path: downloadPath,
      ...(downloadUrl ? { download_url: downloadUrl } : {}),
      time: row.createdAt,
    }
  }

  const sweep = (nowMs = now()) => {
    if (disposed || store.isClosed?.()) return
    try {
      const expired = store.listExpiredUploads(nowMs)
      for (const item of expired) {
        if (item.status === 'uploading' || item.status === 'ready') {
          store.markUploadStatus(item.uploadId, 'expired', nowMs)
          store.invalidateTransferTicketsForTarget('upload', item.uploadId, nowMs)
        }
        if (isInsideStaging(item.storagePath)) {
          safeUnlinkSync(item.storagePath)
        }
      }
      store.pruneExpiredTransferTickets(nowMs)
    } catch (err) {
      warn('edge-gateway: staging sweep failed: %s', err?.message ?? err)
    }
  }

  sweep()
  const sweepTimer = setInterval(() => sweep(), SWEEP_INTERVAL_MS)
  sweepTimer.unref?.()

  function checkQuotas({ userId, addBytes, checkInFlight = false, nowMs = now() }) {
    sweep(nowMs)
    if (checkInFlight && store.countInFlightUploads(userId, nowMs) >= MAX_CONCURRENT_UPLOADS_PER_USER) {
      throw httpError(429, 'edge/too-many-uploads', `Too many concurrent uploads (max ${MAX_CONCURRENT_UPLOADS_PER_USER}).`)
    }
    const userUsed = store.sumActiveUploadBytes(userId, nowMs)
    if (userUsed + addBytes > USER_STAGING_QUOTA_BYTES) {
      throw httpError(429, 'edge/upload-quota-exceeded', 'Per-user upload staging quota (256 MB) exceeded.')
    }
    const globalUsed = store.sumActiveUploadBytes(null, nowMs)
    if (globalUsed + addBytes > GLOBAL_STAGING_QUOTA_BYTES) {
      throw httpError(507, 'edge/staging-full', 'Gateway staging storage quota (512 MB) reached.')
    }
  }

  function extractTransferCredential(req) {
    const ticketHdr = req?.headers?.['x-transfer-ticket']
    if (typeof ticketHdr === 'string' && ticketHdr.trim() !== '') {
      return { raw: ticketHdr.trim(), fromHeader: true }
    }
    const authHdr = typeof req?.headers?.authorization === 'string' ? req.headers.authorization.trim() : ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHdr)
    if (!match) return { raw: null, fromHeader: false }
    return { raw: match[1], fromHeader: false }
  }

  function authenticateTransfer(req, url, { purpose = null, targetId = null } = {}) {
    if (hasSecretQueryParam(url)) {
      return {
        ok: false,
        status: 400,
        code: 'edge/token-in-query',
        message: 'Credentials and transfer tickets must be sent in headers, never in query parameters.',
      }
    }
    const { raw, fromHeader } = extractTransferCredential(req)
    if (raw && (fromHeader || raw.startsWith(TRANSFER_TICKET_PREFIX))) {
      if (!raw.startsWith(TRANSFER_TICKET_PREFIX) || !purpose || !targetId) {
        return { ok: false, status: 401, code: 'edge/invalid-ticket', message: 'Invalid transfer ticket.' }
      }
      const ticketHash = hashToken(raw)
      const ticket = store.getTransferTicketByHash(ticketHash)
      const ts = now()
      if (
        !ticket
        || !verifyTokenHash(raw, ticket.ticketHash)
        || ticket.usedAt !== null
        || ticket.expiresAt <= ts
        || ticket.purpose !== purpose
        || ticket.targetId !== targetId
      ) {
        return { ok: false, status: 401, code: 'edge/invalid-ticket', message: 'Transfer ticket is invalid, expired, or scoped to another resource.' }
      }
      const user = store.getUser(ticket.userId)
      if (!user || !user.enabled) {
        return { ok: false, status: 401, code: 'edge/user-disabled', message: 'User account is disabled.' }
      }
      const rec = ticket.tokenId ? store.getTokenById(ticket.tokenId) : null
      if (!rec || rec.revokedAt !== null || rec.userId !== user.id) {
        return { ok: false, status: 401, code: 'edge/token-revoked', message: 'Parent token has been revoked.' }
      }
      return { ok: true, user, token: rec, authType: 'ticket', ticketHash }
    }
    return auth.authenticate(req, url)
  }

  function mintTicket({ userId, tokenId, purpose, targetId, singleUse = false, nowMs = now() }) {
    const { raw, ticketHash } = generateTransferTicket()
    const expiresAt = nowMs + TRANSFER_TICKET_TTL_MS
    store.createTransferTicket({
      ticketHash,
      userId,
      tokenId: tokenId ?? null,
      purpose,
      targetId,
      singleUse,
      nowMs,
      expiresAt,
    })
    return { ticket: raw, ticketHash, expiresAt }
  }

  function prepareUpload({ user, token, name, mime = '', size = null }) {
    const nowMs = now()
    const safeName = sanitizeFileName(name, 'upload.bin')
    const expectedBytes = Number.isInteger(size) && size >= 0 ? size : null
    if (expectedBytes !== null && expectedBytes > MAX_FILE_BYTES) {
      throw httpError(413, 'edge/payload-too-large', 'File exceeds 64 MB limit.')
    }
    checkQuotas({ userId: user.id, addBytes: expectedBytes ?? 0, checkInFlight: true, nowMs })
    ensureStagingDir()
    const uploadId = `upl_${randomBytes(12).toString('hex')}`
    const attachmentId = `att_${randomBytes(12).toString('hex')}`
    const storagePath = join(resolvedStagingDir, uploadId)
    const cleanMime = String(mime ?? '').split(';')[0].trim().toLowerCase() || mimeFromFilename(safeName)
    const rec = store.createUpload({
      uploadId,
      attachmentId,
      userId: user.id,
      tokenId: token?.id ?? null,
      filename: safeName,
      mime: cleanMime,
      kind: 'file',
      status: 'uploading',
      expectedBytes,
      receivedBytes: 0,
      storagePath,
      nowMs,
      expiresAt: nowMs + UPLOAD_TTL_MS,
    })
    const { ticket, expiresAt } = mintTicket({
      userId: user.id,
      tokenId: token?.id ?? null,
      purpose: 'upload',
      targetId: uploadId,
      singleUse: false,
      nowMs,
    })
    const uploadPath = `/v1/uploads/${uploadId}`
    const chunkPath = `/v1/uploads/${uploadId}/chunks`
    const completePath = `/v1/uploads/${uploadId}/complete`
    const uploadUrl = makeUrl(uploadPath)
    const chunkUrl = makeUrl(chunkPath)
    const completeUrl = makeUrl(completePath)
    return {
      upload_id: rec.uploadId,
      attachment_id: rec.attachmentId,
      name: rec.filename,
      upload_path: uploadPath,
      ...(uploadUrl ? { upload_url: uploadUrl } : {}),
      chunk_path: chunkPath,
      ...(chunkUrl ? { chunk_url: chunkUrl } : {}),
      complete_path: completePath,
      ...(completeUrl ? { complete_url: completeUrl } : {}),
      ticket,
      ticket_header: 'Authorization',
      ticket_prefix: 'Bearer ',
      max_bytes: MAX_FILE_BYTES,
      chunk_max_bytes: MAX_CHUNK_BYTES,
      expires_at: expiresAt,
      upload_expires_at: rec.expiresAt,
    }
  }

  async function handleDirectUpload(req, res, url, authCtx) {
    const contentLength = Number(req.headers['content-length'] ?? '')
    if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'edge/payload-too-large', message: 'Upload exceeds 64 MB limit.' })
    }
    const nowMs = now()
    checkQuotas({ userId: authCtx.user.id, addBytes: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0, checkInFlight: false, nowMs })
    ensureStagingDir()
    const uploadId = `upl_${randomBytes(12).toString('hex')}`
    const attachmentId = `att_${randomBytes(12).toString('hex')}`
    const storagePath = join(resolvedStagingDir, uploadId)
    const rawHeaderName = req.headers['x-file-name'] ?? url.searchParams.get('filename') ?? ''
    const contentType = String(req.headers['content-type'] ?? '')
    const isMultipart = /^multipart\/form-data/i.test(contentType)
    try {
      const saved = await streamUploadBodyToFile(req, {
        filePath: storagePath,
        maxBytes: MAX_FILE_BYTES,
        declaredName: typeof rawHeaderName === 'string' ? rawHeaderName : '',
        declaredMime: isMultipart ? '' : contentType,
        contentTypeHeader: contentType,
      })
      if (saved.size === 0) {
        await safeUnlinkAsync(storagePath)
        return sendJson(res, 400, { ok: false, error: 'edge/empty-upload', message: 'Upload body is empty.' })
      }
      checkQuotas({ userId: authCtx.user.id, addBytes: saved.size, checkInFlight: false, nowMs: now() })
      const rec = store.createUpload({
        uploadId,
        attachmentId,
        userId: authCtx.user.id,
        tokenId: authCtx.token?.id ?? null,
        filename: saved.filename,
        mime: saved.mime,
        kind: saved.kind,
        status: 'ready',
        expectedBytes: saved.size,
        receivedBytes: saved.size,
        sha256: saved.sha256,
        storagePath,
        nowMs: now(),
        expiresAt: now() + UPLOAD_TTL_MS,
      })
      return sendJson(res, 201, { ok: true, ...formatUploadResponse(rec) })
    } catch (err) {
      await safeUnlinkAsync(storagePath)
      const status = Number.isInteger(err?.status) ? err.status : 500
      return sendJson(res, status, {
        ok: false,
        error: err?.code ?? 'edge/upload-failed',
        message: status === 500 ? 'Upload failed.' : err.message,
      })
    }
  }

  async function handleInitUpload(req, res, _url, authCtx) {
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400
      return sendJson(res, status, { ok: false, error: err?.code ?? 'edge/invalid-json', message: err.message })
    }
    const name = sanitizeFileName(body.name, 'upload.bin')
    const expectedBytes = body.size === undefined || body.size === null ? null : Number(body.size)
    if (expectedBytes !== null && (!Number.isInteger(expectedBytes) || expectedBytes < 0)) {
      return sendJson(res, 400, { ok: false, error: 'edge/invalid-size', message: 'size must be a non-negative integer.' })
    }
    if (expectedBytes !== null && expectedBytes > MAX_FILE_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'edge/payload-too-large', message: 'File exceeds 64 MB limit.' })
    }
    const nowMs = now()
    checkQuotas({ userId: authCtx.user.id, addBytes: expectedBytes ?? 0, checkInFlight: true, nowMs })
    ensureStagingDir()
    const uploadId = `upl_${randomBytes(12).toString('hex')}`
    const attachmentId = `att_${randomBytes(12).toString('hex')}`
    const storagePath = join(resolvedStagingDir, uploadId)
    const mime = String(body.mime ?? '').split(';')[0].trim().toLowerCase() || mimeFromFilename(name)
    const rec = store.createUpload({
      uploadId,
      attachmentId,
      userId: authCtx.user.id,
      tokenId: authCtx.token?.id ?? null,
      filename: name,
      mime,
      kind: 'file',
      status: 'uploading',
      expectedBytes,
      receivedBytes: 0,
      storagePath,
      nowMs,
      expiresAt: nowMs + UPLOAD_TTL_MS,
    })
    return sendJson(res, 201, {
      ok: true,
      ...formatUploadResponse(rec),
      chunk_path: `/v1/uploads/${rec.uploadId}/chunks`,
      complete_path: `/v1/uploads/${rec.uploadId}/complete`,
      chunk_max_bytes: MAX_CHUNK_BYTES,
      max_bytes: MAX_FILE_BYTES,
    })
  }

  async function handlePutUpload(req, res, url, authCtx, uploadId) {
    const existing = store.getUpload(uploadId)
    if (!existing || existing.userId !== authCtx.user.id) {
      return sendJson(res, 404, { ok: false, error: 'edge/not-found', message: 'Upload not found.' })
    }
    if (existing.expiresAt <= now()) {
      store.markUploadStatus(uploadId, 'expired', now())
      store.invalidateTransferTicketsForTarget('upload', uploadId, now())
      await safeUnlinkAsync(existing.storagePath)
      return sendJson(res, 410, { ok: false, error: 'edge/upload-expired', message: 'Upload has expired.' })
    }
    if (existing.status !== 'uploading' || existing.receivedBytes > 0) {
      return sendJson(res, 409, { ok: false, error: 'edge/upload-state-conflict', message: 'Upload already received data or is finalized.' })
    }
    const contentLength = Number(req.headers['content-length'] ?? '')
    if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'edge/payload-too-large', message: 'Upload exceeds 64 MB limit.' })
    }
    ensureStagingDir()
    const rawHeaderName = req.headers['x-file-name'] ?? url.searchParams.get('filename') ?? ''
    const contentType = String(req.headers['content-type'] ?? '')
    const isMultipart = /^multipart\/form-data/i.test(contentType)
    try {
      const saved = await streamUploadBodyToFile(req, {
        filePath: existing.storagePath,
        maxBytes: MAX_FILE_BYTES,
        declaredName: typeof rawHeaderName === 'string' && rawHeaderName.trim() !== '' ? rawHeaderName : existing.filename,
        declaredMime: isMultipart ? '' : (contentType || existing.mime),
        contentTypeHeader: contentType,
      })
      if (saved.size === 0) {
        await safeUnlinkAsync(existing.storagePath)
        return sendJson(res, 400, { ok: false, error: 'edge/empty-upload', message: 'Upload body is empty.' })
      }
      if (existing.expectedBytes !== null && existing.expectedBytes !== saved.size) {
        await safeUnlinkAsync(existing.storagePath)
        return sendJson(res, 409, { ok: false, error: 'edge/size-mismatch', message: `Expected ${existing.expectedBytes} bytes, received ${saved.size}.` })
      }
      const nowMs = now()
      const updated = store.completeUpload(uploadId, {
        receivedBytes: saved.size,
        sha256: saved.sha256,
        mime: saved.mime,
        kind: saved.kind,
        filename: saved.filename,
        expiresAt: nowMs + UPLOAD_TTL_MS,
        nowMs,
      })
      store.invalidateTransferTicketsForTarget('upload', uploadId, nowMs)
      return sendJson(res, 200, { ok: true, ...formatUploadResponse(updated) })
    } catch (err) {
      await safeUnlinkAsync(existing.storagePath)
      const status = Number.isInteger(err?.status) ? err.status : 500
      return sendJson(res, status, {
        ok: false,
        error: err?.code ?? 'edge/upload-failed',
        message: status === 500 ? 'Upload failed.' : err.message,
      })
    }
  }

  async function handleUploadChunk(req, res, url, authCtx, uploadId) {
    const existing = store.getUpload(uploadId)
    if (!existing || existing.userId !== authCtx.user.id) {
      return sendJson(res, 404, { ok: false, error: 'edge/not-found', message: 'Upload not found.' })
    }
    if (existing.expiresAt <= now()) {
      store.markUploadStatus(uploadId, 'expired', now())
      store.invalidateTransferTicketsForTarget('upload', uploadId, now())
      await safeUnlinkAsync(existing.storagePath)
      return sendJson(res, 410, { ok: false, error: 'edge/upload-expired', message: 'Upload has expired.' })
    }
    if (existing.status !== 'uploading') {
      return sendJson(res, 409, { ok: false, error: 'edge/upload-state-conflict', message: 'Upload is not accepting chunks.' })
    }
    const rawOffset = url.searchParams.get('offset')
    if (rawOffset === null || !/^\d+$/.test(rawOffset)) {
      return sendJson(res, 400, { ok: false, error: 'edge/invalid-offset', message: 'Query parameter offset must be a non-negative integer.' })
    }
    const offset = Number(rawOffset)
    if (!Number.isSafeInteger(offset) || offset !== existing.receivedBytes) {
      return sendJson(res, 409, {
        ok: false,
        error: 'edge/offset-mismatch',
        message: 'Chunk offset does not match received_bytes.',
        expected_offset: existing.receivedBytes,
      })
    }
    const contentLength = Number(req.headers['content-length'] ?? '')
    if (Number.isFinite(contentLength) && contentLength > MAX_CHUNK_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'edge/chunk-too-large', message: 'Chunk exceeds 4 MB limit.' })
    }
    if (existing.receivedBytes >= MAX_FILE_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'edge/payload-too-large', message: 'Upload exceeds 64 MB limit.' })
    }
    const chunks = []
    let chunkSize = 0
    for await (const part of req) {
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
      chunkSize += buf.byteLength
      if (chunkSize > MAX_CHUNK_BYTES) {
        return sendJson(res, 413, { ok: false, error: 'edge/chunk-too-large', message: 'Chunk exceeds 4 MB limit.' })
      }
      if (existing.receivedBytes + chunkSize > MAX_FILE_BYTES) {
        return sendJson(res, 413, { ok: false, error: 'edge/payload-too-large', message: 'Upload exceeds 64 MB limit.' })
      }
      chunks.push(buf)
    }
    const data = Buffer.concat(chunks)
    if (data.byteLength === 0) {
      return sendJson(res, 400, { ok: false, error: 'edge/empty-chunk', message: 'Chunk body is empty.' })
    }
    if (existing.expectedBytes === null) {
      checkQuotas({ userId: authCtx.user.id, addBytes: data.byteLength, checkInFlight: false, nowMs: now() })
    }
    ensureStagingDir()
    const flags = offset === 0 ? 'w' : 'r+'
    let handle
    try {
      handle = await open(existing.storagePath, flags, 0o600)
    } catch (err) {
      if (err?.code === 'ENOENT' && offset === 0) {
        handle = await open(existing.storagePath, 'w', 0o600)
      } else {
        throw err
      }
    }
    try {
      await writeAll(handle, data, offset)
    } finally {
      await handle.close()
    }
    const nextBytes = offset + data.byteLength
    store.updateUploadProgress(uploadId, nextBytes, now())
    return sendJson(res, 200, {
      ok: true,
      upload_id: uploadId,
      received_bytes: nextBytes,
      ...(existing.expectedBytes !== null ? { expected_bytes: existing.expectedBytes } : {}),
    })
  }

  async function handleCompleteUpload(req, res, _url, authCtx, uploadId) {
    const existing = store.getUpload(uploadId)
    if (!existing || existing.userId !== authCtx.user.id) {
      return sendJson(res, 404, { ok: false, error: 'edge/not-found', message: 'Upload not found.' })
    }
    if (existing.status === 'ready') {
      return sendJson(res, 200, { ok: true, ...formatUploadResponse(existing) })
    }
    if (existing.status !== 'uploading') {
      return sendJson(res, 409, { ok: false, error: 'edge/upload-state-conflict', message: `Upload is ${existing.status}.` })
    }
    if (existing.expiresAt <= now()) {
      store.markUploadStatus(uploadId, 'expired', now())
      store.invalidateTransferTicketsForTarget('upload', uploadId, now())
      await safeUnlinkAsync(existing.storagePath)
      return sendJson(res, 410, { ok: false, error: 'edge/upload-expired', message: 'Upload has expired.' })
    }
    let body = {}
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400
      return sendJson(res, status, { ok: false, error: err?.code ?? 'edge/invalid-json', message: err.message })
    }
    const info = await stat(existing.storagePath).catch(() => null)
    if (!info || !info.isFile() || info.size === 0) {
      return sendJson(res, 400, { ok: false, error: 'edge/empty-upload', message: 'No uploaded bytes found.' })
    }
    if (info.size !== existing.receivedBytes) {
      return sendJson(res, 409, { ok: false, error: 'edge/size-mismatch', message: 'Uploaded file size mismatch.' })
    }
    if (existing.expectedBytes !== null && existing.expectedBytes !== info.size) {
      return sendJson(res, 409, {
        ok: false,
        error: 'edge/size-mismatch',
        message: `Expected ${existing.expectedBytes} bytes, received ${info.size}.`,
      })
    }
    const handle = await open(existing.storagePath, 'r')
    const hash = createHash('sha256')
    let head = Buffer.alloc(0)
    try {
      const readBuf = Buffer.alloc(64 * 1024)
      let position = 0
      for (;;) {
        const { bytesRead } = await handle.read(readBuf, 0, readBuf.byteLength, position)
        if (bytesRead <= 0) break
        const slice = readBuf.subarray(0, bytesRead)
        if (position === 0) head = Buffer.from(slice.subarray(0, Math.min(32, bytesRead)))
        hash.update(slice)
        position += bytesRead
      }
    } finally {
      await handle.close()
    }
    const actualSha = hash.digest('hex')
    if (typeof body.sha256 === 'string' && body.sha256.trim() !== '') {
      const expectedSha = body.sha256.trim().toLowerCase()
      if (actualSha !== expectedSha) {
        return sendJson(res, 409, { ok: false, error: 'edge/sha256-mismatch', message: 'Uploaded file SHA-256 mismatch.' })
      }
    }
    const sniffed = sniffFileHeader(head, existing.mime, existing.filename, info.size)
    const nowMs = now()
    const updated = store.completeUpload(uploadId, {
      receivedBytes: info.size,
      sha256: actualSha,
      mime: sniffed.mime,
      kind: sniffed.kind,
      filename: existing.filename,
      expiresAt: nowMs + UPLOAD_TTL_MS,
      nowMs,
    })
    store.invalidateTransferTicketsForTarget('upload', uploadId, nowMs)
    return sendJson(res, 200, { ok: true, ...formatUploadResponse(updated) })
  }

  async function handleDeleteUpload(_req, res, _url, authCtx, uploadId) {
    const existing = store.getUpload(uploadId)
    if (!existing || existing.userId !== authCtx.user.id) {
      return sendJson(res, 404, { ok: false, error: 'edge/not-found', message: 'Upload not found.' })
    }
    if (existing.status === 'consumed') {
      return sendJson(res, 409, { ok: false, error: 'edge/upload-consumed', message: 'Upload was already consumed.' })
    }
    const nowMs = now()
    store.markUploadStatus(uploadId, 'aborted', nowMs)
    store.invalidateTransferTicketsForTarget('upload', uploadId, nowMs)
    if (isInsideStaging(existing.storagePath)) {
      await safeUnlinkAsync(existing.storagePath)
    }
    return sendJson(res, 200, { ok: true, upload_id: uploadId, status: 'aborted' })
  }

  async function resolveForSend({ userId, attachmentIds = [], inlineAttachments = [], nowMs = now() }) {
    const ids = Array.isArray(attachmentIds) ? attachmentIds : []
    const inlines = Array.isArray(inlineAttachments) ? inlineAttachments : []
    if (ids.length === 0 && inlines.length === 0) {
      return { descriptors: [], consumedAttachmentIds: [], ephemeralPaths: [] }
    }
    if (ids.length + inlines.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw httpError(400, 'edge/too-many-attachments', `Maximum ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`)
    }
    const seenIds = new Set()
    const descriptors = []
    const consumedAttachmentIds = []
    for (const rawId of ids) {
      if (typeof rawId !== 'string' || rawId.trim() === '') {
        throw httpError(400, 'edge/invalid-attachment-id', 'attachment_ids entries must be non-empty strings.')
      }
      const attId = rawId.trim()
      if (seenIds.has(attId)) {
        throw httpError(400, 'edge/duplicate-attachment-id', `Duplicate attachment_id: ${attId}`)
      }
      seenIds.add(attId)
      const rec = store.getUploadByAttachmentId(attId)
      if (!rec || rec.userId !== userId) {
        throw httpError(404, 'edge/attachment-not-found', 'Attachment not found.')
      }
      if (rec.status !== 'ready') {
        throw httpError(409, 'edge/attachment-not-ready', `Attachment ${attId} is ${rec.status}.`)
      }
      if (rec.expiresAt <= nowMs) {
        store.markUploadStatus(rec.uploadId, 'expired', nowMs)
        if (isInsideStaging(rec.storagePath)) safeUnlinkSync(rec.storagePath)
        throw httpError(410, 'edge/attachment-expired', `Attachment ${attId} has expired.`)
      }
      const info = await stat(rec.storagePath).catch(() => null)
      if (!info || !info.isFile()) {
        throw httpError(410, 'edge/attachment-missing', `Attachment ${attId} staging file is missing.`)
      }
      descriptors.push({
        kind: rec.kind,
        name: rec.filename,
        mime: rec.mime,
        path: rec.storagePath,
      })
      consumedAttachmentIds.push(attId)
    }

    const ephemeralPaths = []
    let inlineTotalBytes = 0
    try {
      for (const item of inlines) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw httpError(400, 'edge/invalid-attachment', 'Each inline attachment must be an object.')
        }
        const hasText = item.content_text !== undefined && item.content_text !== null
        const hasB64 = item.content_base64 !== undefined && item.content_base64 !== null
        if (hasText === hasB64) {
          throw httpError(400, 'edge/invalid-attachment', 'Each inline attachment must specify exactly one of content_text or content_base64.')
        }
        const name = sanitizeFileName(item.name, hasText ? 'note.txt' : 'upload.bin')
        let bytes
        if (hasText) {
          if (typeof item.content_text !== 'string') {
            throw httpError(400, 'edge/invalid-attachment', 'content_text must be a string.')
          }
          bytes = Buffer.from(item.content_text, 'utf8')
        } else {
          bytes = decodeCanonicalBase64(item.content_base64, MAX_INLINE_TOTAL_BYTES - inlineTotalBytes)
        }
        inlineTotalBytes += bytes.byteLength
        if (inlineTotalBytes > MAX_INLINE_TOTAL_BYTES) {
          throw httpError(413, 'edge/inline-too-large', 'Inline attachments exceed 3 MB total limit.')
        }
        if (bytes.byteLength === 0) {
          throw httpError(400, 'edge/empty-attachment', 'Inline attachment content must not be empty.')
        }
        const sniffed = sniffFileHeader(bytes.subarray(0, 32), item.mime ?? '', name, bytes.byteLength)
        ensureStagingDir()
        const tmpPath = join(resolvedStagingDir, `inl_${randomBytes(12).toString('hex')}`)
        const handle = await open(tmpPath, 'w', 0o600)
        try {
          await writeAll(handle, bytes, 0)
        } finally {
          await handle.close()
        }
        ephemeralPaths.push(tmpPath)
        descriptors.push({
          kind: sniffed.kind,
          name,
          mime: sniffed.mime,
          path: tmpPath,
        })
      }
    } catch (err) {
      cleanupEphemeral(ephemeralPaths)
      throw err
    }

    return { descriptors, consumedAttachmentIds, ephemeralPaths }
  }

  function commitConsumed({ attachmentIds = [], runId, ephemeralPaths = [], nowMs = now() }) {
    if (Array.isArray(attachmentIds) && attachmentIds.length > 0) {
      const paths = store.consumeUploads(attachmentIds, runId, nowMs)
      for (const p of paths) {
        if (isInsideStaging(p)) safeUnlinkSync(p)
      }
    }
    cleanupEphemeral(ephemeralPaths)
  }

  function cleanupEphemeral(ephemeralPaths = []) {
    for (const p of ephemeralPaths) {
      if (isInsideStaging(p)) safeUnlinkSync(p)
    }
  }

  async function syncThreadFiles({ userId, botId, threadId }) {
    if (typeof backend?.listExternalThreadFiles !== 'function') {
      return { raw: [], publicFiles: [] }
    }
    const listed = await backend.listExternalThreadFiles(botId, { threadId })
    const rawFiles = Array.isArray(listed?.files) ? listed.files : []
    const nowMs = now()
    const publicFiles = []
    const bySourceKey = new Map()
    for (const item of rawFiles) {
      if (!item || typeof item.sourceKey !== 'string' || item.sourceKey === '') continue
      const row = store.upsertThreadFile({
        fileId: `fil_${randomBytes(12).toString('hex')}`,
        userId,
        threadId,
        botId,
        sourceKey: item.sourceKey,
        sourceKind: item.sourceKind,
        sessionId: item.sessionId,
        seq: item.seq ?? null,
        itemIndex: item.index ?? 0,
        attachmentId: item.attachmentId ?? null,
        name: sanitizeFileName(item.name, 'file'),
        mime: item.mime || mimeFromFilename(item.name),
        size: Number.isFinite(item.size) && item.size >= 0 ? Math.trunc(item.size) : 0,
        role: item.role === 'user' ? 'user' : 'bot',
        nowMs: Number.isFinite(item.time) ? item.time : nowMs,
      })
      if (row) {
        const pub = formatPublicFile(row)
        publicFiles.push(pub)
        bySourceKey.set(item.sourceKey, pub)
      }
    }
    return { raw: rawFiles, publicFiles, bySourceKey }
  }

  async function readFileForMcp({ user, token, fileId, offset = 0, maxBytes, includeDownloadTicket = true }) {
    if (typeof fileId !== 'string' || !/^fil_[a-f0-9]{16,32}$/.test(fileId.trim())) {
      throw httpError(400, 'edge/invalid-file-id', 'file_id is invalid.')
    }
    const cleanFileId = fileId.trim()
    const row = store.getThreadFileForUser(user.id, cleanFileId)
    if (!row) {
      throw httpError(404, 'edge/file-not-found', 'File not found.')
    }
    const check = await auth.recheckAccess({ userId: user.id, tokenId: token.id, botId: row.botId, backend })
    if (!check.ok) throw httpError(check.status, check.code, check.message)

    const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0
    const requestedMax = maxBytes === undefined || maxBytes === null
      ? GET_FILE_DEFAULT_BYTES
      : Math.trunc(Number(maxBytes))
    if (!Number.isFinite(requestedMax) || requestedMax < 0 || requestedMax > GET_FILE_MAX_BYTES) {
      throw httpError(400, 'edge/invalid-max-bytes', `max_bytes must be between 0 and ${GET_FILE_MAX_BYTES}.`)
    }

    const downloadPath = `/v1/files/${row.fileId}`
    const downloadUrl = makeUrl(downloadPath)
    let ticketFields = {}
    if (includeDownloadTicket) {
      const { ticket, expiresAt } = mintTicket({
        userId: user.id,
        tokenId: token.id,
        purpose: 'download',
        targetId: row.fileId,
        singleUse: false,
      })
      ticketFields = {
        download_ticket: ticket,
        ticket_header: 'Authorization',
        ticket_prefix: 'Bearer ',
        ticket_expires_at: expiresAt,
      }
    }

    if (requestedMax === 0) {
      return {
        file_id: row.fileId,
        name: row.name,
        mime: row.mime,
        size: row.size,
        offset: safeOffset,
        next_offset: safeOffset,
        done: safeOffset >= row.size,
        download_path: downloadPath,
        ...(downloadUrl ? { download_url: downloadUrl } : {}),
        ...ticketFields,
      }
    }

    if (typeof backend?.openExternalThreadFile !== 'function') {
      throw httpError(503, 'edge/unavailable', 'Host file reading is unavailable.')
    }
    const opened = await backend.openExternalThreadFile(row.botId, {
      threadId: row.threadId,
      sourceKind: row.sourceKind,
      sessionId: row.sessionId,
      seq: row.seq,
      index: row.itemIndex,
      attachmentId: row.attachmentId,
    })
    const postCheck = await auth.recheckAccess({ userId: user.id, tokenId: token.id, botId: row.botId, backend })
    if (!postCheck.ok) throw httpError(postCheck.status, postCheck.code, postCheck.message)

    const bytes = await opened.readRange(safeOffset, requestedMax)
    const size = opened.size ?? row.size
    const nextOffset = Math.min(size, safeOffset + bytes.byteLength)
    const textMode = isTextMime(opened.mime ?? row.mime, opened.name ?? row.name)
    return {
      file_id: row.fileId,
      name: opened.name ?? row.name,
      mime: opened.mime ?? row.mime,
      size,
      offset: safeOffset,
      next_offset: nextOffset,
      done: nextOffset >= size,
      encoding: textMode ? 'utf8' : 'base64',
      content: textMode ? bytes.toString('utf8') : bytes.toString('base64'),
      download_path: downloadPath,
      ...(downloadUrl ? { download_url: downloadUrl } : {}),
      ...ticketFields,
    }
  }

  async function handleDownloadFile(req, res, _url, authCtx, fileId) {
    const row = store.getThreadFileForUser(authCtx.user.id, fileId)
    if (!row) {
      return sendJson(res, 404, { ok: false, error: 'edge/file-not-found', message: 'File not found.' })
    }
    const check = await auth.recheckAccess({
      userId: authCtx.user.id,
      tokenId: authCtx.token?.id ?? null,
      botId: row.botId,
      backend,
    })
    if (!check.ok) {
      return sendJson(res, check.status, { ok: false, error: check.code, message: check.message })
    }
    if (typeof backend?.openExternalThreadFile !== 'function') {
      return sendJson(res, 503, { ok: false, error: 'edge/unavailable', message: 'Host file download is unavailable.' })
    }
    let opened
    try {
      opened = await backend.openExternalThreadFile(row.botId, {
        threadId: row.threadId,
        sourceKind: row.sourceKind,
        sessionId: row.sessionId,
        seq: row.seq,
        index: row.itemIndex,
        attachmentId: row.attachmentId,
      })
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500
      return sendJson(res, status, {
        ok: false,
        error: err?.code ?? 'edge/download-failed',
        message: status === 500 ? 'Failed to open file.' : err.message,
      })
    }
    const postCheck = await auth.recheckAccess({
      userId: authCtx.user.id,
      tokenId: authCtx.token?.id ?? null,
      botId: row.botId,
      backend,
    })
    if (!postCheck.ok) {
      return sendJson(res, postCheck.status, { ok: false, error: postCheck.code, message: postCheck.message })
    }

    const totalSize = opened.size ?? row.size
    const range = parseSingleRange(req.headers.range, totalSize)
    if (range?.invalid) {
      res.writeHead(416, {
        ...DOWNLOAD_SECURITY_HEADERS,
        'content-range': `bytes */${totalSize}`,
        'content-length': 0,
      })
      res.end()
      return 416
    }

    const status = range ? 206 : 200
    const headers = {
      ...DOWNLOAD_SECURITY_HEADERS,
      'content-type': opened.mime || row.mime || 'application/octet-stream',
      'content-disposition': encodeContentDisposition(opened.name || row.name),
      'accept-ranges': 'bytes',
      'content-length': range ? range.length : totalSize,
      ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${totalSize}` } : {}),
    }
    res.writeHead(status, headers)

    const source = range ? opened.createStream(range.start, range.end) : opened.createStream()
    const nodeStream = typeof source?.pipe === 'function' ? source : Readable.from(source)
    await new Promise((resolveStream) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        resolveStream()
      }
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.destroy()
        done()
      })
      res.on('close', () => {
        nodeStream.destroy?.()
        done()
      })
      res.on('finish', done)
      nodeStream.pipe(res)
    })
    return status
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearInterval(sweepTimer)
  }

  return {
    authenticateTransfer,
    prepareUpload,
    handleDirectUpload,
    handleInitUpload,
    handlePutUpload,
    handleUploadChunk,
    handleCompleteUpload,
    handleDeleteUpload,
    handleDownloadFile,
    resolveForSend,
    commitConsumed,
    cleanupEphemeral,
    syncThreadFiles,
    readFileForMcp,
    sweep,
    dispose,
  }
}
