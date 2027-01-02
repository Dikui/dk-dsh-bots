// Deep policy module governing Bot tool access, prompt section visibility,
// slash-command gating, and normalized `bot.dshAccess` configuration.
//
import { effectiveGrantIds, grantIdentity, isValidGlobalToolGrantValue, parseGrantId } from './grant-records.js'
import {
  BLOCKING_QUESTION_TOOL,
  DELEGATION_TOOLS,
  DSH_IM_TOOLS,
  GOAL_TOOLS,
  HARD_CONFLICT_TOOL_GROUPS,
  HARD_CONFLICT_TOOLS,
  PERSISTENT_TERMINAL_TOOLS,
  PLAN_MODE_TOOL,
  SESSION_HISTORY_TOOLS,
  UNOWNED_CONFLICT_TOOLS,
  isDisallowedDshToolGrantName,
  isSubagentConflict,
} from './grant-id.js'
import { DEFAULT_NEW_BOT_DSH_TOOLS, defaultNewBotSelectedIds } from '../shared/default-dsh-tools.js'
import {
  BOT_AGENT_PRESET,
  TASK_HIDDEN_TEAM_TOOLS,
  VAULT_SHELL_TOOL,
} from './constants.js'
import { isBotConnectorTool, parseMcpToolServer } from './bot-mcp.js'
import { resolveBotType, resolveSession } from './bot-identity.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { readScopedIncludedToolDefs } from './dsh-tools-compat.js'
import { isBrowserToolName } from './hard-red-lines.js'
import { serviceOf } from './services.js'

export {
  BLOCKING_QUESTION_TOOL,
  DEFAULT_NEW_BOT_DSH_TOOLS,
  DELEGATION_TOOLS,
  DSH_IM_TOOLS,
  GOAL_TOOLS,
  HARD_CONFLICT_TOOL_GROUPS,
  HARD_CONFLICT_TOOLS,
  PERSISTENT_TERMINAL_TOOLS,
  PLAN_MODE_TOOL,
}

export const POLICY_BUCKETS = Object.freeze([
  'conflict',
  'workspace',
  'bot-owned',
  'dsh-restricted',
  'dsh-optional',
])

export const POLICY_PROFILES = Object.freeze(['relay', 'task', 'standard'])

export const WORKSPACE_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'bash',
  'present', 'load_workspace_dependencies',
  'web_search', 'web_fetch',
])

// Heavy execution, file mutation, shell, browser, and device-control tools are
// hard-blocked for the singleton Chief coordinator across every session kind.
// Note: `run_code` is intentionally excluded here because on PTC hosts it is
// only the transport container whose nested calls still pass evaluateTool().
export const CHIEF_BLOCKED_EXACT_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'document_convert',
  'document_recalculate',
  'bash',
  'pwsh',
  VAULT_SHELL_TOOL,
  'browser',
  'mcp_browser',
  'phone',
  'read_browser',
  'open_browser',
  'cua',
  'cua_run_code',
  'dsh-cua',
])
const CHIEF_BLOCKED_EXACT_SET = new Set(CHIEF_BLOCKED_EXACT_TOOLS)
const CHIEF_BLOCKED_PATTERN = /^(?:computer_|ego[_-]|chrome_|devtools_|mcp__iphone_use__|mcp__android_use__)/i
const CHIEF_BLOCKED_MCP_PATTERN = /^mcp__.+__(?:browser$|mcp_browser$|phone$|computer_|ego[_-]|chrome_|devtools_|read_browser$|open_browser$)/i
const CHIEF_BLOCKED_MCP_EXEC_OR_WRITE_RE = /^(?:(?:write|edit|create|update|append|overwrite|delete|remove|unlink|move|rename|patch|replace|insert)_(?:file|files|text|content|document|lines|block|directory|dir|folder|path)|str_replace(?:_editor)?|apply_(?:patch|diff|edits)|file_(?:write|edit|create|delete|remove|patch)|mkdir|rmdir|(?:run|exec|execute)_(?:command|cmd|shell|bash|sh|zsh|pwsh|powershell|terminal|script|code)|shell(?:_exec|_command)?|terminal(?:_exec|_command)?)$/i

export function isChiefBot(rt, botId) {
  if (typeof botId !== 'string' || botId === '') return false
  if (typeof rt?.isMain === 'function') return rt.isMain(botId) === true
  return Array.isArray(rt?.state?.mainBotIds) && rt.state.mainBotIds.includes(botId)
}

export function isChiefBlockedTool(toolName) {
  if (typeof toolName !== 'string' || toolName === '') return false
  if (CHIEF_BLOCKED_EXACT_SET.has(toolName.toLowerCase())) return true
  if (isBrowserToolName(toolName)) return true
  if (CHIEF_BLOCKED_PATTERN.test(toolName)) return true
  if (CHIEF_BLOCKED_MCP_PATTERN.test(toolName)) return true
  if (/^mcp__.+?__/i.test(toolName)) {
    const bare = toolName.replace(/^mcp__.+?__/i, '')
    if (CHIEF_BLOCKED_EXACT_SET.has(bare.toLowerCase())) return true
    if (CHIEF_BLOCKED_MCP_EXEC_OR_WRITE_RE.test(bare)) return true
  }
  return false
}

export const chiefBlockedReason = toolName => (
  `Tool "${toolName}" is blocked for the Chief coordinator. Delegate file edits, shell commands, tests, and browser or device operations to an ordinary Bot with delegate_work or post_to_group.`
)

// Module-private capability token passed only from Chief's validated direct
// provisioning paths in tools.js into roster.js (never serializable over RPC).
export const CHIEF_PROVISION_BYPASS = Symbol('ds-bot.chiefProvision')

const DSH_IM_TOOL_SET = new Set(DSH_IM_TOOLS)
const DELEGATION_TOOL_SET = new Set(DELEGATION_TOOLS)
const PERSISTENT_TERMINAL_TOOL_SET = new Set(PERSISTENT_TERMINAL_TOOLS)
const SESSION_HISTORY_TOOL_SET = new Set(SESSION_HISTORY_TOOLS)

export const TASK_HIDDEN_GLOBAL_TOOLS = Object.freeze([
  'plugin_manager',
  'schedule_create',
  'schedule_edit',
])
const TASK_HIDDEN_GLOBAL_SET = new Set(TASK_HIDDEN_GLOBAL_TOOLS)
const UNOWNED_RESTRICTED_GLOBAL_TOOLS = new Set(['schedule_create', 'schedule_edit'])
const TASK_HIDDEN_TEAM_SET = new Set(TASK_HIDDEN_TEAM_TOOLS)

export const HIDDEN_SECTIONS = new Set([
  ...HARD_CONFLICT_TOOLS,
  'goal',
].map(name => `tool:${name}`).concat(['team:policy', 'plan:policy', 'plan:status']))

export const DELEGATION_REFUSAL = 'Bots do not start subagents, teammates or workflows. Do the work yourself, or delegate it to another Bot with delegate_work.'
export const BLOCKING_QUESTION_REFUSAL = `Bots cannot use ${BLOCKING_QUESTION_TOOL}. Ask with ask_user in your own chat, or ask in your reply.`

export const INHERIT_STANDARD_DSH_TOOLS = false
export const COMMAND_CONFLICT_ONLY = true

export const CONFLICT_COMMANDS = new Set([
  'goal',
  'compact',
  'plan',
  'subagent',
  'workflow',
  'ralph',
  'spawn_teammate',
  'session_search',
  'teammate',
  'agents',
  'im',
  'create_goal',
  'update_goal',
  'get_goal',
  '目标',
  '压缩',
])

// Neither a missing setting nor an old inherit flag creates an entitlement.
export const DEFAULT_NEW_BOT_DSH_ACCESS = Object.freeze({
  mode: 'restrict',
  skills: true,
  deny: Object.freeze([]),
  allow: Object.freeze([]),
  selected: Object.freeze([]),
})
export const DEFAULT_DSH_ACCESS = DEFAULT_NEW_BOT_DSH_ACCESS

export const MAIN_GOVERNANCE_TOOLS = Object.freeze([
  'create_bot',
  'stop_bot',
  'create_group',
  'delete_group',
  'list_external_runs (all)',
  'cancel_external_run (all)',
  'resolve_external_input (all)',
  'update_bot (all)',
  'goals',
  'team_memory (write)',
])

export const NORMAL_GOVERNANCE_TOOLS = Object.freeze([
  'delegate_work',
  'update_bot (self)',
  'team_memory (read)',
])

export const ENTRY_EXTERNAL_GOVERNANCE_TOOLS = Object.freeze([
  'list_external_runs (self)',
  'cancel_external_run (self)',
  'resolve_external_input (self)',
])

export function hasOwnExternalGovernance(rt, botOrId) {
  const bot = typeof botOrId === 'string' ? botRecordOf(rt, botOrId) : botOrId
  if (!bot || typeof bot !== 'object') return false
  const id = typeof bot.id === 'string' && bot.id !== '' ? bot.id : (typeof botOrId === 'string' ? botOrId : '')
  if (id !== '' && rt?.isMain?.(id) === true) return false
  if (bot.externalAccess === true) return true
  if (id === '') return false
  return Object.values(rt?.state?.externalSessions ?? {}).some(
    entry => entry && (entry.role ?? 'root') === 'root' && entry.botId === id && entry.archivedAt == null,
  )
}

const own = (table, key) => (table != null && typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined)

function capabilityEntryOf(savedItems, name) {
  if (typeof name !== 'string' || name === '') return undefined
  const saved = own(savedItems, name)
  if (saved !== undefined) return saved
  return own(BUILTIN_CAPABILITIES, name)
}

function libraryHasSkillEntry(savedItems, name, seen = new Set()) {
  if (typeof name !== 'string' || name === '' || seen.has(name)) return false
  seen.add(name)
  const item = capabilityEntryOf(savedItems, name)
  return item?.kind === 'skill'
}

/**
 * Whether `sessionId`'s Bot owns any skill via live mounted capability skills
 * or attached capabilities/built-in skills.
 */
export function hasBotOwnSkills(rt, sessionId, opts = {}) {
  if (!rt || typeof sessionId !== 'string' || sessionId === '') return false
  const resolved = opts.resolved ?? resolveSession(rt, sessionId)
  if (resolved.kind === 'none' || resolved.profile === 'relay' || !resolved.botId) return false
  const liveSkills = rt?.botCapabilitySkills?.(sessionId)
  if (Array.isArray(liveSkills) && liveSkills.length > 0) return true
  const bot = botRecordOf(rt, resolved.botId)
  if (!bot) return false
  const savedItems = rt?.state?.capabilities?.items
  const attached = Array.isArray(bot.capabilities) ? bot.capabilities : []
  return attached.some(name => libraryHasSkillEntry(savedItems, name))
}

function isExactToolDenyName(pattern) {
  if (pattern === '*') return true
  return typeof pattern === 'string'
    && pattern !== ''
    && !pattern.includes('*')
    && !pattern.startsWith('mcp:')
    && !pattern.startsWith('plugin:')
    && !pattern.startsWith('connector:')
    && !pattern.startsWith('mcp__')
    && !pattern.endsWith('_')
}

function cleanExactDenyList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!isExactToolDenyName(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

const DSH_ACCESS_KEYS = new Set(['mode', 'skills', 'deny', 'allow', 'selected'])

const TOOL_SELECTION_PREFIX = 'dsh:tool:'
const SKILL_SELECTION_PREFIX = 'dsh:skill:'
const MCP_SELECTION_PREFIX = 'dsh:mcp:'

/**
 * Parse one canonical `dshAccess.selected` id.
 * - `dsh:tool:<toolName>`
 * - `dsh:skill:<skillName>`
 * - `dsh:mcp:<server>` (save-time shorthand, snapshotted by normalize with rt)
 * - `dsh:mcp:<server>:<runtimeToolName>` (snapshot entry, runtimeToolName is `mcp__<server>__*`)
 */
function parseSelectedId(raw) {
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  if (id === '') return undefined
  if (id.startsWith(TOOL_SELECTION_PREFIX)) {
    const name = id.slice(TOOL_SELECTION_PREFIX.length)
    if (name === '' || /\s/.test(name)) return undefined
    return { kind: 'tool', name }
  }
  if (id.startsWith(SKILL_SELECTION_PREFIX)) {
    const name = id.slice(SKILL_SELECTION_PREFIX.length)
    if (name === '' || /\s/.test(name)) return undefined
    return { kind: 'skill', name }
  }
  if (id.startsWith(MCP_SELECTION_PREFIX)) {
    const rest = id.slice(MCP_SELECTION_PREFIX.length)
    if (rest === '') return undefined
    const sep = rest.indexOf(':')
    if (sep === -1) {
      if (/\s/.test(rest)) return undefined
      return { kind: 'mcp', server: rest }
    }
    const server = rest.slice(0, sep)
    const runtimeToolName = rest.slice(sep + 1)
    if (server === '' || /\s/.test(server)) return undefined
    const prefix = `mcp__${server}__`
    if (!runtimeToolName.startsWith(prefix) || runtimeToolName.length <= prefix.length || /\s/.test(runtimeToolName)) return undefined
    return { kind: 'mcp', server, runtimeToolName }
  }
  return undefined
}

export function hasMcpServerShorthand(raw) {
  const list = Array.isArray(raw) ? raw : raw?.selected
  return Array.isArray(list) && list.some((item) => {
    const parsed = parseSelectedId(item)
    return parsed?.kind === 'mcp' && parsed.runtimeToolName === undefined
  })
}

function cleanSelectedList(list, { rt, toolDefs } = {}) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  const add = (id) => {
    if (seen.has(id)) return
    seen.add(id)
    out.push(id)
  }
  // Only a live runtime can snapshot an MCP server's currently registered
  // tools. Pure normalization keeps the shorthand, which grants nothing.
  // Never fall back to the unrestricted host root when presets are active.
  const liveMcpTools = Array.isArray(toolDefs)
    ? listDshMcpServerTools(rt, toolDefs)
    : rt
      ? (typeof serviceOf(rt?.ctx, 'agentPresets')?.acquireScope === 'function' ? new Map() : listDshMcpServerTools(rt))
      : undefined
  for (const item of list) {
    const parsed = parseSelectedId(item)
    if (!parsed) continue
    if (parsed.kind === 'tool') {
      add(`${TOOL_SELECTION_PREFIX}${parsed.name}`)
      continue
    }
    if (parsed.kind === 'skill') {
      add(`${SKILL_SELECTION_PREFIX}${parsed.name}`)
      continue
    }
    if (parsed.runtimeToolName !== undefined) {
      add(`${MCP_SELECTION_PREFIX}${parsed.server}:${parsed.runtimeToolName}`)
      continue
    }
    if (liveMcpTools) {
      for (const runtimeToolName of liveMcpTools.get(parsed.server) ?? []) {
        if (typeof runtimeToolName === 'string' && runtimeToolName.startsWith(`mcp__${parsed.server}__`)) {
          add(`${MCP_SELECTION_PREFIX}${parsed.server}:${runtimeToolName}`)
        }
      }
    } else {
      add(`${MCP_SELECTION_PREFIX}${parsed.server}`)
    }
  }
  return out
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Strictly validate user/Bot-supplied `dshAccess` input before normalizing it.
 * Rejects non-plain objects, arrays, unknown keys, invalid modes, non-boolean
 * `skills`, and non-array or non-string entries in `deny`/`allow`.
 */
export function validateDshAccessInput(raw, opts = {}) {
  if (!isPlainObject(raw)) {
    throw new Error('dshAccess must be a plain object.')
  }
  const unknown = Object.keys(raw).filter(key => !DSH_ACCESS_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error(`Unsupported dshAccess keys: ${unknown.join(', ')}. Allowed keys: mode, skills, deny, allow, selected.`)
  }
  if (raw.mode !== undefined && raw.mode !== 'inherit' && raw.mode !== 'restrict') {
    throw new Error('dshAccess.mode must be "inherit" or "restrict".')
  }
  if (raw.skills !== undefined && typeof raw.skills !== 'boolean') {
    throw new Error('dshAccess.skills must be a boolean.')
  }
  for (const field of ['deny', 'allow']) {
    if (raw[field] !== undefined && (!Array.isArray(raw[field]) || raw[field].some(item => typeof item !== 'string'))) {
      throw new Error(`dshAccess.${field} must be an array of strings.`)
    }
  }
  if (raw.selected !== undefined) {
    if (!Array.isArray(raw.selected) || raw.selected.some(item => typeof item !== 'string')) {
      throw new Error('dshAccess.selected must be an array of strings.')
    }
    const invalid = raw.selected.filter(item => !parseSelectedId(item))
    if (invalid.length > 0) {
      throw new Error(`dshAccess.selected contains invalid capability ids: ${invalid.join(', ')}. Expected dsh:tool:<name>, dsh:skill:<name>, dsh:mcp:<server>, or dsh:mcp:<server>:<runtimeToolName>.`)
    }
  }
  return normalizeDshAccess(raw, opts)
}

// Only never-processed defaults may be seeded. An old completed list has no
// per-tool history: a missing entry could be a revocation, not a late tool.
export function pendingDefaultToolIds(state) {
  const library = state.capabilities
  const saved = library?.pendingDefaultToolIds
  if (saved === undefined && state.globalToolGrantsSeeded === true) return []
  const pending = saved === undefined ? undefined : new Set(Array.isArray(saved) ? saved : [])
  return DEFAULT_NEW_BOT_DSH_TOOLS.map(name => `dsh:tool:${name}`)
    .filter(id => !pending || pending.has(id))
}

/** Live non-paused, non-conflict, non-managed default DSH tool IDs for the team allowlist seed. */
export function defaultTeamGlobalToolIds(rt, defs = readHostToolDefs(rt), { disabledTools } = {}) {
  const teamToolNames = new Set(
    (Array.isArray(rt?.teamTools) ? rt.teamTools : [])
      .map(def => def?.name)
      .filter(name => typeof name === 'string' && name !== ''),
  )
  const paused = disabledTools instanceof Set
    ? disabledTools
    : Array.isArray(disabledTools)
      ? new Set(disabledTools)
      : teamDisabledToolsOf(rt)
  const liveNames = []
  for (const def of defs) {
    const name = def?.name
    if (typeof name !== 'string' || name === '') continue
    if (parseMcpToolServer(name)) continue
    if (name === 'skill' || name === 'run_code' || name.startsWith('schedule_')) continue
    if (teamToolNames.has(name) || isBotConnectorTool(rt, name, { toolDef: def })) continue
    if (HARD_CONFLICT_TOOLS.has(name) || UNOWNED_CONFLICT_TOOLS.has(name) || isSubagentConflict(name)) continue
    if (paused.has(name)) continue
    liveNames.push(name)
  }
  return defaultNewBotSelectedIds(liveNames)
}

// Serialize team-wide default tool decisions/migrations with per-Bot updates
// using a fixed lock order (team availability -> sorted bot IDs).
export async function withAllBotLocks(rt, fn) {
  if (typeof rt?.withBotLock !== 'function') return fn()
  const seen = new Set()
  const acquireNext = async () => {
    const nextId = Object.keys(rt?.state?.bots ?? {})
      .filter(id => !seen.has(id))
      .sort()[0]
    if (nextId === undefined) return fn()
    seen.add(nextId)
    return rt.withBotLock(nextId, acquireNext)
  }
  return acquireNext()
}

// Consume default tools once, persist optional team allowlist/extra edits, and
// migrate legacy Bots atomically with dshAccessRevision bumps.
export function planDefaultToolDecisions(rt, { consumedIds = [], nextGlobalGrants, extraEdits = [] } = {}) {
  const state = rt.state
  const library = state.capabilities
  const pending = pendingDefaultToolIds(state)
  const consumedSet = new Set(consumedIds)
  const consumed = pending.filter(id => consumedSet.has(id))
  const edits = []
  const set = (target, key, value) => edits.push({
    target,
    key,
    value,
    had: Object.hasOwn(target, key),
    before: target[key],
  })
  for (const edit of extraEdits) set(edit.target, edit.key, edit.value)
  if (nextGlobalGrants !== undefined) set(library, 'globalToolGrants', nextGlobalGrants)
  const first = consumed.length > 0 && state.globalToolGrantsSeeded !== true
  const legacyIds = new Set(Array.isArray(library.legacyDefaultBotIds) ? library.legacyDefaultBotIds : [])
  if (consumed.length > 0) {
    const remaining = pending.filter(id => !consumedSet.has(id))
    set(library, 'pendingDefaultToolIds', remaining)
    if (legacyIds.size && !remaining.length) set(library, 'legacyDefaultBotIds', [])
    if (first || legacyIds.size) {
      for (const [botId, bot] of Object.entries(state.bots ?? {})) {
        const wasPerBotSeeded = legacyIds.has(botId)
        if (!first && !wasPerBotSeeded) continue
        if (!bot || typeof bot !== 'object' || Array.isArray(bot)) continue
        const current = normalizeDshAccess(bot.dshAccess)
        if (current.deny.includes('*')) continue
        let changed = false
        if (Array.isArray(current.selected)) {
          const nextSelected = wasPerBotSeeded ? current.selected.filter(id => !consumedSet.has(id)) : current.selected
          const nextDeny = [...current.deny]
          if (wasPerBotSeeded) {
            for (const id of consumed) {
              if (current.selected.includes(id)) continue
              const name = id.startsWith('dsh:tool:') ? id.slice('dsh:tool:'.length) : ''
              if (name && !matchesDshDeny(rt, name, current) && !nextDeny.includes(name)) {
                nextDeny.push(name)
              }
            }
          }
          if (bot.dshAccess?.mode !== 'restrict' || nextSelected.length !== current.selected.length || nextDeny.length !== current.deny.length) {
            set(bot, 'dshAccess', { mode: 'restrict', skills: current.skills, deny: nextDeny, allow: [], selected: nextSelected })
            changed = true
          }
          if (wasPerBotSeeded && Array.isArray(bot.grantRecords)) {
            const nextRecords = bot.grantRecords.filter(record => !consumedSet.has(record?.id))
            if (nextRecords.length !== bot.grantRecords.length) {
              set(bot, 'grantRecords', nextRecords)
              changed = true
            }
          }
        } else {
          set(bot, 'dshAccess', { mode: 'restrict', skills: current.skills, deny: current.deny, allow: [], selected: [] })
          changed = true
        }
        if (changed) {
          const prevRev = Number.isInteger(bot.dshAccessRevision) && bot.dshAccessRevision >= 0 ? bot.dshAccessRevision : 0
          set(bot, 'dshAccessRevision', prevRev + 1)
        }
      }
    }
    if (first) {
      set(state, 'globalToolGrantsSeeded', true)
      set(state, 'defaultDshToolsSeeded', true)
    }
  }
  if (!edits.length) return undefined
  return {
    apply() {
      for (const { target, key, value } of edits) target[key] = value
    },
    rollback() {
      for (let i = edits.length - 1; i >= 0; i--) {
        const { target, key, had, before } = edits[i]
        if (!had) delete target[key]
        else target[key] = before
      }
    },
  }
}

/** Default `dshAccess` for a newly created Bot (inherits `state.capabilities.globalToolGrants` dynamically). */
export function defaultNewBotDshAccess() {
  return {
    mode: 'restrict',
    skills: true,
    deny: [],
    allow: [],
    selected: [],
  }
}

// Global allowlist accepts any non-conflict, non-managed DSH host tool.
export function globalToolIdentity(rt, id) {
  const parsed = parseSelectedId(id)
  if (parsed?.kind !== 'tool' || id !== `dsh:tool:${parsed.name}`) return undefined
  const name = parsed.name
  if (!/^[\w.-]+$/.test(name) || isHardConflictTool(rt, undefined, name)
    || isDisallowedDshToolGrantName(name)
    || name === 'skill' || name === 'run_code'
    || name.startsWith('schedule_')
    || rt?.teamTools?.some(def => def?.name === name)) return undefined
  return id
}

export function globalToolIds(rt) {
  const grants = rt?.state?.capabilities?.globalToolGrants
  if (!isPlainObject(grants)) return []
  return Object.keys(grants).filter(id => isValidGlobalToolGrantValue(id, grants[id]) && globalToolIdentity(rt, id) !== undefined)
}

/**
 * Whether a canonical DSH capability ID is currently registered and available on
 * this host (checked when proposing, approving, or reopening requests — never
 * used to invalidate already-selected grants).
 */
export async function isLiveDshCapability(rt, id) {
  const parsed = parseGrantId(id)
  if (!parsed || grantIdentity(rt, id) === undefined) return false
  if (parsed.kind === 'tool') {
    const teamToolNames = new Set(
      (Array.isArray(rt?.teamTools) ? rt.teamTools : [])
        .map(def => def?.name)
        .filter(name => typeof name === 'string' && name !== ''),
    )
    for (const def of await readBotToolDefs(rt)) {
      if (def?.name !== parsed.name) continue
      if (parseMcpToolServer(parsed.name) || teamToolNames.has(parsed.name) || isBotConnectorTool(rt, parsed.name, { toolDef: def })) continue
      return true
    }
    if (typeof rt?.toolSources === 'function') {
      const found = rt.toolSources(parsed.name)
      if (Array.isArray(found) ? found.length > 0 : Boolean(found)) return true
    }
    return false
  }
  if (parsed.kind === 'skill') {
    const skillsSvc = serviceOf(rt?.ctx, 'skills')
    if (typeof skillsSvc?.list === 'function') {
      const listed = await readDshGlobalSkills(rt)
      return listed.some(entry => entry?.invocation?.modelInvocable !== false && typeof entry?.name === 'string' && entry.name.trim() === parsed.name)
    }
    return true
  }
  if (parsed.tool === undefined) return false
  const serverTools = listDshMcpServerTools(rt, await readBotToolDefs(rt)).get(parsed.name)
  return Array.isArray(serverTools) && serverTools.includes(parsed.tool)
}

/**
 * Compute the Team Enabled Capability Pool: globally enabled (non-paused,
 * non-globally-disabled) and source-trust-approved host tools, MCP tools,
 * optional live host skills, and shared library capabilities.
 * When `excludeChiefBlocked` is true, Ticket 02 hard-blocked heavy execution,
 * shell, browser, and device-control tools are stripped unconditionally.
 */
export function teamEnabledCapabilityPool(rt, { toolDefs, dshSkills, excludeChiefBlocked = false } = {}) {
  const defs = Array.isArray(toolDefs) ? toolDefs : readHostToolDefs(rt)
  const disabledTools = teamDisabledToolsOf(rt)
  const disabledSkills = teamDisabledSkillsOf(rt)
  const disabledMcpServers = teamDisabledMcpServersOf(rt)
  const rawDisabledShared = rt?.state?.capabilities?.disabledNames
  const disabledShared = new Set(Array.isArray(rawDisabledShared) ? rawDisabledShared.filter(n => typeof n === 'string' && n !== '') : [])
  const teamToolNames = new Set(
    (Array.isArray(rt?.teamTools) ? rt.teamTools : [])
      .map(def => def?.name)
      .filter(name => typeof name === 'string' && name !== ''),
  )

  const toolIds = []
  const seenTools = new Set()
  const addToolId = (name) => {
    if (typeof name !== 'string' || name === '') return
    if (parseMcpToolServer(name)) return
    if (name === 'skill' || name === 'run_code' || name.startsWith('schedule_')) return
    if (teamToolNames.has(name) || isDisallowedDshToolGrantName(name)) return
    if (HARD_CONFLICT_TOOLS.has(name) || UNOWNED_CONFLICT_TOOLS.has(name) || isSubagentConflict(name)) return
    if (disabledTools.has(name)) return
    if (excludeChiefBlocked && isChiefBlockedTool(name)) return
    const id = `dsh:tool:${name}`
    if (seenTools.has(id)) return
    seenTools.add(id)
    toolIds.push(id)
  }
  for (const def of defs) {
    const name = def?.name
    if (typeof name !== 'string' || name === '') continue
    if (isBotConnectorTool(rt, name, { toolDef: def })) continue
    addToolId(name)
  }
  for (const id of globalToolIds(rt)) {
    const parsed = parseSelectedId(id)
    if (parsed?.kind === 'tool') addToolId(parsed.name)
  }

  const mcpToolIds = []
  const seenMcp = new Set()
  const mcpServers = listDshMcpServerTools(rt, defs)
  for (const [server, tools] of mcpServers.entries()) {
    if (disabledMcpServers.has(server)) continue
    for (const toolName of tools) {
      if (disabledTools.has(toolName)) continue
      if (excludeChiefBlocked && isChiefBlockedTool(toolName)) continue
      const id = `dsh:mcp:${server}:${toolName}`
      if (seenMcp.has(id)) continue
      seenMcp.add(id)
      mcpToolIds.push(id)
    }
  }

  const skillIds = []
  const seenSkills = new Set()
  if (Array.isArray(dshSkills)) {
    for (const entry of dshSkills) {
      if (entry?.invocation?.modelInvocable === false || typeof entry?.name !== 'string') continue
      const name = entry.name.trim()
      if (name === '' || disabledSkills.has(name)) continue
      const id = `dsh:skill:${name}`
      if (seenSkills.has(id)) continue
      seenSkills.add(id)
      skillIds.push(id)
    }
  }

  const savedItems = isPlainObject(rt?.state?.capabilities?.items) ? rt.state.capabilities.items : {}
  const library = { ...BUILTIN_CAPABILITIES, ...savedItems }
  const isSharedPoolItemAdmitted = (name, seen = new Set()) => {
    if (typeof name !== 'string' || name === '' || seen.has(name)) return false
    if (typeof rt?.isSharedCapabilityPoolAdmitted === 'function' && seen.size === 0) {
      return rt.isSharedCapabilityPoolAdmitted(name)?.admitted === true
    }
    const item = Object.hasOwn(library, name) ? library[name] : undefined
    if (!item || typeof item !== 'object') return false
    if (disabledShared.has(name) || item.disabled === true) return false
    if (item.kind === 'pack') {
      const members = Array.isArray(item.capabilities)
        ? item.capabilities
        : (Array.isArray(item.items) ? item.items : [])
      const cleanMembers = members.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
      if (cleanMembers.length === 0) return false
      const nextSeen = new Set(seen)
      nextSeen.add(name)
      return cleanMembers.every(member => isSharedPoolItemAdmitted(member, nextSeen))
    }
    if (item.kind === 'mcp') return item.transport === 'streamable-http' || item.approved === true
    return item.kind === 'skill'
  }
  const sharedNames = []
  const sharedIds = []
  for (const item of Object.values(library)) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || item.name === '') continue
    if (item.kind !== 'mcp' && item.kind !== 'skill' && item.kind !== 'pack') continue
    if (!isSharedPoolItemAdmitted(item.name)) continue
    sharedNames.push(item.name)
    if (item.kind === 'mcp' || item.kind === 'skill') sharedIds.push(`shared:${item.kind}:${item.name}`)
  }
  sharedNames.sort((a, b) => a.localeCompare(b))
  sharedIds.sort((a, b) => a.localeCompare(b))
  toolIds.sort((a, b) => a.localeCompare(b))
  mcpToolIds.sort((a, b) => a.localeCompare(b))
  skillIds.sort((a, b) => a.localeCompare(b))

  return {
    toolIds,
    mcpToolIds,
    skillIds,
    selectedIds: [...new Set([...toolIds, ...mcpToolIds, ...skillIds])],
    sharedNames,
    sharedIds,
  }
}

// Keep saved user choices separate from the union. Writing this computed view
// back to the roster would silently convert global grants to permanent picks.
export function effectiveDshAccess(rt, bot, opts = {}) {
  const { skills, deny } = normalizeDshAccess(bot?.dshAccess)
  if (!bot) return { mode: 'restrict', skills, deny, allow: [], selected: [] }
  const base = [...new Set([...effectiveGrantIds(rt, bot), ...globalToolIds(rt)])]
  if (!isChiefBot(rt, bot.id)) {
    return { mode: 'restrict', skills, deny, allow: [], selected: base }
  }
  const disabledTools = teamDisabledToolsOf(rt)
  const disabledSkills = teamDisabledSkillsOf(rt)
  const disabledMcpServers = teamDisabledMcpServersOf(rt)
  const pool = teamEnabledCapabilityPool(rt, {
    ...(Array.isArray(opts?.toolDefs) ? { toolDefs: opts.toolDefs } : {}),
    excludeChiefBlocked: true,
  })
  const selected = [...new Set([...base, ...pool.selectedIds])].filter((id) => {
    const parsed = parseSelectedId(id)
    if (!parsed) return false
    if (parsed.kind === 'tool') return !disabledTools.has(parsed.name) && !isChiefBlockedTool(parsed.name)
    if (parsed.kind === 'skill') return !disabledSkills.has(parsed.name)
    if (parsed.runtimeToolName !== undefined) {
      return !disabledMcpServers.has(parsed.server) && !disabledTools.has(parsed.runtimeToolName) && !isChiefBlockedTool(parsed.runtimeToolName)
    }
    return !disabledMcpServers.has(parsed.server)
  })
  return { mode: 'restrict', skills, deny, allow: [], selected }
}

export function normalizeDshAccess(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }
  }
  return {
    mode: 'restrict',
    skills: true,
    deny: cleanExactDenyList(raw.deny),
    allow: [],
    selected: cleanSelectedList(raw.selected ?? [], opts),
  }
}

/** Whether `dshAccess` carries an explicit per-item selection allowlist. */
export function hasExplicitDshSelection(dshAccess) {
  return Array.isArray(dshAccess?.selected)
}

export function selectedSetsOf(dshAccess) {
  const tools = new Set()
  const skills = new Set()
  const mcpTools = new Set()
  const mcpServers = new Set()
  for (const id of Array.isArray(dshAccess?.selected) ? dshAccess.selected : []) {
    const parsed = parseSelectedId(id)
    if (!parsed) continue
    if (parsed.kind === 'tool') {
      if (isDisallowedDshToolGrantName(parsed.name)) continue
      tools.add(parsed.name)
    } else if (parsed.kind === 'skill') {
      skills.add(parsed.name)
    } else if (parsed.runtimeToolName !== undefined) {
      mcpTools.add(parsed.runtimeToolName)
      mcpServers.add(parsed.server)
    }
  }
  return { tools, skills, mcpTools, mcpServers }
}

export function selectedToolNamesOf(dshAccess) {
  return selectedSetsOf(dshAccess).tools
}

export function selectedSkillNamesOf(dshAccess) {
  return selectedSetsOf(dshAccess).skills
}

export function selectedMcpToolNamesOf(dshAccess) {
  return selectedSetsOf(dshAccess).mcpTools
}

/**
 * Whether a catalog item id (`dsh:tool:*`, `dsh:skill:*`, `dsh:mcp:<server>`)
 * is covered by this Bot's explicit selection. MCP server rows count as
 * selected when any snapshotted tool for that server is present.
 */
export function isDshItemSelected(dshAccess, itemId) {
  const parsed = parseSelectedId(itemId)
  if (!parsed) return false
  const selection = selectedSetsOf(dshAccess)
  if (parsed.kind === 'tool') return selection.tools.has(parsed.name)
  if (parsed.kind === 'skill') return selection.skills.has(parsed.name)
  if (parsed.runtimeToolName !== undefined) return selection.mcpTools.has(parsed.runtimeToolName)
  return selection.mcpServers.has(parsed.server)
}

function selectedAllowsTool(toolName, dshAccess, selection) {
  if (selection.tools.has(toolName) || selection.mcpTools.has(toolName)) return true
  if (toolName === 'skill' && dshAccess?.skills !== false && selection.skills.size > 0) return true
  return false
}

/**
 * Whether `toolName` is granted by the Bot's explicit `dshAccess.selected`
 * allowlist. Legacy `allow` patterns never contribute here.
 */
export function matchesDshSelection(toolName, dshAccess) {
  if (typeof toolName !== 'string' || toolName === '') return false
  if (!Array.isArray(dshAccess?.selected)) return false
  return selectedAllowsTool(toolName, dshAccess, selectedSetsOf(dshAccess))
}

function teamDisabledNamesOf(rt, field) {
  const list = rt?.state?.capabilities?.[field]
  if (!Array.isArray(list)) return new Set()
  return new Set(list.filter(name => typeof name === 'string' && name !== ''))
}

/** Raw names of host tools disabled for every Bot by the team. */
export function teamDisabledToolsOf(rt) {
  return teamDisabledNamesOf(rt, 'disabledTools')
}

/** Raw names of host skills disabled for every Bot by the team. */
export function teamDisabledSkillsOf(rt) {
  return teamDisabledNamesOf(rt, 'disabledSkills')
}

/** Raw names of host MCP servers disabled for every Bot by the team. */
export function teamDisabledMcpServersOf(rt) {
  return teamDisabledNamesOf(rt, 'disabledMcpServers')
}

export function matchesToolPattern(toolName, pattern) {
  if (typeof toolName !== 'string' || typeof pattern !== 'string' || pattern === '') return false
  if (pattern.startsWith('mcp:')) {
    const server = pattern.slice(4)
    return server !== '' && toolName.startsWith(`mcp__${server}__`)
  }
  if (pattern.endsWith('*')) return toolName.startsWith(pattern.slice(0, -1))
  if (pattern.startsWith('mcp__') && pattern.endsWith('__')) return toolName.startsWith(pattern)
  if (pattern.endsWith('_')) return toolName.startsWith(pattern)
  return toolName === pattern
}

/**
 * Extract the DSH MCP server name when a `dshAccess.deny` pattern excludes an
 * entire server (`mcp:<s>`, `mcp__<s>__`, or `mcp__<s>__*`).
 */
export function parseMcpExcludeServer(pattern) {
  if (typeof pattern !== 'string' || pattern === '') return undefined
  if (pattern.startsWith('mcp:')) {
    const server = pattern.slice(4).trim()
    return server !== '' && !server.includes('*') ? server : undefined
  }
  if (pattern.startsWith('mcp__')) {
    const rest = pattern.slice(5)
    const sep = rest.indexOf('__')
    if (sep <= 0) return undefined
    const server = rest.slice(0, sep)
    const tail = rest.slice(sep + 2)
    if ((tail === '' || tail === '*') && !server.includes('*')) return server
  }
  return undefined
}

/**
 * Return the set of DSH MCP server names explicitly excluded in `dshAccess.deny`.
 */
export function excludedMcpServersOf(dshAccess) {
  const servers = new Set()
  const deny = Array.isArray(dshAccess?.deny) ? dshAccess.deny : []
  for (const pattern of deny) {
    const server = parseMcpExcludeServer(pattern)
    if (server) servers.add(server)
  }
  return servers
}

/**
 * Extract the Bots-own connector id when a deny rule targets `connector:<id>`.
 */
export function parseConnectorExcludeId(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('connector:')) return undefined
  const id = pattern.slice('connector:'.length).trim()
  return id !== '' ? id : undefined
}

export function parsePluginExcludeId(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('plugin:')) return undefined
  const id = pattern.slice('plugin:'.length).trim()
  return id !== '' ? id : undefined
}

function normalizeOptionalPluginId(pluginId) {
  if (typeof pluginId !== 'string') return ''
  let clean = pluginId.trim()
  if (clean.startsWith('dsh:')) clean = clean.slice(4)
  if (clean.startsWith('@deepseek-ai/')) clean = clean.slice('@deepseek-ai/'.length)
  return clean
}

function inventorySnapshotFromSync(inventory) {
  if (!inventory || typeof inventory !== 'object') return { entries: [], agentPresets: undefined }
  try {
    if (typeof inventory.snapshot === 'function') {
      const snap = inventory.snapshot()
      if (snap && typeof snap.then !== 'function' && Array.isArray(snap.entries)) {
        return {
          entries: snap.entries,
          agentPresets: Array.isArray(snap.agentPresets) ? snap.agentPresets : undefined,
        }
      }
    }
    if (typeof inventory.entries === 'function') {
      const list = inventory.entries()
      if (list && typeof list.then !== 'function' && Array.isArray(list)) {
        return { entries: list, agentPresets: undefined }
      }
    }
    if (Array.isArray(inventory.entries)) return { entries: inventory.entries, agentPresets: undefined }
  } catch { /* ignore opaque inventory */ }
  return { entries: [], agentPresets: undefined }
}

/** Synchronously probe `ctx.pluginInventory` availability. */
export function probeOptionalBPlugins(rt) {
  const inventory = serviceOf(rt?.ctx, 'pluginInventory')
  return {
    hasPluginInventory: inventory !== undefined && inventory !== null,
  }
}

function entryIdTail(id) {
  if (typeof id !== 'string') return ''
  const trimmed = id.trim()
  const idx = trimmed.lastIndexOf(':')
  return idx >= 0 ? trimmed.slice(idx + 1).trim() : trimmed
}

// Cordis FiberState.ACTIVE === 2; pluginInventory.list() projects it to fiberPhase === 'active'.
function isCompositionRowEnabled(row) {
  return row?.enabled === true || row?.fiberPhase === 'active' || row?.fiberState === 2
}

async function mergePresetPluginInventory(ctx, entries, snapAgentPresets) {
  if (entries.length === 0) return entries
  let inventory = Array.isArray(snapAgentPresets) ? snapAgentPresets : undefined
  if (inventory === undefined) {
    const presets = serviceOf(ctx, 'agentPresets')
    if (typeof presets?.compositionInventory !== 'function') return entries
    try {
      inventory = await presets.compositionInventory()
    } catch {
      return entries
    }
  }
  const preset = Array.isArray(inventory)
    ? inventory.find(entry => entry?.id === BOT_AGENT_PRESET)
    : undefined
  if (!preset || preset.broken !== undefined || !Array.isArray(preset.rows)) return entries
  const rootModuleCounts = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const mod = typeof entry.moduleName === 'string' ? entry.moduleName.trim() : ''
    if (mod) rootModuleCounts.set(mod, (rootModuleCounts.get(mod) ?? 0) + 1)
  }
  const presetModuleCounts = new Map()
  const byEntryTail = new Map()
  const byModule = new Map()
  for (const row of preset.rows) {
    if (!row || typeof row !== 'object') continue
    const enabled = isCompositionRowEnabled(row)
    const tail = entryIdTail(row.entryId)
    if (tail && (!byEntryTail.has(tail) || enabled)) byEntryTail.set(tail, row)
    const mod = typeof row.moduleName === 'string' ? row.moduleName.trim() : ''
    if (mod) {
      presetModuleCounts.set(mod, (presetModuleCounts.get(mod) ?? 0) + 1)
      if (!byModule.has(mod) || enabled) byModule.set(mod, row)
    }
  }
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || entry.enabled !== false) return entry
    const tail = entryIdTail(entry.entryId)
    let match
    if (tail && byEntryTail.has(tail)) {
      match = byEntryTail.get(tail)
    } else {
      const mod = typeof entry.moduleName === 'string' ? entry.moduleName.trim() : ''
      if (mod && (rootModuleCounts.get(mod) ?? 0) <= 1 && (presetModuleCounts.get(mod) ?? 0) <= 1) {
        match = byModule.get(mod)
      }
    }
    if (match && isCompositionRowEnabled(match)) {
      return { ...entry, enabled: true, status: `preset:${BOT_AGENT_PRESET}` }
    }
    return entry
  })
}

/** Safely read read-only `ctx.pluginInventory` entries. */
export async function readPluginInventory(rt) {
  const ctx = rt?.ctx
  const inventory = serviceOf(ctx, 'pluginInventory')
  let { entries, agentPresets } = inventorySnapshotFromSync(inventory)
  if (entries.length === 0 && typeof inventory?.list === 'function') {
    try {
      const snap = await inventory.list()
      if (Array.isArray(snap?.entries)) entries = snap.entries
      if (Array.isArray(snap?.agentPresets)) agentPresets = snap.agentPresets
    } catch { /* inventory unavailable */ }
  }
  entries = await mergePresetPluginInventory(ctx, entries, agentPresets)
  return {
    available: inventory !== undefined && inventory !== null,
    entries,
    optionalPlugins: {},
  }
}

/**
 * Bump the prompt-pinner cache epoch for every known session owned by `botIds`
 * so pinned system prompt baselines drop stale MCP / plugin / skill sections.
 */
export function bumpBotSessionEpochs(rt, botIds, reason = 'dsh-access-changed') {
  const bump = rt?.contextRuntime?.bumpEpoch
  if (typeof bump !== 'function') return
  const seen = new Set()
  const ping = (sid) => {
    if (typeof sid !== 'string' || sid === '' || seen.has(sid)) return
    seen.add(sid)
    bump(sid, reason)
  }
  const list = Array.isArray(botIds) ? botIds : [botIds]
  for (const botId of list) {
    if (typeof botId !== 'string' || botId === '') continue
    const bot = botRecordOf(rt, botId)
    ping(rt?.chatOf?.(botId) ?? bot?.sessionId ?? botId)
    for (const room of Object.values(rt?.state?.rooms ?? {})) {
      const sid = room?.sessions?.[botId]
      if (sid) ping(sid)
    }
    const taskOwners = rt?.taskOwners
    if (taskOwners && typeof taskOwners.entries === 'function') {
      for (const [sid, owner] of taskOwners.entries()) {
        if (owner?.botId === botId) ping(sid)
      }
    }
    for (const sid of rt?.liveExternalSessionIds?.(botId) ?? []) {
      ping(sid)
    }
    for (const [sid, agent] of Object.entries(rt?.state?.agents ?? {})) {
      if (agent?.botId === botId) ping(sid)
    }
  }
}

function matchesPatternList(toolName, list) {
  return Array.isArray(list) && list.some(pattern => matchesToolPattern(toolName, pattern))
}

function botRecordOf(rt, botId) {
  if (typeof botId !== 'string' || botId === '') return undefined
  return rt?.botOf?.(botId) ?? own(rt?.state?.bots, botId)
}

function connectorPrefixesFor() {
  return []
}

function conflictReasonFor(toolName) {
  if (toolName === BLOCKING_QUESTION_TOOL) return BLOCKING_QUESTION_REFUSAL
  if (toolName === PLAN_MODE_TOOL) {
    return `Bots cannot use ${PLAN_MODE_TOOL}: DSH plan mode is unavailable in Bot chats. Write your plan directly in your reply or ask the user with ask_user.`
  }
  if (DELEGATION_TOOL_SET.has(toolName)) return DELEGATION_REFUSAL
  if (DSH_IM_TOOL_SET.has(toolName)) {
    return `Tool "${toolName}" is disabled in DK Bots sessions: DSH native IM tools conflict with DK Bots IM routing.`
  }
  if (PERSISTENT_TERMINAL_TOOL_SET.has(toolName)) {
    return `Tool "${toolName}" is disabled in DK Bots sessions: Bots do not use persistent terminals. Use bash or pwsh instead.`
  }
  if (SESSION_HISTORY_TOOL_SET.has(toolName)) {
    return `Tool "${toolName}" is disabled in DK Bots sessions. Use read_own_chat instead.`
  }
  return `Tool "${toolName}" is not available in this Bot session.`
}

function taskDenialReason(toolName) {
  if (toolName === 'plugin_manager') {
    return 'Background tasks cannot manage plugins. Report back to your own chat so it can ask the user.'
  }
  if (
    toolName === 'schedule_create'
    || toolName === 'schedule_edit'
    || toolName === 'group_schedule_create'
    || toolName === 'schedule_script'
  ) {
    return 'Background tasks cannot create or change schedules on a temporary task session. Report back to your own chat so it can manage schedules there.'
  }
  return `Tool "${toolName}" is not available in a background task session.`
}

function isTaskPrefixPreserved(rt, sessionId) {
  const override = rt?.toolScopeForTurn?.(sessionId)
  if (override !== undefined) return override.isTask === true && override.preserveTaskPrefix === true
  return rt?.taskOwners?.get?.(sessionId)?.preservePrefix === true
}

function isTaskBlockedTool(rt, sessionId, resolved, toolName) {
  const override = rt?.toolScopeForTurn?.(sessionId)
  const isTask = override !== undefined
    ? override.isTask === true
    : (resolved?.profile === 'task' || rt?.taskOwners?.has?.(sessionId) === true)
  if (!isTask) return false
  if (toolName === 'cua' || toolName === 'cua_run_code' || toolName === 'dsh-cua') return true
  if (TASK_HIDDEN_GLOBAL_SET.has(toolName) || TASK_HIDDEN_TEAM_SET.has(toolName)) return true
  if (toolName === 'group_schedule_create' || toolName === 'schedule_script') return true
  if (toolName === 'delegate_work' && (resolved?.roomId !== undefined || rt?.taskOwners?.get?.(sessionId)?.roomId !== undefined)) {
    return true
  }
  return false
}

function botOwnsCapabilitySkill(rt, sessionId) {
  if (!rt || typeof sessionId !== 'string' || sessionId === '') return false
  const botId = resolveSession(rt, sessionId).botId
  const bot = botId ? botRecordOf(rt, botId) : undefined
  if (!bot) return false
  const savedItems = rt?.state?.capabilities?.items
  const attached = Array.isArray(bot.capabilities) ? bot.capabilities : []
  // `botCapabilitySkills` is the live mounted list; without it (tests and cold
  // sessions) fall back to the attached capability items.
  if (attached.length > 0) {
    const live0 = rt?.botCapabilitySkills?.(sessionId)
    if (Array.isArray(live0) && live0.length > 0) return true
  }
  // Check attached capability items and live capability skills; never treat
  // an unrelated capability attachment (such as an MCP server) as owning skills.
  const names = new Set()
  for (const name of attached) {
    const item = capabilityEntryOf(savedItems, name)
    if (item?.kind === 'skill') names.add(item.name)
  }
  // A live Bot-owned capability skill with an approved grant keeps the skill
  // tool callable even when host skills are off or not selected.
  // Determine ownership before any grant check: a mounted/attached capability
  // skill makes the skill tool a Bot-owned tool (the skill content itself is
  // still decided per name by botCapabilitySkillDecision).
  const liveSkills = rt?.botCapabilitySkills?.(sessionId)
  if (Array.isArray(liveSkills) && liveSkills.length > 0) return true
  // A sibling session of the same Bot (e.g. a task) may hold the live capability
  // skill list; resolve the Bot's chat session too so ownership is stable.
  const chatSession = typeof rt?.chatOf === 'function' ? rt.chatOf(botId) : undefined
  if (typeof chatSession === 'string' && chatSession !== sessionId) {
    const chatSkills = rt?.botCapabilitySkills?.(chatSession)
    if (Array.isArray(chatSkills) && chatSkills.length > 0) return true
  }
  return names.size > 0
}

function isBotOwnedToolName(rt, sessionId, toolName) {
  if (toolName === 'group_relay') return true
  // Never fall through to rt.teamTools for `skill`: bot-skills.js always registers
  // a filtered `skill` wrapper in rt.teamTools, so ownership must depend only on
  // whether the Bot actually owns capability skills.
  if (toolName === 'skill') return botOwnsCapabilitySkill(rt, sessionId)
  if (WORKSPACE_TOOLS.has(toolName)) return false
  if (rt?.hasBotCapabilityTool?.(sessionId, toolName) === true) return true
  if (Array.isArray(rt?.teamTools) && rt.teamTools.some(def => def?.name === toolName)) return true
  return false
}

export function isHardConflictTool(rt, sessionId, toolName) {
  return (
    HARD_CONFLICT_TOOLS.has(toolName)
    || isSubagentConflict(toolName)
  )
}

export function isUnownedConflictTool(rt, sessionId, toolName, held) {
  if (!UNOWNED_CONFLICT_TOOLS.has(toolName)) return false
  return !isBotOwnedToolName(rt, sessionId, toolName, held)
}

export function isAllowlistIsolation() { return true }

export function isBotConnectorDisabled() {
  return false
}

export function matchesDshDeny(rt, toolName, dshAccess, { isBotConnector = false, isOwnedTool = false } = {}) {
  // Work tools are revocable, just like read-only business tools.
  if (
    !isOwnedTool
    && typeof toolName === 'string'
    && teamDisabledToolsOf(rt).has(toolName)
  ) {
    return true
  }
  // Team-disabled host MCP servers: every tool of the server is denied,
  // including tools registered after the server was disabled. Bot connectors
  // and Bot-owned tools are not host MCP servers and stay unaffected.
  if (!isOwnedTool && !isBotConnector && typeof toolName === 'string') {
    for (const server of teamDisabledMcpServersOf(rt)) {
      if (toolName.startsWith(`mcp__${server}__`)) return true
    }
  }
  const deny = Array.isArray(dshAccess?.deny) ? dshAccess.deny : []
  for (const pattern of deny) {
    const connId = parseConnectorExcludeId(pattern)
    if (connId) {
      if (
        isBotConnectorTool(rt, toolName, { server: connId })
        || (connId === 'mail' && typeof toolName === 'string' && toolName.startsWith('mail_'))
        || (connId === 'x' && typeof toolName === 'string' && (toolName.startsWith('x_') || toolName === 'x_post'))
        || (isOwnedTool && typeof toolName === 'string' && toolName.startsWith(`mcp__${connId}__`))
      ) {
        return true
      }
      continue
    }
    const pluginId = parsePluginExcludeId(pattern)
    if (pluginId) {
      continue
    }
    const mcpServer = parseMcpExcludeServer(pattern)
    if (mcpServer && isBotConnector) continue
    if (matchesToolPattern(toolName, pattern)) return true
  }
  return false
}

export function classifyToolBucket(rt, sessionId, toolName, { resolved = resolveSession(rt, sessionId), held, dshAccess, toolDef } = {}) {
  if (typeof toolName !== 'string' || toolName === '') return 'dsh-optional'
  if (isHardConflictTool(rt, sessionId, toolName, resolved)) {
    return 'conflict'
  }
  if (WORKSPACE_TOOLS.has(toolName)) return 'workspace'

  const isBotConn = isBotConnectorTool(rt, toolName, { toolDef })
  const owned = isBotConn || isBotOwnedToolName(rt, sessionId, toolName, held)

  const botId = resolved?.botId
  const access = dshAccess ?? effectiveDshAccess(rt, botRecordOf(rt, botId))
  const ownSkills = toolName === 'skill' && hasBotOwnSkills(rt, sessionId, { resolved }) && (!held || held.added?.has('skill'))
  const skillsBlocked = access.skills === false && toolName === 'skill' && !ownSkills
  if (
    skillsBlocked
    || matchesDshDeny(rt, toolName, access, { isBotConnector: isBotConn, isOwnedTool: owned })
    || (botId && isBotConnectorDisabled(rt, botId, toolName, { isOwnedTool: owned, toolDef }))
  ) {
    return 'dsh-restricted'
  }
  if (owned || ownSkills) return 'bot-owned'
  if (UNOWNED_CONFLICT_TOOLS.has(toolName)) return 'conflict'
  if (UNOWNED_RESTRICTED_GLOBAL_TOOLS.has(toolName)) {
    return 'dsh-restricted'
  }
  return 'dsh-optional'
}

function denyResult(bucket, reason) {
  return { allow: false, reason, bucket }
}

function allowResult(bucket) {
  return { allow: true, reason: undefined, bucket }
}

function isHiddenBySessionRole(rt, sessionId, resolved, toolName, opts = {}) {
  if (toolName === 'private_worker' && (resolved?.kind !== 'chat' || !resolved.botId || rt.chatOf?.(resolved.botId) !== sessionId)) return true
  const hidden = opts.hiddenSessionTools ?? rt?.hiddenSessionTools?.(sessionId)
  if (hidden?.has?.(toolName)) return true
  const preserveTask = opts.honorTaskPrefixSchema === true && isTaskPrefixPreserved(rt, sessionId)
  if (!preserveTask && resolved?.profile === 'task' && (TASK_HIDDEN_TEAM_SET.has(toolName) || TASK_HIDDEN_GLOBAL_SET.has(toolName))) {
    return true
  }
  if (resolved?.kind !== 'group' && toolName === VAULT_SHELL_TOOL) return true
  return false
}

/**
 * Evaluate whether `sessionId` is allowed to see/invoke `toolName`.
 * Returns `{ allow, reason, bucket }`.
 */
export function evaluateTool(rt, sessionId, toolName, opts = {}) {
  const resolved = opts.resolved ?? resolveSession(rt, sessionId)
  const isRelay = opts.isRelay === true || resolved.profile === 'relay'

  if (resolved.kind === 'none' && !isRelay) {
    return allowResult('dsh-optional')
  }
  if (typeof toolName !== 'string' || toolName === '') {
    return denyResult('dsh-optional', 'Tool name is missing.')
  }

  const held = opts.held
  const botId = resolved.botId
  const bot = botId !== undefined ? botRecordOf(rt, botId) : undefined
  const dshAccess = opts.dshAccess ?? effectiveDshAccess(rt, bot, Array.isArray(opts.toolDefs) ? { toolDefs: opts.toolDefs } : undefined)
  const explicitSelection = Array.isArray(dshAccess.selected)
  const selection = opts.selection ?? (explicitSelection ? selectedSetsOf(dshAccess) : undefined)
  const isBotConn = isBotConnectorTool(rt, toolName, { toolDef: opts.toolDef })
  const isOwned = isBotConn || isBotOwnedToolName(rt, sessionId, toolName, held)
  const ownSkills = toolName === 'skill' && hasBotOwnSkills(rt, sessionId, { resolved }) && (!held || held.added?.has('skill'))
  const bucket = classifyToolBucket(rt, sessionId, toolName, { resolved, held, dshAccess, toolDef: opts.toolDef })

  // 1. Hard-conflict blacklist: NEVER allowed even for `standard` or `dshAccess.allow`.
  if (bucket === 'conflict') {
    return denyResult('conflict', conflictReasonFor(toolName))
  }

  // The PTC root is transport, not an independently grantable execution tool.
  // Its nested calls still traverse this policy. Never infer it from a name.
  if (toolName === 'run_code') {
    if (opts.isScriptPolicy === true) {
      return matchesDshDeny(rt, toolName, dshAccess)
        ? denyResult('workspace', `Tool "${toolName}" is denied for this Bot by dshAccess policy.`)
        : allowResult('workspace')
    }
    const agent = held?.agent ?? opts.agent
    let ptc = false
    try {
      const tools = serviceOf(rt?.ctx, 'tools')
      const root = agent && tools?.getAll?.(agent)
      const hasNonContainerRunCode = typeof tools?.getRegistration === 'function'
        ? tools.getRegistration('run_code', agent) !== undefined
        : (typeof tools?.registrations?.getAll === 'function'
            && tools.registrations.getAll(agent).some(def => def.name === 'run_code'))
      ptc = isPtcContainerOnly(root)
        && (typeof tools?.getRegistration === 'function' || typeof tools?.registrations?.getAll === 'function')
        && !hasNonContainerRunCode
        && (!opts.definition || root[0] === opts.definition)
    } catch { /* no independently verifiable root */ }
    return ptc && held?.isolated === true && !held.foreign?.has(toolName)
      && (!isRelay || held.added?.has('group_relay')) && !matchesDshDeny(rt, toolName, dshAccess)
      ? allowResult('workspace') : denyResult('workspace', 'Only the scoped DSH program transport is available.')
  }
  if (isRelay) {
    if (toolName !== 'group_relay') {
      return denyResult(bucket, `Tool "${toolName}" is not available in a group relay session.`)
    }
    if (held !== undefined && held.added?.has('group_relay') !== true) {
      return denyResult('bot-owned', 'Tool "group_relay" is not available in this group relay session.')
    }
    if (held === undefined && opts.requireScoped === true) {
      return denyResult('bot-owned', 'Tool "group_relay" is not available in this group relay session.')
    }
    return allowResult('bot-owned')
  }

  // 2. Singleton Chief coordinator surface: hide and refuse heavy execution,
  // shell, file mutation, and browser/device tools across all session kinds
  // (including task prefix-preserving schema checks).
  if (isChiefBot(rt, botId) && isChiefBlockedTool(toolName)) {
    return denyResult(bucket, chiefBlockedReason(toolName))
  }

  // 3. Explicit/legacy per-Bot & profile denials (cannot be bypassed by held.added or dshAccess.allow).
  if (isTaskBlockedTool(rt, sessionId, resolved, toolName)) {
    // Allow forked/prefix-preserving task schemas only when explicitly requested for schema inspection,
    // never when guarding execution or default policy checks.
    const preserveTaskPrefix = opts.honorTaskPrefixSchema === true && isTaskPrefixPreserved(rt, sessionId)
    if (!preserveTaskPrefix) {
      return denyResult(bucket, taskDenialReason(toolName))
    }
  }
  const unavailable = () => denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
  if (isHiddenBySessionRole(rt, sessionId, resolved, toolName, opts)) return unavailable()
  if (held?.foreign?.has(toolName)) return unavailable()
  if (toolName === 'group_relay') return denyResult(bucket, 'Tool "group_relay" is only available in group relay sessions.')
  if (rt?.botExtensionDecision?.(sessionId, toolName) === false) return unavailable()
  if (dshAccess.skills === false && toolName === 'skill' && !isBotOwnedToolName(rt, sessionId, toolName, held)) return denyResult(bucket, 'Skills are disabled for this Bot by dshAccess settings.')
  if (matchesDshDeny(rt, toolName, dshAccess, { isBotConnector: isBotConn, isOwnedTool: isOwned })) return denyResult(bucket, `Tool "${toolName}" is denied for this Bot by dshAccess policy.`)
  if (isOwned || ownSkills) return allowResult('bot-owned')
  if (held && !held.isolated) return unavailable()
  if (opts.requireScoped === true && !held) return unavailable()
  if (!bot) return unavailable()
  if (toolName.startsWith('schedule_')) {
    if (opts.allowHostScheduleFallback === true && !matchesDshDeny(rt, toolName, dshAccess)) {
      return allowResult(bucket)
    }
    return unavailable()
  }
  if (toolName === 'skill' && held) {
    if (dshAccess.skills !== false && (selectedAllowsTool('skill', dshAccess, selection) || isChiefBot(rt, botId))) {
      return allowResult('dsh-optional')
    }
    return unavailable()
  }
  if (toolName === 'skill' && isChiefBot(rt, botId) && dshAccess.skills !== false) {
    return allowResult('dsh-optional')
  }
  if (opts.toolDef !== undefined && !selectedAllowsTool(toolName, dshAccess, selection) && !held?.added?.has(toolName)) return unavailable()
  if (selectedAllowsTool(toolName, dshAccess, selection)) return allowResult(bucket)
  return unavailable()
}

/** Only inherited definitions go into restrict({allow}); the skill loader,
 * private scheduler, job wrappers and Bot-owned tools are mounted separately. */
export function allowedInheritedTools(entries, relay, { rt, sessionId } = {}) {
  if (relay || !rt || !sessionId) return []
  const resolved = resolveSession(rt, sessionId)
  if (!resolved.botId) return []
  const list = Array.isArray(entries) ? entries : []
  const access = effectiveDshAccess(rt, botRecordOf(rt, resolved.botId), { toolDefs: list })
  const selected = Array.isArray(access.selected) ? selectedSetsOf(access) : undefined
  const out = new Set()
  for (const tool of list) {
    const name = tool?.name
    if (!name || name === 'skill' || name === 'run_code' || !selectedAllowsTool(name, access, selected)) continue
    if (isBotOwnedToolName(rt, sessionId, name) || isBotConnectorTool(rt, name, { toolDef: tool })) continue
    if (evaluateTool(rt, sessionId, name, { resolved, toolDef: tool, dshAccess: access, selection: selected }).allow) out.add(name)
  }
  return [...out]
}

/**
 * Evaluate whether `sectionName` should appear in the assembled system prompt for `sessionId`.
 */
export function evaluatePromptSection(rt, sessionId, sectionName, opts = {}) {
  const resolved = opts.resolved ?? resolveSession(rt, sessionId)
  if (resolved.kind === 'none') return true
  if (typeof sectionName !== 'string' || sectionName === '') return true

  const bot = resolved.botId !== undefined ? botRecordOf(rt, resolved.botId) : undefined
  const dshAccess = effectiveDshAccess(rt, bot)
  const explicitSelection = Array.isArray(dshAccess.selected)
  const selection = explicitSelection ? selectedSetsOf(dshAccess) : undefined
  const hasSelectedSkills = explicitSelection && dshAccess.skills !== false && selection.skills.size > 0

  if (HIDDEN_SECTIONS.has(sectionName)) return false

  const explicitSkillDenied = matchesDshDeny(rt, 'skill', dshAccess, { isBotConnector: false, isOwnedTool: true })
  const globalSkillDenied = matchesDshDeny(rt, 'skill', dshAccess, { isBotConnector: false, isOwnedTool: false })

  if (
    explicitSkillDenied
    && (sectionName === 'skills' || sectionName === 'skill-catalog' || sectionName === 'bot-skills' || sectionName === 'tool:skill')
  ) {
    return false
  }

  if (dshAccess.skills === false || globalSkillDenied) {
    if (sectionName === 'skills' || sectionName === 'skill-catalog') return false
    if (
      (sectionName === 'bot-skills' || sectionName === 'tool:skill')
      && !hasBotOwnSkills(rt, sessionId, { resolved })
    ) {
      return false
    }
  }
  if (explicitSelection) {
    // Never expose the full inherited host skill listing in explicit mode;
    // the filtered Bot skills section lists only selected skills.
    if (sectionName === 'skills' || sectionName === 'skill-catalog') return false
    if (
      sectionName === 'bot-skills'
      && !hasSelectedSkills
      && !(isChiefBot(rt, resolved.botId) && typeof serviceOf(rt?.ctx, 'skills')?.list === 'function')
      && !hasBotOwnSkills(rt, sessionId, { resolved })
    ) {
      return false
    }
  }
  if (resolved.profile === 'relay' && sectionName === 'bot-skills') return false

  const mcpMatch = /^mcp:([^:]+?)(:tools)?$/.exec(sectionName)
  if (mcpMatch) {
    const server = mcpMatch[1]
    const isToolsSection = Boolean(mcpMatch[2])
    if (resolved.profile === 'relay') return false
    if (excludedMcpServersOf(dshAccess).has(server)) return false
    if (teamDisabledMcpServersOf(rt).has(server)) return false
    if (isToolsSection && matchesDshDeny(rt, `mcp__${server}__load_tools`, dshAccess, { isBotConnector: false })) {
      return false
    }
    if (![...selection.mcpTools].some(name => name.startsWith(`mcp__${server}__`) && !matchesDshDeny(rt, name, dshAccess))) return false
  }

  if (sectionName.startsWith('tool:')) {
    const toolName = sectionName.slice(5)
    return evaluateTool(rt, sessionId, toolName, {
      ...opts,
      resolved,
      honorTaskPrefixSchema: true,
    }).allow
  }

  return true
}

function isBotChatFallback(rt, sessionId) {
  const bots = rt?.state?.bots
  if (!bots || typeof bots !== 'object') return false
  const hasChatOf = typeof rt?.chatOf === 'function'
  return Object.values(bots).some(bot => bot && (hasChatOf ? rt.chatOf(bot.id) : (bot.sessionId ?? bot.id)) === sessionId)
}

function isRoomChatFallback(rt, sessionId) {
  if (rt?.roomOf?.(sessionId) !== undefined) return true
  const rooms = rt?.state?.rooms
  if (!rooms || typeof rooms !== 'object') return false
  const hasSessionOfRoom = typeof rt?.sessionOfRoom === 'function'
  return Object.values(rooms).some(room => room && (hasSessionOfRoom ? rt.sessionOfRoom(room) : (room.sessionId ?? room.id)) === sessionId)
}

/**
 * Evaluate whether DSH slash command `commandName` may execute in `sessionId`.
 * Preserves Phase 2 default blocking for Bot chats and group relay chats, ready
 * for Phase 3b's `conflictOnly` flip.
 */
export function evaluateCommand(rt, sessionId, commandName, opts = {}) {
  const resolved = opts.resolved ?? resolveSession(rt, sessionId)
  const isGroup = resolved.kind === 'relay' || (resolved.kind === 'alias' && resolved.roomId !== undefined) || isRoomChatFallback(rt, sessionId)
  const isBotChat = resolved.kind === 'chat' || resolved.kind === 'task' || isBotChatFallback(rt, sessionId)

  if (!isGroup && !isBotChat) {
    return { allow: true, reason: undefined }
  }

  const name = typeof commandName === 'string' ? commandName.replace(/^\//, '').trim() : ''
  const conflictOnly = opts.conflictOnly ?? COMMAND_CONFLICT_ONLY
  if (conflictOnly && !isGroup && !CONFLICT_COMMANDS.has(name) && !name.startsWith('subagent')) {
    return { allow: true, reason: undefined }
  }

  const where = isGroup ? 'a group chat' : "a Bot's chat"
  const goal = name === 'goal' && isGroup ? ' Use the group Goal in the group details panel instead.' : ''
  return {
    allow: false,
    reason: `The DSH /${name} command does not run in ${where}.${goal}`,
  }
}

function attachmentModeMap(bot, savedItems) {
  const modes = new Map()
  for (const name of Array.isArray(bot?.capabilities) ? bot.capabilities : []) {
    if (typeof name !== 'string' || name === '') continue
    const item = capabilityEntryOf(savedItems, name)
    if (!item || item.kind === 'pack') continue
    modes.set(name, 'always')
  }
  return modes
}

function buildEquipment(rt, bot, { isMain, dshAccess, dshMcpServers, dshMcpServerTools, pluginInventory, dshSkills }) {
  const savedItems = rt?.state?.capabilities?.items ?? {}
  const modeByName = attachmentModeMap(bot, savedItems)
  const selection = selectedSetsOf(dshAccess)
  const teamDisabledSkills = teamDisabledSkillsOf(rt)
  const dshSkillsInherited = true
  const explicitSkillDeny = matchesDshDeny(rt, 'skill', dshAccess, { isBotConnector: false, isOwnedTool: true })
  const globalSkillDeny = matchesDshDeny(rt, 'skill', dshAccess, { isBotConnector: false, isOwnedTool: false })

  const ownedSkillNames = new Set()
  const skills = []

  const builtinSkillItems = Object.values(BUILTIN_CAPABILITIES)
    .filter(item => item?.kind === 'skill' && !Object.hasOwn(savedItems, item.name))
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const item of builtinSkillItems) {
    ownedSkillNames.add(item.name)
    const mode = modeByName.get(item.name) ?? 'off'
    if (mode === 'off') {
      skills.push({ id: item.name, name: item.name, source: 'builtin', mode: 'off', effective: false })
    } else if (explicitSkillDeny) {
      skills.push({ id: item.name, name: item.name, source: 'builtin', mode, effective: false, blockedReason: 'skill tool is denied by dshAccess.deny' })
    } else {
      skills.push({ id: item.name, name: item.name, source: 'builtin', mode: 'always', effective: true })
    }
  }

  const customSkillItems = Object.values(savedItems)
    .filter(item => item?.kind === 'skill' && typeof item.name === 'string' && item.name !== '')
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const item of customSkillItems) {
    ownedSkillNames.add(item.name)
    const mode = modeByName.get(item.name) ?? 'off'
    if (mode === 'off') {
      skills.push({ id: item.name, name: item.name, source: 'custom', mode: 'off', effective: false })
    } else if (explicitSkillDeny) {
      skills.push({ id: item.name, name: item.name, source: 'custom', mode, effective: false, blockedReason: 'skill tool is denied by dshAccess.deny' })
    } else {
      skills.push({ id: item.name, name: item.name, source: 'custom', mode: 'always', effective: true })
    }
  }

  let dshSkillBlockedReason
  if (globalSkillDeny) {
    dshSkillBlockedReason = 'skill tool is denied by dshAccess.deny'
  }

  const seenDshSkills = new Set()
  const globalSkills = Array.isArray(dshSkills) ? dshSkills : []
  const sortedGlobalSkills = globalSkills
    .filter(entry => entry?.invocation?.modelInvocable !== false && typeof entry?.name === 'string' && entry.name.trim() !== '')
    .map(entry => entry.name.trim())
    .sort((a, b) => a.localeCompare(b))
  for (const name of sortedGlobalSkills) {
    if (seenDshSkills.has(name)) continue
    seenDshSkills.add(name)
    let blockedReason = dshSkillBlockedReason
    if (globalSkillDeny) {
      blockedReason = 'skill tool is denied by dshAccess.deny'
    } else if (teamDisabledSkills.has(name)) {
      blockedReason = 'Skill is disabled by the team'
    } else if (isMain) {
      blockedReason = undefined
    } else {
      blockedReason = selection.skills.has(name) ? undefined : 'Skill is not selected for this Bot'
    }
    skills.push({
      id: ownedSkillNames.has(name) ? `dsh:${name}` : name,
      name,
      source: 'dsh',
      mode: blockedReason ? 'off' : 'always',
      effective: blockedReason === undefined,
      ...(blockedReason ? { blockedReason } : {}),
    })
  }

  const excludedServers = excludedMcpServersOf(dshAccess)
  const deniedPluginIds = new Set(
    (Array.isArray(dshAccess.deny) ? dshAccess.deny : [])
      .map(parsePluginExcludeId)
      .filter(Boolean)
      .map(normalizeOptionalPluginId),
  )

  const tools = []
  const resolvedMcpServerTools = dshMcpServerTools instanceof Map
    ? dshMcpServerTools
    : (dshMcpServers === undefined ? listDshMcpServerTools(rt) : undefined)
  const mcpServers = Array.isArray(dshMcpServers)
    ? dshMcpServers
    : [...(resolvedMcpServerTools?.keys?.() ?? [])].sort()
  for (const server of mcpServers) {
    if (typeof server !== 'string' || server === '') continue
    const actualTools = resolvedMcpServerTools?.get?.(server)
    const hasSelectedServerTool = [...selection.mcpTools].some(toolName => toolName.startsWith(`mcp__${server}__`))
    let enabled
    if (Array.isArray(actualTools) && actualTools.length > 0) {
      enabled = actualTools.some(toolName => (
        !matchesDshDeny(rt, toolName, dshAccess, { isBotConnector: false })
        && selection.mcpTools.has(toolName)
      ))
    } else {
      const denied = excludedServers.has(server) || teamDisabledMcpServersOf(rt).has(server)
      enabled = !denied && hasSelectedServerTool
    }
    tools.push({ id: `mcp:${server}`, name: server, kind: 'mcp', source: 'dsh', enabled })
  }

  const resolvedInventory = pluginInventory !== undefined
    ? sanitizePluginInventory(pluginInventory)
    : syncPluginInventory(rt)
  const seenPluginKeys = new Set()
  const isPluginEnabledForBot = (entry, normEntry, normMod) => {
    if (entry.enabled === false) return false
    if (deniedPluginIds.has(normEntry) || deniedPluginIds.has(normMod)) return false
    return true
  }
  for (const entry of resolvedInventory.entries) {
    const pluginId = entry.entryId ?? entry.moduleName ?? entry.name
    if (!pluginId) continue
    const label = entry.label ?? entry.name ?? entry.entryId ?? entry.moduleName
    const normEntry = normalizeOptionalPluginId(entry.entryId ?? '')
    const normMod = normalizeOptionalPluginId(entry.moduleName ?? '')
    if (normEntry) seenPluginKeys.add(normEntry)
    if (normMod) seenPluginKeys.add(normMod)
    tools.push({
      id: `plugin:${pluginId}`,
      name: label,
      kind: 'plugin',
      source: 'dsh',
      enabled: isPluginEnabledForBot(entry, normEntry, normMod),
    })
  }
  for (const [pluginId, mounted] of Object.entries(resolvedInventory.optionalPlugins ?? {})) {
    if (mounted !== true) continue
    const canonical = normalizeOptionalPluginId(pluginId)
    if (seenPluginKeys.has(canonical)) continue
    seenPluginKeys.add(canonical)
    tools.push({
      id: `plugin:${pluginId}`,
      name: pluginId,
      kind: 'plugin',
      source: 'dsh',
      enabled: isPluginEnabledForBot({ enabled: true }, canonical, canonical),
    })
  }

  const customMcpItems = Object.values(savedItems)
    .filter(item => item?.kind === 'mcp' && typeof item.name === 'string' && item.name !== '')
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const item of customMcpItems) {
    const transport = item.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    const approved = transport === 'streamable-http' ? true : item.approved === true
    const enabled = modeByName.has(item.name)
    tools.push({
      id: item.name,
      name: item.name,
      kind: 'mcp',
      source: 'custom',
      enabled,
      approved,
      transport,
    })
  }

  return {
    governanceTools: isMain
      ? [...MAIN_GOVERNANCE_TOOLS]
      : [
          ...NORMAL_GOVERNANCE_TOOLS,
          ...(hasOwnExternalGovernance(rt, bot) ? ENTRY_EXTERNAL_GOVERNANCE_TOOLS : []),
        ],
    hardConflictTools: [...HARD_CONFLICT_TOOLS].sort(),
    dshSkillsInherited,
    skills,
    tools,
  }
}

function syncPluginInventory(rt) {
  const ctx = rt?.ctx
  const inventory = serviceOf(ctx, 'pluginInventory')
  const { entries } = inventorySnapshotFromSync(inventory)
  return sanitizePluginInventory({
    available: inventory !== undefined && inventory !== null,
    entries,
    optionalPlugins: {},
  })
}

export async function readDshGlobalSkills(rt) {
  const skillsSvc = serviceOf(rt?.ctx, 'skills')
  if (typeof skillsSvc?.list !== 'function') return []
  try {
    const list = await skillsSvc.list()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * Describe a Bot's identity and effective access policy configuration.
 */
export function describeBot(rt, botId, opts = {}) {
  const bot = botRecordOf(rt, botId)
  if (!bot) return undefined
  const id = typeof bot.id === 'string' && bot.id !== '' ? bot.id : botId
  const botType = resolveBotType(rt, bot)
  const profile = 'standard'
  const isMain = rt?.isMain?.(id) === true
  const raw = normalizeDshAccess(bot.dshAccess)
  const dshAccess = { ...raw, mode: 'restrict', selected: raw.selected ?? [], allow: [] }
  return {
    botId: id,
    botType,
    profile,
    isMain,
    dshAccess,
    dshAccessRevision: bot.dshAccessRevision ?? 0,
    pendingLegacyIds: [],
    globalToolIds: globalToolIds(rt),
    connectorOff: connectorPrefixesFor(rt, id),
    pluginDenied: {
      prefixes: [],
      exact: [],
      scopedDenied: [],
    },
    computerLevel: bot.computer?.level ?? 'off',
    inheritStandardDshTools: INHERIT_STANDARD_DSH_TOOLS,
    equipment: buildEquipment(rt, bot, {
      isMain,
      dshAccess: effectiveDshAccess(rt, bot),
      dshMcpServers: opts.dshMcpServers,
      dshMcpServerTools: opts.dshMcpServerTools,
      pluginInventory: opts.pluginInventory,
      dshSkills: opts.dshSkills,
    }),
  }
}

export function createBotAccessPolicy(rt, defaults = {}) {
  return {
    evaluateTool: (sessionId, toolName, opts) => evaluateTool(rt, sessionId, toolName, { ...defaults, ...opts }),
    evaluatePromptSection: (sessionId, sectionName, opts) => evaluatePromptSection(rt, sessionId, sectionName, { ...defaults, ...opts }),
    evaluateCommand: (sessionId, commandName, opts) => evaluateCommand(rt, sessionId, commandName, { ...defaults, ...opts }),
    describeBot: botId => describeBot(rt, botId),
    probeOptionalBPlugins: () => probeOptionalBPlugins(rt),
    readPluginInventory: () => readPluginInventory(rt),
    normalizeDshAccess,
  }
}

export function sanitizeInlineText(value, maxLen = 160) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return undefined
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function extractLocalizedTitle(meta) {
  if (!meta || typeof meta !== 'object') return undefined
  const title = meta.title
  if (typeof title === 'string') return sanitizeInlineText(title)
  if (title && typeof title === 'object' && !Array.isArray(title)) {
    const en = sanitizeInlineText(title.en)
    if (en) return en
    for (const candidate of Object.values(title)) {
      const cleaned = sanitizeInlineText(candidate)
      if (cleaned) return cleaned
    }
  }
  return undefined
}

function sanitizePluginEntry(entry) {
  if (!entry || typeof entry !== 'object') return undefined
  const entryId = sanitizeInlineText(entry.entryId)
  const moduleName = sanitizeInlineText(entry.moduleName)
  const name = sanitizeInlineText(entry.name)
  const label = sanitizeInlineText(entry.label) ?? extractLocalizedTitle(entry.meta)
  const status = sanitizeInlineText(entry.status) ?? sanitizeInlineText(entry.fiberPhase)
  if (!entryId && !moduleName && !name && !label) return undefined
  return {
    ...(entryId ? { entryId } : {}),
    ...(moduleName ? { moduleName } : {}),
    ...(name ? { name } : {}),
    ...(label ? { label } : {}),
    enabled: entry.enabled !== false,
    ...(status ? { status } : {}),
  }
}

function sanitizePluginInventory(inventory) {
  const entries = Array.isArray(inventory?.entries)
    ? inventory.entries.map(sanitizePluginEntry).filter(Boolean)
    : []
  const optionalPlugins = {}
  for (const [id, enabled] of Object.entries(inventory?.optionalPlugins ?? {})) {
    optionalPlugins[id] = enabled === true
  }
  return {
    available: inventory?.available === true,
    entries,
    optionalPlugins,
  }
}

function isPtcContainerOnly(listed) {
  return Array.isArray(listed)
    && listed.length === 1
    && listed[0] !== null
    && typeof listed[0] === 'object'
    && listed[0].name === 'run_code'
}

export function readHostToolDefs(rt, scope) {
  const tools = serviceOf(rt?.ctx, 'tools')
  if (!tools) return []
  const readFrom = (target) => {
    if (!target || typeof target.getAll !== 'function') return undefined
    for (const attempt of scope === undefined ? [() => target.getAll(), () => target.getAll(undefined)] : [() => target.getAll(scope)]) {
      try {
        const listed = attempt()
        if (Array.isArray(listed)) return listed
      } catch { /* try the explicit-argument form once */ }
    }
    return undefined
  }
  const direct = readFrom(tools)
  const base = direct !== undefined && !isPtcContainerOnly(direct)
    ? direct
    : (readFrom(tools.registrations) ?? direct ?? [])
  if (scope === undefined) return base
  return readScopedIncludedToolDefs(tools, scope, base)
}

const BOT_IDENTITY_SECTION = 'bot-identity'

// The preset already includes inherited host entries with shadowing and restrictions
// applied. Never union it with the root or read a Bot's already-filtered scope.
export async function readBotToolDefs(rt) {
  const presets = serviceOf(rt?.ctx, 'agentPresets')
  if (!presets) return readHostToolDefs(rt)
  if (typeof presets.list === 'function') {
    let listed
    try {
      listed = await presets.list()
    } catch {
      return []
    }
    const row = Array.isArray(listed) ? listed.find(entry => entry?.id === BOT_AGENT_PRESET) : undefined
    if (!row || row.broken !== undefined) return []
  }
  if (typeof presets.acquireScope !== 'function') return readHostToolDefs(rt)
  let lease
  try {
    lease = await presets.acquireScope(BOT_AGENT_PRESET)
    if (!lease?.key) return []
    const prompt = rt?.installed ? serviceOf(rt?.ctx, 'systemPrompt') : undefined
    if (typeof prompt?.assemble === 'function') {
      const assembly = await prompt.assemble({ scope: lease.key })
      if (!(assembly?.sections ?? []).some(section => section?.name === BOT_IDENTITY_SECTION)) return []
    }
    return readHostToolDefs(rt, lease.key)
  } catch {
    // Do not substitute an unrestricted root while Standard is activating.
    return []
  } finally {
    try { await lease?.[Symbol.asyncDispose]?.() } catch (error) {
      rt.warn?.('ds-bot: releasing the tool discovery scope failed: %s', error)
    }
  }
}

function listDshMcpServerTools(rt, defs = readHostToolDefs(rt)) {
  const byServer = new Map()
  for (const def of defs) {
    if (typeof def?.name !== 'string') continue
    const server = parseMcpToolServer(def.name)
    if (!server) continue
    if (isBotConnectorTool(rt, def.name, { server, toolDef: def })) continue
    let list = byServer.get(server)
    if (!list) {
      list = []
      byServer.set(server, list)
    }
    if (!list.includes(def.name)) list.push(def.name)
  }
  return byServer
}

function listDshAssignableTools(rt, dshAccess, defs, { isChief = false } = {}) {
  const teamToolNames = new Set(
    (Array.isArray(rt?.teamTools) ? rt.teamTools : [])
      .map(def => def?.name)
      .filter(name => typeof name === 'string' && name !== ''),
  )
  const found = new Map()
  for (const def of defs) {
    const name = def?.name
    if (typeof name !== 'string' || name === '') continue
    if (parseMcpToolServer(name)) continue
    if (name === 'skill' || teamToolNames.has(name) || isBotConnectorTool(rt, name, { toolDef: def })) continue
    if (HARD_CONFLICT_TOOLS.has(name) || UNOWNED_CONFLICT_TOOLS.has(name) || isSubagentConflict(name)) continue
    if (name === 'run_code' || name.startsWith('schedule_')) continue
    if (!found.has(name)) found.set(name, sanitizeInlineText(def.description, 160))
  }
  const disabledTools = teamDisabledToolsOf(rt)
  const explicitSelection = Array.isArray(dshAccess?.selected)
  const selection = explicitSelection ? selectedSetsOf(dshAccess) : undefined
  const allowList = Array.isArray(dshAccess?.allow) ? dshAccess.allow : []
  const denyList = Array.isArray(dshAccess?.deny) ? dshAccess.deny : []
  return [...found.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const description = found.get(name)
      let blockedReason
      if (isChief && isChiefBlockedTool(name)) {
        blockedReason = 'blocked for Chief coordinator'
      } else if (disabledTools.has(name)) {
        blockedReason = 'disabled by team'
      } else if (matchesPatternList(name, denyList)) {
        blockedReason = 'denied by dshAccess.deny'
      } else if (explicitSelection) {
        if (!selection.tools.has(name)) blockedReason = 'not selected'
      } else if (dshAccess?.mode === 'restrict') {
        if (!matchesPatternList(name, allowList)) blockedReason = 'not in dshAccess.allow'
      } else if (UNOWNED_RESTRICTED_GLOBAL_TOOLS.has(name) && !matchesPatternList(name, allowList)) {
        blockedReason = 'restricted by default'
      }
      return {
        id: `${TOOL_SELECTION_PREFIX}${name}`,
        name,
        ...(description ? { description } : {}),
        enabled: blockedReason === undefined,
        ...(blockedReason ? { blockedReason } : {}),
      }
    })
}

export function listDshMcpServers(rt) {
  return [...listDshMcpServerTools(rt).keys()].sort()
}

/**
 * Read-only, sanitized DSH capability metadata + effective Bot access view
 * shared by the `describe-bot` UI route and the Bot-facing `list_capabilities` tool.
 */
export async function inspectBotDshCapabilities(rt, botId) {
  if (!botRecordOf(rt, botId)) return undefined
  const [inventory, dshSkills, defs] = await Promise.all([
    readPluginInventory(rt),
    readDshGlobalSkills(rt),
    readBotToolDefs(rt),
  ])
  const sanitizedInventory = sanitizePluginInventory(inventory)
  const dshMcpServerTools = listDshMcpServerTools(rt, defs)
  const dshMcpServers = [...dshMcpServerTools.keys()].sort()
  const described = describeBot(rt, botId, {
    dshMcpServers,
    dshMcpServerTools,
    pluginInventory: sanitizedInventory,
    dshSkills,
  })
  if (!described) return undefined
  const isChief = isChiefBot(rt, botId)
  return {
    ...described,
    dshMcpServers,
    dshTools: listDshAssignableTools(rt, effectiveDshAccess(rt, botRecordOf(rt, botId)), defs, { isChief }),
    pluginInventory: sanitizedInventory,
    ...(isChief ? { teamEnabledPool: teamEnabledCapabilityPool(rt, { toolDefs: defs, dshSkills, excludeChiefBlocked: true }) } : {}),
  }
}

/** Expose read-only Bot access policy + DSH capability inventory routes on the team channel. */
export function botAccessRoutes(rt) {
  return {
    'describe-bot': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const rawId = typeof body?.botId === 'string' && body.botId.trim() !== ''
          ? body.botId.trim()
          : typeof body?.id === 'string' && body.id.trim() !== ''
            ? body.id.trim()
            : ''
        if (!rawId) throw Object.assign(new Error('Bot id is required'), { code: 'bot/invalid' })
        const inspected = await inspectBotDshCapabilities(rt, rawId)
        if (!inspected) throw Object.assign(new Error(`Bot not found: ${rawId}`), { code: 'bot/not-found' })
        return inspected
      },
    },
    'list-team-capabilities': {
      readOnly: true,
      handler: async () => {
        await rt.load()
        const { buildTeamCapabilities } = await import('./team-capabilities.js')
        return buildTeamCapabilities(rt)
      },
    },
  }
}

export function install(rt) {
  rt.effectiveDshAccess = bot => effectiveDshAccess(rt, bot)
  rt.botAccessPolicy = createBotAccessPolicy(rt)
}
