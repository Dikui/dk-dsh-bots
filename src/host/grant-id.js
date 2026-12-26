// Zero-dependency leaf module for canonical grant IDs, deterministic JSON,
// and hard-conflict tool constants shared by policy and grant storage.

export const BLOCKING_QUESTION_TOOL = 'ask_user_question'
export const PLAN_MODE_TOOL = 'exit_plan_mode'
export const GOAL_TOOLS = Object.freeze(['create_goal', 'update_goal', 'get_goal'])
export const DELEGATION_TOOLS = Object.freeze([
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code',
  'list_subagent_models', 'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph', 'spawn_teammate', 'wait_agent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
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
export const PERSISTENT_TERMINAL_TOOLS = Object.freeze([
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_list',
  'terminal_signal',
  'terminal_close',
])

export const SESSION_HISTORY_TOOLS = Object.freeze([
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
])

export const HARD_CONFLICT_TOOL_GROUPS = Object.freeze([
  Object.freeze([BLOCKING_QUESTION_TOOL, PLAN_MODE_TOOL, ...GOAL_TOOLS]),
  DELEGATION_TOOLS,
  DSH_IM_TOOLS,
  PERSISTENT_TERMINAL_TOOLS,
  SESSION_HISTORY_TOOLS,
  Object.freeze([
    'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply',
    'acp_cache', 'acp_status', 'compress', 'decompress', 'search_context', 'user_terminal_list', 'user_terminal_read',
  ]),
])

export const HARD_CONFLICT_TOOLS = new Set(HARD_CONFLICT_TOOL_GROUPS.flat())
export const UNOWNED_CONFLICT_TOOLS = new Set(['job_list', 'job_kill', 'job_output'])

export function isSubagentConflict(toolName) {
  return typeof toolName === 'string' && toolName.startsWith('subagent')
}

export function isDisallowedDshToolGrantName(name) {
  return typeof name !== 'string' || name === ''
    || HARD_CONFLICT_TOOLS.has(name)
    || UNOWNED_CONFLICT_TOOLS.has(name)
    || isSubagentConflict(name)
    || name.startsWith('mcp__')
}

const PREFIXES = Object.freeze([
  ['dsh:tool:', 'tool'],
  ['dsh:skill:', 'skill'],
  ['dsh:mcp:', 'mcp'],
])

/** Parse one canonical selected id into `{ raw, kind, name, tool }` or undefined. */
export function parseGrantId(raw) {
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  if (id === '') return undefined
  for (const [prefix, kind] of PREFIXES) {
    if (!id.startsWith(prefix)) continue
    const rest = id.slice(prefix.length)
    if (rest === '' || /\s/.test(rest)) return undefined
    if (kind === 'mcp') {
      const sep = rest.indexOf(':')
      if (sep === -1) return { raw: id, kind: 'mcp', name: rest }
      const server = rest.slice(0, sep)
      const tool = rest.slice(sep + 1)
      if (server === '' || tool === '' || !tool.startsWith(`mcp__${server}__`)) return undefined
      return { raw: id, kind: 'mcp', name: server, tool }
    }
    return { raw: id, kind, name: rest }
  }
  return undefined
}

const SHARED_CAP_NAME_RE = /^[a-z0-9-]{1,32}$/
const SHARED_KINDS = new Set(['mcp', 'skill', 'pack'])

/** Parse one canonical shared capability id (`shared:mcp|skill|pack:<name>`) or undefined. */
export function parseSharedCapabilityId(raw) {
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  if (!id.startsWith('shared:')) return undefined
  const parts = id.split(':')
  if (parts.length !== 3) return undefined
  const [, sharedKind, name] = parts
  if (!SHARED_KINDS.has(sharedKind) || !SHARED_CAP_NAME_RE.test(name)) return undefined
  return { raw: id, kind: `shared-${sharedKind}`, sharedKind, name }
}

export function isSharedCapabilityId(raw) {
  return parseSharedCapabilityId(raw) !== undefined
}

export function sharedCapabilityId(kind, name) {
  if (typeof kind !== 'string' || !SHARED_KINDS.has(kind)) return undefined
  if (typeof name !== 'string' || !SHARED_CAP_NAME_RE.test(name)) return undefined
  return `shared:${kind}:${name}`
}

/** Parse one canonical shared save id (`shared:save:<mcp|skill|pack>:<name>`) or undefined. */
export function parseSharedSaveId(raw) {
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  if (!id.startsWith('shared:save:')) return undefined
  const parts = id.split(':')
  if (parts.length !== 4) return undefined
  const [, , sharedKind, name] = parts
  if (!SHARED_KINDS.has(sharedKind) || !SHARED_CAP_NAME_RE.test(name)) return undefined
  return { raw: id, kind: 'shared-save', sharedKind, name }
}

export function sharedSaveId(kind, name) {
  if (typeof kind !== 'string' || !SHARED_KINDS.has(kind)) return undefined
  if (typeof name !== 'string' || !SHARED_CAP_NAME_RE.test(name)) return undefined
  return `shared:save:${kind}:${name}`
}

export function parseUnifiedCapabilityId(raw) {
  return parseGrantId(raw) ?? parseSharedCapabilityId(raw) ?? parseSharedSaveId(raw)
}

/**
 * Deterministic JSON with sorted object keys; returns undefined when not JSON-safe.
 * When `omitUndefined` is true, object keys whose value is `undefined` are skipped;
 * otherwise they cause `undefined` to be returned.
 */
export function canonicalJson(value, { omitUndefined = false } = {}) {
  const seen = new Set()
  const walk = (item) => {
    if (item === null) return 'null'
    const type = typeof item
    if (type === 'string' || type === 'boolean') return JSON.stringify(item)
    if (type === 'number') return Number.isFinite(item) ? JSON.stringify(item) : undefined
    if (type !== 'object') return undefined
    if (seen.has(item)) return undefined
    seen.add(item)
    let out
    if (Array.isArray(item)) {
      const parts = []
      for (const child of item) {
        const text = walk(child)
        if (text === undefined) { seen.delete(item); return undefined }
        parts.push(text)
      }
      out = `[${parts.join(',')}]`
    } else {
      const parts = []
      for (const key of Object.keys(item).sort()) {
        if (omitUndefined && item[key] === undefined) continue
        const text = walk(item[key])
        if (text === undefined) { seen.delete(item); return undefined }
        parts.push(`${JSON.stringify(key)}:${text}`)
      }
      out = `{${parts.join(',')}}`
    }
    seen.delete(item)
    return out
  }
  return walk(value)
}
