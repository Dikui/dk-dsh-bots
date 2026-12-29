// Powerbox desktop file intake: when the owner picks, drops, or clipboard-pastes
// non-image local files outside a Bot's or group's authorized folders, stage a
// read-only (0o444) content-addressed copy under `<primaryRoot>/.bot-inbox/<hash>/<name>`.
// Files already inside authorized roots stay zero-copy. External directories,
// host/team data paths, and sensitive user credential paths are refused.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, stat, unlink, utimes } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { authorizedFolders } from './file-boundary.js'
import { within } from './folders.js'

export const STAGED_INBOX_DIR = '.bot-inbox'
export const MAX_STAGED_INPUT_FILES = 10
export const MAX_STAGED_INPUT_FILE_BYTES = 100 * 1024 * 1024
export const STAGED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

const GC_SCAN_LIMIT = 64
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

async function copyAndHash(sourcePath, tmpPath, maxBytes, signal) {
  const hash = createHash('sha256')
  let totalBytes = 0
  await new Promise((resolveDone, rejectDone) => {
    const reader = createReadStream(sourcePath)
    const writer = createWriteStream(tmpPath, { mode: 0o600, flags: 'wx' })
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      reader.destroy()
      writer.destroy()
      rejectDone(err)
    }
    const onAbort = () => fail(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    reader.on('data', (chunk) => {
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        fail(Object.assign(new Error('File exceeds maximum staging size'), { code: 'ETOOLARGE' }))
        return
      }
      hash.update(chunk)
    })
    reader.on('error', fail)
    writer.on('error', fail)
    writer.on('finish', () => {
      cleanup()
      if (settled) return
      settled = true
      resolveDone()
    })
    reader.on('end', () => cleanup())
    reader.pipe(writer)
  })
  return { digest: hash.digest('hex'), totalBytes }
}

async function removeEntryWritable(entryPath) {
  try {
    const info = await lstat(entryPath)
    if (info.isDirectory()) {
      await chmod(entryPath, 0o700).catch(() => {})
      const children = await readdir(entryPath).catch(() => [])
      for (const child of children) {
        await removeEntryWritable(join(entryPath, child))
      }
    } else {
      await chmod(entryPath, 0o600).catch(() => {})
    }
    await rm(entryPath, { recursive: true, force: true }).catch(() => {})
  } catch { /* best-effort GC */ }
}

async function pruneStagedInbox(inboxBase) {
  let entries
  try {
    entries = await readdir(inboxBase, { withFileTypes: true })
  } catch {
    return
  }
  const cutoff = Date.now() - STAGED_RETENTION_MS
  let scanned = 0
  for (const entry of entries) {
    if (scanned >= GC_SCAN_LIMIT) break
    scanned += 1
    const full = join(inboxBase, entry.name)
    try {
      const info = await stat(full)
      if (info.mtimeMs < cutoff) {
        await removeEntryWritable(full)
      }
    } catch { /* ignore concurrent removal */ }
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

  const { primaryRoot, readableRoots } = await resolveIntakeZone(rt, sessionId)
  const inboxBase = join(primaryRoot, STAGED_INBOX_DIR)
  let touchedInbox = false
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

    await mkdir(inboxBase, { recursive: true })
    touchedInbox = true
    const tmpPath = join(inboxBase, `.tmp-${randomUUID()}`)
    let copied
    try {
      copied = await copyAndHash(realPath, tmpPath, MAX_STAGED_INPUT_FILE_BYTES, signal)
    } catch (error) {
      await unlink(tmpPath).catch(() => {})
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      if (error?.code === 'ETOOLARGE') {
        results.push({ status: 'refused', code: 'too-large', name: baseName, maxBytes: MAX_STAGED_INPUT_FILE_BYTES })
        continue
      }
      results.push({ status: 'refused', code: 'copy-failed', name: baseName })
      continue
    }

    const safeName = safeInboxFileName(baseName)
    const bucketDir = join(inboxBase, copied.digest.slice(0, 16))
    await mkdir(bucketDir, { recursive: true })
    const destPath = join(bucketDir, safeName)
    const now = new Date()
    try {
      const existing = await stat(destPath).catch(() => undefined)
      if (existing?.isFile() && existing.size === copied.totalBytes) {
        await unlink(tmpPath).catch(() => {})
        await utimes(bucketDir, now, now).catch(() => {})
      } else {
        await chmod(tmpPath, 0o444)
        if (existing !== undefined) {
          await chmod(destPath, 0o600).catch(() => {})
          await unlink(destPath).catch(() => {})
        }
        await rename(tmpPath, destPath)
        await utimes(bucketDir, now, now).catch(() => {})
      }
      results.push({ status: 'staged', path: destPath, isDirectory: false, name: safeName })
    } catch {
      await chmod(tmpPath, 0o600).catch(() => {})
      await unlink(tmpPath).catch(() => {})
      results.push({ status: 'refused', code: 'copy-failed', name: safeName })
    }
  }

  if (touchedInbox) void pruneStagedInbox(inboxBase).catch(() => {})
  return { results }
}

export function install(rt) {
  rt.stageInputFiles = options => stageInputFiles(rt, options)
}
