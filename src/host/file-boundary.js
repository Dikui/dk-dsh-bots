// File-zone boundary (issue 06) and file-delivery recipient checks (issue 07).
//
// Every Bot file tool (read, read_image, glob, grep, write, edit, apply_patch,
// str_replace_editor) and `present` must stay inside the Session owner's
// authorized folders: the Bot's own working folder when configured, a group's
// folder with explicit members and their read/write scopes, and an explicitly
// approved shared folder (state.sharedDirs). A configured folder that no longer
// resolves, an unknown owner, or a folder that cannot be verified fails closed:
// the Team workspace is NOT a fallback for a Bot with a configured folder.
// Paths resolve the way DSH's fs service resolves them: lexical symlinks are
// followed to their real target, `..` walks physically, and a missing tail is
// resolved from its deepest existing ancestor; the result must be inside an
// authorized root. Hard-linked files are refused when they can alias content
// outside the roots.
//
// Delivery (issue 07): reading a file does not let a Bot send it to any
// audience. A `present` call (and a cross-Bot file hand-off) checks the current
// receivers of the Session: a group delivers to every member, so each member
// must be authorized for the file (all members share the group folder) or the
// file must be in a folder explicitly shared with the room. A receiver that is
// not authorized, an unknown audience, or a member whose access cannot be
// verified is refused. Membership and shares are re-read on every call, so a
// removed member or revoked share takes effect immediately.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isChiefBot } from './bot-access-policy.js'
import { workspaceMainDirectory } from './dsh-workspace-compat.js'
import { within } from './folders.js'
import { isAncestorOfProtectedRoot, isProtectedPath } from './hard-red-lines.js'
import { fileTargetsOf } from './native-targets.js'
import { serviceOf } from './services.js'

export const FILE_BOUNDARY_ISSUE = 'File access denied: '
export const STAGED_INBOX_COMPONENT = '.bot-inbox'
const OUTSIDE_FOLDERS_ERROR = 'the path is outside the authorized folders — ask the user to add or drag the file into the chat, or share its folder in settings; do not probe with other tools'

const FILE_READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'document_render'])
const SESSION_ATTACHMENT_READ_TOOLS = new Set(['read', 'read_image', 'document_render'])
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'document_convert', 'document_recalculate'])
const DIR_CHANGE_TOOLS = new Set(['working_directory'])
const FILE_TOOLS = new Set([...FILE_READ_TOOLS, ...FILE_WRITE_TOOLS, ...DIR_CHANGE_TOOLS])
const DELIVERY_TOOLS = new Set(['present'])
const GIT_METADATA = '.git'
const WORKTREES_CONTROL = '.dsh-worktrees'

const denial = message => `${FILE_BOUNDARY_ISSUE}${message}`
const nonEmpty = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
const fold = path => (process.platform === 'win32' ? path.toLowerCase() : path)
const samePath = (a, b) => fold(a) === fold(b)
const isWithin = (inner, outer) => within(inner, outer)

function expandHomeText(text) {
  if (typeof text !== 'string') return text
  if (text === '~') return process.env.HOME ?? text
  if (/^~[\\/]/.test(text)) return join(process.env.HOME ?? '', text.slice(2))
  return text
}

function realDirSync(target) {
  if (!nonEmpty(target)) return undefined
  let real
  try { real = realpathSync(target) } catch { return undefined }
  try { return statSync(real).isDirectory() ? real : undefined } catch { return undefined }
}

// The target of a path argument as DSH's fs service would resolve it: a
// relative path joins the Session's directory, `..` follows the real file
// system (so `link/..` escapes through the link), existing symlinks resolve to
// their target, and a missing tail resolves from its deepest existing ancestor.
function resolvePath(cwd, raw) {
  if (!nonEmpty(raw)) return { error: 'the file path is missing' }
  const expanded = expandHomeText(raw)
  // Never pre-normalize a path containing `..`: `link/..` must be walked by the
  // filesystem against the link's target, not collapsed lexically. A missing
  // path without `..` gets lexical normalization after its real ancestor is
  // known, like DSH's fs service does.
  const hasDotDot = /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(expanded)
  const absoluteCwd = isAbsolute(cwd) ? cwd : resolve(cwd)
  const display = isAbsolute(expanded)
    ? (hasDotDot ? expanded : resolve(expanded))
    : (hasDotDot
      ? (isAbsolute(cwd) ? `${absoluteCwd.replace(/[\\/]+$/, '')}${sep}${expanded}` : `${resolve('.').replace(/[\\/]+$/, '')}${sep}${expanded}`)
      : (isAbsolute(cwd) ? join(absoluteCwd, expanded) : resolve(expanded)))
  let real
  try {
    real = realpathSync(display)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return { error: 'the file path cannot be resolved' }
    const rest = [basename(display)]
    let at = dirname(display)
    for (;;) {
      let found
      try { found = realpathSync(at) } catch { found = undefined }
      if (found !== undefined) { real = resolve(found, ...rest); break }
      const parent = dirname(at)
      if (parent === at) { real = display; break }
      rest.unshift(basename(at))
      at = parent
    }
  }
  return { display, real }
}

// Resolve the Session identity and its owner (Bot + optional group room).
export function sessionScopeOf(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return { error: 'the Session is unknown' }
  if (typeof rt?.isBotSession !== 'function' || !rt.isBotSession(sessionId)) {
    return { error: 'this Session is not a Bot Session' }
  }
  const botId = typeof rt.selfOf === 'function' ? rt.selfOf(sessionId) : undefined
  if (typeof botId !== 'string' || botId === '') return { error: 'the Session owner is unknown' }
  const bot = typeof rt.botOf === 'function' ? rt.botOf(botId) : undefined
  if (!bot || typeof bot !== 'object') return { error: 'the Session owner Bot is unknown' }
  return { bot, botId, owner: ownerOf(rt, sessionId, botId) }
}

function ownerOf(rt, sessionId, botId) {
  const group = rt.groupOwners?.get?.(sessionId)
  const task = rt.taskOwners?.get?.(sessionId)
  const roomId = group?.roomId ?? task?.roomId
  const room = roomId === undefined ? undefined : (rt.roomOf?.(roomId) ?? rt.state?.rooms?.[roomId])
  return { botId, roomId: roomId ?? undefined, room }
}

function roomMembersOf(room) {
  if (!room || typeof room !== 'object') return undefined
  if (!Array.isArray(room.members)) return undefined
  return room.members.filter(id => typeof id === 'string' && id !== '')
}

// Explicitly shared folders (set by the user, never automatic). Each entry:
// { path, bots?: string[], rooms?: string[], botId?: string, mode?: 'read'|'write' }.
function sharedDirsOf(rt) {
  const state = rt.state ?? {}
  return [
    ...(Array.isArray(state.sharedDirs) ? state.sharedDirs : []),
    ...(Array.isArray(state.folders?.shared) ? state.folders.shared : []),
    ...(Array.isArray(state.folders?.sharedDirs) ? state.folders.sharedDirs : []),
  ]
}

function sharedEntryLists(entry) {
  const bots = Array.isArray(entry.bots) ? entry.bots : (typeof entry.botId === 'string' ? [entry.botId] : [])
  const rooms = Array.isArray(entry.rooms) ? entry.rooms : []
  return { bots, rooms }
}

function sharedForBot(rt, botId, roomId) {
  const list = []
  for (const entry of sharedDirsOf(rt)) {
    if (!entry || typeof entry !== 'object' || !nonEmpty(entry.path)) continue
    const { bots, rooms } = sharedEntryLists(entry)
    const listed = bots.includes(botId) || (roomId !== undefined && rooms.includes(roomId))
    if (!listed) continue
    list.push({ path: entry.path, mode: entry.mode === 'write' ? 'write' : 'read' })
  }
  return list
}

function sharedForRoom(rt, roomId, realPath) {
  for (const entry of sharedDirsOf(rt)) {
    if (!entry || typeof entry !== 'object' || !nonEmpty(entry.path)) continue
    const { bots, rooms } = sharedEntryLists(entry)
    const listed = rooms.includes(roomId) || bots.includes(`room:${roomId}`)
    if (!listed) continue
    const real = realDirSync(entry.path)
    if (real !== undefined && isWithin(realPath, real)) return true
  }
  return false
}

/**
 * Authorized folder roots of a Session, or `{ error }` when the zone cannot be
 * verified. Each root is a real directory: `{ path, mode: 'read'|'write' }`.
 */
export function authorizedFolders(rt, sessionId, extra = {}) {
  const scope = sessionScopeOf(rt, sessionId)
  if (scope.error !== undefined) return { error: scope.error }
  const { bot, botId, owner } = scope
  const room = owner.room
  const roots = []
  const addRoot = (path, mode) => {
    const real = realDirSync(path)
    if (real === undefined) return false
    const existing = roots.find(root => samePath(root.path, real))
    if (existing === undefined) roots.push({ path: real, mode })
    else if (mode === 'write') existing.mode = 'write'
    return true
  }
  // A group's folder holds every member there (a member's own pick in that
  // group outranks the Bot's folder; a group folder outranks both). The
  // Session's resolved working folder is the effective one; a folder configured
  // there that no longer resolves refuses instead of widening to the Team folder.
  const roomDir = room?.workDir
  const memberDir = room !== undefined && botId !== undefined && Object.hasOwn(room.memberDirs ?? {}, botId)
    ? room.memberDirs[botId]
    : undefined
  const ownDir = bot.workDir
  const configured = [roomDir, memberDir, ownDir].find(dir => dir !== undefined && dir !== null)
  let configuredWhat = configured === undefined ? undefined : (roomDir === configured ? 'group folder' : memberDir === configured ? 'group member folder' : 'Bot folder')
  let primary
  // The Session's working folder as DSH reports it is the zone DSH's own
  // sandbox scopes; a configured Bot/group folder wins when the Session header
  // is absent (an unconfigured Session keeps the folder DSH opened it in).
  if (configured !== undefined) primary = configured ?? memberDir ?? roomDir
  if (primary === undefined && nonEmpty(extra.sessionCwd)) primary = extra.sessionCwd
  if (primary === undefined && typeof rt.sessionFolder === 'function') {
    try {
      primary = rt.sessionFolder({ id: sessionId, botId, header: { cwd: undefined } })
    } catch { primary = undefined }
  }
  if (primary === undefined && typeof rt.workDirOf === 'function') {
    try {
      primary = rt.workDirOf({ botId, roomId: room?.id })
    } catch { primary = undefined }
  }
  if (primary === undefined) {
    // The Team workspace: its saved folder (made again at the next turn by the
    // roster, or the plugin's own default which holds real files), else the
    // Session id itself for id-keyed teams whose root Session is the team folder.
    let team
    try { team = typeof rt.teamFolder === 'function' ? rt.teamFolder() : undefined } catch { team = undefined }
    if (team === undefined && configured === undefined) {
      try { team = typeof rt.defaultTeamFolder === 'function' ? rt.defaultTeamFolder() : undefined } catch { team = undefined }
    }
    if (team === undefined) team = sessionId
    primary = team
  }
  if (primary === undefined || !addRoot(primary, 'write')) {
    return { error: configuredWhat === undefined ? 'the working folder is not configured or cannot be verified' : `the configured ${configuredWhat} is unavailable` }
  }

  // Extra folders explicitly approved for the Bot or the group.
  let extras = []
  try {
    if (typeof rt.extraDirsOf === 'function') extras = rt.extraDirsOf({ botId, roomId: room?.id }) ?? []
  } catch { extras = [] }
  for (const extra of extras) {
    if (extra === undefined || extra === null) continue
    addRoot(extra, 'write')
  }
  // Shared folders with explicit members and their read/write scope.
  for (const shared of sharedForBot(rt, botId, room?.id)) {
    const real = realDirSync(shared.path)
    if (real === undefined) continue
    const existing = roots.find(root => samePath(root.path, real))
    if (existing === undefined) roots.push({ path: real, mode: shared.mode })
    else if (shared.mode === 'write') existing.mode = 'write'
  }
  // Temporary secret files the Bot itself was given (delivery='file',
  // Shell File Mode): its own sub-folder only, and an explicit approved extra
  // folder. host-guard still fences the secret store as a whole.
  const secretRoots = []
  const homeOf = nonEmpty(rt.home) ? rt.home : undefined
  if (homeOf !== undefined && botId !== undefined) {
    const ownSecret = realDirSync(join(homeOf, 'secret-files', botId))
    if (ownSecret !== undefined) secretRoots.push({ path: ownSecret, mode: 'read', secret: true })
  }
  if (secretRoots.length > 0) roots.push(...secretRoots)
  if (roots.length === 0) return { error: 'no authorized folder can be verified' }
  return { roots, botId, owner, bot, configured: configured !== undefined || memberDir !== undefined || roomDir !== undefined }
}

function findRoot(roots, realPath) {
  return roots.find(root => isWithin(realPath, root.path))
}

function registeredWorkspaceDirs(rt) {
  const out = []
  const registry = serviceOf(rt?.ctx, 'workspaceRegistry')
  if (registry !== undefined && registry !== null) {
    let list = []
    try {
      if (typeof registry.list === 'function') list = registry.list() ?? []
    } catch { list = [] }
    for (const ws of Array.isArray(list) ? list : []) {
      const mainDir = workspaceMainDirectory(registry, ws)
      if (!nonEmpty(mainDir)) continue
      const real = realDirSync(mainDir)
      if (real !== undefined) out.push(real)
    }
  }
  if (typeof rt?.teamFolder === 'function') {
    try {
      const team = rt.teamFolder()
      const real = realDirSync(team)
      if (real !== undefined) out.push(real)
    } catch { /* ignore */ }
  }
  return out
}

function isChiefReadSession(rt, sessionId, authScope) {
  if (authScope?.error === undefined && authScope?.botId !== undefined) {
    return isChiefBot(rt, authScope.botId)
  }
  const sessionScope = sessionScopeOf(rt, sessionId)
  if (sessionScope.error !== undefined) return false
  return isChiefBot(rt, sessionScope.botId)
}

function chiefReadScope(rt, sessionId, authScope) {
  const sessionScope = authScope?.error === undefined ? authScope : sessionScopeOf(rt, sessionId)
  if (sessionScope.error !== undefined) return { error: sessionScope.error }
  const roots = []
  const addReadRoot = (candidate) => {
    const real = realDirSync(candidate)
    if (real === undefined) return
    if (!roots.some(root => samePath(root.path, real))) roots.push({ path: real, mode: 'read' })
  }
  const addSecretRoot = (candidate) => {
    const real = realDirSync(candidate)
    if (real === undefined) return
    if (!roots.some(root => root.secret === true && samePath(root.path, real))) {
      roots.unshift({ path: real, mode: 'read', secret: true })
    }
  }
  if (authScope?.error === undefined && Array.isArray(authScope.roots)) {
    for (const root of authScope.roots) {
      if (root?.secret === true) {
        addSecretRoot(root.path)
        continue
      }
      addReadRoot(root.path)
    }
  }
  if (nonEmpty(rt?.home) && sessionScope.botId !== undefined) {
    addSecretRoot(join(rt.home, 'secret-files', sessionScope.botId))
  }
  for (const wsDir of registeredWorkspaceDirs(rt)) addReadRoot(wsDir)
  addReadRoot(homedir())
  if (roots.length === 0) return { error: 'no readable folder can be verified' }
  return {
    roots,
    botId: sessionScope.botId,
    owner: sessionScope.owner,
    bot: sessionScope.bot,
    configured: authScope?.configured === true,
    configuredBroken: authScope?.error !== undefined,
    configuredError: authScope?.error,
    chiefReadOnly: true,
  }
}

function insideProtectedComponent(rootPath, realPath) {
  const rel = relative(rootPath, realPath)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel.split(sep).find(part => fold(part) === GIT_METADATA || fold(part) === WORKTREES_CONTROL)
}

const RENDER_OUTPUT_KEYS = ['output', 'output_path', 'target']

function isStagedInboxSegment(part) {
  return part !== '' && part.toLowerCase().replace(/[. ]+$/u, '') === STAGED_INBOX_COMPONENT
}

function insideStagedInbox(rootPath, targetPath) {
  const rel = relative(rootPath, targetPath)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return rel.split(sep).some(isStagedInboxSegment)
}

function hasStagedInboxSegment(targetPath) {
  return typeof targetPath === 'string' && targetPath.split(/[\\/]/).some(isStagedInboxSegment)
}

function isRenderOutputTarget(name, args, effectiveCwd, rawCandidate, resolvedReal) {
  if (name !== 'document_render') return false
  for (const key of RENDER_OUTPUT_KEYS) {
    const outRaw = args?.[key]
    if (!nonEmpty(outRaw)) continue
    if (outRaw === rawCandidate) return true
    const outResolved = nonEmpty(effectiveCwd)
      ? resolvePath(effectiveCwd, outRaw)
      : (isAbsolute(outRaw) ? resolvePath(dirname(resolve(expandHomeText(outRaw))), outRaw) : { error: 'relative' })
    if (outResolved.error === undefined && resolvedReal !== undefined && samePath(outResolved.real, resolvedReal)) {
      return true
    }
  }
  return false
}

function hardLinked(realPath) {
  try {
    const info = lstatSync(realPath)
    return info.isFile() && info.nlink > 1
  } catch { return false }
}

function sessionHeaderCwd(exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd ?? exec?.agent?.session?.cwd
    return nonEmpty(cwd) ? cwd : undefined
  } catch { return undefined }
}

function sessionCwdOf(rt, sessionId, agent) {
  try {
    const fromSession = typeof rt.sessionFolder === 'function'
      ? rt.sessionFolder(agent?.session ?? { id: sessionId })
      : undefined
    if (nonEmpty(fromSession)) return fromSession
  } catch { /* fall through */ }
  try {
    const fromAgent = agent?.session?.header?.cwd
    if (nonEmpty(fromAgent)) return fromAgent
  } catch { /* fall through */ }
  return undefined
}

function checkTarget(roots, cwd, raw, { write = false, chiefReadOnly = false, allowOwnSecretRead = false, rt } = {}) {
  const resolved = resolvePath(cwd, raw)
  if (resolved.error !== undefined) {
    if (chiefReadOnly && isProtectedPath(raw, { cwd, rt })) {
      return { error: 'direct access to protected host data or credential paths is denied' }
    }
    return resolved
  }
  const ownSecretRoot = (!write && allowOwnSecretRead)
    ? roots.find(r => r?.secret === true && isWithin(resolved.real, r.path))
    : undefined
  if (chiefReadOnly && ownSecretRoot === undefined && (
    isProtectedPath(raw, { cwd, rt })
    || isProtectedPath(resolved.display, { cwd, rt })
    || isProtectedPath(resolved.real, { cwd, rt })
  )) {
    return { error: 'direct access to protected host data or credential paths is denied' }
  }
  const root = ownSecretRoot ?? findRoot(roots, resolved.real)
  if (root === undefined) return { error: OUTSIDE_FOLDERS_ERROR }
  if (write && (root.mode !== 'write' || root.secret === true)) return { error: 'the authorized folder is read-only' }
  if (write && (insideStagedInbox(root.path, resolved.real) || insideStagedInbox(root.path, resolved.display) || hasStagedInboxSegment(resolved.real) || hasStagedInboxSegment(resolved.display))) {
    return { error: 'staged inbox files are read-only; copy the file to a writable path before modifying it' }
  }
  const protectedPart = insideProtectedComponent(root.path, resolved.real)
  if (protectedPart !== undefined) return { error: `direct access to protected path "${protectedPart}" is not available` }
  if (hardLinked(resolved.real)) return { error: 'hard-linked files are not available' }
  return { real: resolved.real, root }
}

// A path with `..` segments is resolved by the OS (symlinks followed, `..`
// applied to the link target), while Node's own resolver normalizes `..`
// lexically. Refuse any `..` step whose physical target leaves all authorized roots.
function pathEscapes(roots, cwd, raw) {
  const expanded = expandHomeText(raw)
  const parts = expanded.split(/[\\/]/)
  const winDrive = /^[A-Za-z]:/.exec(expanded)
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] !== '..') continue
    let prefix
    if (i === 0) {
      prefix = isAbsolute(expanded) ? (winDrive ? `${winDrive[0]}${sep}` : sep) : cwd
    } else {
      const head = parts.slice(0, i).join(sep)
      if (isAbsolute(expanded)) {
        prefix = winDrive && i === 1 && head === winDrive[0] ? `${winDrive[0]}${sep}` : (head || sep)
      } else {
        prefix = join(cwd, head)
      }
    }
    let physical
    try {
      physical = realpathSync(prefix)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
      return true
    }
    const walked = resolve(physical, '..')
    if (findRoot(roots, walked) === undefined) return true
  }
  return false
}

function checkSearchPattern(cwd, baseReal, pattern, roots, { chiefReadOnly = false, rt } = {}) {
  if (typeof pattern !== 'string' || pattern.trim() === '' || pattern.includes('\0')) return { error: 'the search pattern is invalid' }
  if (/^(?:~($|[\\/]))/.test(pattern)) return { error: 'the search pattern may not expand a home directory' }
  if (chiefReadOnly && isProtectedPath(pattern, { cwd: baseReal, rt })) {
    return { error: 'the search pattern may not target protected host data or credential paths' }
  }
  const segments = pattern.split(/[\\/]/)
  if (segments.some(segment => segment.includes('..'))) {
    return { error: 'the search pattern may not traverse parent directories' }
  }
  if (segments.some(part => fold(part) === GIT_METADATA || fold(part) === WORKTREES_CONTROL)) {
    return { error: 'the search pattern may not target protected Git or managed worktree metadata' }
  }
  // A relative pattern without a separator only matches basenames inside the search base.
  if (!isAbsolute(pattern) && !pattern.includes('/') && !pattern.includes('\\')) return undefined
  const origin = isAbsolute(pattern) ? resolve(expandHomeText(pattern)) : join(baseReal, pattern)
  if (origin.split(/[\\/]/).some(part => fold(part) === GIT_METADATA || fold(part) === WORKTREES_CONTROL)) {
    return { error: 'the search pattern may not target protected Git or managed worktree metadata' }
  }
  // The static directory before the first glob metacharacter must be inside an
  // authorized root, so a pattern cannot walk out of it.
  const magicAt = pattern.search(/[*?[\]{}()!+@]/)
  let staticDir
  if (magicAt === -1) staticDir = origin
  else if (magicAt === 0 || pattern.slice(0, magicAt).endsWith('/') || pattern.slice(0, magicAt).endsWith('\\')) {
    staticDir = isAbsolute(pattern) ? dirname(origin) : baseReal
  } else staticDir = dirname(origin)
  const resolved = resolvePath(baseReal, staticDir)
  if (resolved.error !== undefined) return resolved
  if (findRoot(roots, resolved.real) === undefined) return { error: 'the search pattern is outside the authorized folders' }
  return undefined
}

function targetsOf(name, args) {
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    const value = args?.file_path ?? args?.path
    return nonEmpty(value) ? { paths: [value] } : { error: 'the file path is missing' }
  }
  if (name === 'str_replace_editor') {
    return nonEmpty(args?.path) ? { paths: [args.path] } : { error: 'the file path is missing' }
  }
  if (DIR_CHANGE_TOOLS.has(name)) {
    const value = args?.path ?? args?.directory ?? args?.cwd
    return nonEmpty(value) ? { paths: [value] } : undefined
  }
  if (name === 'document_convert' || name === 'document_recalculate' || name === 'document_render') {
    const found = []
    for (const key of ['path', 'file_path', 'input', 'input_path', 'output', 'output_path', 'source', 'target']) {
      if (nonEmpty(args?.[key])) found.push(args[key])
    }
    return found.length > 0 ? { paths: found } : { error: 'the document path is missing' }
  }
  if (name === 'glob') {
    const where = typeof args?.path === 'string' && args.path !== '' ? args.path : '.'
    return { search: true, where, pathPatterns: typeof args?.pattern === 'string' ? [args.pattern] : [] }
  }
  if (name === 'grep') {
    const where = typeof args?.path === 'string' && args.path !== '' ? args.path : '.'
    const pathPatterns = [args?.glob, args?.include].filter(value => typeof value === 'string' && value.trim() !== '')
    return { search: true, where, pathPatterns }
  }
  if (name === 'apply_patch') {
    if (typeof args?.input !== 'string' || args.input.trim() === '') {
      return { error: 'the patch cannot be verified' }
    }
    // File targets come from the patch headers themselves; the host parser
    // (native-targets) also names the `Move to` destination. Without the
    // parser, the header scan still yields every target it can name.
    const headerPaths = []
    // A context line beginning with a space is not a patch command.
    const header = /^\*\*\* (?:Add File|Update File|Delete File|Move to): *(.*?)[ \t]*$/gm
    for (const match of args.input.matchAll(header)) headerPaths.push(match[1])
    let targets = fileTargetsOf(name, args)
    if (targets.length === 0) targets = headerPaths
    if (targets.length === 0) return { error: 'the patch targets cannot be verified' }
    // Every header path must also be covered, so a parser difference cannot
    // smuggle an extra move/add/delete target past the check.
    return { paths: [...targets, ...headerPaths] }
  }
  return { error: `the "${name}" tool is not a file tool` }
}

function createAttachmentContentMatcher(attachments, realTargetPath) {
  const matchesRef = (kind, ref) => {
    if (!ref || typeof ref !== 'object') return false
    let hostPath
    try {
      hostPath = kind === 'image' ? attachments.imageHostPath?.(ref) : attachments.fileHostPath?.(ref)
    } catch { return false }
    if (!nonEmpty(hostPath)) return false
    let realHostPath
    try { realHostPath = realpathSync(hostPath) } catch { return false }
    return samePath(realTargetPath, realHostPath)
  }
  const matchesContent = (content) => {
    if (!Array.isArray(content)) return false
    for (const block of content) {
      if ((block?.type === 'file' || block?.type === 'image') && block.attachment !== undefined) {
        if (matchesRef(block.type, block.attachment)) return true
      }
    }
    return false
  }
  return { matchesRef, matchesContent }
}

function resolveSessionSegmentBound(rt, sessionId, owner) {
  const extOwner = rt?.externalOwners?.get?.(sessionId) ?? rt?.externalPastOwners?.get?.(sessionId)
  if (extOwner !== undefined) {
    const thread = typeof extOwner.threadId === 'string' && extOwner.threadId !== ''
      ? rt?.state?.externalSessions?.[extOwner.threadId]
      : undefined
    if (thread && typeof thread === 'object') {
      if (thread.sessionId === sessionId) return undefined
      if (Array.isArray(thread.segments)) {
        const seg = thread.segments.find(item => item?.sessionId === sessionId)
        if (Number.isInteger(seg?.throughSeq)) return seg.throughSeq
      }
    }
    return undefined
  }
  if (owner?.room !== undefined) {
    if (owner.room.sessions?.[owner.botId] === sessionId) return undefined
    const segs = owner.room.segments?.[owner.botId]
    if (Array.isArray(segs)) {
      const seg = segs.find(item => item?.sessionId === sessionId)
      if (Number.isInteger(seg?.throughSeq)) return seg.throughSeq
    }
    return undefined
  }
  const taskOwner = rt?.taskOwners?.get?.(sessionId)
  if (taskOwner !== undefined) {
    const tasks = rt?.botOf?.(taskOwner.botId)?.tasks
    const task = Array.isArray(tasks)
      ? tasks.find(item => item?.id === taskOwner.taskId || item?.sessionId === sessionId)
      : undefined
    if (task && typeof task === 'object') {
      if (task.sessionId === sessionId) return undefined
      if (Array.isArray(task.segments)) {
        const seg = task.segments.find(item => item?.sessionId === sessionId)
        if (Number.isInteger(seg?.throughSeq)) return seg.throughSeq
      }
    }
    return undefined
  }
  const botId = owner?.botId ?? rt?.selfOf?.(sessionId)
  if (typeof botId === 'string' && botId !== '') {
    if (rt?.chatOf?.(botId) === sessionId) return undefined
    if (typeof rt?.partsOf === 'function') {
      let parts = []
      try { parts = rt.partsOf(botId) ?? [] } catch { parts = [] }
      const part = parts.find(item => item?.sessionId === sessionId)
      if (Number.isInteger(part?.throughSeq)) return part.throughSeq
    }
  }
  return undefined
}

/**
 * Whether `realTargetPath` exactly matches a file or image attachment delivered
 * inside the current Session's authorized history (or its group's `room.log`).
 * Hard-linked files are permitted here because `@deepseek-ai/dsh-attachment-local`
 * publishes content-addressed attachments as read-only hard links (`nlink >= 2`).
 */
export function isAuthorizedSessionAttachmentPath(rt, sessionId, realTargetPath, { owner, agentSession } = {}) {
  if (!nonEmpty(realTargetPath)) return false
  const attachments = rt?.ctx?.get?.('attachments')
  if (!attachments || (typeof attachments.fileHostPath !== 'function' && typeof attachments.imageHostPath !== 'function')) {
    return false
  }
  if (owner?.room !== undefined && rt?.groupVaultUnavailable?.() === true) return false

  const { matchesRef, matchesContent } = createAttachmentContentMatcher(attachments, realTargetPath)

  const visitedBounds = new Map()
  const matchesSession = (session, throughSeq) => {
    if (!session || typeof session !== 'object') return false
    const bounded = Number.isInteger(throughSeq)
    if (bounded && throughSeq < 0) return false
    const effectiveBound = bounded ? throughSeq : Infinity
    const prevBound = visitedBounds.get(session)
    if (prevBound !== undefined && prevBound >= effectiveBound) return false
    visitedBounds.set(session, prevBound === undefined ? effectiveBound : Math.max(prevBound, effectiveBound))
    if (typeof session.eventAt === 'function' && session.surface?.nodes) {
      try {
        const nodes = [...session.surface.nodes]
        for (let i = nodes.length - 1; i >= 0; i -= 1) {
          const node = nodes[i]
          const nodeSeq = typeof node === 'number' ? node : node?.seq
          if (bounded && Number.isInteger(nodeSeq) && nodeSeq > throughSeq) continue
          const event = session.eventAt(node)
          const evSeq = Number.isInteger(event?.seq) ? event.seq : nodeSeq
          if (bounded && (!Number.isInteger(evSeq) || evSeq > throughSeq)) continue
          if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
          const derived = session.deriveEventMessage?.(event)
          if (matchesContent(derived?.content) || matchesContent(event.data?.content) || matchesContent(event.data?.message?.content)) {
            return true
          }
        }
      } catch { /* fall through only for unbounded sessions */ }
    }
    if (!bounded && typeof session.deriveMessages === 'function') {
      try {
        const messages = session.deriveMessages()
        if (Array.isArray(messages)) {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (matchesContent(messages[i]?.content)) return true
          }
        }
      } catch { /* ignore unreadable derived history */ }
    }
    if (!bounded && Array.isArray(session.messages)) {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        if (matchesContent(session.messages[i]?.content)) return true
      }
    }
    return false
  }

  const selfBound = resolveSessionSegmentBound(rt, sessionId, owner)
  const sessions = rt?.ctx?.get?.('sessions')
  if (matchesSession(agentSession, selfBound)) return true
  if (matchesSession(rt?.ctx?.get?.('agents')?.get?.(sessionId)?.session, selfBound)) return true
  if (matchesSession(sessions?.get?.(sessionId), selfBound)) return true

  const extOwner = rt?.externalOwners?.get?.(sessionId) ?? rt?.externalPastOwners?.get?.(sessionId)
  if (extOwner !== undefined) {
    const thread = typeof extOwner.threadId === 'string' && extOwner.threadId !== ''
      ? rt?.state?.externalSessions?.[extOwner.threadId]
      : undefined
    if (thread && typeof thread === 'object') {
      if (typeof thread.sessionId === 'string' && thread.sessionId !== '') {
        if (matchesSession(sessions?.get?.(thread.sessionId), undefined)) return true
      }
      if (Array.isArray(thread.segments)) {
        for (const seg of thread.segments) {
          if (typeof seg?.sessionId === 'string' && seg.sessionId !== '') {
            if (matchesSession(sessions?.get?.(seg.sessionId), seg?.throughSeq)) return true
          }
        }
      }
    }
    return false
  }

  if (owner?.room !== undefined) {
    const liveRoomSid = owner.room.sessions?.[owner.botId]
    if (typeof liveRoomSid === 'string' && liveRoomSid !== '') {
      if (matchesSession(sessions?.get?.(liveRoomSid), undefined)) return true
    }
    const roomSegs = owner.room.segments?.[owner.botId]
    if (Array.isArray(roomSegs)) {
      for (const seg of roomSegs) {
        if (typeof seg?.sessionId === 'string' && seg.sessionId !== '') {
          if (matchesSession(sessions?.get?.(seg.sessionId), seg?.throughSeq)) return true
        }
      }
    }
  } else {
    const taskOwner = rt?.taskOwners?.get?.(sessionId)
    if (taskOwner !== undefined) {
      const tasks = rt?.botOf?.(taskOwner.botId)?.tasks
      const task = Array.isArray(tasks)
        ? tasks.find(item => item?.id === taskOwner.taskId || item?.sessionId === sessionId)
        : undefined
      if (task && typeof task === 'object') {
        if (typeof task.sessionId === 'string' && task.sessionId !== '') {
          if (matchesSession(sessions?.get?.(task.sessionId), undefined)) return true
        }
        if (Array.isArray(task.segments)) {
          for (const seg of task.segments) {
            if (typeof seg?.sessionId === 'string' && seg.sessionId !== '') {
              if (matchesSession(sessions?.get?.(seg.sessionId), seg?.throughSeq)) return true
            }
          }
        }
      }
    } else if (typeof rt?.partsOf === 'function') {
      const botId = owner?.botId ?? rt?.selfOf?.(sessionId)
      if (typeof botId === 'string' && botId !== '') {
        let parts = []
        try { parts = rt.partsOf(botId) ?? [] } catch { parts = [] }
        if (rt?.chatOf?.(botId) === sessionId || parts.some(part => part?.sessionId === sessionId)) {
          for (const part of parts) {
            if (typeof part?.sessionId !== 'string' || part.sessionId === '') continue
            if (matchesSession(sessions?.get?.(part.sessionId), part?.throughSeq)) return true
          }
        }
      }
    }
  }

  if (owner?.room !== undefined && Array.isArray(owner.room.log)) {
    for (let i = owner.room.log.length - 1; i >= 0; i -= 1) {
      const line = owner.room.log[i]
      if (Array.isArray(line?.files) && line.files.some(ref => matchesRef('file', ref))) return true
      if (Array.isArray(line?.images) && line.images.some(ref => matchesRef('image', ref))) return true
    }
  }

  return false
}

export async function isAuthorizedSessionAttachmentPathAsync(rt, sessionId, realTargetPath, { owner, agentSession, signal } = {}) {
  if (isAuthorizedSessionAttachmentPath(rt, sessionId, realTargetPath, { owner, agentSession })) return true
  if (!nonEmpty(realTargetPath) || typeof rt?.eventsBackwards !== 'function') return false
  const attachments = rt?.ctx?.get?.('attachments')
  if (!attachments || (typeof attachments.fileHostPath !== 'function' && typeof attachments.imageHostPath !== 'function')) {
    return false
  }
  if (owner?.room !== undefined && rt?.groupVaultUnavailable?.() === true) return false

  const orderedSegments = []
  const seen = new Set()
  const addSegment = (sid, throughSeq) => {
    if (typeof sid !== 'string' || sid === '' || seen.has(sid)) return
    seen.add(sid)
    orderedSegments.push({ sessionId: sid, throughSeq: Number.isInteger(throughSeq) ? throughSeq : undefined })
  }

  const selfBound = resolveSessionSegmentBound(rt, sessionId, owner)
  const extOwner = rt?.externalOwners?.get?.(sessionId) ?? rt?.externalPastOwners?.get?.(sessionId)
  if (extOwner !== undefined) {
    const thread = typeof extOwner.threadId === 'string' && extOwner.threadId !== ''
      ? rt?.state?.externalSessions?.[extOwner.threadId]
      : undefined
    if (thread && typeof thread === 'object') {
      addSegment(thread.sessionId, undefined)
      if (Array.isArray(thread.segments)) {
        for (let i = thread.segments.length - 1; i >= 0; i -= 1) {
          addSegment(thread.segments[i]?.sessionId, thread.segments[i]?.throughSeq)
        }
      }
    }
  } else if (owner?.room !== undefined) {
    addSegment(sessionId, selfBound)
    addSegment(owner.room.sessions?.[owner.botId], undefined)
    const segs = owner.room.segments?.[owner.botId]
    if (Array.isArray(segs)) {
      for (let i = segs.length - 1; i >= 0; i -= 1) {
        addSegment(segs[i]?.sessionId, segs[i]?.throughSeq)
      }
    }
  } else {
    const taskOwner = rt?.taskOwners?.get?.(sessionId)
    if (taskOwner !== undefined) {
      addSegment(sessionId, selfBound)
      const tasks = rt?.botOf?.(taskOwner.botId)?.tasks
      const task = Array.isArray(tasks)
        ? tasks.find(item => item?.id === taskOwner.taskId || item?.sessionId === sessionId)
        : undefined
      if (task && typeof task === 'object') {
        addSegment(task.sessionId, undefined)
        if (Array.isArray(task.segments)) {
          for (let i = task.segments.length - 1; i >= 0; i -= 1) {
            addSegment(task.segments[i]?.sessionId, task.segments[i]?.throughSeq)
          }
        }
      }
    } else {
      addSegment(sessionId, selfBound)
      const botId = owner?.botId ?? rt?.selfOf?.(sessionId)
      if (typeof botId === 'string' && botId !== '' && typeof rt?.partsOf === 'function') {
        let parts = []
        try { parts = rt.partsOf(botId) ?? [] } catch { parts = [] }
        if (rt?.chatOf?.(botId) === sessionId || parts.some(part => part?.sessionId === sessionId)) {
          for (let i = parts.length - 1; i >= 0; i -= 1) {
            addSegment(parts[i]?.sessionId, parts[i]?.throughSeq)
          }
        }
      }
    }
  }

  if (orderedSegments.length === 0) return false
  const { matchesContent } = createAttachmentContentMatcher(attachments, realTargetPath)
  const scanSignal = signal ?? AbortSignal.timeout(5_000)
  for (const seg of orderedSegments) {
    try {
      for await (const event of rt.eventsBackwards(seg.sessionId, scanSignal, Infinity, undefined, seg.throughSeq)) {
        if (Number.isInteger(seg.throughSeq)) {
          if (seg.throughSeq < 0 || !Number.isInteger(event?.seq) || event.seq > seg.throughSeq) continue
        }
        if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
        if (matchesContent(event.data?.content) || matchesContent(event.data?.message?.content)) return true
      }
    } catch { /* ignore unreadable segment and continue */ }
  }
  return false
}

async function allowColdAttachmentFileTool(rt, sessionId, exec, openProject) {
  if (openProject?.rejected === true) return false
  const name = exec?.name
  if (!SESSION_ATTACHMENT_READ_TOOLS.has(name)) return false
  const headerCwd = sessionHeaderCwd(exec)
  const sessionCwd = headerCwd ?? openProject?.cwd
  const scope = authorizedFolders(rt, sessionId, { sessionCwd })
  const auth = (FILE_READ_TOOLS.has(name) && isChiefReadSession(rt, sessionId, scope))
    ? chiefReadScope(rt, sessionId, scope)
    : scope
  if (auth.error !== undefined) return false
  const args = exec?.arguments !== undefined ? exec.arguments : (exec?.args ?? {})
  const targets = targetsOf(name, args)
  if (!targets || targets.error !== undefined || targets.search === true || !Array.isArray(targets.paths)) return false
  const cwd = (nonEmpty(exec?.agent?.session?.header?.cwd) ? exec.agent.session.header.cwd : undefined)
    ?? sessionCwdOf(rt, sessionId, exec?.agent)
    ?? auth.roots[0]?.path
  if (nonEmpty(cwd)) {
    for (const raw of targets.paths) {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(raw) && pathEscapes(auth.roots, cwd, raw)) return false
    }
  }
  if (!nonEmpty(cwd) || auth.configuredBroken === true) {
    for (const raw of targets.paths) {
      if (!isAbsolute(raw)) return false
    }
  }
  const effectiveCwd = nonEmpty(cwd) ? cwd : auth.roots[0].path
  for (const raw of targets.paths) {
    const resolvedForOutput = name === 'document_render' ? resolvePath(effectiveCwd, raw) : undefined
    const isRenderOutput = isRenderOutputTarget(name, args, effectiveCwd, raw, resolvedForOutput?.error === undefined ? resolvedForOutput?.real : undefined)
    const checked = checkTarget(auth.roots, effectiveCwd, raw, { write: isRenderOutput, chiefReadOnly: auth.chiefReadOnly === true, rt })
    if (checked.error !== undefined) {
      if (isRenderOutput) return false
      const resolved = resolvedForOutput ?? resolvePath(effectiveCwd, raw)
      if (resolved.error !== undefined) return false
      const allowed = await isAuthorizedSessionAttachmentPathAsync(rt, sessionId, resolved.real, {
        owner: auth.owner,
        agentSession: exec?.agent?.session,
        signal: exec?.signal,
      })
      if (!allowed) return false
    }
  }
  if (!auth.chiefReadOnly && checkDeliveryAudience(rt, sessionId, exec, scope) !== undefined) return false
  return true
}

/**
 * Check one tool call against the Session owner's file zone. Returns undefined
 * when allowed, else a reason string.
 */
export function checkFileTool(rt, sessionId, exec, scope) {
  const name = exec?.name
  if (!FILE_TOOLS.has(name) && !DELIVERY_TOOLS.has(name)) return undefined
  const auth = scope ?? authorizedFolders(rt, sessionId, { sessionCwd: sessionHeaderCwd(exec) })
  if (auth.error !== undefined) return auth.error
  const { roots } = auth
  const chiefReadOnly = auth.chiefReadOnly === true
  const args = exec?.arguments !== undefined ? exec.arguments : (exec?.args ?? {})
  // The Session's own working folder for the ad-hoc checks: the Session's
  // header, else the effective zone's primary folder.
  const cwdOfSession = nonEmpty(exec?.agent?.session?.header?.cwd) ? exec.agent.session.header.cwd : undefined
  if (name === 'present') {
    const files = Array.isArray(args?.files) ? args.files : []
    if (files.length === 0) return 'present requires files'
    const cwd = sessionCwdOf(rt, sessionId, exec?.agent) ?? roots[0]?.path
    if (!nonEmpty(cwd)) return 'the Session working folder cannot be verified'
    for (const file of files) {
      if (typeof file?.path !== 'string' || file.path.trim() === '') return 'a presented file has no path'
      const checked = checkTarget(roots, cwd, file.path, { write: false })
      if (checked.error !== undefined) return checked.error
    }
    return undefined
  }
  const targets = targetsOf(name, args)
  if (targets === undefined) return undefined
  if (targets.error !== undefined) return targets.error
  const cwd = cwdOfSession ?? sessionCwdOf(rt, sessionId, exec?.agent) ?? roots[0]?.path
  // A `..` that leaves every authorized folder physically is refused before the
  // path is resolved: lexical escape plus a symlink or missing segment is
  // never a legitimate file inside the zone.
  if (!targets.search && Array.isArray(targets.paths) && nonEmpty(cwd)) {
    for (const raw of targets.paths) {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(raw) && pathEscapes(roots, cwd, raw)) return OUTSIDE_FOLDERS_ERROR
    }
  }
  // The Session working directory is a convenience, never a sandbox: when the
  // Session folder cannot be resolved, a relative path cannot be verified and
  // is refused; an absolute path is verified against the authorized roots.
  const strictCwd = nonEmpty(cwd)
    ? cwd
    : (() => {
        const fallback = [...roots].map(root => root.path).find(path => path !== undefined)
        return fallback
      })()
  if (targets.search === true) {
    if (name === 'glob' || name === 'grep') {
      const where = targets.where
      if (auth.configuredBroken === true && !isAbsolute(where)) return auth.configuredError
      // A search rooted at an explicit absolute path (the tool reads it as-is,
      // not relative to the Session folder) is checked against the roots, not
      // resolved against the Session cwd.
      const base = isAbsolute(where)
        ? checkTarget(roots, dirname(where), where, { write: false, chiefReadOnly, rt })
        : checkTarget(roots, strictCwd, where, { write: false, chiefReadOnly, rt })
      if (base.error !== undefined) return base.error
      if (chiefReadOnly && isAncestorOfProtectedRoot(base.real, { cwd: strictCwd, rt })) {
        return 'cannot search a directory that contains protected host data or credential folders — target a specific project directory instead'
      }
      for (const pathPattern of targets.pathPatterns ?? []) {
        const patternCheck = checkSearchPattern(strictCwd, base.real, pathPattern, roots, { chiefReadOnly, rt })
        if (patternCheck?.error !== undefined) return patternCheck.error
      }
      return undefined
    }
  }
  if (!nonEmpty(cwd) || auth.configuredBroken === true) {
    // Relative paths cannot be resolved without a verified Session working folder.
    for (const raw of targets.paths) {
      if (!isAbsolute(raw)) return auth.configuredBroken === true ? auth.configuredError : 'the Session working folder cannot be verified'
    }
  }
  const write = FILE_WRITE_TOOLS.has(name)
  const effectiveCwd = nonEmpty(cwd) ? cwd : roots[0].path
  for (const raw of targets.paths) {
    const resolvedForOutput = name === 'document_render' ? resolvePath(effectiveCwd, raw) : undefined
    const isRenderOutput = isRenderOutputTarget(name, args, effectiveCwd, raw, resolvedForOutput?.error === undefined ? resolvedForOutput?.real : undefined)
    const checked = checkTarget(roots, effectiveCwd, raw, { write: write || isRenderOutput, chiefReadOnly, allowOwnSecretRead: !write && !isRenderOutput, rt })
    if (checked.error !== undefined) {
      if (!write && !isRenderOutput && SESSION_ATTACHMENT_READ_TOOLS.has(name)) {
        const resolved = resolvedForOutput ?? resolvePath(effectiveCwd, raw)
        if (resolved.error === undefined && isAuthorizedSessionAttachmentPath(rt, sessionId, resolved.real, { owner: auth.owner, agentSession: exec?.agent?.session })) {
          continue
        }
      }
      return checked.error
    }
  }
  return undefined
}

function memberSessionOf(room, memberId) {
  const live = room?.sessions?.[memberId]
  if (typeof live === 'string' && live !== '') return live
  const segments = room?.segments?.[memberId]
  if (Array.isArray(segments)) {
    const last = segments.at(-1)?.sessionId
    if (typeof last === 'string' && last !== '') return last
  }
  return undefined
}

function memberCanReadRoomFile(rt, room, memberId, realPath) {
  const memberSession = memberSessionOf(room, memberId)
  if (memberSession !== undefined) {
    const memberAuth = authorizedFolders(rt, memberSession)
    if (memberAuth.error === undefined && memberAuth.roots.some(root => isWithin(realPath, root.path))) return true
    return false
  }
  // A member whose group session has not been lazily created yet shares the
  // group's configured folder, extra dirs, and explicit member shares.
  const memberBot = rt.botOf?.(memberId) ?? rt.state?.bots?.[memberId]
  if (!memberBot) return false
  const memberDir = Object.hasOwn(room.memberDirs ?? {}, memberId) ? room.memberDirs[memberId] : undefined
  const candidates = [room.workDir, memberDir, ...(memberDir === undefined && room.workDir === undefined ? [memberBot.workDir] : [])]
  if (typeof rt.extraDirsOf === 'function') {
    try { candidates.push(...(rt.extraDirsOf({ botId: memberId, roomId: room.id }) ?? [])) } catch { /* ignore */ }
  }
  for (const shared of sharedForBot(rt, memberId, room.id)) candidates.push(shared.path)
  for (const raw of candidates) {
    const real = realDirSync(raw)
    if (real !== undefined && isWithin(realPath, real)) return true
  }
  return false
}

function checkRoomFileAudience(rt, room, senderBotId, members, realPath) {
  if (sharedForRoom(rt, room.id, realPath)) return undefined
  // Files inside the group's own folder or group extra folders are shared by all members.
  const roomShared = [room.workDir, ...(Array.isArray(room.extraDirs) ? room.extraDirs : [])]
  if (roomShared.some(raw => { const real = realDirSync(raw); return real !== undefined && isWithin(realPath, real) })) {
    return undefined
  }
  for (const memberId of members) {
    if (memberId === senderBotId) continue
    if (!memberCanReadRoomFile(rt, room, memberId, realPath)) {
      return `the file is not shared with group member ${memberId}`
    }
  }
  return undefined
}

/**
 * Check a present/delivery call against the current receivers of the Session.
 * Returns undefined when every file may go to every receiver, else a reason.
 */
export function checkDeliveryAudience(rt, sessionId, exec, scope) {
  const name = exec?.name
  if (!DELIVERY_TOOLS.has(name)) return undefined
  const args = exec?.arguments !== undefined ? exec.arguments : (exec?.args ?? {})
  if (exec?.arguments?.audience !== undefined && exec.arguments.audience !== 'user') {
    return 'the delivery audience is unknown'
  }
  const files = Array.isArray(args?.files) ? args.files : []
  if (files.length === 0) return undefined
  const auth = scope ?? authorizedFolders(rt, sessionId, { sessionCwd: sessionHeaderCwd(exec) })
  if (auth.error !== undefined) return auth.error
  const owner = auth.owner ?? ownerOf(rt, sessionId, auth.botId)
  const room = owner.room
  if (room === undefined) return undefined
  const members = roomMembersOf(room)
  if (members === undefined || members.length === 0) return 'the receiving group has no verifiable members'
  if (!members.includes(auth.botId)) return 'the sending Bot is no longer a member of the receiving group'
  const cwd = sessionCwdOf(rt, sessionId, exec?.agent) ?? auth.roots[0]?.path
  if (!nonEmpty(cwd)) return 'the Session working folder cannot be verified'
  for (const file of files) {
    if (typeof file?.path !== 'string' || file.path.trim() === '') return 'a presented file has no path'
    const checked = checkTarget(auth.roots, cwd, file.path, { write: false })
    if (checked.error !== undefined) return checked.error
    const refusal = checkRoomFileAudience(rt, room, auth.botId, members, checked.real)
    if (refusal !== undefined) return refusal
  }
  return undefined
}

/**
 * A file handed from one Session to another (a delivery attachment or a
 * copied file): the receiver must be authorized for the file itself — its own
 * zone, a shared folder granted to it, or the same Bot's own zone.
 */
export function checkCrossSessionFile(rt, { fromSessionId, toSessionId, path: rawPath }) {
  if (!nonEmpty(rawPath)) return 'the file path is missing'
  const from = authorizedFolders(rt, fromSessionId)
  if (from.error !== undefined) return from.error
  const cwd = sessionCwdOf(rt, fromSessionId, undefined)
  if (!nonEmpty(cwd)) return 'the Session working folder cannot be verified'
  const checked = checkTarget(from.roots, cwd, rawPath, { write: false })
  if (checked.error !== undefined) return checked.error
  if (toSessionId === fromSessionId) return undefined
  const to = authorizedFolders(rt, toSessionId)
  if (to.error !== undefined) return to.error
  if (to.roots.some(root => isWithin(checked.real, root.path))) return undefined
  if (from.botId !== to.botId) {
    const shared = sharedForBot(rt, to.botId, to.owner?.room?.id)
    if (shared.some(entry => {
      const real = realDirSync(entry.path)
      return real !== undefined && isWithin(checked.real, real)
    })) return undefined
  }
  return 'the receiving Bot is not authorized for this file'
}

/**
 * Boundary check for one tool execution of a Bot Session.
 * `exec` carries `{ name, arguments, agent }`. Returns a refusal reason string
 * when refused, or undefined to pass.
 */
export function fileBoundaryRefusal(rt, sessionId, exec, openProject) {
  if (exec === undefined || exec === null) return undefined
  const name = exec.name
  if (!FILE_TOOLS.has(name) && !DELIVERY_TOOLS.has(name)) return undefined
  if (typeof sessionId !== 'string' || sessionId === '') return denial('the Session is unknown')
  try {
    if (openProject?.rejected === true) return denial('the working folder holds DeepSeek Harness data')
    const headerCwd = sessionHeaderCwd(exec)
    // The Session's working folder as DSH reports it is the zone DSH's own
    // sandbox scopes: a root Session working in its own open project folder
    // has that folder as its working folder. A configured Bot/group folder
    // broken on disk still refuses in authorizedFolders; a configured folder is
    // never replaced by the header (see there).
    const sessionCwd = headerCwd ?? openProject?.cwd
    const scope = authorizedFolders(rt, sessionId, { sessionCwd })
    if (FILE_READ_TOOLS.has(name) && isChiefReadSession(rt, sessionId, scope)) {
      const readScope = chiefReadScope(rt, sessionId, scope)
      if (readScope.error !== undefined) return denial(readScope.error)
      const fileRefusal = checkFileTool(rt, sessionId, exec, readScope)
      return fileRefusal === undefined ? undefined : denial(fileRefusal)
    }
    if (scope.error !== undefined) return denial(scope.error)
    const fileRefusal = checkFileTool(rt, sessionId, exec, scope)
    if (fileRefusal !== undefined) return denial(fileRefusal)
    const deliveryRefusal = checkDeliveryAudience(rt, sessionId, exec, scope)
    return deliveryRefusal === undefined ? undefined : denial(deliveryRefusal)
  } catch (error) {
    return denial(`the boundary could not be verified: ${String(error?.message ?? error)}`)
  }
}

/** Delivery guard for file hand-offs between Sessions (issue 07). */
export function deliveryBoundaryRefusal(rt, { fromSessionId, toSessionId, files = [] }) {
  try {
    for (const file of files) {
      const refusal = checkCrossSessionFile(rt, {
        fromSessionId,
        toSessionId,
        path: typeof file === 'string' ? file : file?.path,
      })
      if (refusal !== undefined) return denial(refusal)
    }
    return undefined
  } catch (error) {
    return denial(`the delivery boundary could not be verified: ${String(error?.message ?? error)}`)
  }
}

/**
 * Final delivery check for presented files (issue 07): a group card may be
 * posted only while its sender and every current receiver are still allowed
 * for the file; an unknown audience or a refused file returns a reason.
 */
export function presentDeliveryRefusal(rt, { sessionId, files = [], roomId = undefined }) {
  if (typeof sessionId !== 'string' || sessionId === '') return denial('the Session is unknown')
  if (!Array.isArray(files) || files.length === 0) return undefined
  const exec = { name: 'present', arguments: { files: files.map(file => ({ path: typeof file === 'string' ? file : file?.path })) } }
  try {
    const scope = authorizedFolders(rt, sessionId)
    if (scope.error !== undefined) return denial(scope.error)
    const fileRefusal = checkFileTool(rt, sessionId, exec, scope)
    if (fileRefusal !== undefined) return denial(fileRefusal)
    // A post_to_group from the Bot's own chat has no owner room on the sender
    // session. Check the TARGET room explicitly; otherwise a non-member could
    // bypass the recipient check by posting from a private chat.
    if (roomId !== undefined && roomId !== null) {
      const room = rt.roomOf?.(roomId) ?? rt.state?.rooms?.[roomId]
      if (!room) return denial('the receiving group cannot be verified')
      const members = roomMembersOf(room)
      if (!members || members.length === 0) return denial('the receiving group has no verifiable members')
      const senderBotId = typeof rt.selfOf === 'function' ? rt.selfOf(sessionId) : undefined
      if (!members.includes(senderBotId) && !rt.isMain?.(senderBotId)) return denial('the sender is not a member of the receiving group')
      const cwd = sessionCwdOf(rt, sessionId, undefined) ?? scope.roots[0]?.path
      if (!nonEmpty(cwd)) return denial('the Session working folder cannot be verified')
      for (const file of files) {
        const raw = typeof file === 'string' ? file : file?.path
        if (!nonEmpty(raw)) return denial('a presented file has no path')
        const checked = checkTarget(scope.roots, cwd, raw, { write: false })
        if (checked.error !== undefined) return denial(checked.error)
        const refusal = checkRoomFileAudience(rt, room, senderBotId, members, checked.real)
        if (refusal !== undefined) return denial(refusal)
      }
      return undefined
    }
    const deliveryRefusal = checkDeliveryAudience(rt, sessionId, exec, scope)
    return deliveryRefusal === undefined ? undefined : denial(deliveryRefusal)
  } catch (error) {
    return denial(`the delivery boundary could not be verified: ${String(error?.message ?? error)}`)
  }
}

/**
 * Bind the named boundary guards on `rt.guard` so the pre-execute chain can call
 * them without importing this module. The file guard is the same function the
 * host-guard tools/execute hook calls; the delivery guard re-checks a presented
 * file set before a group post or attachment is published.
 *
 * `rt.guard.fileBoundaryRefusal(sessionId, exec)`    file zone + present audience
 * `rt.guard.deliveryGuard({ sessionId, files })`      presented files before a post
 * `rt.guard.deliveryBoundaryRefusal({ fromSessionId, toSessionId, files })`  Session hand-off
 */
export function install(rt) {
  if (rt === null || typeof rt !== 'object') return
  rt.guard = typeof rt.guard === 'object' && rt.guard !== null ? rt.guard : {}
  const guard = rt.guard
  guard.fileBoundaryRefusal = async (sessionId, exec) => {
    const openProject = await sessionOpenFolderOf(rt, sessionId, exec)
    const refusal = fileBoundaryRefusal(rt, sessionId, exec, openProject)
    if (refusal !== undefined
      && SESSION_ATTACHMENT_READ_TOOLS.has(exec?.name)
      && typeof rt?.eventsBackwards === 'function') {
      if (await allowColdAttachmentFileTool(rt, sessionId, exec, openProject)) return undefined
    }
    return refusal
  }
  guard.deliveryGuard = request => presentDeliveryRefusal(rt, request)
  guard.deliveryBoundaryRefusal = request => deliveryBoundaryRefusal(rt, request)
  guard.presentDeliveryRefusal = request => presentDeliveryRefusal(rt, request)
  guard.isAuthorizedSessionAttachmentRead = (sessionId, exec, targetPath) => {
    if (!SESSION_ATTACHMENT_READ_TOOLS.has(exec?.name)) return false
    if (typeof sessionId !== 'string' || sessionId === '' || !nonEmpty(targetPath)) return false
    const args = exec?.arguments !== undefined ? exec.arguments : (exec?.args ?? {})
    const effectiveCwd = sessionHeaderCwd(exec) ?? sessionCwdOf(rt, sessionId, exec?.agent)
    const resolved = nonEmpty(effectiveCwd)
      ? resolvePath(effectiveCwd, targetPath)
      : (isAbsolute(targetPath) ? resolvePath(dirname(resolve(expandHomeText(targetPath))), targetPath) : { error: 'relative' })
    if (resolved.error !== undefined) return false
    if (isRenderOutputTarget(exec?.name, args, effectiveCwd, targetPath, resolved.real)) return false
    const scope = sessionScopeOf(rt, sessionId)
    if (scope.error !== undefined) return false
    if (isAuthorizedSessionAttachmentPath(rt, sessionId, resolved.real, { owner: scope.owner, agentSession: exec?.agent?.session })) {
      return true
    }
    if (typeof rt?.eventsBackwards !== 'function') return false
    return isAuthorizedSessionAttachmentPathAsync(rt, sessionId, resolved.real, {
      owner: scope.owner,
      agentSession: exec?.agent?.session,
      signal: exec?.signal,
    })
  }
}

async function sessionOpenFolderOf(rt, sessionId, exec) {
  let cwd = sessionHeaderCwd(exec)
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    try { cwd = typeof rt.sessionFolder === 'function' ? rt.sessionFolder({ id: sessionId }) : undefined } catch { cwd = undefined }
  }
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  try {
    if (typeof rt.isBotSession === 'function' && rt.isBotSession(sessionId)) {
      const bot = rt.botOf?.(rt.selfOf?.(sessionId))
      if (bot?.workDir !== undefined && bot.workDir !== null) return undefined
      const groups = rt.groupOwners?.get?.(sessionId) ?? rt.taskOwners?.get?.(sessionId)
      if (groups?.roomId !== undefined) return undefined
      if (typeof rt.chatOf === 'function' && rt.chatOf(rt.selfOf?.(sessionId)) !== sessionId) return undefined
    }
  } catch { return undefined }
  if (realDirSync(cwd) === undefined) return undefined
  if (typeof rt.inData === 'function') {
    try { if (await rt.inData(cwd) === true) return { rejected: true } } catch { return undefined }
  }
  return { cwd }
}
