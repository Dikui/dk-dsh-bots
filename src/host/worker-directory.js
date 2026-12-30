// Worker directories: where a Bot's private worker may read or write. A worker
// never gets more than its Bot already has: the Bot's working folder (bot.workDir
// or the team workspace) and the extra folders explicitly allowed for it. Paths
// are checked as real paths, against symlink escapes and DSH/Bots data roots.
// Concurrent write workers, or a caller asking for Git isolation, get a fresh
// detached worktree inside an authorized folder. Repository hooks, fsmonitor,
// smudge/process/clean filters and background maintenance are disabled for
// worktree creation, and Git metadata must also be authorized.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath, rm, rmdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const WORKTREES_DIR = '.dsh-worktrees'
const STAGED_INBOX_DIR = '.bot-inbox'
const GIT_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER = 4 * 1024 * 1024
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

const foldPath = path => (process.platform === 'win32' ? path.toLowerCase() : path)
const within = (inner, outer) => {
  const a = foldPath(inner)
  const b = foldPath(outer)
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}
const samePath = (a, b) => foldPath(a) === foldPath(b)

// Resolve and worktree creation read the active workers and filesystem, then act on
// them. Serializing every call keeps two callers from racing that snapshot, and in
// particular from creating or pruning worktrees at the same time.
let serialTail = Promise.resolve()
function serialized(operation) {
  const result = serialTail.then(operation)
  serialTail = result.then(() => undefined, () => undefined)
  return result
}

function refused(message, code = 'worker-directory/forbidden') {
  const error = new Error(message)
  error.code = code
  return error
}

function expandHome(text) {
  if (text === '~') return homedir()
  if (/^~[\\/]/.test(text)) return join(homedir(), text.slice(2))
  return text
}

const nonEmptyPath = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')

// The real path of the deepest part that exists, with the rest after it. Used
// before creating a directory, so a link in an ancestor cannot lead outside.
async function realBeyond(path) {
  const rest = []
  for (let at = path; ; at = dirname(at)) {
    const found = await realpath(at).catch(() => undefined)
    if (found !== undefined) return join(found, ...rest)
    if (dirname(at) === at) return path
    rest.unshift(basename(at))
  }
}

async function realDirectory(path) {
  const real = await realpath(path).catch(() => undefined)
  if (real === undefined) return undefined
  const info = await stat(real).catch(() => undefined)
  return info?.isDirectory() === true ? real : undefined
}

// Capture the identity of a directory we just created. A later cleanup is
// allowed only while that exact directory is still at the same real path.
async function ownedDirectoryIdentity(path) {
  const info = await lstat(path, { bigint: true }).catch(() => undefined)
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return undefined
  const real = await realpath(path).catch(() => undefined)
  if (real === undefined || !samePath(real, path)) return undefined
  return { dev: info.dev, ino: info.ino }
}

async function ownsDirectory(path, identity) {
  if (identity === undefined) return false
  const info = await lstat(path, { bigint: true }).catch(() => undefined)
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return false
  if (info.dev !== identity.dev || info.ino !== identity.ino) return false
  const real = await realpath(path).catch(() => undefined)
  return real !== undefined && samePath(real, path)
}

async function isSensitive(rt, realPath, teamReal) {
  // The same roots folders.js guards, plus the standard DSH homes so a minimal
  // runtime without guarded()/inData() still refuses DSH data.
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
    const data = await realpath(raw).catch(() => resolve(raw))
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
  if (typeof rt?.guarded === 'function' && await rt.guarded(realPath)) return true
  if (typeof rt?.inData === 'function' && await rt.inData(realPath)) return true
  return false
}

// The Bot's own working folder is the default; extraDirs are the only other
// roots. Stale or sensitive extras grant nothing. The team folder may be inside
// DSH data (the plugin's default workspace), which isSensitive() allows.
async function authorization(rt, bot) {
  if (rt === null || typeof rt !== 'object') throw refused('A runtime is required', 'worker-directory/invalid')
  if (bot === null || typeof bot !== 'object') throw refused('A Bot is required', 'worker-directory/invalid')

  const teamRaw = typeof rt.teamFolder === 'function' ? rt.teamFolder() : rt.teamFolder
  const teamPath = await teamRaw
  const teamReal = nonEmptyPath(teamPath) && isAbsolute(expandHome(teamPath))
    ? await realpath(expandHome(teamPath)).catch(() => undefined)
    : undefined

  const primaryRaw = nonEmptyPath(bot.workDir) ? bot.workDir : teamPath
  if (!nonEmptyPath(primaryRaw)) throw refused('This Bot has no authorized working folder', 'worker-directory/forbidden')
  const primaryExpanded = expandHome(primaryRaw)
  if (!isAbsolute(primaryExpanded)) throw refused('The Bot working folder is not an absolute path', 'worker-directory/forbidden')
  const primary = await realDirectory(primaryExpanded)
  if (primary === undefined) throw refused(`The Bot working folder does not exist or is not a folder: ${primaryRaw}`, 'worker-directory/forbidden')
  if (await isSensitive(rt, primary, teamReal)) throw refused(`The Bot working folder is sensitive data and cannot be used by workers: ${primary}`, 'worker-directory/sensitive')

  const roots = [primary]
  const extras = Array.isArray(bot.extraDirs) ? [...bot.extraDirs] : []
  if (typeof rt.extraDirsOf === 'function' && bot.id !== undefined) {
    try {
      const more = await rt.extraDirsOf({ botId: bot.id })
      if (Array.isArray(more)) extras.push(...more)
    } catch {
      // Failing to enumerate extras only narrows authorization.
    }
  }
  for (const extra of extras) {
    if (!nonEmptyPath(extra)) continue
    const expanded = expandHome(extra)
    if (!isAbsolute(expanded)) continue
    const real = await realDirectory(expanded)
    if (real === undefined || roots.some(root => samePath(root, real))) continue
    if (await isSensitive(rt, real, teamReal)) continue
    roots.push(real)
  }
  return { primary, roots, teamReal }
}

// A managed worktree lives directly under an authorized root's hidden
// WORKTREES_DIR. It is a separate checkout, so it does not overlap the folder
// that holds it (which may itself be the repository root).
function isManagedWorktree(ancestor, descendant) {
  const rel = relative(ancestor, descendant)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  const parts = rel.split(sep)
  return parts.length >= 2 && foldPath(parts[0]) === foldPath(WORKTREES_DIR)
}

// A `.dsh-worktrees` folder below an authorized root is a control directory for
// managed checkouts, not a directory a new worker may request. Existing workers
// bound to one of those checkouts are re-admitted only by validateWorkerDirectory.
function isInsideWorktreesControl(root, path) {
  const rel = relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return rel.split(sep).some(part => foldPath(part) === foldPath(WORKTREES_DIR))
}

function hasStagedInboxSegment(targetPath) {
  return typeof targetPath === 'string'
    && targetPath.split(/[\\/]/).some(part => foldPath(part).replace(/[. ]+$/u, '').toLowerCase() === STAGED_INBOX_DIR)
}

/**
 * Whether two absolute worker folders overlap and therefore cannot host
 * conflicting writers at the same time. A managed `.dsh-worktrees/<name>`
 * checkout is a separate tree from the folder that contains it, so it does not
 * overlap its host folder. Other nested folders do overlap.
 */
export function overlaps(a, b) {
  if (!within(a, b) && !within(b, a)) return false
  if (samePath(a, b)) return true
  const [shallower, deeper] = a.length <= b.length ? [a, b] : [b, a]
  if (isManagedWorktree(shallower, deeper)) return false
  return true
}

async function conflictingWorker(requested, active) {
  for (const entry of active) {
    if (entry === null || typeof entry !== 'object' || entry.mode !== 'write') continue
    if (!nonEmptyPath(entry.cwd)) continue
    const expanded = expandHome(entry.cwd)
    if (!isAbsolute(expanded)) continue
    const lexical = resolve(expanded)
    const real = await realpath(lexical).catch(() => lexical)
    if (overlaps(requested, real) || (real !== lexical && overlaps(requested, lexical))) return true
  }
  return false
}

// Run Git without inherited GIT_* settings, global/system config, hooks or an
// fsmonitor command. No shell is involved; arguments are passed as an array.
function gitEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || key === 'SSH_ASKPASS') continue
    env[key] = value
  }
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_SYSTEM = NULL_DEVICE
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE
  env.GIT_ATTR_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  return env
}

const GIT_HARDENING = [
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'submodule.recurse=false',
]

async function git(args, { cwd, timeout = GIT_TIMEOUT_MS } = {}) {
  return await execFileAsync('git', args, {
    cwd,
    env: gitEnv(),
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  })
}

function gitErrorDetail(error) {
  if (error?.code === 'ENOENT') return 'Git is not installed or not on PATH'
  const stderr = error?.stderr
  const text = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : ''
  const line = text.split(/\r?\n/u).map(part => part.trim()).filter(Boolean).at(-1)
  return line ?? (error?.message || 'Git failed')
}

// A repository may configure filter drivers whose smudge/process commands run
// during checkout. Find every effective driver under the same sanitized config
// (only the repository's own config remains) and replace every command-bearing
// key for those drivers. Command-line config wins over repository config, so
// Git has nothing left to execute when it writes the worktree.
async function filterOverrides(repo) {
  let keys = []
  try {
    const { stdout } = await git(['-C', repo, ...GIT_HARDENING, 'config', '--includes', '--name-only', '--null', '--get-regexp', '^filter\\.'])
    keys = stdout.split('\0').filter(Boolean)
  } catch (error) {
    if (error?.code !== 1) {
      throw refused(`Could not inspect the repository's Git filters: ${gitErrorDetail(error)}`, 'worker-directory/unsafe')
    }
  }
  const drivers = new Set()
  for (const key of keys) {
    const match = /^filter\.([\s\S]+)\.(?:smudge|process|clean|required)$/iu.exec(key)
    if (match !== null) drivers.add(match[1])
  }
  const args = []
  for (const driver of drivers) {
    for (const variable of ['smudge', 'process', 'clean']) {
      args.push('-c', `filter.${driver}.${variable}=`)
    }
    args.push('-c', `filter.${driver}.required=false`)
  }
  return args
}

async function repositoryFor(rt, auth, cwd) {
  let stdout
  try {
    const result = await git(['-C', cwd, ...GIT_HARDENING, 'rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir'])
    stdout = result.stdout
  } catch {
    return undefined
  }
  const lines = stdout.replace(/\r\n/gu, '\n').split('\n')
  if (lines.length < 3 || lines[0].trim() !== 'true') return undefined
  const topRaw = lines[1].trim()
  const commonRaw = lines[2].trim()
  if (topRaw === '' || commonRaw === '') return undefined

  const topExpanded = expandHome(topRaw)
  const top = await realDirectory(isAbsolute(topExpanded) ? resolve(topExpanded) : resolve(cwd, topExpanded))
  if (top === undefined) throw refused('The Git repository root is not an accessible folder', 'worker-directory/unsafe')
  const root = auth.roots.filter(candidate => within(top, candidate)).sort((a, b) => b.length - a.length)[0]
  if (root === undefined) throw refused(`The Git repository root is outside this Bot's allowed folders: ${top}`, 'worker-directory/forbidden')
  if (await isSensitive(rt, top, auth.teamReal)) throw refused(`The Git repository root is sensitive data: ${top}`, 'worker-directory/sensitive')

  const commonLexical = isAbsolute(expandHome(commonRaw)) ? resolve(expandHome(commonRaw)) : resolve(cwd, expandHome(commonRaw))
  const common = await realpath(commonLexical).catch(() => commonLexical)
  if (!auth.roots.some(candidate => within(common, candidate))) {
    throw refused(`The Git metadata folder is outside this Bot's allowed folders: ${common}`, 'worker-directory/forbidden')
  }
  if (await isSensitive(rt, common, auth.teamReal)) throw refused(`The Git metadata folder is sensitive data: ${common}`, 'worker-directory/sensitive')
  return { top, root, common }
}

async function worktreesBase(rt, auth, root) {
  const base = join(root, WORKTREES_DIR)
  let info = await lstat(base).catch(error => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  let created = false
  let identity
  if (info === undefined) {
    const projected = await realBeyond(base)
    if (!within(projected, root) || await isSensitive(rt, projected, auth.teamReal)) {
      throw refused(`A safe worktree folder cannot be created under ${root}`, 'worker-directory/sensitive')
    }
    try {
      await mkdir(base, { mode: 0o700 })
      created = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw refused(`Could not create the worktree folder under ${root}`, 'worker-directory/unsafe')
    }
    if (created) identity = await ownedDirectoryIdentity(base)
    info = await lstat(base, { bigint: true }).catch(() => undefined)
    if (created && (identity === undefined || info === undefined || info.isSymbolicLink() || !info.isDirectory()
      || info.dev !== identity.dev || info.ino !== identity.ino)) {
      throw refused(`The worktree folder changed while it was being created: ${base}`, 'worker-directory/unsafe')
    }
  }
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
    throw refused(`The worktree folder is not a real directory: ${base}`, 'worker-directory/unsafe')
  }
  const real = await realpath(base)
  if (!samePath(real, base) || !within(real, root)) {
    throw refused(`The worktree folder resolves outside its allowed directory: ${base}`, 'worker-directory/unsafe')
  }
  if (await isSensitive(rt, real, auth.teamReal)) {
    throw refused(`The worktree folder is sensitive data: ${real}`, 'worker-directory/sensitive')
  }
  return { base: real, created, identity }
}

async function cleanupBase(base, baseCreated, baseIdentity) {
  if (!baseCreated) return
  if (await ownsDirectory(base, baseIdentity)) {
    try { await rmdir(base) } catch {}
  }
}

// Only undo directories whose captured identity still matches. A target that
// was never created by us (mkdir failure) has no identity and is never touched.
async function rollbackWorktree(repo, target, base, baseCreated, baseIdentity, targetIdentity) {
  if (await ownsDirectory(target, targetIdentity)) {
    try {
      await git(['-C', repo, ...GIT_HARDENING, 'worktree', 'remove', '--force', '--', target], { timeout: 20_000 })
    } catch {
      // A worktree that never registered has nothing to remove in Git.
    }
    if (await ownsDirectory(target, targetIdentity)) {
      try { await rm(target, { recursive: true, force: true }) } catch {}
    }
  }
  await cleanupBase(base, baseCreated, baseIdentity)
}

async function createWorktree(rt, bot, auth, requested, { conflict }) {
  const repo = await repositoryFor(rt, auth, requested)
  if (repo === undefined) {
    if (conflict) {
      throw refused(`A write worker is already using ${requested} or an overlapping folder, and the folder is not inside a Git work tree, so it cannot be isolated`, 'worker-directory/conflict')
    }
    throw refused(`Git isolation was requested for ${requested}, but it is not inside a Git work tree`, 'worker-directory/conflict')
  }

  const { base, created: baseCreated, identity: baseIdentity } = await worktreesBase(rt, auth, repo.root)
  const label = String(bot.id ?? 'worker').replace(/[^A-Za-z0-9._-]+/gu, '_').replace(/^[._-]+|[._-]+$/gu, '').slice(0, 24) || 'worker'
  let target
  let targetIdentity
  for (let attempt = 0; attempt < 5 && target === undefined; attempt += 1) {
    const name = `${label}-${randomUUID().replace(/-/gu, '').slice(0, 12)}`
    const candidate = join(base, name)
    if (!within(candidate, base) || !within(candidate, repo.root)) {
      await cleanupBase(base, baseCreated, baseIdentity)
      throw refused('The worktree target is outside this Bot\'s allowed folders', 'worker-directory/forbidden')
    }
    try {
      await mkdir(candidate, { mode: 0o700 })
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        await cleanupBase(base, baseCreated, baseIdentity)
        throw refused(`Could not create a worktree directory: ${gitErrorDetail(error)}`, 'worker-directory/unsafe')
      }
      continue
    }
    targetIdentity = await ownedDirectoryIdentity(candidate)
    if (targetIdentity === undefined) {
      await cleanupBase(base, baseCreated, baseIdentity)
      throw refused('The worktree target is not a safe directory', 'worker-directory/unsafe')
    }
    target = candidate
  }
  if (target === undefined) {
    await cleanupBase(base, baseCreated, baseIdentity)
    throw refused('Could not find a free worktree folder name', 'worker-directory/unsafe')
  }

  let filterArgs
  try {
    filterArgs = await filterOverrides(repo.top)
  } catch (error) {
    await rollbackWorktree(repo.top, target, base, baseCreated, baseIdentity, targetIdentity)
    throw error
  }
  if (!(await ownsDirectory(target, targetIdentity))) {
    await rollbackWorktree(repo.top, target, base, baseCreated, baseIdentity, targetIdentity)
    throw refused('The worktree target changed before Git could use it', 'worker-directory/unsafe')
  }
  try {
    await git(['-C', repo.top, ...GIT_HARDENING, ...filterArgs, 'worktree', 'add', '--detach', '--', target, 'HEAD'])
  } catch (error) {
    await rollbackWorktree(repo.top, target, base, baseCreated, baseIdentity, targetIdentity)
    const reason = conflict
      ? `A write worker is already using ${requested} or an overlapping folder`
      : 'Git isolation was requested'
    throw refused(`${reason}, but a safe Git worktree could not be created: ${gitErrorDetail(error)}`, 'worker-directory/conflict')
  }

  const realTarget = await realpath(target).catch(() => undefined)
  const gitEntry = realTarget === undefined ? undefined : await lstat(join(realTarget, '.git')).catch(() => undefined)
  if (realTarget === undefined || !samePath(realTarget, target) || !(await ownsDirectory(target, targetIdentity))
    || !within(realTarget, repo.root) || await isSensitive(rt, realTarget, auth.teamReal) || gitEntry === undefined) {
    await rollbackWorktree(repo.top, target, base, baseCreated, baseIdentity, targetIdentity)
    throw refused(`The new Git worktree failed its directory checks: ${requested}`, 'worker-directory/unsafe')
  }

  // A worker started in a repository subfolder gets the matching folder in the
  // worktree when it exists; otherwise the worktree root is the safe equivalent.
  let result = realTarget
  const rel = relative(repo.top, requested)
  if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    const mapped = await realDirectory(join(realTarget, rel))
    if (mapped !== undefined && within(mapped, realTarget) && !(await isSensitive(rt, mapped, auth.teamReal))) result = mapped
  }
  return result
}

/**
 * Resolve the absolute, real directory for one worker.
 *
 * @param {object} rt active DS Bot runtime (teamFolder, guarded/inData, extraDirsOf; optional)
 * @param {object} bot Bot whose authorization applies (id, workDir, extraDirs)
 * @param {{ cwd?: string, mode: 'read' | 'write', isolate?: boolean }} input
 * @param {Array<{ id?: string, botId?: string, cwd: string, mode: 'read' | 'write' }>} [active]
 * @returns {Promise<string>} canonical absolute directory path; rejects when not authorized
 */
export async function resolveWorkerDirectory(rt, bot, input, active) {
  return serialized(async () => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw refused('Worker directory options are required', 'worker-directory/invalid')
    }
    if (input.mode !== 'read' && input.mode !== 'write') {
      throw refused('Worker mode must be "read" or "write"', 'worker-directory/invalid')
    }
    if (input.isolate !== undefined && typeof input.isolate !== 'boolean') {
      throw refused('Worker isolate must be a boolean', 'worker-directory/invalid')
    }
    if (input.isolate === true && input.mode !== 'write') {
      throw refused('Git isolation requires a write worker', 'worker-directory/conflict')
    }
    if (input.cwd !== undefined && input.cwd !== null && typeof input.cwd !== 'string') {
      throw refused('Worker cwd must be a string', 'worker-directory/invalid')
    }
    const activeWorkers = active === undefined || active === null ? [] : active
    if (!Array.isArray(activeWorkers)) throw refused('Active workers must be an array', 'worker-directory/invalid')

    const auth = await authorization(rt, bot)
    let wanted
    if (input.cwd === undefined || input.cwd === null || input.cwd === '') {
      wanted = auth.primary
    } else {
      if (input.cwd.includes('\0') || input.cwd.trim() === '') {
        throw refused('Worker cwd must be a usable path', 'worker-directory/invalid')
      }
      const expanded = expandHome(input.cwd)
      wanted = isAbsolute(expanded) ? resolve(expanded) : resolve(auth.primary, expanded)
    }

    const requested = await realDirectory(wanted)
    if (requested === undefined) {
      throw refused(`Worker directory does not exist or is not a folder: ${input.cwd ?? auth.primary}`, 'worker-directory/forbidden')
    }
    if (!auth.roots.some(root => within(requested, root))) {
      throw refused(`Worker directory is outside this Bot's allowed folders: ${requested}`, 'worker-directory/forbidden')
    }
    if (auth.roots.some(root => isInsideWorktreesControl(root, requested))) {
      throw refused(`A managed worktree folder cannot be requested directly: ${requested}`, 'worker-directory/forbidden')
    }
    if (input.mode === 'write' && hasStagedInboxSegment(requested)) {
      throw refused(`A write worker directory cannot be inside the read-only staged inbox: ${requested}`, 'worker-directory/forbidden')
    }
    if (await isSensitive(rt, requested, auth.teamReal)) {
      throw refused(`Worker directory is inside sensitive data: ${requested}`, 'worker-directory/sensitive')
    }

    const conflict = input.mode === 'write' ? await conflictingWorker(requested, activeWorkers) : false
    const isolate = input.isolate === true
    if (!conflict && !isolate) return requested
    return await createWorktree(rt, bot, auth, requested, { conflict })
  })
}

/**
 * Re-check a worker's already-resolved directory before starting it again.
 * Never creates directories or worktrees.
 *
 * @param {object} rt runtime
 * @param {object} bot Bot whose authorization applies
 * @param {{ id?: string, botId?: string, cwd: string, mode?: 'read' | 'write' }} worker
 * @returns {Promise<string>} canonical absolute directory path; rejects when unsafe or unauthorized
 */
export async function validateWorkerDirectory(rt, bot, worker) {
  return serialized(async () => {
    if (worker === null || typeof worker !== 'object' || Array.isArray(worker)) {
      throw refused('A worker is required', 'worker-directory/invalid')
    }
    if (worker.botId !== undefined && bot?.id !== undefined && worker.botId !== bot.id) {
      throw refused('The worker belongs to a different Bot', 'worker-directory/forbidden')
    }
    if (worker.mode !== undefined && worker.mode !== 'read' && worker.mode !== 'write') {
      throw refused('Worker mode must be "read" or "write"', 'worker-directory/invalid')
    }
    if (!nonEmptyPath(worker.cwd) || !isAbsolute(expandHome(worker.cwd))) {
      throw refused('A worker directory must be an absolute path', 'worker-directory/invalid')
    }
    const auth = await authorization(rt, bot)
    const wanted = resolve(expandHome(worker.cwd))
    const real = await realDirectory(wanted)
    if (real === undefined) {
      throw refused(`Worker directory does not exist or is not a folder: ${worker.cwd}`, 'worker-directory/forbidden')
    }
    if (!auth.roots.some(root => within(real, root))) {
      throw refused(`Worker directory is outside this Bot's allowed folders: ${real}`, 'worker-directory/forbidden')
    }
    if (worker.mode === 'write' && hasStagedInboxSegment(real)) {
      throw refused(`A write worker directory cannot be inside the read-only staged inbox: ${real}`, 'worker-directory/forbidden')
    }
    if (await isSensitive(rt, real, auth.teamReal)) {
      throw refused(`Worker directory is inside sensitive data: ${real}`, 'worker-directory/sensitive')
    }
    return real
  })
}
