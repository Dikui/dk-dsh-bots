// Self-contained environment scrubbing, executable discovery, bounded probe
// execution, and Grok CLI leader-socket isolation helpers for the X connector.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const DROP_EXACT = new Set([
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
])
const DROP_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_']
const INJECTED_GIT_CONFIG_ENV_RE = /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/i
export const PROBE_FORCE_KILL_AFTER_MS = 1_000
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024
const POST_KILL_CLOSE_MS = 250
const SIGN_IN_TIMEOUT_MS = 6_000

const SHIM_PROGRAM = /SET "_prog=(?:%dp0%\\)?([^"\\]+?)(?:\.exe)?"/iu
const CMD_SAFE = /^[\w\-.:/\\=@+,~ ]*$/u

let found = { at: 0, dirs: [] }
let looking

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isInjectedGitConfigEnvKey(key) {
  return INJECTED_GIT_CONFIG_ENV_RE.test(String(key ?? ''))
}

function findEnvKey(env, upperName) {
  if (env === undefined || env === null) return undefined
  return Object.keys(env).find(key => key.toUpperCase() === upperName && env[key] !== undefined)
}

function setCaseInsensitiveEnv(env, name, value) {
  const upper = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && key !== name) delete env[key]
  }
  env[name] = value
}

export function isDroppedEnvKey(key) {
  const upper = String(key ?? '').toUpperCase()
  return isInjectedGitConfigEnvKey(upper)
    || DROP_EXACT.has(upper)
    || DROP_PREFIX.some(prefix => upper.startsWith(prefix))
}

function searchDirs() {
  const home = homedir()
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const extra of [
    ...found.dirs,
    join(home, '.grok', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    process.platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    process.platform === 'win32' ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm') : '',
    process.platform === 'win32' ? join(home, 'scoop', 'shims') : '',
    join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]) {
    if (extra !== '' && !dirs.includes(extra) && existsSync(extra)) dirs.push(extra)
  }
  return dirs
}

export function cleanEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (isDroppedEnvKey(key)) continue
    env[key] = value
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = searchDirs().join(delimiter)
  for (const [key, value] of Object.entries(extra)) {
    setCaseInsensitiveEnv(env, key, value)
  }
  // An isolated Grok home and GROK_AUTH_PATH are mutually exclusive.
  if (Object.keys(env).some(key => key.toUpperCase() === 'GROK_HOME')) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'GROK_AUTH_PATH') delete env[key]
    }
  }
  return env
}

export function withProbeEnv(env = cleanEnv()) {
  const next = { ...env }
  const existingKey = findEnvKey(next, 'MISE_OFFLINE')
  if (existingKey === undefined || String(next[existingKey]).trim() === '') {
    setCaseInsensitiveEnv(next, existingKey ?? 'MISE_OFFLINE', '1')
  }
  return next
}

export function probeEnv(extra = {}) {
  return withProbeEnv(cleanEnv(extra))
}

function probeEnvWithOverride(overrideEnv, extraEnv) {
  const merged = {}
  if (overrideEnv !== undefined && overrideEnv !== null && overrideEnv !== process.env) {
    for (const [key, value] of Object.entries(overrideEnv)) {
      if (value === undefined || isDroppedEnvKey(key)) continue
      setCaseInsensitiveEnv(merged, key, String(value))
    }
  }
  if (extraEnv !== undefined && extraEnv !== null) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined || isDroppedEnvKey(key)) continue
      setCaseInsensitiveEnv(merged, key, String(value))
    }
  }
  return probeEnv(merged)
}

function isChildAlive(child) {
  return child !== undefined && child.exitCode == null && child.signalCode == null
}

function killWindowsTree(child, spawnKiller = spawn) {
  if (!isChildAlive(child)) return
  const pid = child.pid
  const fallback = () => {
    if (isChildAlive(child)) {
      try { child.kill() } catch {}
    }
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    fallback()
    return
  }
  try {
    const killer = spawnKiller('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    let fellBack = false
    const onFail = () => {
      if (fellBack) return
      fellBack = true
      fallback()
    }
    killer?.once?.('error', onFail)
    killer?.once?.('close', (code) => { if (code !== 0) onFail() })
    killer?.unref?.()
  } catch {
    fallback()
  }
}

function signalChild(child, signal, { processGroup = false, platform = process.platform, spawnKiller = spawn } = {}) {
  if (!isChildAlive(child)) return
  if (platform === 'win32') {
    killWindowsTree(child, spawnKiller)
    return
  }
  const pid = child.pid
  if (processGroup && Number.isSafeInteger(pid) && pid > 1) {
    try {
      process.kill(-pid, signal)
      return
    } catch {}
  }
  try { child.kill(signal) } catch {}
}

export function runProbeCommand(file, args, {
  env,
  timeoutMs = 5_000,
  forceKillAfterMs = PROBE_FORCE_KILL_AFTER_MS,
  maxOutputBytes = MAX_PROBE_OUTPUT_BYTES,
  signal,
  spawnOptions = {},
  spawnCommand = spawn,
} = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, timedOut: false, aborted: true, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error: new Error('probe aborted') })
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ ok: false, timedOut: true, aborted: false, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error: new Error('probe timed out') })
  }
  return new Promise((resolveDone) => {
    const processGroup = process.platform !== 'win32'
    let child
    try {
      child = spawnCommand(file, args, {
        ...spawnOptions,
        env: withProbeEnv(env ?? cleanEnv()),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: processGroup,
      })
    } catch (error) {
      resolveDone({ ok: false, timedOut: false, aborted: false, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error })
      return
    }

    let settled = false
    let timedOut = false
    let aborted = false
    let overflowed = false
    let killing = false
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let timeoutTimer
    let forceKillTimer
    let postKillTimer

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(forceKillTimer)
      clearTimeout(postKillTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = ({ code = null, sig = null, spawnError } = {}) => {
      if (settled) return
      settled = true
      cleanup()
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      const ok = spawnError === undefined && !timedOut && !aborted && !overflowed && code === 0 && sig === null
      const error = ok ? null : (spawnError ?? new Error(
        timedOut ? 'probe timed out'
          : aborted ? 'probe aborted'
            : overflowed ? 'probe output limit exceeded'
              : `probe exited${sig !== null ? ` on ${sig}` : code !== null ? ` with code ${code}` : ''}`,
      ))
      resolveDone({ ok, timedOut, aborted, overflowed, stdout, stderr, code, signal: sig, error })
    }

    const schedulePostKillClose = (fallbackSig) => {
      postKillTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish({ code: child.exitCode, sig: child.signalCode ?? fallbackSig })
      }, POST_KILL_CLOSE_MS)
      postKillTimer.unref?.()
    }

    const beginKill = () => {
      if (killing || settled) return
      killing = true
      clearTimeout(timeoutTimer)
      if (process.platform === 'win32') {
        signalChild(child, 'SIGKILL', { processGroup: false })
        schedulePostKillClose('SIGKILL')
        return
      }
      signalChild(child, 'SIGTERM', { processGroup })
      forceKillTimer = setTimeout(() => {
        if (settled) return
        signalChild(child, 'SIGKILL', { processGroup })
        schedulePostKillClose('SIGKILL')
      }, Math.max(0, forceKillAfterMs))
      forceKillTimer.unref?.()
    }

    const onAbort = () => {
      if (killing || settled) return
      aborted = true
      beginKill()
    }

    child.stdout?.on('data', (chunk) => {
      if (overflowed || killing || settled) return
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      if (stdoutBytes + size > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      stdoutBytes += size
      stdout += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      if (overflowed || killing || settled) return
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      if (stderrBytes + size > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      stderrBytes += size
      stderr += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk)
    })

    child.once('error', spawnError => finish({ spawnError }))
    child.once('close', (code, sig) => finish({ code, sig }))

    timeoutTimer = setTimeout(() => {
      if (killing || settled) return
      timedOut = true
      beginKill()
    }, timeoutMs)
    timeoutTimer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const outputOf = async (file, args, options) => {
  const result = await runProbeCommand(file, args, { timeoutMs: 5_000, forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS, env: probeEnv(), ...options })
  return result.ok ? result.stdout : undefined
}

export function refreshSearchDirs({ force = false, platform = process.platform } = {}) {
  const windows = platform === 'win32'
  if (!(windows && force) && Date.now() - found.at < 60_000) return Promise.resolve()
  if (looking) return looking
  looking = Promise.all([
    windows ? undefined : outputOf(process.env.SHELL ?? '/bin/sh', ['-l', '-c', 'printf %s "$PATH"']),
    windows ? undefined : outputOf('npm', ['prefix', '-g']),
  ]).then(([loginPath, prefix]) => {
    const npmBin = windows ? (process.env.APPDATA ? join(process.env.APPDATA, 'npm') : undefined)
      : prefix?.trim() ? join(prefix.trim(), 'bin') : undefined
    found = { at: Date.now(), dirs: [...(loginPath ?? '').split(delimiter).filter(Boolean), ...(npmBin ? [npmBin] : [])] }
  }).finally(() => { looking = undefined })
  return looking
}

export function findExecutable(name, { platform = process.platform, env = process.env, isFile: fileExists = isFile } = {}) {
  const windows = platform === 'win32'
  const pathJoin = windows ? win32.join : join
  const allowedExt = ['.cmd', '.exe', '.bat', '.com']
  const hasExtension = allowedExt.includes(win32.extname(name).toLowerCase())
  if (name.includes('/') || name.includes('\\')) {
    if (windows && !hasExtension) return undefined
    const path = name.startsWith('~') ? join(homedir(), name.slice(1)) : name
    return fileExists(path) ? path : undefined
  }
  const pathExt = env.PATHEXT === undefined ? allowedExt : env.PATHEXT.split(';').map(ext => ext.toLowerCase()).filter(ext => allowedExt.includes(ext))
  const extensions = windows && !hasExtension ? pathExt : ['']
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const dirs = windows ? [...(env[pathKey] ?? '').split(';').filter(Boolean), ...(platform === process.platform ? searchDirs() : [])] : searchDirs()
  const seen = windows ? new Set() : undefined
  for (const dir of dirs) {
    if (seen !== undefined) {
      if (!win32.isAbsolute(dir)) continue
      const key = win32.normalize(dir).replace(/\\+$/u, '')
      if (seen.has(key)) continue
      seen.add(key)
    }
    for (const ext of extensions) {
      const path = pathJoin(dir, `${name}${ext}`)
      if (fileExists(path)) return path
    }
  }
  return undefined
}

function shimLaunch(shim, dir, { exists, find }) {
  const line = shim.split(/\r?\n/u).filter(text => text.includes('%*')).at(-1) ?? ''
  const paths = [...line.matchAll(/"([^"]+)"/gu)].map(match => match[1])
  if (paths.length === 0) return undefined
  const stripShimDir = path => path.replace(/^%~?dp0%?\\?/iu, '')
  const script = stripShimDir(paths.at(-1))
  if (/%[^%\\/]+%/u.test(script)) return undefined
  const target = win32.resolve(dir, script)
  if (paths.length === 1 && /\.exe$/iu.test(target)) return { file: target }
  const named = paths.length > 1 && paths[0] !== '%_prog%' ? win32.resolve(dir, stripShimDir(paths[0])) : undefined
  const program = SHIM_PROGRAM.exec(shim)?.[1] ?? 'node'
  const runner = named !== undefined && exists(named) ? named : exists(win32.join(dir, `${program}.exe`)) ? win32.join(dir, `${program}.exe`) : find(program)
  return runner !== undefined && /\.exe$/iu.test(runner) ? { file: runner, script: target } : undefined
}

export function launchOf(executable, args, { platform = process.platform, readFile = readFileSync, exists = existsSync, find = findExecutable } = {}) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(executable)) return { file: executable, args }
  let shim = ''
  try { shim = readFile(executable, 'utf8') } catch { /* started through cmd.exe below */ }
  const shimmed = shimLaunch(shim, win32.dirname(executable), { exists, find })
  if (shimmed !== undefined) return { file: shimmed.file, args: shimmed.script === undefined ? args : [shimmed.script, ...args] }
  if (![executable, ...args].every(arg => CMD_SAFE.test(arg))) {
    throw new Error(`${win32.basename(executable)} is a batch file that cannot start with these arguments. Point to its .exe or Node script instead.`)
  }
  const line = [executable, ...args].map(arg => (arg === '' || arg.includes(' ') ? `"${arg}"` : arg)).join(' ')
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
}

export async function probeVersion(executable, args, env, { timeoutMs = 10_000, forceKillAfterMs = PROBE_FORCE_KILL_AFTER_MS, maxOutputBytes = MAX_PROBE_OUTPUT_BYTES, signal } = {}) {
  try {
    const launch = launchOf(executable, args)
    const result = await runProbeCommand(launch.file, launch.args, {
      timeoutMs,
      forceKillAfterMs,
      maxOutputBytes,
      signal,
      env: withProbeEnv(env ?? cleanEnv()),
      spawnOptions: launch.options,
    })
    if (!result.ok || result.timedOut || result.aborted || result.overflowed) return { ok: false, version: undefined }
    const clean = text => String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    const lines = `${clean(result.stdout)}\n${clean(result.stderr)}`
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
    const text = lines.find(line => /\d+\.\d+/.test(line) && !/^(?:error|warn(?:ing)?):/iu.test(line))
      ?? lines.find(line => !/^(?:error|warn(?:ing)?):/iu.test(line))
      ?? lines[0]
    return { ok: result.ok, version: text }
  } catch {
    return { ok: false, version: undefined }
  }
}

const isAbsoluteFor = (value, platform) => (platform === 'win32' ? win32.isAbsolute(value) : (posix.isAbsolute(value) || isAbsolute(value)))
const isNonEmptyString = value => typeof value === 'string' && value.trim() !== ''

function rawEnvValue(env, name, platform) {
  if (env === undefined || env === null || name === undefined) return ''
  const key = platform === 'win32' ? findEnvKey(env, name.toUpperCase()) : name
  return key === undefined ? '' : String(env[key] ?? '')
}

function readJsonFile(file) {
  try {
    const text = readFileSync(file, 'utf8')
    return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text)
  } catch {
    return undefined
  }
}

function probeGrokAuth(home, platform, env, isolated) {
  let file = isolated === true ? '' : rawEnvValue(env, 'GROK_AUTH_PATH', platform)
  if (!file) {
    const root = rawEnvValue(env, 'GROK_HOME', platform) || (isolated ? '' : join(home, '.grok'))
    if (!root) return null
    file = join(root, 'auth.json')
  }
  if (!isAbsoluteFor(file, platform) || !isFile(file)) return null
  const store = readJsonFile(file)
  if (!store || typeof store !== 'object' || Array.isArray(store)) return null
  const signedIn = Object.values(store).some((session) => {
    if (session?.auth_mode !== 'oidc' || !isNonEmptyString(session.key)) return false
    if ([session.refresh_token, session.oidc_issuer, session.oidc_client_id].every(isNonEmptyString)) return true
    const expiresAt = session.expires_at == null
      ? Date.parse(session.create_time) + 30 * 24 * 60 * 60 * 1000
      : Date.parse(session.expires_at)
    return expiresAt > Date.now()
  })
  return signedIn ? true : null
}

function parseJsonSignIn(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (trimmed === '') return null
  const candidate = trimmed.startsWith('{') ? trimmed : trimmed.match(/\{[\s\S]*\}$/u)?.[0]
  if (!candidate) return null
  try {
    const parsed = JSON.parse(candidate)
    if (parsed === null || typeof parsed !== 'object') return null
    for (const key of ['loggedIn', 'logged_in', 'authenticated', 'signedIn', 'signed_in']) {
      if (typeof parsed[key] === 'boolean') return parsed[key]
    }
  } catch {}
  return null
}

function classifySignIn(error, stdout, stderr, check) {
  const fromJson = parseJsonSignIn(stdout)
  if (fromJson !== null) return fromJson
  const text = `${stdout ?? ''}${stderr ?? ''}`
  if (/not (?:logged|signed) in|not authenticated|unauthenticated|partially authenticated|no (?:active )?(?:account|credentials|token)|please (?:log ?in|sign ?in|authenticate)/iu.test(text)) {
    return false
  }
  if (/(?:logged|signed) in/iu.test(text) || /^authenticated(?:\s|$|[:.,])/imu.test(text)) {
    return true
  }
  if (check.nonEmpty === true && error === null && String(stdout ?? '').trim() !== '') return true
  return null
}

function mergeExtraEnv(base, extra) {
  if (extra === undefined || extra === null) return base
  const merged = base !== undefined && base !== null ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) setCaseInsensitiveEnv(merged, key, value)
  }
  return merged
}

export async function probeSignIn(executable, check, {
  home = homedir(),
  platform = process.platform,
  env = process.env,
  extraEnv,
  isolated = false,
  timeoutMs = SIGN_IN_TIMEOUT_MS,
  forceKillAfterMs = PROBE_FORCE_KILL_AFTER_MS,
  maxOutputBytes = MAX_PROBE_OUTPUT_BYTES,
  signal,
} = {}) {
  const deadline = Date.now() + timeoutMs
  for (let current = check; current !== undefined; current = current.fallback) {
    if (signal?.aborted) return null
    const fileEnv = isolated ? (extraEnv ?? {}) : mergeExtraEnv(env, extraEnv)
    let result = null
    if (current.grokAuth === true) {
      result = probeGrokAuth(home, platform, fileEnv, isolated)
    } else if (current.args !== undefined) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      try {
        const launch = launchOf(executable, current.args)
        const ran = await runProbeCommand(launch.file, launch.args, {
          timeoutMs: remaining,
          forceKillAfterMs,
          maxOutputBytes,
          signal,
          env: probeEnvWithOverride(env, extraEnv),
          spawnOptions: launch.options,
        })
        if (!ran.timedOut && !ran.aborted && !ran.overflowed) {
          result = classifySignIn(ran.ok ? null : ran.error, ran.stdout, ran.stderr, current)
        }
      } catch {
        result = null
      }
    }
    if (signal?.aborted) return null
    if (result !== null) return result
  }
  return null
}

export const MIN_GROK_SOCKET_VERSION = '1.0.97'

export function compareVersions(a, b) {
  const parts = (value) => {
    const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(value ?? ''))
    if (match === null) return undefined
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
  }
  const left = parts(a)
  const right = parts(b)
  if (left === undefined || right === undefined) return 0
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

export function grokSocketIsolationAvailable(version) {
  if (typeof version !== 'string' || version.trim() === '') return false
  if (!/(\d+)\.(\d+)(?:\.(\d+))?/.test(version)) return false
  return compareVersions(version, MIN_GROK_SOCKET_VERSION) >= 0
}

export function grokLeaderSocket(baseRoute, profileId, profileDir) {
  const hash = createHash('sha256').update(`grok-leader\0${homedir()}\0${baseRoute}\0${profileId}\0${profileDir ?? ''}`).digest('hex').slice(0, 10)
  const root = process.platform === 'win32' ? resolve(tmpdir(), `dsbg-${hash}`) : `/tmp/dsbg-${hash}`
  return { dir: root, path: join(root, 'leader.sock') }
}

export function ensureSecureSocketDir(dir) {
  if (typeof dir !== 'string' || dir.trim() === '' || hasControlChars(dir)) {
    throw new Error('Leader socket folder path is invalid')
  }
  let stat
  try {
    stat = lstatSync(dir)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (stat === undefined) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('Leader socket folder could not be created securely')
      throw error
    }
    stat = lstatSync(dir)
  }
  if (!stat.isDirectory()) {
    throw new Error('Leader socket folder is occupied by something that is not a plain directory')
  }
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('Leader socket folder is accessible to group or others')
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error('Leader socket folder is owned by another user')
    }
  }
  try { chmodSync(dir, 0o700) } catch {}
  return dir
}
