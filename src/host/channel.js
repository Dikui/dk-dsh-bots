// Client channel: the team view the browser renders, and the POST /api/bot endpoints.
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, rmSync } from 'node:fs'
import { mkdir, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { install as installSide } from './side.js'
import { partsRoutes, questionReply, viewReply } from './parts.js'
import { threadCurrentOfPart, threadOfPart, foregroundAddress } from './threads.js'
import { validateViewAnswer } from '../deep-view/core.js'
import { splitRef } from './text.js'
import { BACKGROUND_AFTER_MAX_SEC, COLORS, EXTRA_COLORS, MAX_USAGE_MODEL_COLORS, ROUTE, SEND_CONFIRM_CLAIM_WAIT_MS, SEND_CONFIRM_REMOTE_WAIT_MS, SEND_CONFIRM_WAIT_MS, safeSendConfirmErrorCode } from './constants.js'
import { presentedFileName } from '../shared/group-replies.js'
import { ownsBotJournal } from './services.js'
import { errorCode } from './errors.js'
import { STAGE_DISK_QUOTA_BYTES, createStagedUploads } from './staged-uploads.js'
import { createChannelRegistry } from './channel-registry.js'
import { diagnosticsRoutes } from './diagnostics.js'
import { scheduleScriptRoutes } from './script-schedules.js'
import { inboxRoutes } from './inbox.js'
import { dispatchExternalQuestionAnswer } from './coordination-db.js'
import { botAccessRoutes } from './bot-access-policy.js'
import { teamAvailabilityRoutes } from './team-availability.js'
import { publicConfigProposal } from './tools.js'
import { SKIP_PROPOSAL_RECONCILE, answerProposal, findConfigProposal, reopenProposal, publicProposalsView, serializeProposalOp } from './grant-approvals.js'

const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'via',
  'cf-connecting-ip',
  'true-client-ip',
]

function isLoopbackHost(host) {
  if (typeof host !== 'string' || host === '' || /[\s/\\@?#,]/.test(host)) return false
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)
}

function isLoopbackOrigin(origin) {
  if (origin === 'http://dsh.internal' || origin === 'dsh-app://app') return true
  if (typeof origin !== 'string' || origin === '') return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  } catch {
    return false
  }
}

function hasProxyHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return false
  return PROXY_HEADERS.some(name => {
    const value = headers.get(name)
    return value !== null && value !== undefined && String(value).trim() !== ''
  })
}

const DESKTOP_SESSION_COOKIE_NAME = 'dsh-desktop-session'

function extractSingleDesktopSessionCookie(cookieHeader) {
  if (typeof cookieHeader !== 'string' || cookieHeader === '') return null
  let value = null
  for (const part of cookieHeader.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0) continue
    if (part.slice(0, equals).trim() !== DESKTOP_SESSION_COOKIE_NAME) continue
    if (value !== null) return null
    const candidate = part.slice(equals + 1).trim()
    if (candidate === '') return null
    value = candidate
  }
  return value
}

function resolveConnectionAuthentication(ctx) {
  if (typeof ctx?.get === 'function') {
    try {
      const svc = ctx.get('connection.authentication')
      if (typeof svc?.authenticate === 'function') return svc
    } catch { /* fall through */ }
  }
  try {
    const svc = ctx?.connection?.authentication
    if (typeof svc?.authenticate === 'function') return svc
  } catch { /* Cordis throws when a nested service is not declared in inject */ }
  return null
}

// Verified DSH local-desktop transport check (A1). Never derives trust from Cookie
// format, Host, or generic same-origin headers; requires either a host-verified
// marker or a real owner admission from DSH's desktop authentication provider for
// the isolated `dsh-desktop-session` cookie, and rejects proxy-forwarded headers,
// cross-site fetch metadata, and non-loopback origins.
export function isTrustedLocalDesktopRequest(request, requestOrigin, { ctx } = {}) {
  const headers = request?.headers
  if (!headers || typeof headers.get !== 'function') return false
  if (hasProxyHeaders(headers)) return false
  const site = headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin' && site !== 'none') return false
  const origin = headers.get('origin')
  if (origin !== null && !isLoopbackOrigin(origin)) return false
  const host = headers.get('host')
  if (host !== null && !isLoopbackHost(host)) return false
  if (requestOrigin !== undefined && !isLoopbackOrigin(requestOrigin)) return false
  try {
    if (typeof ctx?.connection?.verifyLocalDesktop === 'function') {
      return ctx.connection.verifyLocalDesktop(request) === true
    }
  } catch {
    return false
  }
  const authService = resolveConnectionAuthentication(ctx)
  if (authService !== null) {
    const desktopCookie = extractSingleDesktopSessionCookie(headers.get('cookie'))
    if (desktopCookie === null) return false
    try {
      const admission = authService.authenticate({
        headers: { cookie: `${DESKTOP_SESSION_COOKIE_NAME}=${desktopCookie}` },
      })
      return Boolean(
        admission
        && typeof admission === 'object'
        && !('rejection' in admission)
        && admission.peer?.principal?.kind === 'owner',
      )
    } catch {
      return false
    }
  }
  return false
}

function isTrustedLocalDesktopMeta(meta, remote) {
  if (remote === true || meta?.localDesktop !== true) return false
  if (meta?.requestOrigin !== undefined && !isLoopbackOrigin(meta.requestOrigin)) return false
  if (meta?.headers) {
    if (hasProxyHeaders(meta.headers)) return false
    const site = meta.headers.get?.('sec-fetch-site')
    if (site !== null && site !== undefined && site !== 'same-origin' && site !== 'none') return false
    const origin = meta.headers.get?.('origin')
    if (origin !== null && origin !== undefined && !isLoopbackOrigin(origin)) return false
    const host = meta.headers.get?.('host')
    if (host !== null && host !== undefined && !isLoopbackHost(host)) return false
  }
  return true
}

const EDGE_ADMIN_ROUTES = Object.freeze([
  ['edge-admin-status', 'status'],
  ['edge-admin-config-update', 'configUpdate'],
  ['edge-admin-users-list', 'usersList'],
  ['edge-admin-user-save', 'userSave'],
  ['edge-admin-user-toggle', 'userToggle'],
  ['edge-admin-tokens-list', 'tokensList'],
  ['edge-admin-token-create', 'tokenCreate'],
  ['edge-admin-token-revoke', 'tokenRevoke'],
  ['edge-admin-grants-list', 'grantsList'],
  ['edge-admin-grant-set', 'grantSet'],
  ['edge-admin-connect-info', 'connectInfo'],
  ['edge-admin-threads-list', 'threadsList'],
  ['edge-admin-run-cancel', 'runCancel'],
  ['edge-admin-access-requests-list', 'accessRequestsList'],
  ['edge-admin-access-request-approve', 'accessRequestApprove'],
  ['edge-admin-access-request-deny', 'accessRequestDeny'],
])
const OWNER_ENDPOINTS = new Set([
  ...EDGE_ADMIN_ROUTES.map(([endpoint]) => endpoint),
  'external-threads-list',
  'external-thread-messages',
  'external-thread-answer-question',
  'external-thread-dismiss-question',
  'external-thread-send',
  'stage-input-files',
])

function requiresOwnerRoute(endpoint, payload) {
  return OWNER_ENDPOINTS.has(endpoint) || (
    (endpoint === 'create-bot' || endpoint === 'update-bot') &&
    payload != null && Object.hasOwn(payload, 'externalAccess')
  )
}

function isWorkerEndpoint(endpoint) {
  return endpoint === 'workerSnapshot' || endpoint === 'workerCommand'
}

// Remaining inline `switch (endpoint)` cases in `handle()` below. Kept in exact parity with
// the AST of `switch (endpoint)` (guarded by `test/channel-registry.test.js`) and ratcheted
// down as domains migrate to `registerChannelRoutes`.
export const INLINE_CHANNEL_ROUTES = Object.freeze([
  'state', 'models', 'presets', 'efforts', 'thinking',
  'duplicate-bot', 'set-prefs', 'exchange', 'exchange-text', 'file-text', 'earlier',
  'session-mentions',
  'chat', 'run-stats', 'room-progress', 'group-search', 'changes-check', 'group-rows', 'group-relay-replies',
  'create-bot', 'update-bot', 'abandon-work', 'resume-work', 'cancel-work', 'resume-room-pause',
  'resume', 'new-part', 'recover-session',
  'avatar-library', 'avatar-import', 'avatar-delete',
  'delete-bot', 'set-main', 'create-room', 'update-room', 'room-todo',
  'folders', 'folder-pick', 'folder-list', 'folder-mkdir', 'team-workspace',
  'set-flags', 'section-save', 'section-order', 'section-delete', 'delete-room',
  'approval-answer', 'stop-member-work', 'stop-room-work',
  'goal-draft', 'goal-control', 'task-note', 'task-cancel',
  'stop-chat', 'dismiss-question', 'dismiss-view',
  'secret-set', 'secret-allow', 'secret-cancel', 'secret-update', 'secret-delete', 'secret-store', 'secret-unlock', 'secret-encrypt', 'secret-decrypt', 'secret-refresh-external',
  'capability-save', 'capability-delete', 'capability-approve', 'bot-capability', 'extension-grants-decide',
  'schedules', 'schedule-enable', 'schedule-create', 'schedule-delete', 'schedule-pause',
  'memory-view', 'memory-ask', 'memory-pin', 'memory-tidy-undo', 'memory-dream', 'memory-import-legacy', 'memory-layer', 'memory-move', 'memory-forget', 'memory-clear', 'memory-history', 'memory-restore',
  'avatar', 'file-download', 'image',
  'answer-question', 'view-reply', 'stage-image', 'stage-file', 'send',
  'side-new', 'side-ask', 'side-cancel', 'side-close',
  'bot-move-to-background', 'bot-steer-queue', 'bot-stop-task', 'bot-task-send', 'bot-task-read',
])

// Prefix-dispatched route families handled by the `default:` fallback of `handle()`.
// Verified 1-for-1 against every dispatcher's AST in `test/channel-registry.test.js`.
export const PREFIX_CHANNEL_ROUTES = Object.freeze([
  Object.freeze({
    domain: 'session-follow',
    prefix: 'session-',
    names: Object.freeze(['page']),
  }),
  Object.freeze({
    domain: 'jobs',
    prefix: 'job-',
    names: Object.freeze(['list', 'read', 'kill']),
  }),
])

const STAGED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const STAGED_MS = 30 * 60_000
const STAGED_SWEEP_MS = 5 * 60_000
const STAGED_FILE_MAX = 16 * 1024 * 1024
const UPLOAD_FILE_MAX = 64 * 1024 * 1024
const STAGED_TOTAL_MAX = 64 * 1024 * 1024
const STAGED_MAX_ENTRIES = 20

function decodeHeaderFileName(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  try {
    return sanitizeFileName(decodeURIComponent(raw))
  } catch {
    return sanitizeFileName(raw)
  }
}

async function readBoundedBytes(stream, maxBytes, signal) {
  if (!stream) return { bytes: Buffer.alloc(0) }
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted?.()
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { tooLarge: true }
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return { bytes: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) }
}

function sanitizeFileName(raw) {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 255)
  return clean === '.' || clean === '..' ? '' : clean
}

function decodeCanonicalBase64(data, maxBytes, { allowEmpty = false } = {}) {
  if (typeof data !== 'string') return { invalid: true }
  if (data === '') return allowEmpty ? { bytes: Buffer.alloc(0) } : { invalid: true }
  const maxEncoded = Math.ceil(maxBytes / 3) * 4
  if (data.length > maxEncoded) return { tooLarge: true }
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { invalid: true }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > maxBytes) return { tooLarge: true }
  if (bytes.toString('base64') !== data) return { invalid: true }
  return { bytes }
}

const LANGUAGES = {
  zh: 'Chinese (简体中文)',
  'zh-tw': 'Traditional Chinese (繁體中文)',
  'zh-hk': 'Traditional Chinese (繁體中文)',
  'zh-mo': 'Traditional Chinese (繁體中文)',
  'zh-hant': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  de: 'German (Deutsch)',
}
const RUN_STATS = ['sessionStats', 'tokenUsage', 'contextPressure']
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)
const nonNegativeInt = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined)

// Local CLI agents run many internal tool steps inside one DSH turn, so their
// `assistant/message.usage` carries cumulative billed tokens. Replace DSH's
// cumulative `contextPressure` wholesale with the CLI's per-step occupancy, or
// omit it when the CLI has no fresh occupancy sample yet (e.g. after compaction).
export function runStatsValues(values, localContext) {
  if (values === null || values === undefined || typeof values !== 'object') return values
  const used = localContext?.stale === true ? undefined : nonNegativeInt(localContext?.used)
  const contextWindow = positiveInt(localContext?.size) ?? positiveInt(values.contextPressure?.contextWindow)
  return {
    ...values,
    contextPressure: used !== undefined && contextWindow !== undefined
      ? { pressureTokens: used, projectedTokens: used, contextWindow }
      : undefined,
  }
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export { errorCode }

export function install(rt) {
  installSide(rt)
  const { ctx, state } = rt

  // The DSH interface language of the last browser that asked for the team.
  let uiLocale
  rt.uiLocale = () => uiLocale
  rt.uiLanguage = () => {
    if (uiLocale === undefined) return undefined
    const lower = uiLocale.toLowerCase()
    return LANGUAGES[lower] ?? LANGUAGES[lower.split('-')[0]] ?? uiLocale
  }

  // Photos and files staged by `stage-image` / `stage-file` / `stage-upload-*`, kept until the message that names them is sent.
  const staged = new Map()
  const stagedFiles = new Map()
  const extUploadDir = join(tmpdir(), `ds-bot-ext-staged-${process.pid}-${randomUUID().slice(0, 8)}`)
  let extUploadDirReady = null
  let extInFlightBytes = 0
  const ensureExtUploadDir = async () => {
    if (extUploadDirReady === null) {
      extUploadDirReady = mkdir(extUploadDir, { recursive: true, mode: 0o700 }).catch((err) => {
        extUploadDirReady = null
        throw err
      })
    }
    await extUploadDirReady
    return extUploadDir
  }
  const hasExternalFileStorage = () => typeof ctx.get?.('attachments')?.saveFile === 'function'
    || typeof ctx.get?.('attachments')?.saveFileStream === 'function'
  const stagedDiskBytes = () => {
    let total = extInFlightBytes
    for (const entry of staged.values()) if (entry.path) total += entry.byteLength ?? 0
    for (const entry of stagedFiles.values()) if (entry.path) total += entry.byteLength ?? 0
    return total
  }
  const evictOldestDiskStaged = () => {
    let oldestMap = null
    let oldestKey = null
    let oldestAt = Infinity
    for (const map of [staged, stagedFiles]) {
      for (const [key, entry] of map) {
        if (!entry.path) continue
        if (entry.at < oldestAt) {
          oldestAt = entry.at
          oldestMap = map
          oldestKey = key
        }
      }
    }
    if (oldestMap === null) return false
    const victim = oldestMap.get(oldestKey)
    oldestMap.delete(oldestKey)
    victim?.dispose?.()
    return true
  }
  const ensureDiskQuota = (incomingBytes, now = Date.now()) => {
    sweepStaged(now)
    while (stagedDiskBytes() + incomingBytes > STAGE_DISK_QUOTA_BYTES && evictOldestDiskStaged()) { /* evict oldest disk entry */ }
    return stagedDiskBytes() + incomingBytes <= STAGE_DISK_QUOTA_BYTES
  }
  const stagedTotalBytes = () => {
    let total = 0
    for (const entry of staged.values()) if (!entry.path) total += entry.byteLength ?? 0
    for (const entry of stagedFiles.values()) if (!entry.path) total += entry.byteLength ?? 0
    return total
  }
  const sweepStaged = (now = Date.now()) => {
    for (const [id, entry] of staged) if (entry.at < now - STAGED_MS) { staged.delete(id); entry.dispose?.() }
    for (const [id, entry] of stagedFiles) if (entry.at < now - STAGED_MS) { stagedFiles.delete(id); entry.dispose?.() }
  }
  const evictOldestStaged = () => {
    const oldestImg = staged.entries().next().value
    const oldestFile = stagedFiles.entries().next().value
    if (oldestImg === undefined && oldestFile === undefined) return false
    if (oldestFile === undefined || (oldestImg !== undefined && oldestImg[1].at <= oldestFile[1].at)) {
      staged.delete(oldestImg[0])
      oldestImg[1].dispose?.()
    } else {
      stagedFiles.delete(oldestFile[0])
      oldestFile[1].dispose?.()
    }
    return true
  }
  const pruneStaged = (map, incomingBytes, now) => {
    sweepStaged(now)
    while (map.size >= STAGED_MAX_ENTRIES) {
      const oldest = map.entries().next().value
      if (oldest === undefined) break
      map.delete(oldest[0])
      oldest[1].dispose?.()
    }
    while (stagedTotalBytes() + incomingBytes > STAGED_TOTAL_MAX && evictOldestStaged()) { /* evict oldest across both maps */ }
  }
  const maxImageBytesOf = () => {
    const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
    return Number.isFinite(hostImageMax) && hostImageMax > 0
      ? Math.min(hostImageMax, STAGED_FILE_MAX)
      : STAGED_FILE_MAX
  }
  const stagedUploads = createStagedUploads({
    staged,
    stagedFiles,
    stagedTypes: STAGED_TYPES,
    uploadFileMax: UPLOAD_FILE_MAX,
    maxImageBytesOf,
    sanitizeFileName,
    decodeCanonicalBase64,
    hasFileUploads: () => typeof ctx.get?.('fileUploads')?.uploadStream === 'function',
    pruneStaged,
    sweepStaged,
  })
  const ok = value => ({ ok: true, value })
  const fail = (message, code = 'bot/error', details = {}) => ({ ok: false, error: { code, message, details } })
  const desktopRequired = () => fail('Local desktop access required.', 'bot/refused', { status: 403, reason: 'local-desktop-required' })
  // Models come from DSH, not state.json, so a provider added on the Models pages of Settings
  // changes the view without a new revision.
  let cachedModelsKeyCatalog
  let cachedModelsKeyDefault
  let cachedModelsKeyStr = ''
  const modelsKey = () => {
    const catalog = rt.cachedCatalog()
    const def = rt.cachedDefault() ?? ''
    if (catalog === cachedModelsKeyCatalog && def === cachedModelsKeyDefault) return cachedModelsKeyStr
    cachedModelsKeyCatalog = catalog
    cachedModelsKeyDefault = def
    cachedModelsKeyStr = `${catalog.map(entry => `${entry.ref}${entry.needsKey ? '!' : ''}${entry.reasoning ? `:${JSON.stringify(entry.reasoning)}` : ''}`).join(',')}|${def}`
    return cachedModelsKeyStr
  }
  const publicCards = (cards, decorate) => Object.fromEntries(Object.entries(cards ?? {}).map(([sessionId, raw]) => {
    const { imOrigin: _imOrigin, ...card } = raw
    const extra = decorate?.(sessionId, raw)
    return [sessionId, extra === undefined ? card : { ...card, ...extra }]
  }))

  // Secondary (read-only) windows read coordination.sqlite directly in readonly mode
  // (WAL on Unix/macOS; DELETE journal mode on Windows) without taking write locks or scheduling.
  const existingCoord = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const readOnlyCoord = () => (rt.readOnly() !== undefined ? existingCoord() : null)

  const coordTaskStatus = (work, openWaits) => {
    if (work.status === 'done') return 'completed'
    if (work.status === 'failed') return 'failed'
    if (work.status === 'stopped') return 'stopped'
    if (openWaits.some(w => w.kind === 'approval')) return 'waiting_approval'
    if (work.status === 'waiting' || openWaits.length > 0) return 'waiting_work'
    return 'running'
  }

  const readOnlyTasksForBot = (bot) => {
    const base = rt.taskViewOf?.(bot) ?? []
    const db = readOnlyCoord()
    if (!db) return base
    try {
      const works = db.listWorks({ botId: bot.id, kind: 'task', limit: 100 }).filter(w => w.apiRunId === null && w.originKind !== 'request_dedup' && w.originKind !== 'external')
      if (works.length === 0) return base
      const seen = new Set(base.map(item => item.id))
      const merged = [...base]
      for (const work of works) {
        const taskId = work.meta?.taskId ?? work.meta?.legacyTaskId ?? (work.workId.startsWith('task:') ? work.workId.slice(5) : work.workId)
        if (seen.has(taskId)) continue
        seen.add(taskId)
        const waits = db.listWaits({ workId: work.workId, status: 'open', limit: 20 })
        merged.push({
          id: taskId,
          sessionId: work.sessionId ?? work.logicalAddress,
          title: work.title ?? 'Background task',
          status: coordTaskStatus(work, waits),
          createdAt: work.createdAt,
          updatedAt: work.updatedAt,
          ...(work.startedAt != null ? { startedAt: work.startedAt } : {}),
          ...(work.finishedAt != null ? { finishedAt: work.finishedAt } : {}),
          ...(work.roomId != null ? { roomId: work.roomId } : {}),
          ...(work.resultSummary != null ? { summary: work.resultSummary } : {}),
          ...(work.error?.message ? { error: work.error.message } : {}),
        })
      }
      return merged
    } catch {
      return base
    }
  }

  const readOnlyLiveOverlay = (baseLive) => {
    const db = readOnlyCoord()
    if (!db) return baseLive
    try {
      const activeWorks = db.listWorks({ activeOnly: true, limit: 500 }).filter(w => w.apiRunId === null && w.originKind !== 'request_dedup' && w.originKind !== 'external')
      const botsWork = { ...baseLive.work.bots }
      const activity = { ...baseLive.activity }
      const paused = [...baseLive.work.paused]
      const seenPaused = new Set(paused.map(item => item?.id).filter(Boolean))

      for (const work of activeWorks) {
        if (work.status === 'running' && work.botId && rt.botOf(work.botId)) {
          if (botsWork[work.botId] === undefined) {
            botsWork[work.botId] = {
              sessionId: work.sessionId ?? rt.chatOf(work.botId),
              since: work.claimedAt ?? work.startedAt ?? work.updatedAt,
              ...(work.kind === 'task' ? { taskId: work.meta?.taskId ?? work.meta?.legacyTaskId ?? (work.workId.startsWith('task:') ? work.workId.slice(5) : work.workId) } : {}),
            }
          }
          if (activity[work.botId] === undefined || activity[work.botId] === 'idle') {
            activity[work.botId] = 'working'
          }
        }
        if ((work.status === 'paused' || work.status === 'needs_verification') && !seenPaused.has(work.workId)) {
          seenPaused.add(work.workId)
          paused.push({
            id: work.workId,
            ...(work.workRef ? { ref: work.workRef } : {}),
            botId: work.botId,
            to: work.botId,
            reason: work.pauseReason ?? work.status,
            detail: work.pauseDetail ?? null,
            status: work.status,
            at: work.updatedAt,
          })
        }
      }

      // `baseLive.work.waiting` (`rt.waitingView()`) already reads `rt.coordDb` directly
      // and returns `{ bots, rooms, for, waits }`; keep its exact shape intact.
      const delegations = rt.roomDelegationsView?.(db) ?? baseLive.work?.delegations ?? {}
      return {
        ...baseLive,
        activity,
        work: {
          ...baseLive.work,
          bots: botsWork,
          delegations,
          paused,
        },
      }
    } catch {
      return baseLive
    }
  }

  const findUserQuestionWaits = ({ kind, cardId, callId, includeClosed = false, exactCardOnly = false }) => {
    const db = existingCoord()
    if (!db || db.readonly || db.isClosed?.()) return { db, matches: [] }
    const matches = db.findUserQuestionWaitsByCard({
      cardKind: kind,
      cardId,
      callId,
      includeClosed,
      exactCardOnly,
    })
    return { db, matches }
  }

  // The card answer is sent as a real user/card reply, not as a coordination relay batch.
  // Carry the owning work on that reply so the continuation turn can rejoin the delegation
  // tree; only non-foreground works need lifecycle adoption.
  const userQuestionReplySource = ({ sessionId, kind, cardId, callId }) => {
    const found = findUserQuestionWaits({ sessionId, kind, cardId, callId })
    const { db } = found
    if (!db) return {}
    let { matches } = found
    const foregroundSource = () => {
      const botId = rt.chatOwners?.get?.(sessionId) ?? rt.selfOf?.(sessionId)
      const work = botId === undefined ? undefined : (db.getForegroundWork?.(botId) ?? rt.ensureForegroundWorkForBot?.(botId))
      return work === undefined ? {} : { coordWorkId: work.workId }
    }
    if (matches.length === 0 && typeof cardId === 'string' && cardId !== '') {
      // Cancellation closes the wait before the user necessarily closes the card. The wait row
      // is still the durable card→work binding: use it to route the late answer into the
      // terminal discard path instead of falling back to the foreground work.
      matches = findUserQuestionWaits({ kind, cardId, includeClosed: true, exactCardOnly: true }).matches
        .filter(wait => wait.status !== 'open')
    }
    if (matches.length === 0) return foregroundSource()
    let fallback
    let terminal
    for (const wait of matches) {
      const work = db.getWork(wait.workId)
      if (!work) continue
      const base = { coordWorkId: work.workId, coordWaitTarget: wait.targetId }
      if (work.status === 'done' || work.status === 'failed' || work.status === 'stopped' || wait.status === 'cancelled') {
        if (work.kind !== 'foreground') {
          terminal ??= {
            ...base,
            coordDirectContinuation: true,
            coordDiscardContinuation: true,
            idempotencyKey: `coord-direct:${work.workId}:${kind}:${cardId}:${randomUUID()}`,
          }
        }
        continue
      }
      if (work.kind === 'foreground') {
        fallback ??= base
        continue
      }
      return {
        ...base,
        coordDirectContinuation: true,
        idempotencyKey: `coord-direct:${work.workId}:${kind}:${cardId}:${randomUUID()}`,
      }
    }
    return terminal ?? fallback ?? foregroundSource()
  }

  // Closes any open `waits(kind='user_question')` matching a question or view card when the
  // user submits or dismisses it. Runs only on the writable lock-holding host.
  const resolveUserQuestionWait = ({ sessionId, kind, cardId, callId, status = 'resolved', resolution }) => {
    const { db, matches } = findUserQuestionWaits({ sessionId, kind, cardId, callId })
    if (!db || db.readonly || db.isClosed?.()) return undefined
    try {
      if (matches.length === 0) return { matches: [], resolvedWorkIds: [] }
      const realWokenWorkIds = []
      db.transaction(() => {
        for (const w of matches) {
          db.resolveWait({
            waitId: w.waitId,
            status,
            resolution: { kind, cardId, sessionId, ...resolution },
            wake: false,
          })
          // `answerQuestion` / `answerView` already delivered the reply via `agent.followup`
          // (and `dismiss-*` must not start a turn). Wake the work only when no required waits
          // remain open AND there is at least one unread waking message waiting in its inbox,
          // so we never fire a phantom `"(continue work)"` turn when inbox is empty.
          const openReq = db.listWaits({ workId: w.workId, status: 'open', limit: 20 })
            .filter(item => item.required)
          if (openReq.length === 0) {
            const work = db.getWork(w.workId)
            if (work && (work.status === 'waiting' || work.status === 'idle')) {
              const unreadWaking = db.listInbox(w.workId, { unreadOnly: true, includeNotes: false, limit: 1 })
              if (unreadWaking.length > 0) {
                db.requeueInterruptedWork(w.workId, { reason: 'pending_inbox_after_user_question' })
                realWokenWorkIds.push(w.workId)
              }
            }
          }
        }
      })
      for (const workId of realWokenWorkIds) {
        void Promise.resolve(rt.kickScheduler?.({ workId })).catch(() => {})
      }
      return { matches, resolvedWorkIds: matches.map(w => w.workId) }
    } catch (error) {
      rt.warn?.('ds-bot: resolving user_question wait (%s) failed: %s', cardId ?? sessionId, error?.message ?? error)
      return undefined
    }
  }

  const botTailOf = (botId) => {
    const partId = rt.chatOf?.(botId) ?? botId
    const tail = rt.chatTail?.(partId)
    const liveTurn = rt.latestTurnOf?.(partId)
    const latestTurn = tail?.latestTurn !== undefined && liveTurn !== undefined
      ? Math.max(tail.latestTurn, liveTurn)
      : (liveTurn ?? tail?.latestTurn)
    return {
      ...(tail ? { lastAt: tail.lastAt, preview: tail.preview, ...(tail.lastBotAt !== undefined ? { lastBotAt: tail.lastBotAt } : {}) } : {}),
      ...(latestTurn !== undefined ? { latestTurn } : {}),
    }
  }
  const cleanPartsView = segments => {
    const cleanParts = segments.filter(segment => segment.cleanPart === true).map(segment => segment.sessionId)
    return cleanParts.length > 0 ? { cleanParts } : {}
  }
  const view = () => ({
    revision: state.revision,
    workspaceId: state.workspaceId ?? null,
    // `mainBotId` is the first Main Bot, which the sidebar shows as its tile.
    mainBotId: state.mainBotIds[0] ?? null,
    mainBotIds: state.mainBotIds,
    // `sessionId` is the Bot's current own-chat part; `parts` its earlier ones.
    // `waiting`: the Bot holds its greeting until the user picks its model or fixes
    // what failed it. `blocked`: the facts of a failure only the user can fix (turns.js).
    bots: Object.values(state.bots).map(({ segments, kickoff, agentPresetDefault, agentPresetDefaultPending, tasks: _rawTasks, ...bot }) => {
      const partId = rt.chatOf(bot.id)
      const botTasks = readOnlyTasksForBot(state.bots[bot.id])
      return {
        ...bot, sessionId: partId, parts: (segments ?? []).map(segment => segment.sessionId),
        ...cleanPartsView(segments ?? []),
        ...(botTasks.length > 0 ? { tasks: botTasks } : {}),
        ...(kickoff ? { waiting: true } : {}),
        // `engine` is the Bot's local-agent route, present only on abots.
        ...(rt.localAgentBadge?.(bot.model ?? bot.appliedModel) !== undefined ? { engine: rt.localAgentBadge(bot.model ?? bot.appliedModel) } : {}),
        ...botTailOf(bot.id),
      }
    }),
    // `sessionId` is the group's own Session's current part, `ownParts` its earlier
    // ones; `parts` the members' hidden group Sessions and their earlier segments,
    // for usage.
    rooms: Object.values(state.rooms).map(({ log, seen, paused, sessions, segments, parts: ownParts, ...room }) => {
      const archived = [...Object.values(segments ?? {}).flat(), ...(ownParts ?? [])]
      const parts = [...Object.values(sessions ?? {}), ...archived.map(segment => segment.sessionId)]
      const memberSessions = Object.fromEntries(room.members.filter(id => typeof sessions?.[id] === 'string').map(id => [id, sessions[id]]))
      const raw = (log ?? []).filter(line => line.kind === undefined).at(-1)
      const last = raw === undefined ? undefined : rt.projectRoomLine(room, raw)
      const lastBody = last ? (last.text || (Array.isArray(last.presented) ? last.presented.map(file => presentedFileName(file.path)).join(', ') : '')) : ''
      return { ...room, sessionId: rt.sessionOfRoom(room), ownParts: (ownParts ?? []).map(segment => segment.sessionId), parts, memberSessions, ...cleanPartsView(archived), ...(last ? { lastAt: last.time, preview: last.who === 'User' ? lastBody : `${last.who}：${lastBody}` } : {}) }
    }),
    exchangeTurns: state.exchangeTurns,
    questions: publicCards(state.questions),
    views: publicCards(state.views),
    resolvedViews: state.resolvedViews ?? {},
    closedCards: state.closedCards ?? {},
    // Each Bot's side chats, in creation order. The answers never join the
    // model-visible history; the side panel reads them here.
    sideChats: rt.sideView?.() ?? {},
    // The team's DSH Agent (at most one): plain dsh Sessions, not Bots.
    agents: rt.isolatedHost ? [] : Object.values(state.agents),
    // Sidebar sections that group Bots, group chats and the DSH Agent by workflow.
    sections: state.sections ?? [],
    // Key names and who may use them; values never leave the host.
    secrets: rt.secretsView(),
    // How the secrets file is stored and whether this process can read it now.
    secretStore: rt.secretStoreStatus(),
    capabilities: rt.capabilityLibraryView(),
    secretRequests: Object.fromEntries(Object.entries(state.secretRequests ?? {}).map(([botId, requests]) => [
      botId, requests.filter(request => request.roomId === undefined
        || (request.status !== 'pending' && request.answerPending !== true)
        || rt.isLocalAgentSession?.(rt.groupSecretSession(botId, request)) !== true)
        .map(request => request.answerPending === true ? { ...request, status: 'pending' } : request),
    ])),
    configProposals: publicProposalsView(state, publicConfigProposal),
    colors: [...COLORS, ...EXTRA_COLORS],
    models: rt.cachedCatalog(),
    defaultModel: rt.cachedDefault() ?? null,
    profileDefaultModel: rt.defaultRef() ?? null,
    permissions: rt.permissionCatalog?.() ?? null,
    chiefPermissions: rt.state?.mainBotIds?.[0]
      ? (rt.permissionCatalog?.(rt.state.mainBotIds[0]) ?? null)
      : (rt.permissionCatalog?.() ?? null),
    modelsKey: modelsKey(),
    prefs: state.prefs,
    imageLimits: (() => {
      const hostLimits = ctx.get?.('attachments')?.imageLimits
      const hostImageMax = hostLimits?.maxImageBytes
      const maxImageBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
        ? Math.min(hostImageMax, STAGED_FILE_MAX)
        : STAGED_FILE_MAX
      const mediaTypes = Array.isArray(hostLimits?.mediaTypes)
        ? hostLimits.mediaTypes.filter(type => STAGED_TYPES.has(type))
        : undefined
      const maxImagesPerMessage = Number.isFinite(hostLimits?.maxImagesPerMessage) && hostLimits.maxImagesPerMessage > 0
        ? hostLimits.maxImagesPerMessage
        : undefined
      const maxMessageImageBytes = Number.isFinite(hostLimits?.maxMessageImageBytes) && hostLimits.maxMessageImageBytes > 0
        ? hostLimits.maxMessageImageBytes
        : undefined
      return {
        maxImageBytes,
        maxFileBytes: UPLOAD_FILE_MAX,
        maxBatchBytes: STAGED_TOTAL_MAX,
        ...(maxImagesPerMessage !== undefined ? { maxImagesPerMessage } : {}),
        ...(maxMessageImageBytes !== undefined ? { maxMessageImageBytes } : {}),
        ...(mediaTypes && mediaTypes.length > 0 ? { mediaTypes } : {}),
      }
    })(),
    // Per-Bot extension grant review state (issue 05): approved members and
    // pending discoveries, secret-free. Rides the state revision so a
    // background syncPendingExtensions write refreshes the settings page.
    extensionGrants: Object.fromEntries(Object.values(state.bots ?? {}).map(bot => [
      bot.id, rt.extensionGrantSummary?.(bot.id) ?? { members: [], pending: [] },
    ])),
    approvalReviews: rt.approvalReviewsView?.() ?? [],
    // False when config.memory turns memory off: no Memory row or panel.
    memory: Boolean(rt.memoryEnabled),
    memoryReview: rt.memoryReviewEnabled?.() === true,
    memoryReviewAvailable: Boolean(rt.memoryEnabled) && rt.config?.memoryReview !== false,
    autoDreamAvailable: Boolean(rt.memoryEnabled) && rt.config?.memoryReview !== false && rt.config?.autoDreamEnabled !== false,
    readOnly: rt.readOnly() ?? null,
  })
  // What changes without a new revision, sent with every state answer. `learning`:
  // each Bot's pending skill proposals; `learningSettled`: the answered ones of its
  // current chat part. `memoryNews`:
  // per Bot or group chat, its latest memory change; `memoryReviews`: memory reviews waiting or
  // running; `work`: per Bot, the turn it runs and its tool; per group, the members whose
  // turn there runs; the approvals waiting; per Bot, who it waits for to hand back work;
  // and per Session, when its running turn began.
  const isActiveThreadConfigProposal = (p, threadId) => {
    if (!p || !p.externalContext || p.externalContext.isSubDelegation) return false
    if (p.externalContext.threadId !== threadId) return false
    if (p.status === 'pending') return true
    return p.kind === 'access'
      && p.status === 'partially_approved'
      && Array.isArray(p.accessItems)
      && p.accessItems.some(item => item?.state === 'pending')
  }

  const compactExternalPreview = raw => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 140)

  const deriveExternalThreadPreview = (entry, { status = '', work = null, openWaits = [], requestPreview = '' } = {}) => {
    const qWait = Array.isArray(openWaits) ? openWaits.find(w => w?.kind === 'user_question') : null
    const qText = compactExternalPreview(qWait?.meta?.question || qWait?.meta?.prompt)
    if (qText) return qText
    if (status === 'failed') {
      const errText = compactExternalPreview(work?.error?.message ?? (typeof work?.error === 'string' ? work.error : ''))
      if (errText) return errText
    }
    if (status === 'completed') {
      const sumText = compactExternalPreview(work?.resultSummary || work?.externalReplyMeta?.replyText)
      if (sumText) return sumText
    }
    return compactExternalPreview(
      entry?.preview
      || requestPreview
      || work?.resultSummary
      || work?.externalReplyMeta?.replyText,
    )
  }

  const loadExternalRootRuntimeMap = () => {
    const map = new Map()
    const extSessions = state.externalSessions
    if (!extSessions || typeof extSessions !== 'object') return map
    const db = existingCoord()
    if (!db || db.isClosed?.()) return map
    for (const entry of Object.values(extSessions)) {
      if (!entry || (entry.role ?? 'root') !== 'root') continue
      if (typeof entry.threadId !== 'string' || entry.threadId === '' || !rt.botOf?.(entry.botId)) continue
      let work = null
      let openWaits = []
      let requestPreview = ''
      try {
        if (entry.rootWorkId && typeof db.getWork === 'function') {
          work = db.getWork(entry.rootWorkId) ?? null
        }
        if (work && typeof db.listWaits === 'function') {
          openWaits = db.listWaits({ workId: entry.rootWorkId, status: 'open' }) ?? []
        }
        if (work
          && !compactExternalPreview(entry.preview)
          && !compactExternalPreview(work.resultSummary || work.externalReplyMeta?.replyText)
          && typeof db.latestInboxPreview === 'function') {
          requestPreview = db.latestInboxPreview(entry.rootWorkId) ?? ''
        }
      } catch {
        work = null
        openWaits = []
        requestPreview = ''
      }
      map.set(entry.threadId, { work, openWaits, requestPreview })
    }
    return map
  }

  const deriveExternalThreadUiStatus = (entry, { hasThreadApproval = false, hasThreadCfg = false, cached } = {}) => {
    let work = null
    let openWaits = []
    if (cached !== undefined) {
      work = cached?.work ?? null
      openWaits = Array.isArray(cached?.openWaits) ? cached.openWaits : []
    } else {
      try {
        const db = existingCoord()
        if (db && entry.rootWorkId && typeof db.getWork === 'function') {
          work = db.getWork(entry.rootWorkId) ?? null
        }
        if (work && db && typeof db.listWaits === 'function') {
          openWaits = db.listWaits({ workId: entry.rootWorkId, status: 'open' }) ?? []
        }
      } catch {
        work = null
        openWaits = []
      }
    }
    const turnLive = Boolean(entry.sessionId && rt.live?.get?.(entry.sessionId)?.turn !== undefined)
    if (!work) return hasThreadApproval || hasThreadCfg ? 'waiting_approval' : (turnLive ? 'running' : '')
    if (work.status === 'done') return 'completed'
    if (work.status === 'failed') return 'failed'
    if (work.status === 'stopped') return 'stopped'
    if (work.status === 'stopping') return 'stopping'
    if (work.status === 'paused' || work.status === 'needs_verification') return 'paused_verification'
    if (openWaits.some(w => w?.kind === 'user_question')) return 'needs_input'
    if (hasThreadApproval || hasThreadCfg || openWaits.some(w => w?.kind === 'approval' || w?.kind === 'secret')) {
      return 'waiting_approval'
    }
    // Keep delegated root thread as 'delegating' while sub-Bot handles its own approval.
    if (openWaits.some(w => w?.kind === 'call' || w?.kind === 'ask' || w?.kind === 'worker')) return 'delegating'
    if (work.status === 'running' || turnLive) return 'running'
    return 'queued'
  }

  const buildExternalThreadsLive = (approvals, extMap = null) => {
    const extSessions = state.externalSessions
    if (!extSessions || typeof extSessions !== 'object') return []
    const pendingApprovals = Array.isArray(approvals) ? approvals : []
    const out = []
    for (const entry of Object.values(extSessions)) {
      if (!entry || (entry.role ?? 'root') !== 'root') continue
      if (!rt.botOf?.(entry.botId)) continue
      const segIds = (Array.isArray(entry.segments) ? entry.segments : [])
        .map(s => s?.sessionId)
        .filter(sid => typeof sid === 'string' && sid !== '' && sid !== entry.sessionId)
      const uniqueSegs = [...new Set(segIds)]
      const cached = extMap?.get(entry.threadId)
      let work = null
      if (extMap) {
        work = cached?.work ?? null
      } else {
        try {
          const db = existingCoord()
          if (db && entry.rootWorkId && typeof db.getWork === 'function') {
            work = db.getWork(entry.rootWorkId) ?? null
          }
        } catch {
          work = null
        }
      }
      const hasThreadApproval = pendingApprovals.some(a => a
        && a.answerable !== false
        && a.botId === entry.botId
        && a.externalContext
        && !a.externalContext.isSubDelegation
        && a.externalContext.threadId === entry.threadId)
      const hasThreadCfg = (state.configProposals?.[entry.botId] ?? []).some(p => isActiveThreadConfigProposal(p, entry.threadId))
      const status = deriveExternalThreadUiStatus(entry, { hasThreadApproval, hasThreadCfg, ...(extMap ? { cached: cached ?? { work: null, openWaits: [] } } : {}) })
      const openWaits = cached?.openWaits ?? []
      let requestPreview = cached?.requestPreview ?? ''
      if (!extMap && work && !requestPreview && !compactExternalPreview(entry.preview) && !compactExternalPreview(work.resultSummary || work.externalReplyMeta?.replyText)) {
        try {
          const db = existingCoord()
          if (db && typeof db.latestInboxPreview === 'function') {
            requestPreview = db.latestInboxPreview(entry.rootWorkId) ?? ''
          }
        } catch {
          requestPreview = ''
        }
      }
      const preview = deriveExternalThreadPreview(entry, { status, work, openWaits, requestPreview })
      out.push({
        threadId: entry.threadId,
        botId: entry.botId,
        callerId: entry.callerId ?? '',
        callerName: entry.callerName ?? work?.meta?.callerName ?? entry.callerId ?? '',
        threadKey: entry.threadKey ?? '',
        sessionId: entry.sessionId ?? null,
        ...(uniqueSegs.length > 0 ? { segmentSessionIds: uniqueSegs } : {}),
        rootWorkId: entry.rootWorkId ?? null,
        createdAt: entry.createdAt ?? 0,
        updatedAt: Math.max(entry.updatedAt ?? 0, work?.updatedAt ?? 0),
        ...(entry.archivedAt != null ? { archivedAt: entry.archivedAt } : {}),
        ...(status ? { status } : {}),
        ...(preview ? { preview } : {}),
      })
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0))
    return out
  }

  const buildSessionOwnersLive = () => {
    const owners = {}
    const setOwner = (sid, value) => {
      if (typeof sid === 'string' && sid !== '' && !Object.hasOwn(owners, sid)) owners[sid] = value
    }
    const setExt = (sid, rec) => {
      if (!rec?.botId) return
      if (rec.role === 'sub') setOwner(sid, { kind: 'bot', botId: rec.botId })
      else if (rec.threadId) setOwner(sid, { kind: 'external-thread', botId: rec.botId, threadId: rec.threadId })
      else setOwner(sid, { kind: 'bot', botId: rec.botId })
    }
    for (const [sid, rec] of rt.externalOwners?.entries?.() ?? []) setExt(sid, rec)
    for (const [sid, rec] of rt.externalPastOwners?.entries?.() ?? []) setExt(sid, rec)
    for (const [sid, rec] of rt.taskOwners?.entries?.() ?? []) {
      if (rec?.roomId) setOwner(sid, { kind: 'room', roomId: rec.roomId })
      else if (rec?.botId) setOwner(sid, { kind: 'bot', botId: rec.botId })
    }
    for (const [sid, rec] of rt.groupOwners?.entries?.() ?? []) {
      if (rec?.roomId) setOwner(sid, { kind: 'room', roomId: rec.roomId })
    }
    for (const [sid, rec] of rt.pastOwners?.entries?.() ?? []) {
      if (rec?.roomId) setOwner(sid, { kind: 'room', roomId: rec.roomId })
      else if (rec?.botId) setOwner(sid, { kind: 'bot', botId: rec.botId })
    }
    return owners
  }

  const live = () => {
    const approvals = rt.approvalsView()
    const extMap = loadExternalRootRuntimeMap()
    const externalQuestions = rt.externalQuestionsView?.(extMap) ?? {}
    const paused = rt.pausedWorksView?.() ?? []
    return readOnlyLiveOverlay({
      secretStore: rt.secretStoreStatus(),
      secrets: rt.secretsView(),
      activity: rt.activityView(),
      work: { bots: rt.workView(), rooms: rt.roomWorkView(), delegations: rt.roomDelegationsView?.() ?? {}, activeRooms: Object.values(state.rooms ?? {}).filter(room => rt.roomActive?.(room.id) === true).map(room => room.id), approvals, waiting: rt.waitingView?.() ?? {}, paused, turns: rt.turnsView?.() ?? {}, steered: rt.steeredView?.() ?? {}, canBackground: rt.canBackgroundView?.() ?? {} },
      externalThreads: buildExternalThreadsLive(approvals, extMap),
      externalQuestions,
      sessionOwners: buildSessionOwnersLive(),
      memoryNews: rt.memoryNews?.() ?? {},
      memoryReviews: rt.memoryReviews?.() ?? 0,
      modelActivity: rt.modelActivity ?? {},
      learning: rt.learningView?.() ?? {},
      learningSettled: rt.learningSettledView?.() ?? {},
      capabilityStatuses: rt.capabilityStatusesView(),
      extensionGrants: Object.fromEntries(Object.values(state.bots ?? {}).map(bot => [
        bot.id, rt.extensionGrantSummary?.(bot.id) ?? { members: [], pending: [] },
      ])),
      // Why this host cannot write the team, or null. It changes without a save — the
      // other dsh can quit while this window stays open and this host takes the lock
      // over — so a window learns that it may write again without a reload.
      readOnly: rt.readOnly() ?? null,
      // Everything across the team that waits on the user (inbox.js): one list for the
      // sidebar, the inbox page, the phone and notifications.
      inbox: rt.inboxView?.({ approvals, externalQuestions }) ?? null,
      // Whether DSH's speech-to-text controller (Voice Input plugin) is active on this host.
      speech: Boolean(ctx.get?.('speechController')),
      // Pending DSH user-questions & plan-review requests (Classic sessions & own-window fallback).
      userQuestions: rt.userQuestionsView?.() ?? [],
      // User-authored queued messages per active Session (`next-turn` inbox).
      sessionQueues: rt.sessionQueuesView?.() ?? {},
      // Per-Bot own-chat tail metadata (lastAt, lastBotAt, latestTurn, preview) changes on
      // normal turns and stopped retries without bumping state.revision, so it rides on live()
      // for unchanged-revision mobile polls. Empty sessions stay omitted so cold fillTail
      // resolving `{ lastAt: 0, preview: '' }` never churns liveKey.
      botTails: Object.fromEntries(Object.values(state.bots).flatMap((bot) => {
        const entry = botTailOf(bot.id)
        const hasData = (entry.lastAt ?? 0) > 0
          || (entry.preview ?? '') !== ''
          || entry.lastBotAt !== undefined
          || entry.latestTurn !== undefined
        return hasData ? [[bot.id, entry]] : []
      })),
    })
  }
  // The live fields' sources are spread across the host with no single change
  // counter, so the serialized answer itself is the detector: a poll whose `live`
  // still names it gets only the key back, not the fields again. The key carries
  // a per-run prefix: a window can outlive the host, and a counter that restarts
  // at 1 would let its stale key name a different answer.
  const liveRun = randomUUID()
  let liveSeq = 0
  let liveCache = null
  const liveAnswer = () => {
    const value = live()
    const json = JSON.stringify(value)
    if (liveCache?.json === json) return liveCache
    return liveCache = { key: `${liveRun}:${++liveSeq}`, value, json }
  }
  // What a host that only reads the team may still answer.
  // Updates change the dsh profile, not the team, so a reading host may run them too.
  // Explicitly registered domain routes declare `readOnly: true` on their own entries.
  const READS = new Set(['secret-store', 'secret-unlock', 'secret-refresh-external', 'state', 'models', 'presets', 'efforts', 'earlier', 'chat', 'bot-task-read', 'run-stats', 'room-progress', 'group-rows', 'group-relay-replies', 'exchange', 'exchange-text', 'file-text', 'schedules', 'memory-view', 'memory-history', 'approval-answer', 'thinking', 'avatar-library', 'avatar', 'image', 'file-download', 'changes-check', 'session-page', 'session-mentions', 'job-list', 'job-read', 'extension-grants-decide'])

  const registry = createChannelRegistry({
    inlineRoutes: INLINE_CHANNEL_ROUTES,
    prefixRoutes: PREFIX_CHANNEL_ROUTES,
  })
  const registerChannelRoutes = (domain, routes) => registry.register(domain, routes)

  // Explicit single-place composition of domain route tables (#3140 Step 2).
  const unwrapStagedResult = (res) => {
    if (res?.ok === true) return res.value
    const err = new Error(res?.error?.message ?? 'Upload failed')
    err.code = res?.error?.code ?? 'bot/error'
    if (res?.error?.details !== undefined) err.details = res.error.details
    throw err
  }
  registerChannelRoutes('diagnostics', diagnosticsRoutes(rt))
  registerChannelRoutes('usage', {
    usage: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.usageView({ timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined })
      },
    },
  })
  registerChannelRoutes('sidebar', {
    'pin-order': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.reorderPinned(body)
        return view()
      },
    },
  })
  registerChannelRoutes('staged-uploads', {
    'stage-upload-start': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.start(body, meta)) },
    'stage-upload-chunk': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.chunk(body, meta)) },
    'stage-upload-finish': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.finish(body, meta)) },
    'stage-upload-abort': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.abort(body, meta)) },
  })
  registerChannelRoutes('input-inbox', {
    'stage-input-files': {
      readOnly: false,
      handler: async ({ body, signal }) => {
        await rt.load()
        return rt.stageInputFiles({ sessionId: body?.sessionId, items: body?.items, signal })
      },
    },
  })
  registerChannelRoutes('parts', partsRoutes(rt))
  registerChannelRoutes('script-schedules', scheduleScriptRoutes(rt))
  registerChannelRoutes('inbox', inboxRoutes(rt))
  registerChannelRoutes('bot-access', botAccessRoutes(rt))
  registerChannelRoutes('team-availability', teamAvailabilityRoutes(rt))
  registerChannelRoutes('dream-learning', {
    'learning-answer': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof rt.learningEndpoint !== 'function') throw Object.assign(new Error('Automatic learning is turned off on this host'), { code: 'bot/not-found' })
        await rt.load()
        return rt.learningEndpoint('learning-answer', body)
      },
    },
  })
  let configProposalAnswerQueue = Promise.resolve()
  const applyConfigProposalAnswer = async (proposalId, approve) => {
    const found = findConfigProposal(state, proposalId)
    if (!found) throw Object.assign(new Error('Config proposal not found'), { code: 'bot/not-found' })
    const { ownerBotId, proposal } = found
    const lockBotId = proposal.botId ?? ownerBotId
    const runWithLock = async () => {
      const db = existingCoord()
      const writableDb = db && !db.readonly && !db.isClosed?.() ? db : null
      const isExternal = proposal.rootWorkId !== undefined || proposal.externalContext !== undefined || (typeof proposal.logicalAddress === 'string' && proposal.logicalAddress.startsWith('ext:'))
      const waitId = `wt_cfg_${proposal.id}`
      const findWait = () => {
        if (!writableDb) return undefined
        return writableDb.listWaits?.({ kind: 'approval', targetId: `config_proposal:${proposal.id}`, limit: 1 })?.[0]
          ?? writableDb.getWait?.(waitId)
      }
      const updateWaitMeta = (patch) => {
        const w = findWait()
        if (!w || !writableDb) return undefined
        const nextMeta = { ...(w.meta ?? {}), ...patch }
        if (typeof writableDb.updateWaitMeta === 'function') writableDb.updateWaitMeta(w.waitId, nextMeta)
        return w
      }
      const settleExternalWait = ({ status, resolution, text, role = 'update', wake }) => {
        const w = findWait()
        if (!w || !writableDb) return { workWoken: false }
        return writableDb.transaction(() => {
          const res = writableDb.resolveWait({
            waitId: w.waitId,
            status,
            resolution,
            ...(text ? {
              inboxMessage: {
                kind: 'answer',
                senderAddress: 'user',
                dedupKey: `config_proposal:${proposal.id}`,
                bodyPreview: text.slice(0, 400),
                payload: {
                  proposalId: proposal.id,
                  role,
                  text,
                  status,
                },
              },
            } : {}),
            wake: wake === true,
          })
          const rootId = proposal.rootWorkId ?? w.workId
          if (rootId) {
            const tr = writableDb.evaluateExternalRootTransition?.(rootId)
            if (tr?.changed === true && tr.snapshot) rt.emitExternalRunChanged?.(tr.snapshot)
          }
          return res
        })
      }
      const isExternalCancelledOrStale = () => {
        if (!isExternal) return false
        const rootId = proposal.rootWorkId
        if (!rootId || !writableDb) return true
        if (writableDb.isExternalRootStoppingOrTerminal?.(rootId) === true) return true
        const rootWork = writableDb.getWork?.(rootId)
        if (!rootWork || ['done', 'failed', 'stopped', 'stopping'].includes(rootWork.status)) return true
        const w = findWait()
        if (w && w.status !== 'open') return true
        const ext = rt.externalOwners?.get?.(proposal.sessionId)
        if (proposal.sessionEpoch !== undefined && (!ext || (ext.sessionEpoch ?? 0) !== proposal.sessionEpoch)) return true
        return false
      }
      const verifySecretsState = (secretChange) => {
        if (!secretChange || typeof rt.secretsView !== 'function') return true
        const view = rt.secretsView()
        const list = Array.isArray(view) ? view : (Array.isArray(view?.items) ? view.items : [])
        const isAllowed = (item) => Boolean(item) && (item.scope === 'all' || (Array.isArray(item.scope) && item.scope.includes(proposal.botId)))
        for (const name of secretChange.grant) {
          const item = list.find(entry => entry?.name === name)
          if (!isAllowed(item)) return false
        }
        for (const name of secretChange.revoke) {
          const item = list.find(entry => entry?.name === name)
          if (item && isAllowed(item)) return false
        }
        return true
      }

      const prevStatus = proposal.status
      const hasPrevSettledAt = Object.hasOwn(proposal, 'settledAt')
      const prevSettledAt = proposal.settledAt
      const notifyBotId = proposal.requestedBy ?? ownerBotId ?? proposal.botId
      const targetName = rt.botOf(proposal.botId)?.name ?? proposal.botId
      const changedKeys = (Array.isArray(proposal.changes) ? proposal.changes : []).map(item => item.key).join(', ')

      // Already durably applied before a crash/retry: NEVER roll back or re-apply; just settle wait.
      if (proposal.applyProgress === 'applied' && proposal.status !== 'pending') {
        if (isExternal) {
          const rootStopping = writableDb?.isExternalRootStoppingOrTerminal?.(proposal.rootWorkId) === true
          const res = settleExternalWait({
            status: 'resolved',
            resolution: { proposalId: proposal.id, decision: 'approved', applyProgress: 'settled' },
            text: rootStopping ? undefined : `The user approved and applied your proposed config changes (${changedKeys}) for ${targetName}. Continue the pending task if you were waiting on this approval.`,
            wake: !rootStopping,
          })
          if (!rootStopping && res?.workWoken === true) {
            void Promise.resolve(rt.kickScheduler?.({ botId: notifyBotId, workId: proposal.workId ?? proposal.rootWorkId })).catch(() => {})
          }
        }
        return { proposal: publicConfigProposal(proposal), alreadySettled: true, applied: false }
      }
      if (proposal.status !== 'pending') {
        return { proposal: publicConfigProposal(proposal), alreadySettled: true, applied: false }
      }
      const readOnlyReason = rt.readOnly?.()
      if (readOnlyReason !== undefined) throw Object.assign(new Error(readOnlyReason), { code: 'bot/read-only' })
      const lease = rt.teamWriteLease?.()

      // Cancel wins before durable config commit.
      if (isExternal && isExternalCancelledOrStale()) {
        proposal.status = 'cancelled'
        proposal.applyProgress = 'cancelled'
        proposal.settledAt = Date.now()
        try {
          await rt.save()
        } catch (error) {
          proposal.status = prevStatus
          if (hasPrevSettledAt) proposal.settledAt = prevSettledAt
          else delete proposal.settledAt
          throw error
        }
        settleExternalWait({
          status: 'cancelled',
          resolution: { proposalId: proposal.id, decision: 'cancelled', applyProgress: 'cancelled' },
          wake: false,
        })
        return { proposal: publicConfigProposal(proposal), alreadySettled: false, applied: false, cancelled: true }
      }

      if (!approve) {
        proposal.status = 'rejected'
        proposal.applyProgress = 'settled'
        proposal.settledAt = Date.now()
        try {
          await rt.save()
        } catch (error) {
          proposal.status = prevStatus
          if (hasPrevSettledAt) proposal.settledAt = prevSettledAt
          else delete proposal.settledAt
          throw error
        }
        if (isExternal) {
          const rootStopping = writableDb?.isExternalRootStoppingOrTerminal?.(proposal.rootWorkId) === true
          const res = settleExternalWait({
            status: 'resolved',
            resolution: { proposalId: proposal.id, decision: 'rejected', applyProgress: 'settled' },
            text: rootStopping ? undefined : `The user rejected your proposed config changes (${changedKeys}) for ${targetName}. No settings were changed.`,
            wake: !rootStopping,
          })
          if (!rootStopping && res?.workWoken === true) {
            void Promise.resolve(rt.kickScheduler?.({ botId: notifyBotId, workId: proposal.workId ?? proposal.rootWorkId })).catch(() => {})
          }
        } else if (typeof rt.deliver === 'function' && rt.botOf(notifyBotId)) {
          void rt.deliver({
            toId: notifyBotId,
            text: `The user rejected your proposed config changes (${changedKeys}) for ${targetName}. No settings were changed.`,
            role: 'update',
            wake: true,
            logicalAddress: foregroundAddress(notifyBotId),
          }).catch(error => rt.warn?.('ds-bot: config proposal rejection note not delivered: %s', error?.message ?? error))
        }
        return { proposal: publicConfigProposal(proposal), alreadySettled: false, applied: false }
      }
      const target = rt.botOf(proposal.botId)
      if (target === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
      const updatePatch = {}
      let secretEntry
      for (const item of Array.isArray(proposal.changes) ? proposal.changes : []) {
        if (item.key === 'permission') updatePatch.permission = item.after
        else if (item.key === 'workDir') updatePatch.workDir = item.after ?? ''
        else if (item.key === 'extraDirs') updatePatch.extraDirs = Array.isArray(item.after) ? [...item.after] : []
        else if (item.key === 'dshAccess') updatePatch.dshAccess = item.after
        else if (item.key === 'secrets') secretEntry = item
      }
      let secretChange
      if (secretEntry !== undefined) {
        if (typeof rt.applySecretScopeChanges !== 'function') {
          throw Object.assign(new Error('Secrets are not available in this DeepSeek Harness'), { code: 'bot/refused' })
        }
        if (rt.secretStoreStatus?.()?.locked === true) {
          throw Object.assign(new Error('The secrets store is locked. Unlock it in Settings → Secrets before approving secret access changes.'), { code: 'bot/refused' })
        }
        const grant = []
        const revoke = []
        for (const [name, desired] of Object.entries(secretEntry?.after ?? {})) {
          if (desired === 'allowed') grant.push(name)
          else if (desired === 'denied') revoke.push(name)
          else throw Object.assign(new Error(`Invalid secret access state for ${name}: ${String(desired)}.`), { code: 'bot/invalid' })
        }
        secretChange = { grant, revoke }
      }
      if (lease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(lease, 'config-proposal-apply')
      }
      const hasUpdatePatch = Object.keys(updatePatch).length > 0
      const hadPermission = Object.hasOwn(target, 'permission')
      const prevPermission = target.permission
      const hadWorkDir = Object.hasOwn(target, 'workDir')
      const prevWorkDir = target.workDir
      const hadExtraDirs = Object.hasOwn(target, 'extraDirs')
      const prevExtraDirs = Array.isArray(target.extraDirs) ? [...target.extraDirs] : target.extraDirs
      const hadDshAccess = Object.hasOwn(target, 'dshAccess')
      const prevDshAccess = target.dshAccess === undefined ? undefined : structuredClone(target.dshAccess)
      const rollbackPatch = {}
      if (Object.hasOwn(updatePatch, 'permission')) {
        const rollbackPermission = hadPermission ? prevPermission : rt.permissionCatalog?.()?.defaultPreset
        if (rollbackPermission !== undefined) rollbackPatch.permission = rollbackPermission
      }
      if (Object.hasOwn(updatePatch, 'workDir')) rollbackPatch.workDir = prevWorkDir ?? ''
      if (Object.hasOwn(updatePatch, 'extraDirs')) rollbackPatch.extraDirs = Array.isArray(prevExtraDirs) ? [...prevExtraDirs] : []
      if (Object.hasOwn(updatePatch, 'dshAccess')) rollbackPatch.dshAccess = prevDshAccess === undefined ? null : structuredClone(prevDshAccess)
      const restoreTargetInMemory = () => {
        if (Object.hasOwn(updatePatch, 'permission')) {
          if (hadPermission) target.permission = prevPermission
          else delete target.permission
        }
        if (Object.hasOwn(updatePatch, 'workDir')) {
          if (hadWorkDir) target.workDir = prevWorkDir
          else delete target.workDir
        }
        if (Object.hasOwn(updatePatch, 'extraDirs')) {
          if (hadExtraDirs) target.extraDirs = Array.isArray(prevExtraDirs) ? [...prevExtraDirs] : prevExtraDirs
          else delete target.extraDirs
        }
        if (Object.hasOwn(updatePatch, 'dshAccess')) {
          if (hadDshAccess) target.dshAccess = prevDshAccess === undefined ? undefined : structuredClone(prevDshAccess)
          else delete target.dshAccess
        }
      }
      const applyUpdateBot = typeof rt.updateBotUnlocked === 'function'
        ? (botId, patch) => rt.updateBotUnlocked(botId, patch)
        : (botId, patch) => rt.updateBot(botId, patch)
      updateWaitMeta({ decision: 'approved', targetRevision: rt.state?.revision ?? 0, applyProgress: 'applying' })
      let attemptedUpdateBot = false
      let botUpdated = false
      let appliedSecretDeltas = []
      let appliedTombstones = []
      let proposalSettled = false
      let committedDurable = false
      try {
        // Already applied previously on a partial crash? Do NOT re-apply; proceed to settle.
        if (proposal.applyProgress !== 'applied') {
          if (hasUpdatePatch) {
            if (isExternal && isExternalCancelledOrStale()) {
              proposal.status = 'cancelled'
              proposal.applyProgress = 'cancelled'
              proposal.settledAt = Date.now()
              await rt.save()
              settleExternalWait({
                status: 'cancelled',
                resolution: { proposalId: proposal.id, decision: 'cancelled', applyProgress: 'cancelled' },
                wake: false,
              })
              return { proposal: publicConfigProposal(proposal), alreadySettled: false, applied: false, cancelled: true }
            }
            if (lease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
              rt.assertTeamWriteLease(lease, 'config-proposal-update-bot')
            }
            attemptedUpdateBot = true
            await applyUpdateBot(target.id, { ...updatePatch, [SKIP_PROPOSAL_RECONCILE]: true })
            botUpdated = true
          }
          if (secretChange !== undefined) {
            if (isExternal && isExternalCancelledOrStale()) {
              if (!botUpdated) {
                proposal.status = 'cancelled'
                proposal.applyProgress = 'cancelled'
                proposal.settledAt = Date.now()
                await rt.save()
                settleExternalWait({
                  status: 'cancelled',
                  resolution: { proposalId: proposal.id, decision: 'cancelled', applyProgress: 'cancelled' },
                  wake: false,
                })
                return { proposal: publicConfigProposal(proposal), alreadySettled: false, applied: false, cancelled: true }
              }
            }
            if (lease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
              rt.assertTeamWriteLease(lease, 'config-proposal-secrets')
            }
            const appliedSecrets = await rt.applySecretScopeChanges(target.id, secretChange)
            appliedSecretDeltas = Array.isArray(appliedSecrets?.appliedChanges) ? appliedSecrets.appliedChanges : []
            appliedTombstones = Array.isArray(appliedSecrets?.tombstoneAdditions) ? appliedSecrets.tombstoneAdditions : []
            if (!verifySecretsState(secretChange)) {
              // Result state is unknown/unverified: never blindly revert.
              if (isExternal) committedDurable = true
              proposal.applyProgress = 'needs_verification'
              updateWaitMeta({ decision: 'approved', applyProgress: 'needs_verification' })
              await rt.save().catch(() => {})
              throw Object.assign(new Error('Secret access change could not be verified against actual target values; manual desktop verification required.'), { code: 'bot/needs-verification' })
            }
          }
          if (isExternal) {
            committedDurable = true
            proposal.applyProgress = 'applied'
            updateWaitMeta({ decision: 'approved', targetRevision: rt.state?.revision ?? 0, applyProgress: 'applied' })
          }
        } else {
          if (isExternal) committedDurable = true
        }
        proposal.status = 'approved'
        proposal.settledAt = Date.now()
        proposalSettled = true
        await rt.save()
      } catch (error) {
        if (error?.code === 'bot/needs-verification') {
          throw error
        }
        // For external proposals once durably committed, never roll back or re-apply;
        // restore pending status while keeping applyProgress='applied' so retries only
        // finish saving/settling without re-mutating Bot config or secrets.
        if (isExternal && committedDurable) {
          if (proposalSettled) {
            proposal.status = prevStatus
            if (hasPrevSettledAt) proposal.settledAt = prevSettledAt
            else delete proposal.settledAt
          }
          throw error
        }
        if (proposalSettled) {
          proposal.status = prevStatus
          if (hasPrevSettledAt) proposal.settledAt = prevSettledAt
          else delete proposal.settledAt
        }
        if ((appliedSecretDeltas.length > 0 || appliedTombstones.length > 0) && typeof rt.revertSecretScopeChanges === 'function') {
          await rt.revertSecretScopeChanges(target.id, appliedSecretDeltas, appliedTombstones).catch(restoreError => {
            rt.warn?.('ds-bot: secret scope rollback failed for %s: %s', target.id, restoreError?.message ?? restoreError)
          })
        }
        if (attemptedUpdateBot) {
          if (botUpdated) {
            if (Object.keys(rollbackPatch).length > 0) {
              await applyUpdateBot(target.id, { ...rollbackPatch, [SKIP_PROPOSAL_RECONCILE]: true }).catch(restoreError => {
                rt.warn?.('ds-bot: config rollback failed for %s: %s', target.id, restoreError?.message ?? restoreError)
              })
            }
            let needsClearSave = false
            if (!hadPermission && Object.hasOwn(updatePatch, 'permission') && Object.hasOwn(target, 'permission')) {
              delete target.permission
              needsClearSave = true
            }
            if (!hadWorkDir && Object.hasOwn(updatePatch, 'workDir') && Object.hasOwn(target, 'workDir')) {
              delete target.workDir
              needsClearSave = true
            }
            if (!hadExtraDirs && Object.hasOwn(updatePatch, 'extraDirs') && Object.hasOwn(target, 'extraDirs')) {
              delete target.extraDirs
              needsClearSave = true
            }
            if (!hadDshAccess && Object.hasOwn(updatePatch, 'dshAccess') && Object.hasOwn(target, 'dshAccess')) {
              delete target.dshAccess
              needsClearSave = true
            }
            if (needsClearSave) {
              await rt.save().catch(restoreError => {
                rt.warn?.('ds-bot: field clear rollback save failed for %s: %s', target.id, restoreError?.message ?? restoreError)
              })
            }
          } else {
            restoreTargetInMemory()
          }
        }
        throw error
      }
      if (isExternal) {
        const rootStopping = writableDb?.isExternalRootStoppingOrTerminal?.(proposal.rootWorkId) === true
        const res = settleExternalWait({
          status: 'resolved',
          resolution: { proposalId: proposal.id, decision: 'approved', applyProgress: 'settled' },
          text: rootStopping ? undefined : `The user approved and applied your proposed config changes (${changedKeys}) for ${target.name}. Continue the pending task if you were waiting on this approval.`,
          wake: !rootStopping,
        })
        if (!rootStopping && res?.workWoken === true) {
          void Promise.resolve(rt.kickScheduler?.({ botId: notifyBotId, workId: proposal.workId ?? proposal.rootWorkId })).catch(() => {})
        }
      } else if (typeof rt.deliver === 'function' && rt.botOf(notifyBotId)) {
        void rt.deliver({
          toId: notifyBotId,
          text: `The user approved and applied your proposed config changes (${changedKeys}) for ${target.name}. Continue the pending task if you were waiting on this approval.`,
          role: 'update',
          wake: true,
          logicalAddress: foregroundAddress(notifyBotId),
        }).catch(error => rt.warn?.('ds-bot: config proposal approval note not delivered: %s', error?.message ?? error))
      }
      return { proposal: publicConfigProposal(proposal), alreadySettled: false, applied: true }
    }
    return typeof rt.withBotLock === 'function' ? rt.withBotLock(lockBotId, runWithLock) : runWithLock()
  }
  registerChannelRoutes('config-proposal', {
    'bot-config-proposal-answer': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const proposalId = typeof body?.id === 'string' ? body.id.trim() : ''
        if (!proposalId) throw invalid('Proposal id is required')
        if (typeof body?.approve !== 'boolean') throw invalid('approve must be a boolean')
        if (body?.items !== undefined && (!Array.isArray(body.items) || body.items.some(item => typeof item !== 'string'))) {
          throw invalid('items must be an array of item ids')
        }
        if (body?.version !== undefined && !(typeof body.version === 'number' && Number.isInteger(body.version) && body.version >= 1)) {
          throw invalid('version must be a positive integer')
        }
        const answerLegacy = ({ proposal, body: raw }) => {
          const run = configProposalAnswerQueue.then(() => applyConfigProposalAnswer(proposal.id, raw.approve))
          configProposalAnswerQueue = run.catch(() => {})
          return run
        }
        const found = findConfigProposal(state, proposalId)
        const lockId = found?.proposal?.botId ?? found?.ownerBotId ?? proposalId
        const runIt = () => answerProposal(rt, { body: { ...body, id: proposalId }, answerLegacy })
        return serializeProposalOp(`p|${lockId}`, runIt)
      },
    },
    'bot-config-proposal-reopen': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const proposalId = typeof body?.id === 'string' ? body.id.trim() : ''
        if (!proposalId) throw invalid('Proposal id is required')
        if (body?.version !== undefined && !(typeof body.version === 'number' && Number.isInteger(body.version) && body.version >= 1)) {
          throw invalid('version must be a positive integer')
        }
        const found = findConfigProposal(state, proposalId)
        const lockId = found?.proposal?.botId ?? found?.ownerBotId ?? proposalId
        const runIt = () => reopenProposal(rt, { id: proposalId, version: body?.version })
        return serializeProposalOp(`p|${lockId}`, runIt)
      },
    },
  })
  const edgeAdminRoutes = {}
  for (const [endpoint, methodName] of EDGE_ADMIN_ROUTES) {
    edgeAdminRoutes[endpoint] = {
      // Allow readOnly hosts to return `{ available: false, reason }` instead of generic error.
      readOnly: true,
      handler: async ({ body }) => {
        const readOnlyReason = rt.readOnly?.()
        if (readOnlyReason !== undefined) {
          return { available: false, reason: readOnlyReason }
        }
        const controller = rt.edgeAdminController
        if (!controller || typeof controller[methodName] !== 'function') {
          return { available: false, reason: 'edge-gateway-unavailable' }
        }
        try {
          return await controller[methodName](body)
        } catch (error) {
          if (error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only') {
            return { available: false, reason: error.message || error.code }
          }
          throw error
        }
      },
    }
  }
  registerChannelRoutes('edge-admin', edgeAdminRoutes)
  registerChannelRoutes('external-threads', {
    'external-threads-list': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const botId = typeof body?.botId === 'string' && body.botId.trim() !== '' ? body.botId.trim() : undefined
        const callerId = typeof body?.callerId === 'string' && body.callerId.trim() !== '' ? body.callerId.trim() : undefined
        const includeArchived = body?.includeArchived === true
        const base = typeof rt.listExternalThreads === 'function'
          ? await rt.listExternalThreads({
              ...(botId ? { botId } : {}),
              ...(callerId ? { callerId } : {}),
              includeArchived,
            })
          : []
        const liveBase = base.filter(entry => entry && rt.botOf?.(entry.botId) !== undefined)
        const gwByThreadId = new Map()
        if (rt.readOnly?.() === undefined && typeof rt.edgeAdminController?.threadsList === 'function') {
          try {
            const gwRes = await rt.edgeAdminController.threadsList({
              ...(botId ? { botId } : {}),
              ...(callerId ? { userId: callerId } : {}),
            })
            const gwList = Array.isArray(gwRes?.threads) ? gwRes.threads : []
            for (const item of gwList) {
              const id = item?.threadId ?? item?.thread_id
              if (typeof id === 'string' && id !== '') gwByThreadId.set(id, item)
            }
          } catch {
            // Gateway unavailability or lease loss never blocks local thread listing.
          }
        }
        const threads = liveBase.map((entry) => {
          const gw = gwByThreadId.get(entry.threadId)
          let work = null
          let openWaits = []
          let requestPreview = ''
          try {
            const db = existingCoord()
            if (db && entry.rootWorkId && typeof db.getWork === 'function') work = db.getWork(entry.rootWorkId) ?? null
            if (work && db && typeof db.listWaits === 'function') openWaits = db.listWaits({ workId: entry.rootWorkId, status: 'open' }) ?? []
            if (work && db
              && !compactExternalPreview(entry.preview)
              && !compactExternalPreview(work.resultSummary || work.externalReplyMeta?.replyText)
              && typeof db.latestInboxPreview === 'function') {
              requestPreview = db.latestInboxPreview(entry.rootWorkId) ?? ''
            }
          } catch { work = null; openWaits = []; requestPreview = '' }
          const derivedStatus = deriveExternalThreadUiStatus(entry, {
            hasThreadCfg: (state.configProposals?.[entry.botId] ?? []).some(p => isActiveThreadConfigProposal(p, entry.threadId)),
            cached: { work, openWaits },
          })
          const preview = deriveExternalThreadPreview(entry, { status: derivedStatus || work?.status || '', work, openWaits, requestPreview })
          const fallbackActiveRun = work
            ? {
                runId: work.externalRunId ?? work.external_run_id ?? null,
                rootWorkId: work.workId ?? entry.rootWorkId,
                status: derivedStatus || work.status,
                updatedAt: work.updatedAt ?? entry.updatedAt ?? 0,
              }
            : (entry.sessionId && rt.live?.get?.(entry.sessionId)?.turn !== undefined
                ? {
                    runId: null,
                    rootWorkId: entry.rootWorkId ?? null,
                    status: 'running',
                    updatedAt: entry.updatedAt ?? 0,
                  }
                : null)
          return {
            threadId: entry.threadId,
            botId: entry.botId,
            botName: rt.botOf?.(entry.botId)?.name ?? entry.botId,
            callerId: entry.callerId,
            userName: gw?.userName ?? gw?.user_name ?? entry.callerId,
            threadKey: entry.threadKey,
            sessionId: entry.sessionId ?? null,
            rootWorkId: entry.rootWorkId ?? null,
            createdAt: entry.createdAt ?? 0,
            updatedAt: Math.max(entry.updatedAt ?? 0, gw?.updatedAt ?? gw?.updated_at ?? 0),
            ...(entry.archivedAt != null ? { archivedAt: entry.archivedAt } : {}),
            ...(preview ? { preview } : {}),
            activeRun: gw?.activeRun ?? fallbackActiveRun,
          }
        })
        return { threads }
      },
    },
    'external-thread-messages': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : ''
        if (!threadId) throw invalid('threadId is required')
        const before = typeof body?.before === 'string' && body.before.trim() !== '' ? body.before.trim() : undefined
        const cursor = typeof body?.cursor === 'string' && body.cursor.trim() !== '' ? body.cursor.trim() : undefined
        if (before !== undefined && cursor !== undefined) throw invalid('Cannot combine cursor and before')
        const limit = Number.isInteger(body?.limit) ? Math.max(1, Math.min(100, body.limit)) : 50
        const entry = rt.own(state.externalSessions, threadId)
        if (!entry || (entry.role ?? 'root') !== 'root') {
          throw Object.assign(new Error('External thread not found'), { code: 'bot/not-found', status: 404 })
        }
        const botId = typeof body?.botId === 'string' && body.botId.trim() !== '' ? body.botId.trim() : undefined
        if (botId !== undefined && botId !== entry.botId) {
          throw Object.assign(new Error('External thread not found'), { code: 'bot/not-found', status: 404 })
        }
        const bot = rt.botOf?.(entry.botId)
        if (!bot) {
          throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found', status: 404 })
        }
        if (typeof rt.readExternalThreadMessages !== 'function') {
          throw Object.assign(new Error('External message reader unavailable'), { code: 'bot/unavailable', status: 503 })
        }
        const res = await rt.readExternalThreadMessages(entry.botId, {
          threadId: entry.threadId,
          ...(before ? { before } : {}),
          ...(cursor ? { cursor } : {}),
          limit,
          includeQuestions: true,
          ...(body?.includeTools === true ? { includeTools: true } : {}),
        })
        return {
          thread: {
            threadId: entry.threadId,
            botId: entry.botId,
            botName: bot.name,
            callerId: entry.callerId,
            threadKey: entry.threadKey,
            createdAt: entry.createdAt ?? 0,
            updatedAt: entry.updatedAt ?? 0,
            ...(entry.archivedAt != null ? { archivedAt: entry.archivedAt } : {}),
          },
          items: Array.isArray(res?.items) ? res.items : [],
          cursor: res?.cursor ?? null,
          hasMore: Boolean(res?.hasMore),
          olderCursor: res?.olderCursor ?? null,
          hasOlder: Boolean(res?.hasOlder),
          running: Boolean(res?.running),
        }
      },
    },
    'external-thread-answer-question': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : ''
        const waitId = typeof body?.waitId === 'string' ? body.waitId.trim() : ''
        if (!threadId || !waitId) throw invalid('Nothing to send')
        const entry = rt.own(state.externalSessions, threadId)
        if (!entry || (entry.role ?? 'root') !== 'root' || entry.archivedAt != null || !rt.botOf?.(entry.botId)) {
          throw Object.assign(new Error('External thread not found'), { code: 'bot/not-found', status: 404 })
        }
        const db = rt.coordDb
        if (!db || db.readonly || db.isClosed?.() || typeof db.answerExternalQuestionWait !== 'function') {
          throw Object.assign(new Error('Coordination database is unavailable'), { code: 'bot/unavailable', status: 503 })
        }
        const work = entry.rootWorkId ? db.getWork?.(entry.rootWorkId) : undefined
        const wait = db.getWait?.(waitId)
        if (!work || work.originKind !== 'external' || !wait || wait.workId !== entry.rootWorkId || wait.kind !== 'user_question') {
          throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale', status: 409 })
        }
        let answerText = ''
        if (typeof body?.answer === 'string') {
          answerText = body.answer.trim()
        } else if (body?.answer && typeof body.answer === 'object') {
          const labels = new Set(
            (Array.isArray(wait.meta?.options) ? wait.meta.options : [])
              .map(opt => (typeof opt === 'string' ? opt : opt?.label))
              .filter(label => typeof label === 'string' && label.trim() !== '')
              .map(label => label.trim()),
          )
          const picked = (Array.isArray(body.answer.selected) ? body.answer.selected : [])
            .filter(label => typeof label === 'string')
            .map(label => label.trim())
            .filter(label => label !== '' && (labels.size === 0 || labels.has(label)))
          const selected = wait.meta?.multiSelect === true ? [...new Set(picked)] : picked.slice(0, 1)
          const custom = typeof body.answer.custom === 'string' ? body.answer.custom.trim() : ''
          answerText = [...selected, ...(custom !== '' ? [custom] : [])].join('\n').trim()
        }
        if (answerText === '') throw invalid('Nothing to send')
        const runId = work.externalRunId ?? work.meta?.external?.runId ?? null
        const opId = `desktop:${randomUUID()}`
        const payloadDigest = createHash('sha256')
          .update(JSON.stringify({ answeredBy: 'desktop', threadId, waitId, version: body?.version ?? null, answer: answerText }))
          .digest('hex')
        let outcome
        try {
          outcome = dispatchExternalQuestionAnswer(rt, db, {
            runId,
            rootWorkId: entry.rootWorkId,
            waitId,
            ...(Number.isInteger(body?.version) ? { version: body.version } : {}),
            answeredBy: 'desktop',
            answer: answerText,
            opId,
            payloadDigest,
          })
        } catch (err) {
          const code = String(err?.code ?? '')
          if (err?.status === 409 || code === 'coordination/conflict' || code === 'coordination/work_stopping' || code === 'coordination/not_found') {
            throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale', status: 409 })
          }
          throw err
        }
        return {
          ok: true,
          threadId,
          waitId,
          status: outcome.snapshot?.status ?? 'queued',
        }
      },
    },
    'external-thread-dismiss-question': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : ''
        const waitId = typeof body?.waitId === 'string' ? body.waitId.trim() : ''
        if (!threadId || !waitId) throw invalid('threadId and waitId are required')
        const entry = rt.own(state.externalSessions, threadId)
        if (!entry || (entry.role ?? 'root') !== 'root' || entry.archivedAt != null || !rt.botOf?.(entry.botId)) {
          throw Object.assign(new Error('External thread not found'), { code: 'bot/not-found', status: 404 })
        }
        const db = rt.coordDb
        if (!db || db.readonly || db.isClosed?.() || typeof rt.cancelExternalRun !== 'function') {
          throw Object.assign(new Error('External run cancellation is unavailable'), { code: 'bot/unavailable', status: 503 })
        }
        const work = entry.rootWorkId ? db.getWork?.(entry.rootWorkId) : undefined
        const wait = db.getWait?.(waitId)
        const expectedVersion = Number.isInteger(wait?.meta?.version) ? wait.meta.version : 1
        const versionOk = body?.version === undefined || (Number.isInteger(body.version) && body.version === expectedVersion)
        if (
          !work
          || work.originKind !== 'external'
          || work.status !== 'waiting'
          || (typeof work.claimToken === 'string' && work.claimToken !== '')
          || !wait
          || wait.workId !== entry.rootWorkId
          || wait.kind !== 'user_question'
          || wait.status !== 'open'
          || !versionOk
        ) {
          throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale', status: 409 })
        }
        const runId = work.externalRunId ?? work.meta?.external?.runId ?? undefined
        const res = await rt.cancelExternalRun({
          ...(runId ? { runId } : {}),
          rootWorkId: entry.rootWorkId,
          reason: 'Stopped from question card by user.',
        })
        if (res?.ok === false) {
          const detail = (res.errors ?? []).map(e => e.message).join('; ') || 'Could not stop external run'
          throw Object.assign(new Error(detail), { code: 'bot/unavailable', status: 503 })
        }
        rt.inboxChanged?.()
        return {
          ok: true,
          threadId,
          waitId,
          status: res?.status ?? 'stopped',
        }
      },
    },
    'external-thread-send': {
      readOnly: false,
      handler: async ({ body, meta }) => {
        await rt.load()
        const threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : ''
        const botId = typeof body?.botId === 'string' && body.botId.trim() !== '' ? body.botId.trim() : undefined
        const text = String(body?.text ?? '').trim()
        const imageIds = Array.isArray(body?.images) ? body.images.map(String) : []
        const fileIds = Array.isArray(body?.files) ? body.files.map(String) : []
        if (!threadId) throw invalid('threadId is required')
        if (text === '' && imageIds.length === 0 && fileIds.length === 0) throw invalid('Nothing to send')
        if (new Set(imageIds).size !== imageIds.length || new Set(fileIds).size !== fileIds.length) {
          throw invalid('Duplicate attachment reference')
        }
        if (imageIds.length + fileIds.length > 10) {
          throw invalid('Too many attachments (max 10)')
        }
        const entry = rt.own(state.externalSessions, threadId)
        if (!entry || (entry.role ?? 'root') !== 'root' || entry.archivedAt != null) {
          throw Object.assign(new Error('External thread not found'), { code: 'bot/not-found', status: 404 })
        }
        if (botId !== undefined && botId !== entry.botId) {
          throw Object.assign(new Error('External thread not found'), { code: 'bot/not-found', status: 404 })
        }
        const bot = rt.botOf?.(entry.botId)
        if (!bot) {
          throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found', status: 404 })
        }
        if (bot.externalAccess !== true || rt.isMain?.(bot.id) === true) {
          throw Object.assign(new Error('External access is disabled for this Bot'), { code: 'bot/refused', status: 403 })
        }
        const db = rt.coordDb
        if (!db || db.readonly || db.isClosed?.() || typeof db.openExternalRootWork !== 'function') {
          throw Object.assign(new Error('Coordination database is unavailable'), { code: 'bot/unavailable', status: 503 })
        }
        const activeWork = (() => {
          const byRoot = entry.rootWorkId && typeof db.getWork === 'function' ? db.getWork(entry.rootWorkId) : undefined
          if (byRoot && !['done', 'failed', 'stopped'].includes(byRoot.status)) return byRoot
          if (typeof db.listWorks === 'function') {
            const addr = rt.externalAddress?.(threadId) ?? `ext:${threadId}`
            return db.listWorks({ botId: bot.id, activeOnly: true }).find(w => w?.originKind === 'external' && w.logicalAddress === addr)
          }
          return undefined
        })()
        if (activeWork) {
          const openWaits = typeof db.listWaits === 'function' ? (db.listWaits({ workId: activeWork.workId, status: 'open' }) ?? []) : []
          if (openWaits.some(w => w?.kind === 'user_question')) {
            throw Object.assign(new Error('Answer the open question above first.'), { code: 'bot/stale', status: 409 })
          }
          throw Object.assign(new Error('This external conversation is already running.'), { code: 'bot/stale', status: 409 })
        }
        const ownerId = stagedUploads.resolveOwner(meta)
        stagedUploads.sweep(Date.now())
        const images = imageIds.map((id) => {
          const item = staged.get(id)
          return item !== undefined && stagedUploads.ownerMatches(item, ownerId) ? item : undefined
        })
        const files = fileIds.map((id) => {
          const item = stagedFiles.get(id)
          return item !== undefined && stagedUploads.ownerMatches(item, ownerId) ? item : undefined
        })
        if (images.some(item => item === undefined)) {
          throw Object.assign(new Error('A photo did not arrive. Send it again.'), { code: 'bot/stale', status: 409 })
        }
        if (files.some(item => item === undefined || (!item.path && !(item.bytes instanceof Uint8Array)))) {
          throw Object.assign(new Error('A file did not arrive. Send it again.'), { code: 'bot/stale', status: 409 })
        }
        const claimedImages = imageIds.map((id, i) => [id, images[i]])
        const claimedFiles = fileIds.map((id, i) => [id, files[i]])
        for (const id of imageIds) staged.delete(id)
        for (const id of fileIds) stagedFiles.delete(id)
        const disposeClaimed = () => {
          for (const [, item] of claimedImages) item.dispose?.()
          for (const [, item] of claimedFiles) item.dispose?.()
        }
        const restoreClaimed = () => {
          const now = Date.now()
          for (const [id, item] of claimedImages) {
            if (item.at >= now - STAGED_MS && !staged.has(id)) {
              pruneStaged(staged, item.path ? 0 : (item.byteLength ?? item.data?.length ?? 0), now)
              staged.set(id, item)
            } else {
              item.dispose?.()
            }
          }
          for (const [id, item] of claimedFiles) {
            if (item.at >= now - STAGED_MS && !stagedFiles.has(id)) {
              pruneStaged(stagedFiles, item.path ? 0 : (item.byteLength ?? item.bytes?.length ?? 0), now)
              stagedFiles.set(id, item)
            } else {
              item.dispose?.()
            }
          }
        }
        const descriptors = [
          ...claimedImages.map(([, img]) => ({
            kind: 'image',
            name: img.name || 'image',
            mime: img.mediaType,
            ...(img.path ? { path: img.path } : { data: img.data }),
          })),
          ...claimedFiles.map(([, file]) => ({
            kind: 'file',
            name: file.name || 'upload.bin',
            ...(file.mediaType ? { mime: file.mediaType } : {}),
            ...(file.path ? { path: file.path } : { data: file.bytes }),
          })),
        ]
        try {
          let result = null
          if (typeof rt.edgeAdminController?.sendThreadMessage === 'function') {
            try {
              result = await rt.edgeAdminController.sendThreadMessage({
                threadId: entry.threadId,
                text,
                attachments: descriptors,
                answeredBy: 'desktop',
              })
            } catch (err) {
              const isMissingInGateway = err?.code === 'edge/not-found' || err?.status === 404
              if (!isMissingInGateway) {
                if (err?.code === 'edge/thread-busy' || err?.status === 409) {
                  throw Object.assign(new Error(err?.message || 'This external conversation is already running.'), { code: 'bot/stale', status: 409 })
                }
                if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only') {
                  throw Object.assign(new Error(err?.message || 'Read-only host'), { code: 'bot/read-only', status: 409 })
                }
                throw err
              }
            }
          }
          if (result === null) {
            if (typeof rt.sendExternalMessage !== 'function') {
              throw Object.assign(new Error('External sender unavailable'), { code: 'bot/unavailable', status: 503 })
            }
            const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`
            const rootWorkId = `w_ext_${runId}`
            const requestId = `ext:${entry.threadId}:${rootWorkId}`
            try {
              result = await rt.sendExternalMessage({
                runId,
                rootWorkId,
                threadId: entry.threadId,
                botId: entry.botId,
                callerId: entry.callerId,
                requestId,
                text,
                attachments: descriptors,
                answeredBy: 'desktop',
                mode: 'queue',
              })
            } catch (err) {
              if (err?.code === 'coordination/thread_busy' || err?.status === 409) {
                throw Object.assign(new Error('This external conversation is already running.'), { code: 'bot/stale', status: 409 })
              }
              if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only') {
                throw Object.assign(new Error(err?.message || 'Read-only host'), { code: 'bot/read-only', status: 409 })
              }
              throw err
            }
          }
          disposeClaimed()
          rt.inboxChanged?.()
          return {
            ok: true,
            runId: result?.runId ?? null,
            rootWorkId: result?.rootWorkId ?? null,
            threadId: entry.threadId,
            status: result?.status ?? 'queued',
          }
        } catch (err) {
          restoreClaimed()
          throw err
        }
      },
    },
  })

  const modelRequests = {
    approvalModel: 0,
    defaultBotModel: 0,
    memoryReviewModel: 0,
    approvalEffort: 0,
    defaultBotEffort: 0,
    memoryReviewEffort: 0,
  }

  // A change is all or nothing: one field the host refuses leaves every other field of it
  // unsaved too, so a refused change never shows up later with the next save.
  // Model catalog checks run before anything changes; the rest applies in one step so a
  // refused change cannot roll back another request's save.
  const observedModelRequests = (requests = {}) => Object.fromEntries(
    Object.keys(modelRequests).map(key => [key, requests[key] ?? modelRequests[key]]),
  )

  async function setPrefs(body, requests = {}, observedAtStart) {
    // What this request has seen: its own token for fields it supplies, the
    // current token for the others. A level is only saved while the model it
    // was checked against is still the current one.
    const observed = observedAtStart ?? observedModelRequests(requests)
    const model = await defaultModelOf(body)
    const reviewRef = body.memoryReviewModel
    let memoryReviewModel
    if (reviewRef !== undefined && reviewRef !== null) {
      if (!splitRef(reviewRef)?.model || rt.isLocalAgentRef?.(reviewRef)) throw invalid('Choose a model API for automatic memory review')
      memoryReviewModel = await rt.resolveModel(reviewRef)
    }
    let approvalModel
    if (body.approvalModel !== undefined) {
      const ref = body.approvalModel
      if (ref !== null && typeof ref !== 'string') throw invalid('Choose an approval model')
      if (rt.isLocalAgentRef?.(ref)) throw invalid('Choose a model API for approval review')
      approvalModel = ref ? await rt.resolveModel(ref) : undefined
    }
    // Role thinking levels are checked against the model the role will run on
    // after this request: a model picked for it, else the default Bot model as
    // it will be after this request. Null or an empty level clears the pick.
    const effortScope = { cwd: rt.teamFolder?.() }
    const nextModels = {
      defaultBot: model === null || model === '' || model === undefined ? undefined : model,
      approval: approvalModel,
      memoryReview: memoryReviewModel,
    }
    const effortPlans = {}
    let fallbackModel
    const defaultAfterSave = async () => {
      if (fallbackModel !== undefined) return fallbackModel
      if (body.defaultBotModel === undefined) {
        fallbackModel = await rt.defaultBotModel()
      } else if (nextModels.defaultBot !== undefined) {
        fallbackModel = nextModels.defaultBot
      } else {
        // Clearing the team pick falls back to the catalog's default model.
        fallbackModel = await rt.defaultModel()
      }
      return fallbackModel
    }
    for (const { role, label, modelKey, effortKey } of [
      { role: 'defaultBot', label: 'the default Bot', modelKey: 'defaultBotModel', effortKey: 'defaultBotEffort' },
      { role: 'approval', label: 'approval review', modelKey: 'approvalModel', effortKey: 'approvalEffort' },
      { role: 'memoryReview', label: 'automatic memory review', modelKey: 'memoryReviewModel', effortKey: 'memoryReviewEffort' },
    ]) {
      const supplied = body[effortKey] !== undefined
      const modelSupplied = body[modelKey] !== undefined
      const nextModel = nextModels[role]
      const plan = { supplied, modelSupplied, value: undefined, replace: modelSupplied, explicitModel: false, inheritsDefaultModel: false }
      if (modelSupplied) {
        // A saved level is kept only while the new model serves it, even if
        // another request saved it while this model was being checked.
        if (nextModel !== undefined) plan.reasoning = await rt.reasoningOf(nextModel, effortScope)
      }
      if (supplied) {
        const raw = body[effortKey]
        if (raw !== null && typeof raw !== 'string') throw invalid(`Thinking level for ${label} must be a string or null`)
        const wanted = typeof raw === 'string' ? raw.trim() : ''
        if (wanted !== '') {
          const ownModel = modelSupplied ? nextModel : state.prefs[modelKey]
          plan.explicitModel = ownModel !== undefined && ownModel !== null && ownModel !== ''
          plan.inheritsDefaultModel = !plan.explicitModel
          const target = plan.explicitModel ? ownModel : await defaultAfterSave()
          if (!target) throw invalid('Pick a model before choosing a thinking level')
          plan.targetModel = target
          plan.value = await rt.resolveEffort(target, wanted, effortScope)
        }
      }
      effortPlans[role] = plan
    }
    // Approval and memory review follow the default model when they have no
    // model of their own. A default model change keeps only a level the new
    // model serves; a clear of their own model still drops its saved level.
    const inheritedAfterDefaultChange = {}
    if (body.defaultBotModel !== undefined) {
      let defaultReasoningChecked = false
      let defaultReasoning
      const reasoningForNewDefault = async () => {
        if (defaultReasoningChecked) return defaultReasoning
        defaultReasoningChecked = true
        const target = nextModels.defaultBot ?? await rt.defaultModel()
        if (target) defaultReasoning = await rt.reasoningOf(target, effortScope)
        return defaultReasoning
      }
      for (const { role, modelKey } of [
        { role: 'approval', modelKey: 'approvalModel' },
        { role: 'memoryReview', modelKey: 'memoryReviewModel' },
      ]) {
        if (body[modelKey] !== undefined || state.prefs[modelKey]) continue
        inheritedAfterDefaultChange[role] = await reasoningForNewDefault()
      }
    }
    // A level checked while a model was in flight is only still aimed at the
    // model the role would use now. Re-check immediately before saving, after
    // the last await, so a newer model choice that landed meanwhile wins.
    for (const { role, modelKey } of [
      { role: 'defaultBot', modelKey: 'defaultBotModel' },
      { role: 'approval', modelKey: 'approvalModel' },
      { role: 'memoryReview', modelKey: 'memoryReviewModel' },
    ]) {
      const plan = effortPlans[role]
      if (!plan.supplied || plan.value === undefined) continue
      if (role === 'defaultBot') {
        const current = body.defaultBotModel !== undefined
          ? await defaultAfterSave()
          : await rt.defaultBotModel()
        plan.targetStillCurrent = current === plan.targetModel
        continue
      }
      if (plan.explicitModel) {
        plan.targetStillCurrent = plan.modelSupplied || state.prefs[modelKey] === plan.targetModel
        continue
      }
      if (!plan.modelSupplied && state.prefs[modelKey]) {
        plan.targetStillCurrent = false
        continue
      }
      const current = body.defaultBotModel !== undefined
        ? await defaultAfterSave()
        : await rt.defaultBotModel()
      plan.targetStillCurrent = current === plan.targetModel
    }
    const before = structuredClone(state.prefs)
    let secretChanges
    try {
      secretChanges = applyPrefs(body, nextModels, effortPlans, observed, inheritedAfterDefaultChange)
    } catch (error) {
      for (const key of Object.keys(state.prefs)) delete state.prefs[key]
      Object.assign(state.prefs, before)
      throw error
    }
    if (before.memoryReview !== state.prefs.memoryReview) rt.memoryReviewChanged?.()
    await rt.save()
    if (before.defaultBotEffort !== state.prefs.defaultBotEffort && typeof rt.applyModel === 'function') {
      // Bots without a pick of their own follow the team default, including
      // those already running. A Bot with its own level is independent of it.
      for (const bot of Object.values(state.bots ?? {})) {
        if (bot.effort) continue
        await rt.applyModel(bot).catch(error => rt.warn?.('ds-bot: model for %s not applied: %s', bot.name, error))
      }
    }
    if (secretChanges.secretShellModeChanged) {
      rt.onSecretPrefsChanged?.({ shellModeChanged: true, providersChanged: false })
    }
    if (body.defaultBotModel !== undefined) await rt.syncRoomSessions?.()
  }

  // The model new Bots start on when a create names none. It resolves now, so the
  // saved ref is one the catalog served at save time; a create still re-checks it.
  async function defaultModelOf(body) {
    const ref = body.defaultBotModel
    if (ref === undefined || ref === null || ref === '') return ref
    if (rt.isLocalAgentRef?.(ref) === true) throw invalid('A local agent cannot be the default model: a new Bot chooses to run on one when it is created')
    return rt.resolveModel(ref)
  }

  function applyPrefs(body, nextModels, effortPlans, observed, inheritedAfterDefaultChange = {}) {
    const fresh = key => observed[key] === modelRequests[key]
    if (body.autoDreamEnabled !== undefined && typeof body.autoDreamEnabled !== 'boolean') {
      throw invalid('Automatic dreaming must be on or off')
    }
    if (body.theme !== undefined) {
      if (typeof body.theme !== 'string' || !/^[a-z][\w-]{0,31}$/.test(body.theme)) throw invalid('Unknown theme')
      state.prefs.theme = body.theme
    }
    if (body.accent !== undefined) {
      if (body.accent === null || body.accent === '') delete state.prefs.accent
      else if (/^#[0-9a-f]{6}$/i.test(body.accent)) state.prefs.accent = body.accent
      else throw invalid('Accent must be a #rrggbb color')
    }
    if (body.motion !== undefined) {
      if (body.motion === null || body.motion === 'normal') delete state.prefs.motion
      else if (body.motion === 'quiet' || body.motion === 'lively') state.prefs.motion = body.motion
      else throw invalid('Motion must be quiet, normal or lively')
    }
    if (body.effects !== undefined) {
      if (body.effects === null || body.effects === 'full') delete state.prefs.effects
      else if (body.effects === 'reduced' || body.effects === 'off') state.prefs.effects = body.effects
      else throw invalid('Effects must be full, reduced or off')
    }
    if (body.layout !== undefined) {
      if (body.layout === null || body.layout === 'bubble') delete state.prefs.layout
      else if (body.layout === 'flat') state.prefs.layout = body.layout
      else throw invalid('Layout must be bubble or flat')
    }
    if (body.width !== undefined) {
      if (body.width === null || body.width === 80) delete state.prefs.width
      else if (Number.isInteger(body.width) && body.width >= 50 && body.width <= 100) state.prefs.width = body.width
      else throw invalid('Width must be a whole percent from 50 to 100')
    }
    if (body.flatWidth !== undefined) {
      if (body.flatWidth === null || body.flatWidth === 100) delete state.prefs.flatWidth
      else if (Number.isInteger(body.flatWidth) && body.flatWidth >= 50 && body.flatWidth <= 100) state.prefs.flatWidth = body.flatWidth
      else throw invalid('Flat text width must be a whole percent from 50 to 100')
    }
    if (body.defaultBotModel !== undefined) {
      if (fresh('defaultBotModel')) {
        // Resolution may yield while new reviews start on the old default.
        if (!state.prefs.approvalModel) rt.cancelApprovalReviews?.({})
        if (nextModels.defaultBot === undefined) delete state.prefs.defaultBotModel
        else state.prefs.defaultBotModel = nextModels.defaultBot
        if (effortPlans.defaultBot.replace) {
          // Re-check the level saved now, which another request may have changed
          // while this model was being resolved.
          const saved = state.prefs.defaultBotEffort
          if (saved !== undefined && !effortPlans.defaultBot.reasoning?.efforts?.some(effort => effort.id === saved)) {
            delete state.prefs.defaultBotEffort
          }
        }
        for (const { role, modelKey, effortKey } of [
          { role: 'approval', modelKey: 'approvalModel', effortKey: 'approvalEffort' },
          { role: 'memoryReview', modelKey: 'memoryReviewModel', effortKey: 'memoryReviewEffort' },
        ]) {
          if (!Object.hasOwn(inheritedAfterDefaultChange, role) || state.prefs[modelKey]) continue
          const saved = state.prefs[effortKey]
          if (saved !== undefined && !inheritedAfterDefaultChange[role]?.efforts?.some(effort => effort.id === saved)) {
            delete state.prefs[effortKey]
          }
        }
      }
    }
    if (body.defaultBotEffort !== undefined && effortPlans.defaultBot.supplied
      && fresh('defaultBotEffort') && (!effortPlans.defaultBot.modelSupplied || fresh('defaultBotModel'))
      && (effortPlans.defaultBot.value === undefined || effortPlans.defaultBot.targetStillCurrent)) {
      if (effortPlans.defaultBot.value === undefined) delete state.prefs.defaultBotEffort
      else state.prefs.defaultBotEffort = effortPlans.defaultBot.value
    }
    if (body.thinking !== undefined) {
      // A value this version does not know is ignored, not refused: the toggle
      // may grow more states later.
      if (body.thinking === true) state.prefs.thinking = true
      else if (body.thinking === false || body.thinking === null) delete state.prefs.thinking
    }
    if (body.enterToSend !== undefined) {
      if (body.enterToSend === false) state.prefs.enterToSend = false
      else if (body.enterToSend === true || body.enterToSend === null) delete state.prefs.enterToSend
    }
    if (body.runningEnter !== undefined) {
      if (body.runningEnter === 'steer') state.prefs.runningEnter = 'steer'
      else if (body.runningEnter === 'queue' || body.runningEnter === null) delete state.prefs.runningEnter
    }
    if (body.backgroundAfterSec !== undefined) {
      const seconds = body.backgroundAfterSec
      if (seconds === null) delete state.prefs.backgroundAfterSec
      else if (Number.isInteger(seconds) && seconds >= 0 && seconds <= BACKGROUND_AFTER_MAX_SEC) state.prefs.backgroundAfterSec = seconds
      else throw invalid(`The background wait is 0 to ${BACKGROUND_AFTER_MAX_SEC} seconds`)
    }
    if (body.memoryAutoRecall !== undefined) {
      if (body.memoryAutoRecall === false) state.prefs.memoryAutoRecall = false
      else delete state.prefs.memoryAutoRecall
    }
    if (body.memoryReview !== undefined) {
      if (body.memoryReview === false) state.prefs.memoryReview = false
      else if (body.memoryReview === true) delete state.prefs.memoryReview
      else throw invalid('Automatic memory review must be on or off')
    }
    if (body.learning !== undefined) {
      if (body.learning === false) state.prefs.learning = false
      else if (body.learning === true) delete state.prefs.learning
      else throw invalid('Automatic learning must be on or off')
    }
    if (body.autoDreamEnabled !== undefined) state.prefs.autoDreamEnabled = body.autoDreamEnabled
    if (body.memoryReviewModel !== undefined && fresh('memoryReviewModel')) {
      if (nextModels.memoryReview === undefined) delete state.prefs.memoryReviewModel
      else state.prefs.memoryReviewModel = nextModels.memoryReview
      if (effortPlans.memoryReview.replace) {
        const saved = state.prefs.memoryReviewEffort
        if (saved !== undefined && !effortPlans.memoryReview.reasoning?.efforts?.some(effort => effort.id === saved)) {
          delete state.prefs.memoryReviewEffort
        }
      }
    }
    if (body.memoryReviewEffort !== undefined && effortPlans.memoryReview.supplied
      && fresh('memoryReviewEffort') && (!effortPlans.memoryReview.modelSupplied || fresh('memoryReviewModel'))
      && (!effortPlans.memoryReview.inheritsDefaultModel || body.defaultBotModel === undefined || fresh('defaultBotModel'))
      && (effortPlans.memoryReview.value === undefined || effortPlans.memoryReview.targetStillCurrent)) {
      if (effortPlans.memoryReview.value === undefined) delete state.prefs.memoryReviewEffort
      else state.prefs.memoryReviewEffort = effortPlans.memoryReview.value
    }
    if (body.usageModelColors !== undefined) {
      if (body.usageModelColors === null) {
        delete state.prefs.usageModelColors
      } else if (typeof body.usageModelColors === 'object' && !Array.isArray(body.usageModelColors)) {
        const allowedInks = new Set([...COLORS, ...EXTRA_COLORS])
        const existing = state.prefs.usageModelColors && typeof state.prefs.usageModelColors === 'object' && !Array.isArray(state.prefs.usageModelColors)
          ? state.prefs.usageModelColors
          : null
        const next = Object.create(null)
        if (existing) {
          for (const [k, v] of Object.entries(existing)) {
            if (k && k.length <= 256 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') next[k] = v
          }
        }
        for (const [key, value] of Object.entries(body.usageModelColors)) {
          if (!key || key.length > 256 || key === '__proto__' || key === 'constructor' || key === 'prototype') {
            throw invalid('Invalid model color key')
          }
          if (value === null || value === '') {
            delete next[key]
          } else if (typeof value === 'string' && (allowedInks.has(value) || /^#[0-9a-f]{6}$/i.test(value))) {
            next[key] = value
          } else {
            throw invalid('Model color must be a known ink or #rrggbb color')
          }
        }
        const entries = Object.entries(next)
        if (entries.length > MAX_USAGE_MODEL_COLORS) {
          throw invalid(`At most ${MAX_USAGE_MODEL_COLORS} custom model colors can be saved`)
        }
        if (entries.length === 0) delete state.prefs.usageModelColors
        else state.prefs.usageModelColors = Object.fromEntries(entries)
      } else {
        throw invalid('Model colors must be an object')
      }
    }
    let secretShellModeChanged = false
    if (body.secretShellMode !== undefined) {
      const prevMode = state.prefs.secretShellMode ?? 'env'
      if (body.secretShellMode === null || body.secretShellMode === 'env') delete state.prefs.secretShellMode
      else if (body.secretShellMode === 'file') state.prefs.secretShellMode = 'file'
      else throw invalid('Secret shell exposure must be env or file')
      secretShellModeChanged = (state.prefs.secretShellMode ?? 'env') !== prevMode
    }
    const applyApprovalModel = body.approvalModel !== undefined && fresh('approvalModel')
    const applyApprovalEffort = body.approvalEffort !== undefined && effortPlans.approval.supplied
      && fresh('approvalEffort') && (!effortPlans.approval.modelSupplied || fresh('approvalModel'))
      && (!effortPlans.approval.inheritsDefaultModel || body.defaultBotModel === undefined || fresh('defaultBotModel'))
      && (effortPlans.approval.value === undefined || effortPlans.approval.targetStillCurrent)
    if (applyApprovalModel || applyApprovalEffort) rt.cancelApprovalReviews?.({})
    if (applyApprovalModel) {
      if (nextModels.approval === undefined) delete state.prefs.approvalModel
      else state.prefs.approvalModel = nextModels.approval
      if (effortPlans.approval.replace) {
        const saved = state.prefs.approvalEffort
        if (saved !== undefined && !effortPlans.approval.reasoning?.efforts?.some(effort => effort.id === saved)) {
          delete state.prefs.approvalEffort
        }
      }
    }
    if (applyApprovalEffort) {
      if (effortPlans.approval.value === undefined) delete state.prefs.approvalEffort
      else state.prefs.approvalEffort = effortPlans.approval.value
    }
    return { secretShellModeChanged }
  }

  const handle = async (endpoint, payload, signal, metaOrRemote = false) => {
    const remote = metaOrRemote === true || metaOrRemote?.remote === true
    const meta = metaOrRemote && typeof metaOrRemote === 'object' ? metaOrRemote : undefined
    try {
      const body = payload ?? {}
      if (isWorkerEndpoint(endpoint) && !isTrustedLocalDesktopMeta(meta, remote)) {
        return desktopRequired()
      }
      const requests = {}
      if (endpoint === 'set-prefs') {
        for (const key of Object.keys(modelRequests)) if (body[key] !== undefined) requests[key] = ++modelRequests[key]
      }
      // Taken before any await: later saves of an inherited model are newer than
      // this request's plans even if those plans have not started yet.
      const observed = observedModelRequests(requests)
      await rt.refresh()
      const registered = registry.get(endpoint)
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) {
        rt.refreshCoordDb?.()
        const allowedInReadOnly = registered !== undefined
          ? registered.readOnly === true
          : READS.has(endpoint)
        if (!allowedInReadOnly) return fail(readOnly, 'bot/read-only')
      }
      if (registered !== undefined) {
        return ok(await registered.handler({ body, signal, remote, meta, readOnly }))
      }
      switch (endpoint) {
        case 'state': {
          if (typeof body.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)) uiLocale = body.locale
          if (readOnly === undefined) await rt.bootstrap()
          await rt.prepareStateCatalog()
          await rt.loadSecrets()
          const answer = liveAnswer()
          const { api: _, userQuestions: _uq, sessionQueues: _sq, ...remoteLive } = answer.value
          const liveValue = remote
            ? {
              ...remoteLive,
              ...(Array.isArray(remoteLive.work?.approvals)
                ? {
                  work: {
                    ...remoteLive.work,
                    approvals: remoteLive.work.approvals.map(({ alwaysAllow: _aa, ...entry }) => entry),
                  },
                }
                : {}),
            }
            : answer.value
          if (body.since === state.revision && (body.models === undefined || body.models === modelsKey())) {
            if (body.live === answer.key) return ok({ revision: state.revision, unchanged: true, liveKey: answer.key })
            return ok({ revision: state.revision, unchanged: true, liveKey: answer.key, ...liveValue })
          }
          // A phone asks for photos by reference and fetches each once (`avatar`).
          const out = { ...view(), liveKey: answer.key, ...liveValue }
          return ok(body.avatars === 'ref' ? rt.slimAvatars(out) : out)
        }
        case 'models':
          await rt.catalog({ fresh: true })
          return ok({ modelsKey: modelsKey() })
        // The Agent presets this profile serves, for the Bot settings picker. A broken
        // one stays listed with its reason, and so does one whose composition would
        // replace the Bot's own prompt, so the picker shows it as unusable.
        case 'presets':
          return ok(await rt.agentPresetCatalog())
        case 'efforts':
          return ok(await rt.reasoningOf(String(body.ref ?? '')) ?? { efforts: [] })
        // A Turn's exact thinking time, from the timed stream in its events; `ms`
        // omitted when the stream carries no reasoning records.
        case 'thinking': {
          const sessionId = String(body.sessionId ?? '')
          const turn = Number(body.turn)
          if (!Number.isFinite(turn) || rt.selfOf(sessionId) === undefined) return ok(null)
          await rt.load()
          const ms = await rt.thinkingOf(sessionId, turn)
          return ok(ms === undefined ? {} : { ms })
        }
        case 'duplicate-bot':
          await rt.load()
          return ok(await rt.duplicateBot(body.id))
        case 'set-prefs':
          await rt.load()
          await setPrefs(body, requests, observed)
          return ok(state.prefs)
        case 'exchange': {
          await rt.load()
          return ok(rt.exchangesOf(body.a, body.b))
        }
        case 'exchange-text': {
          await rt.load()
          const hasPair = body.a !== undefined && body.b !== undefined
          const entry = (hasPair ? rt.exchangeOf(body.id, body.a, body.b) : rt.exchangeById?.(body.id))
            ?? state.exchanges.find(item => item.id === body.id)
          if (entry === undefined) return fail('This message is no longer kept', 'bot/stale')
          return ok(await rt.exchangeText(entry))
        }
        // A long Bot post's file (attachLong), for the group chat's "Show all".
        case 'file-text': {
          if (typeof body.file?.attachmentId !== 'string') return fail('No file named', 'bot/invalid')
          await rt.load()
          await rt.loadSecrets()
          const read = await rt.fileText(body.file, undefined, rt.roomFileTextMask())
          return read === undefined ? fail('This file cannot be read here', 'bot/unavailable') : ok(read)
        }
        case 'earlier':
          await rt.load()
          if (rt.isolatedHost && !ownsBotJournal(rt, body.sessionId)) return fail('Unknown Bot session', 'bot/refused')
          return ok(await rt.earlierPage(String(body.sessionId ?? ''), body.cursor ?? undefined, body.deliverables === true))
        case 'session-mentions': {
          const { sessionId, seqs } = body
          if (typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId)
            || !Array.isArray(seqs) || seqs.length > 64 || seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0)) {
            return fail('Expected a Session and up to 64 message sequence numbers', 'bot/invalid')
          }
          await rt.load()
          if (rt.isolatedHost && !ownsBotJournal(rt, sessionId)) return fail('Unknown Bot session', 'bot/refused')
          return ok(Object.fromEntries([...new Set(seqs)].flatMap(seq => {
            const refs = rt.sessionMentionData?.(sessionId, seq)
            return refs === undefined ? [] : [[seq, refs]]
          })))
        }
        case 'chat':
          await rt.load()
          return ok(await rt.chatPage(String(body.botId ?? ''), body.cursor ?? undefined, body.steps === true))
        // DSH's own whole-log figures for the current part of a Bot's chat, the ones its
        // status bar shows; a window without that bar shows them in the Bot's details.
        // Local CLI agents run many internal tool steps inside one DSH turn, so their
        // `assistant/message.usage` carries cumulative billed tokens; replace DSH's
        // cumulative `contextPressure` with the CLI's own per-step context occupancy.
        case 'run-stats': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          const projections = ctx.get?.('sessionProjections')
          if (projections === undefined) return ok(null)
          const sessionId = rt.chatOf(bot.id)
          const agent = await rt.resolveAgent(sessionId)
          const values = projections.snapshot(agent.session, RUN_STATS).values
          const measured = rt.contextRuntime?.measure?.(agent.session)
          const isLocal = measured?.isLocal === true
          if (values && isLocal) {
            const resolved = await rt.contextRuntime.resolveWindow(agent.session).catch(() => undefined)
            const size = (resolved?.source !== 'default' ? positiveInt(resolved?.window) : undefined) ?? positiveInt(measured.reportedWindow)
            return ok(runStatsValues(values, {
              used: measured.workingTokens,
              size,
              stale: measured.stale,
            }))
          }
          return ok(values)
        }
        case 'room-progress': {
          // Any part id of the group's own Session means the group itself.
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          return ok([...rt.roomProgress.entries()].filter(([, entry]) => entry.roomId === (room?.id ?? body.roomId)).map(([callId, entry]) => ({ callId, replies: rt.groupRows(entry.roomId, entry.from, undefined, entry.anchor), speaking: entry.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id) })))
        }
        // Search a group's messages, newest first, each hit with its neighbours.
        // `before` (a seq) or `offset` continues into older hits.
        case 'group-search': {
          await rt.load()
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          if (room === undefined) return fail('Unknown group chat', 'bot/not-found')
          return ok(rt.groupSearch(room.id, body.query, { before: body.before, offset: body.offset }))
        }
        // Whether a turn's change review can still be opened: the Host serves a turn's
        // summary until its Session is disposed.
        case 'changes-check':
          return ok(rt.changesAvailable?.(String(body.sessionId ?? ''), Number(body.seq)) === true)
        // The rows a settled round of a group chat shows, from its book.
        case 'group-rows': {
          await rt.load()
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          const from = Number(body.from)
          const to = body.to === undefined ? undefined : Number(body.to)
          if (room === undefined || !Number.isInteger(from) || (to !== undefined && !Number.isInteger(to))) return ok({ rows: [], open: false, speaking: [] })
          const view = rt.groupRowsView(room.id, from, to, typeof body.anchor === 'string' ? body.anchor : undefined)
          // The newest call's rows grow while the group works; who is answering shows under them.
          const active = view.open && rt.roomActive(room.id)
          const speaking = active ? [...rt.roomProgress.values()].filter(round => round.roomId === room.id).flatMap(round => round.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id)) : []
          return ok({ ...view, active, speaking })
        }
        case 'group-relay-replies':
          await rt.load()
          return ok(rt.groupRelayReplies(body.sessionId, body.preview))
        case 'create-bot': {
          await rt.bootstrap()
          const bot = await rt.createBot({
            name: body.name,
            role: body.role,
            color: body.color,
            instructions: body.instructions,
            brief: body.brief,
            avatar: body.avatar,
            model: body.model,
            effort: body.effort,
            workDir: body.workDir,
            extraDirs: body.extraDirs,
            section: body.section,
            sectionId: body.sectionId,
            main: body.main,
            isMain: body.isMain,
            ...(Object.hasOwn(body, 'externalAccess') ? { externalAccess: body.externalAccess } : {}),
            permission: body.permission,
            capabilities: body.capabilities,
            dshAccess: body.dshAccess,
          })
          return ok(bot)
        }
        case 'update-bot':
          await rt.load()
          return ok(await rt.updateBot(body.id, body))
        // Give up one wait for a hand-off that will not come back: only that sub-work
        // closes, with an explicit result for the work above it.
        case 'abandon-work': {
          await rt.load()
          const targetId = String(body.id ?? '').trim()
          const resolved = rt.resolveWork?.(targetId)
          const extRoot = resolved?.dbWork?.originKind === 'external'
            ? (resolved.dbWork.rootWorkId ?? resolved.dbWork.meta?.rootWorkId ?? (resolved.dbWork.externalRunId ? resolved.dbWork.workId : undefined))
            : undefined
          if (extRoot && typeof rt.cancelExternalRun === 'function') {
            const rootRow = existingCoord()?.getWork?.(extRoot)
            const res = await rt.cancelExternalRun({
              runId: rootRow?.externalRunId ?? rootRow?.external_run_id ?? resolved.dbWork?.externalRunId,
              rootWorkId: extRoot,
              reason: 'Abandoned by user.',
            })
            if (res?.ok === false) {
              const detail = (res.errors ?? []).map(e => e.message).join('; ') || 'Could not stop external run'
              return fail(detail, 'bot/unavailable')
            }
            rt.inboxChanged?.()
            return ok(true)
          }
          if (rt.abandonWork?.(String(body.id ?? '')) !== true) return fail('That wait is no longer open', 'bot/stale')
          return ok(true)
        }
        case 'resume-work':
          await rt.load()
          if (typeof body.id !== 'string' || body.id.trim() === '' || await rt.resumePausedWork?.(body.id.trim()) !== true) return fail('That paused work is no longer open', 'bot/stale')
          return ok(true)
        case 'cancel-work':
          await rt.load()
          if (typeof body.id !== 'string' || body.id.trim() === '' || await rt.cancelWorkByUser?.(body.id.trim(), typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : undefined) !== true) return fail('That work is no longer open', 'bot/stale')
          return ok(true)
        case 'resume-room-pause':
          await rt.load()
          if (typeof body.roomId !== 'string' || body.roomId.trim() === '' || await rt.resumeRoomPause?.(body.roomId.trim()) !== true) return fail('That group is not paused', 'bot/stale')
          return ok(true)
        // The repair card's Retry, once the user fixed what failed the Bot's turn.
        case 'resume': {
          await rt.load()
          if (rt.readOnly?.() !== undefined) return fail(rt.readOnly(), 'bot/read-only')
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          await rt.resumeBot(bot, {
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            roomId: typeof body.roomId === 'string' ? body.roomId : undefined,
          })
          return ok(true)
        }
        // Start a fresh part: recovery after overflow/block/repeated failures, or manual `/new-part`.
        case 'new-part': {
          await rt.load()
          const botId = String(body.botId ?? '')
          const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : undefined
          return ok(await rt.recoverNewPart(botId, sessionId, {
            manual: body?.manual === true,
            clean: body?.clean === true,
          }))
        }
        // Recovery when a Bot's foreground Session is gone from the Session library (#1929).
        case 'recover-session': {
          await rt.load()
          const botId = String(body.botId ?? '')
          return ok(await rt.recoverMissingSession(botId))
        }
        // The avatar library: photos the user imported once, kept beside the team.
        case 'avatar-library':
          await rt.load()
          return ok(await rt.avatarLibraryView({ offset: body.offset, limit: body.limit }))
        case 'avatar-import':
          await rt.load()
          return ok(await rt.avatarLibraryImport(Array.isArray(body.items) ? body.items : []))
        case 'avatar-delete':
          await rt.load()
          return ok(await rt.avatarLibraryDelete(String(body.id ?? '')))
        case 'delete-bot':
          await rt.load()
          await rt.deleteBot(body.id)
          return ok(view())
        case 'set-main':
          await rt.load()
          await rt.setMain(body.id, body.main !== false, {
            primary: body.primary === true,
            replace: typeof body.replace === 'string' ? body.replace : undefined,
          })
          return ok(view())
        case 'create-room': {
          await rt.load()
          const room = await rt.createRoom({ members: Array.isArray(body.members) ? body.members : [], name: body.name, avatar: body.avatar, section: body.section, sectionId: body.sectionId, ...(typeof body.admin === 'string' ? { admin: body.admin } : {}) })
          if (body.greet === true) await rt.greetRoom(room.id).catch(error => rt.warn('ds-bot: greeting in %s failed: %s', room.name, error))
          return ok(room)
        }
        case 'update-room': {
          await rt.load()
          const { room, changes } = await rt.updateRoom(body.id, {
            name: body.name,
            avatar: body.avatar,
            notice: body.notice,
            mode: body.mode,
            admin: body.admin,
            members: Array.isArray(body.members) ? body.members : undefined,
            add: Array.isArray(body.add) ? body.add : undefined,
            remove: Array.isArray(body.remove) ? body.remove : undefined,
            workDir: body.workDir,
            extraDirs: body.extraDirs,
            permission: body.permission,
            section: body.section,
            sectionId: body.sectionId,
          })
          return ok({ room: view().rooms.find(entry => entry.id === room.id), changes })
        }
        // The user ticks, removes, or clears completed shared to-dos in the group's
        // details; members read and change the same list with the group_todo tool.
        case 'room-todo': {
          await rt.load()
          const room = rt.roomOf(String(body.roomId ?? ''))
          if (room === undefined) return fail('Unknown group chat', 'room/not-found')
          if (body.action === 'clear') {
            const removed = await rt.clearDoneRoomTodos(room.id)
            return ok({ removed: removed.length, todos: room.todos ?? [] })
          }
          if (body.action === 'remove') {
            const item = await rt.removeRoomTodo(room.id, String(body.id ?? ''))
            return ok({ item, todos: room.todos ?? [] })
          }
          const item = await rt.setRoomTodoDone(room.id, String(body.id ?? ''), typeof body.done === 'boolean' ? body.done : undefined)
          return ok({ item, todos: room.todos ?? [] })
        }
        case 'folders':
        case 'folder-pick':
        case 'folder-list':
        case 'folder-mkdir':
          await rt.load()
          return ok(await rt.folderEndpoint(endpoint, body, signal))
        case 'team-workspace':
          await rt.load()
          return ok({ team: await rt.setTeamWorkspace(String(body.path ?? '')) })
        case 'set-flags':
          await rt.load()
          return ok(await rt.setFlags(body.id, body))
        case 'section-save': {
          await rt.load()
          const saved = await rt.saveSection(body)
          if (body.withRevision !== true) return ok(saved)
          // Read the current section and revision together: a concurrent save may have won.
          const section = state.sections?.find(entry => entry.id === saved.id)
          return ok({ section: section ? { ...section } : null, revision: state.revision })
        }
        case 'section-order':
          await rt.load()
          await rt.reorderSections(body.ids)
          return ok(view())
        case 'section-delete':
          await rt.load()
          await rt.deleteSection(body.id)
          return ok(view())
        case 'delete-room':
          await rt.load()
          await rt.deleteRoom(body.id)
          return ok(view())
        case 'approval-answer':
          if (body.choice === 'always') {
            if (remote) return fail('Always allow is available on the computer', 'bot/refused')
            const readOnly = rt.readOnly()
            if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
          }
          await rt.answerApproval(body.id, body.choice)
          return ok(true)
        // Stopping parks the active goal synchronously at stop entry (inside stopMemberWork /
        // stopRoomWork) so partial failures still park it, while post-stop messages are never overwritten.
        case 'stop-member-work':
          return ok(await rt.stopMemberWork(String(body.roomId ?? ''), String(body.botId ?? '')))
        case 'stop-room-work':
          return ok(await rt.stopRoomWork(String(body.roomId ?? '')))
        case 'goal-draft': {
          await rt.load()
          const result = await rt.goalDraft(String(body.roomId ?? ''), body.text)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(view())
        }
        case 'goal-control': {
          await rt.load()
          const result = await rt.goalControl(String(body.roomId ?? ''), body)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(view())
        }
        // The task board's two panel actions. A note the user adds is kept on the task
        // and posted into the group as the user's own message that calls its owner, so
        // the Bot acts on it where the work runs, as if the user had typed it there.
        case 'task-note': {
          await rt.load()
          const roomId = String(body.roomId ?? '')
          const result = rt.taskNote(roomId, String(body.id ?? ''), body.text)
          if (result.error !== undefined) return fail(result.error, 'bot/refused')
          const bot = rt.botOf(result.task.botId)
          const room = rt.roomOf(roomId)
          await rt.save()
          if (bot !== undefined && room?.members.includes(bot.id)) {
            await rt.sendUser({
              sessionId: roomId,
              content: [{ type: 'text', text: `@${bot.name} ${result.task.notes.at(-1).text}` }],
            })
          }
          return ok(view())
        }
        case 'task-cancel': {
          await rt.load()
          const result = rt.taskCancel(String(body.roomId ?? ''), String(body.id ?? ''))
          if (result.error !== undefined) return fail(result.error, 'bot/refused')
          await rt.save()
          return ok(view())
        }
        case 'stop-chat':
          return ok(await rt.stopChat(String(body.botId ?? '')))
        case 'dismiss-question':
          await rt.load()
          if (rt.own(state.questions, body.sessionId) !== undefined) {
            const card = state.questions[body.sessionId]
            rt.closeCard(body.sessionId, card, 'dismissed')
            delete state.questions[body.sessionId]
            resolveUserQuestionWait({
              sessionId: body.sessionId,
              kind: 'question',
              cardId: card?.id,
              status: 'cancelled',
              resolution: { dismissed: true },
            })
            await rt.save()
          }
          return ok(true)
        case 'dismiss-view':
          await rt.load()
          if (rt.own(state.views, body.sessionId) !== undefined) {
            const card = state.views[body.sessionId]
            rt.closeCard(body.sessionId, card, 'dismissed')
            delete state.views[body.sessionId]
            resolveUserQuestionWait({
              sessionId: body.sessionId,
              kind: 'view',
              cardId: card?.id,
              status: 'cancelled',
              resolution: { dismissed: true },
            })
            await rt.save()
          }
          return ok(true)
        case 'secret-set':
        case 'secret-allow':
        case 'secret-cancel':
        case 'secret-update':
        case 'secret-delete':
        case 'secret-store':
        case 'secret-unlock':
        case 'secret-encrypt':
        case 'secret-decrypt':
        case 'secret-refresh-external':
          await rt.load()
          return ok(await rt.secretEndpoint(endpoint, body))
        case 'capability-save':
        case 'capability-delete':
        case 'capability-approve':
        case 'bot-capability':
        case 'extension-grants-decide':
          if (readOnly !== undefined && body?.action !== 'summary') return fail(readOnly, 'bot/read-only')
          await rt.load()
          return ok(await rt.capabilityEndpoint(endpoint, body, { readOnly }))
        case 'schedules':
        case 'schedule-enable':
        case 'schedule-create':
        case 'schedule-delete':
        case 'schedule-pause':
          await rt.load()
          return ok(await rt.scheduleEndpoint(endpoint, body, { remote }))
        case 'memory-view':
        case 'memory-ask':
        case 'memory-pin':
        case 'memory-tidy-undo':
        case 'memory-dream':
        case 'memory-import-legacy':
        case 'memory-layer':
        case 'memory-move':
        case 'memory-forget':
        case 'memory-clear':
        case 'memory-history':
        case 'memory-restore':
          if (typeof rt.memoryEndpoint !== 'function') return fail('Memory is turned off on this host', 'bot/not-found')
          await rt.load()
          return ok(await rt.memoryEndpoint(endpoint, body))
        case 'avatar':
          await rt.load()
          return ok(await rt.mediaEndpoint(endpoint, body))
        case 'file-download':
          await rt.load()
          return ok(await rt.mediaEndpoint(endpoint, body, { supportsBinary: meta?.supportsBinary === true }))
        case 'image':
          if (remote && body?.parent != null && String(body.parent).trim() !== '') {
            return fail('Session logs are read on the computer', 'bot/refused')
          }
          await rt.load()
          return ok(await rt.mediaEndpoint(endpoint, body, { supportsBinary: meta?.supportsBinary === true, remote }))
        case 'answer-question': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          return ok(await rt.answerQuestion(body.sessionId, body.questionId, body.answer))
        }
        case 'view-reply': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          return ok(await rt.answerView(body.sessionId, body.viewId, body.action, body.values))
        }
        // A photo for the next `send`, one per call: a phone's link carries a few MB per
        // message, so photos travel one by one and the message names them.
        case 'stage-image': {
          const mediaType = String(body.mediaType ?? '')
          const data = typeof body.data === 'string' ? body.data : ''
          if (!STAGED_TYPES.has(mediaType)) return fail('This is not a photo DK Bots can send', 'bot/invalid')
          const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
          const maxBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
            ? Math.min(hostImageMax, STAGED_FILE_MAX)
            : STAGED_FILE_MAX
          const decoded = decodeCanonicalBase64(data, maxBytes, { allowEmpty: false })
          if (decoded.tooLarge) {
            const label = maxBytes >= 1024 * 1024
              ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`
              : `${Math.max(1, Math.round(maxBytes / 1024))} KB`
            return fail(`This file is too large to send (max ${label})`, 'bot/refused')
          }
          if (decoded.invalid) return fail('This is not a photo DK Bots can send', 'bot/invalid')
          const name = body.name === undefined ? '' : sanitizeFileName(body.name)
          const now = Date.now()
          const byteLength = data.length
          pruneStaged(staged, byteLength, now)
          const id = randomUUID()
          staged.set(id, { mediaType, data, byteLength, ...(name ? { name } : {}), at: now, ownerId: stagedUploads.resolveOwner(meta) })
          return ok({ id })
        }
        // Hold a file for the next `send` until `sendUser` resolves the receiving
        // Session and stages it through DSH's fileUploads.
        case 'stage-file': {
          if (typeof ctx.get?.('fileUploads')?.uploadStream !== 'function') {
            return fail('File uploads are not available on this host', 'bot/refused')
          }
          const name = sanitizeFileName(body.name)
          const data = typeof body.data === 'string' ? body.data : null
          const mediaType = typeof body.mediaType === 'string' ? body.mediaType.split(';')[0].trim().toLowerCase() : ''
          if (name === '' || data === null) {
            return fail('This is not a file DK Bots can send', 'bot/invalid')
          }
          const decoded = decodeCanonicalBase64(data, STAGED_FILE_MAX, { allowEmpty: true })
          if (decoded.tooLarge) return fail('This file is too large to send (max 16 MB)', 'bot/refused')
          if (decoded.invalid) return fail('This is not a file DK Bots can send', 'bot/invalid')
          const now = Date.now()
          pruneStaged(stagedFiles, decoded.bytes.length, now)
          const id = randomUUID()
          stagedFiles.set(id, {
            name,
            bytes: decoded.bytes,
            byteLength: decoded.bytes.length,
            ...(mediaType ? { mediaType } : {}),
            at: now,
            ownerId: stagedUploads.resolveOwner(meta),
          })
          return ok({ id })
        }
        case 'send': {
          const text = String(body.text ?? '').trim()
          const ids = Array.isArray(body.images) ? body.images.map(String) : []
          const fileIds = Array.isArray(body.files) ? body.files.map(String) : []
          if ((text === '' && ids.length === 0 && fileIds.length === 0) || typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          if (isExternalSessionRef(body.sessionId) || isExternalSessionRef(resolveSendTarget(body.sessionId))) {
            return fail('External sessions cannot receive direct user prompts.', 'bot/refused')
          }
          if (rt.isolatedHost && !ownsBotJournal(rt, resolveSendTarget(body.sessionId))) return fail('Unknown Bot session', 'bot/refused')
          if (new Set(ids).size !== ids.length || new Set(fileIds).size !== fileIds.length) return fail('Duplicate attachment reference', 'bot/invalid')
          const callerRequestId = typeof body.requestId === 'string' && body.requestId.trim() !== '' ? body.requestId.trim() : undefined
          const requestId = callerRequestId ?? randomUUID()
          const freshAttempt = body.fresh === true
            && callerRequestId !== undefined
            && !callerRequestId.startsWith('im:')
            && !callerRequestId.startsWith('api:')
          const mode = body.mode === 'steer' ? 'steer' : 'queue'
          const ownerId = stagedUploads.resolveOwner(meta)
          stagedUploads.sweep(Date.now())
          const images = ids.map(id => {
            const entry = staged.get(id)
            return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
          })
          const missingImage = images.some(entry => entry === undefined)
          const files = fileIds.map(id => {
            const entry = stagedFiles.get(id)
            return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
          })
          const missingFile = files.some(entry => entry === undefined)
          if (missingImage || missingFile) {
            if (callerRequestId !== undefined) {
              await rt.load()
              const targetSessionId = resolveSendTarget(body.sessionId)
              const admittedBefore = await rt.findAdmittedForSend?.({
                ref: body.sessionId,
                sessionId: targetSessionId,
                requestId: callerRequestId,
                callerSupplied: true,
              })
              if (admittedBefore?.admitted === true) {
                const confirmed = await confirmSendForHttp(
                  {
                    sessionId: admittedBefore.sessionId,
                    requestId: admittedBefore.requestId ?? callerRequestId,
                    durable: admittedBefore.durable === true,
                    userMessage: admittedBefore.userMessage === true,
                  },
                  callerRequestId,
                  body.sessionId,
                  signal,
                  { remote },
                )
                if (isConfirmedDurableNow(confirmed)) {
                  return ok(true)
                }
                return unconfirmedSendFailure(confirmed, callerRequestId)
              }
            }
            return missingImage
              ? fail('A photo did not arrive. Send it again.', 'bot/stale')
              : fail('A file did not arrive. Send it again.', 'bot/stale')
          }
          // Claim entries before awaiting so concurrent duplicate sends cannot replay them.
          const claimedImages = ids.map((id, i) => [id, images[i]])
          const claimedFiles = fileIds.map((id, i) => [id, files[i]])
          for (const id of ids) staged.delete(id)
          for (const id of fileIds) stagedFiles.delete(id)
          const disposeClaimed = () => {
            for (const [, entry] of claimedImages) entry.dispose?.()
            for (const [, entry] of claimedFiles) entry.dispose?.()
          }
          const restoreClaimed = () => {
            const now = Date.now()
            for (const [id, entry] of claimedImages) {
              if (entry.at >= now - STAGED_MS && !staged.has(id)) {
                pruneStaged(staged, entry.path ? 0 : (entry.byteLength ?? entry.data?.length ?? 0), now)
                staged.set(id, entry)
              } else {
                entry.dispose?.()
              }
            }
            for (const [id, entry] of claimedFiles) {
              if (entry.at >= now - STAGED_MS && !stagedFiles.has(id)) {
                pruneStaged(stagedFiles, entry.path ? 0 : (entry.byteLength ?? entry.bytes?.length ?? 0), now)
                stagedFiles.set(id, entry)
              } else {
                entry.dispose?.()
              }
            }
          }
          let delivered
          try {
            await rt.load()
            const imageBlocks = await Promise.all(images.map(async (entry) => ({
              type: 'image',
              mediaType: entry.mediaType,
              data: await stagedUploads.loadStagedImage(entry),
              ...(entry.name ? { name: entry.name } : {}),
            })))
            delivered = await rt.sendUser({
              sessionId: body.sessionId,
              requestId,
              callerSupplied: callerRequestId !== undefined,
              freshAttempt,
              ownerComposer: meta?.ownerComposer === true,
              mode,
              content: [
                ...(text === '' ? [] : [{ type: 'text', text }]),
                ...imageBlocks,
              ],
              ...(files.length > 0 ? { files } : {}),
            })
          } catch (error) {
            restoreClaimed()
            throw error
          }
          // Once DSH accepts the prompt, the attachments belong to that admitted message and
          // must not be restored to staging even if durability confirmation subsequently fails.
          // Restore only when the prompt was already admitted earlier or deferred before prompt.
          if (delivered?.alreadyAdmitted === true || delivered?.deferred === true) {
            restoreClaimed()
          } else {
            disposeClaimed()
          }
          if (delivered?.deferred === true) {
            return fail('The message could not be confirmed saved to disk. Retry with the same requestId.', 'bot/unavailable', { requestId: callerRequestId ?? requestId })
          }
          const confirmed = await confirmSendForHttp(delivered, requestId, body.sessionId, signal, { remote })
          if (!isConfirmedDurableNow(confirmed)) {
            return unconfirmedSendFailure(confirmed, callerRequestId ?? requestId)
          }
          return ok(true)
        }
        // Side chats in the Bot's panel: each question is an aside on a fresh
        // snapshot of this Bot's private chat; the earlier finished pairs of
        // that chat ride along. Nothing is written into the Session.
        case 'side-new': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to open', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideNew({ sessionId: body.sessionId }))
        }
        case 'side-ask': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to ask', 'bot/invalid')
          if (body.chatId !== undefined && typeof body.chatId !== 'string') return fail('Nothing to ask', 'bot/invalid')
          if (String(body.text ?? '').trim() === '') return fail('Write a question.', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideAsk({ sessionId: body.sessionId, chatId: body.chatId, recent: body.recent === true, text: String(body.text) }))
        }
        case 'side-cancel': {
          if (typeof body.chatId !== 'string' || body.chatId === '' || typeof body.entryId !== 'string' || body.entryId === '') return fail('Nothing to cancel', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideCancel({ chatId: body.chatId, entryId: body.entryId }))
        }
        case 'side-close': {
          if (typeof body.chatId !== 'string' || body.chatId === '') return fail('Nothing to close', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideClose({ chatId: body.chatId }))
        }
        case 'bot-move-to-background': {
          return fail('Moving a live turn to a background task has been retired. Queue your message or delegate to another Bot.', 'bot/unsupported')
        }
        case 'bot-steer-queue': {
          await rt.load()
          const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
          const botId = sessionId === undefined ? undefined : rt.chatOwners.get(sessionId)
          if (sessionId === undefined || botId === undefined
            || (typeof rt.chatOf === 'function' && rt.chatOf(botId) !== sessionId)
            || rt.groupOwners.has(sessionId) || rt.taskOwners?.has(sessionId)) {
            return fail('Unknown Bot session', 'bot/not-found')
          }
          const ids = Array.isArray(body.ids) ? body.ids.filter(id => typeof id === 'string' && id !== '') : undefined
          return ok(rt.steerQueued?.(sessionId, ids) ?? { steered: 0 })
        }
        case 'bot-stop-task':
        case 'bot-task-send':
          return fail('Per-Bot background task sessions were retired (#2808).', 'bot/unsupported')
        case 'bot-task-read': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.taskPage(bot.id, String(body.taskId ?? ''), body.cursor, body.steps === true))
        }
        default:
          if (endpoint.startsWith('session-')) return ok(await rt.sessionEndpoint(endpoint.slice('session-'.length), body, signal))
          if (endpoint.startsWith('job-')) return ok(await rt.jobEndpoint(endpoint.slice('job-'.length), body, signal))
          return fail(`Unknown endpoint ${endpoint}`, 'bot/not-found')
      }
    } catch (error) {
      const code = errorCode(error)
      const message = error?.message ?? String(error)
      const details = error?.details && typeof error.details === 'object' ? error.details : {}
      if (code === 'bot/internal') {
        rt.noteFailure?.({
          source: 'api',
          text: `${endpoint}: ${message}`,
          errorName: typeof error?.name === 'string' && error.name !== '' ? error.name : undefined,
          code: error?.code ?? error?.name,
          stack: error?.stack,
        })
      }
      return fail(message, code, details)
    }
  }

  // Only the exact connection.fetch route below runs after DSH Owner admission.
  // Internal/remote calls cannot assert that provenance through payload or meta.
  rt.channelCall = async (endpoint, payload, signal, metaOrRemote) => {
    if (requiresOwnerRoute(endpoint, payload)) return fail('DSH owner access required.', 'bot/refused', { status: 403 })
    return handle(endpoint, payload, signal, metaOrRemote)
  }
  rt.registerChannelRoutes = registerChannelRoutes
  rt.channelRoutes = () => registry.list()

  const ownerPrompts = new Map()
  const forgetOwnerPrompt = (sid, requestId) => {
    const pending = ownerPrompts.get(sid)
    const marked = pending?.delete(requestId) === true
    if (pending?.size === 0) ownerPrompts.delete(sid)
    return marked
  }
  rt.takeOwnerComposerPrompt = forgetOwnerPrompt
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    if (rt.isMovingInboxMessage?.(message?.id)) return
    forgetOwnerPrompt(agent.id, message.source.rpcId)
  })
  ctx.on('agent/disposed', ({ agent }) => ownerPrompts.delete(agent.id))
  rt.onSessionReleased?.((id) => ownerPrompts.delete(id))

  // How a user message reaches a Session: a Bot id, a group chat's id, or an earlier
  // part of either resolves to its current part. `content` is the prompt blocks DSH
  // takes (text, image, file receipts); `requestId` lands on the message's source.
  function ownThreadTarget(ref, past = rt.pastOwners.get(ref)) {
    if (rt.botOf(ref)) return rt.chatOf(ref)
    const taskOwner = rt.taskOwners?.get(ref)
    if (taskOwner !== undefined) {
      if (taskOwner.roomId !== undefined) {
        const room = rt.roomOf(taskOwner.roomId)
        return room === undefined ? undefined : rt.sessionOfRoom(room)
      }
      return rt.chatOf(taskOwner.botId)
    }
    if (past !== undefined && past.roomId === undefined) {
      const bot = rt.botOf(past.botId)
      if (threadOfPart(bot, ref)?.thread === 'task') return rt.chatOf(past.botId)
      return threadCurrentOfPart(bot, ref) ?? rt.chatOf(past.botId)
    }
    return undefined
  }

  function isExternalSessionRef(ref) {
    if (typeof ref !== 'string' || ref === '') return false
    if (ref.startsWith('ext:')) return true
    if (rt.externalOwners?.has?.(ref) === true) return true
    if (rt.externalPastOwners?.has?.(ref) === true) return true
    const extSessions = rt.state?.externalSessions
    if (extSessions && typeof extSessions === 'object') {
      if (Object.hasOwn(extSessions, ref)) return true
      for (const entry of Object.values(extSessions)) {
        if (entry?.sessionId === ref) return true
        if (Array.isArray(entry?.segments) && entry.segments.some(seg => seg?.sessionId === ref)) return true
      }
    }
    return false
  }

  function resolveExternalSendTarget(ref) {
    if (typeof ref !== 'string' || ref === '') return undefined
    if (rt.externalOwners?.has?.(ref) === true) return ref
    const extPast = rt.externalPastOwners?.get?.(ref)
    if (extPast !== undefined) {
      const thread = rt.state?.externalSessions?.[extPast.threadId]
      if (!thread || thread.archivedAt != null) return undefined
      return typeof thread.sessionId === 'string' && thread.sessionId !== '' ? thread.sessionId : undefined
    }
    if (ref.startsWith('ext:')) {
      const thread = rt.state?.externalSessions?.[ref.slice(4)]
      if (!thread || thread.archivedAt != null) return undefined
      return typeof thread.sessionId === 'string' && thread.sessionId !== '' ? thread.sessionId : undefined
    }
    return undefined
  }

  function resolveSendTarget(ref) {
    if (isExternalSessionRef(ref)) return resolveExternalSendTarget(ref)
    const past = rt.pastOwners.get(ref)
    const room = rt.roomOf(ref) ?? (past?.roomId !== undefined ? rt.roomOf(past.roomId) : undefined)
    return ownThreadTarget(ref, past) ?? (room !== undefined ? rt.sessionOfRoom(room) : ref)
  }

  function eventsHaveRequestState(events, requestId) {
    let hasUserMessage = false
    let hasPendingInbox = false
    let hasClaimed = false
    let hasCompletedRoomClaim = false
    if (!Array.isArray(events) || typeof requestId !== 'string' || requestId === '') {
      return { hasUserMessage, hasPendingInbox, hasClaimed, hasCompletedRoomClaim }
    }
    const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
    const claimed = new Set()
    const completedRoomClaims = new Set()
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        if (ev.data?.reason?.kind === 'completed') {
          for (const id of claimed) completedRoomClaims.add(id)
        }
        claimed.clear()
      }
      if (ev?.type === 'user/message') {
        if (ev.data?.id === requestId
          || ev.data?.message?.id === requestId
          || ev.data?.source?.rpcId === requestId) {
          hasUserMessage = true
        }
      } else if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const inbox = pending[ev.data.target]
        if (inbox !== undefined) {
          const start = ev.data.start
          const removedCount = ev.data.removedCount ?? 0
          const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
          if (Number.isSafeInteger(start) && start >= 0 && start <= inbox.length
            && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= inbox.length) {
            const removed = inbox.splice(start, removedCount, ...inserted)
            if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
              for (const msg of removed) {
                if (msg?.id !== undefined) claimed.add(msg.id)
                if (msg?.source?.rpcId !== undefined) claimed.add(msg.source.rpcId)
              }
            }
          }
        }
      }
    }
    for (const list of [pending['next-turn'], pending['next-step']]) {
      if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) {
        hasPendingInbox = true
        break
      }
    }
    hasClaimed = claimed.has(requestId)
    hasCompletedRoomClaim = completedRoomClaims.has(requestId)
    return { hasUserMessage, hasPendingInbox, hasClaimed, hasCompletedRoomClaim }
  }

  function isRoomSession(sid) {
    if (typeof sid !== 'string' || sid === '') return false
    return rt.roomOf?.(sid) !== undefined || rt.pastOwners?.get?.(sid)?.roomId !== undefined
  }

  function sessionRequestState(sid, requestId) {
    if (typeof sid !== 'string' || sid === '' || typeof requestId !== 'string' || requestId === '') {
      return { live: false, hasUserMessage: false, hasPendingInbox: false, hasClaimed: false, hasEvidence: false }
    }
    const agent = ctx.get?.('agents')?.get?.(sid)
    const session = agent?.session ?? ctx.sessions?.get?.(sid)
    if (agent === undefined && session === undefined) {
      return { live: false, hasUserMessage: false, hasPendingInbox: false, hasClaimed: false, hasEvidence: false }
    }
    let hasPendingInbox = false
    for (const list of [agent?.inbox?.nextStep ?? [], agent?.inbox?.nextTurn ?? []]) {
      if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) {
        hasPendingInbox = true
        break
      }
    }
    if (typeof session?.snapshotEvents === 'function') {
      const evState = eventsHaveRequestState(session.snapshotEvents(), requestId)
      const hasUserMessage = evState.hasUserMessage
      const hasCompletedRoomClaim = isRoomSession(sid) && !isSupersededPart(sid) && evState.hasCompletedRoomClaim
      hasPendingInbox = hasPendingInbox || evState.hasPendingInbox
      const hasClaimed = agent?.status === 'running' && evState.hasClaimed && !hasUserMessage && !hasPendingInbox && !hasCompletedRoomClaim
      return {
        live: true,
        hasUserMessage,
        hasPendingInbox,
        hasClaimed,
        hasEvidence: hasUserMessage || hasPendingInbox || hasClaimed || hasCompletedRoomClaim,
      }
    }
    let hasUserMessage = false
    for (const msg of session?.deriveMessages?.() ?? []) {
      if (msg?.role === 'user' && (msg.id === requestId || msg.source?.rpcId === requestId)) {
        hasUserMessage = true
        break
      }
    }
    return {
      live: true,
      hasUserMessage,
      hasPendingInbox,
      hasClaimed: false,
      hasEvidence: hasUserMessage || hasPendingInbox,
    }
  }

  function isSupersededPart(sid) {
    if (rt.pastOwners?.has?.(sid) !== true) return false
    if (rt.isBotSession?.(sid) === true || rt.roomOwners?.has?.(sid) === true) return false
    const current = resolveSendTarget(sid)
    return typeof current === 'string' && current !== '' && current !== sid
  }

  function replacementSessionsFor(deliveredSid, ref) {
    const candidates = []
    const seen = new Set()
    const add = (sid) => {
      if (typeof sid !== 'string' || sid === '' || seen.has(sid)) return
      seen.add(sid)
      candidates.push(sid)
    }
    const addBotReplacements = (bot) => {
      if (bot === undefined) return
      add(rt.chatOf?.(bot.id))
      add(bot.sessionId)
      const segments = Array.isArray(bot.segments) ? bot.segments : []
      const idx = segments.findIndex(seg => seg?.sessionId === deliveredSid)
      if (idx !== -1) {
        for (let i = segments.length - 1; i > idx && i >= segments.length - 6; i -= 1) {
          add(segments[i]?.sessionId)
        }
      }
    }
    const addRoomReplacements = (room) => {
      if (room === undefined) return
      add(rt.sessionOfRoom?.(room))
      const parts = Array.isArray(room.parts) ? room.parts : []
      const idOf = part => (typeof part === 'string' ? part : part?.sessionId)
      const idx = parts.findIndex(part => idOf(part) === deliveredSid)
      if (idx !== -1) {
        for (let i = parts.length - 1; i > idx && i >= parts.length - 4; i -= 1) {
          add(idOf(parts[i]))
        }
      }
    }
    add(resolveSendTarget(deliveredSid))
    if (ref !== undefined) add(resolveSendTarget(ref))
    const switching = state.switching?.[deliveredSid]
    if (typeof switching?.next === 'string') add(switching.next)

    const resolveOwner = (id) => {
      if (typeof id !== 'string' || id === '') return
      const directBot = rt.botOf?.(id)
      if (directBot !== undefined) { addBotReplacements(directBot); return }
      const chatBotId = rt.chatOwners?.get?.(id)
      if (chatBotId !== undefined) addBotReplacements(rt.botOf?.(chatBotId))
      const directRoom = rt.roomOf?.(id)
      if (directRoom !== undefined) { addRoomReplacements(directRoom); return }
      const past = rt.pastOwners?.get?.(id)
      if (past !== undefined) {
        if (past.roomId !== undefined) addRoomReplacements(rt.roomOf?.(past.roomId))
        else if (past.botId !== undefined) addBotReplacements(rt.botOf?.(past.botId))
      }
      const taskOwner = rt.taskOwners?.get?.(id)
      if (taskOwner !== undefined) {
        if (taskOwner.roomId !== undefined) addRoomReplacements(rt.roomOf?.(taskOwner.roomId))
        else if (taskOwner.botId !== undefined) addBotReplacements(rt.botOf?.(taskOwner.botId))
      }
    }
    resolveOwner(deliveredSid)
    if (ref !== undefined && ref !== deliveredSid) resolveOwner(ref)
    if (switching?.roomId !== undefined) addRoomReplacements(rt.roomOf?.(switching.roomId))
    else if (switching?.botId !== undefined) addBotReplacements(rt.botOf?.(switching.botId))
    return candidates
  }

  const MAX_TIMER_MS = 2_147_483_647
  const activeHandoffWaiters = new Set()
  let disposed = false
  // The fiber may be disposing before this module's own disposer ran.
  const hostStopped = () => disposed || ctx.fiber?.uid === null

  // Resolves how the wait ended: 'settled', 'timeout', 'aborted' or 'disposed'.
  function waitForHandoffSettlement(deliveredSid, requestId, ref, isInFlight, timeoutMs = SEND_CONFIRM_CLAIM_WAIT_MS, signal) {
    return new Promise((resolve) => {
      let settled = false
      let offEvent
      let interval
      let timer
      const finish = (outcome) => {
        if (settled) return
        settled = true
        activeHandoffWaiters.delete(onHostDispose)
        clearTimeout(timer)
        clearInterval(interval)
        signal?.removeEventListener?.('abort', onAbort)
        try { offEvent?.() } catch {}
        resolve(outcome)
      }
      const onHostDispose = () => finish('disposed')
      const onAbort = () => finish('aborted')
      if (hostStopped()) {
        finish('disposed')
        return
      }
      if (signal?.aborted === true) {
        finish('aborted')
        return
      }
      const hasReplacementEvidence = () => {
        for (const candidateSid of replacementSessionsFor(deliveredSid, ref)) {
          if (candidateSid === deliveredSid) continue
          const st = sessionRequestState(candidateSid, requestId)
          if (st.live && st.hasEvidence && (!isSupersededPart(candidateSid) || st.hasUserMessage)) return true
        }
        return false
      }
      const check = () => {
        try {
          if (hostStopped()) finish('disposed')
          else if (hasReplacementEvidence() || !isInFlight()) finish('settled')
        } catch {
          finish('settled')
        }
      }
      if (typeof ctx.on === 'function') {
        // A context that is being disposed refuses new listeners: answer now, before
        // any timer exists.
        try {
          offEvent = ctx.on('session/event', (_evSession, ev) => {
            if (ev?.type === 'user/message' || ev?.type === 'agent/inbox/spliced' || ev?.type === 'turn/end') check()
          })
        } catch {
          finish('disposed')
          return
        }
      }
      activeHandoffWaiters.add(onHostDispose)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      interval = setInterval(check, 25)
      interval.unref?.()
      // Keep the bounded timeout timer ref'd while waiting for an active handoff so
      // in-process callers (and Node 22's test runner) do not exit the event loop early;
      // dispose clears every waiter immediately so host shutdown never hangs.
      const clampedTimeoutMs = Number.isFinite(timeoutMs) ? Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS) : 0
      timer = setTimeout(() => finish('timeout'), clampedTimeoutMs)
      check()
    })
  }

  // Records why the latest check failed. Fields of an earlier check never carry over.
  const setTrace = (trace, fields) => {
    delete trace.errorCode
    delete trace.sessionId
    delete trace.waitedMs
    Object.assign(trace, { checkStage: trace.stage }, fields)
  }

  const PERSISTED_READ_MS = 5000
  // Failures of a part that a retry within the same confirmation cannot change.
  const HARD_CHECK_FAILURES = new Set(['no-flush', 'flush-false', 'flush-threw', 'flush-timeout', 'check-threw', 'persisted-read-threw'])

  // `budget` ({ deadline, signal }) bounds every wait of one confirmation; `trace`
  // collects why the proof failed, for one diagnostics entry.
  async function confirmSendDurable(delivered, fallbackRequestId, ref, { budget, trace = {} } = {}) {
    const confirmedRequestId = typeof delivered?.requestId === 'string' && delivered.requestId !== ''
      ? delivered.requestId
      : fallbackRequestId
    const deliveredSid = typeof delivered?.sessionId === 'string' && delivered.sessionId !== ''
      ? delivered.sessionId
      : undefined
    // Re-check supersession for inbox-only durability flags across async hops
    // (e.g. a real part switch committing between `findAdmittedForSend` and here).
    if (delivered?.durable === true
      && (delivered?.userMessage === true || (deliveredSid !== undefined && !isSupersededPart(deliveredSid)))) {
      return {
        durable: true,
        requestId: confirmedRequestId,
        sessionId: deliveredSid,
        userMessage: delivered?.userMessage === true,
      }
    }
    if (deliveredSid === undefined || typeof rt.confirmSessionFlushed !== 'function') {
      trace.reason ??= deliveredSid === undefined ? 'no-session' : 'no-check'
      return { durable: false, requestId: confirmedRequestId }
    }
    const remaining = () => (budget === undefined ? SEND_CONFIRM_CLAIM_WAIT_MS : Math.max(0, budget.deadline - Date.now()))
    // The caller went away or the host is shutting down: answer now, without
    // further flushes or disk reads.
    const stopped = () => budget?.signal?.aborted === true || hostStopped()
    const unconfirmed = () => ({ durable: false, requestId: confirmedRequestId })
    const halt = () => {
      setTrace(trace, { reason: hostStopped() ? 'disposed' : 'aborted' })
      return unconfirmed()
    }
    // One persisted read, bounded by what is left of the wait and cancelled with it.
    const readSignal = () => {
      const ms = Math.min(PERSISTED_READ_MS, remaining())
      if (stopped() || ms <= 0) return undefined
      const timeout = AbortSignal.timeout(ms)
      return budget?.signal instanceof AbortSignal ? AbortSignal.any([budget.signal, timeout]) : timeout
    }
    let checks = 0
    let replacementHardFailed = false
    const failed = (sid, fields) => {
      setTrace(trace, { ...fields, ...(sid !== undefined ? { sessionId: sid } : {}) })
      if (sid !== undefined && sid !== deliveredSid && HARD_CHECK_FAILURES.has(fields.reason)) replacementHardFailed = true
      return false
    }
    const failedWith = (reason, error, sid) => failed(sid, { reason, ...(error !== undefined ? { errorCode: safeSendConfirmErrorCode(error) } : {}) })

    let confirmedSid
    let confirmedUserMessage = false
    const recordConfirmed = (sid, userMessage) => {
      confirmedSid = sid
      confirmedUserMessage = userMessage === true
      return true
    }
    const durableResult = () => ({
      durable: true,
      requestId: confirmedRequestId,
      sessionId: confirmedSid,
      userMessage: confirmedUserMessage,
    })

    const tryConfirm = async (sid) => {
      if (stopped()) return false
      checks += 1
      const attempt = {}
      try {
        if (await rt.confirmSessionFlushed(sid, confirmedRequestId, {
          claimWaitMs: remaining(),
          signal: budget?.signal,
          trace: attempt,
        }) === true) return true
        return failed(sid, { ...attempt, reason: attempt.reason ?? 'unproven' })
      } catch (error) {
        return failedWith('check-threw', error, sid)
      }
    }

    // `confirmSessionFlushed` re-checks supersession on its own verified inbox-only
    // acks, but it also returns true for evidence shapes it cannot classify (stub
    // sessions without snapshotEvents), and its caller must never ack a retired
    // part whose only proof is a stranded, unconsumed inbox entry: such a part
    // never runs again, so the replacement part is where durability must be shown.
    // A `user/message` on the retired part is different — a turn that started there
    // stays append-only on its transcript and counts as durable history.
    const hasPersistedRoomLedger = (sid, reqId) => {
      if (typeof sid !== 'string' || sid === '' || typeof reqId !== 'string' || reqId.trim() === '') return false
      const roomId = rt.roomOwners?.get?.(sid) ?? rt.pastOwners?.get?.(sid)?.roomId ?? rt.roomOf?.(sid)?.id
      return roomId !== undefined && rt.findRoomLedgerRpc?.(roomId, reqId)?.persisted === true
    }

    const durableEvidenceOnPart = async (sid) => {
      if (hasPersistedRoomLedger(sid, confirmedRequestId)) return recordConfirmed(sid, true)
      const st = sessionRequestState(sid, confirmedRequestId)
      if (!isSupersededPart(sid)) return recordConfirmed(sid, st.hasUserMessage === true)
      if (st.live) return st.hasUserMessage === true ? recordConfirmed(sid, true) : failedWith('superseded', undefined, sid)
      // Rarely the session detaches right after its flush resolved; fall back to one
      // persisted read and fail closed when it cannot be proven to be a started turn.
      const signal = typeof rt.readSessionEvidence === 'function' ? readSignal() : undefined
      if (signal === undefined) return failedWith('superseded', undefined, sid)
      try {
        const read = await rt.readSessionEvidence(sid, signal, { preferPersisted: true })
        if (read?.status !== 'ok' || read.persisted !== true) return failedWith('persisted-unverified', undefined, sid)
        return eventsHaveRequestState(read.events, confirmedRequestId).hasUserMessage === true
          ? recordConfirmed(sid, true)
          : failedWith('superseded', undefined, sid)
      } catch (error) {
        return failedWith('persisted-read-threw', error, sid)
      }
    }

    const confirmPartDurable = async (sid) => {
      if (!await tryConfirm(sid)) return false
      return await durableEvidenceOnPart(sid)
    }

    const confirmLiveCandidate = async (sid) => {
      const st = sessionRequestState(sid, confirmedRequestId)
      if (!st.live || !st.hasEvidence) return false
      if (isSupersededPart(sid) && !st.hasUserMessage) return false
      if (await confirmPartDurable(sid)) return true
      if (stopped() || replacementHardFailed) return false
      // If a part-switch parked the claimed prompt back into this part's inbox while
      // confirmSessionFlushed was waiting for claimed admission, re-confirm once now
      // that it sits in the inbox (still fails closed if flush fails).
      const switchedInPlace = rt.live?.get?.(sid)?.switched === true
        || rt.live?.get?.(sid)?.lastSwitched === true
        || rt.isSwitchingPart?.(sid) === true
      if (switchedInPlace) {
        const after = sessionRequestState(sid, confirmedRequestId)
        if (after.live && after.hasEvidence && (!isSupersededPart(sid) || after.hasUserMessage)) {
          if (await confirmPartDurable(sid)) return true
        }
      }
      return false
    }

    const confirmPersistedCold = async (sid) => {
      if (typeof rt.readSessionEvidence !== 'function') return false
      const signal = readSignal()
      if (signal === undefined) return false
      try {
        const read = await rt.readSessionEvidence(sid, signal, { preferPersisted: true })
        if (read?.status === 'ok' && read.persisted === true) {
          const disk = eventsHaveRequestState(read.events, confirmedRequestId)
          const hasTranscript = disk.hasUserMessage
          const hasLivePartEvidence = (disk.hasPendingInbox || (isRoomSession(sid) && disk.hasCompletedRoomClaim)) && !isSupersededPart(sid)
          if (hasTranscript || hasLivePartEvidence) {
            rt.noteAdmittedRpc?.(sid, confirmedRequestId, { durable: true, userMessage: hasTranscript })
            return recordConfirmed(sid, hasTranscript)
          }
          return false
        }
        if (read?.status !== 'ok' && read?.status !== 'not_found') return false
        if (stopped()) return false
        // Either `readSessionEvidence` switched to live (or an unverified reader) while
        // awaiting persistence I/O, or the session attached right as `stat` saw not_found.
        // Never treat an unverified/live read as disk evidence: prove durability via
        // `confirmLiveCandidate(sid)` if live, or do one persisted re-check if it
        // already detached cleanly.
        const after = sessionRequestState(sid, confirmedRequestId)
        if (after.live) {
          return await confirmLiveCandidate(sid)
        }
        if (read?.status === 'ok') {
          const again = readSignal()
          if (again === undefined) return false
          const recheck = await rt.readSessionEvidence(sid, again, { preferPersisted: true })
          if (recheck?.status === 'ok' && recheck.persisted === true) {
            const disk = eventsHaveRequestState(recheck.events, confirmedRequestId)
            const hasTranscript = disk.hasUserMessage
            const hasLivePartEvidence = (disk.hasPendingInbox || (isRoomSession(sid) && disk.hasCompletedRoomClaim)) && !isSupersededPart(sid)
            if (hasTranscript || hasLivePartEvidence) {
              rt.noteAdmittedRpc?.(sid, confirmedRequestId, { durable: true, userMessage: hasTranscript })
              return recordConfirmed(sid, hasTranscript)
            }
          }
        }
        return false
      } catch (error) {
        return failedWith('persisted-read-threw', error, sid)
      }
    }

    // 1. Primary path: confirm the exact session that accepted the prompt, unless it is
    // already a superseded past part without a logged user/message (whose pre-step will
    // forward the prompt onto its replacement part).
    trace.stage = 'primary'
    if (stopped()) return halt()
    const initialDeliveredState = sessionRequestState(deliveredSid, confirmedRequestId)
    if (!isSupersededPart(deliveredSid) || initialDeliveredState.hasUserMessage) {
      if (await confirmPartDurable(deliveredSid)) {
        return durableResult()
      }
      if (stopped()) return halt()
      if (remaining() <= 0) return unconfirmed()
      const switchedInPlace = rt.live?.get?.(deliveredSid)?.switched === true
        || rt.live?.get?.(deliveredSid)?.lastSwitched === true
        || rt.isSwitchingPart?.(deliveredSid) === true
      if (switchedInPlace) {
        const after = sessionRequestState(deliveredSid, confirmedRequestId)
        if (after.live && after.hasEvidence && (!isSupersededPart(deliveredSid) || after.hasUserMessage)) {
          if (await confirmPartDurable(deliveredSid)) {
            return durableResult()
          }
          if (stopped()) return halt()
          if (remaining() <= 0) return unconfirmed()
        }
      }
      if (!sessionRequestState(deliveredSid, confirmedRequestId).live && await confirmPersistedCold(deliveredSid)) {
        return durableResult()
      }
    } else {
      // A retired part hands what it holds on: the proof belongs on the replacement.
      setTrace(trace, { reason: 'superseded', sessionId: deliveredSid })
      if (!initialDeliveredState.live && await confirmPersistedCold(deliveredSid)) {
        return durableResult()
      }
    }
    if (stopped()) return halt()
    if (remaining() <= 0) return unconfirmed()

    // 2. Part-switch / foreground handoff fallback: confirm only a replacement part of the
    // same Bot or Room that actually holds evidence of confirmedRequestId.
    const tryConfirmReplacements = async () => {
      for (let hop = 0; hop < 4; hop += 1) {
        const candidates = replacementSessionsFor(deliveredSid, ref)
        let sawHandoffProgress = false
        for (const candidateSid of candidates) {
          if (stopped() || replacementHardFailed || remaining() <= 0) return false
          if (candidateSid === deliveredSid) continue
          const st = sessionRequestState(candidateSid, confirmedRequestId)
          if (st.live) {
            if (!st.hasEvidence) continue
            if (isSupersededPart(candidateSid) && !st.hasUserMessage) {
              sawHandoffProgress = true
              continue
            }
            if (await confirmLiveCandidate(candidateSid)) return true
            if (isSupersededPart(candidateSid) || rt.isSwitchingPart?.(candidateSid) === true) {
              sawHandoffProgress = true
            }
            continue
          }
          const wasSuperseded = isSupersededPart(candidateSid)
          if (await confirmPersistedCold(candidateSid)) return true
          if ((!wasSuperseded && isSupersededPart(candidateSid))
            || rt.isSwitchingPart?.(candidateSid) === true
            || (sessionRequestState(candidateSid, confirmedRequestId).live && isSupersededPart(candidateSid))) {
            sawHandoffProgress = true
          }
        }
        if (!sawHandoffProgress) break
      }
      return false
    }

    trace.stage = 'replacement'
    if (await tryConfirmReplacements()) {
      return durableResult()
    }
    if (stopped()) return halt()
    if (remaining() <= 0) return unconfirmed()

    // 3. DS Bot is still moving the request: wait for that work to place it on a part,
    // then confirm there. Chained switches each take one hop.
    const agentRunning = sid => ctx.get?.('agents')?.get?.(sid)?.status === 'running'
    // Work that ends by placing the request on a part: a part switch that is running,
    // or a retired part's own step handing on what it claimed. A retired part that
    // only holds it while idle waits for a retry timer instead, and waiting on that
    // would only delay the honest answer.
    const movingFrom = (sid, isDelivered) => {
      const st = sessionRequestState(sid, confirmedRequestId)
      if (st.hasUserMessage) return false
      const superseded = isSupersededPart(sid)
      if (rt.isSwitchingPart?.(sid) === true) {
        return isDelivered ? (!st.hasEvidence || superseded) : (st.hasEvidence && superseded)
      }
      if (!superseded || !st.live) return false
      return st.hasClaimed || (st.hasPendingInbox && agentRunning(sid))
    }
    const handoffInFlight = () => {
      if (movingFrom(deliveredSid, true)) return true
      for (const sid of replacementSessionsFor(deliveredSid, ref)) {
        if (sid !== deliveredSid && movingFrom(sid, false)) return true
      }
      return false
    }

    // A replacement that failed for good is the answer: waiting again cannot change it.
    for (let hop = 0; hop < 4 && remaining() > 0 && !replacementHardFailed && handoffInFlight(); hop += 1) {
      trace.stage = 'handoff'
      trace.hops = hop + 1
      const checksBefore = checks
      const outcome = await waitForHandoffSettlement(deliveredSid, confirmedRequestId, ref, handoffInFlight, remaining(), budget?.signal)
      if (stopped()) return halt()
      if (outcome === 'timeout' || remaining() <= 0) {
        if (handoffInFlight() || trace.reason === undefined) setTrace(trace, { reason: 'handoff-timeout' })
        break
      }
      if (await tryConfirmReplacements()) {
        return durableResult()
      }
      if (stopped()) return halt()
      if (remaining() <= 0) break
      if (!isSupersededPart(deliveredSid) && await confirmLiveCandidate(deliveredSid)) {
        return durableResult()
      }
      if (stopped()) return halt()
      if (remaining() <= 0) break
      // The move ended without placing the request on any part.
      if (checks === checksBefore && !handoffInFlight()) setTrace(trace, { reason: 'not-forwarded' })
    }
    if (handoffInFlight()) trace.handoffInFlight = true

    return unconfirmed()
  }

  function unconfirmedSendFailure(confirmed, callerRequestId) {
    if (confirmed?.turnError !== undefined) {
      return fail(
        confirmed.turnError.message || 'Turn failed before saving message',
        'bot/error',
        confirmed.turnError.code ? { turnErrorCode: confirmed.turnError.code } : {},
      )
    }
    const callerId = typeof callerRequestId === 'string' && callerRequestId.trim() !== ''
      ? callerRequestId.trim()
      : (typeof confirmed?.requestId === 'string' && confirmed.requestId.trim() !== '' ? confirmed.requestId.trim() : undefined)
    return fail('The message could not be confirmed saved to disk. Retry with the same requestId.', 'bot/unavailable', { requestId: callerId })
  }

  // Synchronous zero-await check called right before returning HTTP `ok(true)` so a
  // part switch committing on the microtask hop after `confirmSendForHttp` resolves
  // can never turn a retired inbox-only proof into a false 200 ack.
  function isConfirmedDurableNow(confirmed) {
    if (confirmed?.durable !== true) return false
    if (confirmed.userMessage === true) return true
    if (typeof confirmed.sessionId !== 'string' || confirmed.sessionId === '') return false
    const roomId = rt.roomOwners?.get?.(confirmed.sessionId)
      ?? rt.pastOwners?.get?.(confirmed.sessionId)?.roomId
      ?? rt.roomOf?.(confirmed.sessionId)?.id
    if (roomId !== undefined && typeof confirmed.requestId === 'string' && confirmed.requestId.trim() !== '') {
      if (rt.findRoomLedgerRpc?.(roomId, confirmed.requestId)?.persisted === true) return true
    }
    if (!isSupersededPart(confirmed.sessionId)) return true
    return sessionRequestState(confirmed.sessionId, confirmed.requestId).hasUserMessage === true
  }

  // How long one send may wait for its proof. A send from the phone must answer
  // before the phone link gives up on the call.
  const sendConfirmLimitMs = (remote) => {
    const override = Number(rt.sendConfirmWaitMs)
    const limit = Number.isFinite(override) && override > 0 && override <= MAX_TIMER_MS ? override : SEND_CONFIRM_WAIT_MS
    return remote ? Math.min(limit, SEND_CONFIRM_REMOTE_WAIT_MS) : limit
  }

  // Final guard around `confirmSendDurable`: if a part switch retired the inbox-only
  // confirmed part on the microtask hop between resolution and return, re-verify once
  // against the replacement part (and fail closed if still superseded).
  async function confirmSendForHttp(delivered, fallbackRequestId, ref, signal, { remote = false } = {}) {
    const limitMs = sendConfirmLimitMs(remote === true)
    const startedAt = Date.now()
    const budget = { deadline: startedAt + limitMs, signal, limitMs }
    const trace = {}
    let confirmed = await confirmSendDurable(delivered, fallbackRequestId, ref, { budget, trace })
    if (confirmed.durable === true && !isConfirmedDurableNow(confirmed)) {
      setTrace(trace, { reason: 'superseded-after-check', checkStage: 'final' })
      confirmed = await confirmSendDurable({ ...delivered, durable: false }, fallbackRequestId, ref, { budget, trace })
    }
    if (confirmed.durable === true && !isConfirmedDurableNow(confirmed)) {
      setTrace(trace, { reason: 'superseded-after-check', checkStage: 'final' })
      confirmed = { durable: false, requestId: confirmed.requestId }
    }
    if (confirmed.durable !== true) {
      const deliveredSid = typeof delivered?.sessionId === 'string' && delivered.sessionId !== ''
        ? delivered.sessionId
        : undefined
      const checkSid = typeof trace.sessionId === 'string' && trace.sessionId !== ''
        ? trace.sessionId
        : deliveredSid
      if (checkSid !== undefined
        && (trace.reason === 'claim-ended' || trace.reason === 'no-evidence')
        && !isSupersededPart(checkSid)
        && rt.isSwitchingPart?.(checkSid) !== true
        && rt.chatOwners?.has?.(checkSid) === true) {
        const burned = await rt.inspectBurnedPrompt?.(checkSid, confirmed.requestId)
        if (burned?.burned === true && burned.turnError !== undefined) {
          confirmed = { ...confirmed, turnError: burned.turnError }
        }
      }
      noteUnconfirmedSend(delivered, confirmed.requestId, trace, { startedAt, budget })
    }
    return confirmed
  }

  // One diagnostics entry for each send that could not be proven saved: which check
  // failed and what state the receiving part was in. Never the message or its requestId.
  function noteUnconfirmedSend(delivered, requestId, trace, { startedAt, budget }) {
    try {
      const deliveredSid = typeof delivered?.sessionId === 'string' && delivered.sessionId !== '' ? delivered.sessionId : undefined
      const st = sessionRequestState(deliveredSid, requestId)
      const yes = value => (value === true ? 'yes' : 'no')
      const fields = [
        `reason=${trace.reason ?? 'unknown'}`,
        `stage=${trace.checkStage ?? trace.stage ?? 'none'}`,
        ...(trace.errorCode !== undefined ? [`error=${safeSendConfirmErrorCode(trace.errorCode)}`] : []),
        ...(trace.stage !== undefined && trace.checkStage !== undefined && trace.stage !== trace.checkStage ? [`reached=${trace.stage}`] : []),
        ...(trace.sessionId !== undefined && trace.sessionId !== deliveredSid ? ['checked=replacement'] : []),
        `superseded=${yes(deliveredSid !== undefined && isSupersededPart(deliveredSid))}`,
        `switching=${yes(deliveredSid !== undefined && rt.isSwitchingPart?.(deliveredSid) === true)}`,
        `live=${yes(st.live)}`,
        `pending=${yes(st.hasPendingInbox)}`,
        `claimed=${yes(st.hasClaimed)}`,
        ...(trace.hops !== undefined ? [`hops=${trace.hops}`] : []),
        ...(trace.handoffInFlight === true ? ['handoff=in-flight'] : []),
        ...(budget.signal?.aborted === true ? ['aborted=yes'] : []),
        `waited=${Date.now() - startedAt}ms`,
        `limit=${budget.limitMs}ms`,
      ]
      const text = `send not confirmed saved (${fields.join(', ')})`
      ctx.logger?.warn?.('ds-bot: %s on %s', text, deliveredSid ?? 'no session')
      rt.noteFailure?.({ level: 'warn', source: 'host', code: 'SEND_UNCONFIRMED', text, sessionId: deliveredSid })
    } catch {}
  }

  async function sendUser(request) {
    const { sessionId: ref, content, files = [] } = request
    const requestId = request.requestId ?? randomUUID()
    const resolveTarget = () => resolveSendTarget(ref)
    const sessionId = resolveTarget()
    if (isExternalSessionRef(ref) || isExternalSessionRef(sessionId)) {
      throw Object.assign(new Error('External sessions cannot receive direct user prompts.'), { code: 'bot/refused' })
    }
    if (rt.isolatedHost && !ownsBotJournal(rt, sessionId)) throw Object.assign(new Error('Unknown Bot session'), { code: 'bot/refused' })
    // A foreground switch can archive and dispose the selected Agent during
    // capability setup. Keep it alive through prompt admission so parts.js
    // can hand the text to this Bot's successor through the normal pre-step.
    const admit = () => admitUser(request, sessionId, requestId, undefined, resolveTarget)
    if (rt.withSessionLease && typeof ref === 'string' && rt.chatOwners?.get(sessionId) === ref && rt.botOf?.(ref)?.id === ref
      && Array.isArray(files) && files.length === 0 && Array.isArray(content) && content.every(block => block?.type === 'text')) {
      return rt.withSessionLease(sessionId, admit)
    }
    return admit()
  }

  async function admitUser(request, sessionId, requestId, beforeGroupPrompt, resolveTarget) {
    const { sessionId: ref, content, files = [], callerSupplied = request.requestId !== undefined, freshAttempt = false, mode = 'queue', ownerComposer = false, checkFileDispatch, beforePrompt, dispatchSignal, fileReceipts } = request
    const reconcileCommittedRoomRetry = async (sid, { skipColdRecovery = false } = {}) => {
      if (typeof sid !== 'string' || sid === '') return
      const roomId = rt.roomOwners?.get?.(sid) ?? rt.pastOwners?.get?.(sid)?.roomId ?? rt.roomOf?.(sid)?.id
      if (roomId === undefined) return
      const liveRoomAgent = ctx.get?.('agents')?.get?.(sid)
      if (liveRoomAgent !== undefined) rt.pruneCommittedRoomInbox?.(roomId, liveRoomAgent)
      else if (skipColdRecovery) return
      await rt.recoverPendingRoomLedgerDispatches?.(roomId, liveRoomAgent)
    }
    const admittedBefore = await rt.findAdmittedForSend?.({ ref, sessionId, requestId, callerSupplied, freshAttempt })
    if (admittedBefore?.admitted === true) {
      await reconcileCommittedRoomRetry(admittedBefore.sessionId ?? sessionId)
      return {
        sessionId: admittedBefore.sessionId,
        requestId: admittedBefore.requestId ?? requestId,
        alreadyAdmitted: true,
        durable: admittedBefore.durable === true,
        userMessage: admittedBefore.userMessage === true,
      }
    }
    let blocks = content
    const hasFiles = Array.isArray(files) && files.length > 0
    if (hasFiles) {
      const uploads = ctx.get?.('fileUploads')
      if (typeof uploads?.uploadStream !== 'function') {
        throw Object.assign(new Error('File uploads are not available on this host'), { code: 'bot/refused' })
      }
      blocks = Array.isArray(content) ? [...content] : []
      for (const file of files) {
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        if (typeof file.receiptId === 'string' && file.receiptId !== '' && file.targetSessionId === sessionId) {
          blocks.splice(file.contentIndex ?? blocks.length, 0, { type: 'file', receiptId: file.receiptId })
          continue
        }
        const cached = fileReceipts?.get(file.id)
        if (cached?.sessionId === sessionId) {
          blocks.splice(file.contentIndex ?? blocks.length, 0, { type: 'file', receiptId: cached.receiptId })
          continue
        }
        if (file.load === undefined && file.bytes === undefined && file.stream === undefined) {
          throw Object.assign(new Error('A file did not arrive. Send it again.'), { code: 'bot/stale' })
        }
        const timeout = AbortSignal.timeout(60_000)
        const signal = dispatchSignal ? AbortSignal.any([dispatchSignal, timeout]) : timeout
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        signal.throwIfAborted()
        const dataStream = file.stream !== undefined
          ? file.stream(signal)
          : (async function* () {
              const bytes = file.load !== undefined ? await file.load(signal) : file.bytes
              if (checkFileDispatch !== undefined) await checkFileDispatch()
              signal.throwIfAborted()
              yield bytes
            })()
        let receipt
        try {
          receipt = await uploads.uploadStream({
            sessionId,
            name: sanitizeFileName(file.name) || 'upload.bin',
            data: dataStream,
            signal,
          })
        } catch (err) {
          dataStream?.destroy?.()
          throw err
        }
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        fileReceipts?.set(file.id, { sessionId, receiptId: receipt.receiptId })
        blocks.splice(file.contentIndex ?? blocks.length, 0, { type: 'file', receiptId: receipt.receiptId })
      }
    }
    await rt.ensureCapabilities(sessionId)
    // DSH's SessionCommandController.hasPromptRequest permanently deduplicates historical
    // inbox insertions even after a pre-user/message failure kills the claim; mint a fresh
    // internal rpcId once `findAdmittedForSend` proved the prior attempt is dead.
    // Room sessions keep the caller's requestId: stop/cancel tombstones and same-ID
    // retries must stay DSH no-ops (or bot/unavailable), never a fresh prompt.
    const canReissueBurned = callerSupplied
      && rt.chatOwners.has(sessionId)
      && !requestId.startsWith('im:')
      && !requestId.startsWith('api:')
    const issuePrompt = async () => {
    // resumeBot may have delivered this prompt while capabilities were loading.
    if (canReissueBurned) {
      const admittedAgain = await rt.findAdmittedForSend?.({ ref, sessionId, requestId, callerSupplied })
      if (admittedAgain?.admitted === true) {
        await reconcileCommittedRoomRetry(admittedAgain.sessionId ?? sessionId)
        return {
          sessionId: admittedAgain.sessionId,
          requestId: admittedAgain.requestId ?? requestId,
          alreadyAdmitted: true,
          durable: admittedAgain.durable === true,
          userMessage: admittedAgain.userMessage === true,
        }
      }
    }
    const burnedBefore = canReissueBurned
      ? await rt.inspectBurnedPrompt?.(sessionId, requestId, { checkCold: true })
      : undefined
    const promptRequestId = burnedBefore?.burned === true ? randomUUID() : requestId
    // Never inject user `mode: 'steer'` into a running hidden peer delegation turn:
    // degrade cleanly to `'queue'` so foreground user input stays in the user's turn.
    const ownerBotId = rt.chatOwners.get(sessionId)
    const liveEntry = ownerBotId !== undefined ? rt.live?.get(sessionId) : undefined
    const activeInfo = liveEntry?.info ?? liveEntry?.pending ?? liveEntry?.claimed?.find(item => item?.silent !== true)
    const hiddenPeerTurn = ownerBotId !== undefined && rt.isHiddenBotWorkTurn?.(ownerBotId, activeInfo) === true
    const promptMode = mode === 'steer' && !hiddenPeerTurn ? 'steer' : 'queue'
    // Linked clients choose their own idempotency key; it must not claim another channel's ID.
    const registerOwner = ownerComposer && !promptRequestId.startsWith('im:') && !promptRequestId.startsWith('api:')
    if (registerOwner) {
      const pending = ownerPrompts.get(sessionId) ?? new Set()
      pending.add(promptRequestId)
      ownerPrompts.set(sessionId, pending)
    }
    let accepted = false
    try {
      const sendPrompt = async (modeToUse) => {
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        if (checkFileDispatch !== undefined && hasFiles && sessionId !== resolveTarget()) {
          throw Object.assign(new Error('The destination chat changed while staging attachments. Retry with a new Idempotency-Key.'), {
            status: 409, code: 'api/attachment-target-changed',
          })
        }
        try {
          if (beforeGroupPrompt?.(sessionId) === false) return false
          // When the room agent is cold, `sessionController.prompt` immediately loads it and
          // serially awaits `agent/created` recovery against the in-memory session; skip the
          // redundant cold disk pre-read here so large historical rooms never double-read on send.
          await reconcileCommittedRoomRetry(sessionId, { skipColdRecovery: true })
          if (isExternalSessionRef(sessionId)) {
            throw Object.assign(new Error('External sessions cannot receive direct user prompts.'), { code: 'bot/refused' })
          }
          beforePrompt?.()
          await ctx.sessionController.prompt({
            requestId: promptRequestId,
            sessionId,
            mode: modeToUse,
            content: blocks,
          }, AbortSignal.timeout(30_000))
          return true
        } catch (error) {
          if (rt.isCorruptSessionError?.(error)) {
            throw await rt.decorateCorruptSessionError(sessionId, error)
          }
          throw error
        }
      }
      try {
        if (!await sendPrompt(promptMode)) return { sessionId, requestId: promptRequestId, deferred: true }
      } catch (error) {
        if (promptMode !== 'steer' || error?.code !== 'session/steer-unavailable') throw error
        if (!await sendPrompt('queue')) return { sessionId, requestId: promptRequestId, deferred: true }
      }
      rt.clearCorruptSession?.(sessionId)
      accepted = true
      if (promptRequestId !== requestId) rt.noteReissuedPrompt?.(sessionId, requestId, promptRequestId)
      rt.clearLostUserPrompt?.(sessionId, { unlessRpcId: promptRequestId })
      rt.noteSendPrompted?.(sessionId, promptRequestId)
      return { sessionId, requestId: promptRequestId, alreadyAdmitted: false, durable: false }
    } finally {
      if (registerOwner && !accepted) forgetOwnerPrompt(sessionId, promptRequestId)
    }
    }
    if (canReissueBurned && typeof rt.withLostPromptRecovery === 'function') {
      return rt.withLostPromptRecovery(sessionId, issuePrompt)
    }
    return issuePrompt()
  }

  // The user's answer to an ask_user card, from the web or an IM chat. A Bot id or an
  // earlier part of its own chat means the current one.
  async function answerQuestion(sessionRef, questionId, answer, requestId) {
    const sessionId = ownThreadTarget(sessionRef) ?? sessionRef
    const question = rt.own(state.questions, sessionId)
    if (question === undefined || question.id !== questionId) throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
    const reply = questionReply(question, answer)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    const coordinationSource = userQuestionReplySource({ sessionId, kind: 'question', cardId: questionId, callId: question.callId })
    // Claim the question before queueing so a second answer is refused.
    delete state.questions[sessionId]
    try {
      const content = [{ type: 'text', text: reply.text }]
      const source = { ...reply.source, ...coordinationSource, ...(requestId === undefined ? {} : { rpcId: requestId }) }
      if (coordinationSource.coordDirectContinuation === true && typeof rt.sendDirectContinuation === 'function') {
        await rt.sendDirectContinuation({
          sessionId,
          workId: coordinationSource.coordWorkId,
          coordWaitTarget: coordinationSource.coordWaitTarget,
          idempotencyKey: coordinationSource.idempotencyKey,
          content,
          source,
        })
      } else {
        await rt.ensureCapabilities(sessionId)
        const agent = await rt.resolveAgent(sessionId)
        agent.followup(createUserMessage({ content, source }))
        await ctx.sessions.flush(agent.session)
      }
    } catch (error) {
      state.questions[sessionId] ??= question
      throw error
    }
    resolveUserQuestionWait({
      sessionId,
      kind: 'question',
      cardId: questionId,
      callId: question.callId,
      status: 'resolved',
      resolution: { answer },
    })
    await rt.save()
    return true
  }

  async function answerView(sessionRef, viewId, action, values, requestId) {
    const sessionId = ownThreadTarget(sessionRef) ?? sessionRef
    const pending = rt.own(state.views, sessionId)
    if (pending === undefined || pending.id !== viewId) throw Object.assign(new Error('This view is no longer open'), { code: 'bot/stale' })
    const checked = validateViewAnswer(pending.view, action, values)
    if (checked.error !== undefined) throw Object.assign(new Error(checked.error), { code: 'bot/invalid' })
    const reply = viewReply(pending, action, values)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    const coordinationSource = userQuestionReplySource({ sessionId, kind: 'view', cardId: viewId, callId: pending.callId })
    // Claim the view before queueing so a second answer is refused.
    delete state.views[sessionId]
    try {
      await rt.ensureCapabilities(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      const content = [{ type: 'text', text: reply.text }]
      const source = { ...reply.source, ...coordinationSource, ...(requestId === undefined ? {} : { rpcId: requestId }) }
      if (coordinationSource.coordDirectContinuation === true && typeof rt.sendDirectContinuation === 'function') {
        await rt.sendDirectContinuation({
          sessionId,
          workId: coordinationSource.coordWorkId,
          coordWaitTarget: coordinationSource.coordWaitTarget,
          idempotencyKey: coordinationSource.idempotencyKey,
          content,
          source,
        })
      } else {
        agent.followup(createUserMessage({ content, source }))
        await ctx.sessions.flush(agent.session)
      }
    } catch (error) {
      state.views[sessionId] ??= pending
      throw error
    }
    resolveUserQuestionWait({
      sessionId,
      kind: 'view',
      cardId: viewId,
      callId: pending.callId,
      status: 'resolved',
      resolution: { action, ...(values !== undefined ? { values } : {}) },
    })
    await rt.save()
    return true
  }

  // Caller-supplied requestIds must not overlap: two retries of a burned DM
  // key can both observe admitted:false before either records the reissue alias.
  const inFlightCallerSends = new Map()
  async function sendUserSerialized(args) {
    const requestId = args?.requestId
    const callerSupplied = args?.callerSupplied ?? requestId !== undefined
    if (callerSupplied !== true || typeof requestId !== 'string' || requestId === '') {
      return sendUser(args)
    }
    const sessionId = resolveSendTarget(args.sessionId)
    const owner = rt.chatOwners?.get?.(sessionId) ?? rt.roomOwners?.get?.(sessionId) ?? sessionId
    const key = `${owner}\0${requestId}`
    const previous = inFlightCallerSends.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(() => sendUser(args))
    inFlightCallerSends.set(key, run)
    try {
      return await run
    } finally {
      if (inFlightCallerSends.get(key) === run) inFlightCallerSends.delete(key)
    }
  }

  Object.assign(rt, { sendUser: sendUserSerialized, answerQuestion, answerView, resolveUserQuestionWait })

  async function handleBinaryUpload(request) {
    const jsonRes = (payload, status = 200) => new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
    try {
      const readOnlyReason = rt.readOnly?.()
      if (readOnlyReason !== undefined) {
        return jsonRes(fail(readOnlyReason, 'bot/read-only'), 200)
      }
      const kind = String(request.headers.get('x-upload-kind') ?? 'file').trim().toLowerCase()
      const uploadTarget = String(request.headers.get('x-upload-target') ?? '').trim().toLowerCase()
      const name = decodeHeaderFileName(request.headers.get('x-file-name') ?? '')
      const rawMediaType = String(request.headers.get('x-media-type') ?? request.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase()
      const rawSessionId = String(request.headers.get('x-session-id') ?? '').trim()

      if (kind === 'image') {
        if (!STAGED_TYPES.has(rawMediaType)) {
          return jsonRes(fail('This is not a photo DK Bots can send', 'bot/invalid'), 200)
        }
        const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
        const maxBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
          ? Math.min(hostImageMax, STAGED_FILE_MAX)
          : STAGED_FILE_MAX
        const read = await readBoundedBytes(request.body, maxBytes, request.signal)
        if (read.tooLarge) {
          const label = maxBytes >= 1024 * 1024
            ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`
            : `${Math.max(1, Math.round(maxBytes / 1024))} KB`
          return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
        }
        if (!read.bytes || read.bytes.length === 0) {
          return jsonRes(fail('This is not a photo DK Bots can send', 'bot/invalid'), 200)
        }
        const data = read.bytes.toString('base64')
        const now = Date.now()
        const byteLength = data.length
        pruneStaged(staged, byteLength, now)
        const id = randomUUID()
        staged.set(id, { mediaType: rawMediaType, data, byteLength, ...(name ? { name } : {}), at: now, ownerId: 'local' })
        return jsonRes(ok({ id }), 200)
      }

      const isExternalTarget = uploadTarget === 'external'
      const uploads = ctx.get?.('fileUploads')
      if (isExternalTarget ? !hasExternalFileStorage() : typeof uploads?.uploadStream !== 'function') {
        return jsonRes(fail('File uploads are not available on this host', 'bot/refused'), 200)
      }
      if (name === '') {
        return jsonRes(fail('This is not a file DK Bots can send', 'bot/invalid'), 200)
      }
      const declaredLength = Number(request.headers.get('content-length') ?? '')
      if (Number.isFinite(declaredLength) && declaredLength > UPLOAD_FILE_MAX) {
        const label = `${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB`
        return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
      }

      if (isExternalTarget) {
        if (Number.isFinite(declaredLength) && declaredLength > 0 && !ensureDiskQuota(declaredLength, Date.now())) {
          return jsonRes(fail('Too many uploads in progress. Try again shortly.', 'bot/refused'), 200)
        }
        const dir = await ensureExtUploadDir()
        const tempPath = join(dir, `${randomUUID()}.bin`)
        const ws = createWriteStream(tempPath, { mode: 0o600 })
        let streamErr = null
        ws.on('error', (err) => { streamErr = err })
        const waitWriteEvent = (eventName) => new Promise((resolve, reject) => {
          const cleanup = () => {
            ws.off(eventName, onDone)
            ws.off('error', onError)
            ws.off('close', onClose)
            request.signal?.removeEventListener?.('abort', onAbort)
          }
          const onDone = () => { cleanup(); resolve() }
          const onError = (err) => { cleanup(); reject(err) }
          const onClose = () => {
            cleanup()
            if (eventName === 'finish' && ws.writableFinished) resolve()
            else reject(streamErr ?? new Error('Upload stream closed unexpectedly'))
          }
          const onAbort = () => {
            cleanup()
            reject(request.signal.reason ?? Object.assign(new Error('Upload aborted'), { name: 'AbortError' }))
          }
          if (streamErr) { reject(streamErr); return }
          if (request.signal?.aborted) { onAbort(); return }
          ws.once(eventName, onDone)
          ws.once('error', onError)
          ws.once('close', onClose)
          request.signal?.addEventListener?.('abort', onAbort, { once: true })
        })
        let totalBytes = 0
        let reservedBytes = 0
        let tooLarge = false
        let quotaExceeded = false
        try {
          if (request.body) {
            const reader = request.body.getReader()
            try {
              for (;;) {
                request.signal?.throwIfAborted?.()
                if (streamErr) throw streamErr
                const { value, done } = await reader.read()
                if (done) break
                if (!value || value.byteLength === 0) continue
                totalBytes += value.byteLength
                if (totalBytes > UPLOAD_FILE_MAX) {
                  tooLarge = true
                  await reader.cancel().catch(() => {})
                  break
                }
                if (!ensureDiskQuota(value.byteLength, Date.now())) {
                  quotaExceeded = true
                  await reader.cancel().catch(() => {})
                  break
                }
                reservedBytes += value.byteLength
                extInFlightBytes += value.byteLength
                if (streamErr) throw streamErr
                if (!ws.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
                  await waitWriteEvent('drain')
                }
              }
            } finally {
              try { reader.releaseLock() } catch { /* already released */ }
            }
          }
          if (tooLarge || quotaExceeded) {
            ws.destroy()
            void unlink(tempPath).catch(() => {})
            if (tooLarge) {
              const label = `${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB`
              return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
            }
            return jsonRes(fail('Too many uploads in progress. Try again shortly.', 'bot/refused'), 200)
          }
          if (streamErr) throw streamErr
          const finished = waitWriteEvent('finish')
          ws.end()
          await finished
          const now = Date.now()
          pruneStaged(stagedFiles, 0, now)
          const id = randomUUID()
          stagedFiles.set(id, {
            name,
            path: tempPath,
            byteLength: totalBytes,
            fileSize: totalBytes,
            ...(rawMediaType ? { mediaType: rawMediaType } : {}),
            at: now,
            ownerId: 'local',
            dispose: () => { void unlink(tempPath).catch(() => {}) },
          })
          return jsonRes(ok({ id }), 200)
        } catch (error) {
          ws.destroy()
          void unlink(tempPath).catch(() => {})
          throw error
        } finally {
          extInFlightBytes = Math.max(0, extInFlightBytes - reservedBytes)
        }
      }

      let targetSessionId = null
      if (rawSessionId !== '' && /^[\w-]{1,128}$/.test(rawSessionId)) {
        await rt.load()
        const past = rt.pastOwners.get(rawSessionId)
        const room = rt.roomOf(rawSessionId) ?? (past?.roomId !== undefined ? rt.roomOf(past.roomId) : undefined)
        const resolved = ownThreadTarget(rawSessionId, past) ?? (room !== undefined ? rt.sessionOfRoom(room) : rawSessionId)
        const isOwned = rt.isolatedHost ? ownsBotJournal(rt, resolved) : rt.selfOf?.(resolved) !== undefined
          || rt.chatOwners?.has?.(resolved) === true
          || rt.roomOf?.(resolved) !== undefined
          || rt.botOf?.(resolved) !== undefined
        if (isOwned) targetSessionId = resolved
      }

      if (targetSessionId !== null && request.body) {
        let totalBytes = 0
        let tooLarge = false
        const reader = request.body.getReader()
        async function* streamChunks() {
          try {
            for (;;) {
              request.signal?.throwIfAborted?.()
              const { value, done } = await reader.read()
              if (done) break
              if (!value || value.byteLength === 0) continue
              totalBytes += value.byteLength
              if (totalBytes > UPLOAD_FILE_MAX) {
                tooLarge = true
                await reader.cancel().catch(() => {})
                throw Object.assign(new Error(`This file is too large to send (max ${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB)`), { code: 'bot/refused' })
              }
              yield value
            }
          } finally {
            try { reader.releaseLock() } catch { /* already released */ }
          }
        }
        try {
          const receipt = await uploads.uploadStream({
            sessionId: targetSessionId,
            name,
            data: streamChunks(),
            signal: request.signal ?? AbortSignal.timeout(120_000),
          })
          const now = Date.now()
          pruneStaged(stagedFiles, 0, now)
          const id = randomUUID()
          stagedFiles.set(id, { name, receiptId: receipt.receiptId, targetSessionId, byteLength: 0, fileSize: totalBytes, at: now, ownerId: 'local' })
          return jsonRes(ok({ id }), 200)
        } catch (error) {
          if (tooLarge || error?.code === 'bot/refused') {
            return jsonRes(fail(error?.message || 'This file is too large to send', 'bot/refused'), 200)
          }
          throw error
        }
      }

      const read = await readBoundedBytes(request.body, UPLOAD_FILE_MAX, request.signal)
      if (read.tooLarge) {
        const label = `${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB`
        return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
      }
      const now = Date.now()
      pruneStaged(stagedFiles, read.bytes.length, now)
      const id = randomUUID()
      stagedFiles.set(id, { name, bytes: read.bytes, byteLength: read.bytes.length, at: now, ownerId: 'local' })
      return jsonRes(ok({ id }), 200)
    } catch (error) {
      if (request.signal?.aborted) return jsonRes(fail('Upload aborted', 'bot/aborted'), 200)
      return jsonRes(fail(error?.message || 'Upload failed', errorCode(error)), 200)
    }
  }

  // An exact Fetch route on the shared /api channel; the browser authenticates with its session cookie.
  ctx.effect(() => {
    const timer = setInterval(() => stagedUploads.sweep(Date.now()), STAGED_SWEEP_MS)
    timer.unref?.()
    const stopUploadRoute = ctx.connection.fetch.register({
      path: `${ROUTE}/upload`,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: handleBinaryUpload,
    })
    const stopRoute = ctx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body
        try { body = await request.json() } catch { body = {} }
        let requestOrigin
        try { requestOrigin = new URL(request.url).origin } catch { requestOrigin = undefined }
        const endpoint = String(body?.endpoint ?? '')
        // DSH enforces trusted origin and Owner before dispatching exact Fetch
        // routes. Only Worker needs stronger, local desktop proof.
        const worker = isWorkerEndpoint(endpoint)
        const localDesktop = worker && isTrustedLocalDesktopRequest(request, requestOrigin, { ctx, rt })
        const meta = { requestOrigin, localDesktop, headers: request.headers }
        if (worker && !localDesktop) {
          return Response.json(desktopRequired(), { status: 403 })
        }
        const result = await handle(endpoint, body?.payload, request.signal, meta)
        const headers = { 'content-type': 'application/json' }
        return new Response(JSON.stringify(result), { status: 200, headers })
      },
    })
    return () => {
      clearInterval(timer)
      void stagedUploads.dispose()
      for (const entry of staged.values()) entry.dispose?.()
      for (const entry of stagedFiles.values()) entry.dispose?.()
      staged.clear()
      stagedFiles.clear()
      if (extUploadDirReady !== null) {
        extUploadDirReady = null
        void rm(extUploadDir, { recursive: true, force: true }).catch(() => {})
      }
      stopRoute?.()
      stopUploadRoute?.()
    }
  }, 'ds-bot: api route')

  ctx.effect(() => {
    void rt.load()
    // Registered last, so this disposer runs before the state lock is released.
    // In-flight side questions abort here; their entries stay answering for the
    // next owner.
    return () => {
      disposed = true
      for (const finish of Array.from(activeHandoffWaiters)) finish()
      stagedUploads.disposeSync()
      for (const entry of staged.values()) entry.dispose?.()
      for (const entry of stagedFiles.values()) entry.dispose?.()
      staged.clear()
      stagedFiles.clear()
      if (extUploadDirReady !== null) {
        extUploadDirReady = null
        try { rmSync(extUploadDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
      return rt.sideDispose?.()
    }
  }, 'ds-bot: load state')
}
