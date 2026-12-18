// Deep policy module governing Bot tool access, prompt section visibility,
// slash-command gating, and normalized `bot.dshAccess` configuration.
//
// Phase 2 keeps default `standard` tool visibility backward-compatible
// (workspace + scoped Bot tools + capability/computer/code-mode + explicit dshAccess.allow)
// while enforcing the hard-conflict blacklist across all 6 runtime seams and structuring
// the 5-bucket x 4-profile policy matrix for Phase 3b's inheritance flip.
import { isComputerTool } from './computer/catalog.js'
import {
  TASK_HIDDEN_TEAM_TOOLS,
  VAULT_SHELL_TOOL,
} from './constants.js'
import { CONNECTOR_OFF_TARGETS, isBotConnectorTool, parseMcpToolServer } from './bot-mcp.js'
import { isPrivateBot, resolveBotType, resolveSession } from './bot-identity.js'
import { serviceOf } from './services.js'

export const POLICY_BUCKETS = Object.freeze([
  'conflict',
  'workspace',
  'bot-owned',
  'dsh-restricted',
  'dsh-optional',
])

export const POLICY_PROFILES = Object.freeze(['relay', 'task', 'private', 'standard'])

export const WORKSPACE_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'bash',
  'present', 'load_workspace_dependencies',
  'web_search', 'web_fetch',
])

export const DSH_IM_TOOLS = Object.freeze([
  'im_read',
  'im_history',
  'im_members',
  'im_send',
  'im_reply',
  'im_send_file',
  'im_read_image',
  'im_read_file',
])
const DSH_IM_TOOL_SET = new Set(DSH_IM_TOOLS)

export const BLOCKING_QUESTION_TOOL = 'ask_user_question'
export const GOAL_TOOLS = Object.freeze(['create_goal', 'update_goal', 'get_goal'])
export const DELEGATION_TOOLS = Object.freeze([
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code',
  'list_subagent_models', 'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph', 'spawn_teammate', 'wait_agent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
])
const DELEGATION_TOOL_SET = new Set(DELEGATION_TOOLS)

export const HARD_CONFLICT_TOOLS = new Set([
  BLOCKING_QUESTION_TOOL,
  ...GOAL_TOOLS,
  ...DELEGATION_TOOLS,
  'session_search',
  'dsh-cua',
  ...DSH_IM_TOOLS,
])

export const TASK_HIDDEN_GLOBAL_TOOLS = Object.freeze([
  'browser_handoff',
  'plugin_manager',
  'schedule_create',
  'schedule_edit',
])
const TASK_HIDDEN_GLOBAL_SET = new Set(TASK_HIDDEN_GLOBAL_TOOLS)
const TASK_HIDDEN_TEAM_SET = new Set(TASK_HIDDEN_TEAM_TOOLS)

export const HIDDEN_SECTIONS = new Set([
  ...HARD_CONFLICT_TOOLS,
  'goal',
].map(name => `tool:${name}`).concat(['team:policy']))

export const LOCAL_CLI_SECTIONS = new Set([
  'bot-team-rules',
  'bot-identity',
  'bot-memory',
  'feature-packs',
  'bot-skills',
])

export const DELEGATION_REFUSAL = 'Bots do not start subagents, teammates or workflows. Do the work yourself, or delegate it to another Bot with delegate_work.'
export const BLOCKING_QUESTION_REFUSAL = `Bots cannot use ${BLOCKING_QUESTION_TOOL}. Ask with ask_user in your own chat, or ask in your reply.`

// Phase 3b enables non-conflicting DSH tools & slash commands on standard Bots.
export const INHERIT_STANDARD_DSH_TOOLS = true
export const COMMAND_CONFLICT_ONLY = true

export const CONFLICT_COMMANDS = new Set([
  'goal',
  'compact',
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

export const DEFAULT_DSH_ACCESS = Object.freeze({
  mode: 'inherit',
  skills: true,
  deny: Object.freeze([]),
  allow: Object.freeze([]),
})

const own = (table, key) => (table != null && typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined)

function cleanToolPatternList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (clean === '' || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

export function normalizeDshAccess(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: 'inherit', skills: true, deny: [], allow: [] }
  }
  return {
    mode: raw.mode === 'restrict' ? 'restrict' : 'inherit',
    skills: raw.skills !== false,
    deny: cleanToolPatternList(raw.deny),
    allow: cleanToolPatternList(raw.allow),
  }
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

export const OPTIONAL_B_PLUGIN_SERVICES = Object.freeze({
  'dk-dsh-deep-view': 'deepView',
  'dk-dsh-ocr': 'ocr',
  'dk-dsh-connectors-oauth': 'connectorsOAuth',
  'dk-dsh-im-adapters': 'imAdapters',
})

const OPTIONAL_B_PLUGIN_TOOLS = Object.freeze({
  'dk-dsh-deep-view': Object.freeze({ exact: Object.freeze(['show_view']), prefixes: Object.freeze([]) }),
  'dk-dsh-ocr': Object.freeze({ exact: Object.freeze(['read_document']), prefixes: Object.freeze([]) }),
  'dk-dsh-connectors-oauth': Object.freeze({ exact: Object.freeze(['x_post']), prefixes: Object.freeze(['mail_', 'x_']) }),
  'dk-dsh-im-adapters': Object.freeze({ exact: Object.freeze([]), prefixes: Object.freeze([]) }),
})

function normalizeOptionalPluginId(pluginId) {
  if (typeof pluginId !== 'string') return ''
  let clean = pluginId.trim()
  if (clean.startsWith('dsh:')) clean = clean.slice(4)
  if (clean.startsWith('@deepseek-ai/')) clean = clean.slice('@deepseek-ai/'.length)
  return clean
}

export function isOptionalBPluginTool(pluginId, toolName) {
  if (typeof toolName !== 'string' || toolName === '') return false
  const rule = own(OPTIONAL_B_PLUGIN_TOOLS, normalizeOptionalPluginId(pluginId))
  if (!rule) return false
  return rule.exact.includes(toolName) || rule.prefixes.some(prefix => toolName.startsWith(prefix))
}

function inventoryEntriesFromSync(inventory) {
  if (!inventory || typeof inventory !== 'object') return []
  try {
    if (typeof inventory.snapshot === 'function') {
      const snap = inventory.snapshot()
      if (snap && typeof snap.then !== 'function' && Array.isArray(snap.entries)) return snap.entries
    }
    if (typeof inventory.entries === 'function') {
      const list = inventory.entries()
      if (list && typeof list.then !== 'function' && Array.isArray(list)) return list
    }
    if (Array.isArray(inventory.entries)) return inventory.entries
  } catch { /* ignore opaque inventory */ }
  return []
}

function inventoryHasPlugin(entries, pluginId) {
  const canonical = normalizeOptionalPluginId(pluginId)
  return entries.some((entry) => {
    if (!entry || entry.enabled === false) return false
    const mod = normalizeOptionalPluginId(entry.moduleName)
    const entryId = normalizeOptionalPluginId(entry.entryId)
    return mod === canonical || entryId === canonical
  })
}

/** Synchronously probe mounted optional B-class services and any sync `ctx.pluginInventory` state. */
export function probeOptionalBPlugins(rt) {
  const ctx = rt?.ctx
  const inventory = serviceOf(ctx, 'pluginInventory')
  const entries = inventoryEntriesFromSync(inventory)
  const mounted = {}
  for (const [pluginId, serviceName] of Object.entries(OPTIONAL_B_PLUGIN_SERVICES)) {
    const service = serviceOf(ctx, serviceName)
    mounted[serviceName] = service !== undefined || inventoryHasPlugin(entries, pluginId)
  }
  return {
    ...mounted,
    hasPluginInventory: inventory !== undefined && inventory !== null,
  }
}

/** Safely read read-only `ctx.pluginInventory` entries alongside optional B-class plugin states. */
export async function readPluginInventory(rt) {
  const ctx = rt?.ctx
  const inventory = serviceOf(ctx, 'pluginInventory')
  let entries = inventoryEntriesFromSync(inventory)
  if (entries.length === 0 && typeof inventory?.list === 'function') {
    try {
      const snap = await inventory.list()
      if (Array.isArray(snap?.entries)) entries = snap.entries
    } catch { /* inventory unavailable */ }
  }
  const optionalPlugins = {}
  for (const [pluginId, serviceName] of Object.entries(OPTIONAL_B_PLUGIN_SERVICES)) {
    optionalPlugins[pluginId] = serviceOf(ctx, serviceName) !== undefined || inventoryHasPlugin(entries, pluginId)
  }
  return {
    available: inventory !== undefined && inventory !== null,
    entries,
    optionalPlugins,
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

function connectorPrefixesFor(rt, botId) {
  if (!botId) return []
  const raw = rt?.connectorOffFor?.(botId) ?? []
  return Array.isArray(raw) ? raw.filter(Boolean) : []
}

function matchesConnectorPrefix(toolName, prefixes) {
  return typeof toolName === 'string' && prefixes.some(prefix => prefix && toolName.startsWith(prefix))
}

function isComputerConflict(rt, sessionId, toolName, resolved) {
  if (toolName === 'dsh-cua' || toolName === 'cua_run_code') return true
  if (!isComputerTool(toolName)) return false
  if (resolved?.profile === 'relay' || resolved?.profile === 'task') return true
  if (rt?.computerStatus?.().state === 'occupied') return true
  if (rt?.hasBotComputerTool?.(sessionId, toolName) === true) return false
  if (rt?.hasBotCapabilityTool?.(sessionId, toolName) === true) return false
  return true
}

function conflictReasonFor(toolName) {
  if (toolName === BLOCKING_QUESTION_TOOL) return BLOCKING_QUESTION_REFUSAL
  if (DELEGATION_TOOL_SET.has(toolName)) return DELEGATION_REFUSAL
  if (DSH_IM_TOOL_SET.has(toolName)) {
    return `Tool "${toolName}" is disabled in DS Bot sessions: DSH native IM tools conflict with DS Bot IM routing.`
  }
  if (toolName === 'session_search') {
    return 'Tool "session_search" is disabled in DS Bot sessions. Use read_own_chat instead.'
  }
  if (toolName === 'dsh-cua' || isComputerTool(toolName)) {
    return `Tool "${toolName}" is disabled in DS Bot sessions due to computer-use policy conflict.`
  }
  return `Tool "${toolName}" is not available in this Bot session.`
}

function taskDenialReason(toolName) {
  if (toolName === 'browser_handoff') {
    return 'Background tasks cannot hand the browser to the user. Report back to your own chat so it can ask the user to take over.'
  }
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
  if (TASK_HIDDEN_GLOBAL_SET.has(toolName) || TASK_HIDDEN_TEAM_SET.has(toolName)) return true
  if (toolName === 'group_schedule_create' || toolName === 'schedule_script') return true
  if (toolName === 'delegate_work' && (resolved?.roomId !== undefined || rt?.taskOwners?.get?.(sessionId)?.roomId !== undefined)) {
    return true
  }
  return false
}

function isBotOwnedToolName(rt, sessionId, toolName, held) {
  if (toolName === 'group_relay') return true
  if (held?.added?.has(toolName)) return true
  if (toolName === 'run_code' || toolName === 'wait_for_script') return true
  if (rt?.hasBotCapabilityTool?.(sessionId, toolName) === true) return true
  if (rt?.hasBotComputerTool?.(sessionId, toolName) === true) return true
  if (Array.isArray(rt?.teamTools) && rt.teamTools.some(def => def?.name === toolName)) return true
  if (Array.isArray(rt?.localAgentTools) && rt.localAgentTools.some(def => def?.name === toolName)) return true
  return false
}

const UNOWNED_CONFLICT_TOOLS = new Set(['job_list', 'job_kill', 'job_output'])
const X_CONNECTOR_PREFIX = 'x_'

function isSubagentConflict(toolName) {
  return typeof toolName === 'string' && toolName.startsWith('subagent')
}

export function isHardConflictTool(rt, sessionId, toolName, resolved = resolveSession(rt, sessionId)) {
  return (
    HARD_CONFLICT_TOOLS.has(toolName)
    || isSubagentConflict(toolName)
    || isComputerConflict(rt, sessionId, toolName, resolved)
  )
}

export function isUnownedConflictTool(rt, sessionId, toolName, held) {
  if (!UNOWNED_CONFLICT_TOOLS.has(toolName)) return false
  return !isBotOwnedToolName(rt, sessionId, toolName, held)
}

/** Whether a Bot session runs in strict allowlist isolation (vs `standard` DSH inheritance). */
export function isAllowlistIsolation(rt, sessionId, { resolved = resolveSession(rt, sessionId), bot } = {}) {
  const isRelay = resolved?.profile === 'relay'
  if (isRelay) return true
  if (!INHERIT_STANDARD_DSH_TOOLS) return true
  if (resolved?.profile !== 'standard' || resolved?.botType === 'external') return true
  const record = bot ?? (resolved?.botId ? botRecordOf(rt, resolved.botId) : undefined)
  return normalizeDshAccess(record?.dshAccess).mode !== 'inherit'
}

export function isBotConnectorDisabled(rt, botId, toolName, { isOwnedTool = false, toolDef } = {}) {
  if (!botId || typeof toolName !== 'string') return false
  const rawFn = rt?.connectorOffFor
  if (typeof rawFn !== 'function') return false
  const targetFn = rawFn[CONNECTOR_OFF_TARGETS]
  if (typeof targetFn === 'function') {
    const targets = targetFn(botId)
    if (!targets) return false
    const mcpServers = Array.isArray(targets.mcpServers) ? targets.mcpServers : []
    for (const server of mcpServers) {
      if (
        isBotConnectorTool(rt, toolName, { server, toolDef })
        || (isOwnedTool && toolName.startsWith(`mcp__${server}__`))
      ) {
        return true
      }
    }
    const directPrefixes = Array.isArray(targets.directPrefixes) ? targets.directPrefixes : []
    return directPrefixes.some(prefix => prefix && toolName.startsWith(prefix))
  }
  return matchesConnectorPrefix(toolName, connectorPrefixesFor(rt, botId))
}

export function matchesDshDeny(rt, toolName, dshAccess, { isBotConnector = false, isOwnedTool = false } = {}) {
  const deny = Array.isArray(dshAccess?.deny) ? dshAccess.deny : []
  for (const pattern of deny) {
    const connId = parseConnectorExcludeId(pattern)
    if (connId) {
      if (
        isBotConnectorTool(rt, toolName, { server: connId })
        || (connId === 'mail' && typeof toolName === 'string' && toolName.startsWith('mail_'))
        || (connId === 'x' && typeof toolName === 'string' && (toolName.startsWith(X_CONNECTOR_PREFIX) || toolName === 'x_post'))
        || (isOwnedTool && typeof toolName === 'string' && toolName.startsWith(`mcp__${connId}__`))
      ) {
        return true
      }
      continue
    }
    const pluginId = parsePluginExcludeId(pattern)
    if (pluginId) {
      if (rt?.isPluginToolForId?.(pluginId, toolName) === true || isOptionalBPluginTool(pluginId, toolName)) return true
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
  const access = dshAccess ?? normalizeDshAccess(botRecordOf(rt, botId)?.dshAccess)
  if (
    (access.skills === false && toolName === 'skill')
    || matchesDshDeny(rt, toolName, access, { isBotConnector: isBotConn, isOwnedTool: owned })
    || (botId && rt?.isPluginToolBlockedForBot?.(botId, toolName) === true)
    || (botId && isBotConnectorDisabled(rt, botId, toolName, { isOwnedTool: owned, toolDef }))
  ) {
    return 'dsh-restricted'
  }
  if (owned) return 'bot-owned'
  if (UNOWNED_CONFLICT_TOOLS.has(toolName)) return 'conflict'
  if (TASK_HIDDEN_GLOBAL_SET.has(toolName)) {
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
  if (resolved?.kind === 'group' && toolName === 'prepare_ds_bot_issue') return true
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
  const dshAccess = normalizeDshAccess(bot?.dshAccess)
  const isBotConn = isBotConnectorTool(rt, toolName, { toolDef: opts.toolDef })
  const isOwned = isBotConn || isBotOwnedToolName(rt, sessionId, toolName, held)
  const bucket = classifyToolBucket(rt, sessionId, toolName, { resolved, held, dshAccess, toolDef: opts.toolDef })
  const isStandardNonExternal = resolved.profile === 'standard' && resolved.botType !== 'external'

  // 1. Hard-conflict blacklist: NEVER allowed even for `standard` or `dshAccess.allow`.
  if (bucket === 'conflict') {
    return denyResult('conflict', conflictReasonFor(toolName))
  }

  // 2. Relay profile admits ONLY `group_relay`.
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

  // 3. Explicit/legacy per-Bot & profile denials (cannot be bypassed by held.added or dshAccess.allow).
  if (isTaskBlockedTool(rt, sessionId, resolved, toolName)) {
    // Allow forked/prefix-preserving task schemas only when explicitly requested for schema inspection,
    // never when guarding execution or default policy checks.
    const preserveTaskPrefix = opts.honorTaskPrefixSchema === true && isTaskPrefixPreserved(rt, sessionId)
    if (!preserveTaskPrefix) {
      return denyResult(bucket, taskDenialReason(toolName))
    }
  }
  if (botId && rt?.isPluginToolBlockedForBot?.(botId, toolName) === true) {
    return denyResult(bucket, `Tool "${toolName}" is disabled for this Bot by the current plugin configuration.`)
  }
  if (botId && isBotConnectorDisabled(rt, botId, toolName, { isOwnedTool: isOwned, toolDef: opts.toolDef })) {
    return denyResult(bucket, `Tool "${toolName}" is disabled for this Bot: its connector is switched off in DS Bot settings.`)
  }
  if (dshAccess.skills === false && toolName === 'skill') {
    return denyResult(bucket, 'Skills are disabled for this Bot by dshAccess settings.')
  }
  if (matchesDshDeny(rt, toolName, dshAccess, { isBotConnector: isBotConn, isOwnedTool: isOwned })) {
    return denyResult(bucket, `Tool "${toolName}" is denied for this Bot by dshAccess policy.`)
  }
  if (held?.foreign?.has(toolName)) {
    return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
  }

  // 4. Execution-only explicit check (`skipAllowlistCheck`) defers final
  // allowlist evaluation when a caller (such as schedule argument validation or
  // unscoped pre-execute hooks) only needs conflict/relay/explicit-denial checks.
  if (opts.skipAllowlistCheck === true) {
    if (opts.checkRoleHidden !== false && isHiddenBySessionRole(rt, sessionId, resolved, toolName, opts)) {
      return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
    }
    return allowResult(bucket)
  }

  // 5. Scoped Agent evaluation (when `tools.js` has scoped `held` for this Session).
  if (held !== undefined) {
    if (held.added?.has(toolName)) {
      if (opts.checkRoleHidden !== false && isHiddenBySessionRole(rt, sessionId, resolved, toolName, opts)) {
        return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
      }
      return allowResult('bot-owned')
    }
    if (!held.isolated) {
      return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
    }
    if (bucket === 'workspace') {
      return allowResult('workspace')
    }
    if (rt?.hasBotCapabilityTool?.(sessionId, toolName) === true) {
      return allowResult('bot-owned')
    }
    if ((toolName === 'run_code' || toolName === 'wait_for_script') && (rt?.codeModeFor?.(sessionId) ?? 'off') !== 'off') {
      return allowResult('bot-owned')
    }
    if (rt?.hasBotComputerTool?.(sessionId, toolName) === true) {
      return allowResult('bot-owned')
    }
    if (matchesPatternList(toolName, dshAccess.allow)) {
      return allowResult(bucket)
    }
    if (
      toolName === 'skill'
      && isStandardNonExternal
      && dshAccess.mode === 'inherit'
      && dshAccess.skills !== false
    ) {
      return allowResult('dsh-optional')
    }
    if (
      (opts.inheritStandardDshTools ?? INHERIT_STANDARD_DSH_TOOLS) === true
      && isStandardNonExternal
      && dshAccess.mode === 'inherit'
      && bucket === 'dsh-optional'
    ) {
      return allowResult('dsh-optional')
    }
    return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
  }

  // 5. Unscoped evaluation (`held === undefined`).
  if (opts.requireScoped === true) {
    return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
  }

  if (bucket === 'workspace') return allowResult('workspace')

  if (bucket === 'bot-owned') {
    if (toolName === 'group_relay') {
      return denyResult('bot-owned', 'Tool "group_relay" is only available in group relay sessions.')
    }
    if (toolName === 'run_code' || toolName === 'wait_for_script') {
      return (rt?.codeModeFor?.(sessionId) ?? 'off') !== 'off'
        ? allowResult('bot-owned')
        : denyResult('bot-owned', `Tool "${toolName}" is disabled when code mode is off.`)
    }
    if (rt?.hasBotCapabilityTool?.(sessionId, toolName) === true || rt?.hasBotComputerTool?.(sessionId, toolName) === true) {
      return allowResult('bot-owned')
    }
    if (Array.isArray(rt?.localAgentTools) && rt.localAgentTools.some(def => def?.name === toolName)) {
      return (resolved.botType === 'local' || opts.allowUnscopedMock === true)
        ? allowResult('bot-owned')
        : denyResult('bot-owned', `Tool "${toolName}" is only available for local-agent Bots.`)
    }
    if (Array.isArray(rt?.teamTools) && rt.teamTools.some(def => def?.name === toolName)) {
      if (isHiddenBySessionRole(rt, sessionId, resolved, toolName, opts)) {
        return denyResult('bot-owned', `Tool "${toolName}" is not available in this Bot session.`)
      }
      return allowResult('bot-owned')
    }
  }

  if (matchesPatternList(toolName, dshAccess.allow)) {
    return allowResult(bucket)
  }

  if (
    toolName === 'skill'
    && isStandardNonExternal
    && dshAccess.mode === 'inherit'
    && dshAccess.skills !== false
  ) {
    return allowResult('dsh-optional')
  }

  if (opts.allowUnscopedMock === true && rt?.botToolAllowed === undefined) {
    return allowResult(bucket)
  }

  if (
    (opts.inheritStandardDshTools ?? INHERIT_STANDARD_DSH_TOOLS) === true
    && isStandardNonExternal
    && dshAccess.mode === 'inherit'
    && bucket === 'dsh-optional'
  ) {
    return allowResult('dsh-optional')
  }

  return denyResult(bucket, `Tool "${toolName}" is not available in this Bot session.`)
}

/**
 * Determine which inherited global tool names `restrictBotTools` should admit.
 */
export function allowedInheritedTools(entries, relay, { rt, sessionId, inheritStandardDshTools } = {}) {
  if (relay) return []
  const resolved = rt && sessionId ? resolveSession(rt, sessionId) : undefined
  const botId = resolved?.botId
  const bot = botId !== undefined ? botRecordOf(rt, botId) : undefined
  const dshAccess = normalizeDshAccess(bot?.dshAccess)
  const isStandardNonExternal = resolved?.profile === 'standard' && resolved?.botType !== 'external'
  const inheritSkill = isStandardNonExternal
    && dshAccess.mode === 'inherit'
    && dshAccess.skills !== false
  const inheritStandard = (inheritStandardDshTools ?? INHERIT_STANDARD_DSH_TOOLS) === true
    && isStandardNonExternal
    && dshAccess.mode === 'inherit'
  const out = []
  const seen = new Set()
  for (const tool of entries ?? []) {
    const name = tool?.name
    if (typeof name !== 'string' || name === '' || seen.has(name)) continue
    seen.add(name)
    if (rt && sessionId) {
      if (isHardConflictTool(rt, sessionId, name, resolved)) continue
      const isBotConn = isBotConnectorTool(rt, name, { toolDef: tool })
      const owned = isBotConn || isBotOwnedToolName(rt, sessionId, name)
      if (!owned && UNOWNED_CONFLICT_TOOLS.has(name)) continue
      if (isTaskBlockedTool(rt, sessionId, resolved, name)) continue
      if (botId && rt?.isPluginToolBlockedForBot?.(botId, name) === true) continue
      if (botId && isBotConnectorDisabled(rt, botId, name, { isOwnedTool: owned, toolDef: tool })) continue
      if (matchesDshDeny(rt, name, dshAccess, { isBotConnector: isBotConn, isOwnedTool: owned })) continue
      if (dshAccess.skills === false && name === 'skill') continue
      if (
        WORKSPACE_TOOLS.has(name)
        || (name === 'skill' && inheritSkill)
        || matchesPatternList(name, dshAccess.allow)
        || (inheritStandard && !TASK_HIDDEN_GLOBAL_SET.has(name))
      ) {
        out.push(name)
      }
      continue
    }
    if (WORKSPACE_TOOLS.has(name)) out.push(name)
  }
  return out
}

/**
 * Evaluate whether `sectionName` should appear in the assembled system prompt for `sessionId`.
 */
export function evaluatePromptSection(rt, sessionId, sectionName, opts = {}) {
  const resolved = opts.resolved ?? resolveSession(rt, sessionId)
  if (resolved.kind === 'none') return true
  if (typeof sectionName !== 'string' || sectionName === '') return true

  const bot = resolved.botId !== undefined ? botRecordOf(rt, resolved.botId) : undefined
  const dshAccess = normalizeDshAccess(bot?.dshAccess)
  const isStandardNonExternal = resolved.profile === 'standard' && resolved.botType !== 'external'

  if (HIDDEN_SECTIONS.has(sectionName)) return false

  if (dshAccess.skills === false && (sectionName === 'bot-skills' || sectionName === 'tool:skill' || sectionName === 'skills' || sectionName === 'skill-catalog')) {
    return false
  }
  if (
    resolved.profile === 'relay'
    && (sectionName === 'bot-skills' || sectionName === 'skills' || sectionName === 'skill-catalog')
  ) {
    return false
  }
  if (
    sectionName === 'skill-catalog'
    && !(isStandardNonExternal && dshAccess.mode === 'inherit' && dshAccess.skills !== false)
  ) {
    return false
  }

  const mcpMatch = /^mcp:([^:]+?)(:tools)?$/.exec(sectionName)
  if (mcpMatch) {
    const server = mcpMatch[1]
    const isToolsSection = Boolean(mcpMatch[2])
    if (resolved.profile === 'relay') return false
    if (excludedMcpServersOf(dshAccess).has(server)) return false
    if (isToolsSection && matchesDshDeny(rt, `mcp__${server}__load_tools`, dshAccess, { isBotConnector: false })) {
      return false
    }
    const allowStandard = (opts.inheritStandardDshTools ?? INHERIT_STANDARD_DSH_TOOLS) === true
      && isStandardNonExternal
      && dshAccess.mode === 'inherit'
    if (!allowStandard) {
      const explicitAllow = Array.isArray(dshAccess.allow) && dshAccess.allow.some(pattern => (
        pattern === `mcp:${server}`
        || parseMcpExcludeServer(pattern) === server
        || (typeof pattern === 'string' && pattern.startsWith(`mcp__${server}__`))
      ))
      if (!explicitAllow) return false
    }
  }

  const localCli = opts.isLocalCli ?? (
    typeof rt?.contextRuntime?.isLocal === 'function'
      ? rt.contextRuntime.isLocal(opts.agent?.session ?? sessionId) === true
      : resolved.botType === 'local'
  )

  if (sectionName.startsWith('tool:')) {
    const toolName = sectionName.slice(5)
    const toolDecision = evaluateTool(rt, sessionId, toolName, {
      ...opts,
      resolved,
      honorTaskPrefixSchema: true,
    })
    if (!toolDecision.allow) return false
    if (localCli) {
      const bridged = opts.bridgedTools ?? new Set([
        ...(rt?.teamTools ?? []).map(def => def?.name).filter(Boolean),
        'approve_agent_action',
      ])
      return bridged.has(toolName)
    }
    return true
  }

  if (localCli) {
    if (LOCAL_CLI_SECTIONS.has(sectionName)) return true
    if (typeof opts.hasBridgedTool === 'function' && rt?.isBridgedPluginPromptSection?.(sectionName, opts.hasBridgedTool)) {
      return true
    }
    return false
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

/**
 * Describe a Bot's identity and effective access policy configuration.
 */
export function describeBot(rt, botId) {
  const bot = botRecordOf(rt, botId)
  if (!bot) return undefined
  const id = typeof bot.id === 'string' && bot.id !== '' ? bot.id : botId
  const botType = resolveBotType(rt, bot)
  const isPrivate = botType === 'private' || isPrivateBot(bot)
  const profile = isPrivate ? 'private' : 'standard'
  const dshAccess = normalizeDshAccess(bot.dshAccess)
  const pluginRules = rt?.pluginDeniedRules?.(id)
  const chatId = rt?.chatOf?.(id) ?? bot.sessionId ?? id
  return {
    botId: id,
    botType,
    profile,
    isPrivate,
    isMain: rt?.isMain?.(id) === true,
    dshAccess,
    connectorOff: connectorPrefixesFor(rt, id),
    pluginDenied: {
      prefixes: [...(pluginRules?.prefixes ?? [])],
      exact: [...(pluginRules?.exact ?? [])],
      scopedDenied: [...(pluginRules?.scopedDenied ?? [])],
    },
    codeMode: rt?.codeModeFor?.(chatId) ?? bot.codeMode ?? 'off',
    computerLevel: bot.computer?.level ?? 'off',
    inheritStandardDshTools: INHERIT_STANDARD_DSH_TOOLS,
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

function sanitizePluginEntry(entry) {
  if (!entry || typeof entry !== 'object') return undefined
  const entryId = typeof entry.entryId === 'string' && entry.entryId.trim() !== '' ? entry.entryId.trim() : undefined
  const moduleName = typeof entry.moduleName === 'string' && entry.moduleName.trim() !== '' ? entry.moduleName.trim() : undefined
  const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : undefined
  const label = typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : undefined
  if (!entryId && !moduleName && !name && !label) return undefined
  return {
    ...(entryId ? { entryId } : {}),
    ...(moduleName ? { moduleName } : {}),
    ...(name ? { name } : {}),
    ...(label ? { label } : {}),
    enabled: entry.enabled !== false,
    ...(typeof entry.status === 'string' && entry.status !== '' ? { status: entry.status } : {}),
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

function listDshMcpServers(rt) {
  const toolsSvc = serviceOf(rt?.ctx, 'tools')
  let defs = []
  try {
    const listed = toolsSvc?.getAll?.()
    if (Array.isArray(listed)) defs = listed
  } catch { /* host tools registry may require a session argument */ }
  const servers = new Set()
  for (const def of defs) {
    if (typeof def?.name !== 'string') continue
    const server = parseMcpToolServer(def.name)
    if (!server) continue
    if (isBotConnectorTool(rt, def.name, { server, toolDef: def })) continue
    servers.add(server)
  }
  return [...servers].sort()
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
        const described = describeBot(rt, rawId)
        if (!described) throw Object.assign(new Error(`Bot not found: ${rawId}`), { code: 'bot/not-found' })
        const inventory = await readPluginInventory(rt)
        return {
          ...described,
          dshMcpServers: listDshMcpServers(rt),
          pluginInventory: sanitizePluginInventory(inventory),
        }
      },
    },
  }
}

export function install(rt) {
  rt.botAccessPolicy = createBotAccessPolicy(rt)
}
