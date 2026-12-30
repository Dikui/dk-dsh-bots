// Powerbox desktop file intake: when the owner picks, drops, or clipboard-pastes
// non-image local files outside a Bot's or group's authorized folders, stage a
// read-only (0o444) content-addressed copy under `<primaryRoot>/.bot-inbox/<hash>/<name>`.
// Files already inside authorized roots stay zero-copy. External directories,
// host/team data paths, and sensitive user credential paths are refused.
import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createReadStream, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { authorizedFolders } from './file-boundary.js'
import { within } from './folders.js'
import { carryPrefixReusableCompaction } from './cache-prefix.js'

export const STAGED_INBOX_DIR = '.bot-inbox'
export const MAX_STAGED_INPUT_FILES = 10
export const MAX_STAGED_INPUT_FILE_BYTES = 100 * 1024 * 1024
export const STAGED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

const GC_SCAN_LIMIT = 64
const CONTROLLED_STAGING_DIR = '.staging-inbox'
const ORPHAN_TMP_RETENTION_MS = 60 * 60 * 1000
const TEMP_FILE_RE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_VERIFIED_INODES = 512
const AUX_HISTORY_PURPOSES = new Set(['aside', 'compaction', 'handoff', 'steward'])
const inFlightAttachments = new Map()
const activeInboxBuckets = new Map()
const bucketLocks = new Map()
const verifiedStagedInodes = new Map()
const PROTECTED_SEGMENTS = new Set(['.git', '.dsh-worktrees'])
const SENSITIVE_HOME_DIRS = [
  ['.ssh'],
  ['.gnupg'],
  ['.aws'],
  ['.kube'],
  ['.docker'],
  ['.codex'],
  ['.claude'],
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['Library', 'Keychains'],
  ['Library', 'Cookies'],
  ['AppData', 'Roaming', 'gcloud'],
  ['AppData', 'Local', 'Google', 'Chrome', 'User Data'],
]
const SENSITIVE_BASENAMES = new Set([
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
])
const SAFE_ENV_BASENAMES = new Set(['.env.example', '.env.sample', '.env.template'])
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx'])

const fold = value => (process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value)
const nonEmpty = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')

function realSyncOrResolve(target) {
  try { return realpathSync(target) } catch { return resolve(target) }
}

async function realDir(target) {
  if (!nonEmpty(target)) return undefined
  let real
  try { real = await realpath(target) } catch { return undefined }
  try { return (await stat(real)).isDirectory() ? real : undefined } catch { return undefined }
}

function insideProtectedSegment(rootPath, realPath) {
  const rel = relative(rootPath, realPath)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return rel.split(sep).some(part => PROTECTED_SEGMENTS.has(part.toLowerCase()))
}

function hasProtectedSegment(realPath) {
  return resolve(realPath).split(sep).some(part => PROTECTED_SEGMENTS.has(part.toLowerCase()))
}

export function safeInboxFileName(rawName) {
  const base = String(rawName ?? '')
    .split(/[\\/]/)
    .pop() ?? ''
  const cleaned = base
    .trim()
    .replace(/[\u0000-\u001f\u007f-\u009f"]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'file'
  if (cleaned.length <= 200) return cleaned
  const ext = extname(cleaned)
  if (ext !== '' && ext.length < 40) {
    return `${cleaned.slice(0, 200 - ext.length)}${ext}`
  }
  return cleaned.slice(0, 200)
}

export function isSensitiveSourcePath(realPath, homeDir = homedir()) {
  if (!nonEmpty(realPath)) return true
  const foldedPath = fold(resolve(realPath))
  const resolvedHome = realSyncOrResolve(homeDir)
  for (const parts of SENSITIVE_HOME_DIRS) {
    const dir = fold(realSyncOrResolve(join(resolvedHome, ...parts)))
    if (foldedPath === dir || within(foldedPath, dir)) return true
  }
  const base = basename(realPath).toLowerCase()
  if (SENSITIVE_BASENAMES.has(base)) return true
  if (base.startsWith('.env.') && !SAFE_ENV_BASENAMES.has(base)) return true
  const ext = extname(base)
  if (SENSITIVE_EXTS.has(ext)) return true
  return false
}

function sharedEntriesOf(rt) {
  const state = rt.state ?? {}
  return [
    ...(Array.isArray(state.sharedDirs) ? state.sharedDirs : []),
    ...(Array.isArray(state.folders?.shared) ? state.folders.shared : []),
    ...(Array.isArray(state.folders?.sharedDirs) ? state.folders.sharedDirs : []),
  ]
}

function sharedEntryLists(entry) {
  const rooms = Array.isArray(entry.rooms) ? entry.rooms : []
  const bots = Array.isArray(entry.bots) ? entry.bots : (typeof entry.botId === 'string' ? [entry.botId] : [])
  return { bots, rooms }
}

function roomSharedDirs(rt, roomId) {
  const dirs = []
  for (const entry of sharedEntriesOf(rt)) {
    if (!entry || typeof entry !== 'object' || !nonEmpty(entry.path)) continue
    const { rooms } = sharedEntryLists(entry)
    if (rooms.includes(roomId)) dirs.push(entry.path)
  }
  return dirs
}

async function memberReadableRootsInRoom(rt, room, memberId, fallbackTeamRoot) {
  const sessionId = room.sessions?.[memberId]
  if (typeof sessionId === 'string' && sessionId !== '' && rt.isBotSession?.(sessionId) === true) {
    const auth = authorizedFolders(rt, sessionId)
    if (auth.error !== undefined) return []
    return auth.roots.filter(root => root.secret !== true).map(root => root.path)
  }
  const bot = rt.botOf?.(memberId)
  if (!bot) return []
  const roomDir = room?.workDir
  const hasMemberDir = Object.hasOwn(room.memberDirs ?? {}, memberId)
  const memberDir = hasMemberDir ? room.memberDirs[memberId] : undefined
  const configured = [roomDir, memberDir, bot.workDir].find(dir => dir !== undefined && dir !== null)
  const primaryCandidate = configured !== undefined ? configured : fallbackTeamRoot
  const primaryReal = await realDir(primaryCandidate)
  if (primaryReal === undefined) return []
  const memberSharedDirs = []
  for (const entry of sharedEntriesOf(rt)) {
    if (!entry || typeof entry !== 'object' || !nonEmpty(entry.path)) continue
    const { bots, rooms } = sharedEntryLists(entry)
    if (bots.includes(memberId) || rooms.includes(room.id)) memberSharedDirs.push(entry.path)
  }
  const candidates = [
    primaryReal,
    ...(typeof rt.extraDirsOf === 'function' ? (rt.extraDirsOf({ botId: memberId, roomId: room.id }) ?? []) : []),
    ...memberSharedDirs,
  ]
  const roots = []
  for (const dir of candidates) {
    const real = await realDir(dir)
    if (real === undefined) continue
    if (!roots.some(existing => fold(existing) === fold(real))) roots.push(real)
  }
  return roots
}

async function resolveRoomIntakeZone(rt, room) {
  const rawPrimary = rt.workDirOf?.({ roomId: room.id }) ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
  const primaryRoot = await realDir(rawPrimary)
  if (primaryRoot === undefined) {
    throw Object.assign(new Error('The group working folder is unavailable.'), { code: 'bot/refused' })
  }
  if (typeof rt.inData === 'function' && await rt.inData(primaryRoot)) {
    throw Object.assign(new Error('Cannot stage files into DeepSeek Harness data.'), { code: 'bot/refused' })
  }
  const fallbackTeamRoot = await realDir(rt.teamFolder?.() ?? rt.defaultTeamFolder?.())
  const candidates = [
    primaryRoot,
    ...(typeof rt.extraDirsOf === 'function' ? (rt.extraDirsOf({ roomId: room.id }) ?? []) : []),
    ...roomSharedDirs(rt, room.id),
  ]
  let readableRoots = []
  for (const dir of candidates) {
    const real = await realDir(dir)
    if (real === undefined) continue
    if (!readableRoots.some(existing => fold(existing) === fold(real))) readableRoots.push(real)
  }
  const members = Array.isArray(room.members) ? room.members.filter(id => typeof id === 'string' && id !== '') : []
  if (members.length > 0) {
    const perMemberRoots = await Promise.all(members.map(id => memberReadableRootsInRoom(rt, room, id, fallbackTeamRoot ?? primaryRoot)))
    const coveredBy = (target, roots) => roots.some(root => fold(root) === fold(target) || within(target, root))
    if (!perMemberRoots.every(roots => coveredBy(primaryRoot, roots))) {
      throw Object.assign(new Error('Group members do not share a common working folder. Set a group working folder in settings first.'), { code: 'bot/refused' })
    }
    readableRoots = readableRoots.filter(real => perMemberRoots.every(roots => coveredBy(real, roots)))
  }
  return { primaryRoot, readableRoots }
}

async function resolveIntakeZone(rt, rawSessionId) {
  const room = rt.roomOf?.(rawSessionId)
  if (room !== undefined) return resolveRoomIntakeZone(rt, room)

  let targetId = rawSessionId
  if (rt.botOf?.(rawSessionId) !== undefined) {
    targetId = rt.chatOf(rawSessionId)
  } else if (rt.chatOwners?.has?.(rawSessionId) !== true && rt.pastOwners?.has?.(rawSessionId) === true) {
    const past = rt.pastOwners.get(rawSessionId)
    if (past?.roomId !== undefined) {
      const pastRoom = rt.roomOf?.(past.roomId)
      if (pastRoom === undefined) {
        throw Object.assign(new Error('Unknown group chat.'), { code: 'bot/not-found' })
      }
      return resolveRoomIntakeZone(rt, pastRoom)
    }
    if (past?.botId !== undefined) targetId = rt.chatOf(past.botId)
  }

  const scope = authorizedFolders(rt, targetId)
  if (scope.error !== undefined) {
    throw Object.assign(new Error(scope.error), { code: 'bot/refused' })
  }
  const readableRoots = scope.roots.filter(root => root.secret !== true).map(root => root.path)
  const primaryRoot = readableRoots[0]
  if (primaryRoot === undefined || (await realDir(primaryRoot)) === undefined) {
    throw Object.assign(new Error('The working folder is unavailable.'), { code: 'bot/refused' })
  }
  if (typeof rt.inData === 'function' && await rt.inData(primaryRoot)) {
    throw Object.assign(new Error('Cannot stage files into DeepSeek Harness data.'), { code: 'bot/refused' })
  }
  return { primaryRoot, readableRoots }
}

function withBucketLock(inboxReal, bucket, fn) {
  const key = `${fold(inboxReal)}\0${bucket}`
  const prev = bucketLocks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.then(() => undefined, () => undefined)
  bucketLocks.set(key, tail)
  tail.finally(() => {
    if (bucketLocks.get(key) === tail) bucketLocks.delete(key)
  })
  return run
}

async function writeBufferToHandle(handle, buf) {
  let offset = 0
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset)
    if (bytesWritten <= 0) throw new Error('Short write while staging file')
    offset += bytesWritten
  }
}

async function copyAndHashToHandle(sourcePath, handle, maxBytes, signal) {
  const hash = createHash('sha256')
  let totalBytes = 0
  const reader = createReadStream(sourcePath)
  const onAbort = () => {
    reader.destroy(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  }
  if (signal?.aborted) {
    reader.destroy()
    throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for await (const chunk of reader) {
      signal?.throwIfAborted?.()
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        throw Object.assign(new Error('File exceeds maximum staging size'), { code: 'ETOOLARGE' })
      }
      hash.update(buf)
      await writeBufferToHandle(handle, buf)
    }
    signal?.throwIfAborted?.()
    return { digest: hash.digest('hex'), totalBytes }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.destroy()
  }
}

function retainBucket(inboxReal, bucket) {
  let buckets = activeInboxBuckets.get(inboxReal)
  if (buckets === undefined) {
    buckets = new Map()
    activeInboxBuckets.set(inboxReal, buckets)
  }
  buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1)
}

function releaseBucket(inboxReal, bucket) {
  const buckets = activeInboxBuckets.get(inboxReal)
  if (buckets === undefined) return
  const next = (buckets.get(bucket) ?? 0) - 1
  if (next <= 0) buckets.delete(bucket)
  else buckets.set(bucket, next)
  if (buckets.size === 0) activeInboxBuckets.delete(inboxReal)
}

function isBucketActive(inboxReal, bucket) {
  return (activeInboxBuckets.get(inboxReal)?.get(bucket) ?? 0) > 0
}

function rememberVerifiedInode(destPath, entry) {
  if (verifiedStagedInodes.has(destPath)) verifiedStagedInodes.delete(destPath)
  else if (verifiedStagedInodes.size >= MAX_VERIFIED_INODES) {
    verifiedStagedInodes.delete(verifiedStagedInodes.keys().next().value)
  }
  verifiedStagedInodes.set(destPath, entry)
}

function getVerifiedInodeForTag(destPath, cacheTag) {
  const cached = verifiedStagedInodes.get(destPath)
  if (cached === undefined) return undefined
  if (cached.digestOrId !== cacheTag) {
    verifiedStagedInodes.delete(destPath)
    return undefined
  }
  return {
    dev: cached.dev,
    ino: cached.ino,
    size: cached.size,
    mtimeMs: cached.mtimeMs,
    ctimeMs: cached.ctimeMs,
    mode: cached.mode,
  }
}

function isExternalSessionId(rt, sessionId) {
  return typeof sessionId === 'string' && sessionId !== ''
    && (rt?.externalOwners?.has?.(sessionId) === true || rt?.externalPastOwners?.has?.(sessionId) === true)
}

function isGroupOwnedSessionId(rt, sessionId) {
  return typeof sessionId === 'string' && sessionId !== ''
    && (rt?.roomOf?.(sessionId) !== undefined
      || rt?.groupOwners?.get?.(sessionId)?.roomId !== undefined
      || rt?.taskOwners?.get?.(sessionId)?.roomId !== undefined
      || rt?.pastOwners?.get?.(sessionId)?.roomId !== undefined)
}

function isLockedGroupSession(rt, sessionId) {
  return rt?.groupVaultUnavailable?.() === true && isGroupOwnedSessionId(rt, sessionId)
}

function resolveExternalSessionReadonlyPath(rt, ref) {
  const attachments = rt?.ctx?.get?.('attachments')
  if (!attachments || typeof attachments.fileHostPath !== 'function') return undefined
  let hostPath
  try { hostPath = attachments.fileHostPath(ref) } catch { return undefined }
  if (!nonEmpty(hostPath)) return undefined
  const fsSvc = rt?.ctx?.get?.('fs')
  if (typeof fsSvc?.processPathFromHostPath === 'function') {
    try {
      const mapped = fsSvc.processPathFromHostPath(hostPath)
      if (nonEmpty(mapped)) return mapped
    } catch { /* fall back to hostPath */ }
  }
  return hostPath
}

const DIRFD_WORKER_URL = new URL('./inbox-dirfd-worker.js', import.meta.url)
let dirfdWorkerState
let dirfdNextId = 0
let dirfdExitHooked = false

function syncDirfdWorkerRef(state) {
  if (!state?.child) return
  if (state.pending.size > 0) {
    state.child.ref?.()
    state.child.channel?.ref?.()
  } else {
    state.child.unref?.()
    state.child.channel?.unref?.()
  }
}

function rejectDirfdWorkerPending(state, error) {
  if (!state) return
  const err = error instanceof Error ? error : new Error(String(error ?? 'dirfd worker exited'))
  for (const [, waiter] of state.pending) waiter.reject(err)
  state.pending.clear()
  syncDirfdWorkerRef(state)
}

export function resetDirfdWorker() {
  const state = dirfdWorkerState
  dirfdWorkerState = undefined
  if (state?.child?.connected) state.child.disconnect()
}

function ensureDirfdWorker() {
  if (dirfdWorkerState && dirfdWorkerState.child.connected && !dirfdWorkerState.child.killed) {
    return dirfdWorkerState
  }
  const child = fork(DIRFD_WORKER_URL, ['--dirfd-worker'], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  })
  const state = { child, pending: new Map() }
  if (!dirfdExitHooked) {
    dirfdExitHooked = true
    process.once('exit', () => {
      try { dirfdWorkerState?.child?.kill() } catch { /* ignore */ }
    })
  }
  child.on('message', (reply) => {
    const waiter = state.pending.get(reply?.id)
    if (!waiter) return
    state.pending.delete(reply.id)
    syncDirfdWorkerRef(state)
    if (reply.ok) waiter.resolve(reply.result)
    else waiter.reject(Object.assign(new Error(reply.error?.message ?? 'dirfd operation failed'), reply.error?.code ? { code: reply.error.code } : {}))
  })
  child.on('disconnect', () => {
    if (dirfdWorkerState === state) dirfdWorkerState = undefined
  })
  child.on('exit', (code) => {
    if (dirfdWorkerState === state) dirfdWorkerState = undefined
    rejectDirfdWorkerPending(state, Object.assign(new Error(`dirfd worker exited (${code ?? 'signal'})`), { code: 'bot/refused' }))
  })
  child.on('error', (error) => {
    if (dirfdWorkerState === state) dirfdWorkerState = undefined
    rejectDirfdWorkerPending(state, error)
  })
  dirfdWorkerState = state
  syncDirfdWorkerRef(state)
  return state
}

function callDirfdWorker(payload) {
  const state = ensureDirfdWorker()
  const id = ++dirfdNextId
  return new Promise((resolveDone, rejectDone) => {
    state.pending.set(id, { resolve: resolveDone, reject: rejectDone })
    syncDirfdWorkerRef(state)
    try {
      state.child.send({ ...payload, id }, (err) => {
        if (!err) return
        const waiter = state.pending.get(id)
        if (!waiter) return
        state.pending.delete(id)
        syncDirfdWorkerRef(state)
        waiter.reject(err)
      })
    } catch (error) {
      state.pending.delete(id)
      syncDirfdWorkerRef(state)
      rejectDone(error)
    }
  })
}

async function ensureSafeChildDir(parentReal, childName, { create = true, expectedDev, mode = 0o755, requirePrivate = false } = {}) {
  const dirPath = join(parentReal, childName)
  let info
  try {
    info = await lstat(dirPath, { bigint: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    if (!create) return undefined
    try {
      await mkdir(dirPath, { recursive: false, mode })
    } catch (mkdirError) {
      if (mkdirError?.code !== 'EEXIST') throw mkdirError
    }
    info = await lstat(dirPath, { bigint: true })
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw Object.assign(new Error(`Refusing unsafe staging directory: ${childName}`), { code: 'bot/refused' })
  }
  if (expectedDev !== undefined && info.dev !== expectedDev) {
    throw Object.assign(new Error(`Refusing cross-device staging directory: ${childName}`), { code: 'bot/refused' })
  }
  const dirReal = await realpath(dirPath)
  if (fold(dirReal) !== fold(dirPath)) {
    throw Object.assign(new Error(`Refusing redirected staging directory: ${childName}`), { code: 'bot/refused' })
  }
  let realInfo = await lstat(dirReal, { bigint: true })
  if (realInfo.isSymbolicLink() || !realInfo.isDirectory() || realInfo.dev !== info.dev || realInfo.ino !== info.ino) {
    throw Object.assign(new Error(`Refusing invalid staging directory: ${childName}`), { code: 'bot/refused' })
  }
  if (requirePrivate) {
    if (typeof process.getuid === 'function' && Number(realInfo.uid) !== process.getuid()) {
      throw Object.assign(new Error(`Refusing staging directory owned by another user: ${childName}`), { code: 'bot/refused' })
    }
    if (process.platform !== 'win32' && (Number(realInfo.mode) & 0o777) !== 0o700) {
      const dirHandle = await open(dirReal, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0))
      try {
        const opened = await dirHandle.stat({ bigint: true })
        if (!opened.isDirectory() || opened.dev !== realInfo.dev || opened.ino !== realInfo.ino) {
          throw Object.assign(new Error(`Refusing changed staging directory: ${childName}`), { code: 'bot/refused' })
        }
        if (typeof process.getuid === 'function' && Number(opened.uid) !== process.getuid()) {
          throw Object.assign(new Error(`Refusing staging directory owned by another user: ${childName}`), { code: 'bot/refused' })
        }
        await dirHandle.chmod(0o700)
      } finally {
        await dirHandle.close().catch(() => {})
      }
      realInfo = await lstat(dirReal, { bigint: true })
      if ((Number(realInfo.mode) & 0o777) !== 0o700) {
        throw Object.assign(new Error(`Failed to enforce private mode on staging directory: ${childName}`), { code: 'bot/refused' })
      }
    }
  }
  return { path: dirReal, identity: { dev: realInfo.dev, ino: realInfo.ino } }
}

async function ensureSafeInboxDir(primaryRootReal, { create = true } = {}) {
  const res = await callDirfdWorker({ op: 'ensureInbox', primaryRootReal, create })
  if (!res?.exists) return undefined
  return {
    path: res.path,
    primaryRootReal,
    rootDev: res.rootDev,
    rootIno: res.rootIno,
    dev: res.dev,
    ino: res.ino,
    isFallbackInbox: true,
    identity: { dev: BigInt(res.dev), ino: BigInt(res.ino) },
  }
}

async function ensureControlledStagingDir(rt, primaryRootReal, expectedDev) {
  const rawBase = nonEmpty(rt?.home) ? rt.home : (nonEmpty(rt?.dshHome) ? rt.dshHome : undefined)
  if (!nonEmpty(rawBase)) return undefined
  const baseInfo = await lstat(rawBase, { bigint: true }).catch(() => undefined)
  if (baseInfo === undefined || baseInfo.isSymbolicLink() || !baseInfo.isDirectory() || baseInfo.dev !== expectedDev) {
    return undefined
  }
  if (typeof process.getuid === 'function' && Number(baseInfo.uid) !== process.getuid()) {
    return undefined
  }
  const baseReal = await realpath(rawBase).catch(() => undefined)
  if (baseReal === undefined || fold(baseReal) !== fold(resolve(rawBase))) return undefined
  if (fold(baseReal) === fold(primaryRootReal) || within(baseReal, primaryRootReal)) return undefined
  return ensureSafeChildDir(baseReal, CONTROLLED_STAGING_DIR, {
    create: true,
    expectedDev,
    mode: 0o700,
    requirePrivate: true,
  }).catch(() => undefined)
}

async function ownsDirectory(dirPath, identity) {
  if (identity === undefined) return false
  const info = await lstat(dirPath, { bigint: true }).catch(() => undefined)
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return false
  if (info.dev !== identity.dev || info.ino !== identity.ino) return false
  const real = await realpath(dirPath).catch(() => undefined)
  return real !== undefined && fold(real) === fold(dirPath)
}

async function sameRegularInode(filePath, targetStat) {
  const info = await lstat(filePath, { bigint: true }).catch(() => undefined)
  return Boolean(info !== undefined && !info.isSymbolicLink() && info.isFile()
    && info.dev === targetStat.dev && info.ino === targetStat.ino)
}

async function openExclusiveTempHandle(tempHolder) {
  const tmpName = `.tmp-${randomUUID()}`
  if (tempHolder.isFallbackInbox === true) {
    const created = await callDirfdWorker({
      op: 'createFallbackTemp',
      primaryRootReal: tempHolder.primaryRootReal,
      rootDev: tempHolder.rootDev,
      rootIno: tempHolder.rootIno,
      inboxIno: tempHolder.ino,
      tmpName,
    })
    const tmpPath = join(tempHolder.path, tmpName)
    const handle = await open(tmpPath, fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0))
    try {
      const tmpStat = await handle.stat({ bigint: true })
      if (!tmpStat.isFile() || String(tmpStat.dev) !== created.dev || String(tmpStat.ino) !== created.ino) {
        throw Object.assign(new Error('Fallback staging temp file changed.'), { code: 'bot/refused' })
      }
      return {
        tmpPath,
        handle,
        tmpStat,
        dirPath: tempHolder.path,
        dirIdentity: tempHolder.identity,
        fallbackRelTmpName: tmpName,
        inboxMeta: tempHolder,
        closed: false,
        unlinked: false,
      }
    } catch (error) {
      await handle.close().catch(() => {})
      await callDirfdWorker({
        op: 'unlinkFallbackTemp',
        primaryRootReal: tempHolder.primaryRootReal,
        rootDev: tempHolder.rootDev,
        rootIno: tempHolder.rootIno,
        inboxIno: tempHolder.ino,
        tmpName,
        tmpDev: created.dev,
        tmpIno: created.ino,
      }).catch(() => {})
      throw error
    }
  }
  if (!(await ownsDirectory(tempHolder.path, tempHolder.identity))) {
    throw Object.assign(new Error('Staging temp directory changed.'), { code: 'bot/refused' })
  }
  const tmpPath = join(tempHolder.path, tmpName)
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(tmpPath, flags, 0o600)
  try {
    const tmpStat = await handle.stat({ bigint: true })
    if (!tmpStat.isFile() || tmpStat.dev !== tempHolder.identity.dev) {
      throw Object.assign(new Error('Staging temp file is invalid.'), { code: 'bot/refused' })
    }
    return {
      tmpPath,
      handle,
      tmpStat,
      dirPath: tempHolder.path,
      dirIdentity: tempHolder.identity,
      closed: false,
      unlinked: false,
    }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

async function closeTempHandle(tmp) {
  if (!tmp || tmp.closed) return
  tmp.closed = true
  await tmp.handle.close().catch(() => {})
}

async function cleanupTempEntry(tmp) {
  if (!tmp) return
  await closeTempHandle(tmp)
  if (tmp.unlinked) return
  if (tmp.fallbackRelTmpName && tmp.inboxMeta) {
    const res = await callDirfdWorker({
      op: 'unlinkFallbackTemp',
      primaryRootReal: tmp.inboxMeta.primaryRootReal,
      rootDev: tmp.inboxMeta.rootDev,
      rootIno: tmp.inboxMeta.rootIno,
      inboxIno: tmp.inboxMeta.ino,
      tmpName: tmp.fallbackRelTmpName,
      tmpDev: String(tmp.tmpStat.dev),
      tmpIno: String(tmp.tmpStat.ino),
    }).catch(() => undefined)
    if (res?.removed === true) tmp.unlinked = true
    return
  }
  if (await safeUnlinkOwnedTemp(tmp.dirPath, tmp.dirIdentity, tmp.tmpPath, tmp.tmpStat)) {
    tmp.unlinked = true
  }
}

async function safeUnlinkOwnedTemp(tempDirReal, tempDirIdentity, tmpPath, tmpStat) {
  if (!tmpPath || !(await ownsDirectory(tempDirReal, tempDirIdentity))) return false
  if (tmpStat !== undefined) {
    const info = await lstat(tmpPath, { bigint: true }).catch((error) => {
      if (error?.code === 'ENOENT') return null
      return undefined
    })
    if (info === null) return true
    if (info === undefined || info.isSymbolicLink() || !info.isFile()
      || info.dev !== tmpStat.dev || info.ino !== tmpStat.ino) {
      return false
    }
  } else {
    const info = await lstat(tmpPath, { bigint: true }).catch((error) => {
      if (error?.code === 'ENOENT') return null
      return undefined
    })
    if (info === null) return true
    if (info === undefined || info.isDirectory()) return false
  }
  try {
    await unlink(tmpPath)
    return true
  } catch (error) {
    return error?.code === 'ENOENT'
  }
}

async function unlinkPublishedTempStrict(tmp, expectedDevStr, expectedInoStr) {
  if (tmp.fallbackRelTmpName && tmp.inboxMeta) {
    const res = await callDirfdWorker({
      op: 'unlinkFallbackTemp',
      primaryRootReal: tmp.inboxMeta.primaryRootReal,
      rootDev: tmp.inboxMeta.rootDev,
      rootIno: tmp.inboxMeta.rootIno,
      inboxIno: tmp.inboxMeta.ino,
      tmpName: tmp.fallbackRelTmpName,
      tmpDev: expectedDevStr,
      tmpIno: expectedInoStr,
    })
    if (res?.removed !== true) {
      throw Object.assign(new Error('Failed to unlink fallback staging temp entry.'), { code: 'bot/refused' })
    }
    tmp.unlinked = true
    return
  }
  if (!(await ownsDirectory(tmp.dirPath, tmp.dirIdentity))) {
    throw Object.assign(new Error('Staging temp directory changed before unlink.'), { code: 'bot/refused' })
  }
  if (!(await sameRegularInode(tmp.tmpPath, tmp.tmpStat))) {
    throw Object.assign(new Error('Staging temp file changed before unlink.'), { code: 'bot/refused' })
  }
  await unlink(tmp.tmpPath)
  tmp.unlinked = true
}

async function verifyAndTouchPinnedCachedFile({ inbox, bucket, expectedBucketIno, safeName, expectedBytes, expectedSha256, cacheTag }) {
  const candidateDestPath = join(inbox.path, bucket, safeName)
  const cachedInode = getVerifiedInodeForTag(candidateDestPath, cacheTag)
  const res = await callDirfdWorker({
    op: 'checkAndTouchCachedFile',
    primaryRootReal: inbox.primaryRootReal,
    rootDev: inbox.rootDev,
    rootIno: inbox.rootIno,
    inboxIno: inbox.ino,
    bucket,
    expectedBucketIno,
    safeName,
    expectedBytes,
    expectedSha256,
    cachedInode,
    maxBytes: MAX_STAGED_INPUT_FILE_BYTES,
    nowMs: Date.now(),
  })
  if (!res?.hit) {
    if (res?.evictCache) verifiedStagedInodes.delete(candidateDestPath)
    return undefined
  }
  rememberVerifiedInode(res.destPath, { digestOrId: cacheTag, ...res.stat })
  return res.destPath
}

async function publishTempHandleReadonly({ inbox, bucket, safeName, tmp, expectedBytes, expectedSha256, cacheTag }) {
  let preBig
  if (process.platform !== 'win32') {
    await tmp.handle.chmod(0o444)
    preBig = await tmp.handle.stat({ bigint: true })
    if (!preBig.isFile() || (Number(preBig.mode) & 0o222) !== 0) {
      throw Object.assign(new Error('Failed to mark staging temp file read-only.'), { code: 'bot/refused' })
    }
  } else {
    preBig = await tmp.handle.stat({ bigint: true })
    if (!preBig.isFile()) {
      throw Object.assign(new Error('Staging temp file is invalid.'), { code: 'bot/refused' })
    }
  }
  const tmpDev = String(preBig.dev)
  const tmpIno = String(preBig.ino)
  let res
  try {
    res = await callDirfdWorker({
      op: 'publish',
      primaryRootReal: inbox.primaryRootReal,
      rootDev: inbox.rootDev,
      rootIno: inbox.rootIno,
      inboxIno: inbox.ino,
      bucket,
      safeName,
      srcTmpPath: tmp.fallbackRelTmpName ? undefined : tmp.tmpPath,
      fallbackRelTmpName: tmp.fallbackRelTmpName,
      tmpDev,
      tmpIno,
    })
  } catch (publishError) {
    await callDirfdWorker({
      op: 'rollbackPublishedFile',
      primaryRootReal: inbox.primaryRootReal,
      rootDev: inbox.rootDev,
      rootIno: inbox.rootIno,
      inboxIno: inbox.ino,
      bucket,
      safeName,
      tmpDev,
      tmpIno,
    }).catch(() => {})
    throw publishError
  }
  if (res.status === 'eexist') {
    const verifiedPath = await verifyAndTouchPinnedCachedFile({
      inbox,
      bucket,
      expectedBucketIno: res.bucketIno,
      safeName,
      expectedBytes,
      expectedSha256,
      cacheTag,
    })
    if (verifiedPath !== undefined) return { status: 'eexist', destPath: verifiedPath }
    throw Object.assign(new Error('Refusing to overwrite unverified existing staged target.'), { code: 'bot/refused' })
  }
  try {
    await unlinkPublishedTempStrict(tmp, tmpDev, tmpIno)
    if (process.platform === 'win32') {
      await tmp.handle.chmod(0o444)
    }
    const handleBig = await tmp.handle.stat({ bigint: true })
    const handleNum = await tmp.handle.stat()
    if (!handleBig.isFile()
      || String(handleBig.dev) !== tmpDev
      || String(handleBig.ino) !== tmpIno
      || handleBig.nlink !== 1n
      || (Number(handleBig.mode) & 0o222) !== 0
      || (Number.isFinite(expectedBytes) && handleNum.size !== expectedBytes)) {
      throw Object.assign(new Error('Staged file failed final read-only single-link verification.'), { code: 'bot/refused' })
    }
    const finalized = await callDirfdWorker({
      op: 'finalizePublishedFile',
      primaryRootReal: inbox.primaryRootReal,
      rootDev: inbox.rootDev,
      rootIno: inbox.rootIno,
      inboxIno: inbox.ino,
      bucket,
      bucketIno: res.bucketIno,
      safeName,
      tmpDev,
      tmpIno,
      nowMs: Date.now(),
    })
    rememberVerifiedInode(finalized.destPath, { digestOrId: cacheTag, ...finalized.stat })
    return { status: 'linked', destPath: finalized.destPath }
  } catch (postLinkError) {
    await callDirfdWorker({
      op: 'rollbackPublishedFile',
      primaryRootReal: inbox.primaryRootReal,
      rootDev: inbox.rootDev,
      rootIno: inbox.rootIno,
      inboxIno: inbox.ino,
      bucket,
      bucketIno: res.bucketIno,
      safeName,
      tmpDev,
      tmpIno,
    }).catch(() => {})
    throw postLinkError
  }
}

async function pruneControlledOrphans(controlledDir) {
  const entries = await readdir(controlledDir.path, { withFileTypes: true }).catch(() => undefined)
  if (!Array.isArray(entries)) return
  const orphanCutoff = Date.now() - ORPHAN_TMP_RETENTION_MS
  let scanned = 0
  for (const entry of entries) {
    if (scanned >= GC_SCAN_LIMIT) break
    if (!TEMP_FILE_RE.test(entry.name)) continue
    scanned += 1
    const full = join(controlledDir.path, entry.name)
    try {
      const info = await lstat(full, { bigint: true })
      const numInfo = await lstat(full)
      if (!info.isSymbolicLink() && info.isFile() && info.nlink === 1n
        && info.dev === controlledDir.identity.dev && numInfo.mtimeMs < orphanCutoff
        && await ownsDirectory(controlledDir.path, controlledDir.identity)) {
        await unlink(full).catch(() => {})
      }
    } catch { /* ignore concurrent removal */ }
  }
}

async function pruneStagedInbox(rt, inbox) {
  if (!inbox) return
  const controlledDir = await ensureControlledStagingDir(rt, inbox.primaryRootReal, inbox.identity.dev)
  if (controlledDir === undefined) return
  await pruneControlledOrphans(controlledDir)
  const cutoffMs = Date.now() - STAGED_RETENTION_MS
  let stale
  try {
    stale = await callDirfdWorker({
      op: 'listStaleEntries',
      primaryRootReal: inbox.primaryRootReal,
      rootDev: inbox.rootDev,
      rootIno: inbox.rootIno,
      inboxIno: inbox.ino,
      activeBuckets: [...(activeInboxBuckets.get(inbox.path)?.keys() ?? [])],
      cutoffMs,
      scanLimit: GC_SCAN_LIMIT,
    })
  } catch {
    return
  }
  for (const bucketName of stale?.staleBuckets ?? []) {
    await withBucketLock(inbox.path, bucketName, async () => {
      if (isBucketActive(inbox.path, bucketName)
        || !(await ownsDirectory(controlledDir.path, controlledDir.identity))) {
        return
      }
      const res = await callDirfdWorker({
        op: 'quarantineAndDeleteBucket',
        primaryRootReal: inbox.primaryRootReal,
        rootDev: inbox.rootDev,
        rootIno: inbox.rootIno,
        inboxIno: inbox.ino,
        controlledDirReal: controlledDir.path,
        controlledDev: String(controlledDir.identity.dev),
        controlledIno: String(controlledDir.identity.ino),
        bucket: bucketName,
        cutoffMs,
      }).catch(() => undefined)
      for (const child of res?.deletedChildren ?? []) {
        verifiedStagedInodes.delete(join(inbox.path, bucketName, child))
      }
    }).catch(() => {})
  }
}

export async function stageInputFiles(rt, { sessionId, items, signal } = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw Object.assign(new Error('Missing sessionId.'), { code: 'bot/invalid' })
  }
  if (!Array.isArray(items)) {
    throw Object.assign(new Error('items must be an array.'), { code: 'bot/invalid' })
  }
  if (items.length === 0) return { results: [] }
  if (items.length > MAX_STAGED_INPUT_FILES) {
    throw Object.assign(new Error(`Too many files (max ${MAX_STAGED_INPUT_FILES})`), { code: 'bot/invalid' })
  }
  if (isExternalSessionId(rt, sessionId) || isLockedGroupSession(rt, sessionId)) {
    throw Object.assign(new Error('Staging into the shared inbox is not permitted for this session.'), { code: 'bot/refused' })
  }

  const { primaryRoot, readableRoots } = await resolveIntakeZone(rt, sessionId)
  const primaryRootReal = await realDir(primaryRoot)
  if (primaryRootReal === undefined) {
    throw Object.assign(new Error('The working folder is unavailable.'), { code: 'bot/refused' })
  }
  let inbox
  const results = []

  for (const item of items) {
    signal?.throwIfAborted?.()
    const rawPath = item?.path
    const rawName = item?.name
    const hintedDir = item?.isDirectory === true
    if (!nonEmpty(rawPath)) {
      results.push({ status: 'refused', code: 'missing', name: safeInboxFileName(rawName) })
      continue
    }

    let realPath
    let info
    try {
      realPath = await realpath(rawPath)
      info = await stat(realPath)
    } catch {
      results.push({ status: 'refused', code: 'missing', name: safeInboxFileName(rawName || basename(rawPath)) })
      continue
    }

    const baseName = basename(realPath) || safeInboxFileName(rawName)
    const containingRoot = readableRoots.find(root => within(realPath, root))
    if (
      hasProtectedSegment(realPath)
      || (containingRoot !== undefined && insideProtectedSegment(containingRoot, realPath))
      || (info.isFile() && info.nlink > 1)
    ) {
      results.push({ status: 'refused', code: 'sensitive-path', name: baseName })
      continue
    }
    if (containingRoot !== undefined) {
      results.push({ status: 'in-zone', path: realPath, isDirectory: info.isDirectory(), name: baseName })
      continue
    }

    if (hintedDir || info.isDirectory()) {
      results.push({ status: 'refused', code: 'directory-outside-workspace', name: baseName })
      continue
    }
    if (!info.isFile()) {
      results.push({ status: 'refused', code: 'not-regular-file', name: baseName })
      continue
    }
    if (info.size > MAX_STAGED_INPUT_FILE_BYTES) {
      results.push({ status: 'refused', code: 'too-large', name: baseName, maxBytes: MAX_STAGED_INPUT_FILE_BYTES })
      continue
    }
    const blockedData = typeof rt.inData === 'function' && await rt.inData(realPath)
    const blockedGuard = typeof rt.guarded === 'function' && await rt.guarded(realPath)
    if (blockedData === true || blockedGuard === true || isSensitiveSourcePath(realPath)) {
      results.push({ status: 'refused', code: 'sensitive-path', name: baseName })
      continue
    }

    try {
      if (inbox === undefined) inbox = await ensureSafeInboxDir(primaryRootReal)
    } catch {
      results.push({ status: 'refused', code: 'copy-failed', name: baseName })
      continue
    }
    const controlledDir = await ensureControlledStagingDir(rt, primaryRootReal, inbox.identity.dev)
    const tempHolder = controlledDir ?? inbox
    let tmp
    let copied
    try {
      tmp = await openExclusiveTempHandle(tempHolder)
      copied = await copyAndHashToHandle(realPath, tmp.handle, MAX_STAGED_INPUT_FILE_BYTES, signal)
      const safeName = safeInboxFileName(baseName)
      const bucket = copied.digest.slice(0, 16)
      const cacheTag = `sha256:${copied.digest}`
      retainBucket(inbox.path, bucket)
      try {
        const stagedPath = await withBucketLock(inbox.path, bucket, async () => {
          const cachedPath = await verifyAndTouchPinnedCachedFile({
            inbox,
            bucket,
            safeName,
            expectedBytes: copied.totalBytes,
            expectedSha256: copied.digest,
            cacheTag,
          })
          if (cachedPath !== undefined) return cachedPath
          const published = await publishTempHandleReadonly({
            inbox,
            bucket,
            safeName,
            tmp,
            expectedBytes: copied.totalBytes,
            expectedSha256: copied.digest,
            cacheTag,
          })
          return published.destPath
        })
        results.push({ status: 'staged', path: stagedPath, isDirectory: false, name: safeName })
      } finally {
        releaseBucket(inbox.path, bucket)
      }
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      if (error?.code === 'ETOOLARGE') {
        results.push({ status: 'refused', code: 'too-large', name: baseName, maxBytes: MAX_STAGED_INPUT_FILE_BYTES })
      } else {
        results.push({ status: 'refused', code: 'copy-failed', name: safeInboxFileName(baseName) })
      }
    } finally {
      await cleanupTempEntry(tmp)
    }
  }

  if (inbox !== undefined) void pruneStagedInbox(rt, inbox).catch(() => {})
  return { results }
}

export function formatBotFileHandleText(ref, readonlyPath, { externalIsolated = false, withheldLocked = false } = {}) {
  const name = typeof ref?.name === 'string' && ref.name !== '' ? ref.name : 'attachment'
  if (withheldLocked === true) {
    return `[File ${JSON.stringify(name)} withheld until group vault unlocks.]`
  }
  const sizeText = Number.isFinite(ref?.bytes) ? `${ref.bytes} bytes` : 'unknown size'
  const safeId = typeof ref?.attachmentId === 'string' ? ref.attachmentId.replace(/[\]\r\n"]/g, '').trim() : ''
  const identity = `File ${JSON.stringify(name)} (${sizeText}${safeId !== '' ? `, attachment_id: ${JSON.stringify(safeId)}` : ''})`
  if (externalIsolated === true && typeof readonlyPath === 'string' && readonlyPath !== '') {
    return `[${identity}: session-isolated read-only attachment at ${JSON.stringify(readonlyPath)}. Read that path directly in this conversation with read, read_image, or document_render (or call read_own_chat with attachment_id); this path is isolated to this external conversation and is not accessible from shell commands, Workers, or other conversations.]`
  }
  if (typeof readonlyPath === 'string' && readonlyPath !== '') {
    return `[${identity}: verbatim read-only copy saved at ${JSON.stringify(readonlyPath)}. Read that path with your file tools when its contents are needed (or call read_own_chat with attachment_id if file tools are unavailable); copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only Bots or Workers sharing this workspace can read it.]`
  }
  if (safeId !== '') {
    return `[${identity} was uploaded without a local workspace copy. Call read_own_chat with attachment_id ${JSON.stringify(safeId)} (and offset to paginate) to read its text contents, or read_document with attachment_id ${JSON.stringify(safeId)} for OCR; do not claim to have read it without calling a tool.]`
  }
  return `[${identity} was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]`
}

async function resolveAttachmentPrimaryRoot(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (sessionId.startsWith('session-dk-worker-')) {
    const worker = rt.workerOf?.(sessionId)
    const real = await realDir(worker?.cwd)
    if (real === undefined) return undefined
    if (typeof rt.inData === 'function' && await rt.inData(real)) return undefined
    return real
  }
  const groupRoomId = rt.groupOwners?.get?.(sessionId)?.roomId
  if (groupRoomId !== undefined) {
    const room = rt.roomOf?.(groupRoomId)
    if (room !== undefined) {
      try {
        return (await resolveRoomIntakeZone(rt, room)).primaryRoot
      } catch {
        // Fall through to the member's own authorized folder when group members do not share one.
      }
    }
  }
  try {
    return (await resolveIntakeZone(rt, sessionId)).primaryRoot
  } catch {
    return undefined
  }
}

async function streamAttachmentToHandle(attachments, ref, handle, maxBytes, signal) {
  let totalBytes = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buf.length
    if (totalBytes > maxBytes) {
      throw Object.assign(new Error('File exceeds maximum staging size'), { code: 'ETOOLARGE' })
    }
    await writeBufferToHandle(handle, buf)
  }
  if (signal?.aborted) {
    throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
  }
  return totalBytes
}

function getActiveInflight(destPath) {
  const entry = inFlightAttachments.get(destPath)
  if (entry === undefined) return undefined
  if (entry.settled || entry.controller.signal.aborted) {
    inFlightAttachments.delete(destPath)
    return undefined
  }
  return entry
}

function raceWithSignal(entry, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  }
  entry.waiters += 1
  return new Promise((resolveDone, rejectDone) => {
    let settled = false
    const releaseWaiter = () => {
      if (settled) return false
      settled = true
      entry.waiters = Math.max(0, entry.waiters - 1)
      signal?.removeEventListener('abort', onAbort)
      return true
    }
    const onAbort = () => {
      if (!releaseWaiter()) return
      const reason = signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      if (entry.waiters === 0) {
        entry.settled = true
        if (inFlightAttachments.get(entry.key) === entry) inFlightAttachments.delete(entry.key)
        entry.controller.abort(reason)
      }
      rejectDone(reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      (value) => {
        if (!releaseWaiter()) return
        resolveDone(value)
      },
      (error) => {
        if (!releaseWaiter()) return
        rejectDone(error)
      },
    )
  })
}

export async function stageAttachmentFile(rt, { sessionId, ref, signal } = {}) {
  signal?.throwIfAborted?.()
  if (isExternalSessionId(rt, sessionId) || isLockedGroupSession(rt, sessionId)) return undefined
  if (!ref || typeof ref !== 'object' || !nonEmpty(ref.attachmentId)) return undefined
  if (Number.isFinite(ref.bytes) && ref.bytes > MAX_STAGED_INPUT_FILE_BYTES) return undefined
  const attachments = rt?.ctx?.get?.('attachments')
  if (!attachments || typeof attachments.readFileStream !== 'function') return undefined

  const primaryRoot = await resolveAttachmentPrimaryRoot(rt, sessionId)
  if (primaryRoot === undefined) return undefined
  const primaryRootReal = await realDir(primaryRoot)
  if (primaryRootReal === undefined) return undefined
  let inbox
  try {
    inbox = await ensureSafeInboxDir(primaryRootReal)
  } catch {
    return undefined
  }
  const inboxReal = inbox.path

  // Hash the full attachmentId string so sequential synthetic IDs with zero-padded
  // prefixes never collide in the 16-hex bucket directory.
  const cacheTag = String(ref.attachmentId)
  const shaMatch = /^sha256:([0-9a-f]{64})$/i.exec(cacheTag)
  const expectedSha256 = shaMatch?.[1]
  const bucket = createHash('sha256').update(cacheTag).digest('hex').slice(0, 16)
  const safeName = safeInboxFileName(ref.name || 'attachment')
  const bucketPath = join(inboxReal, bucket)
  const destPath = join(bucketPath, safeName)

  const existingInflight = getActiveInflight(destPath)
  if (existingInflight !== undefined) {
    return raceWithSignal(existingInflight, signal)
  }

  retainBucket(inboxReal, bucket)
  try {
    const cachedHit = await withBucketLock(inboxReal, bucket, async () => verifyAndTouchPinnedCachedFile({
      inbox,
      bucket,
      safeName,
      expectedBytes: ref.bytes,
      expectedSha256,
      cacheTag,
    }))
    if (cachedHit !== undefined) {
      signal?.throwIfAborted?.()
      return cachedHit
    }
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error
    return undefined
  } finally {
    releaseBucket(inboxReal, bucket)
  }

  signal?.throwIfAborted?.()
  const recheckInflight = getActiveInflight(destPath)
  if (recheckInflight !== undefined) {
    return raceWithSignal(recheckInflight, signal)
  }

  const controller = new AbortController()
  const entry = { key: destPath, controller, waiters: 0, settled: false, promise: null }
  entry.promise = (async () => {
    let checkedInbox
    let tmp
    retainBucket(inboxReal, bucket)
    try {
      controller.signal.throwIfAborted?.()
      checkedInbox = await ensureSafeInboxDir(primaryRootReal)
      const controlledDir = await ensureControlledStagingDir(rt, primaryRootReal, checkedInbox.identity.dev)
      const tempHolder = controlledDir ?? checkedInbox
      tmp = await openExclusiveTempHandle(tempHolder)
      const totalBytes = await streamAttachmentToHandle(attachments, ref, tmp.handle, MAX_STAGED_INPUT_FILE_BYTES, controller.signal)
      const targetPath = await withBucketLock(checkedInbox.path, bucket, async () => {
        const cachedPath = await verifyAndTouchPinnedCachedFile({
          inbox: checkedInbox,
          bucket,
          safeName,
          expectedBytes: totalBytes,
          expectedSha256,
          cacheTag,
        })
        if (cachedPath !== undefined) return cachedPath
        const published = await publishTempHandleReadonly({
          inbox: checkedInbox,
          bucket,
          safeName,
          tmp,
          expectedBytes: totalBytes,
          expectedSha256,
          cacheTag,
        })
        return published.destPath
      })
      await cleanupTempEntry(tmp)
      tmp = undefined
      void pruneStagedInbox(rt, checkedInbox).catch(() => {})
      return targetPath
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) throw error
      return undefined
    } finally {
      await cleanupTempEntry(tmp)
      entry.settled = true
      releaseBucket(inboxReal, bucket)
      if (inFlightAttachments.get(destPath) === entry) inFlightAttachments.delete(destPath)
    }
  })()
  void entry.promise.catch(() => {})
  inFlightAttachments.set(destPath, entry)
  return raceWithSignal(entry, signal)
}

function hasFileBlocks(messages) {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'file' && block.attachment !== undefined) return true
    }
  }
  return false
}

export async function projectMessagesFilesToInbox(rt, messages, sessionId, signal) {
  if (!hasFileBlocks(messages)) return messages
  const lockedGroup = isLockedGroupSession(rt, sessionId)
  const externalSession = !lockedGroup && isExternalSessionId(rt, sessionId)
  const stagedByAttachmentKey = new Map()
  const resolveStagedPath = (ref) => {
    const key = `${ref?.attachmentId ?? ''}\0${ref?.name ?? ''}`
    if (!stagedByAttachmentKey.has(key)) {
      stagedByAttachmentKey.set(key, stageAttachmentFile(rt, { sessionId, ref, signal }))
    }
    return stagedByAttachmentKey.get(key)
  }
  let nextMessages = null
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    const content = message?.content
    if (!Array.isArray(content) || !content.some(block => block?.type === 'file' && block.attachment !== undefined)) {
      if (nextMessages !== null) nextMessages[i] = message
      continue
    }
    const freezeMessage = Object.isFrozen(message)
    const freezeContent = Object.isFrozen(content)
    let nextContent = null
    for (let j = 0; j < content.length; j += 1) {
      const block = content[j]
      if (block?.type !== 'file' || block.attachment === undefined) {
        if (nextContent !== null) nextContent[j] = block
        continue
      }
      if (nextContent === null) nextContent = content.slice(0, j)
      let handleText
      if (lockedGroup) {
        handleText = formatBotFileHandleText(block.attachment, undefined, { withheldLocked: true })
      } else if (externalSession) {
        handleText = formatBotFileHandleText(block.attachment, resolveExternalSessionReadonlyPath(rt, block.attachment), { externalIsolated: true })
      } else {
        const stagedPath = await resolveStagedPath(block.attachment)
        handleText = formatBotFileHandleText(block.attachment, stagedPath)
      }
      const nextBlock = { type: 'text', text: handleText }
      nextContent.push((freezeMessage || freezeContent || Object.isFrozen(block)) ? Object.freeze(nextBlock) : nextBlock)
    }
    const contentOut = freezeContent ? Object.freeze(nextContent) : nextContent
    const replaced = freezeMessage ? Object.freeze({ ...message, content: contentOut }) : { ...message, content: contentOut }
    if (nextMessages === null) nextMessages = messages.slice(0, i)
    nextMessages.push(replaced)
  }
  if (nextMessages === null) return messages
  return Object.isFrozen(messages) ? Object.freeze(nextMessages) : nextMessages
}

export function install(rt) {
  rt.stageInputFiles = options => stageInputFiles(rt, options)
  rt.ctx?.on?.('llm/stream', (options, next) => {
    const incoming = options?.messages
    if (rt.isCacheAffinityRewritten?.(options)
      || typeof options?.sessionId !== 'string'
      || options.sessionId === ''
      || (rt.ownRequest?.(options) === true && !AUX_HISTORY_PURPOSES.has(options?.purpose))
      || !hasFileBlocks(incoming)) {
      return next()
    }
    return (async function* stageFilesOrPass() {
      if (rt.hasLoaded?.() === false) await rt.load?.()
      const sid = options.sessionId
      const isWorker = sid.startsWith('session-dk-worker-') && Boolean(rt.workerOf?.(sid))
      const isTeam = rt.isBotSession?.(sid) === true || rt.isTeamSession?.(sid) === true
      if (!isWorker && !isTeam) {
        yield* next()
        return
      }
      const projected = await projectMessagesFilesToInbox(rt, incoming, sid, options.signal)
      options.signal?.throwIfAborted?.()
      if (projected === incoming) {
        yield* next()
        return
      }
      rt.carryUsageTag?.(incoming, projected)
      yield* rt.ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, messages: projected }))
    })()
  })
}
