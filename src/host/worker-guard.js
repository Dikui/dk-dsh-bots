// Backend enforcement for private standalone DSH Worker Sessions. A Worker is
// not a Bot session, so it gets no Bot tool allowlist; these hooks confine a
// Worker to its approved working directory and to its owning Bot's current
// permissions. Everything fails closed. The synchronous guard is deliberately
// self-contained (no awaiting): a Promise is not a decisive DSH guard result.
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { validateWorkerDirectory } from './worker-directory.js'
import { fileTargetsOf, patchParserAvailable } from './native-targets.js'

export const WORKER_SESSION_PREFIX = 'session-dk-worker-'

const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const GIT_METADATA = '.git'
const WORKTREES_DIR = '.dsh-worktrees'
const STAGED_INBOX_DIR = '.bot-inbox'
// Tool arguments that ask the filesystem sandbox for wider access. Workers only
// edit inside their approved cwd, so they never need an escalation route (and
// must not reach a user approval prompt through one).
const ESCALATION_FIELDS = ['sandbox_permissions', 'justification']
const ISSUE = 'Private Worker access denied: '

const fold = path => (process.platform === 'win32' ? path.toLowerCase() : path)
const samePath = (a, b) => fold(a) === fold(b)
const within = (inner, outer) => {
  const a = fold(inner)
  const b = fold(outer)
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}
const nonEmptyPath = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')

function expandHome(text) {
  if (text === '~') return homedir()
  if (/^~[\\/]/.test(text)) return join(homedir(), text.slice(2))
  return text
}

function refusal(reason) {
  return ISSUE + reason
}

function denied(reason, code = 'worker-guard/denied') {
  return Object.assign(new Error(refusal(reason)), { code })
}

// Canonical real path of a target that may not exist yet. Symlinks are read
// with lstat/readlink even when they dangle (realpathSync alone would report
// ENOENT and let a dangling link to an external file look like a local path).
// Returns undefined when the chain cannot be resolved (loops, unreadable
// components), which callers treat as denial.
function realBeyondSync(target, depth = 0) {
  if (depth > 32) return undefined
  let info
  try {
    info = lstatSync(target)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return undefined
    const parent = dirname(target)
    if (parent === target) return target
    const base = realBeyondSync(parent, depth + 1)
    return base === undefined ? undefined : join(base, basename(target))
  }
  if (info.isSymbolicLink()) {
    let link
    try { link = readlinkSync(target) } catch { return undefined }
    return realBeyondSync(resolve(dirname(target), link), depth + 1)
  }
  try { return realpathSync(target) } catch { return undefined }
}

const componentKey = part => fold(part).replace(/[. ]+$/u, '')
const isGitMetadata = part => componentKey(part) === GIT_METADATA
const isWorktreesControl = part => componentKey(part) === WORKTREES_DIR
const isStagedInbox = part => componentKey(part).toLowerCase() === STAGED_INBOX_DIR

// A target path below base may not touch Git metadata or the managed-worktree
// control tree. Paths inside a Worker's own managed worktree are relative to
// that worktree, so its normal files do not carry these components.
function protectedComponent(base, target) {
  const rel = relative(base, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel.split(sep).find(part => isGitMetadata(part) || isWorktreesControl(part))
}

function insideStagedInbox(base, target) {
  const rel = relative(base, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return rel.split(sep).some(isStagedInbox)
}

function hasStagedInboxSegment(targetPath) {
  return typeof targetPath === 'string' && targetPath.split(/[\\/]/).some(isStagedInbox)
}

function realDirectorySync(target) {
  let real
  try { real = realpathSync(target) } catch { return undefined }
  try { return statSync(real).isDirectory() ? real : undefined } catch { return undefined }
}

// The same sensitive roots and team-workspace exception as worker-directory.js,
// evaluated synchronously against the current runtime configuration.
function isSensitiveSync(rt, realPath, teamReal) {
  const rawRoots = [
    rt?.dshHome,
    rt?.home,
    process.env.DS_BOT_USER_DSH_HOME?.trim(),
    process.env.DSH_HOME?.trim(),
    join(homedir(), '.dsh'),
  ]
  const dataRoots = []
  for (const raw of rawRoots) {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) continue
    let data
    try { data = realpathSync(raw) } catch { data = resolve(raw) }
    if (!dataRoots.some(root => samePath(root, data))) dataRoots.push(data)
  }
  const insideTeam = path => teamReal !== undefined && within(path, teamReal)
  for (const data of dataRoots) {
    if (within(data, realPath)) return true
    if (within(realPath, data)) {
      const workspaceException = insideTeam(realPath) && !samePath(teamReal, data) && within(teamReal, data)
      if (!workspaceException) return true
    }
  }
  return false
}

function rootsSync(rt, bot) {
  let rawTeam
  try {
    rawTeam = typeof rt.teamFolder === 'function' ? rt.teamFolder() : rt.teamFolder
  } catch {
    rawTeam = undefined
  }
  // An asynchronous team folder cannot be established by the sync guard;
  // leaving it unknown only narrows the roots.
  const teamRaw = typeof rawTeam === 'string' ? rawTeam : undefined
  const teamReal = nonEmptyPath(teamRaw) && isAbsolute(expandHome(teamRaw))
    ? realDirectorySync(expandHome(teamRaw))
    : undefined
  const primaryRaw = nonEmptyPath(bot.workDir) ? bot.workDir : teamRaw
  if (!nonEmptyPath(primaryRaw)) return { error: 'the owning Bot has no authorized working folder' }
  const expanded = expandHome(primaryRaw)
  if (!isAbsolute(expanded)) return { error: 'the owning Bot working folder is not absolute' }
  const primary = realDirectorySync(expanded)
  if (primary === undefined) return { error: 'the owning Bot working folder no longer exists' }
  if (isSensitiveSync(rt, primary, teamReal)) return { error: 'the owning Bot working folder is sensitive data' }
  const roots = [primary]
  const extras = Array.isArray(bot.extraDirs) ? [...bot.extraDirs] : []
  if (typeof rt.extraDirsOf === 'function' && bot.id !== undefined) {
    try {
      const more = rt.extraDirsOf({ botId: bot.id })
      if (Array.isArray(more)) extras.push(...more)
    } catch { /* narrowing only */ }
  }
  for (const extra of extras) {
    if (!nonEmptyPath(extra)) continue
    const candidate = expandHome(extra)
    if (!isAbsolute(candidate)) continue
    const real = realDirectorySync(candidate)
    if (real === undefined || roots.some(root => samePath(root, real))) continue
    if (isSensitiveSync(rt, real, teamReal)) continue
    roots.push(real)
  }
  return { roots, teamReal, primary }
}

function ownerSessionOf(rt, bot) {
  let chat
  try { chat = typeof rt.chatOf === 'function' ? rt.chatOf(bot.id) : undefined } catch { chat = undefined }
  if (typeof chat === 'string' && chat !== '') return chat
  if (typeof bot.sessionId === 'string' && bot.sessionId !== '') return bot.sessionId
  return undefined
}

// Current owner authorization: the owning Bot must still exist, still have a
// Bot Session, be allowed this tool, and not be denied by the access policy.
function ownerAllows(rt, botId, toolName) {
  if (typeof rt.botOf !== 'function') return 'the owning Bot cannot be verified'
  let bot
  try { bot = rt.botOf(botId) } catch { bot = undefined }
  if (!bot || typeof bot !== 'object' || bot.id !== botId) return 'the owning Bot is not available'
  const ownerSession = ownerSessionOf(rt, bot)
  if (ownerSession === undefined) return 'the owning Bot has no active Session'
  if (typeof rt.selfOf === 'function') {
    let self
    try { self = rt.selfOf(ownerSession) } catch { self = undefined }
    if (self !== botId) return 'the owning Bot Session is no longer valid'
  }
  if (typeof rt.botToolAllowed !== 'function') return 'the owning Bot tool access cannot be verified'
  let allowed
  try { allowed = rt.botToolAllowed(ownerSession, toolName) } catch { allowed = undefined }
  if (allowed !== true) return `the owning Bot is not allowed to use "${toolName}"`
  if (rt.botAccessPolicy !== undefined && rt.botAccessPolicy !== null) {
    if (typeof rt.botAccessPolicy.evaluateTool !== 'function') return 'the owning Bot policy cannot be verified'
    let decision
    try { decision = rt.botAccessPolicy.evaluateTool(ownerSession, toolName) } catch { decision = undefined }
    if (decision?.allow !== true) return `the owning Bot policy denies "${toolName}"`
  }
  return undefined
}

function checkActiveShape(active, sessionId) {
  if (!active || typeof active !== 'object' || Array.isArray(active)) return 'this Worker is not active'
  if (active.sessionId !== sessionId) return 'the Worker Session binding is invalid'
  if (typeof active.id !== 'string' || active.id.trim() === '') return 'the Worker identity is invalid'
  if (typeof active.botId !== 'string' || active.botId.trim() === '') return 'the Worker owner is invalid'
  if (active.mode !== 'read' && active.mode !== 'write') return 'the Worker mode is invalid'
  if (!nonEmptyPath(active.cwd) || !isAbsolute(active.cwd) || active.cwd.startsWith('~')) return 'the Worker directory is invalid'
  return undefined
}

// Re-check the stored cwd against the owner's *current* folders, real paths and
// sensitive roots. The runtime resolved it through worker-directory.js; it must
// still be the same canonical directory and still inside an authorized root.
function workerDirectorySync(rt, bot, active) {
  const auth = rootsSync(rt, bot)
  if (auth.error) return { error: auth.error }
  const absolute = resolve(active.cwd)
  const real = realDirectorySync(absolute)
  if (real === undefined) return { error: 'the Worker directory no longer exists' }
  if (!samePath(real, absolute)) return { error: 'the Worker directory changed or is not canonical' }
  if (!auth.roots.some(root => within(real, root))) return { error: 'the Worker directory is outside the owning Bot allowed folders' }
  if (isSensitiveSync(rt, real, auth.teamReal)) return { error: 'the Worker directory is inside sensitive data' }
  if (active.mode === 'write' && hasStagedInboxSegment(real)) return { error: 'the Worker directory is inside the read-only staged inbox' }
  if (real.split(sep).some(isGitMetadata)) return { error: 'the Worker directory is inside Git metadata' }
  // A Worker already bound inside a managed worktree owns that checkout, but
  // the control directory itself and non-managed paths below it stay closed.
  for (const root of auth.roots) {
    if (!within(real, root)) continue
    const parts = relative(root, real).split(sep).filter(part => part !== '')
    const index = parts.findIndex(isWorktreesControl)
    if (index !== -1 && (index !== 0 || parts.length < 2)) {
      return { error: 'the Worker directory is inside the managed worktree control directory' }
    }
  }
  return { cwd: real, roots: auth.roots }
}

// Session identity comes from the real executing Agent, never arguments. Any
// ID carrying the private Worker prefix is enforced, including unknown,
// tombstoned or unbound IDs (which fail closed as not active).
function workerSession(exec) {
  const sessionId = exec?.agent?.session?.id
  const agentId = exec?.agent?.id
  const sessionWorker = typeof sessionId === 'string' && sessionId.startsWith(WORKER_SESSION_PREFIX)
  const agentWorker = typeof agentId === 'string' && agentId.startsWith(WORKER_SESSION_PREFIX)
  if (!sessionWorker && !agentWorker) return undefined
  if (sessionWorker && agentId !== undefined && agentId !== sessionId) return { error: 'the Worker tool identity is inconsistent' }
  if (!sessionWorker) {
    if (sessionId !== undefined && sessionId !== agentId) return { error: 'the Worker tool identity is inconsistent' }
    return { sessionId: agentId }
  }
  return { sessionId }
}

function activeWorker(rt, sessionId) {
  if (typeof rt?.workerOf !== 'function') return { error: 'the Worker registry is unavailable' }
  let active
  try { active = rt.workerOf(sessionId) } catch { active = undefined }
  const shape = checkActiveShape(active, sessionId)
  if (shape) return { error: shape }
  return { active }
}

// A Session's own working directory is mutable by DSH. When the Session view
// carries a header, its authoritative folder must still be the Worker's
// approved canonical directory; a missing or failing resolver fails closed.
function sessionFolderAllows(rt, exec, cwd) {
  const session = exec?.agent?.session
  if (!session || typeof session !== 'object' || session.header === undefined) return undefined
  if (typeof rt?.sessionFolder !== 'function') return 'the Worker Session working folder cannot be verified'
  let folder
  try { folder = rt.sessionFolder(session) } catch { return 'the Worker Session working folder cannot be verified' }
  if (!nonEmptyPath(folder) || !isAbsolute(expandHome(folder))) return 'the Worker Session working folder is invalid'
  const real = realDirectorySync(resolve(expandHome(folder)))
  if (real === undefined) return 'the Worker Session working folder cannot be resolved'
  if (!samePath(real, cwd)) return 'the Worker Session working folder differs from the Worker directory'
  return undefined
}

function escalationField(args) {
  for (const field of ESCALATION_FIELDS) {
    if (Object.hasOwn(args, field) && args[field] !== undefined) return field
  }
  return undefined
}

// Resolve one path argument relative to the current working directory. Both the
// checked lexical target and its real existing ancestor must stay in cwd.
function containedPath(cwd, raw, { write = false } = {}) {
  if (!nonEmptyPath(raw)) return { error: 'the file path is missing' }
  // `..` after a symlink is resolved by the filesystem against the link's
  // target, not against the lexical path. Refuse parent traversal outright so
  // a symlink and a parent segment cannot combine into an unchecked path.
  if (raw.split(/[\\/]/).some(part => part === '..')) {
    return { error: 'the path may not traverse parent directories' }
  }
  const expanded = expandHome(raw)
  const absolute = resolve(cwd, expanded)
  const real = realBeyondSync(absolute)
  if (real === undefined || !within(absolute, cwd) || !within(real, cwd)) return { error: 'the path is outside the Worker directory' }
  if (write && (insideStagedInbox(cwd, absolute) || insideStagedInbox(cwd, real) || hasStagedInboxSegment(absolute) || hasStagedInboxSegment(real))) {
    return { error: 'staged inbox files are read-only; copy the file to a writable path before modifying it' }
  }
  const lexicalProtected = protectedComponent(cwd, absolute)
  if (lexicalProtected !== undefined) return { error: `direct access to protected path "${lexicalProtected}" is not available to Workers` }
  const realProtected = protectedComponent(cwd, real)
  if (realProtected !== undefined) return { error: `direct access to protected path "${realProtected}" is not available to Workers` }
  // An existing regular file with more than one link may alias content outside
  // cwd, so reading or writing it cannot be safely attributed to the Worker.
  let info
  try { info = lstatSync(real) } catch { info = undefined }
  if (info !== undefined && info.isFile() && info.nlink > 1) {
    return { error: 'hard-linked files are not available to Workers' }
  }
  return { real }
}

function validSearchBase(cwd, args) {
  if (!Object.hasOwn(args, 'path') || args.path === undefined) return { base: cwd }
  if (!nonEmptyPath(args.path)) return { error: 'the search path is invalid' }
  const resolved = containedPath(cwd, args.path)
  if (resolved.error) return resolved
  return { base: resolved.real }
}

// glob/grep run ripgrep recursively over the whole search root. A root that is
// itself an authorized folder can contain sibling managed worktrees in its
// `.dsh-worktrees` control directory, so recursive searches must target a
// narrower subfolder (or the Worker's own managed worktree).
function checkSearchRecursion(cwd, base, auth) {
  if (auth.roots.some(root => within(root, base))) {
    return 'recursive searches at an authorized folder root are not available because they can enter managed Worker worktrees; pass a narrower path'
  }
  return undefined
}

const GLOB_MAGIC = /[*?[\]{}()!+@]/

// Check a glob pattern against the search base. Relative patterns without a
// separator only match basenames inside the base. Absolute patterns and
// relative patterns with a separator must have a static prefix inside cwd;
// any parent segment is refused (including inside braces/extglobs).
function checkGlobPattern(cwd, base, pattern) {
  if (typeof pattern !== 'string' || pattern.trim() === '' || pattern.includes('\0')) return { error: 'the glob pattern is invalid' }
  if (/^~($|[\\/])/.test(pattern)) return { error: 'the glob pattern may not expand a home directory' }
  const segments = pattern.split(/[\\/]/)
  if (segments.some(segment => segment.includes('..'))) return { error: 'the glob pattern may not traverse parent directories' }
  if (!isAbsolute(pattern) && !pattern.includes('/') && !pattern.includes('\\')) return undefined
  const origin = isAbsolute(pattern) ? resolve(expandHome(pattern)) : resolve(base, pattern)
  if (pattern.split(/[\\/]/).some(part => isGitMetadata(part) || isWorktreesControl(part))) {
    return { error: 'the glob pattern may not target protected Git or managed worktree metadata' }
  }
  if (protectedComponent(cwd, origin) !== undefined) {
    return { error: 'the glob pattern may not target protected Git or managed worktree metadata' }
  }
  // Reconstruct the static prefix before the first glob metacharacter from the
  // normalized origin. Parent segments were already refused above.
  const magicAt = pattern.search(GLOB_MAGIC)
  let staticDir
  if (magicAt === -1) {
    staticDir = origin
  } else if (pattern.slice(0, magicAt) === '') {
    // Pattern starts with a wildcard: the static directory is the search base.
    staticDir = base
  } else {
    const rawPrefix = pattern.slice(0, magicAt)
    const fullPrefix = isAbsolute(pattern) ? resolve(expandHome(rawPrefix)) : resolve(base, rawPrefix)
    staticDir = rawPrefix.endsWith('/') || rawPrefix.endsWith('\\') ? fullPrefix : dirname(fullPrefix)
  }
  // The lexical static directory and its real existing ancestor must both be
  // inside cwd (catches absolute patterns and symlinked prefixes).
  if (!within(resolve(staticDir), cwd)) return { error: 'the glob pattern is outside the Worker directory' }
  if (!within(realBeyondSync(staticDir), cwd)) return { error: 'the glob pattern is outside the Worker directory' }
  return undefined
}

function checkToolArgs(cwd, name, args, roots) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'the tool arguments are not an object'
  const escalation = escalationField(args)
  if (escalation !== undefined) return `sandbox escalation (${escalation}) is not available to Workers`
  if (name === 'glob' || name === 'grep') {
    const base = validSearchBase(cwd, args)
    if (base.error) return base.error
    if (typeof args.pattern !== 'string' || args.pattern.trim() === '' || args.pattern.includes('\0')) return 'the search pattern is invalid'
    if (name === 'glob') {
      const checked = checkGlobPattern(cwd, base.base, args.pattern)
      if (checked?.error) return checked.error
    }
    const recursive = checkSearchRecursion(cwd, base.base, { roots })
    if (recursive) return recursive
    return undefined
  }
  if (name === 'apply_patch') {
    if (typeof args.input !== 'string' || args.input.trim() === '' || !patchParserAvailable) return 'the patch cannot be verified'
    const paths = fileTargetsOf(name, args)
    // Match all patch header paths too, so a parser difference cannot smuggle
    // an extra move/add/delete target.
    const headerPaths = []
    const header = /^[ \t]*\*\*\* (?:Add File|Update File|Delete File|Move to): *(.*?)[ \t]*$/gm
    for (const match of args.input.matchAll(header)) headerPaths.push(match[1])
    if (paths.length === 0 || headerPaths.length === 0) return 'the patch targets cannot be verified'
    for (const raw of [...paths, ...headerPaths]) {
      const checked = containedPath(cwd, raw, { write: true })
      if (checked.error) return checked.error
    }
    return undefined
  }
  // read, read_image, write, edit: require at least one path field, and every
  // supplied path-like field must be inside cwd.
  const write = WRITE_TOOLS.has(name)
  let found = false
  for (const field of ['file_path', 'path']) {
    if (!Object.hasOwn(args, field) || args[field] === undefined) continue
    found = true
    const checked = containedPath(cwd, args[field], { write })
    if (checked.error) return checked.error
  }
  return found ? undefined : 'the file path is missing'
}

function inspectWorkerTool(rt, exec, active) {
  const name = exec?.name
  if (typeof name !== 'string' || name === '') return refusal('the tool is not authorized')
  if (!READ_TOOLS.has(name) && !WRITE_TOOLS.has(name)) return refusal(`the "${name}" tool is not available to Workers`)
  if (active.mode === 'read' && !READ_TOOLS.has(name)) return refusal(`the "${name}" tool is not allowed in a read-only Worker`)
  if (typeof rt.botOf !== 'function') return refusal('the owning Bot cannot be verified')
  let bot
  try { bot = rt.botOf(active.botId) } catch { bot = undefined }
  if (!bot || typeof bot !== 'object' || bot.id !== active.botId) return refusal('the owning Bot is not available')
  const owner = ownerAllows(rt, active.botId, name)
  if (owner) return refusal(owner)
  const dir = workerDirectorySync(rt, bot, active)
  if (dir.error) return refusal(dir.error)
  const sessionDir = sessionFolderAllows(rt, exec, dir.cwd)
  if (sessionDir) return refusal(sessionDir)
  // Real DSH tool executions carry parsed arguments on `exec.arguments`.
  // `exec.args` is accepted only as a fallback for direct unit calls.
  const args = exec?.arguments !== undefined ? exec.arguments : exec?.args
  const badArgs = checkToolArgs(dir.cwd, name, args, dir.roots)
  if (badArgs) return refusal(badArgs)
  return undefined
}

/**
 * Synchronously decide one tool execution for a private Worker Session. Returns
 * undefined for non-Worker Sessions and for an allowed Worker call, otherwise
 * the DSH guard denial `{ kind: 'deny', reason }`.
 */
export function evaluateWorkerTool(rt, exec) {
  const identity = workerSession(exec)
  if (identity === undefined) return undefined
  if (rt?.workerGuard?.ready !== true) {
    return { kind: 'deny', reason: refusal('the Worker backend guard is not ready') }
  }
  if (identity.error) return { kind: 'deny', reason: refusal(identity.error) }
  const found = activeWorker(rt, identity.sessionId)
  if (found.error) return { kind: 'deny', reason: refusal(found.error) }
  const denial = inspectWorkerTool(rt, exec, found.active)
  return denial === undefined ? undefined : { kind: 'deny', reason: denial }
}

/**
 * Async authoritative preflight for the Worker executor: verify the active
 * Worker binding matches the supplied record and re-run the directory module's
 * current validation plus owner permissions. Rejects with worker-guard/denied.
 */
export async function assertWorkerCanRun(rt, sessionId, worker) {
  if (typeof sessionId !== 'string' || !sessionId.startsWith(WORKER_SESSION_PREFIX)) throw denied('invalid Worker Session')
  if (rt?.workerGuard?.ready !== true) {
    throw denied(rt?.workerGuard?.reason ? `the Worker backend guard is not ready: ${rt.workerGuard.reason}` : 'the Worker backend guard is not ready')
  }
  if (!worker || typeof worker !== 'object' || Array.isArray(worker)) throw denied('the Worker record is missing')
  const found = activeWorker(rt, sessionId)
  if (found.error) throw denied(found.error)
  const active = found.active
  if (worker.id !== active.id || worker.botId !== active.botId || worker.cwd !== active.cwd || worker.mode !== active.mode) {
    throw denied('the Worker identity changed')
  }
  if (worker.sessionId !== undefined && worker.sessionId !== sessionId) throw denied('the Worker Session binding is invalid')
  if (typeof rt.botOf !== 'function') throw denied('the owning Bot cannot be verified')
  let bot
  try { bot = rt.botOf(active.botId) } catch { bot = undefined }
  if (!bot || typeof bot !== 'object' || bot.id !== active.botId) throw denied('the owning Bot is not available')
  const owner = ownerAllows(rt, active.botId, active.mode === 'read' ? 'read' : 'write')
  if (owner) throw denied(owner)
  let real
  try {
    real = await validateWorkerDirectory(rt, bot, active)
  } catch (error) {
    throw denied(String(error?.message ?? 'the Worker directory is not authorized'))
  }
  if (typeof real !== 'string' || !samePath(real, active.cwd)) throw denied('the Worker directory changed or is not canonical')
  // validateWorkerDirectory authenticates roots; re-check the stricter Worker
  // metadata exclusions (Git internals and the managed-worktree control tree)
  // against the resolved directory.
  const strict = workerDirectorySync(rt, bot, { ...active, cwd: real })
  if (strict.error) throw denied(strict.error)
  return active
}

async function preExecute(rt, exec) {
  const identity = workerSession(exec)
  if (identity === undefined) return undefined
  if (identity.error) return { kind: 'deny', reason: refusal(identity.error) }
  const found = activeWorker(rt, identity.sessionId)
  if (found.error) return { kind: 'deny', reason: refusal(found.error) }
  try {
    await assertWorkerCanRun(rt, identity.sessionId, found.active)
  } catch (error) {
    return { kind: 'deny', reason: error?.message?.startsWith(ISSUE) ? error.message : refusal(String(error?.message ?? 'the Worker is not authorized')) }
  }
  const denial = inspectWorkerTool(rt, exec, found.active)
  return denial === undefined ? undefined : { kind: 'deny', reason: denial }
}

/**
 * Install the backend guard and prepended pre-execute check on the runtime.
 * Non-Worker Sessions are untouched.
 */
export function installWorkerGuard(rt) {
  const unavailable = reason => {
    const state = { ready: false, reason }
    if (rt !== null && typeof rt === 'object') rt.workerGuard = state
    return state
  }
  if (rt === null || typeof rt !== 'object') return unavailable('the runtime is unavailable')
  if (rt.workerGuard?.ready === true) return rt.workerGuard
  if (typeof rt.ctx?.tools?.guard !== 'function' || typeof rt.ctx?.on !== 'function') {
    return unavailable('this host does not expose the synchronous DSH tool guard and pre-execute hooks')
  }
  let disposeSync
  let disposeBefore
  try {
    disposeSync = rt.ctx.tools.guard(exec => evaluateWorkerTool(rt, exec))
    disposeBefore = rt.ctx.on('tools/pre-execute', async (exec, next) => {
      const decision = await preExecute(rt, exec)
      if (decision !== undefined) return decision
      return next()
    }, { prepend: true })
  } catch (error) {
    try { if (typeof disposeSync === 'function') disposeSync() } catch { /* best effort */ }
    try { if (typeof disposeBefore === 'function') disposeBefore() } catch { /* best effort */ }
    return unavailable(`the DSH tool guard could not be installed: ${String(error?.message ?? error)}`)
  }
  const state = {
    ready: true,
    dispose() {
      // Keep the enforcement hooks registered for the rest of the runtime's
      // lifetime. Once disposed they deny every Worker call instead of
      // uncovering the unguarded tools; the runtime disposes its own context.
      if (rt.workerGuard === state) rt.workerGuard = { ready: false, reason: 'the Worker backend guard was disposed' }
    },
  }
  rt.workerGuard = state
  return state
}
