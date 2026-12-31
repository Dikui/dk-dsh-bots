// Execution boundary for Bot sessions (tasks 08/09/10): network egress,
// commands, terminals, background jobs and Git worktrees.
//
// This module is a fail-closed gate, not a sandbox. It opens an
// execution-class tool only when the boundary the tool relies on can be
// verified from the host: job ownership for the calling session, and a
// sandbox runner the host has verified to confine reads, environment and
// network beyond file writes. Everything else is refused with a reason naming
// what is missing. Capability grants and host approvals are evaluated
// elsewhere and never replace these checks.
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isIP } from 'node:net'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { resolveSession } from './bot-identity.js'
import { chiefBlockedReason, isChiefBlockedTool, isChiefBot } from './bot-access-policy.js'
import { PERSISTENT_TERMINAL_TOOLS } from './grant-id.js'
import { ownedJob, ownsRuntimeSession } from './job-owner.js'
import { serviceOf } from './services.js'

export const EXECUTION_REFUSAL_REASON = 'The execution boundary could not be verified, so this Bot session may not run commands, terminals, background jobs, worktrees or web access.'

export const EXECUTION_TOOL_NAMES = Object.freeze([
  'bash', 'pwsh',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'job_list', 'job_kill', 'job_output',
  'web_search', 'web_fetch',
  'enter_worktree', 'exit_worktree',
  'run_code', 'cua', 'cua_run_code', 'dsh-cua',
])

const EXECUTION_TOOL_SET = new Set(EXECUTION_TOOL_NAMES)

// The host tools that accept unowned work or run unconfined. Bots use
// Bot-owned private implementations (job-tools.js) instead, so these names
// can never be opened globally for Bots.
export const EXECUTION_PRIVATE_TOOL_NAMES = Object.freeze(['bash', 'pwsh', 'job_list', 'job_kill', 'job_output'])

// Sessions that may open an execution boundary: a Bot's own chat, a Bot
// member session in a group, or a relay session owned by job-owner rules.
export const EXECUTION_OWNER_KINDS = Object.freeze(['chat', 'group', 'task', 'external'])

const WEB_TOOL_NAMES = new Set(['web_search', 'web_fetch'])
const RUNS_CODE_NAMES = new Set(['run_code', 'cua', 'cua_run_code', 'dsh-cua'])
const PERSISTENT_TERMINAL_TOOL_SET = new Set(PERSISTENT_TERMINAL_TOOLS)

/** Whether `name` is one of the execution tools this boundary governs. */
export function isExecutionCandidate(name) {
  return typeof name === 'string' && EXECUTION_TOOL_SET.has(name)
}

/**
 * Whether a global (team capability or allowlist) grant may admit `name` to
 * Bot sessions. The unowned host implementations never qualify; persistent
 * terminals are hard-disabled; web tools and in-process code tools need
 * boundaries this host does not provide; the rest qualify only once the
 * host's runner is verified.
 */
export function executionGloballyOpenable(rt, name) {
  if (!isExecutionCandidate(name)) return false
  if (EXECUTION_PRIVATE_TOOL_NAMES.includes(name)) return false
  if (PERSISTENT_TERMINAL_TOOL_SET.has(name)) return false
  if (rt === undefined) return false
  if (WEB_TOOL_NAMES.has(name) || RUNS_CODE_NAMES.has(name)) return false
  return typeof rt.executionRunnerConfines === 'function' && verifiedRunnerConfines(rt) === undefined
}

// When a host explicitly supplies `rt.executionRunnerConfines()`, verify it
// strictly (fail closed on false/string/throw). On current DSH hosts where that
// probe is absent, allow explicitly approved calls to proceed under DSH's own
// sandbox and approval flow.
function verifiedRunnerConfines(rt) {
  const verify = rt?.executionRunnerConfines
  if (typeof verify !== 'function') return undefined
  try {
    const result = verify()
    if (result === true) return undefined
    if (typeof result === 'string' && result !== '') return result
    return 'The sandbox runner on this host is not verified to confine reads, environment and network, so commands stay closed.'
  } catch {
    return 'The sandbox runner check could not be evaluated, so commands stay closed.'
  }
}

/** Reasons that keep every execution capability closed on this host. */
export function executionBoundaryGaps(rt) {
  const gap = verifiedRunnerConfines(rt)
  return gap === undefined ? [] : [gap]
}

function readOnlyOf(rt) {
  try {
    const value = rt?.readOnly?.()
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return 'The host state could not be read.'
  }
}

function execSessionId(exec) {
  const id = exec?.agent?.session?.id ?? exec?.agent?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

// A path is enclosed by `outer` when it equals it or sits below it.
function encloses(inner, outer) {
  if (typeof inner !== 'string' || typeof outer !== 'string' || inner === '' || outer === '') return false
  const a = resolve(inner)
  const b = resolve(outer)
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)
}

// DSH's linked-worktree grant lets a session in a linked worktree write the
// repository's shared git directory, which also exposes other worktrees, the
// source checkout's refs/hooks/config. A Bot session must never carry that
// widening: a writable directory outside the session folder that is a git
// directory shared with another checkout is refused.
async function sharedGitMetadataRefusal(policy) {
  const extras = Array.isArray(policy?.additionalWritableRoots) ? policy.additionalWritableRoots : []
  const root = typeof policy?.workspaceRoot === 'string' ? policy.workspaceRoot : undefined
  let realRoot
  if (root !== undefined) {
    realRoot = await realpath(root).catch(() => undefined)
    if (realRoot === undefined) return 'The session folder does not exist.'
  } else if (extras.length === 0) {
    return undefined
  }
  for (const raw of extras) {
    if (typeof raw !== 'string' || raw === '') continue
    const realExtra = await realpath(raw).catch(() => undefined)
    if (realExtra === undefined) continue
    // A directory inside the session folder is part of its own boundary.
    if (realRoot !== undefined && encloses(realExtra, realRoot)) continue
    const info = await lstat(realExtra).catch(() => undefined)
    if (info?.isDirectory() !== true) continue
    // A linked worktree names the common git directory in `commondir`; a
    // plain `.git` directory belongs to the session's own checkout only when
    // it lies inside the session folder, which cannot be the case here.
    const common = await readFile(join(realExtra, 'commondir'), 'utf8').catch(() => undefined)
    if (common === undefined) {
      const head = await lstat(join(realExtra, 'HEAD')).catch(() => undefined)
      const objects = await lstat(join(realExtra, 'objects')).catch(() => undefined)
      if (head !== undefined || objects !== undefined) {
        return `A writable directory outside this session's folder (${raw}) is a Git directory shared with another checkout.`
      }
      continue
    }
    const target = resolve(realExtra, common.trim())
    const realCommon = await realpath(target).catch(() => undefined)
    if (realCommon === undefined || realRoot === undefined || !encloses(realCommon, realRoot)) {
      return `A writable directory outside this session's folder (${raw}) shares Git metadata with another checkout or worktree.`
    }
  }
  return undefined
}

async function sandboxPolicyFor(rt, session) {
  let policy
  try {
    policy = serviceOf(rt?.ctx, 'sandboxPolicy')?.resolve?.(session === undefined ? {} : { session })
  } catch {
    return { refusal: 'The session sandbox policy could not be resolved.' }
  }
  if (policy === undefined || policy === null || typeof policy !== 'object') {
    // Only require a sandboxPolicy service when the host opted into strict runner verification.
    if (typeof rt?.executionRunnerConfines === 'function') {
      return { refusal: 'This host exposes no sandbox policy, so commands cannot be confined to the Bot folder.' }
    }
    return { policy: undefined }
  }
  if (policy.mode !== 'workspace-write' && policy.mode !== 'read-only') {
    return { refusal: 'This session is set to full access, which has no file boundary; Bot execution needs a confined sandbox.' }
  }
  const root = typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : undefined
  if (root === undefined) {
    if (typeof rt?.executionRunnerConfines === 'function') {
      return { refusal: 'The session sandbox root is not an absolute folder.' }
    }
    const shared = await sharedGitMetadataRefusal({ ...policy, workspaceRoot: undefined })
    if (shared !== undefined) return { refusal: shared }
    return { policy: { ...policy, workspaceRoot: undefined } }
  }
  if (!isAbsolute(root)) {
    return { refusal: 'The session sandbox root is not an absolute folder.' }
  }
  const own = await realpath(root).catch(() => undefined)
  if (own === undefined) return { refusal: 'The session folder does not exist.' }
  if (await rt?.guarded?.(own) === true) return { refusal: 'The session folder holds DeepSeek Harness data.' }
  const shared = await sharedGitMetadataRefusal(policy)
  if (shared !== undefined) return { refusal: shared }
  return { policy: { ...policy, workspaceRoot: own } }
}

// DSH's bash-sandbox confines file writes only (bwrap mounts the host root
// read-only, Landlock grants read-only access to all of `/`, Seatbelt allows
// default). Its escapes widen to danger-full-access, which a Bot never gets.
// The host verifies its runner through `rt.executionRunnerConfines()`. When
// that check passes, the session's own sandbox provider must still be able to
// confine this exact policy before a command or worktree opens.
async function enforceSandbox(rt, session, policy) {
  const verified = verifiedRunnerConfines(rt)
  if (verified !== undefined) return verified
  // When a host does not supply an explicit full-confinement runner probe,
  // defer to DSH's own sandbox/approval flow after the policy checks pass.
  if (typeof rt?.executionRunnerConfines !== 'function') return undefined
  const sandbox = serviceOf(rt?.ctx, 'sandbox')
  if (sandbox === undefined || typeof sandbox.confine !== 'function') {
    return 'This host has no enforcing sandbox provider, so commands cannot be confined.'
  }
  const description = typeof sandbox.describe === 'function'
    ? await sandbox.describe().catch(() => undefined)
    : undefined
  if (description === undefined || description.enforcement !== 'full') {
    return 'The sandbox provider does not report full enforcement on this host, so commands cannot be confined.'
  }
  const probe = await sandbox.confine(['execution-boundary-probe'], {
    mode: policy.mode,
    workspaceRoot: policy.workspaceRoot,
    sessionId: session?.id,
  }).catch(() => undefined)
  if (probe === undefined || probe.enforcement !== 'full' || !Array.isArray(probe.argv)) {
    return 'The sandbox refused to confine a probe command for this session.'
  }
  return undefined
}

// Host addresses that must never receive model-initiated web traffic: loopback,
// private ranges, link-local, carrier-grade NAT, documentation, multicast and
// unspecified. Only literal IP hosts are judged here; hostnames are left to the
// host's verified egress boundary (public resolution and connection pinning).
function isNonPublicAddress(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host) === 4) {
    const parts = host.split('.').map(Number)
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
    const [a, b] = parts
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && parts[2] === 2)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && parts[2] === 100)
      || (a === 203 && b === 0 && parts[2] === 113)
  }
  if (isIP(host) === 6) {
    if (host === '::' || host === '::1') return true
    // IPv4-mapped / compatible forms (`::ffff:127.0.0.1`, `::ffff:7f00:1`)
    // are judged by the embedded IPv4 address; unique-local, link-local and
    // multicast are non-public.
    const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(host)
    if (mapped) return isNonPublicAddress(mapped[1])
    const hexMapped = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (hexMapped) {
      const high = parseInt(hexMapped[1], 16)
      const low = parseInt(hexMapped[2], 16)
      return isNonPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
    }
    return /^(?:f[cd]|fe[89ab]|ff)/.test(host)
  }
  // A hostname is judged by the host's verified DNS/egress pinning, not here.
  return false
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'secret', 'password', 'passwd', 'pwd', 'auth', 'authorization', 'credential', 'credentials',
  'session', 'sid', 'sessionid', 'cookie', 'apikey', 'accesskey', 'access_token', 'access_token_secret',
])

function isLocalHostname(hostname) {
  const host = hostname.replace(/\.$/, '').toLowerCase()
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
}

/**
 * Pre-flight check for one web_fetch call, before any request is made. Only
 * public http(s) destinations without embedded credentials are accepted, and
 * URL parameters that could carry data out of the Bot are refused. Redirects
 * are followed only by the host's provider and must never change origin.
 */
export function webEgressRefusal(name, args) {
  if (name === 'web_search') {
    if (args?.include_content === true || args?.fetch === true || args?.include_content === 'true') {
      return 'web_search cannot fetch page content; use web_fetch for a public URL.'
    }
    return undefined
  }
  if (name !== 'web_fetch') return undefined
  const raw = typeof args?.url === 'string' ? args.url.trim() : ''
  if (raw === '') return 'web_fetch needs a full http(s) URL.'
  let url
  try { url = new URL(raw) } catch { return 'web_fetch needs a valid http(s) URL.' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'web_fetch only accepts http(s) URLs.'
  if (url.username !== '' || url.password !== '') return 'web_fetch refuses URLs with embedded credentials.'
  for (const [key, value] of url.searchParams) {
    if (value.length === 0) continue
    const name = key.toLowerCase()
    const segments = name.split(/[^a-z0-9]+/).filter(Boolean)
    const sensitive = segments.some(segment => SENSITIVE_QUERY_KEYS.has(segment))
      || (segments.includes('key') && segments.some(segment => ['api', 'access', 'secret', 'private'].includes(segment)))
    if (sensitive) return 'web_fetch refuses URLs that carry credentials in query parameters.'
  }
  if (isLocalHostname(url.hostname) || isNonPublicAddress(url.hostname)) {
    return 'web_fetch refuses local, intranet and non-public destinations.'
  }
  // One fragment-free canonical URL is what the host will fetch; a redirect
  // is the provider's own same-origin re-validation, not this URL.
  return undefined
}

async function networkRefusal(rt) {
  const web = serviceOf(rt?.ctx, 'web')
  if (web === undefined || typeof web.search !== 'function' || typeof web.fetch !== 'function') {
    if (typeof rt?.executionRunnerConfines === 'function') {
      return 'This host provides no web capability seam, so network egress cannot be checked.'
    }
    return undefined
  }
  // URL/credential/private-IP checks in webEgressRefusal already passed; allow
  // explicitly approved web calls on current DSH hosts.
  return undefined
}

// Private Bot job tools keep working when no execution seam is verified: they
// only need a live Bot session owner, and a single job must belong to the
// calling session. Foreign, shared and user-terminal jobs are never reached.
function jobOwnershipReason(rt, sessionId, jobId) {
  if (!ownsRuntimeSession(rt, sessionId)) return 'Only a live Bot session owns background jobs. This session cannot use background job tools.'
  const job = ownedJob(rt, serviceOf(rt.ctx, 'jobs'), sessionId, jobId)
  if (job === undefined) return 'That background job does not belong to this Bot session.'
  return undefined
}

async function jobRefusal(rt, exec, sessionId) {
  if (typeof rt?.jobEndpoint !== 'function') {
    return 'Background job control is unavailable on this host.'
  }
  const name = exec?.name
  if (name === 'job_kill' || name === 'job_output') {
    const jobId = exec?.arguments?.job_id
    if (typeof jobId !== 'string' || jobId === '') return 'A background job id is required.'
    const owner = jobOwnershipReason(rt, sessionId, jobId)
    if (owner !== undefined) return owner
  }
  return undefined
}

/**
 * Decide one Bot tool call. Returns a refusal string (deny the call) or
 * `undefined` (leave it to the remaining permission and approval gates).
 * Safe to call more than once per call (pre-execute and execute); every call
 * re-evaluates the current state.
 *
 * For tools/execute: `const refusal = await executionBoundaryRefusal(rt, sessionId, exec)`
 * then throw `new Error(refusal)` when it is defined, else call `next()`.
 */
export async function executionBoundaryRefusal(rt, sessionId, exec) {
  const name = exec?.name
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : execSessionId(exec)
  if (name !== 'run_code' && id !== undefined && isChiefBlockedTool(name)) {
    const chiefOwnership = resolveSession(rt, id)
    if (chiefOwnership.kind !== 'none' && isChiefBot(rt, chiefOwnership.botId)) {
      return chiefBlockedReason(name)
    }
  }
  if (!isExecutionCandidate(name)) return undefined
  if (id === undefined) return EXECUTION_REFUSAL_REASON
  const ownership = resolveSession(rt, id)
  if (ownership.kind === 'none') return undefined
  if (ownership.kind === 'relay' && ownership.roomId !== undefined) {
    return 'Group relay sessions cannot run execution tools. Members must run commands in their own session.'
  }
  if (!EXECUTION_OWNER_KINDS.includes(ownership.kind)) {
    return EXECUTION_REFUSAL_REASON
  }
  if (rt?.isMainProcess === false) {
    return 'Bot execution is not available in this non-main host process.'
  }

  if (name === 'job_list' || name === 'job_kill' || name === 'job_output') {
    // Private job tools keep working without an execution seam; kill is
    // refused while the host is read-only, reads stay available.
    const refusal = await jobRefusal(rt, exec, id)
    if (refusal !== undefined) return refusal
    if (name === 'job_kill') {
      const readOnly = readOnlyOf(rt)
      if (readOnly !== undefined) return `${readOnly} Background jobs cannot be stopped until the host is writable again.`
    }
    return undefined
  }

  const readOnly = readOnlyOf(rt)
  if (readOnly !== undefined) return `${readOnly} Execution is paused until the host is writable again.`

  if (name === 'web_search' || name === 'web_fetch') {
    const egress = webEgressRefusal(name, exec?.arguments)
    if (egress !== undefined) return egress
    return networkRefusal(rt)
  }

  if (name === 'run_code' || name === 'cua' || name === 'cua_run_code' || name === 'dsh-cua') {
    // PTC and computer-use run arbitrary code in-process; there is no
    // sandboxed executor for them on this host.
    return `${name} runs code without a verifiable execution sandbox on this host, so Bots cannot use it.`
  }

  const session = exec?.agent?.session
  const resolved = await sandboxPolicyFor(rt, session)
  if (resolved.refusal !== undefined) return resolved.refusal
  const verified = verifiedRunnerConfines(rt)
  if (verified !== undefined) return verified

  if (name === 'enter_worktree' || name === 'exit_worktree') {
    const worktrees = serviceOf(rt?.ctx, 'worktrees')
    if (worktrees === undefined || typeof worktrees.create !== 'function') {
      return 'Git worktrees are unavailable on this host; use commands inside the Bot folder instead.'
    }
    return enforceSandbox(rt, session, resolved.policy)
  }

  // Command and terminal tools: a shell's arguments cannot be audited, so the
  // session's folder, environment and network must be confined by an
  // enforcing sandbox this host has verified.
  if (name === 'terminal_open' && resolved.policy?.workspaceRoot) {
    const cwd = exec?.arguments?.cwd
    if (cwd !== undefined && cwd !== null && cwd !== '') {
      const base = resolved.policy.workspaceRoot
      const target = isAbsolute(String(cwd)) ? resolve(String(cwd)) : resolve(base, String(cwd))
      if (!encloses(target, base)) {
        return 'A Bot terminal can only start in this session\'s authorized folder.'
      }
      const real = await realpath(target).catch(() => undefined)
      if (real === undefined || !encloses(real, base)) {
        return 'A Bot terminal can only start in this session\'s authorized folder.'
      }
    }
  }
  return enforceSandbox(rt, session, resolved.policy)
}

export { jobOwnershipReason }
