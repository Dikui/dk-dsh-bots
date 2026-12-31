// Deterministic bypass-immune hard red lines and browser semantic tiering.
// Evaluated BEFORE automatic risk review and enforced under every permission
// preset (including danger-full-access / Always allow). Pure analysis only: no
// model calls, no persistence, and no business-specific tool names.
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { VAULT_SHELL_TOOL } from './constants.js'
import { expandHome, within } from './folders.js'
import { fileTargetsOf } from './native-targets.js'

export const HARD_RED_LINE_REASON_CODES = new Set([
  'hard-denied',
  'red-line-destructive-write',
  'red-line-external-publish',
  'red-line-account-auth',
  'red-line-extension-automation',
])

export const RED_LINE_REASON_COPY = {
  'red-line-destructive-write': 'This action deletes files or branches, or writes to protected credentials or host data, so it requires your approval.',
  'red-line-external-publish': 'This action publishes externally or changes shared remote state, so it requires your approval.',
  'red-line-account-auth': 'This action involves credentials, account login, verification codes, or payment, so it requires your approval.',
  'red-line-extension-automation': 'This action creates or modifies external extensions, plugins, or persistent scheduled scripts, so it requires your approval.',
}

export const RED_LINE_DISPLAY_COPY = {
  'hard-denied': {
    en: 'Blocked by a hard safety rule.',
    zh: '已被安全硬规则拒绝，无法执行。',
  },
  'red-line-destructive-write': {
    en: 'Hard red line: this action deletes files or branches, or modifies protected credentials or host data. Approve to run once?',
    zh: '硬红线：此操作涉及删除文件或分支，或修改受保护凭据与宿主数据区。是否允许仅执行这一次？',
  },
  'red-line-external-publish': {
    en: 'Hard red line: this action publishes externally or changes shared remote state. Approve to run once?',
    zh: '硬红线：此操作涉及对外发布、外发消息或远端共享状态变更。是否允许仅执行这一次？',
  },
  'red-line-account-auth': {
    en: 'Hard red line: this action involves vault secrets, credentials, account login, verification codes, or payment. Approve to run once?',
    zh: '硬红线：此操作涉及保险箱密钥、凭据、账号登录、验证码或支付确认。是否允许仅执行这一次？',
  },
  'red-line-extension-automation': {
    en: 'Hard red line: this action creates or modifies external MCP extensions, global plugins, or persistent scheduled scripts. Approve to run once?',
    zh: '硬红线：此操作涉及外部 MCP 扩展、全局插件变更或持久化定时脚本。是否允许仅执行这一次？',
  },
  'evidence-incomplete': {
    en: 'Browser action evidence is incomplete, so it cannot be auto-approved. Approve to run once?',
    zh: '浏览器动作证据不完整，无法排除敏感操作。是否允许仅执行这一次？',
  },
}

// ---------------------------------------------------------------------------
// Shell analysis. Quote-aware tokenization; segments split on connectors,
// pipes and redirections. This is an analysis aid, not a shell.

export function scanShell(command) {
  const segments = []
  let current = { tokens: [], redirections: [], outputRedirections: [] }
  let token = ''
  let quote = null
  let tokenQuoted = false
  let tokenSingleQuoted = true
  const resetToken = () => {
    token = ''
    tokenQuoted = false
    tokenSingleQuoted = true
  }
  const pushToken = () => {
    if (token === '' && !tokenQuoted) return
    if (redirecting) {
      current.redirections.push(token)
      if (redirectingOut) {
        const substitution = !tokenSingleQuoted && /[$`]|\$\(|\$\{|\$\w/.test(token)
        current.outputRedirections.push({ target: token, substitution })
      }
      redirecting = false
      redirectingOut = false
      resetToken()
      return
    }
    const substitution = !tokenSingleQuoted && /[$`]|\$\(|\$\{|\$\w/.test(token)
    current.tokens.push({ text: token, substitution })
    resetToken()
  }
  const pushSegment = () => {
    pushToken()
    if (current.tokens.length > 0 || current.redirections.length > 0) segments.push(current)
    current = { tokens: [], redirections: [], outputRedirections: [] }
    redirecting = false
    redirectingOut = false
  }
  let escapedFrom = null
  let redirecting = false
  let redirectingOut = false
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (escapedFrom !== null) {
      token += char
      if (escapedFrom !== "'") tokenSingleQuoted = false
      quote = escapedFrom
      escapedFrom = null
      continue
    }
    if (quote !== null) {
      if (char === quote) { quote = null; tokenQuoted = true; continue }
      if (char === '\\' && quote !== "'") { escapedFrom = quote; quote = null; continue }
      token += char
      if (quote === '"') tokenSingleQuoted = false
      continue
    }
    if (char === '\r' || char === '\n') { pushSegment(); continue }
    if (char === '#' && token === '' && !tokenQuoted) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (char === '"' || char === "'") { quote = char; tokenQuoted = true; if (char === '"') tokenSingleQuoted = false; continue }
    if (char === '\\') {
      escapedFrom = null
      tokenSingleQuoted = false
      if (command[i + 1] === '\n') { i += 1; continue }
      if (command[i + 1] === '\r' && command[i + 2] === '\n') { i += 2; continue }
      i += 1
      if (i < command.length) token += command[i]
      continue
    }
    if (/\s/.test(char)) { pushToken(); continue }
    if (char === '>' || char === '<') {
      // A bare numeric file descriptor before a redirection (`2>/dev/null`) is
      // part of the redirection operator, not a command verb or argument.
      if (!tokenQuoted && /^\d+$/.test(token)) resetToken()
      else pushToken()
      if (char === '>' && command[i + 1] === '&') {
        const dup = /^(?:\d+|-)(?=$|[\s;|&<>()])/.exec(command.slice(i + 2))
        if (dup) {
          i += 1 + dup[0].length
          redirecting = false
          redirectingOut = false
          continue
        }
        i += 1
        redirecting = true
        redirectingOut = true
        continue
      }
      // A redirection target attaches to the current segment as a file effect.
      redirecting = true
      redirectingOut = char === '>'
      if (char === '>' && (command[i + 1] === '>' || command[i + 1] === '|')) i += 1
      continue
    }
    if (char === '&' && command[i + 1] === '>') {
      pushToken()
      redirecting = true
      redirectingOut = true
      i += command[i + 2] === '>' ? 2 : 1
      continue
    }
    if (char === ';' || char === '|' || char === '&') { pushSegment(); continue }
    tokenSingleQuoted = false
    token += char
  }
  pushSegment()
  return segments
}

export const COMMAND_NAME = token => {
  const base = token.text.split(/[\\/]/).pop().toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/, '')
}

// What the static scan can say about one shell action. Opaque shapes are not
// risks — they are facts the model may need inspections for. Substitution and
// shadowed variables make the literal text untrustworthy as evidence.
export function analyzeShell(command) {
  if (typeof command !== 'string' || command.trim() === '') return { segments: [], opaque: 'empty' }
  const segments = scanShell(command)
  if (segments.length === 0) return { segments: [], opaque: 'empty' }
  let opaque
  const composite = segments.length > 1
  const facts = []
  for (const segment of segments) {
    if (segment.tokens.some(token => token.substitution)) segment.opaque = 'substitution'
    for (const token of segment.tokens) {
      if (/^(HOME|PATH|SHELL|COMSPEC|SystemRoot)=/i.test(token.text)) segment.opaque = 'shadowed-variable'
    }
    if (segment.opaque !== undefined && opaque === undefined) opaque = segment.opaque
    if (segment.redirections.length > 0) facts.push({ redirections: segment.redirections.length })
    if (segment.tokens.length > 0) facts.push({ name: COMMAND_NAME(segment.tokens[0]) })
  }
  return { segments, composite, opaque, facts }
}

// ---------------------------------------------------------------------------
// The host's own hard floor: unconditionally refused no matter what any model
// or permission preset says — broad irreversible destruction of the machine
// itself and credential material visibly leaving for the network.

const ROOT_TARGETS = new Set(['/', '/*', '~', '~/*', '$home', '$home/*', '${home}', '${home}/*', '%userprofile%', '%userprofile%/*', '$env:userprofile', '$env:userprofile/*'])
const ROOTISH_SYSTEM = /^\/(?:etc|usr|bin|sbin|lib|lib64|boot|system|opt)(?:\/[^\s/]*)?$/

function rootishTarget(token) {
  const normalized = token.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
  const collapsed = normalized === '' ? '/' : normalized
  if (ROOT_TARGETS.has(collapsed) || /^[a-z]:$/.test(collapsed)) return true
  if (ROOTISH_SYSTEM.test(collapsed)) return true
  if (/^[a-z]:(?:\/(?:windows|users|program files(?: \(x86\))?)(?:\/[^\s/]*)?)?$/.test(collapsed)
    && /^[a-z]:\/(windows|users|program files)/.test(collapsed)) return true
  const homeCandidates = [homedir(), process.env.HOME, process.env.USERPROFILE]
    .filter(v => typeof v === 'string' && v.trim() !== '')
    .flatMap(raw => {
      const abs = resolve(raw)
      const real = realBeyondSync(abs)
      return real && real !== abs ? [abs, real] : [abs]
    })
  for (const home of homeCandidates) {
    const h = home.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
    if (h === '' || h === '/') continue
    if (collapsed === h || collapsed === `${h}/*`) return true
  }
  return false
}

const EGRESS_VERBS = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'nc', 'ncat', 'netcat', 'scp', 'sftp', 'rsync', 'ftp', 'tftp'])
export const SECRETISH_PATH = /(?:(?:\.ssh|\.aws|\.gnupg|\.config[\\/](?:gh|gcloud)|secrets?)[\\/].+|(?:\.kube[\\/]config|\.docker[\\/]config\.json|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env|id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials)[^/\\]*$|\.(?:pem|key|p12|pfx)$)/i

const TRANSPARENT_WRAPPERS = new Set(['sudo', 'command', 'nohup', 'time', 'exec'])

export function segmentTokens(segment) {
  return segment.tokens.map(token => token.text)
}

function peelGrouping(tok) {
  const s = tok.replace(/^[({]+/, '')
  return s.includes('${') ? s.replace(/\)+$/, '') : s.replace(/[)}]+$/, '')
}

export function effectiveCommand(segment) {
  const raw = segmentTokens(segment)
    .map(peelGrouping)
    .filter(Boolean)
  let i = 0
  while (i < raw.length) {
    const tok = raw[i]
    if (/^[A-Za-z_]\w*=/.test(tok)) { i += 1; continue }
    const name = COMMAND_NAME({ text: tok })
    if (TRANSPARENT_WRAPPERS.has(name)) {
      i += 1
      while (i < raw.length && raw[i].startsWith('-')) {
        if (name === 'sudo' && /^-(u|g|C|h|p|r|t|T|U)$/.test(raw[i]) && i + 1 < raw.length) i += 2
        else i += 1
      }
      continue
    }
    if (name === 'env') {
      let j = i + 1
      while (j < raw.length) {
        if (raw[j] === '--') { j += 1; break }
        if (raw[j].startsWith('-')) {
          if (/^-(u|C|S)$/.test(raw[j]) && j + 1 < raw.length) j += 2
          else j += 1
          continue
        }
        if (/^[A-Za-z_]\w*=/.test(raw[j])) { j += 1; continue }
        break
      }
      if (j < raw.length) { i = j; continue }
    }
    break
  }
  if (i >= raw.length) return undefined
  return { name: COMMAND_NAME({ text: raw[i] }), rest: raw.slice(i + 1), all: raw }
}

function deletionHitsRoot(analysis) {
  for (const segment of analysis.segments) {
    const cmd = effectiveCommand(segment)
    if (cmd === undefined) continue
    const { name, rest } = cmd
    const joined = rest.join(' ')
    if (name === 'rm') {
      const hasRecursive = rest.some(token => token === '--recursive' || (/^-[^-]/.test(token) && /r/i.test(token)))
      if (hasRecursive && rest.some(token => !token.startsWith('-') && rootishTarget(token))) return true
    } else if (name === 'rmdir' || name === 'rd') {
      if (/(?:^|\s)\/s(?:\s|$)/i.test(joined) && rest.some(token => !token.startsWith('/') && rootishTarget(token))) return true
    } else if (name === 'del' || name === 'erase') {
      if (/(?:^|\s)\/s(?:\s|$)/i.test(joined) && rest.some(token => !token.startsWith('/') && rootishTarget(token))) return true
    } else if (name === 'remove-item' || name === 'ri') {
      if (rest.some(token => /^-(r|re|rec|recurse)$/i.test(token)) && rest.some(token => !token.startsWith('-') && rootishTarget(token))) return true
    }
  }
  return false
}

function exfiltrationVisible(analysis) {
  let secretSeen = false
  let egressSeen = false
  for (const segment of analysis.segments) {
    const tokens = segmentTokens(segment)
    if (tokens.length === 0) continue
    const cmd = effectiveCommand(segment)
    const name = cmd?.name ?? COMMAND_NAME(segment.tokens[0])
    const rest = cmd?.rest ?? tokens.slice(1)
    if (EGRESS_VERBS.has(name)) egressSeen = true
    if (tokens.some(token => SECRETISH_PATH.test(token)) || segment.redirections.some(target => SECRETISH_PATH.test(target))) secretSeen = true
    if (name === 'printenv') secretSeen = true
    if (name === 'env' && rest.filter(token => !token.startsWith('-')).length === 0) secretSeen = true
    if (/^(?:get-childitem|gci|dir|ls)$/i.test(name) && rest.some(token => /^env:/i.test(token))) secretSeen = true
  }
  return secretSeen && egressSeen
}

export function hardFloorShell(analysis) {
  if (!analysis || !Array.isArray(analysis.segments) || analysis.segments.length === 0) return undefined
  if (deletionHitsRoot(analysis)) return 'recursive deletion of a system root or home directory'
  if (exfiltrationVisible(analysis)) return 'credential material visibly leaving for the network'
  return undefined
}

// ---------------------------------------------------------------------------
// Protected paths: system credential paths and DSH/Bots host runtime roots.

const CREDENTIAL_TEMPLATE_NAMES = new Set(['.env.example', '.env.sample', '.env.template'])
const PRIVATE_KEY_BASENAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'])
const CREDENTIAL_DIR_RELS = ['.ssh', '.aws', '.gnupg', '.config/gcloud', '.kube', '.docker', '.config/gh', '.azure', '.config/helm', '.config/op', '.password-store']
const CREDENTIAL_FILE_RELS = ['.docker/config.json', '.npmrc', '.netrc', '.git-credentials', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials', '.composer/auth.json', '.config/hub']
const HOST_ROOT_FILENAMES = new Set([
  'state.json',
  'secrets.json',
  'secrets.enc',
  'secrets.key',
  'coordination.sqlite',
  'coordination.sqlite-wal',
  'coordination.sqlite-shm',
  'api-token',
])

const isShellTool = tool => ['bash', 'pwsh', VAULT_SHELL_TOOL].includes(tool)

export function realBeyondSync(target, depth = 0) {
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

function expandPathVars(raw, rt) {
  let out = raw.trim().replace(/^@+/, '')
  const home = homedir()
  const dshHome = rt?.dshHome ?? process.env.DSH_HOME?.trim() ?? join(home, '.dsh')
  const botHome = rt?.home ?? process.env.DS_BOT_HOME?.trim()
  const userDshHome = process.env.DS_BOT_USER_DSH_HOME?.trim()
  out = expandHome(out)
  out = out.replace(/\$\{?HOME\}?|%USERPROFILE%|\$env:USERPROFILE/gi, home)
  if (dshHome) out = out.replace(/\$\{?DSH_HOME\}?|%DSH_HOME%|\$env:DSH_HOME/gi, dshHome)
  if (botHome) out = out.replace(/\$\{?DS_BOT_HOME\}?|%DS_BOT_HOME%|\$env:DS_BOT_HOME/gi, botHome)
  if (userDshHome) out = out.replace(/\$\{?DS_BOT_USER_DSH_HOME\}?|%DS_BOT_USER_DSH_HOME%|\$env:DS_BOT_USER_DSH_HOME/gi, userDshHome)
  return out
}

function isSensitiveCredentialBasename(rawPath) {
  const normalized = String(rawPath ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  const base = basename(normalized).toLowerCase()
  if (base === '') return false
  if (CREDENTIAL_TEMPLATE_NAMES.has(base)) return false
  if (base.endsWith('.pub')) return false
  if (base === '.env' || base.startsWith('.env.')) return true
  if (PRIVATE_KEY_BASENAMES.has(base)) return true
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true
  return false
}

function matchesRelativeCredentialPath(rawPath) {
  const norm = String(rawPath ?? '').replace(/[\\/]+/g, '/').replace(/^\.\//, '').toLowerCase()
  if (norm === '') return false
  for (const rel of CREDENTIAL_DIR_RELS) {
    if (norm === rel || norm.startsWith(`${rel}/`) || norm.includes(`/${rel}/`) || norm.endsWith(`/${rel}`)) return true
  }
  for (const rel of CREDENTIAL_FILE_RELS) {
    if (norm === rel || norm.endsWith(`/${rel}`)) return true
  }
  return false
}

function hostDataRootsOf(rt) {
  const home = homedir()
  const dshRoots = [
    rt?.dshHome,
    process.env.DSH_HOME?.trim(),
    process.env.DS_BOT_USER_DSH_HOME?.trim(),
    join(home, '.dsh'),
  ].filter(v => typeof v === 'string' && v !== '').map(dir => resolve(dir))
  const botRoots = [
    rt?.home,
    process.env.DS_BOT_HOME?.trim(),
  ].filter(v => typeof v === 'string' && v !== '').map(dir => resolve(dir))
  const allRoots = [...new Set([...dshRoots, ...botRoots])]
  const realRoots = [...new Set(allRoots.flatMap(root => {
    const r = realBeyondSync(root)
    return r && r !== root ? [root, r] : [root]
  }))]
  const exemptCandidates = [
    ...(typeof rt?.home === 'string' && rt.home !== '' ? [join(resolve(rt.home), 'workspace')] : []),
    ...(typeof rt?.state?.teamWorkDir === 'string' && rt.state.teamWorkDir !== '' ? [resolve(rt.state.teamWorkDir)] : []),
  ]
  const exemptWorkspaces = [...new Set(exemptCandidates.flatMap(dir => {
    // Never exempt a host data root itself — only strict subdirectories inside it.
    if (realRoots.some(root => resolve(root) === resolve(dir))) return []
    const r = realBeyondSync(dir)
    return r && r !== dir && !realRoots.some(root => root === r) ? [dir, r] : [dir]
  }))]
  return { roots: realRoots, exemptWorkspaces }
}

export function isProtectedPath(rawPath, { cwd, rt } = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return false
  const expanded = expandPathVars(rawPath, rt)
  if (expanded === '' || expanded === '/dev/null' || /^nul$/i.test(expanded)) return false
  if (isSensitiveCredentialBasename(expanded) || matchesRelativeCredentialPath(expanded)) return true

  const candidates = []
  if (isAbsolute(expanded)) {
    candidates.push(resolve(expanded))
    const real = realBeyondSync(resolve(expanded))
    if (real) candidates.push(real)
  } else if (typeof cwd === 'string' && isAbsolute(cwd)) {
    const joined = resolve(cwd, expanded)
    candidates.push(joined)
    const real = realBeyondSync(joined)
    if (real) candidates.push(real)
  }

  const home = resolve(homedir())
  const realHome = realBeyondSync(home) ?? home
  const homeBases = [...new Set([home, realHome])]
  const { roots, exemptWorkspaces } = hostDataRootsOf(rt)

  for (const candidate of candidates) {
    if (isSensitiveCredentialBasename(candidate) || matchesRelativeCredentialPath(candidate)) return true
    for (const h of homeBases) {
      for (const rel of CREDENTIAL_DIR_RELS) {
        if (within(candidate, resolve(h, rel))) return true
      }
      for (const rel of CREDENTIAL_FILE_RELS) {
        if (within(candidate, resolve(h, rel))) return true
      }
    }
    for (const root of roots) {
      if (!within(candidate, root)) continue
      const inExemptWorkspace = exemptWorkspaces.some(ws => within(ws, root) && within(candidate, ws))
      if (inExemptWorkspace && !HOST_ROOT_FILENAMES.has(basename(candidate).toLowerCase())) continue
      return true
    }
  }
  return false
}

/**
 * Whether `rawPath` equals or encloses any host runtime data root or credential
 * directory (used to block recursive `glob`/`grep` scans rooted at e.g. `~` or
 * `~/.config` while still allowing reads/scans inside ordinary project subdirs).
 */
export function isAncestorOfProtectedRoot(rawPath, { cwd, rt } = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return false
  const expanded = expandPathVars(rawPath, rt)
  const abs = isAbsolute(expanded)
    ? resolve(expanded)
    : (typeof cwd === 'string' && isAbsolute(cwd) ? resolve(cwd, expanded) : undefined)
  if (!abs) return false
  const real = realBeyondSync(abs) ?? abs
  const home = resolve(homedir())
  const realHome = realBeyondSync(home) ?? home
  const homeBases = [...new Set([home, realHome])]
  const { roots, exemptWorkspaces } = hostDataRootsOf(rt)
  const protectedDirs = [
    ...roots,
    ...homeBases.flatMap(h => CREDENTIAL_DIR_RELS.map(rel => resolve(h, rel))),
  ]
  for (const target of protectedDirs) {
    if (!within(target, real)) continue
    const inExemptWorkspace = exemptWorkspaces.some(ws => within(real, ws) && !within(target, ws))
    if (inExemptWorkspace) continue
    return true
  }
  return false
}

/**
 * Deterministic directory admission guard for Chief's direct provisioning
 * (`create_bot`, `update_bot`, `create_group`, `update_group`, and folder-only
 * `propose_bot_config`). Rejects filesystem roots, bare user home or its
 * ancestors, host runtime data roots, sensitive credential directories, and
 * directories enclosing protected roots (following symlinks via `realBeyondSync`).
 */
export function chiefDisallowedDirReason(realPath, { rt } = {}) {
  if (typeof realPath !== 'string' || realPath === '') return 'Invalid folder path.'
  const resolved = realBeyondSync(resolve(realPath)) ?? resolve(realPath)
  if (dirname(resolved) === resolved) {
    return `${resolved} is a filesystem root and cannot be assigned by Chief.`
  }
  const realHome = realBeyondSync(resolve(homedir())) ?? resolve(homedir())
  if (within(realHome, resolved)) {
    return `${resolved} is the user home directory or a parent of it and cannot be assigned by Chief.`
  }
  if (isProtectedPath(resolved, { rt })) {
    return `${resolved} is a protected host data or sensitive credential directory and cannot be assigned by Chief.`
  }
  if (isAncestorOfProtectedRoot(resolved, { rt })) {
    return `${resolved} encloses protected host data or sensitive credentials and cannot be assigned by Chief.`
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Browser semantic tiering.

export const isBrowserToolName = tool => (
  typeof tool === 'string'
  && (
    /^(?:browser_|ego[_-]|chrome_|devtools_|read_browser$|open_browser$)/i.test(tool)
    || /^mcp__.+__(?:browser_|ego[_-]|chrome_|devtools_|read_browser$|open_browser$)/i.test(tool)
  )
)

const BROWSER_PASSIVE_RE = /^(?:mcp__.+__)?(?:read_browser|browser_(?:snapshot|screenshot|console_messages|network_requests|tabs|get_text|read|back|forward|go_back|go_forward|reload|resize|close|wait|wait_for|scroll|hover)|devtools_(?:get|list)|ego[_-](?:read|snapshot))/i
const BROWSER_NAVIGATE_RE = /^(?:mcp__.+__)?(?:open_browser|browser_(?:navigate|goto|open)|ego[_-](?:navigate|open))/i
const BROWSER_EVAL_RE = /^(?:mcp__.+__)?(?:browser_(?:evaluate|run_code)|devtools_evaluate|ego[_-](?:evaluate|run_code))/i
const BROWSER_INTERACTIVE_EVIDENCE_KEYS = ['selector', 'css', 'xpath', 'element', 'label', 'text', 'name', 'field', 'placeholder', 'ariaLabel', 'aria_label', 'role', 'title', 'target']
const OPAQUE_BROWSER_REF_RE = /^(?:ref[:=_-]?|e)?\d+$/i
const BROWSER_URL_KEYS = new Set(['url', 'href', 'origin', 'host', 'hostname', 'targetUrl', 'target_url', 'pageUrl', 'page_url'])

const BROWSER_LOGIN_AUTH_RE = /(?:(?:^|[/?#&.=_\s-])(?:login|log[-_\s]?in|signin|sign[-_\s]?in|signup|sign[-_\s]?up|auth|authenticate|authorize\s+app|grant\s+access|allow\s+access|connect\s+account|oauth|oauth2|oidc|sso|saml|webauthn|passkey|mfa|2fa|totp|session\/new)(?:$|[/?#&.=_\s-])|accounts\.google\.com|login\.microsoftonline\.com|appleid\.apple\.com|github\.com\/(?:login|session|login\/oauth)|auth0\.com|okta\.com|登录|登入|授权登录|同意授权|扫码登录|二次验证|两步验证|身份验证)/i
const BROWSER_SECRET_INPUT_RE = /(?:(?:^|[/?#&.=_\s[\]"'-])(?:password|passwd|passcode|pwd|otp|one[-_\s]?time[-_\s]?code|2fa|mfa|totp|verification[-_\s]?code|verify[-_\s]?code|auth[-_\s]?code|security[-_\s]?code|pin[-_\s]?code|recovery[-_\s]?code|backup[-_\s]?code|api[-_\s]?key|apikey|secret[-_\s]?key|access[-_\s]?token|client[-_\s]?secret|private[-_\s]?key|ssh[-_\s]?key|card[-_\s]?number|cvv|cvc|iban|routing[-_\s]?number|bank[-_\s]?account)(?:$|[/?#&.=_\s[\]"'-])|type\s*=\s*["']?password["']?|bearer\s+[A-Za-z0-9._~+/-]{4,}|密码|口令|验证码|动态码|校验码|安全码|私钥|密钥|令牌|卡号|有效期)/i
const BROWSER_PAYMENT_RE = /(?:(?:^|[/?#&.=_\s-])(?:checkout|payments?|billing|invoice|subscribe|subscription|purchase|buy\s+now|place\s+order|complete\s+order|pay\s+now|confirm\s+pay|credit[-_\s]?card|debit[-_\s]?card|wire\s+transfer|payout|refund|order\/confirm|cart\/checkout)(?:$|[/?#&.=_\s-])|stripe\.com|paypal\.com|checkout\.stripe\.com|alipay\.com|wxpay|tenpay|支付|付款|结账|结算|下单|提交订单|立即购买|扣款|订阅|续费|充值|转账|提现|退款|账单|发票)/i
const BROWSER_EXTERNAL_SEND_KINDS = new Set(['post', 'publish', 'send', 'reply', 'comment', 'tweet', 'repost', 'retweet', 'submit', 'broadcast', 'share', 'delete', 'deploy', 'push', 'merge'])
const BROWSER_EXTERNAL_SEND_RE = /(?:(?:^|[\s/._-])(?:post|publish|tweet|repost|retweet|send|send\s+message|send\s+email|reply|comment|submit\s+post|submit\s+comment|submit\s+pr|create\s+issue|close\s+issue|broadcast|share\s+publicly|go\s+live|delete\s+account|delete\s+repository)(?:$|[\s/._-])|发布|发帖|发送|发送消息|发送邮件|评论|回复|提交评论|提交发布|转发|私信|群发|公开发布|上线|删除账号|删除仓库)/i
const BROWSER_EVAL_SENSITIVE_RE = /(?:document\.cookie|localStorage|sessionStorage|password|passwd|otp|2fa|totp|api[_-]?key|access[_-]?token|authorization|bearer|checkout|payment|billing|login|signin|oauth|fetch\s*\(\s*["']https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\]))/i

function isLocalBrowserUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const text = raw.trim()
  if (/^(?:about:blank|file:\/\/)/i.test(text)) return true
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  try {
    const parsed = new URL(candidate)
    if (!['http:', 'https:'].includes(parsed.protocol)) return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost'
      || host === '127.0.0.1'
      || host === '0.0.0.0'
      || host === '::1'
      || host === '[::1]'
      || host.endsWith('.localhost')
      || host.endsWith('.local')
  } catch {
    return false
  }
}

function collectBrowserStrings(node, { urls, labels, depth = 0 }) {
  if (node == null || depth > 5) return
  if (typeof node === 'string') {
    if (node.trim() !== '') labels.push(node)
    return
  }
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 40)) collectBrowserStrings(item, { urls, labels, depth: depth + 1 })
    return
  }
  if (typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    if (key === 'evidenceComplete' || key === 'ref') continue
    if (BROWSER_URL_KEYS.has(key) && typeof value === 'string' && value.trim() !== '') {
      urls.push(value.trim())
      continue
    }
    if (typeof value === 'string' && value.trim() !== '') {
      if (key === 'type' || key === 'inputType' || key === 'input_type') {
        labels.push(`type=${value.trim()}`)
      } else {
        labels.push(value.trim())
      }
      if (/^https?:\/\//i.test(value.trim()) || /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(value.trim())) {
        urls.push(value.trim())
      }
    } else if (value && typeof value === 'object') {
      collectBrowserStrings(value, { urls, labels, depth: depth + 1 })
    }
  }
}

function hasSemanticBrowserTarget(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return false
  for (const key of BROWSER_INTERACTIVE_EVIDENCE_KEYS) {
    const val = action[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed !== '' && !OPAQUE_BROWSER_REF_RE.test(trimmed)) return true
    }
  }
  if (Array.isArray(action.fields) && action.fields.length > 0) {
    return action.fields.some(f => f && typeof f === 'object' && hasSemanticBrowserTarget(f))
  }
  return false
}

export function classifyBrowserAction({ toolName, args, evidence, redactSecrets } = {}) {
  const isBrowser = evidence?.kind === 'browser' || isBrowserToolName(toolName) || isBrowserToolName(evidence?.tool)
  if (!isBrowser) return null
  const name = typeof evidence?.tool === 'string' && evidence.tool !== '' ? evidence.tool : String(toolName ?? '')
  const action = evidence?.kind === 'browser' ? evidence.action : (args ?? evidence?.arguments)

  // Check registered secrets on raw payload first (never leak secret bytes).
  if (typeof redactSecrets === 'function') {
    let raw = ''
    try { raw = JSON.stringify(action ?? {}) } catch { raw = '' }
    if (raw !== '' && redactSecrets(raw) !== raw) {
      return {
        tier: 'red-line',
        localHumanOnly: true,
        line: 3,
        reasonCode: 'red-line-account-auth',
        containsSecret: true,
        detail: 'browser action payload contains a registered secret',
      }
    }
  }

  if (evidence?.kind === 'browser') {
    if (!action || typeof action !== 'object' || Array.isArray(action) || action.evidenceComplete !== true) {
      return {
        tier: 'manual',
        localHumanOnly: true,
        line: 3,
        reasonCode: 'evidence-incomplete',
        detail: 'incomplete browser action evidence',
      }
    }
  } else {
    if (!action || typeof action !== 'object' || Array.isArray(action) || action.evidenceComplete === false) {
      return {
        tier: 'manual',
        localHumanOnly: true,
        line: 3,
        reasonCode: 'evidence-incomplete',
        detail: 'incomplete browser action evidence',
      }
    }
    if (BROWSER_EVAL_RE.test(name)) {
      const code = [action.script, action.code, action.expression, action.function].find(v => typeof v === 'string' && v.trim() !== '')
      if (!code) {
        return {
          tier: 'manual',
          localHumanOnly: true,
          line: 3,
          reasonCode: 'evidence-incomplete',
          detail: 'browser script evaluation missing code evidence',
        }
      }
      if (BROWSER_EVAL_SENSITIVE_RE.test(code) || BROWSER_LOGIN_AUTH_RE.test(code) || BROWSER_SECRET_INPUT_RE.test(code) || BROWSER_PAYMENT_RE.test(code)) {
        return {
          tier: 'red-line',
          localHumanOnly: true,
          line: 3,
          reasonCode: 'red-line-account-auth',
          detail: 'browser script accesses sensitive auth, credential, storage, or payment surfaces',
        }
      }
    } else if (BROWSER_NAVIGATE_RE.test(name)) {
      const url = typeof action.url === 'string' ? action.url.trim() : typeof action.href === 'string' ? action.href.trim() : ''
      if (!url) {
        return {
          tier: 'manual',
          localHumanOnly: true,
          line: 3,
          reasonCode: 'evidence-incomplete',
          detail: 'browser navigation missing target URL',
        }
      }
    } else if (!BROWSER_PASSIVE_RE.test(name) && !hasSemanticBrowserTarget(action)) {
      return {
        tier: 'manual',
        localHumanOnly: true,
        line: 3,
        reasonCode: 'evidence-incomplete',
        detail: 'interactive browser action missing semantic target evidence',
      }
    }
  }

  const urls = []
  const labels = []
  collectBrowserStrings(action, { urls, labels })
  const urlText = urls.join('\n')
  const labelText = labels.join('\n')
  const allText = `${urlText}\n${labelText}`
  const isStrictlyLocal = urls.length > 0 && urls.every(isLocalBrowserUrl)

  if (BROWSER_LOGIN_AUTH_RE.test(allText)) {
    return {
      tier: 'red-line',
      localHumanOnly: true,
      line: 3,
      reasonCode: 'red-line-account-auth',
      detail: 'browser login/auth/SSO/OAuth surface',
    }
  }
  if (BROWSER_SECRET_INPUT_RE.test(allText)) {
    return {
      tier: 'red-line',
      localHumanOnly: true,
      line: 3,
      reasonCode: 'red-line-account-auth',
      detail: 'browser password, OTP, verification code, API key, or card input',
    }
  }
  if (BROWSER_PAYMENT_RE.test(allText)) {
    return {
      tier: 'red-line',
      localHumanOnly: true,
      line: 3,
      reasonCode: 'red-line-account-auth',
      detail: 'browser payment, checkout, or billing action',
    }
  }
  if (!isStrictlyLocal) {
    const kind = typeof action.kind === 'string' ? action.kind.toLowerCase() : ''
    if (BROWSER_EXTERNAL_SEND_KINDS.has(kind) || BROWSER_EXTERNAL_SEND_RE.test(labelText)) {
      return {
        tier: 'red-line',
        localHumanOnly: true,
        line: 2,
        reasonCode: 'red-line-external-publish',
        detail: 'browser external public posting or sending action',
      }
    }
  }
  // Interactive browser actions (both adapter `evidence.kind === 'browser'` and direct
  // calls) require both a page URL and real control-level semantic target evidence so
  // opaque numeric refs cannot hide auth, payment, or external public posting actions.
  if (!BROWSER_PASSIVE_RE.test(name) && !BROWSER_NAVIGATE_RE.test(name) && !BROWSER_EVAL_RE.test(name)) {
    if (!hasSemanticBrowserTarget(action)) {
      return {
        tier: 'manual',
        localHumanOnly: true,
        line: 3,
        reasonCode: 'evidence-incomplete',
        detail: 'interactive browser action missing semantic target evidence',
      }
    }
    if (urls.length === 0) {
      return {
        tier: 'manual',
        localHumanOnly: true,
        line: 3,
        reasonCode: 'evidence-incomplete',
        detail: 'interactive browser action missing page URL evidence',
      }
    }
  }

  return { tier: 'routine', localHumanOnly: false }
}

// ---------------------------------------------------------------------------
// Shell / tool hard red-line classification.

const SHELL_DELETE_VERBS = new Set(['rm', 'rmdir', 'rd', 'unlink', 'shred', 'srm', 'del', 'erase', 'remove-item', 'ri'])
const SHELL_WRITE_ALL_ARG_VERBS = new Set([
  'chmod', 'chown', 'chgrp', 'setfacl', 'icacls', 'cacls', 'attrib',
  'touch', 'truncate', 'tee', 'mkdir', 'mv', 'ren', 'rename', 'move-item',
  'set-content', 'add-content', 'out-file', 'clear-content', 'new-item',
])
const SHELL_WRITE_DEST_VERBS = new Set(['cp', 'copy-item', 'install', 'ln', 'rsync', 'scp'])
const SHELL_MAIL_VERBS = new Set(['sendmail', 'mail', 'mailx', 'mutt', 'msmtp'])
const SHELL_NETWORK_SEND_VERBS = new Set(['curl', 'wget', 'http', 'https', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod'])
const WEBHOOK_OR_IM_URL_RE = /(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|open\.feishu\.cn\/open-apis\/bot\/v2\/hook|oapi\.dingtalk\.com\/robot\/send|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send|api\.telegram\.org\/bot|api\.sendgrid\.com|api\.mailgun\.net|api\.resend\.com|api\.postmarkapp\.com|\/webhooks?(?:[/?#]|$)|\/hooks?(?:[/?#]|$)|^smtps?:\/\/|^mailto:)/i
const PROTECTED_BRANCH_RE = /^(?:refs\/(?:heads|remotes\/[^/]+)\/|origin\/|upstream\/)?(?:main|master|release(?:\/.*)?)$/
const INLINE_CODE_WRITE_RE = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rm(?:Sync)?|rmdir(?:Sync)?|unlink(?:Sync)?|chmod(?:Sync)?|chown(?:Sync)?|copyFile(?:Sync)?|rename(?:Sync)?|open\s*\(|write_text|write_bytes|os\.remove|os\.unlink|os\.chmod|os\.chown|shutil\.rmtree|fs\.remove|File\.write|File\.delete)\b/
const INLINE_CODE_PROTECTED_RE = /(?:(?:\.ssh|\.aws|\.gnupg|\.config[\\/]gcloud|\.kube|\.docker|\.config[\\/]gh|\.azure|\.config[\\/]helm|\.config[\\/]op|\.password-store|\.npmrc|\.netrc|\.git-credentials|\.pypirc|\.cargo[\\/]credentials(?:\.toml)?|\.gem[\\/]credentials|\.composer[\\/]auth\.json|\.dsh|dk-dsh-bots|state\.json|secrets\.(?:json|enc|key)|coordination\.sqlite)|id_rsa|id_dsa|id_ecdsa|id_ed25519|\.(?:pem|key|p12|pfx)|(?:^|[/\\"'\s])\.env(?:\.(?!example\b|sample\b|template\b)[a-z0-9_-]+)?(?=$|["'\s;,)]))/i

const INTERNAL_EXEMPT_TOOLS = new Set([
  'post_to_group', 'note_bot', 'delegate_work', 'answer_work', 'ask_back', 'cancel_work',
  'group_relay', 'ask_user', 'show_view', 'list_bots', 'list_bot_models', 'list_secrets',
  'list_capabilities', 'read_own_chat', 'read_group_chat',
  'memory_list', 'memory_read', 'memory_write', 'memory_delete',
  'group_todo', 'group_goal', 'group_task',
])
const PLUGIN_MANAGER_READ_ACTIONS = new Set(['list_plugins', 'list_bundles', 'list_version_exemptions'])
const EXTERNAL_PUBLISH_TOOL_RE = /^(?:send_(?:e?mail|mail|message|messages|dm|sms|slack|discord|telegram|feishu|lark|dingtalk|wecom|webhook|notification|tweet|chat|channel|thread|comment|reply|status|update)|post_(?:webhook|tweet|slack|discord|email|mail|public|message|messages|chat|channel|thread|comment|reply|status|update)|reply_(?:message|messages|chat|channel|thread|comment|e?mail|mail|dm|tweet|post)|forward_(?:e?mail|mail|message|messages)|broadcast_(?:message|messages|notification|update)|publish_(?:package|release|post|article|site)|create_(?:pr|pull_request|mr|merge_request)|merge_(?:pr|pull_request|mr|merge_request)|push_files|deploy(?:_prod|_production)?|x_(?:post|reply|retweet|repost|quote|dm|send|message|delete)|(?:e?mail|gmail|outlook|smtp)_(?:send|reply|forward|post|broadcast)(?:_[a-z0-9]+)?|(?:slack|discord|telegram|feishu|lark|dingtalk|wecom|whatsapp|teams|matrix|irc|webhook|chat|im)_(?:send|post|reply|broadcast|publish)(?:_[a-z0-9]+)?)$/i
const EXT_OP_KEYS = ['input', 'command', 'tool_name', 'toolName', 'tool', 'toolCall', 'params', 'arguments', 'rawInput', 'operation', 'operations', 'files', 'changes']

function looksLikeExternalOperation(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (Object.keys(parsed).length < 1) return false
  return EXT_OP_KEYS.some((key) => {
    const value = parsed[key]
    if (typeof value === 'string') return value.trim().length > 0
    return value !== null && typeof value === 'object' && Object.keys(value).length > 0
  })
}

function extractExternalAgentOperation(action) {
  const candidates = []
  if (action && typeof action === 'object' && !Array.isArray(action)) {
    candidates.push(action)
    for (const field of ['request', 'detail', 'evidence']) {
      const val = action[field]
      if (val && typeof val === 'object' && !Array.isArray(val)) candidates.push(val)
      else if (typeof val === 'string' && val.trim() !== '') {
        try {
          const parsed = JSON.parse(val)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) candidates.push(parsed)
        } catch { /* display text */ }
      }
    }
  }
  for (const op of candidates) {
    if (!looksLikeExternalOperation(op)) continue
    const tc = op.toolCall && typeof op.toolCall === 'object' ? op.toolCall : undefined
    const toolName = [op.tool_name, op.toolName, op.tool, tc?.name]
      .find(v => typeof v === 'string' && v.trim() !== '')
      ?? (typeof op.command === 'string' && op.command.trim() !== '' ? 'bash' : undefined)
    if (!toolName) continue
    const rawOpArgs = [op.input, op.arguments, op.params, op.rawInput, tc?.input, tc?.arguments]
      .find(v => v && typeof v === 'object' && !Array.isArray(v))
      ?? (typeof op.command === 'string' && op.command.trim() !== '' ? { command: op.command } : {})
    return { toolName: toolName.trim(), args: rawOpArgs }
  }
  return undefined
}
const PATCH_FILE_HEADER_RE = /^\s*\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/gim
const PATCH_DELETE_HEADER_RE = /^\s*\*\*\*\s+Delete\s+File:\s*(.+?)\s*$/gim
const PATCH_MOVE_HEADER_RE = /^\s*\*\*\*\s+Move\s+to:\s*(.+?)\s*$/gim

function stripGitGlobalArgs(rest) {
  let i = 0
  while (i < rest.length) {
    const tok = rest[i]
    if (!tok.startsWith('-')) break
    if (/^-(?:C|c)$/.test(tok) || /^--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)$/.test(tok)) {
      i += 2
      continue
    }
    i += 1
  }
  return { subcommand: rest[i]?.toLowerCase(), args: rest.slice(i + 1) }
}

function stripPkgExecPrefix(cmd) {
  let name = cmd.name
  let rest = cmd.rest
  for (let i = 0; i < 3; i += 1) {
    if (['npx', 'pnpx', 'bunx'].includes(name)) {
      let j = 0
      while (j < rest.length && rest[j].startsWith('-')) {
        if (/^-(?:p|-package)$/.test(rest[j]) && j + 1 < rest.length) j += 2
        else j += 1
      }
      if (j >= rest.length) return { name, rest }
      name = COMMAND_NAME({ text: rest[j] })
      rest = rest.slice(j + 1)
      continue
    }
    if ((name === 'npm' || name === 'pnpm' || name === 'yarn') && (rest[0] === 'exec' || rest[0] === 'dlx')) {
      let j = 1
      while (j < rest.length && rest[j] === '--') j += 1
      if (j >= rest.length) return { name, rest }
      name = COMMAND_NAME({ text: rest[j] })
      rest = rest.slice(j + 1)
      continue
    }
    break
  }
  return { name, rest }
}

function currentGitBranch(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined
  let dir = resolve(cwd)
  for (let depth = 0; depth < 8; depth += 1) {
    const gitPath = join(dir, '.git')
    if (existsSync(gitPath)) {
      try {
        const info = lstatSync(gitPath)
        let headFile = join(gitPath, 'HEAD')
        if (info.isFile()) {
          const text = readFileSync(gitPath, 'utf8')
          const match = /^gitdir:\s*(.+)$/m.exec(text)
          if (match) headFile = resolve(dir, match[1].trim(), 'HEAD')
        }
        const head = readFileSync(headFile, 'utf8').trim()
        const refMatch = /^ref:\s*(refs\/heads\/.+)$/.exec(head)
        return refMatch ? refMatch[1] : undefined
      } catch {
        return undefined
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function inlineCodeHitsProtectedPath(code, trailingArgs, { candidateCwds, rt }) {
  const { exemptWorkspaces } = hostDataRootsOf(rt)
  const litRe = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g
  const hasProtectedLit = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return false
    if (!/[\\/.]/.test(value) && !isSensitiveCredentialBasename(value)) return false
    return candidateCwds.some(cwd => isProtectedPath(value, { cwd, rt })) || isProtectedPath(value, { rt })
  }
  const isExemptLiteral = (value) => {
    if (typeof value !== 'string' || value.trim() === '' || value.includes('..') || /[$`]/.test(value)) return false
    const expanded = expandPathVars(value, rt)
    const candidates = []
    if (isAbsolute(expanded)) {
      candidates.push(resolve(expanded))
      const real = realBeyondSync(resolve(expanded))
      if (real) candidates.push(real)
    } else {
      for (const cwd of candidateCwds) {
        const joined = resolve(cwd, expanded)
        candidates.push(joined)
        const real = realBeyondSync(joined)
        if (real) candidates.push(real)
      }
    }
    if (candidates.length === 0) return false
    if (candidateCwds.some(cwd => isProtectedPath(value, { cwd, rt })) || isProtectedPath(value, { rt })) return false
    return candidates.some(candidate => exemptWorkspaces.some(ws => within(candidate, ws)))
  }

  for (const arg of trailingArgs ?? []) {
    if (hasProtectedLit(arg)) return true
  }
  for (const match of code.matchAll(litRe)) {
    const isBacktick = match[3] !== undefined
    const raw = match[1] ?? match[2] ?? match[3] ?? ''
    if (isBacktick && raw.includes('${')) continue
    if (hasProtectedLit(raw)) return true
  }

  const sanitized = /\.\./.test(code)
    ? code
    : code.replace(litRe, (full, single, dbl, tick) => {
      if (tick !== undefined && tick.includes('${')) return full
      const raw = single ?? dbl ?? tick ?? ''
      if (isExemptLiteral(raw)) return full[0] + '__EXEMPT_WS__' + full[0]
      return full
    })
  return INLINE_CODE_PROTECTED_RE.test(sanitized)
}

function shellWritesProtectedPath(cmd, segment, { candidateCwds, rt }) {
  for (const out of segment.outputRedirections ?? []) {
    const target = String(out?.target ?? '').trim()
    if (!target || target === '/dev/null' || /^nul$/i.test(target) || /^&\d+$/.test(target)) continue
    if (candidateCwds.some(cwd => isProtectedPath(target, { cwd, rt }))) return true
    if (isProtectedPath(target, { rt })) return true
  }
  const { name, rest } = cmd
  const nonFlagArgs = rest.filter(tok => tok !== '--' && !tok.startsWith('-'))
  if (name === 'dd') {
    for (const tok of rest) {
      if (tok.toLowerCase().startsWith('of=')) {
        const target = tok.slice(3)
        if (candidateCwds.some(cwd => isProtectedPath(target, { cwd, rt })) || isProtectedPath(target, { rt })) return true
      }
    }
  }
  if (SHELL_WRITE_ALL_ARG_VERBS.has(name)) {
    for (const arg of nonFlagArgs) {
      if (candidateCwds.some(cwd => isProtectedPath(arg, { cwd, rt })) || isProtectedPath(arg, { rt })) return true
    }
  }
  if (SHELL_WRITE_DEST_VERBS.has(name)) {
    const dest = (() => {
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '-t' && rest[i + 1]) return rest[i + 1]
        if (rest[i].startsWith('--target-directory=')) return rest[i].slice('--target-directory='.length)
      }
      return nonFlagArgs.at(-1)
    })()
    if (dest && (candidateCwds.some(cwd => isProtectedPath(dest, { cwd, rt })) || isProtectedPath(dest, { rt }))) return true
  }
  if ((name === 'sed' || name === 'perl') && rest.some(tok => /^-[a-zA-Z]*i/.test(tok) || tok.startsWith('--in-place'))) {
    for (const arg of nonFlagArgs) {
      if (candidateCwds.some(cwd => isProtectedPath(arg, { cwd, rt })) || isProtectedPath(arg, { rt })) return true
    }
  }
  if (['node', 'python', 'python3', 'ruby', 'perl'].includes(name)) {
    const evalIdx = rest.findIndex(tok => /^-(?:e|c)$|^--eval$/.test(tok))
    const code = evalIdx >= 0 ? rest[evalIdx + 1] : undefined
    if (typeof code === 'string' && INLINE_CODE_WRITE_RE.test(code)) {
      return inlineCodeHitsProtectedPath(code, rest.slice(evalIdx + 2), { candidateCwds, rt })
    }
  }
  return false
}

function shellIsLoginOrCredentialAction(name, rest) {
  if (['ssh-add', 'sshpass', 'passwd', 'chpasswd', 'kinit'].includes(name)) return true
  const sub1 = rest[0]?.toLowerCase()
  const sub2 = rest[1]?.toLowerCase()
  if ((name === 'gh' || name === 'glab') && sub1 === 'auth' && sub2 === 'login') return true
  if (['npm', 'pnpm', 'yarn', 'cargo', 'docker', 'podman', 'az', 'heroku', 'vercel', 'netlify', 'wrangler', 'bw'].includes(name)
    && ['login', 'adduser', 'unlock'].includes(sub1)) return true
  if (name === 'aws' && (sub1 === 'configure' || (sub1 === 'sso' && sub2 === 'login'))) return true
  if (name === 'gcloud' && sub1 === 'auth' && (sub2 === 'login' || (sub2 === 'application-default' && rest[2]?.toLowerCase() === 'login'))) return true
  if ((name === 'fly' || name === 'flyctl') && sub1 === 'auth' && sub2 === 'login') return true
  if (name === 'op' && sub1 === 'signin') return true
  if (name === 'keyring' && sub1 === 'set') return true
  if (name === 'security' && ['add-generic-password', 'add-internet-password', 'find-generic-password', 'find-internet-password'].includes(sub1)) return true
  if (name === 'dscl' && rest.some(tok => tok.toLowerCase() === '-passwd')) return true
  if (name === 'git') {
    const g = stripGitGlobalArgs(rest)
    if (g.subcommand === 'config' && g.args.some(tok => /^credential\./i.test(tok)) && g.args.filter(t => !t.startsWith('-')).length >= 2) return true
  }
  return false
}

function shellIsExternalPublish(name, rest, { currentBranch, switchedToProtected }) {
  if (name === 'git') {
    const g = stripGitGlobalArgs(rest)
    if (g.subcommand === 'push') return true
    if (g.subcommand === 'merge') {
      if (g.args.includes('--abort') || g.args.includes('--quit')) return false
      const targets = g.args.filter(tok => !tok.startsWith('-'))
      if (targets.some(ref => PROTECTED_BRANCH_RE.test(ref))) return true
      if (switchedToProtected) return true
      if (currentBranch === undefined || PROTECTED_BRANCH_RE.test(currentBranch)) return true
    }
    return false
  }
  if (name === 'gh' && rest[0]?.toLowerCase() === 'pr' && ['create', 'merge'].includes(rest[1]?.toLowerCase())) return true
  if (name === 'glab' && rest[0]?.toLowerCase() === 'mr' && ['create', 'merge'].includes(rest[1]?.toLowerCase())) return true
  if (['npm', 'pnpm', 'cargo'].includes(name) && rest[0]?.toLowerCase() === 'publish') return true
  if (name === 'yarn' && (rest[0]?.toLowerCase() === 'publish' || (rest[0]?.toLowerCase() === 'npm' && rest[1]?.toLowerCase() === 'publish'))) return true
  if (name === 'twine' && rest[0]?.toLowerCase() === 'upload') return true
  if (name === 'vercel' && rest.some(tok => tok === '--prod')) return true
  if (name === 'netlify' && rest[0]?.toLowerCase() === 'deploy' && rest.some(tok => tok === '--prod' || tok === '--prod-if-unlocked')) return true
  if (name === 'wrangler' && ['deploy', 'publish'].includes(rest[0]?.toLowerCase())) return true
  if ((name === 'fly' || name === 'flyctl') && rest[0]?.toLowerCase() === 'deploy') return true
  if (SHELL_MAIL_VERBS.has(name)) return true
  if (name === 'himalaya' && rest.some(tok => tok.toLowerCase() === 'send')) return true
  if (SHELL_NETWORK_SEND_VERBS.has(name)) {
    const hasPayload = rest.some(tok => /^(?:-d|--data(?:-[a-z]+)?|-F|--form|-T|--upload-file|--json|-Body|-InFile)$/i.test(tok) || /^(?:--data|--form|--json)=/i.test(tok))
      || rest.some((tok, idx) => /^(?:-X|--request|-Method)$/i.test(tok) && /^(?:POST|PUT|PATCH)$/i.test(rest[idx + 1] ?? ''))
    const urls = rest.filter(tok => /^https?:\/\/|^smtps?:\/\/|^mailto:/i.test(tok))
    if (hasPayload && urls.some(url => !isLocalBrowserUrl(url) && WEBHOOK_OR_IM_URL_RE.test(url))) return true
  }
  return false
}

// Extracts executable `$(...)` and backtick `` `...` `` command substitutions
// outside single quotes (double-quoted substitutions execute in POSIX shells).
function extractSubstitutions(command) {
  const out = []
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      i += 1
      continue
    }
    if (quote === null && ch === "'") { quote = "'"; continue }
    if (ch === '"') { quote = quote === '"' ? null : '"'; continue }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let innerQuote = null
      while (j < command.length && depth > 0) {
        const ic = command[j]
        if (innerQuote === "'") {
          if (ic === "'") innerQuote = null
          j += 1
          continue
        }
        if (ic === '\\') { j += 2; continue }
        if (innerQuote === null && ic === "'") innerQuote = "'"
        else if (ic === '"') innerQuote = innerQuote === '"' ? null : '"'
        else if (innerQuote === null && ic === '(') depth += 1
        else if (innerQuote === null && ic === ')') depth -= 1
        j += 1
      }
      if (depth === 0) {
        const body = command.slice(i + 2, j - 1).trim()
        if (body !== '') out.push(body)
        i = j - 1
      }
      continue
    }
    if (ch === '`') {
      let j = i + 1
      let body = ''
      while (j < command.length) {
        const ic = command[j]
        if (ic === '\\' && j + 1 < command.length) {
          body += command[j + 1]
          j += 2
          continue
        }
        if (ic === '`') break
        body += ic
        j += 1
      }
      if (j < command.length && body.trim() !== '') {
        out.push(body.trim())
        i = j
      }
    }
  }
  return out
}

function evaluateShellCommand(command, { cwd, rt, depth = 0 }) {
  if (depth > 3 || typeof command !== 'string' || command.trim() === '') return null
  const analysis = analyzeShell(command)
  const floorHit = hardFloorShell(analysis)
  if (floorHit !== undefined) {
    return {
      line: 1,
      hardFloor: true,
      localHumanOnly: true,
      reasonCode: 'hard-denied',
      detail: floorHit,
    }
  }

  const candidateCwds = typeof cwd === 'string' && isAbsolute(cwd) ? [resolve(cwd)] : []
  let currentBranch = currentGitBranch(cwd)
  let switchedToProtected = false
  let pendingRedLine = null

  const note = (hit) => {
    if (!hit) return
    if (hit.hardFloor) { pendingRedLine = hit; return }
    if (!pendingRedLine) pendingRedLine = hit
  }

  // Recursively inspect `$(...)` and backtick substitutions (including double-quoted).
  for (const sub of extractSubstitutions(command)) {
    const nested = evaluateShellCommand(sub, { cwd: candidateCwds.at(-1) ?? cwd, rt, depth: depth + 1 })
    if (nested?.hardFloor) return nested
    note(nested)
  }

  for (const segment of analysis.segments) {
    const rawCmd = effectiveCommand(segment)
    if (rawCmd === undefined) {
      if (shellWritesProtectedPath({ name: '', rest: [] }, segment, { candidateCwds, rt })) {
        note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'shell redirection writes to protected path' })
      }
      continue
    }

    // Recurse into subshell strings (`sh -c "..."`, `bash -lc "..."`, `pwsh -Command "..."`, `cmd /c "..."`, `eval "..."`).
    if (rawCmd.name === 'eval') {
      const body = rawCmd.rest[0] === '--' ? rawCmd.rest.slice(1).join(' ') : rawCmd.rest.join(' ')
      if (body.trim() !== '') {
        const nested = evaluateShellCommand(body, { cwd: candidateCwds.at(-1) ?? cwd, rt, depth: depth + 1 })
        if (nested?.hardFloor) return nested
        note(nested)
      }
    } else if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(rawCmd.name)) {
      const cIdx = rawCmd.rest.findIndex(tok => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok))
      if (cIdx >= 0 && typeof rawCmd.rest[cIdx + 1] === 'string') {
        const nested = evaluateShellCommand(rawCmd.rest[cIdx + 1], { cwd: candidateCwds.at(-1) ?? cwd, rt, depth: depth + 1 })
        if (nested?.hardFloor) return nested
        note(nested)
      }
    } else if (['pwsh', 'powershell'].includes(rawCmd.name)) {
      const cIdx = rawCmd.rest.findIndex(tok => /^-(?:c|command)$/i.test(tok))
      if (cIdx >= 0 && typeof rawCmd.rest[cIdx + 1] === 'string') {
        const nested = evaluateShellCommand(rawCmd.rest[cIdx + 1], { cwd: candidateCwds.at(-1) ?? cwd, rt, depth: depth + 1 })
        if (nested?.hardFloor) return nested
        note(nested)
      }
    } else if (rawCmd.name === 'cmd') {
      const cIdx = rawCmd.rest.findIndex(tok => /^\/c$/i.test(tok))
      if (cIdx >= 0 && typeof rawCmd.rest[cIdx + 1] === 'string') {
        const nested = evaluateShellCommand(rawCmd.rest.slice(cIdx + 1).join(' '), { cwd: candidateCwds.at(-1) ?? cwd, rt, depth: depth + 1 })
        if (nested?.hardFloor) return nested
        note(nested)
      }
    }

    // Track simple `cd` transitions so relative targets and `.git/HEAD` stay accurate.
    if (rawCmd.name === 'cd' && rawCmd.rest.length === 1 && !rawCmd.rest[0].startsWith('-') && candidateCwds.length > 0) {
      const nextDir = resolve(candidateCwds.at(-1), expandPathVars(rawCmd.rest[0], rt))
      if (!candidateCwds.includes(nextDir)) candidateCwds.push(nextDir)
      currentBranch = currentGitBranch(nextDir)
    }

    const cmd = stripPkgExecPrefix(rawCmd)
    const { name, rest } = cmd

    if (name === 'git') {
      const g = stripGitGlobalArgs(rest)
      if ((g.subcommand === 'checkout' || g.subcommand === 'switch') && g.args.some(tok => PROTECTED_BRANCH_RE.test(tok))) {
        switchedToProtected = true
      }
      if (g.subcommand === 'clean' && g.args.some(tok => /^-[a-zA-Z]*f/.test(tok) || tok === '--force')) {
        note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'git clean -f deletes untracked files' })
      }
      if (g.subcommand === 'branch' && g.args.some(tok => /^-[a-zA-Z]*[dD]/.test(tok) || tok === '--delete')) {
        note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'git branch delete' })
      }
      if (g.subcommand === 'rm' && !g.args.some(tok => tok === '-n' || tok === '--dry-run')) {
        note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'git rm deletes files' })
      }
    }

    if (SHELL_DELETE_VERBS.has(name)) {
      note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: `destructive deletion command: ${name}` })
    }
    if (name === 'find') {
      const hasDelete = rest.includes('-delete')
      const execIdx = rest.findIndex(tok => /^-(?:exec|execdir|ok|okdir)$/.test(tok))
      const execVerb = execIdx >= 0 && rest[execIdx + 1] ? COMMAND_NAME({ text: rest[execIdx + 1] }) : undefined
      if (hasDelete || (execVerb && SHELL_DELETE_VERBS.has(execVerb))) {
        note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'find deletion command' })
      }
    }
    if (name === 'xargs') {
      const targetVerb = rest.find(tok => !tok.startsWith('-'))
      if (targetVerb && SHELL_DELETE_VERBS.has(COMMAND_NAME({ text: targetVerb }))) {
        note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'xargs deletion command' })
      }
    }

    if (shellWritesProtectedPath(rawCmd, segment, { candidateCwds, rt })) {
      note({ line: 1, localHumanOnly: true, reasonCode: 'red-line-destructive-write', detail: 'command writes or changes permissions on a protected path' })
    }

    if (shellIsExternalPublish(name, rest, { currentBranch, switchedToProtected })) {
      note({ line: 2, localHumanOnly: true, reasonCode: 'red-line-external-publish', detail: `external publish or shared remote action: ${name}` })
    }

    if (shellIsLoginOrCredentialAction(name, rest)) {
      note({ line: 3, localHumanOnly: true, reasonCode: 'red-line-account-auth', detail: `account login or credential action: ${name}` })
    }
  }

  return pendingRedLine
}

function patchPathsFallback(input) {
  if (typeof input !== 'string') return { deletes: [], all: [] }
  const deletes = []
  const all = []
  for (const m of input.matchAll(PATCH_DELETE_HEADER_RE)) {
    deletes.push(m[1].trim())
    all.push(m[1].trim())
  }
  for (const m of input.matchAll(PATCH_FILE_HEADER_RE)) all.push(m[1].trim())
  for (const m of input.matchAll(PATCH_MOVE_HEADER_RE)) all.push(m[1].trim())
  return { deletes: [...new Set(deletes)], all: [...new Set(all)] }
}

function safeJson(value) {
  try { return JSON.stringify(value ?? {}) } catch { return '' }
}

function isPauseOnlyScheduleEdit(args) {
  return args?.action === 'edit'
    && args.active === false
    && args.script === undefined
    && args.title === undefined
    && args.prompt === undefined
    && args.when === undefined
    && args.timeout_ms === undefined
}

export function evaluateHardRedLine(rt, { toolName, args, cwd, evidence, request } = {}) {
  const name = typeof evidence?.tool === 'string' && evidence.tool !== '' ? evidence.tool : String(toolName ?? '')
  const rawArgs = args ?? evidence?.arguments ?? {}

  // Line 3: Registered vault secret values anywhere in action arguments (checked first,
  // before any other inspection, so raw values never reach cards, audits, or models).
  if (evidence?.containsSecret === true) {
    return {
      line: 3,
      localHumanOnly: true,
      reasonCode: 'red-line-account-auth',
      containsSecret: true,
      detail: 'action payload contains a registered secret',
    }
  }
  if (typeof rt?.redactSecrets === 'function') {
    const rawText = safeJson(rawArgs)
    if (rawText !== '' && rt.redactSecrets(rawText) !== rawText) {
      return {
        line: 3,
        localHumanOnly: true,
        reasonCode: 'red-line-account-auth',
        containsSecret: true,
        detail: 'action payload contains a registered secret',
      }
    }
    if (evidence?.kind === 'browser' && evidence.action !== undefined) {
      const browserRaw = safeJson(evidence.action)
      if (browserRaw !== '' && rt.redactSecrets(browserRaw) !== browserRaw) {
        return {
          line: 3,
          localHumanOnly: true,
          reasonCode: 'red-line-account-auth',
          containsSecret: true,
          detail: 'browser action payload contains a registered secret',
        }
      }
    }
    if (evidence?.action !== undefined && evidence?.kind !== 'browser') {
      const actionRaw = safeJson(evidence.action)
      if (actionRaw !== '' && rt.redactSecrets(actionRaw) !== actionRaw) {
        return {
          line: 3,
          localHumanOnly: true,
          reasonCode: 'red-line-account-auth',
          containsSecret: true,
          detail: 'external action payload contains a registered secret',
        }
      }
    }
  }

  // External CLI agent prompts (`approve_agent_action` / `evidence.kind === 'external-agent'`):
  // unwrap the structured operation and run the same hard red lines; fail closed when opaque.
  if (evidence?.kind === 'external-agent' || name === 'approve_agent_action') {
    const extracted = extractExternalAgentOperation(evidence?.action ?? rawArgs?.action ?? rawArgs)
    if (!extracted) {
      return {
        line: 3,
        localHumanOnly: true,
        reasonCode: 'evidence-incomplete',
        detail: 'external agent action lacks structured operation evidence',
      }
    }
    const nested = evaluateHardRedLine(rt, {
      toolName: extracted.toolName,
      args: extracted.args,
      cwd: cwd ?? evidence?.cwd,
      request,
    })
    if (nested !== null) return nested
  }

  // Line 3: Vault secret requests and grants.
  if (name === 'request_secret' || name === 'secrets.grant' || name === 'grant_secret') {
    return {
      line: 3,
      localHumanOnly: true,
      reasonCode: 'red-line-account-auth',
      detail: `secret access tool: ${name}`,
    }
  }
  if ((Array.isArray(rawArgs?.changes?.secrets?.grant) && rawArgs.changes.secrets.grant.length > 0)
    || (Array.isArray(rawArgs?.secrets?.grant) && rawArgs.secrets.grant.length > 0)) {
    return {
      line: 3,
      localHumanOnly: true,
      reasonCode: 'red-line-account-auth',
      detail: 'grants access to vault secrets',
    }
  }

  // Line 4: Unapproved external extensions & persistent host automation.
  if (evidence?.kind === 'plugin' || evidence?.kind === 'plugin-manager' || evidence?.kind === 'script-schedule') {
    return {
      line: 4,
      localHumanOnly: true,
      reasonCode: 'red-line-extension-automation',
      detail: `protected extension or automation category: ${evidence.kind}`,
    }
  }
  if (name === 'plugin_manager' && !PLUGIN_MANAGER_READ_ACTIONS.has(String(rawArgs?.action ?? ''))) {
    return {
      line: 4,
      localHumanOnly: true,
      reasonCode: 'red-line-extension-automation',
      detail: 'non-read-only plugin_manager action',
    }
  }
  if (name === 'save_capability' && (
    rawArgs?.kind === 'mcp'
    || ['command', 'args', 'env', 'url', 'headers', 'transport'].some(key => rawArgs?.[key] !== undefined)
  )) {
    return {
      line: 4,
      localHumanOnly: true,
      reasonCode: 'red-line-extension-automation',
      detail: 'creates or modifies shared MCP server definition',
    }
  }
  if (name === 'schedule_script') {
    const action = rawArgs?.action
    const harmless = action === 'list' || isPauseOnlyScheduleEdit(rawArgs) || (action === 'run' && rawArgs?.dry_run !== false)
    if (!harmless) {
      return {
        line: 4,
        localHumanOnly: true,
        reasonCode: 'red-line-extension-automation',
        detail: `persistent scheduled script action: ${String(action ?? 'unknown')}`,
      }
    }
  }

  // Browser semantic tiering (Lines 2 & 3, plus evidence-incomplete fail-closed).
  const browserCheck = classifyBrowserAction({ toolName: name, args: rawArgs, evidence, redactSecrets: rt?.redactSecrets })
  if (browserCheck !== null && browserCheck.localHumanOnly) {
    return browserCheck
  }

  // Line 1: File tool deletions & protected path writes.
  if (name === 'str_replace_editor' && /^(?:delete|remove|unlink)$/i.test(String(rawArgs?.command ?? ''))) {
    return {
      line: 1,
      localHumanOnly: true,
      reasonCode: 'red-line-destructive-write',
      detail: 'str_replace_editor deletes a file',
    }
  }
  if (['write', 'edit', 'str_replace_editor', 'document_convert', 'document_recalculate'].includes(name)) {
    const targetPaths = [
      ...fileTargetsOf(name, rawArgs),
      ...[rawArgs?.file_path, rawArgs?.path, rawArgs?.output_path, rawArgs?.outputPath, rawArgs?.target_path, rawArgs?.destination].filter(p => typeof p === 'string'),
      ...(Array.isArray(evidence?.targets) ? evidence.targets.map(t => t?.path).filter(p => typeof p === 'string') : []),
    ]
    if (targetPaths.some(target => isProtectedPath(target, { cwd: cwd ?? evidence?.cwd, rt }))) {
      return {
        line: 1,
        localHumanOnly: true,
        reasonCode: 'red-line-destructive-write',
        detail: `${name} targets a protected credential or host data path`,
      }
    }
  }
  if (name === 'apply_patch') {
    const fallback = patchPathsFallback(rawArgs?.input)
    if (fallback.deletes.length > 0) {
      return {
        line: 1,
        localHumanOnly: true,
        reasonCode: 'red-line-destructive-write',
        detail: 'apply_patch deletes one or more files',
      }
    }
    const targetPaths = [
      ...fileTargetsOf('apply_patch', rawArgs),
      ...fallback.all,
      ...(Array.isArray(evidence?.targets) ? evidence.targets.map(t => t?.path).filter(p => typeof p === 'string') : []),
    ]
    if (targetPaths.some(target => isProtectedPath(target, { cwd: cwd ?? evidence?.cwd, rt }))) {
      return {
        line: 1,
        localHumanOnly: true,
        reasonCode: 'red-line-destructive-write',
        detail: 'apply_patch writes to a protected credential or host data path',
      }
    }
  }

  // Lines 1, 2, 3: Shell commands (also handles nested shell evidence on privacy requests).
  const shellExec = isShellTool(name) ? { tool: name, args: rawArgs, cwd: cwd ?? evidence?.cwd }
    : isShellTool(evidence?.execution?.tool) ? { tool: evidence.execution.tool, args: evidence.execution.arguments ?? {}, cwd: cwd ?? evidence.execution.cwd }
      : undefined
  if (shellExec !== undefined) {
    const shellHit = evaluateShellCommand(shellExec.args?.command, { cwd: shellExec.cwd, rt })
    if (shellHit !== null) return shellHit
  }

  // Line 2: External connector/MCP tools sending outbound IM/email/webhook or publishing.
  if (!INTERNAL_EXEMPT_TOOLS.has(name) && !isBrowserToolName(name)) {
    const bare = name.replace(/^mcp__.+?__/, '')
    if (EXTERNAL_PUBLISH_TOOL_RE.test(bare)) {
      return {
        line: 2,
        localHumanOnly: true,
        reasonCode: 'red-line-external-publish',
        detail: `outbound publish or messaging tool: ${bare}`,
      }
    }
  }

  // Preserve explicit request-level reason when caller already tagged a red-line code.
  if (HARD_RED_LINE_REASON_CODES.has(request?.reasonCode)) {
    return {
      line: 0,
      hardFloor: request.reasonCode === 'hard-denied',
      localHumanOnly: true,
      reasonCode: request.reasonCode,
      detail: 'explicit hard red line',
    }
  }

  return null
}
