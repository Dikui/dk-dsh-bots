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
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { within } from './folders.js'
import { patchParserAvailable, fileTargetsOf } from './native-targets.js'

export const FILE_BOUNDARY_ISSUE = 'File access denied: '

const FILE_READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const FILE_TOOLS = new Set([...FILE_READ_TOOLS, ...FILE_WRITE_TOOLS])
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
    : (isAbsolute(cwd) ? join(absoluteCwd, expanded) : resolve(expanded))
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

function isSecretFileZone(roots, realPath) {
  return roots.some(root => isSecretRoot(root) && isWithin(realPath, root.path))
}

function isSecretRoot(root) {
  return root.secret === true
}

function insideProtectedComponent(rootPath, realPath) {
  const rel = relative(rootPath, realPath)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel.split(sep).find(part => fold(part) === GIT_METADATA || fold(part) === WORKTREES_CONTROL)
}

function hardLinked(realPath) {
  try {
    const info = lstatSync(realPath)
    return info.isFile() && info.nlink > 1
  } catch { return false }
}

function sessionHeaderCwd(exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd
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

function checkTarget(roots, cwd, raw, { write = false } = {}) {
  const resolved = resolvePath(cwd, raw)
  if (resolved.error !== undefined) return resolved
  const root = findRoot(roots, resolved.real)
  if (root === undefined) return { error: 'the path is outside the authorized folders' }
  if (write && (root.mode !== 'write' || root.secret === true)) return { error: 'the authorized folder is read-only' }
  const protectedPart = insideProtectedComponent(root.path, resolved.real)
  if (protectedPart !== undefined) return { error: `direct access to protected path "${protectedPart}" is not available` }
  if (hardLinked(resolved.real)) return { error: 'hard-linked files are not available' }
  return { real: resolved.real, root }
}

// A path with `..` segments is resolved by the OS (symlinks followed, `..`
// applied to the link target), while Node's own resolver normalizes `..`
// lexically. Refuse any lexical escape: it can only be an attempt to leave
// the authorized folders behind a symlink or missing segment.
function pathEscapes(cwd, raw) {
  const parts = raw.split(/[\\/]/)
  // A path is only trusted when each `..` walks physically: the OS resolves the
  // prefix (following symlinks) and applies `..` to the link target, while
  // Node's lexical resolver would collapse it inside the zone. Refuse any
  // prefix whose physical resolution fails or lands outside the zone.
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] !== '..') continue
    const prefix = parts.slice(0, i).join('/') || (isAbsolute(raw) ? '/' : cwd)
    const physical = realpathSync(prefix)
    const walked = resolve(physical, '..')
    if (!isWithin(walked, cwd)) return true
  }
  return false
}

function checkSearchPattern(cwd, baseReal, pattern, roots) {
  if (typeof pattern !== 'string' || pattern.trim() === '' || pattern.includes('\0')) return { error: 'the search pattern is invalid' }
  if (/^(?:~($|[\\/]))/.test(pattern)) return { error: 'the search pattern may not expand a home directory' }
  if (pattern.split(/[\\/]/).some(segment => segment.includes('..'))) {
    return { error: 'the search pattern may not traverse parent directories' }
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
  if (name === 'glob' || name === 'grep') {
    const where = typeof args?.path === 'string' && args.path !== '' ? args.path : '.'
    return { search: true, where, pattern: args?.pattern }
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

/**
 * Check one tool call against the Session owner's file zone. Returns undefined
 * when allowed, else a reason string.
 */
export function checkFileTool(rt, sessionId, exec, scope) {
  const name = exec?.name
  if (!FILE_TOOLS.has(name) && !DELIVERY_TOOLS.has(name)) return undefined
  const auth = scope ?? authorizedFolders(rt, sessionId)
  if (auth.error !== undefined) return auth.error
  const { roots } = auth
  const args = exec?.arguments !== undefined ? exec.arguments : (exec?.args ?? {})
  // The Session's own working folder for the ad-hoc checks: the Session's
  // header, else the effective zone's primary folder.
  const cwdOfSession = nonEmpty(exec?.agent?.session?.header?.cwd) ? exec.agent.session.header.cwd : undefined
  if (name === 'present') {
    const files = Array.isArray(args?.files) ? args.files : []
    if (files.length === 0) return 'present requires files'
    const cwd = sessionCwdOf(rt, sessionId, exec?.agent)
    if (!nonEmpty(cwd)) return 'the Session working folder cannot be verified'
    for (const file of files) {
      if (typeof file?.path !== 'string' || file.path.trim() === '') return 'a presented file has no path'
      const checked = checkTarget(roots, cwd, file.path, { write: false })
      if (checked.error !== undefined) return checked.error
    }
    return undefined
  }
  const targets = targetsOf(name, args)
  if (targets.error !== undefined) return targets.error
  const cwd = cwdOfSession ?? sessionCwdOf(rt, sessionId, exec?.agent) ?? roots[0]?.path
  // A `..` that leaves every authorized folder physically is refused before the
  // path is resolved: lexical escape plus a symlink or missing segment is
  // never a legitimate file inside the zone.
  if (!targets.search && Array.isArray(targets.paths) && nonEmpty(cwd)) {
    for (const raw of targets.paths) {
      if (isAbsolute(raw) && pathEscapes(cwd, raw)) return 'the path is outside the authorized folders'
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
      // A search rooted at an explicit absolute path (the tool reads it as-is,
      // not relative to the Session folder) is checked against the roots, not
      // resolved against the Session cwd.
      const base = isAbsolute(where)
        ? checkTarget(roots, dirname(where), where, { write: false })
        : checkTarget(roots, strictCwd, where, { write: false })
      if (base.error !== undefined) {
        // A search rooted at an authorized folder itself is allowed even when
        // the Session has no working directory to resolve `.` against.
        if (!nonEmpty(cwd) && (where === '.' || where === './' || where === undefined)) {
          return undefined
        }
        return base.error
      }
      if (name === 'glob' || (typeof targets.pattern === 'string' && (targets.pattern.includes('/') || targets.pattern.includes('\\')))) {
        const patternCheck = checkSearchPattern(strictCwd, base.real, targets.pattern, roots)
        if (patternCheck?.error !== undefined) return patternCheck.error
      }
      return undefined
    }
  }
  if (!nonEmpty(cwd)) {
    // Relative paths cannot be resolved without a Session working folder.
    for (const raw of targets.paths) {
      if (!isAbsolute(raw)) return 'the Session working folder cannot be verified'
    }
  }
  const write = FILE_WRITE_TOOLS.has(name)
  for (const raw of targets.paths) {
    const checked = checkTarget(roots, nonEmpty(cwd) ? cwd : roots[0].path, raw, { write })
    if (checked.error !== undefined) return checked.error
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
  const auth = scope ?? authorizedFolders(rt, sessionId)
  if (auth.error !== undefined) return auth.error
  const owner = auth.owner ?? ownerOf(rt, sessionId, auth.botId)
  const room = owner.room
  if (room === undefined) return undefined
  // A group posts its card to every member: the sender's file is visible to
  // the whole room, so every member must be authorized for it right now.
  const members = roomMembersOf(room)
  if (members === undefined || members.length === 0) return 'the receiving group has no verifiable members'
  if (!members.includes(auth.botId)) return 'the sending Bot is no longer a member of the receiving group'
  const cwd = sessionCwdOf(rt, sessionId, exec?.agent)
  if (!nonEmpty(cwd)) return 'the Session working folder cannot be verified'
  for (const file of files) {
    if (typeof file?.path !== 'string' || file.path.trim() === '') return 'a presented file has no path'
    const checked = checkTarget(auth.roots, cwd, file.path, { write: false })
    if (checked.error !== undefined) return checked.error
    // Every group member sees the card, so every member must be able to read
    // the file: each member's own zone must cover it, or the room must be an
    // explicit share of the folder holding it.
    if (sharedForRoom(rt, room.id, checked.real)) continue
    for (const memberId of members) {
      if (memberId === auth.botId) continue
      const memberSession = memberSessionOf(room, memberId)
      if (memberSession === undefined) return `the file is not shared with group member ${memberId}`
      const memberAuth = authorizedFolders(rt, memberSession)
      if (memberAuth.error !== undefined) return `the file is not shared with group member ${memberId}`
      const covers = memberAuth.roots.some(root => isWithin(checked.real, root.path))
      if (!covers) return `the file is not shared with group member ${memberId}`
    }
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
    const headerCwd = sessionHeaderCwd(exec)
    // The Session's working folder as DSH reports it is the zone DSH's own
    // sandbox scopes: a root Session working in its own open project folder
    // has that folder as its working folder. A configured Bot/group folder
    // broken on disk still refuses in authorizedFolders; a configured folder is
    // never replaced by the header (see there).
    const sessionCwd = headerCwd ?? openProject?.cwd
    const scope = authorizedFolders(rt, sessionId, { sessionCwd })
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
        if (sharedForRoom(rt, room.id, checked.real)) continue
        for (const memberId of members) {
          if (memberId === senderBotId) continue
          const memberSession = memberSessionOf(room, memberId)
          if (memberSession === undefined) return denial(`the file is not shared with group member ${memberId}`)
          const memberAuth = authorizedFolders(rt, memberSession)
          if (memberAuth.error !== undefined) return denial(`the file is not shared with group member ${memberId}`)
          if (!memberAuth.roots.some(root => isWithin(checked.real, root.path))) return denial(`the file is not shared with group member ${memberId}`)
        }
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
  guard.fileBoundaryRefusal = (sessionId, exec) => {
    // Same resolution host-guard uses: the Session's working folder is the zone
    // DSH's own sandbox scopes for it (a root Session in its own open project
    // folder keeps that folder); host data is never a zone.
    const openProject = sessionOpenFolderOf(rt, sessionId, exec)
    return fileBoundaryRefusal(rt, sessionId, exec, openProject)
  }
  guard.deliveryGuard = request => presentDeliveryRefusal(rt, request)
  guard.deliveryBoundaryRefusal = request => deliveryBoundaryRefusal(rt, request)
  guard.presentDeliveryRefusal = request => presentDeliveryRefusal(rt, request)
}

function sessionOpenFolderOf(rt, sessionId, exec) {
  // The Session's own working folder: DSH reports it in the header; the folder
  // helpers remember it as the Session's folder. Only a real directory of a
  // root Session (a Bot chat with no configured folder, or a user project) is
  // an open project folder; host data is never one.
  let cwd = exec?.agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    try { cwd = typeof rt.sessionFolder === 'function' ? rt.sessionFolder({ id: sessionId }) : undefined } catch { cwd = undefined }
  }
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  try {
    if (typeof rt.isBotSession === 'function' && rt.isBotSession(sessionId)) {
      // Only a Bot's own chat with no folder configured keeps the folder DSH
      // opened it in; a Bot/group with a configured folder stays governed by
      // that folder.
      const bot = rt.botOf?.(rt.selfOf?.(sessionId))
      if (bot?.workDir !== undefined && bot.workDir !== null) return undefined
      const groups = rt.groupOwners?.get?.(sessionId) ?? rt.taskOwners?.get?.(sessionId)
      if (groups?.roomId !== undefined) return undefined
      if (typeof rt.chatOf === 'function' && rt.chatOf(rt.selfOf?.(sessionId)) !== sessionId) return undefined
    }
  } catch { return undefined }
  if (realDirSync(cwd) === undefined) return undefined
  // `inData` is async on the real runtime; only a synchronous true refuses.
  if (typeof rt.inData === 'function') {
    try { if (rt.inData(cwd) === true) return undefined } catch { return undefined }
  }
  return { cwd }
}
