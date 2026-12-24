// Effective permission set of one Bot (issue 11): a delegation hop may only exercise
// authority inside the caller's own set. Positive entries only — a restriction
// narrows the set by removing what it denies and never adds an entry:
//   dsh:tool:<name> / dsh:skill:<name> / dsh:mcp:...  exact effective selected grants
//   tool:<file tool>  file-tool access that opens the folder zone
//   folder:<path>:<read|write>  authorized folder roots (only when the Bot has file tools)
//   scope:<field>:<value>  verifiable source scope dimensions (account, project, ...)
//   extension:<kind>:<id>:<approvedDigest>  an approved Bot-owned extension member
import { effectiveDshAccess, isHardConflictTool, matchesDshDeny, matchesToolPattern, teamDisabledSkillsOf, teamDisabledToolsOf } from './bot-access-policy.js'
import { authorizedFolders } from './file-boundary.js'
import { parseGrantId } from './grant-records.js'

const FILE_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'present'])
const SCOPE_FIELDS = Object.freeze(['accounts', 'resources', 'actions', 'projects', 'tenants', 'orgs', 'repos', 'channels'])
const DSH_KINDS = Object.freeze(['dsh:tool:', 'dsh:skill:', 'dsh:mcp:'])

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => (typeof value === 'string' ? value.trim() : '')

function botOf(rt, botId) {
  if (!text(botId)) return undefined
  return rt?.botOf?.(botId) ?? (plain(rt?.state?.bots) && Object.hasOwn(rt.state.bots, botId) ? rt.state.bots[botId] : undefined)
}

function dshDenied(rt, access, id, toolName) {
  if (toolName !== undefined && matchesDshDeny(rt, toolName, access)) return true
  return (Array.isArray(access.deny) ? access.deny : []).some(pattern => (
    text(pattern).startsWith('dsh:') && matchesToolPattern(id, text(pattern))))
}

// Selected grants (union of per-Bot grants and the global allowlist, only while
// verified) with their exact `dsh:...` ids; hard-conflict names and denied ids drop out.
function addGrants(set, rt, access) {
  for (const raw of Array.isArray(access.selected) ? access.selected : []) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const id = raw.trim()
    const parsed = parseGrantId(id)
    if (!parsed || !DSH_KINDS.some(prefix => id.startsWith(prefix))) continue
    if (parsed.kind === 'tool') {
      if (dshDenied(rt, access, id, parsed.name)) continue
      if (isHardConflictTool(rt, undefined, parsed.name) || parsed.name.startsWith('schedule_') || parsed.name.startsWith('mcp__')) continue
      set.add(id)
      if (FILE_TOOLS.has(parsed.name)) set.add(`tool:${parsed.name}`)
    } else if (parsed.kind === 'mcp') {
      if (dshDenied(rt, access, id, parsed.tool ?? `mcp__${parsed.name}__`)) continue
    } else if (access.skills === false || teamDisabledSkillsOf(rt).has(parsed.name) || dshDenied(rt, access, id, 'skill')) continue
    if (parsed.kind !== 'tool') set.add(id)
  }
}

// Team-paused tools are removed for every Bot; a Bot's own deny removes its team tools.
// The set only holds file-class tool entries (`tool:<name>`) so folder scope can be
// judged without enumerating every Bot tool in the delegation comparison.
function addTeamTools(set, rt, access) {
  for (const def of Array.isArray(rt?.teamTools) ? rt.teamTools : []) {
    const name = text(def?.name)
    if (!FILE_TOOLS.has(name) || teamDisabledToolsOf(rt).has(name)) continue
    if (matchesDshDeny(rt, name, access, { isOwnedTool: true })) continue
    set.add(`tool:${name}`)
  }
}

// Approved extension members come from the live grant summary: a member is listed
// only while its approved digest still matches the source mounted for this Bot.
// current members carry no digest themselves; it stays in bot.extensionGrants.
function addExtensions(set, rt, bot, botId, access) {
  if (typeof rt.extensionGrantSummary !== 'function') return
  const summary = rt.extensionGrantSummary(botId)
  if (!plain(summary)) return
  const members = plain(bot.extensionGrants?.members) ? bot.extensionGrants.members : {}
  for (const member of Array.isArray(summary.members) ? summary.members : []) {
    const stored = plain(member) ? members[member.key] : undefined
    const digest = text(stored?.digest)
    if (!digest) continue
    const name = member.kind === 'mcp-tool' ? member.toolName ?? member.key : member.name ?? member.key
    const key = text(name)
    if (!key) continue
    if (member.kind === 'skill') {
      if (!teamDisabledSkillsOf(rt).has(key) && !matchesDshDeny(rt, 'skill', access, { isOwnedTool: true })) set.add(`extension:skill:${key}:${digest}`)
    } else if (member.kind === 'mcp-tool' && !matchesDshDeny(rt, key, access, { isOwnedTool: true })) {
      set.add(`extension:mcp:${key}:${digest}`)
      if (text(member.capability)) set.add(`extension:mcp:${member.capability}:${key}:${digest}`)
    }
  }
}

function addScope(set, rt, bot, access) {
  const items = plain(rt.state?.capabilities?.items) ? rt.state.capabilities.items : {}
  for (const { item } of attached(rt, bot, items)) {
    if (item.kind !== 'mcp') continue
    if (text(item.account)) set.add(`scope:account:${item.account.trim()}`)
    for (const project of Array.isArray(item.projects) ? item.projects : []) if (text(project)) set.add(`scope:project:${project.trim()}`)
  }
  for (const raw of Array.isArray(access.selected) ? access.selected : []) {
    const parsed = parseGrantId(raw)
    const names = new Set(text(raw) ? [text(raw)] : [])
    if (parsed?.kind === 'tool') names.add(parsed.name)
    if (parsed?.kind === 'mcp') { names.add(parsed.name); if (parsed.tool !== undefined) names.add(parsed.tool) }
    for (const name of names) {
      const listed = (typeof rt.toolSources === 'function' ? rt.toolSources(name) : undefined)
        ?? (typeof rt.hostToolDefinition === 'function' ? rt.hostToolDefinition(name) : undefined)
      for (const source of Array.isArray(listed) ? listed : listed ? [listed] : []) {
        if (!plain(source?.scope)) continue
        for (const field of SCOPE_FIELDS) {
          for (const value of Array.isArray(source.scope[field]) ? source.scope[field] : []) {
            if (text(value)) set.add(`scope:${field}:${value.trim()}`)
          }
        }
      }
    }
  }
}

function attached(rt, bot, items) {
  const out = []
  const seen = new Set()
  const blocked = new Set([...(Array.isArray(rt.state?.capabilities?.disabledNames) ? rt.state.capabilities.disabledNames : []),
    ...(Array.isArray(bot?.capabilityDeny) ? bot.capabilityDeny : [])])
  const visit = (name, depth) => {
    if (depth > 4 || !text(name) || seen.has(name) || blocked.has(name)) return
    const item = Object.hasOwn(items, name) ? items[name] : undefined
    if (!plain(item)) return
    seen.add(name)
    if (item.kind === 'pack' && Array.isArray(item.items)) return item.items.forEach(child => visit(child, depth + 1))
    out.push({ name, item })
  }
  for (const root of [...(Array.isArray(bot?.capabilities) ? bot.capabilities : []), ...(Array.isArray(bot?.packs) ? bot.packs : [])]) visit(root, 0)
  return out
}

// Include Bot-scoped secrets so a secret-less Bot cannot delegate to a Bot
// holding credentials it does not own.
function addSecrets(set, rt, botId) {
  if (typeof rt?.secretsView === 'function') {
    let entries
    try { entries = rt.secretsView() } catch { entries = undefined }
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!plain(entry) || typeof entry.name !== 'string' || !entry.name) continue
        const scope = entry.scope
        if (scope === 'all' || (Array.isArray(scope) && scope.includes(botId))) {
          set.add(`secret:${entry.name}`)
        }
      }
      return
    }
  }
  const secrets = rt?.state?.secrets
  if (!plain(secrets)) return
  if (Array.isArray(secrets.secrets)) {
    for (const entry of secrets.secrets) {
      if (!plain(entry) || typeof entry.name !== 'string' || !entry.name) continue
      const scope = entry.scope
      if (scope === 'all' || (Array.isArray(scope) && scope.includes(botId))) {
        set.add(`secret:${entry.name}`)
      }
    }
    return
  }
  for (const [name, entry] of Object.entries(secrets)) {
    if (!plain(entry)) continue
    const scope = entry.scope
    if (scope === 'all' || (Array.isArray(scope) && scope.includes(botId))) {
      set.add(`secret:${name}`)
    }
  }
}

// Folder roots only matter when the Bot actually holds file tools (a grant, an
// extension member or a team/owned tool that reads or writes files).
// Write implies read in sharing-policy comparisons; emit only the root's mode
// here. Unverifiable folders emit an `unverifiable:folder:` sentinel so comparisons
// fail closed without spoofing a `folder:` entry.
function addFolders(set, rt, bot, botId, opts = {}) {
  const hasFileTool = [...set].some(id => id.startsWith('tool:') && FILE_TOOLS.has(id.slice(5)))
  if (!hasFileTool) return
  const room = opts.roomId !== undefined ? (rt.roomOf?.(opts.roomId) ?? rt.state?.rooms?.[opts.roomId]) : undefined
  const sessionId = opts.roomId !== undefined
    ? (room?.sessions?.[botId] ?? opts.sessionId ?? (typeof rt.chatOf === 'function' ? rt.chatOf(botId) : undefined) ?? bot?.sessionId ?? botId)
    : ((typeof rt.chatOf === 'function' ? rt.chatOf(botId) : undefined) ?? bot?.sessionId ?? botId)
  const scope = authorizedFolders(rt, sessionId)
  if (scope?.error !== undefined) {
    set.add(`unverifiable:folder:${botId}`)
    return
  }
  for (const root of scope.roots ?? []) {
    set.add(`folder:${root.path}:${root.mode}`)
  }
}

/** Effective permission set of one Bot as `Set<string>`. Unknown Bots yield an empty set. */
export function botPermissionSet(rt, botId, opts = {}) {
  const set = new Set()
  if (!rt || typeof rt !== 'object') return set
  const bot = botOf(rt, botId)
  if (!plain(bot)) return set
  const access = effectiveDshAccess(rt, bot)
  addGrants(set, rt, access)
  addTeamTools(set, rt, access)
  addExtensions(set, rt, bot, botId, access)
  addScope(set, rt, bot, access)
  addSecrets(set, rt, botId)
  addFolders(set, rt, bot, botId, opts)
  return set
}
