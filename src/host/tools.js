import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
// Team tools: the roster, bot-to-bot delegations & notes, group chat settings and posts,
// and question/view cards. Backed by `rt.coordDb` + `rt.kickScheduler()` + D1/D4 adapter.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readAvatar } from './avatar.js'
import { installBotSkills } from './bot-skills.js'
import { botToolAllowed, restrictBotTools } from './bot-tool-policy.js'
import { isBotConnectorTool } from './bot-mcp.js'
import {
  BLOCKING_QUESTION_TOOL,
  CHIEF_PROVISION_BYPASS,
  HARD_CONFLICT_TOOL_GROUPS,
  HARD_CONFLICT_TOOLS,
  effectiveDshAccess,
  evaluatePromptSection,
  evaluateTool,
  excludedMcpServersOf,
  globalToolIds,
  hasBotOwnSkills,
  hasMcpServerShorthand,
  inspectBotDshCapabilities,
  isAllowlistIsolation,
  isChiefBlockedTool,
  isChiefBot,
  isHardConflictTool,
  isLiveDshCapability,
  isUnownedConflictTool,
  matchesDshDeny,
  matchesDshSelection,
  matchesToolPattern,
  normalizeDshAccess,
  readBotToolDefs,
  sanitizeInlineText,
  selectedSetsOf,
  teamDisabledMcpServersOf,
  teamDisabledSkillsOf,
  teamDisabledToolsOf,
  validateDshAccessInput,
  WORKSPACE_TOOLS,
} from './bot-access-policy.js'
import { carryPrefixReusableCompaction, createSystemPromptPinner } from './cache-prefix.js'
import {
  COLORS,
  EXTERNAL_MANAGE_TOOLS,
  EXTRA_COLORS,
  GROUP_ONLY_TOOLS,
  MESSAGE_INLINE_MAX,
  ROLE_MAX,
  ROOM_MODES,
  SOURCE_KIND,
  TASK_HIDDEN_TEAM_TOOLS,
  TEXT_KEPT,
  VAULT_SHELL_TOOL,
} from './constants.js'
import { expandHome, within } from './folders.js'
import { chiefDisallowedDirReason } from './hard-red-lines.js'
import { missingFileRefs } from './claims.js'
import { absoluteLinks } from './links.js'
import { splitProfileRoute } from './legacy-routes.js'
import { NAME_MAX } from './requests.js'
import { roomNote, roomRequest, waitsOnMember } from './room-message.js'
import { splitRef, unquote } from './text.js'
import { foregroundAddress, ownChatSessions } from './threads.js'
import { captureMentionRefs, mentionSpans } from '../shared/mentions.js'
import { delegationAdmissionRefusal } from './sharing-policy.js'
import { REVIEW_TIMEOUT_MS, reviewChiefDmScope } from './approval-review.js'
import { isDelegationCandidateVisible, rankBotsForQuery, readLiveCapabilitySurface, renderBotCardDetails, scopedDeliveredCalls } from './bot-capability-card.js'
import { stripToolCallTags } from '../shared/assistant-text.js'
import { inlineToolSchemaRefs, plainToolSchema } from './tool-schema.js'
import { resolveViewInput, showViewDescription, showViewParameters, viewCardText } from '../deep-view/core.js'
import { BUILTIN_PACKS, install as installBuiltinPacks } from './builtin-packs.js'
import { serviceOf } from './services.js'
import { deniedByAccess, isActiveCard, publicAccessProposal, proposeAccessApproval } from './grant-approvals.js'
import { parseSharedCapabilityId, sharedCapabilityId, sharedSaveId } from './grant-id.js'
import { grantIdentity, parseGrantId } from './grant-records.js'
import { executionBoundaryRefusal, isExecutionCandidate } from './execution-boundary.js'

export const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
export const GROUP_REF = { type: 'string', required: true, description: 'Exact group chat name from list_bots' }

export const CONFIG_PROPOSAL_KEYS = new Set(['permission', 'workDir', 'extraDirs', 'dshAccess', 'secrets', 'capabilities'])
const CONFIG_PROPOSAL_TOP_KEYS = new Set(['bot', 'reason', 'changes'])
const CONFIG_PROPOSAL_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const CONFIG_PROPOSAL_SETTLED_KEEP = 50
const CONFIG_PROPOSAL_REASON_MAX = 500

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function validateConfigProposalDshAccess(raw, opts = {}) {
  if (raw === null) return null
  if (!isPlainObject(raw)) throw new Error('dshAccess must be an object or null.')
  if (Array.isArray(opts.current?.selected) && raw.selected === undefined && raw.mode !== 'inherit') {
    throw new Error('This Bot uses explicit DSH selection. Pass dshAccess.selected with canonical IDs (dsh:tool:<name>, dsh:skill:<name>, dsh:mcp:<server>) instead of legacy allow rules, or set mode: "inherit" explicitly to switch to inheritance.')
  }
  const candidate = raw.selected !== undefined && raw.mode === undefined
    ? { ...raw, mode: 'restrict' }
    : raw
  const normalized = validateDshAccessInput(
    candidate,
    opts.rt ? { rt: opts.rt, ...(opts.toolDefs === undefined ? {} : { toolDefs: opts.toolDefs }) } : {},
  )
  if (Array.isArray(normalized.selected)) {
    for (const entry of normalized.selected) {
      if (entry.startsWith('dsh:tool:')) {
        const toolName = entry.slice('dsh:tool:'.length)
        if (isHardConflictTool(opts.rt, undefined, toolName) || isUnownedConflictTool(opts.rt, undefined, toolName)) {
          throw new Error(`Cannot select hard-conflict tool "${toolName}" in dshAccess.selected.`)
        }
      }
    }
    if (opts.rt && Array.isArray(raw.selected)) {
      for (const item of raw.selected) {
        const trimmed = typeof item === 'string' ? item.trim() : ''
        if (!trimmed.startsWith('dsh:mcp:')) continue
        const rest = trimmed.slice('dsh:mcp:'.length)
        if (rest === '' || rest.includes(':')) continue
        if (!normalized.selected.some(entry => entry.startsWith(`dsh:mcp:${rest}:`))) {
          throw new Error(`Unknown or unavailable DSH MCP server in dshAccess.selected: ${rest}.`)
        }
      }
    }
  }
  return normalized
}

export function validateConfigProposalSecrets(raw, secretsView, targetBotId) {
  if (!isPlainObject(raw)) throw new Error('secrets must be an object with grant and/or revoke arrays.')
  const unknown = Object.keys(raw).filter(key => key !== 'grant' && key !== 'revoke')
  if (unknown.length > 0) {
    throw new Error(`Unsupported secrets keys: ${unknown.join(', ')}. Allowed keys: grant, revoke.`)
  }
  const cleanNames = (field) => {
    const list = raw[field]
    if (list === undefined) return []
    if (!Array.isArray(list)) throw new Error(`secrets.${field} must be an array of key names.`)
    const out = []
    const seen = new Set()
    for (const item of list) {
      if (typeof item !== 'string') throw new Error(`secrets.${field} entries must be strings.`)
      const name = item.trim().toUpperCase()
      if (!CONFIG_PROPOSAL_SECRET_NAME.test(name)) {
        throw new Error(`Invalid secret key name: ${item}. Use capitals, digits, and underscores.`)
      }
      if (!seen.has(name)) {
        seen.add(name)
        out.push(name)
      }
    }
    return out
  }
  const grant = cleanNames('grant')
  const revoke = cleanNames('revoke')
  if (grant.length === 0 && revoke.length === 0) {
    throw new Error('secrets must name at least one key in grant or revoke.')
  }
  const overlap = grant.filter(name => revoke.includes(name))
  if (overlap.length > 0) {
    throw new Error(`Secret keys cannot appear in both grant and revoke: ${overlap.join(', ')}.`)
  }
  const byName = new Map((Array.isArray(secretsView) ? secretsView : []).map(secret => [secret.name, secret]))
  const before = {}
  const after = {}
  for (const name of [...grant, ...revoke]) {
    const secret = byName.get(name)
    if (!secret) throw new Error(`Unknown secret key: ${name}.`)
    const allowed = secret.scope === 'all' || (Array.isArray(secret.scope) && secret.scope.includes(targetBotId))
    before[name] = allowed ? 'allowed' : 'denied'
    after[name] = grant.includes(name) ? 'allowed' : 'denied'
  }
  return { grant, revoke, before, after }
}

export function computeSecretScopeUpdates(entry, secretsView, targetBotId, allBotIds = []) {
  const byName = new Map((Array.isArray(secretsView) ? secretsView : []).map(secret => [secret.name, secret]))
  const updates = []
  for (const [name, desired] of Object.entries(entry?.after ?? {})) {
    const secret = byName.get(name)
    if (!secret) throw new Error(`Secret key ${name} is no longer available.`)
    if (desired !== 'allowed' && desired !== 'denied') {
      throw new Error(`Invalid secret access state for ${name}: ${String(desired)}.`)
    }
    if (desired === 'allowed') {
      if (secret.scope === 'all') continue
      const current = Array.isArray(secret.scope) ? secret.scope : []
      if (current.includes(targetBotId)) continue
      updates.push({ name, scope: [...new Set([...current, targetBotId])] })
    } else {
      if (secret.scope === 'all') {
        updates.push({ name, scope: allBotIds.filter(id => id !== targetBotId) })
      } else {
        const current = Array.isArray(secret.scope) ? secret.scope : []
        if (!current.includes(targetBotId)) continue
        updates.push({ name, scope: current.filter(id => id !== targetBotId) })
      }
    }
  }
  return updates
}

export function buildConfigRiskKeys(changes) {
  const notes = []
  for (const item of Array.isArray(changes) ? changes : []) {
    if (item.key === 'permission') {
      const target = String(item.after ?? '')
      if (/full|danger|never/i.test(target)) {
        notes.push('Grants broader sandbox or automatic approval access. Review carefully before approving.')
      } else {
        notes.push('Changes approval and sandbox restrictions for this Bot.')
      }
    } else if (item.key === 'workDir') {
      notes.push('Changes the Bot\'s primary working folder and filesystem scope.')
    } else if (item.key === 'extraDirs') {
      notes.push('Changes additional folders this Bot is allowed to edit without escalation prompts.')
    } else if (item.key === 'dshAccess') {
      if (item.after === null || (!Array.isArray(item.after?.selected) && item.after?.mode === 'inherit')) {
        notes.push('Updates DSH tool, skill, and plugin access (inherits non-conflicting DSH tools).')
      } else {
        notes.push('Updates DSH tool, skill, and plugin access restrictions.')
      }
    } else if (item.key === 'secrets') {
      const granting = Object.values(item.after ?? {}).some(state => state === 'allowed')
      notes.push(granting
        ? 'Grants or updates access to saved secrets (values are never shown to the Bot).'
        : 'Revokes access to saved secrets for this Bot.')
    }
  }
  return notes
}

export function buildConfigRiskNote(changes) {
  return buildConfigRiskKeys(changes).join(' ')
}

export function publicConfigProposal(proposal) {
  if (!proposal || typeof proposal !== 'object') return null
  if (proposal.kind === 'access') return publicAccessProposal(proposal)
  const changes = Array.isArray(proposal.changes) ? proposal.changes.map(entry => ({ ...entry })) : []
  const hasDsh = changes.some(entry => entry?.key === 'dshAccess')
  return {
    id: proposal.id,
    botId: proposal.botId,
    requestedBy: proposal.requestedBy,
    sessionId: proposal.sessionId,
    ...(proposal.callId ? { callId: proposal.callId } : {}),
    ...(proposal.externalContext !== undefined ? { externalContext: { ...proposal.externalContext } } : {}),
    ...(proposal.runId ? { runId: proposal.runId } : {}),
    ...(proposal.rootWorkId ? { rootWorkId: proposal.rootWorkId } : {}),
    ...(proposal.workId ? { workId: proposal.workId } : {}),
    ...(proposal.threadId ? { threadId: proposal.threadId } : {}),
    ...(proposal.sessionEpoch !== undefined ? { sessionEpoch: proposal.sessionEpoch } : {}),
    ...(proposal.logicalAddress ? { logicalAddress: proposal.logicalAddress } : {}),
    changes,
    ...(Array.isArray(proposal.riskKeys) ? { riskKeys: [...proposal.riskKeys] } : {}),
    riskNote: proposal.riskNote ?? '',
    reason: proposal.reason ?? '',
    status: proposal.status,
    createdAt: proposal.createdAt,
    ...(proposal.settledAt !== undefined ? { settledAt: proposal.settledAt } : {}),
    kind: hasDsh ? 'legacy' : 'config',
    version: Number.isInteger(proposal.version) ? proposal.version : 1,
    ...(proposal.task === true || proposal.kind === 'task' || proposal.taskId !== undefined ? { task: true } : {}),
  }
}

function clonePlainJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        if (typeof item === 'function' || typeof item === 'symbol') continue
        out.push(clonePlainJson(item, seen))
      }
      return out
    }
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
      const cloned = clonePlainJson(entry, seen)
      if (cloned !== undefined) out[key] = cloned
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function detachParameters(parameters) {
  if (parameters === null || typeof parameters !== 'object') return parameters
  try {
    return structuredClone(parameters)
  } catch {
    // Non-cloneable schema properties (e.g. helper functions/symbols) must still
    // produce a detached copy instead of leaking the host's live mutable object.
    return clonePlainJson(parameters)
  }
}

export function projectToolSchemaEntry(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') return undefined
  return {
    name: entry.name,
    description: entry.description,
    parameters: detachParameters(entry.parameters),
    ...(entry.deferLoading === true ? { deferLoading: true } : {}),
  }
}

function rawToolEntriesOf(ctx, agent) {
  const tools = ctx?.tools
  if (typeof tools?.getAll !== 'function') return undefined
  let entries
  try {
    entries = tools.getAll(agent)
  } catch {
    return undefined
  }
  if (!Array.isArray(entries)) return undefined
  // A PTC-rooted host serves `run_code` as its whole model-facing list: the
  // underlying tools never enumerate, so masking and bridging decisions must
  // treat this as non-enumerable (undefined), not as "the Agent serves exactly
  // one tool" — or every bridged and blind-denied tool falls away (#2553).
  if (entries.length === 1 && entries[0] !== null && typeof entries[0] === 'object' && entries[0]?.name === 'run_code') return undefined
  return entries
}

// The model-facing tool schemas an Agent is served via `tools.getAll(scope)`
// (full definitions projected down to schema fields). `undefined` means the
// host offers no enumeration — or it refused this read (e.g. a PTC-rooted host
// whose root is not selected yet) — not that the Agent serves no tools (#2553).
export function toolSchemasOf(ctx, agent) {
  const entries = rawToolEntriesOf(ctx, agent)
  if (entries === undefined) return undefined
  // Only entries with a string name mean anything to the masking callers, and
  // the projected schema is detached from the host's live definition: callers
  // compare and re-register these, so they must not alias or leak a mutable
  // parameters object another fiber rewrites.
  const projected = []
  for (const entry of entries) {
    const schema = projectToolSchemaEntry(entry)
    if (schema !== undefined) projected.push(schema)
  }
  return projected
}

// Lightweight name-only enumeration for masking callers: skips schema
// projection and parameter deep-cloning while preserving the exact same
// PTC non-enumerable contract as `toolSchemasOf` (#3000).
export function toolNamesOf(ctx, agent) {
  const entries = rawToolEntriesOf(ctx, agent)
  if (entries === undefined) return undefined
  const names = new Set()
  for (const entry of entries) {
    if (entry !== null && typeof entry === 'object' && typeof entry.name === 'string') {
      names.add(entry.name)
    }
  }
  return names
}

// Probe a finite set of tool names when bulk enumeration is unavailable (e.g. a
// PTC-rooted host whose bulk list exposes only `run_code`), preserving per-Agent
// scoping and restrictions (#2553). `tools.get(name, scope)` reads only the
// entries of the scope's selected root (a PTC root: only `run_code`), while the
// scope's registrations resolve through `getRegistration(name, scope)` (#2624 P1).
export function toolSchemasByName(ctx, agent, names) {
  const lookup = (tools) => typeof tools?.getRegistration === 'function' ? name => tools.getRegistration(name, agent)
    : typeof tools?.get === 'function' ? name => tools.get(name, agent)
      : undefined
  const get = lookup(ctx?.tools) ?? lookup(agent?.ctx?.tools)
  if (get === undefined) return undefined
  const projected = []
  for (const name of names ?? []) {
    if (typeof name !== 'string' || name === '') continue
    let entry
    try {
      entry = get(name)
    } catch {
      return undefined
    }
    const schema = projectToolSchemaEntry(entry)
    if (schema !== undefined) projected.push(schema)
  }
  return projected
}
const HIDDEN_TOOL_GROUPS = HARD_CONFLICT_TOOL_GROUPS
const HIDDEN_TOOLS = [...HARD_CONFLICT_TOOLS]
const HIDDEN_TOOL_SET = HARD_CONFLICT_TOOLS
const PLUGIN_MANAGER_READ_ACTIONS = new Set(['list_plugins', 'list_bundles', 'list_version_exemptions'])
// DSH's subagent control plugin registers a required `subagent:identity` runtime context
// telling every root Session `Your name is "lead".` after the user message, which overrides
// `bot-identity`. Shadowing it on each Bot Session's scope suppresses it in both `assemble()`
// and `refreshContext()`; `team:identity` covers older DSH builds (#2795).
const HIDDEN_CONTEXTS = new Set(['subagent:identity', 'team:identity'])
const GOAL_REFUSAL = 'Bot chats do not run /goal. To give a group a goal, use Set a goal in its + menu.'
const SCHEDULE_TARGET_TOOLS = ['schedule_create', 'schedule_edit']
const TASK_HIDDEN_GLOBAL_TOOLS = ['cua', 'cua_run_code', 'dsh-cua', 'plugin_manager', ...SCHEDULE_TARGET_TOOLS]
const MAIN_ONLY_TOOLS = BUILTIN_PACKS['team-admin'].tools
const RELAY_ONLY_TOOL = 'group_relay'
const SCHEDULE_TARGET_REFUSAL = 'A Bot’s scheduled tasks run in its own chat. Use target "this_session".'
const GROUP_SCHEDULE_TARGET_REFUSAL = `${SCHEDULE_TARGET_REFUSAL} To create a scheduled message in your current group chat, use group_schedule_create.`
const SCHEDULE_UPDATE_FIELDS = new Set(['id', 'action', 'title', 'prompt', 'rrule', 'target', 'active', 'expectedUpdatedAt'])
const MODE_PARAM = {
  type: 'string',
  enum: ROOM_MODES,
  description: '"everyone" invites every member to answer a plain user message in turn, with the admin first. "admin" (the default) sends a plain user message to the admin, who can assign work with delegate_work. The user can address members with @Name in either mode.',
}
// Roster storage cuts a longer role label, so the tools refuse one rather than save it cut.
function roleProblem(role) {
  if (role === undefined || role === null) return undefined
  const label = String(role).trim()
  return label.length > ROLE_MAX ? `the role label "${label}" is ${label.length} characters long; a role label is at most ${ROLE_MAX}.` : undefined
}
const WORK_DIR_PARAM = { type: 'string', description: 'Full path of the folder to work in, where commands and file tools start. Only when the user asks for it' }
const EXTRA_DIRS_PARAM = { type: 'array', items: { type: 'string' }, description: 'Full paths of more folders to work in besides the working folder, such as other projects; the file tools change files there without asking again. Replaces the list; an empty list removes them. Only when the user asks for it' }
const SECTION_PARAM = { type: 'string', description: 'Sidebar section name to group Bots and group chats that work on the same project together; creates the section if it does not exist' }
const AVATAR_PARAM = {
  type: 'string',
  description: 'Profile picture: a local image path (a relative path starts in your working folder) or a data URL. PNG, JPEG, WebP, or GIF; square, 256x256 recommended, up to 120 KB. Images are not resized.',
}
const WORKING_DIRECTORY_TOOL = 'working_directory'

const oneLine = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export function install(rt) {
  const { ctx, state } = rt
  installBuiltinPacks(rt)
  const withBotSkillGestures = installBotSkills(rt)

  const hasCoordDb = () => rt.coordDb != null && !rt.coordDb.isClosed?.()
  const writableCoordDb = () => hasCoordDb() && rt.coordDb.readonly !== true && rt.readOnly?.() === undefined

  const executionContextOf = (exec) => {
    const sessionId = exec?.agent?.id
    const isExternalPast = typeof sessionId === 'string' && rt.externalPastOwners?.has?.(sessionId) === true
    const ext = typeof sessionId === 'string' ? rt.externalOwners?.get?.(sessionId) : undefined
    const isExternal = ext !== undefined
    const dbWork = typeof sessionId === 'string' ? rt.resolveWorkForSession?.(sessionId, { ensureForeground: false }) : undefined
    const turnInfo = typeof sessionId === 'string' ? rt.live?.get?.(sessionId)?.info : undefined
    const workId = rt.workOf?.(turnInfo) ?? dbWork?.workId
    const rootWorkId = ext?.rootWorkId ?? dbWork?.rootWorkId ?? dbWork?.root_work_id ?? dbWork?.meta?.rootWorkId ?? (dbWork?.externalRunId ? dbWork.workId : undefined)
    const threadId = ext?.threadId
    const sessionEpoch = ext?.sessionEpoch ?? 0
    const logicalAddress = threadId !== undefined ? (rt.externalAddress?.(threadId) ?? `ext:${threadId}`) : undefined
    return {
      sessionId,
      botId: ext?.botId ?? rt.selfOf?.(sessionId),
      isExternal,
      isExternalPast,
      externalRole: ext?.role,
      threadId,
      threadKey: ext?.threadKey ?? rt.state?.externalSessions?.[threadId]?.threadKey,
      callerId: ext?.callerId ?? rt.state?.externalSessions?.[threadId]?.callerId,
      sessionEpoch,
      workId,
      rootWorkId,
      logicalAddress,
    }
  }
  const notifyExternalTransition = (rootWorkId) => {
    if (!rootWorkId || !hasCoordDb()) return
    try {
      const transition = rt.coordDb.evaluateExternalRootTransition?.(rootWorkId)
      if (transition?.changed === true && transition.snapshot) {
        rt.emitExternalRunChanged?.(transition.snapshot)
      }
    } catch { /* best-effort */ }
  }

  const EXTERNAL_WAIT_STATUSES = new Set(['needs_input', 'waiting_approval', 'paused_verification'])
  const EXTERNAL_RUN_STATUSES = new Set(['queued', 'running', 'delegating', 'stopping'])
  const EXTERNAL_ACTIVE_STATUSES = new Set([...EXTERNAL_WAIT_STATUSES, ...EXTERNAL_RUN_STATUSES])
  const TERMINAL_EXTERNAL_WORK_STATUSES = new Set(['done', 'failed', 'stopped'])

  const isActiveThreadCfgProposal = (p, threadId) => {
    if (!p || !p.externalContext || p.externalContext.isSubDelegation) return false
    if (p.externalContext.threadId !== threadId) return false
    if (p.status === 'pending') return true
    return p.kind === 'access'
      && p.status === 'partially_approved'
      && Array.isArray(p.accessItems)
      && p.accessItems.some(item => item?.state === 'pending')
  }

  const extractOpenQuestionWait = (openWaits) => {
    if (!Array.isArray(openWaits)) return null
    const qWait = openWaits.find((item) => {
      if (!item || item.kind !== 'user_question' || typeof item.waitId !== 'string' || item.waitId.trim() === '') return false
      const meta = item.meta && typeof item.meta === 'object' ? item.meta : {}
      const q = typeof meta.question === 'string' ? meta.question.trim() : (typeof meta.prompt === 'string' ? meta.prompt.trim() : '')
      return q !== ''
    })
    if (!qWait) return null
    const meta = qWait.meta && typeof qWait.meta === 'object' ? qWait.meta : {}
    const question = typeof meta.question === 'string' ? meta.question.trim() : String(meta.prompt ?? '').trim()
    const options = (Array.isArray(meta.options) ? meta.options : [])
      .map(opt => (typeof opt === 'string' ? opt : opt?.label))
      .map(label => String(label ?? '').trim())
      .filter(Boolean)
    return {
      waitId: qWait.waitId,
      version: Number.isInteger(meta.version) ? meta.version : 1,
      question,
      options,
    }
  }

  const collectExternalRunRecords = ({ botId, includeArchived = false } = {}) => {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (hasCoordDb() ? rt.coordDb : null)
    const dbReady = Boolean(db && !db.isClosed?.())
    const allApprovals = Array.isArray(rt.approvalsView?.()) ? rt.approvalsView() : []
    const records = []
    const seenRootWorkIds = new Set()

    const buildRecord = (entry, fallbackWork = null) => {
      const entryBotId = entry?.botId ?? fallbackWork?.botId
      const bot = entryBotId ? rt.botOf?.(entryBotId) : undefined
      if (!bot) return null
      if (botId !== undefined && bot.id !== botId) return null
      const archived = entry?.archivedAt != null
      if (archived && !includeArchived) return null
      const threadId = typeof entry?.threadId === 'string' && entry.threadId.trim() !== ''
        ? entry.threadId.trim()
        : (typeof fallbackWork?.logicalAddress === 'string' && fallbackWork.logicalAddress.startsWith('ext:')
            ? fallbackWork.logicalAddress.slice(4)
            : '')
      const rootWorkId = (typeof entry?.rootWorkId === 'string' && entry.rootWorkId.trim() !== '' ? entry.rootWorkId.trim() : '')
        || (typeof fallbackWork?.workId === 'string' && fallbackWork.workId.trim() !== '' ? fallbackWork.workId.trim() : '')
        || null
      if (rootWorkId) seenRootWorkIds.add(rootWorkId)
      let work = fallbackWork
      let openWaits = []
      let treeWorks = []
      let requestPreview = ''
      if (dbReady && rootWorkId) {
        try {
          if (!work && typeof db.getWork === 'function') work = db.getWork(rootWorkId) ?? null
          if (work && typeof db.listWaits === 'function') {
            openWaits = db.listWaits({ workId: rootWorkId, status: 'open', limit: 50 }) ?? []
          }
          if (work && typeof db.listExternalTreeWorks === 'function') {
            treeWorks = db.listExternalTreeWorks(rootWorkId) ?? []
          }
          if (work
            && !oneLine(entry?.preview, 140)
            && !oneLine(work.resultSummary || work.externalReplyMeta?.replyText, 140)
            && typeof db.latestInboxPreview === 'function') {
            requestPreview = db.latestInboxPreview(rootWorkId) ?? ''
          }
        } catch {
          openWaits = []
          treeWorks = []
          requestPreview = ''
        }
      }
      const activeSubWorks = treeWorks.filter(w => w && w.workId !== rootWorkId && !TERMINAL_EXTERNAL_WORK_STATUSES.has(w.status))
      const activeSubBots = [...new Set(activeSubWorks.map(w => rt.botOf?.(w.botId)?.name ?? w.botId).filter(Boolean))]
      const openQuestionWait = extractOpenQuestionWait(openWaits)
      const pendingApprovals = allApprovals.filter(a => a
        && a.answerable !== false
        && a.externalContext
        && ((rootWorkId && a.externalContext.rootWorkId === rootWorkId)
          || (!a.externalContext.isSubDelegation && threadId !== '' && a.externalContext.threadId === threadId)))
      const hasThreadCfg = threadId !== '' && (state.configProposals?.[bot.id] ?? []).some(p => isActiveThreadCfgProposal(p, threadId))
      const sessionId = (typeof entry?.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null)
        ?? (typeof work?.sessionId === 'string' && work.sessionId !== '' ? work.sessionId : null)
      const turnLive = Boolean(sessionId && rt.live?.get?.(sessionId)?.turn !== undefined)
      let status = 'idle'
      if (work) {
        if (work.status === 'done') status = 'completed'
        else if (work.status === 'failed') status = 'failed'
        else if (work.status === 'stopped') status = 'stopped'
        else if (work.status === 'stopping') status = 'stopping'
        else if (work.status === 'paused' || work.status === 'needs_verification') status = 'paused_verification'
        else if (openQuestionWait !== null) status = 'needs_input'
        else if (pendingApprovals.length > 0 || hasThreadCfg || openWaits.some(w => w?.kind === 'approval' || w?.kind === 'secret')) status = 'waiting_approval'
        else if (activeSubWorks.length > 0 || openWaits.some(w => w?.kind === 'call' || w?.kind === 'ask' || w?.kind === 'worker')) status = 'delegating'
        else if (work.status === 'running' || turnLive) status = 'running'
        else status = 'queued'
      } else if (pendingApprovals.length > 0 || hasThreadCfg) {
        status = 'waiting_approval'
      } else if (turnLive) {
        status = 'running'
      }
      const runId = work?.externalRunId ?? work?.external_run_id ?? work?.meta?.external?.runId ?? null
      const caller = String(entry?.callerName || work?.meta?.callerName || entry?.callerId || work?.meta?.external?.callerId || '').trim()
      const threadKey = String(entry?.threadKey || '').trim()
      const rawPreview = openQuestionWait?.question
        || (status === 'failed' ? (work?.error?.message ?? (typeof work?.error === 'string' ? work.error : '')) : '')
        || (status === 'completed' ? (work?.resultSummary || work?.externalReplyMeta?.replyText || '') : '')
        || entry?.preview
        || requestPreview
        || work?.resultSummary
        || work?.externalReplyMeta?.replyText
        || ''
      const updatedAt = Math.max(entry?.updatedAt ?? 0, work?.updatedAt ?? 0)
      return {
        botId: bot.id,
        botName: bot.name,
        threadId,
        threadKey,
        caller,
        sessionId,
        rootWorkId,
        runId,
        status,
        archived,
        updatedAt,
        preview: oneLine(rawPreview, 140),
        openQuestionWait,
        pendingApprovals,
        hasThreadCfg,
        activeSubBots,
        hasActiveChildren: activeSubWorks.length > 0,
        threadEntry: entry ?? null,
        work,
      }
    }

    for (const entry of Object.values(state.externalSessions ?? {})) {
      if (!entry || (entry.role ?? 'root') !== 'root') continue
      const rec = buildRecord(entry)
      if (rec) records.push(rec)
    }

    if (dbReady) {
      try {
        const works = botId !== undefined && typeof db.listExternalWorksByBot === 'function'
          ? db.listExternalWorksByBot(botId)
          : (typeof db.listWorks === 'function' ? db.listWorks({ activeOnly: true, limit: 500 }) : [])
        for (const w of Array.isArray(works) ? works : []) {
          if (!w || w.originKind !== 'external') continue
          if (w.workId !== (w.rootWorkId ?? w.workId)) continue
          if (TERMINAL_EXTERNAL_WORK_STATUSES.has(w.status)) continue
          if (seenRootWorkIds.has(w.workId)) continue
          const rec = buildRecord(null, w)
          if (rec) records.push(rec)
        }
      } catch { /* best-effort */ }
    }

    const rankOf = rec => (rec.archived ? 3 : EXTERNAL_WAIT_STATUSES.has(rec.status) ? 0 : EXTERNAL_RUN_STATUSES.has(rec.status) ? 1 : 2)
    records.sort((a, b) => (
      rankOf(a) - rankOf(b)
      || b.updatedAt - a.updatedAt
      || (a.threadId || a.rootWorkId || '').localeCompare(b.threadId || b.rootWorkId || '')
    ))
    return records
  }

  const formatExternalRecordSummary = (rec) => {
    const label = [rec.caller, rec.threadKey || rec.threadId].filter(Boolean).join(' · ') || rec.rootWorkId || 'external'
    const ids = [
      rec.threadId ? `thread=${rec.threadId}` : '',
      rec.runId ? `run=${rec.runId}` : '',
      rec.rootWorkId ? `work=${rec.rootWorkId}` : '',
    ].filter(Boolean).join(', ')
    const stamp = rec.updatedAt ? rt.clock?.(rec.updatedAt) : ''
    const head = `- ${rec.botName} · ${label} (${rec.status}${stamp ? `, ${stamp}` : ''}${ids ? `; ${ids}` : ''})`
    const extras = []
    if (rec.openQuestionWait) {
      const opts = rec.openQuestionWait.options.length > 0 ? ` [${rec.openQuestionWait.options.join(' / ')}]` : ''
      extras.push(`  waiting_question: wait=${rec.openQuestionWait.waitId} — ${oneLine(rec.openQuestionWait.question, 160)}${opts}`)
    }
    if (rec.pendingApprovals.length > 0) {
      const labels = rec.pendingApprovals.map(a => a.tool || 'approval').slice(0, 4).join(', ')
      extras.push(`  pending_approvals: ${rec.pendingApprovals.length} (${labels})`)
    } else if (rec.hasThreadCfg) {
      extras.push('  pending_approvals: config proposal waiting on the user')
    }
    if (rec.activeSubBots.length > 0) {
      extras.push(`  active_sub_bots: ${rec.activeSubBots.join(', ')}`)
    }
    if (rec.preview && !rec.openQuestionWait) {
      extras.push(`  preview: ${rec.preview}`)
    }
    return extras.length > 0 ? `${head}\n${extras.join('\n')}` : head
  }

  const EXTERNAL_CROSS_BOT_REFUSAL = 'Only the Main Bot (Chief) can manage another Bot\'s external runs. Leave out bot to manage your own external runs, or ask Chief with delegate_work.'

  const resolveExternalTarget = (rawTarget, { botFilter, scopedBotId, preferOpenQuestion = false, implicitSelf = false } = {}) => {
    const clean = String(rawTarget ?? '').trim()
    if (!implicitSelf && clean === '') return { error: 'Specify an external runId, threadId, rootWorkId, waitId, threadKey, or Bot name.' }
    let filterBot
    if (botFilter !== undefined && String(botFilter).trim() !== '') {
      filterBot = rt.findBot(String(botFilter).trim())
      if (filterBot === undefined) return { error: `No Bot named ${botFilter}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}` }
      if (scopedBotId !== undefined && filterBot.id !== scopedBotId) refuse(EXTERNAL_CROSS_BOT_REFUSAL)
    }
    const targetBotId = scopedBotId ?? filterBot?.id
    const records = collectExternalRunRecords({ botId: targetBotId, includeArchived: false })
    const matchIn = (pool) => {
      const byRunId = pool.filter(r => r.runId === clean)
      const resolvedWork = rt.resolveWork?.(clean)
      const resolvedExtRootId = resolvedWork?.dbWork?.originKind === 'external'
        ? (resolvedWork.dbWork.rootWorkId ?? resolvedWork.dbWork.meta?.rootWorkId ?? (resolvedWork.dbWork.externalRunId ? resolvedWork.dbWork.workId : undefined))
        : undefined
      const byRootWorkId = pool.filter(r => r.rootWorkId === clean || (resolvedExtRootId !== undefined && r.rootWorkId === resolvedExtRootId))
      const byWaitId = pool.filter(r => r.openQuestionWait?.waitId === clean)
      const byThreadId = pool.filter(r => r.threadId === clean)
      const needle = clean.toLowerCase().replace(/\s+/g, ' ')
      const byKeyOrLabel = pool.filter((r) => {
        if (r.threadKey && r.threadKey.toLowerCase() === needle) return true
        if (!r.caller || !r.threadKey) return false
        return [
          `${r.caller} · ${r.threadKey}`,
          `${r.caller}/${r.threadKey}`,
          `${r.caller} / ${r.threadKey}`,
          `${r.caller}:${r.threadKey}`,
        ].some(label => label.toLowerCase().replace(/\s+/g, ' ') === needle)
      })
      const botMatch = rt.findBot(clean)
      const byBot = botMatch && (!filterBot || botMatch.id === filterBot.id)
        ? pool.filter(r => r.botId === botMatch.id)
        : []
      return { byRunId, byRootWorkId, byWaitId, byThreadId, byKeyOrLabel, byBot, botMatch, resolvedWork }
    }

    let candidates
    if (implicitSelf) {
      if (records.length === 0) {
        return { error: 'No matching external thread or run found for your Bot. Call list_external_runs(status: "all") to inspect external threads.' }
      }
      candidates = records
    } else {
      const m = matchIn(records)
      const aliasMatches = (m.byKeyOrLabel.length > 0 && m.byBot.length > 0)
        ? [...new Set([...m.byKeyOrLabel, ...m.byBot])]
        : (m.byKeyOrLabel.length > 0 ? m.byKeyOrLabel : m.byBot)
      candidates = m.byRunId.length > 0 ? m.byRunId
        : m.byRootWorkId.length > 0 ? m.byRootWorkId
          : m.byWaitId.length > 0 ? m.byWaitId
            : m.byThreadId.length > 0 ? m.byThreadId
              : aliasMatches

      if (candidates.length === 0) {
        if (scopedBotId !== undefined) {
          if (m.botMatch && m.botMatch.id !== scopedBotId) refuse(EXTERNAL_CROSS_BOT_REFUSAL)
          const directWork = m.resolvedWork?.dbWork ?? rt.coordDb?.getWork?.(clean) ?? rt.coordDb?.getWorkByExternalRunId?.(clean)
          if (directWork && directWork.originKind === 'external' && directWork.botId !== scopedBotId) {
            refuse(EXTERNAL_CROSS_BOT_REFUSAL)
          }
          const foreign = matchIn(collectExternalRunRecords({ includeArchived: false }))
          const foreignExact = [...foreign.byRunId, ...foreign.byRootWorkId, ...foreign.byWaitId, ...foreign.byThreadId]
          if (foreignExact.some(r => r.botId !== scopedBotId)) refuse(EXTERNAL_CROSS_BOT_REFUSAL)
        }
        return { error: `No matching external thread or run found for "${clean}". Call list_external_runs to inspect available external runs.` }
      }
    }
    if (candidates.length === 1) return { record: candidates[0] }

    const narrowed = preferOpenQuestion
      ? candidates.filter(r => r.openQuestionWait !== null)
      : candidates.filter(r => EXTERNAL_ACTIVE_STATUSES.has(r.status))
    if (narrowed.length === 1) return { record: narrowed[0] }
    const shown = (narrowed.length > 1 ? narrowed : candidates).slice(0, 10)
    const lines = shown.map(r => (
      preferOpenQuestion && r.openQuestionWait
        ? `- wait=${r.openQuestionWait.waitId} · ${r.botName} · ${[r.caller, r.threadKey || r.threadId].filter(Boolean).join(' · ')} — ${oneLine(r.openQuestionWait.question, 120)}`
        : `- ${r.runId ? `run=${r.runId}` : `work=${r.rootWorkId ?? 'none'}`} · thread=${r.threadId || 'none'} · ${r.botName} · ${[r.caller, r.threadKey].filter(Boolean).join(' · ')} (${r.status})`
    ))
    const label = clean || rt.botOf(scopedBotId)?.name || 'your Bot'
    return {
      error: `Multiple external runs matched "${label}". Specify an exact ${preferOpenQuestion ? 'waitId, threadId, or runId' : 'runId, rootWorkId, or threadId'}:\n${lines.join('\n')}`,
    }
  }

  const yieldTurn = (exec, reason) => {
    if (typeof rt.yieldToolTurn === 'function') rt.yieldToolTurn(exec, reason)
    else exec.concludeTurn?.()
  }

  const callerBot = exec => rt.botOf(rt.selfOf(exec.agent?.id))
  // A photo the user names for a Bot or a group: the same input and checks either way.
  const readPhoto = (input, exec) => readAvatar(String(input), {
    baseDir: rt.sessionFolder?.(exec.agent?.session ?? exec.agent),
    isData: rt.inData,
  })
  const callerRoom = (exec) => {
    const roomId = (rt.groupOwners.get(exec.agent?.id) ?? rt.pastOwners?.get(exec.agent?.id))?.roomId
    return roomId ? { fromRoomId: roomId } : {}
  }
  const callerPart = (exec) => {
    const sessionId = exec.agent?.id
    return sessionId === undefined || callerRoom(exec).fromRoomId !== undefined ? {} : { fromPart: sessionId }
  }
  const callerImOrigin = (exec) => {
    const sessionId = exec.agent?.id
    if (sessionId === undefined) return undefined
    return rt.taskBySession?.(sessionId)?.task?.imOrigin
  }

  const sectionNameOf = id => (state.sections ?? []).find(sec => sec.id === id)?.name

  const roomLine = (room, self, extCtx) => {
    const members = room.members.map(rt.botOf).filter(bot => bot && isDelegationCandidateVisible(rt, self, bot, extCtx))
      .map(bot => `${bot.name}${bot.id === room.admin ? ' (admin)' : ''}${bot.id === self ? ' (you)' : ''}`)
    const section = sectionNameOf(room.sectionId)
    const parts = [
      `members: ${members.join(', ')}`,
      section ? `section: ${section}` : '',
      room.mode === 'admin' && room.admin ? 'plain messages go to the admin first' : 'every member replies in turn',
      room.notice ? `notice: ${room.notice.split('\n')[0].slice(0, 100)}` : '',
      room.workDir ? `members work in ${room.workDir} here` : '',
      room.extraDirs?.length ? `members also work in ${room.extraDirs.join(', ')} here` : '',
      room.permission ? `members work with the ${room.permission} permissions here` : '',
      room.goal !== undefined ? `goal: "${room.goal.title}" (${room.goal.status}${room.goal.status === 'active' || room.goal.status === 'paused' ? `, stage ${Math.min(room.goal.current + 1, room.goal.stages.length)}/${room.goal.stages.length}` : ''})` : '',
    ].filter(Boolean)
    return `- "${room.name}" — ${parts.join('; ')}`
  }
  const visibleRooms = self => Object.values(state.rooms).filter(room => rt.isMain(self) || room.members.includes(self))
  const visibleTeamBots = (self, extCtx) => Object.values(state.bots).filter(candidate => isDelegationCandidateVisible(rt, self, candidate, extCtx))
  const teamNames = (self, extCtx) => (self === undefined && extCtx === undefined ? Object.values(state.bots) : visibleTeamBots(self, extCtx)).map(bot => bot.name).join(', ')
  const groupNames = self => visibleRooms(self).map(room => `"${room.name}"`).join(', ') || 'none'
  const pickRoom = (ref, self) => {
    const matches = rt.findRooms(ref).filter(room => visibleRooms(self).includes(room))
    if (matches.length === 1) return { room: matches[0] }
    if (matches.length > 1) return { error: `Several group chats are called "${unquote(ref)}". Rename one first.` }
    return { error: `No group chat called "${unquote(ref)}" that you can see. Groups: ${groupNames(self)}.` }
  }

  const threadBotIdsOf = (self, extCtx, sessionId) => {
    const ids = new Set()
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (hasCoordDb() ? rt.coordDb : null)
    if (!db || db.isClosed?.() || !self) return ids
    try {
      const callerRoomId = extCtx?.isExternal
        ? undefined
        : (sessionId ? rt.groupOwners?.get?.(sessionId)?.roomId : undefined)
      const turnInfo = sessionId ? rt.live?.get?.(sessionId)?.info : undefined
      const currentWorkId = extCtx?.isExternal || callerRoomId !== undefined
        ? undefined
        : (rt.workOf?.(turnInfo)
          ?? rt.resolveWorkForSession?.(sessionId, { ensureForeground: false })?.workId
          ?? db.getForegroundWork?.(self)?.workId)
      const calls = scopedDeliveredCalls(rt, {
        selfId: self,
        isExternal: extCtx?.isExternal === true,
        externalRootWorkId: extCtx?.rootWorkId,
        roomId: callerRoomId,
        sessionId,
        currentWorkId,
        strictThread: !extCtx?.isExternal && callerRoomId === undefined,
        limit: 200,
      })
      for (const call of calls) {
        if (call?.calleeBotId && call.calleeBotId !== self) ids.add(call.calleeBotId)
      }
    } catch { /* best-effort */ }
    return ids
  }

  const botLine = (bot, self, extCtx, threadBotIds, liveSurface) => {
    const model = bot.appliedModel ?? bot.model
    const section = sectionNameOf(bot.sectionId)
    const tags = [bot.role, section ? `section "${section}"` : '', model ? `model ${model}` : '', bot.workDir ? `works in ${bot.workDir}` : '', bot.extraDirs?.length ? `also works in ${bot.extraDirs.join(', ')}` : '', rt.isMain(bot.id) ? 'Main Bot' : '', bot.id === self ? 'you' : ''].filter(Boolean).join(', ')
    const job = bot.instructions ? ` — ${bot.instructions.split('\n')[0].slice(0, 120)}` : ''
    const details = renderBotCardDetails(rt, bot, {
      selfId: self,
      isExternal: extCtx?.isExternal === true,
      externalRootWorkId: extCtx?.rootWorkId,
      threadBotIds,
      liveSurface,
    })
    const detailBlock = details ? `\n${details}` : ''
    let extHint = ''
    let selfExtLine = ''
    if (!extCtx?.isExternal && (bot.id === self || rt.isMain(self))) {
      const extRecords = collectExternalRunRecords({ botId: bot.id })
      const extWaiting = extRecords.filter(r => EXTERNAL_WAIT_STATUSES.has(r.status)).length
      const extRunning = extRecords.filter(r => EXTERNAL_RUN_STATUSES.has(r.status)).length
      const extParts = []
      if (extWaiting > 0) extParts.push(`${extWaiting} external run${extWaiting === 1 ? '' : 's'} waiting`)
      if (extRunning > 0) extParts.push(`${extRunning} external run${extRunning === 1 ? '' : 's'} active`)
      if (extParts.length > 0) {
        if (bot.id === self) selfExtLine = `\n  external: ${extParts.join(', ')} — call list_external_runs`
        else extHint = `; ${extParts.join(', ')} — call list_external_runs`
      }
    }
    const now = bot.id === self ? '' : `\n  now: ${rt.statusOf(bot.id, extCtx?.isExternal ? { isExternal: true, externalRootWorkId: extCtx.rootWorkId } : undefined)}${extHint}`
    return `- ${bot.name}${tags ? ` (${tags})` : ''}${job}${detailBlock}${selfExtLine}${now}`
  }
  const listScope = (args, self, extCtx, threadBotIds, scopeCtx = {}) => {
    const all = visibleTeamBots(self, extCtx)
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    const bot = args.bot ? rt.findBot(args.bot) : undefined
    if (args.bot && (bot === undefined || !isDelegationCandidateVisible(rt, self, bot, extCtx))) {
      return { error: `No Bot named ${args.bot}. Team: ${teamNames(self, extCtx)}` }
    }
    const filterByQuery = (pool) => {
      const eligible = pool.filter(candidate => candidate.id !== self)
      const matches = rankBotsForQuery(rt, eligible, query, {
        selfId: self,
        isExternal: extCtx?.isExternal === true,
        externalRootWorkId: extCtx?.rootWorkId,
        roomId: scopeCtx.roomId,
        sessionId: scopeCtx.sessionId,
        threadBotIds,
        liveSurface: scopeCtx.liveSurface,
      })
      if (matches.length === 0) {
        return { error: `No matching Bots found for "${query}". Available Bots: ${eligible.map(candidate => candidate.name).join(', ') || 'none'}.` }
      }
      return { bots: matches }
    }
    const unfilteredHint = !args.bot && !args.group && query === '' && all.filter(candidate => candidate.id !== self).length > 10
      ? 'Tip: pass query="<task>" to narrow candidates.'
      : undefined
    if (extCtx?.isExternal) {
      if (args.group) return { error: 'External sessions cannot list group chats.' }
      if (query !== '' && bot === undefined) {
        const matched = filterByQuery(all)
        if (matched.error !== undefined) return matched
        return { bots: matched.bots, rooms: [], none: 'Group chats: hidden in external sessions.' }
      }
      return { bots: bot ? [bot] : all, rooms: [], none: 'Group chats: hidden in external sessions.', ...(unfilteredHint ? { hint: unfilteredHint } : {}) }
    }
    if (!args.group) {
      const rooms = visibleRooms(self).filter(room => bot === undefined || room.members.includes(bot.id))
      if (query !== '' && bot === undefined) {
        const matched = filterByQuery(all)
        if (matched.error !== undefined) return matched
        return { bots: matched.bots, rooms, none: 'Group chats: none you can see.' }
      }
      return { bots: bot ? [bot] : all, rooms, none: bot ? `Group chats: ${bot.name} is in none you can see.` : 'Group chats: none you can see.', ...(unfilteredHint ? { hint: unfilteredHint } : {}) }
    }
    const { room, error } = pickRoom(args.group, self)
    if (error !== undefined) return { error }
    const members = all.filter(member => room.members.includes(member.id))
    if (bot !== undefined && !room.members.includes(bot.id)) return { error: `${bot.name} is not in group "${room.name}". Members: ${members.map(member => member.name).join(', ')}` }
    if (query !== '' && bot === undefined) {
      const matched = filterByQuery(members)
      if (matched.error !== undefined) return matched
      return { bots: matched.bots, rooms: [room] }
    }
    return { bots: bot ? [bot] : members, rooms: [room] }
  }

  rt.teamTools.push(defineTool({
    name: 'list_bots',
    description: 'List every Bot on the user\'s team with its role, what it does and what it is doing right now, and the group chats you can see. Give bot or group to list only that Bot or that group\'s members; with both, the Bot must be in the group.',
    parameters: {
      bot: { type: 'string', description: 'Exact name of one Bot to list, with the group chats you can see that it is in' },
      group: { type: 'string', description: 'Exact group chat name: list only its members and that group' },
      query: { type: 'string', description: 'Optional task goal, keywords, or required capability to filter and rank the best matching Bots.' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const extCtx = executionContextOf(exec)
      if (extCtx.isExternalPast) return 'This external session segment is archived.'
      const self = rt.selfOf(exec.agent?.id)
      if (Object.keys(state.bots).length === 0) return 'No Bots yet.'
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      const needAffinity = extCtx.isExternal || query !== ''
      const threadBotIds = needAffinity ? threadBotIdsOf(self, extCtx, exec.agent?.id) : undefined
      // Show thread affinity on external threads (real rootWorkId) and on query-ranked
      // internal discovery; omit it on unfiltered internal listings to preserve exact
      // bare-Bot output expected by legacy callers/tests.
      const displayThreadBotIds = threadBotIds
      const callerRoomId = extCtx.isExternal ? undefined : (exec.agent?.id ? rt.groupOwners?.get?.(exec.agent.id)?.roomId : undefined)
      const liveSurface = await readLiveCapabilitySurface(rt)
      const { bots, rooms, none, hint, error } = listScope(args, self, extCtx, threadBotIds, { roomId: callerRoomId, sessionId: exec.agent?.id, liveSurface })
      if (error !== undefined) return error
      const lines = [
        'Bots:',
        ...bots.map(bot => botLine(bot, self, extCtx, displayThreadBotIds, liveSurface)),
        '',
        rooms.length === 0 ? none : 'Group chats:',
        ...rooms.map(room => roomLine(room, self, extCtx)),
      ]
      if (hint) lines.push(hint)
      return lines.join('\n')
    },
  }))

  const activeSessions = (botId) => {
    const bot = rt.botOf(botId)
    const own = bot === undefined ? [rt.chatOf(botId)] : ownChatSessions(bot)
    const running = [...new Set([...own, ...rt.groupSessionsOf(botId)])]
      .filter(sessionId => sessionId !== undefined && rt.live.get(sessionId)?.turn !== undefined)
    return { running, idle: running.length === 0 }
  }
  const whereOf = (sessionId) => {
    const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
    if (room) return `group "${room.name}"`
    if (rt.taskOwners?.has(sessionId)) return 'a background task'
    return 'its own chat'
  }
  const refuse = (message) => { throw new Error(message) }

  // Active works in `rt.coordDb` that the calling turn is executing.
  const worksOf = (exec) => {
    const sid = exec.agent?.id
    const turn = rt.live.get(sid)
    const task = rt.taskBySession?.(sid)?.task
    const taskWork = task?.workId ?? task?.exchangeId
    const dbWork = rt.resolveWorkForSession?.(sid, { ensureForeground: false })?.workId
    return [...new Set([rt.workOf?.(turn?.info), taskWork, dbWork].filter(Boolean))]
  }
  const tooLong = text => `Not sent: the message has ${text.length} characters, more than ${MESSAGE_INLINE_MAX}, and this DeepSeek Harness cannot send it as a file. Write it to a file in your working folder and send its path instead.`

  const groupRefusal = (room, sender, target) => {
    if (room.members.includes(target.id)) return undefined
    const add = rt.isMain(sender.id) || rt.isAdminOf(room, sender.id) ? ', or add it yourself with update_group first' : ''
    return `Not sent: ${target.name} is not in "${room.name}", and work for this group stays in it. Ask the user to add ${target.name} to the group${add}.`
  }

  const callInGroup = async (room, sender, target, message, follows, { worked = false, callerExchangeId, callerId, parentBatchKey, parentWorkId, returnAddress } = {}) => {
    if (waitsOnMember(rt.coordDb ?? state.roomBatches, room.id, sender.id, target.id, { callerWorkId: parentWorkId })) {
      refuse(`Not sent: ${target.name} is already waiting for your result. Write the result or blocking question in your reply, or use ask_back.`)
    }
    const call = `@${target.name}`
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const alreadyCalls = mentionSpans(message, everyone).some(span => !span.all && span.bot?.id === target.id)
    const posted = await rt.postToRoom(room, sender, alreadyCalls ? message : `${call} ${message}`, {
      progress: true,
      explicitDelegate: true,
      ...(worked ? { worked: true } : {}),
      ...(callerExchangeId ? { callerExchangeId } : {}),
      ...(callerId ? { callerId } : {}),
      ...(parentBatchKey ? { parentBatchKey } : {}),
      ...(parentWorkId ? { parentWorkId } : {}),
      ...(returnAddress ? { returnAddress } : {}),
      route: { ...roomRequest([target.id]), expectsResult: true, ...(follows ? { follows } : {}) },
    })
    if (posted?.paused === true) {
      return { receipt: `Paused in "${room.name}": no progress detected on this chain. The call to ${target.name} waits until the user continues or writes in the group.` }
    }
    // A fully duplicate post woke nobody: the exact same task is already executing, so no
    // group child work exists and NO result can ever come back. The reply must say exactly
    // that — persisting "Its result returns in the group" as the request's `delivered`
    // receipt would be a promise nothing keeps.
    if (posted?.duplicate === true) {
      return {
        duplicate: true,
        receipt: `Not sent again: ${target.name} is already executing this exact task, so nothing new started in "${room.name}" and no result returns from it. Your message stands in the group, where its members read it.`,
      }
    }
    return { receipt: `Called ${target.name} in "${room.name}". Its result returns in the group. Nothing went to its own chat.` }
  }

  const calledInPosts = new Map()
  const inFlightDelegations = new Map()
  const nameList = value => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、]/) : [])
    .map(item => String(item ?? '').trim()).filter(Boolean)
  const reserveDelegation = (botId) => {
    inFlightDelegations.set(botId, (inFlightDelegations.get(botId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (inFlightDelegations.get(botId) ?? 1) - 1
      if (next <= 0) inFlightDelegations.delete(botId)
      else inFlightDelegations.set(botId, next)
    }
  }
  const pickDelegationTarget = (candidates, extCtx) => {
    if (candidates.length <= 1) {
      const chosen = candidates[0]
      return { chosen, switchedFrom: undefined, release: reserveDelegation(chosen.id) }
    }
    const loadOpts = extCtx?.isExternal ? { isExternal: true, externalRootWorkId: extCtx.rootWorkId } : undefined
    const scored = candidates.map((bot, index) => {
      const load = rt.botLoadOf?.(bot.id, loadOpts) ?? { idle: true, blocked: false, activeCount: 0 }
      const effectiveActive = (load.activeCount ?? 0) + (inFlightDelegations.get(bot.id) ?? 0)
      const effectiveIdle = !load.blocked && effectiveActive === 0
      return { bot, index, blocked: Boolean(load.blocked), effectiveActive, effectiveIdle }
    })
    const picked = scored.find(entry => entry.effectiveIdle) ?? [...scored].sort((a, b) => (
      Number(a.blocked) - Number(b.blocked)
      || a.effectiveActive - b.effectiveActive
      || a.index - b.index
    ))[0]
    const chosen = picked.bot
    let switchedFrom
    if (chosen.id !== candidates[0].id) {
      const primaryStatus = !extCtx?.isExternal ? rt.statusOf?.(candidates[0].id) : undefined
      switchedFrom = {
        name: candidates[0].name,
        status: primaryStatus && primaryStatus !== 'idle' ? primaryStatus : 'busy',
      }
    }
    return { chosen, switchedFrom, release: reserveDelegation(chosen.id) }
  }
  const keptUp = new Map()
  const turnOf = exec => rt.live.get(exec.agent?.id)?.turn

  const upstreamRefusal = (exec, sender, target, said, args) => {
    const plain = `Not sent: ${target.name} is waiting for the result of the work you are doing, and your answer reaches it by itself once everything you handed on is back.`
    const turn = rt.live.get(exec.agent?.id)
    const workId = rt.workOf?.(turn?.info) ?? rt.resolveWorkForSession?.(exec.agent?.id, { ensureForeground: false })?.workId
    const resolved = workId ? rt.resolveWork?.(workId) : undefined
    const asker = resolved !== undefined && rt.ownsWork?.(sender.id, workId) ? rt.botOf(resolved.work.from) : undefined
    const answers = asker !== undefined && (args.deliver_to ?? args.reply_to) !== 'user' && args.when !== 'queue' && rt.upstreamOf([workId]).has(target.id)
    if (!answers) return `${plain} Finish the work and end your turn; to ask ${target.name} a blocking question, call ask_back.`
    const to = asker.id === target.id ? target.name : `${asker.name} as your answer, and reaches ${target.name} with ${asker.name}'s answer`
    if (turn?.texts?.slice(turn.shown ?? 0).join('').trim() !== '') {
      return `${plain} Your message was not kept: this turn already wrote text, and that goes up to ${to}. Write the message in your final answer, or call ask_back if you need input.`
    }
    const before = keptUp.get(exec.agent?.id)
    const again = before?.turn === turn?.turn && before?.work === workId
    const replacedEarlier = !again && rt.hasHeldWork?.(workId) === true
    const text = again ? `${before.text}\n\n${said}` : said
    for (const [id, kept] of keptUp) if (rt.live.get(id)?.turn !== kept.turn) keptUp.delete(id)
    keptUp.set(exec.agent?.id, { turn: turn?.turn, work: workId, text: text.slice(0, TEXT_KEPT + 1) })
    rt.holdWork?.(workId, text)
    const cut = text.length > TEXT_KEPT
    const kept = again
      ? `Your message was kept as your answer, after what was kept before in this turn${cut ? `, but only the first ${TEXT_KEPT} characters of all of it` : ''}.`
      : replacedEarlier
        ? `${cut ? `Only its first ${TEXT_KEPT} characters were` : 'Your message was'} kept as your answer, in place of what was kept for this work before this turn.`
        : `${cut ? `Only its first ${TEXT_KEPT} characters were` : 'Your message was'} kept as your answer.`
    const whole = cut ? ' To send all of it, write it in full as your answer.' : ''
    return `${plain} ${kept}${whole} If you end your turn without writing any text, ${cut ? 'that part' : 'it'} goes up to ${to}; any text you write for this work from now on goes up instead.`
  }

  // Sends a zero-wake silent note via `rt.coordDb` + `rt.dispatchNote` (D1).
  async function sendSilentNote({ senderId, senderName, targetId, targetSession, targetAddress, targetWorkId, role = 'note', text, files = [], length, workRef, senderAddress, dedupKey }) {
    const exchangeId = randomUUID()
    const key = dedupKey ?? `${role}:${exchangeId}`
    const targetIsExternal = (typeof targetAddress === 'string' && targetAddress.startsWith('ext:'))
      || (typeof targetSession === 'string' && (rt.externalOwners?.has?.(targetSession) === true || rt.externalPastOwners?.has?.(targetSession) === true))
    if (targetIsExternal && (typeof targetAddress !== 'string' || !targetAddress.startsWith('ext:'))) {
      return undefined
    }
    const targetAddr = targetIsExternal ? targetAddress : foregroundAddress(targetId)
    const resolvedSession = targetSession ?? (targetIsExternal ? undefined : (rt.resolveLogicalSession?.(targetAddr) ?? rt.chatOf(targetId)))
    const extThreadId = targetIsExternal && typeof targetAddr === 'string' && targetAddr.startsWith('ext:')
      ? targetAddr.slice('ext:'.length)
      : undefined
    const extEntry = extThreadId !== undefined
      ? (rt.own?.(state.externalSessions, extThreadId) ?? state.externalSessions?.[extThreadId])
      : undefined
    const header = role === 'cancelled'
      ? `[Work${workRef ? ` #${workRef}` : ''} cancelled by ${senderName} · no reply needed]`
      : role === 'stopped'
        ? `[Stopped by ${senderName} · no reply needed]`
        : `[Note from ${senderName} · FYI only, no reply needed]`
    const renderedText = `${header}\n${text}`
    const message = createUserMessage({
      content: [
        { type: 'text', text: renderedText },
        ...(files ?? []).map(attachment => ({ type: 'file', attachment })),
      ],
      source: {
        kind: SOURCE_KIND,
        form: 'relay',
        role,
        exchangeId,
        senderName,
        silent: true,
        ...(senderId ? { senderSessionId: senderId } : {}),
        ...(workRef ? { workRef } : {}),
      },
    })
    const dispatchLease = rt.teamWriteLease?.()
    const hasLiveWriteLease = () => {
      if (rt.readOnly?.() !== undefined) return false
      if (typeof rt.teamWriteLease !== 'function') return true
      if (dispatchLease === undefined) return false
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(dispatchLease)
        } catch {
          return false
        }
      } else if (rt.teamWriteLease() === undefined) {
        return false
      }
      return true
    }
    const enqueueExternalPendingNote = () => {
      if (!targetIsExternal || !extEntry || extEntry.archivedAt != null || !hasLiveWriteLease()) return false
      const list = Array.isArray(extEntry.pendingNotes) ? extEntry.pendingNotes : []
      if (!list.some(item => item?.key === key)) {
        list.push({
          key,
          text: renderedText,
          role,
          ...(senderId ? { senderId } : {}),
          ...(targetId ? { toId: targetId } : {}),
          exchangeId,
          at: Date.now(),
        })
        extEntry.pendingNotes = list.length > 20 ? list.slice(-20) : list
      }
      return true
    }
    const fgWork = !targetIsExternal && writableCoordDb() && hasLiveWriteLease() ? rt.ensureForegroundWorkForBot?.(targetId) : undefined
    const noteWorkId = targetIsExternal ? targetWorkId : fgWork?.workId
    const notePayload = {
      role,
      text,
      renderedText,
      ...(files.length > 0 ? { files } : {}),
      ...(length !== undefined ? { length } : {}),
      ...(workRef ? { workRef } : {}),
      fromId: senderId,
      fromName: senderName,
      toId: targetId,
      exchangeId,
    }
    if (typeof rt.dispatchNote === 'function') {
      const dispatchResult = await rt.dispatchNote(targetAddr, message, {
        ...(noteWorkId ? { workId: noteWorkId } : {}),
        ...(resolvedSession ? { sessionId: resolvedSession } : {}),
        senderAddress: senderAddress ?? (targetIsExternal ? 'system:external' : (senderId ? foregroundAddress(senderId) : 'system:user')),
        senderBotId: senderId,
        dedupKey: key,
        idempotencyKey: key,
        bodyPreview: oneLine(text, 400),
        payload: notePayload,
      })
      const deliveredNow = dispatchResult === undefined
        ? true
        : (dispatchResult === true || dispatchResult?.delivered === true)
      const queuedInDb = dispatchResult?.queuedInDb === true
      const queuedInExtThread = !deliveredNow ? enqueueExternalPendingNote() : false
      const leaseStillValid = hasLiveWriteLease()
      if (!deliveredNow && !queuedInDb && !queuedInExtThread) {
        const readOnlyReason = rt.readOnly?.()
        const error = new Error(
          readOnlyReason !== undefined
            ? `Not sent: silent note could not be delivered (${readOnlyReason})`
            : !leaseStillValid
              ? 'Not sent: silent note could not be delivered because this host lost the team write lease.'
              : 'Not sent: silent note could not be delivered to the target Bot.',
        )
        error.code = readOnlyReason !== undefined ? 'bot/read-only' : (!leaseStillValid ? 'ELOCKLOST' : 'bot/note-not-delivered')
        error.delivered = false
        error.queued = false
        throw error
      }
      if (!leaseStillValid) {
        const error = new Error(
          deliveredNow
            ? 'Silent note was delivered, but this host lost the team write lease before finalizing history; do not retry blindly.'
            : 'Silent note was queued in the coordination store, but this host lost the team write lease before delivery could be confirmed; do not retry blindly.',
        )
        error.code = 'ELOCKLOST'
        error.delivered = deliveredNow
        error.queued = queuedInDb || queuedInExtThread
        throw error
      }
      if (queuedInExtThread) {
        await rt.save?.().catch(err => rt.warn?.('ds-bot: saving pending external note failed: %s', err?.message ?? err))
      }
      void Promise.resolve(rt.recordPairExchange?.({
        id: exchangeId,
        from: senderId,
        to: targetId,
        role,
        text,
        sessionId: resolvedSession,
        workRef,
        length,
        files,
        delivered: deliveredNow,
      })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))
      return exchangeId
    }
    if (!hasLiveWriteLease()) {
      const readOnlyReason = rt.readOnly?.()
      const error = new Error(
        readOnlyReason !== undefined
          ? `Not sent: silent note could not be delivered (${readOnlyReason})`
          : 'Not sent: silent note could not be delivered because this host lost the team write lease.',
      )
      error.code = readOnlyReason !== undefined ? 'bot/read-only' : 'ELOCKLOST'
      error.delivered = false
      throw error
    }
    if (targetIsExternal) {
      if (noteWorkId && writableCoordDb()) {
        rt.coordDb.receiveMessage({
          workId: noteWorkId,
          kind: 'note',
          dedupKey: key,
          senderAddress: senderAddress ?? 'system:external',
          senderBotId: senderId,
          bodyPreview: oneLine(text, 400),
          payload: notePayload,
          wake: false,
        })
      }
      if (enqueueExternalPendingNote()) {
        await rt.save?.().catch(err => rt.warn?.('ds-bot: saving pending external note failed: %s', err?.message ?? err))
      }
      return exchangeId
    }
    if (fgWork !== undefined) {
      rt.coordDb.receiveMessage({
        workId: fgWork.workId,
        kind: 'note',
        dedupKey: key,
        senderAddress: senderAddress ?? (senderId ? foregroundAddress(senderId) : 'system:user'),
        senderBotId: senderId,
        bodyPreview: oneLine(text, 400),
        payload: notePayload,
        wake: false,
      })
    }
    return rt.deliver({
      ...(senderId ? { fromId: senderId } : { fromName: senderName }),
      toId: targetId,
      ...(resolvedSession ? { sessionId: resolvedSession } : {}),
      text,
      files,
      ...(length !== undefined ? { length } : {}),
      role,
      wake: false,
      ...(workRef ? { workRef } : {}),
      exchangeId,
    })
  }

  // Dispatches a delegated work request in a single atomic SQLite transaction + `rt.kickScheduler()`.
  async function dispatchDelegation({ sender, target, text, fromSessionId, fromPart, parentWorkId, imOrigin, follows, toUser = false, when = 'now', request, externalContext, switchedFrom }) {
    const isExternal = externalContext?.isExternal === true
    const status = isExternal ? 'idle' : rt.statusOf(target.id)
    const switchedNote = switchedFrom ? ` Switched from ${switchedFrom.name} (${switchedFrom.status}).` : ''
    const long = await rt.attachLong(text, `Work from ${sender.name}.txt`)
    if (long === undefined) {
      if (request !== undefined) request.unsent = true
      return tooLong(text)
    }
    const exchangeId = randomUUID()
    const senderReturn = isExternal
      ? externalContext.logicalAddress
      : (rt.returnAddress?.({ sessionId: fromSessionId, fromPart, botId: sender.id, workId: parentWorkId }) ?? foregroundAddress(sender.id))

    const markUnsent = (err) => {
      if (err && typeof err === 'object' && err.requestOutcome === undefined) {
        err.requestOutcome = 'unsent'
      }
      return err
    }
    const transientDispatchError = error => error?.code === 'EIO' || error?.code === 'coordination/dispatch-timeout' || error?.code === 'session/activation-timeout'

    if (isExternal) {
      if (toUser) throw markUnsent(new Error('External sessions cannot delegate with deliver_to="user".'))
      if (!writableCoordDb() || typeof rt.kickScheduler !== 'function') {
        throw markUnsent(new Error('Coordination database is unavailable; refusing external delegation.'))
      }
      if (rt.isMain?.(target.id) === true) {
        throw markUnsent(new Error(`Not sent: Main Bot ${target.name} cannot participate in external delegated runs.`))
      }
      if (externalContext.rootWorkId && rt.coordDb.isExternalRootStoppingOrTerminal?.(externalContext.rootWorkId) === true) {
        throw markUnsent(new Error('Not sent: this external run is stopping or finished.'))
      }
    }

    if (writableCoordDb() && typeof rt.kickScheduler === 'function') {
      if (toUser) {
        const postAttachRefusal = delegationAdmissionRefusal(rt, { agent: { id: fromSessionId } }, sender, target, { parentWorkId, isExternal })
        if (postAttachRefusal !== undefined) throw markUnsent(new Error(`Not sent: ${postAttachRefusal}`))
        const fgTarget = rt.ensureForegroundWorkForBot?.(target.id)
        if (fgTarget === undefined) throw markUnsent(new Error(`Unknown Bot ${target.name}.`))
        const userPayload = {
          role: 'request',
          audience: 'user',
          fromId: sender.id,
          fromName: sender.name,
          ...(fromSessionId ? { fromSessionId } : {}),
          isExternal,
          toId: target.id,
          text: long.text,
          renderedText: `[Work from ${sender.name} · the user sees your reply here]\n${long.text}`,
          source: {
            senderName: sender.name,
            audience: 'user',
            ...(follows ? { follows } : {}),
          },
          ...(long.files?.length ? { files: long.files } : {}),
          ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
          ...(follows ? { follows } : {}),
          exchangeId,
          pairExchange: { id: exchangeId, from: sender.id, to: target.id },
        }
        let admittedSeq
        if (typeof rt.admitUserDelegation === 'function') {
          const admitted = rt.admitUserDelegation({
            callerBotId: sender.id,
            calleeBotId: target.id,
            title: text,
            dedupKey: request?.dedupKey ?? `delegate_user:${exchangeId}`,
            senderAddress: senderReturn,
            senderBotId: sender.id,
            senderName: sender.name,
            text: long.text,
            bodyPreview: oneLine(text, 400),
            payload: userPayload,
            fgWorkId: fgTarget.workId,
          })
          if (admitted?.deduplicated !== true) admittedSeq = admitted?.seq
        } else {
          const received = rt.coordDb.receiveMessage({
            workId: fgTarget.workId,
            kind: 'request',
            dedupKey: request?.dedupKey ?? `delegate_user:${exchangeId}`,
            senderAddress: senderReturn,
            senderBotId: sender.id,
            bodyPreview: oneLine(text, 400),
            payload: userPayload,
            priority: 'foreground',
            wake: true,
          })
          if (received?.deduplicated !== true) admittedSeq = received?.message?.seq
        }

        let userDispatchError
        try {
          await rt.kickScheduler({ botId: target.id, workId: fgTarget.workId, throwOnError: true })
        } catch (error) {
          userDispatchError = error
          const fgNow = rt.coordDb?.getWork?.(fgTarget.workId)
          const heldOrAdopted = error?.delivered === true
            || error?.adoptedLive === true
            || fgNow?.status === 'needs_verification'
            || fgNow?.status === 'paused'
          if (!transientDispatchError(error) && !heldOrAdopted) {
            if (error?.delivered !== true && admittedSeq !== undefined && fgNow !== undefined && fgNow.status !== 'running' && fgNow.status !== 'needs_verification' && fgNow.activeDeliveryKey === null) {
              const dropped = rt.coordDb?.dropUnreadInboxSeq?.(fgTarget.workId, admittedSeq)
              if (dropped === true && error?.sendAttempted !== true) markUnsent(error)
            }
            throw error
          }
        }

        const finalFg = rt.coordDb?.getWork?.(fgTarget.workId)
        const finalFgStatus = finalFg?.status
        const userDeliveredNow = userDispatchError?.delivered === true
          || (userDispatchError === undefined && admittedSeq !== undefined && finalFgStatus === 'running' && (finalFg?.lastDeliveredSeq ?? 0) >= admittedSeq)

        void Promise.resolve(rt.recordPairExchange?.({
          id: exchangeId,
          from: sender.id,
          to: target.id,
          role: 'request',
          text: long.text,
          sessionId: rt.chatOf(target.id),
          follows,
          length: long.length,
          ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
          files: long.files,
          audience: 'user',
          delivered: typeof rt.markPairExchangeDelivered !== 'function' || userDeliveredNow,
        })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))

        const transientUserIo = transientDispatchError(userDispatchError) && userDispatchError?.delivered !== true
        const userIoLabel = userDispatchError?.code === 'EIO' ? 'an I/O error' : 'a delivery error'
        const userRetryReason = userDispatchError?.code === 'coordination/dispatch-timeout' || userDispatchError?.code === 'session/activation-timeout' ? 'delivery timed out before it reached the session' : 'a transient I/O error'
        if (finalFgStatus === 'needs_verification' || finalFgStatus === 'paused') {
          return (userDispatchError !== undefined
            ? `Delivery to ${target.name} hit ${userIoLabel} and could not be verified, so its chat is paused waiting for verification (the user can continue or cancel it from the paused work card once storage recovers). Do not re-send it (to avoid duplicate execution), and do not point the user to ${target.name}'s chat as if it already started.`
            : `Queued for ${target.name}, whose chat is currently paused waiting for verification (the user must continue or cancel it from the paused work card before it runs). Do not re-send it; tell the user to check ${target.name}'s paused card.`) + switchedNote
        }
        if (transientUserIo && finalFgStatus === 'queued') {
          return `Delegated to ${target.name} (queued for retry after ${userRetryReason}; not delivered yet). Once delivered, it will answer the user in its own chat and nothing comes back to you; do not re-send it.${switchedNote}`
        }
        return `Delegated to ${target.name}. It will answer the user in its own chat; nothing comes back to you, so point the user to ${target.name}'s chat instead of relaying.${switchedNote}`
      }

      const targetChat = isExternal ? undefined : rt.chatOf(target.id)
      let created
      try {
        created = rt.openCall({
          workId: exchangeId,
          parentWorkId,
          callerBotId: sender.id,
          calleeBotId: target.id,
          returnAddr: senderReturn,
          title: text,
          imOrigin: isExternal ? undefined : imOrigin,
          sessionId: targetChat,
          callerSessionId: fromSessionId,
          isExternal,
          ...(isExternal && externalContext?.rootWorkId ? { externalRootWorkId: externalContext.rootWorkId } : {}),
          ...(isExternal ? { deferSessionBind: true } : {}),
          priority: when === 'queue' ? 'background' : 'interactive',
          initialMessage: {
            dedupKey: request?.dedupKey ?? `call:${exchangeId}:request`,
            senderAddress: senderReturn,
            senderBotId: sender.id,
            bodyPreview: oneLine(text, 400),
            payload: {
              role: 'request',
              fromId: sender.id,
              fromName: sender.name,
              toId: target.id,
              ...(fromPart ? { fromPart } : {}),
              text: long.text,
              source: {
                senderName: sender.name,
                ...(fromPart ? { senderPart: fromPart } : {}),
                ...(follows ? { follows } : {}),
              },
              ...(long.files?.length ? { files: long.files } : {}),
              ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
              ...(follows ? { follows } : {}),
              when,
              exchangeId,
              pairExchange: { id: exchangeId, from: sender.id, to: target.id, work: exchangeId },
            },
          },
          meta: { ...(fromPart ? { fromPart } : {}), when },
        })
      } catch (error) {
        if (error?.code === 'coordination/external_main_forbidden') {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: Main Bot ${target.name} cannot participate in external delegated runs.`)
        }
        if (error?.code === 'coordination/external_group_forbidden') {
          if (request !== undefined) request.unsent = true
          refuse('Not sent: external runs cannot delegate into group chats.')
        }
        if (error?.code === 'coordination/stopping') {
          if (request !== undefined) request.unsent = true
          refuse('Not sent: this external run is stopping or finished.')
        }
        if (error?.code === 'coordination/wait_cycle') {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: ${target.name} is already waiting on your work chain. Finish your work and reply, or use ask_back to ask a blocking question.`)
        }
        if (error?.code === 'coordination/privacy_escalation') {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: privacy boundary prevents delegating this work to ${target.name}.`)
        }
        if (error?.code === 'coordination/permission_denied') {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: ${error.message}`)
        }
        if (error?.code === 'coordination/not_found' && isExternal) {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: ${error.message}`)
        }
        throw error
      }

      if (isExternal) {
        if (rt.isMain?.(target.id) === true || rt.deletingBots?.has?.(target.id) === true || !rt.botOf?.(target.id)) {
          rt.dropWork?.(created.workId)
          throw markUnsent(new Error(`Not sent: ${target.name} is unavailable or became a Main Bot.`))
        }
        if (externalContext.rootWorkId && rt.coordDb?.isExternalRootStoppingOrTerminal?.(externalContext.rootWorkId) === true) {
          rt.dropWork?.(created.workId)
          throw markUnsent(new Error('Not sent: this external run is stopping or finished.'))
        }
        const subThreadId = created.externalThreadId ?? `sub:${created.workId}`
        let subSessionId
        if (typeof rt.createSession === 'function') {
          subSessionId = await rt.createSession(`${target.name} (ext sub)`, { dir: target.workDir, bot: target })
          const now = Date.now()
          const extSessions = (state.externalSessions && typeof state.externalSessions === 'object')
            ? state.externalSessions
            : (state.externalSessions = {})
          extSessions[subThreadId] = {
            threadId: subThreadId,
            botId: target.id,
            callerId: externalContext.callerId ?? '',
            threadKey: subThreadId,
            role: 'sub',
            rootWorkId: externalContext.rootWorkId,
            sessionId: subSessionId,
            sessionEpoch: 1,
            segments: [],
            createdAt: now,
            updatedAt: now,
          }
          rt.externalOwners?.set?.(subSessionId, {
            threadId: subThreadId,
            botId: target.id,
            callerId: externalContext.callerId ?? '',
            threadKey: subThreadId,
            role: 'sub',
            rootWorkId: externalContext.rootWorkId,
            sessionEpoch: 1,
            createdAt: now,
          })
        }
        if (subSessionId) {
          rt.coordDb?.rebindSession?.(created.workId, subSessionId)
        }
        notifyExternalTransition(externalContext.rootWorkId)
      }

      const boundSessionId = isExternal ? (rt.coordDb?.getWork?.(created.workId)?.sessionId ?? undefined) : targetChat

      try {
        await rt.recordPairExchange?.({
          id: exchangeId,
          from: sender.id,
          to: target.id,
          role: 'request',
          text: long.text,
          sessionId: boundSessionId,
          workRef: created.workRef,
          follows,
          length: long.length,
          ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
          files: long.files,
          work: created.workId,
          delivered: typeof rt.markPairExchangeDelivered !== 'function',
        })
      } catch (error) {
        rt.dropWork?.(created.workId)
        throw markUnsent(error)
      }

      let dispatchError
      try {
        await rt.kickScheduler({ botId: target.id, workId: created.workId, throwOnError: true })
      } catch (error) {
        dispatchError = error
        const w = rt.coordDb?.getWork?.(created.workId)
        const heldOrAdopted = error?.adoptedLive === true
          || w?.status === 'needs_verification'
          || w?.status === 'paused'
        if (!transientDispatchError(error) && !heldOrAdopted) {
          if (error?.delivered !== true && w !== undefined && w.status !== 'running' && w.status !== 'needs_verification' && w.activeDeliveryKey === null) {
            rt.dropWork?.(created.workId)
            if (error?.sendAttempted !== true) markUnsent(error)
          }
          throw error
        }
      }

      const finalWork = rt.coordDb?.getWork?.(created.workId)
      const finalStatus = finalWork?.status
      if ((finalStatus === 'failed' || finalStatus === 'stopped')
        && dispatchError?.delivered !== true
        && (dispatchError !== undefined || (finalWork?.deliveryAttempt ?? 0) === 0)) {
        const fatalErr = dispatchError ?? new Error(finalWork?.error?.message ?? `Could not deliver work to ${target.name}.`)
        if (fatalErr?.sendAttempted !== true) markUnsent(fatalErr)
        throw fatalErr
      }

      const label = created.workRef ? ` work #${created.workRef}` : ''
      const workNoun = label || ' work'
      const theWork = label || ' the work'
      const parentResolved = parentWorkId ? rt.resolveWork?.(parentWorkId) : undefined
      const asker = parentResolved !== undefined && rt.ownsWork?.(sender.id, parentWorkId) ? rt.botOf(parentResolved.work.from)?.name : undefined
      const transientIo = transientDispatchError(dispatchError) && dispatchError?.delivered !== true
      const receiptState = (finalStatus === 'needs_verification' || finalStatus === 'paused')
        ? 'needs_verification'
        : finalStatus === 'queued'
          ? 'queued'
          : 'running'
      const retryReason = dispatchError?.code === 'coordination/dispatch-timeout' || dispatchError?.code === 'session/activation-timeout' ? 'delivery timed out before it reached the session' : 'a transient I/O error'
      const queuedReason = transientIo
        ? `queued for retry after ${retryReason}; not delivered yet`
        : `queued while ${target.name} is busy`
      const ioLabel = dispatchError?.code === 'EIO' ? 'an I/O error' : 'a delivery error'
      const receipts = {
        needs_verification: `Delivery of${workNoun} to ${target.name} hit ${ioLabel} and could not be verified, so${theWork} is paused waiting for verification (the user can continue or cancel it from the paused work card once storage recovers). Do not re-send it (to avoid duplicate execution) and do not wait or poll.`,
        queued: when === 'queue'
          ? (transientIo
            ? `Queued${label} for ${target.name} (kept queued for retry after ${retryReason}; not delivered yet): it will run and return the result once delivered and done. Do not re-send, wait, or poll.`
            : `Queued${label} for ${target.name}: it will run and return the result once done. Do not wait or poll.`)
          : `Delegated${label} to ${target.name} (${queuedReason}). Its result returns automatically and closes${theWork} ${transientIo ? 'once delivered and done; do not re-send, wait, or poll' : 'when done; do not wait or poll'}.`,
        running: when === 'queue'
          ? `Queued${label} for ${target.name}: it will run and return the result once done. Do not wait or poll.`
          : `Delegated${label} to ${target.name}. Its result returns automatically and closes${theWork} when done; do not wait or poll.`,
      }
      const sent = receipts[receiptState]
      const notes = [
        switchedFrom ? `Switched from ${switchedFrom.name} (${switchedFrom.status}).` : '',
        status === 'idle' ? '' : `${target.name} now: ${status}.`,
        asker ? `When you have handed on everything, end your turn: each completed sub-work brings you back, and your answer goes to ${asker} once all of it is back.` : '',
      ].filter(Boolean)
      const out = [sent, ...notes].join(' ')
      const chat = isExternal ? undefined : rt.chatOf(target.id)
      const elsewhere = isExternal ? [] : activeSessions(target.id).running.filter(sessionId => sessionId !== chat)
      if (elsewhere.length === 0) return out
      const stop = rt.isMain(sender.id) ? ' If it must not go on there, use stop_bot.' : ''
      return `${out} This request does not reach its work in ${elsewhere.map(whereOf).join(' and ')}.${stop}`
    }

    // Fallback when `rt.coordDb` / `rt.kickScheduler` are absent (narrow unit tests).
    const opened = toUser ? undefined : rt.openWork?.(exchangeId, { from: sender.id, to: target.id, parent: parentWorkId, ...(fromPart ? { fromPart } : {}), ...(imOrigin ? { imOrigin } : {}), goal: text })
    const workRef = opened?.ref
    await rt.deliver({
      fromId: sender.id,
      toId: target.id,
      ...(fromPart ? { fromPart } : {}),
      text: long.text,
      files: long.files,
      length: long.length,
      ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
      role: 'request',
      ...(follows ? { follows } : {}),
      steer: when !== 'queue' && !toUser,
      exchangeId,
      ...(workRef ? { workRef } : {}),
      ...(toUser ? { audience: 'user' } : {}),
    })
    return toUser
      ? `Delegated to ${target.name}. It will answer the user in its own chat; nothing comes back to you.${switchedNote}`
      : `Delegated${workRef ? ` work #${workRef}` : ''} to ${target.name}. Its result returns automatically when done; do not wait or poll.${switchedNote}`
  }

  // Prevents concurrent resume-work clicks from double-resuming the same paused work.
  const resumingWorks = new Set()
  async function resumePausedWork(id) {
    const rawKey = String(id ?? '').trim()
    if (rawKey === '' || resumingWorks.has(rawKey)) return false
    resumingWorks.add(rawKey)
    try {
      await rt.load()
      const dbWork = rt.coordDb?.getWork?.(rawKey) ?? rt.resolveWork?.(rawKey)?.work
      if (dbWork?.roomId && dbWork?.originKind === 'group' && typeof rt.resumeRoomPause === 'function') {
        return await rt.resumeRoomPause(dbWork.roomId, { workId: dbWork.workId }) === true
      }
      const res = rt.resumeWork?.(rawKey, { resumeChain: true, resetProgress: true, reason: 'user_resume' })
      if (res?.resumed === true) {
        if (dbWork?.originKind === 'external') {
          const extRootId = dbWork.rootWorkId ?? dbWork.meta?.rootWorkId ?? (dbWork.externalRunId ? dbWork.workId : undefined)
          if (extRootId) notifyExternalTransition(extRootId)
        }
        rt.inboxChanged?.()
        return true
      }
      return false
    } finally {
      resumingWorks.delete(rawKey)
    }
  }

  async function cancelWorkByUser(id, reason = 'Cancelled by the user.') {
    await rt.load()
    const resolved = rt.resolveWork?.(id)
    if (resolved === undefined) return false
    const extRoot = resolved.dbWork?.originKind === 'external'
      ? (resolved.dbWork.rootWorkId ?? resolved.dbWork.meta?.rootWorkId ?? (resolved.dbWork.externalRunId ? resolved.dbWork.workId : undefined))
      : undefined
    if (extRoot && typeof rt.cancelExternalRun === 'function') {
      const rootRow = rt.coordDb?.getWork?.(extRoot)
      const runId = rootRow?.externalRunId ?? rootRow?.external_run_id ?? resolved.dbWork?.externalRunId
      const res = await rt.cancelExternalRun({ runId, rootWorkId: extRoot, reason })
      if (res?.ok === false) {
        const detail = (res.errors ?? []).map(e => e.message).join('; ') || 'Could not stop external run'
        throw Object.assign(new Error(detail), { code: 'bot/unavailable', status: 503 })
      }
      rt.inboxChanged?.()
      return true
    }
    const snapshot = rt.cancelWork?.(resolved.id, { by: 'user', reason, cascadeChildren: true })
    if (snapshot === undefined) return false
    await rt.abortWorkExecution?.(snapshot, { reason, by: 'user' }).catch(() => {})
    if (snapshot.to && rt.botOf(snapshot.to) !== undefined && snapshot.state !== 'paused') {
      await sendSilentNote({
        senderName: 'The user',
        targetId: snapshot.to,
        targetSession: snapshot.toSession,
        targetAddress: snapshot.logicalAddress,
        targetWorkId: snapshot.id,
        role: 'cancelled',
        text: reason,
        workRef: snapshot.ref,
        dedupKey: `cancel:${resolved.id}`,
      }).catch(error => rt.warn?.('ds-bot: silent cancel notice failed: %s', error))
    }
    void rt.kickScheduler?.().catch(() => {})
    return true
  }

  // --- Collaboration & Interactive Tools ---

  rt.teamTools.push(defineTool({
    name: 'delegate_work',
    description: 'Delegate a concrete task or specific question to another Bot on the team. By default, the final reply returns to the caller and closes the tracked work. Do not delegate back to a Bot already waiting on your work. In a group chat, set the "to" parameter to the exact name of one group member. Mentions in your group replies are for display only. In your own chat, use note_bot for silent updates, or cancel_work to stop open work. Never delegate thanks, acknowledgements, wrap-ups, or "收工/待命".',
    parameters: {
      to: { type: 'string', required: true, description: 'Exact Bot name from list_bots' },
      fallback_to: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional exact Bot names from list_bots to use when "to" is currently busy (working, queued, waiting, or paused). Use only for independent tasks that do not rely on the primary Bot\'s prior conversation context; picks the first idle Bot or, if all are busy, the least loaded one.',
      },
      goal: { type: 'string', required: true, description: 'Self-contained task to execute or specific question to answer; the other Bot cannot see this conversation' },
      follow_up_to: { type: 'string', description: 'For a distinct task prompted by a completed result, cite the reference in this turn (e.g. W7 in chat, G12 in a group). Acknowledgements are not follow-ups.' },
      deliver_to: {
        type: 'string',
        enum: ['me', 'user'],
        description: 'Applies to delegations from a Bot chat. "me" (default) returns the result privately to you and closes the work. "user" sends the response to the user in the receiving Bot\'s chat.',
      },
      when: {
        type: 'string',
        enum: ['now', 'queue'],
        description: 'Applies to work delegated from a Bot chat that returns to you. "now" (default) delivers promptly when the receiving Bot is available. "queue" schedules the work at background priority.',
      },
      request_id: {
        type: 'string',
        description: `Your own name for this request, up to ${NAME_MAX} characters, so a repeat with the same goal is not sent twice. A request_id names one request: with other content it is refused.`,
      },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const extCtx = executionContextOf(exec)
      if (extCtx.isExternalPast) return 'This external session segment is archived.'
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use delegate_work.'
      const target = rt.findBot(args.to)
      if (extCtx.isExternal && (target === undefined || !isDelegationCandidateVisible(rt, sender.id, target, extCtx))) {
        refuse(`Not sent: "${args.to}" is not available in external sessions (Main Bots and unavailable targets cannot be called). Team: ${teamNames(sender.id, extCtx)}`)
      }
      if (target === undefined) return `No Bot named ${args.to}. Team: ${teamNames(sender.id, extCtx)}`
      if (target.id === sender.id) return 'You cannot delegate work to yourself.'
      const rawFallbackNames = nameList(args.fallback_to)
      const fallbackFingerprint = rawFallbackNames.map(item => item.toLowerCase())
      const seenFallbackIds = new Set([target.id, sender.id])
      const fallbackTargets = []
      for (const fallbackName of rawFallbackNames) {
        const candidate = rt.findBot(fallbackName)
        if (candidate === undefined || seenFallbackIds.has(candidate.id)) continue
        if (!isDelegationCandidateVisible(rt, sender.id, candidate, extCtx)) continue
        seenFallbackIds.add(candidate.id)
        fallbackTargets.push(candidate)
      }
      const rawGoal = String(args.goal ?? args.message ?? '')
      if (rawGoal.trim() === '') return 'Specify a concrete goal or question to delegate.'
      const name = typeof args.request_id === 'string' ? args.request_id.trim() : ''
      if (name.length > NAME_MAX) return `The request_id is ${name.length} characters long; a request name is at most ${NAME_MAX}.`
      const text = absoluteLinks(rawGoal, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const taskRoomId = rt.taskOwners?.get(exec.agent?.id)?.roomId
      if (taskRoomId !== undefined) {
        refuse('Group background task sessions have been retired. Use delegate_work from the active group chat to assign work to a member.')
      }
      const room = extCtx.isExternal ? undefined : rt.roomOf(rt.groupOwners.get(exec.agent?.id)?.roomId)
      const deliverTo = args.deliver_to === 'user' || args.reply_to === 'user' ? 'user' : 'me'
      if (extCtx.isExternal) {
        if (deliverTo === 'user') refuse('External sessions cannot delegate with deliver_to="user".')
        if (!writableCoordDb()) refuse('Coordination database is unavailable; refusing external delegation.')
        if (rt.isMain?.(target.id) === true) {
          refuse(`Not sent: Main Bot ${target.name} cannot participate in external delegated runs.`)
        }
        if (!extCtx.rootWorkId || rt.coordDb.isExternalRootStoppingOrTerminal?.(extCtx.rootWorkId) === true) {
          refuse('Not sent: this external run is stopping or finished.')
        }
      }
      const when = args.when === 'queue' ? 'queue' : 'now'
      const trigger = rt.live.get(exec.agent?.id)?.info
      const resultRef = trigger?.resultRef ?? (trigger?.role === 'reply' ? trigger.workRef ?? rt.workRefOf?.(trigger.replyTo) ?? trigger.replyTo : undefined)
      const followUp = String(args.follow_up_to ?? '').trim().replace(/^#/, '').toUpperCase()
      const request = name === '' ? undefined : rt.requestIdentity({
        caller: sender.id,
        context: extCtx.isExternal
          ? `ext:${extCtx.threadId}:${extCtx.rootWorkId}`
          : (room === undefined ? 'chat' : `room:${room.id}`),
        name,
        payload: {
          to: target.id,
          goal: rawGoal.replace(/\r\n?/g, '\n').trim(),
          deliver_to: deliverTo,
          when,
          ...(fallbackFingerprint.length > 0 ? { fallback_to: fallbackFingerprint } : {}),
          ...(followUp ? { followUp } : {}),
        },
      })
      const answer = (outcome) => {
        if (outcome.status === 'replay') return outcome.receipt
        if (outcome.status === 'conflict') refuse(`Not sent: request_id "${name}" was already used for a different request. A request_id names one request; send this one under a new name.`)
        if (outcome.status === 'uncertain') refuse(`Not sent again: the outcome of request_id "${name}" is not known (the delivery failed, or DK Bots restarted while it was in flight), so it was not sent again. Check whether ${target.name} got it before sending it under a new name.`)
        if (outcome.status === 'expired') return `Nothing was sent again: request_id "${name}" was admitted before, but its receipt is no longer kept, so only the fact that it was sent is left. Send the work under a new request_id if it must be done again.`
        if (outcome.status === 'readonly') refuse(`Not sent: this window cannot save the Bot team, so it cannot record the request_id "${name}". Send it from the window that owns the team, or leave the request_id out.`)
        return outcome.receipt
      }
      if (request !== undefined) {
        const seen = await rt.knownRequest(request)
        if (seen !== undefined) return answer(seen)
      }
      const fromResult = (trigger?.role === 'reply' || Boolean(trigger?.resultRef)) && !trigger?.work
      const userTurn = rt.live.get(exec.agent?.id)?.userInput === true
      if (fromResult && !userTurn && resultRef !== undefined) {
        if (!followUp) {
          refuse(`Not sent: this is a result, not a new request. Report it to the user or leave a silent note. Only for a distinct next task, cite ${resultRef} in follow_up_to.`)
        }
        if (followUp !== resultRef.toUpperCase()) {
          refuse(`Not sent: follow_up_to must identify the completed work that opened this turn (${resultRef}).`)
        }
      }
      if (room !== undefined) {
        const refusal = groupRefusal(room, sender, target)
        if (refusal !== undefined) refuse(refusal)
        const activeWorks = worksOf(exec)
        if (waitsOnMember(rt.coordDb ?? state.roomBatches, room.id, sender.id, target.id, { callerWorkId: activeWorks[0] }) || rt.upstreamOf(activeWorks).has(target.id)) {
          refuse(`Not sent: ${target.name} is already waiting for your result. Write the result or blocking question in your reply.`)
        }
        const callerWorked = (rt.live.get(exec.agent?.id)?.workToolCount ?? 0) > 0
        const parentBatchKey = rt.activeRoomBatchKey?.(exec.agent?.id, trigger)
        const parentWorkId = activeWorks[0]
        const groupDelegationRefusal = delegationAdmissionRefusal(rt, exec, sender, target, {
          parentWorkId,
          roomId: room.id,
          sessionId: exec.agent?.id,
        })
        if (groupDelegationRefusal !== undefined) refuse(`Not sent: ${groupDelegationRefusal}`)
        const retAddr = rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id, roomId: room.id, workId: parentWorkId })
        const send = async () => {
          const upstreamSet = rt.upstreamOf(activeWorks)
          const eligibleFallbacks = fallbackTargets.filter(candidate => (
            groupRefusal(room, sender, candidate) === undefined
            && !waitsOnMember(rt.coordDb ?? state.roomBatches, room.id, sender.id, candidate.id, { callerWorkId: parentWorkId })
            && !upstreamSet.has(candidate.id)
            && delegationAdmissionRefusal(rt, exec, sender, candidate, {
              parentWorkId,
              roomId: room.id,
              sessionId: exec.agent?.id,
            }) === undefined
          ))
          const { chosen, switchedFrom, release } = pickDelegationTarget([target, ...eligibleFallbacks], extCtx)
          let outcome
          try {
            outcome = await callInGroup(room, sender, chosen, text.trim(), followUp, {
              worked: callerWorked,
              callerExchangeId: trigger?.exchangeId,
              callerId: trigger?.askedBy,
              ...(parentBatchKey ? { parentBatchKey } : {}),
              ...(parentWorkId ? { parentWorkId } : {}),
              ...(retAddr ? { returnAddress: retAddr } : {}),
            })
          } finally {
            release()
          }
          // A duplicate woke nobody and opened no call: it is never recorded as an
          // explicit delegation of this turn.
          if (outcome?.duplicate !== true) rt.markExplicitRoomCall?.(trigger?.exchangeId, chosen.id)
          const receipt = outcome?.receipt ?? outcome
          if (switchedFrom && typeof receipt === 'string' && outcome?.duplicate !== true && outcome?.paused !== true) {
            return `${receipt} Switched from ${switchedFrom.name} (${switchedFrom.status}).`
          }
          return receipt
        }
        return request === undefined ? await send() : answer(await rt.admitRequest(request, send))
      }
      const posted = calledInPosts.get(exec.agent?.id)
      const postedIn = posted !== undefined && posted.turn === turnOf(exec) ? posted.calls.get(target.id) : undefined
      if (postedIn !== undefined) refuse(`Not sent: you called ${target.name} in "${postedIn}" in this turn, and it works on that there. Send each task one way only; to add to it, post in that group.`)
      const works = worksOf(exec)
      if (rt.upstreamOf(works).has(target.id)) return upstreamRefusal(exec, sender, target, text.trim(), { reply_to: deliverTo, when })
      const send = async () => {
        const toUser = deliverTo === 'user'
        const parentWorkId = extCtx.isExternal
          ? extCtx.workId
          : (toUser ? undefined : (works[0] ?? rt.resolveWorkForSession?.(exec.agent?.id)?.workId))
        if (extCtx.isExternal && (!parentWorkId || !rt.coordDb?.getWork?.(parentWorkId))) {
          refuse('Not sent: external parent work could not be verified.')
        }
        // Enforce live identity, context isolation, and external Main Bot invariants
        // before creating any work row or inbox item (including deliver_to='user' and external hops).
        const refusal = delegationAdmissionRefusal(rt, exec, sender, target, { parentWorkId, isExternal: extCtx.isExternal })
        if (refusal !== undefined) refuse(`Not sent: ${refusal}`)
        const upstreamSet = rt.upstreamOf(works)
        const postedCalls = posted !== undefined && posted.turn === turnOf(exec) ? posted.calls : undefined
        const eligibleFallbacks = fallbackTargets.filter(candidate => (
          !postedCalls?.has(candidate.id)
          && !upstreamSet.has(candidate.id)
          && !(extCtx.isExternal && rt.isMain?.(candidate.id) === true)
          && delegationAdmissionRefusal(rt, exec, sender, candidate, { parentWorkId, isExternal: extCtx.isExternal }) === undefined
        ))
        const { chosen, switchedFrom, release } = pickDelegationTarget([target, ...eligibleFallbacks], extCtx)
        const imOrigin = !toUser && !extCtx.isExternal ? callerImOrigin(exec) : undefined
        const fromPart = extCtx.isExternal ? undefined : callerPart(exec).fromPart
        try {
          return await dispatchDelegation({
            sender,
            target: chosen,
            switchedFrom,
            text,
            fromSessionId: exec.agent?.id,
            fromPart,
            parentWorkId,
            imOrigin,
            follows: followUp || undefined,
            toUser,
            when,
            request,
            ...(extCtx.isExternal ? { externalContext: extCtx } : {}),
          })
        } finally {
          release()
        }
      }
      return request === undefined ? await send() : answer(await rt.admitRequest(request, send))
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'ask_back',
    description: 'While doing a delegated work (#W…), ask the calling Bot a blocking question or request a decision without closing the work. Your turn yields immediately until the caller calls answer_work or cancel_work.',
    parameters: {
      question: { type: 'string', required: true, description: 'Specific question or decision needed to continue this work' },
      work_id: { type: 'string', description: 'Optional work ref (e.g. W1) or id; defaults to the work this turn is handling' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const extCtx = executionContextOf(exec)
      if (extCtx.isExternalPast) return 'This external session segment is archived.'
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use ask_back.'
      const question = String(args.question ?? '').trim()
      if (question === '') return 'Write the question you need answered.'
      const turn = rt.live.get(exec.agent?.id)
      const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
      const resolved = explicit !== undefined
        ? rt.resolveWork?.(explicit)
        : (() => {
            const active = extCtx.isExternal ? extCtx.workId : (rt.workOf?.(turn?.info) ?? rt.resolveWorkForSession?.(exec.agent?.id, { ensureForeground: false })?.workId)
            return active ? rt.resolveWork?.(active) : undefined
          })()
      if (resolved === undefined) {
        const closed = explicit !== undefined ? rt.closedWorkOf?.(explicit) : undefined
        if (closed !== undefined) refuse(`Work #${closed.ref ?? closed.id} is already ${closed.status}; you cannot ask back on a closed work.`)
        refuse('No open delegated work found for this turn.')
      }
      if (extCtx.isExternal) {
        if (!extCtx.workId || resolved.id !== extCtx.workId) {
          refuse('In an external run, ask_back may only be called for the active child work of this turn.')
        }
        const resolvedRoot = resolved.dbWork?.rootWorkId ?? resolved.dbWork?.meta?.rootWorkId
        if (resolved.dbWork?.originKind !== 'external' || resolvedRoot !== extCtx.rootWorkId) {
          refuse('Work does not belong to this external run.')
        }
      }
      if (resolved.work.to !== sender.id) refuse(`Work #${resolved.work.ref ?? resolved.id} is not assigned to you.`)
      const caller = rt.botOf(resolved.work.from)
      if (caller === undefined) refuse('The calling Bot is no longer on the team.')
      const body = absoluteLinks(question, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const long = await rt.attachLong(body, `Question from ${sender.name}.txt`)
      if (long === undefined) return tooLong(body)
      const askExchangeId = randomUUID()
      const outcome = rt.askBackWork?.(resolved.id, question, {
        ...(extCtx.isExternal ? { expectedContext: { isExternal: true, externalRootWorkId: extCtx.rootWorkId, activeWorkId: extCtx.workId } } : {}),
        bodyPreview: oneLine(body, 400),
        payload: {
          role: 'ask_back',
          askWork: resolved.id,
          ...(resolved.work.ref ? { workRef: resolved.work.ref } : {}),
          fromId: sender.id,
          fromName: sender.name,
          toId: caller.id,
          text: long.text,
          ...(long.files?.length ? { files: long.files } : {}),
          ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
          exchangeId: askExchangeId,
          pairExchange: { id: askExchangeId, from: sender.id, to: caller.id, work: resolved.id },
        },
      })
      if (outcome?.error === 'ask_cycle') {
        refuse(`Cannot ask ${caller.name} back because it is already waiting on a question to you. Ask the user directly instead.`)
      }
      if (outcome?.error !== undefined) {
        refuse(`Cannot ask back on work #${resolved.work.ref ?? resolved.id}: ${outcome.error}.`)
      }
      if (turn !== undefined) turn.askedBackWork = resolved.id
      void Promise.resolve(rt.recordPairExchange?.({
        id: askExchangeId,
        from: sender.id,
        to: caller.id,
        role: 'ask_back',
        text: long.text,
        workRef: resolved.work.ref,
        length: long.length,
        ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
        files: long.files,
        work: resolved.id,
        delivered: typeof rt.markPairExchangeDelivered !== 'function',
      })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))
      if (!(await rt.wakeRoomClarification?.(outcome?.targetWorkId, 'ask', outcome?.message)) && typeof rt.kickScheduler === 'function') {
        await rt.kickScheduler({ botId: caller.id, workId: outcome.targetWorkId })
      }
      yieldTurn(exec, 'waiting_ask_back')
      const ref = resolved.work.ref ? `#${resolved.work.ref}` : resolved.id
      return `Sent your question on work ${ref} to ${caller.name}. Your turn is paused until ${caller.name} calls answer_work or cancel_work.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'answer_work',
    description: 'Answer a teammate\'s ask_back question on a work you delegated (#W…), resuming that work.',
    parameters: {
      answer: { type: 'string', required: true, description: 'The information or decision needed to unblock the teammate' },
      work_id: { type: 'string', description: 'Optional work ref (e.g. W1) or id; defaults to the question waiting on you' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const extCtx = executionContextOf(exec)
      if (extCtx.isExternalPast) return 'This external session segment is archived.'
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use answer_work.'
      const answerText = String(args.answer ?? '').trim()
      if (answerText === '') return 'Write the answer to send.'
      const turn = rt.live.get(exec.agent?.id)
      const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
      let resolved
      if (explicit !== undefined) {
        resolved = rt.resolveWork?.(explicit)
      } else if (turn?.info?.askWork !== undefined) {
        resolved = rt.resolveWork?.(turn.info.askWork)
      } else {
        const waiting = rt.needInputWorksFor?.(sender.id, extCtx.isExternal ? { isExternal: true, externalRootWorkId: extCtx.rootWorkId, parentWorkId: extCtx.workId } : undefined) ?? []
        if (waiting.length === 1) resolved = waiting[0]
        else if (waiting.length > 1) refuse(`Multiple works need your answer (${waiting.map(item => `#${item.work.ref ?? item.id}`).join(', ')}); pass work_id.`)
      }
      if (resolved === undefined) {
        const closed = explicit !== undefined ? rt.closedWorkOf?.(explicit) : undefined
        if (closed !== undefined) refuse(`Work #${closed.ref ?? closed.id} is already ${closed.status}; do not reply to a closed work.`)
        refuse('No work is currently waiting for your answer.')
      }
      if (extCtx.isExternal) {
        const resolvedRoot = resolved.dbWork?.rootWorkId ?? resolved.dbWork?.meta?.rootWorkId
        if (resolved.dbWork?.originKind !== 'external' || resolvedRoot !== extCtx.rootWorkId) {
          refuse(`Work #${resolved.work.ref ?? resolved.id} does not belong to this external run.`)
        }
        if (resolved.work.parent !== extCtx.workId) {
          refuse(`Work #${resolved.work.ref ?? resolved.id} is not a direct child of this turn.`)
        }
        if (rt.coordDb?.isExternalRootStoppingOrTerminal?.(extCtx.rootWorkId) === true) {
          refuse('This external run is stopping or finished.')
        }
      } else if (resolved.dbWork?.originKind === 'external') {
        refuse(`Work #${resolved.work.ref ?? resolved.id} belongs to an external run and cannot be answered from here.`)
      }
      if (resolved.work.from !== sender.id) refuse(`Work #${resolved.work.ref ?? resolved.id} was not delegated by you.`)
      if (resolved.work.state !== 'need_input') {
        refuse(`Work #${resolved.work.ref ?? resolved.id} is ${resolved.work.state}, not waiting for an answer.`)
      }
      const worker = rt.botOf(resolved.work.to)
      if (worker === undefined) refuse('The assigned Bot is no longer on the team.')
      const body = absoluteLinks(answerText, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const long = await rt.attachLong(body, `Answer from ${sender.name}.txt`)
      if (long === undefined) return tooLong(body)
      const senderAddr = extCtx.isExternal
        ? extCtx.logicalAddress
        : (rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }) ?? foregroundAddress(sender.id))
      const answerExchangeId = randomUUID()
      const outcome = rt.answerWork?.(resolved.id, long.text, {
        senderBotId: sender.id,
        senderAddress: senderAddr,
        ...(extCtx.isExternal ? { expectedContext: { isExternal: true, externalRootWorkId: extCtx.rootWorkId, parentWorkId: extCtx.workId } } : {}),
        payload: {
          role: 'answer',
          work: resolved.id,
          ...(resolved.work.ref ? { workRef: resolved.work.ref } : {}),
          fromId: sender.id,
          fromName: sender.name,
          toId: worker.id,
          text: long.text,
          ...(long.files?.length ? { files: long.files } : {}),
          ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
          exchangeId: answerExchangeId,
          pairExchange: { id: answerExchangeId, from: sender.id, to: worker.id, work: resolved.id },
        },
      })
      if (outcome?.error !== undefined) refuse(`Could not answer work #${resolved.work.ref ?? resolved.id}: ${outcome.error}.`)
      void Promise.resolve(rt.recordPairExchange?.({
        id: answerExchangeId,
        from: sender.id,
        to: worker.id,
        role: 'answer',
        text: long.text,
        sessionId: resolved.work.toSession,
        workRef: resolved.work.ref,
        length: long.length,
        ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
        files: long.files,
        work: resolved.id,
        delivered: typeof rt.markPairExchangeDelivered !== 'function',
      })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))
      const ref = resolved.work.ref ? `#${resolved.work.ref}` : resolved.id
      const roomWoken = await rt.wakeRoomClarification?.(resolved.id, 'answer')
      if (!roomWoken) {
        if (outcome?.workWoken !== true && outcome?.work?.status === 'running') {
          if (typeof rt.recoverStrandedRunningWorkAsync === 'function') {
            await rt.recoverStrandedRunningWorkAsync(resolved.id, { reason: 'answer_work_stranded_running' })
          } else {
            rt.recoverStrandedRunningWork?.(resolved.id, { reason: 'answer_work_stranded_running' })
          }
        }
        let dispatchError
        if (typeof rt.kickScheduler === 'function') {
          try {
            await rt.kickScheduler({ botId: worker.id, workId: resolved.id, throwOnError: true, suppressParentNotify: false })
          } catch (error) {
            if (error?.delivered !== true) dispatchError = error
          }
        }
        const latest = rt.existingCoordDb?.()?.getWork(resolved.id)
        if (latest?.status === 'failed' || latest?.status === 'stopped') {
          const detail = dispatchError?.message ?? latest.error?.message
          refuse(`Recorded your answer for ${worker.name} on work ${ref}, but resuming failed (${latest.status}${detail ? `: ${detail}` : ''}).`)
        }
        if (latest?.status === 'paused' || latest?.status === 'needs_verification') {
          const detail = dispatchError?.message ?? latest.pauseReason ?? latest.status
          if (dispatchError !== undefined) {
            refuse(`Recorded your answer for ${worker.name} on work ${ref}, but the work paused (${detail}).`)
          }
          return `Answered ${worker.name} on work ${ref}, but the work is paused (${detail}); use cancel_work to drop it if no longer needed.`
        }
        if (latest?.status === 'queued') {
          if (dispatchError !== undefined) {
            return `Answered ${worker.name} on work ${ref}; initial wake hit a transient error (${dispatchError.message ?? dispatchError}), so it is queued and will retry automatically. Reply [PASS] if nothing needs to be told to the user.`
          }
          return `Answered ${worker.name} on work ${ref}; it is queued and will resume once ${worker.name} is free. Reply [PASS] if nothing needs to be told to the user.`
        }
        if (dispatchError !== undefined) {
          refuse(`Recorded your answer for ${worker.name} on work ${ref}, but could not wake ${worker.name}: ${dispatchError.message ?? dispatchError}.`)
        }
      }
      return `Answered ${worker.name} on work ${ref}; it will resume and return the result when done. Reply [PASS] if nothing needs to be told to the user.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'cancel_work',
    description: 'Silently cancel an open, waiting, or paused work you delegated (#W… or Bot name). Aborts in-flight execution and records the reason in the Bot\'s context WITHOUT waking it to reply.',
    parameters: {
      target: { type: 'string', required: true, description: 'Work ref (e.g. W1), work id, or exact Bot name from list_bots' },
      reason: { type: 'string', description: 'Optional brief reason why the work is no longer needed' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const extCtx = executionContextOf(exec)
      if (extCtx.isExternalPast) return 'This external session segment is archived.'
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use cancel_work.'
      const key = String(args.target ?? '').trim()
      if (key === '') return 'Specify a work ref (e.g. W1) or Bot name to cancel.'
      const reason = String(args.reason ?? '').trim()
      if (extCtx.isExternal && rt.coordDb?.isExternalRootStoppingOrTerminal?.(extCtx.rootWorkId) === true) {
        return 'This external run is stopping or finished.'
      }
      const byRef = rt.resolveWork?.(key)
      let matches = []
      if (byRef !== undefined) {
        if (extCtx.isExternal) {
          const resolvedRoot = byRef.dbWork?.rootWorkId ?? byRef.dbWork?.meta?.rootWorkId
          if (byRef.dbWork?.originKind !== 'external' || resolvedRoot !== extCtx.rootWorkId
            || byRef.work.from !== sender.id || byRef.work.parent !== extCtx.workId) {
            refuse(`Work #${byRef.work.ref ?? byRef.id} is not a direct child work you can cancel in this external run.`)
          }
        } else {
          if (byRef.dbWork?.originKind === 'external') {
            const extRootId = byRef.dbWork.rootWorkId ?? byRef.dbWork.meta?.rootWorkId ?? (byRef.dbWork.externalRunId ? byRef.dbWork.workId : undefined)
            const rootRow = extRootId ? rt.coordDb?.getWork?.(extRootId) : undefined
            const ownerBotId = rootRow?.botId ?? byRef.dbWork.botId
            if (!rootRow || (!rt.isMain(sender.id) && ownerBotId !== sender.id)) {
              refuse(`Only ${rt.botOf(ownerBotId)?.name ?? 'the owning Bot'} or the Main Bot (Chief) can cancel external work #${byRef.work.ref ?? byRef.id}.`)
            }
            if (!writableCoordDb() || typeof rt.cancelExternalRun !== 'function') {
              refuse('External run cancellation is unavailable right now.')
            }
            const cleanReason = reason || `Cancelled by ${sender.name}.`
            const runId = rootRow.externalRunId ?? rootRow.external_run_id ?? rootRow.meta?.external?.runId ?? undefined
            const res = await rt.cancelExternalRun({
              ...(runId ? { runId } : {}),
              rootWorkId: rootRow.workId,
              reason: cleanReason,
            })
            if (res?.ok === false) {
              const detail = (res.errors ?? []).map(e => e.message).join('; ') || res.status || 'cancellation did not complete'
              refuse(`Could not finish cancelling external run ${runId ?? rootRow.workId}: ${detail}`)
            }
            const threadEntry = Object.values(state.externalSessions ?? {}).find(e => e && (e.role ?? 'root') === 'root' && e.archivedAt == null && e.rootWorkId === rootRow.workId)
            if (threadEntry?.threadId) {
              await sendSilentNote({
                senderId: sender.id,
                senderName: sender.name,
                senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
                targetId: threadEntry.botId,
                targetSession: threadEntry.sessionId,
                targetAddress: rt.externalAddress?.(threadEntry.threadId) ?? `ext:${threadEntry.threadId}`,
                targetWorkId: rootRow.workId,
                role: 'stopped',
                text: cleanReason,
                dedupKey: `ext-cancel:${rootRow.workId}:${Date.now()}`,
              }).catch(error => rt.warn?.('ds-bot: silent external cancel notice failed: %s', error))
              threadEntry.updatedAt = Date.now()
              await rt.save().catch(error => rt.warn?.('ds-bot: saving external thread timestamp failed: %s', error))
            }
            rt.inboxChanged?.()
            return `Cancelled external run ${runId ?? rootRow.workId} (status: ${res?.status ?? 'stopped'}). Other threads and desktop chat were not affected.`
          }
          if (byRef.work.from !== sender.id && !rt.isMain(sender.id)) {
            refuse(`Only ${rt.botOf(byRef.work.from)?.name ?? 'the caller'} or a Main Bot can cancel work #${byRef.work.ref ?? byRef.id}.`)
          }
        }
        matches = [byRef]
      } else {
        const closed = rt.closedWorkOf?.(key)
        if (closed !== undefined) return `Work #${closed.ref ?? closed.id} is already ${closed.status}; nothing left to cancel.`
        const bot = rt.findBot(key)
        if (bot === undefined) return `No open work or Bot named "${key}".`
        matches = rt.openWorksBetween?.(
          sender.id,
          bot.id,
          extCtx.isExternal ? { isExternal: true, externalRootWorkId: extCtx.rootWorkId, parentWorkId: extCtx.workId } : undefined,
        ) ?? []
        if (!extCtx.isExternal && matches.length === 0 && rt.isMain(sender.id) && hasCoordDb()) {
          matches = rt.coordDb.listWorks({ botId: bot.id, activeOnly: true, limit: 100 })
            .filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup' && w.originKind !== 'external')
            .map(w => rt.resolveWork?.(w.workId))
            .filter(Boolean)
        }
        if (matches.length === 0) {
          if (!extCtx.isExternal && (rt.isMain(sender.id) || bot.id === sender.id)) {
            const activeExt = collectExternalRunRecords({ botId: bot.id }).filter(r => EXTERNAL_ACTIVE_STATUSES.has(r.status))
            if (activeExt.length > 0) {
              return `No open internal delegated work for ${bot.name}. ${bot.name} has ${activeExt.length} active external run${activeExt.length === 1 ? '' : 's'} — use list_external_runs, cancel_external_run, or resolve_external_input to manage external runs.`
            }
          }
          return `No open delegated work for ${bot.name}; nothing to cancel (do not send a wrap-up request).`
        }
      }
      const cancelledRefs = []
      const senderAddr = extCtx.isExternal
        ? extCtx.logicalAddress
        : rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id })
      for (const item of matches) {
        const snapshot = rt.cancelWork?.(item.id, {
          by: sender.id,
          reason,
          cascadeChildren: true,
          ...(extCtx.isExternal ? { expectedContext: { isExternal: true, externalRootWorkId: extCtx.rootWorkId, parentWorkId: extCtx.workId, byBotId: sender.id } } : {}),
        })
        if (snapshot === undefined) continue
        cancelledRefs.push(snapshot.ref ? `#${snapshot.ref}` : snapshot.id)
        await rt.abortWorkExecution?.(snapshot, { reason, by: sender.id }).catch(() => {})
        if (snapshot.to && rt.botOf(snapshot.to) !== undefined && snapshot.state !== 'paused') {
          const note = reason || `Work ${snapshot.ref ? `#${snapshot.ref} ` : ''}was cancelled.`
          await sendSilentNote({
            senderId: sender.id,
            senderName: sender.name,
            senderAddress: senderAddr,
            targetId: snapshot.to,
            targetSession: snapshot.toSession,
            targetAddress: snapshot.logicalAddress,
            targetWorkId: snapshot.id,
            role: 'cancelled',
            text: note,
            workRef: snapshot.ref,
            dedupKey: `cancel:${item.id}`,
          }).catch(error => rt.warn?.('ds-bot: silent cancel notice failed: %s', error))
        }
      }
      void rt.kickScheduler?.().catch(() => {})
      return `Cancelled ${cancelledRefs.join(', ')} silently. The Bot was not woken and will not reply.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'note_bot',
    description: 'Leave a one-way silent FYI note in another Bot\'s context WITHOUT waking it or triggering a reply. Use this for wrap-ups, status updates, or facts the Bot only needs next time it works.',
    parameters: {
      to: { type: 'string', required: true, description: 'Exact Bot name from list_bots' },
      note: { type: 'string', required: true, description: 'Factual note to leave silently (no reply will come back)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use note_bot.'
      const room = rt.roomOf(rt.groupOwners.get(exec.agent?.id)?.roomId)
      if (room !== undefined) refuse('In a group chat, write a normal reply to share an update with members. Mentions in that reply are for display only.')
      const target = rt.findBot(args.to)
      if (target === undefined) return `No Bot named ${args.to}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}`
      if (target.id === sender.id) return 'You cannot leave a note for yourself.'
      const rawNote = String(args.note ?? '').trim()
      if (rawNote === '') return 'Write a note to leave.'
      const text = absoluteLinks(rawNote, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const long = await rt.attachLong(text, `Note from ${sender.name}.txt`)
      if (long === undefined) return tooLong(text)
      await sendSilentNote({
        senderId: sender.id,
        senderName: sender.name,
        senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
        targetId: target.id,
        role: 'note',
        text: long.text,
        files: long.files,
        length: long.length,
        ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
      })
      return `Left a silent note for ${target.name}. It was not woken and will not reply; it will read this note next time it works.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'stop_bot',
    description: 'Main Bot only. Stop another Bot\'s running turn, background tasks, and open delegated works immediately. Logs why silently in its context without waking it to reply.',
    parameters: {
      bot: { type: 'string', required: true, description: 'Exact Bot name from list_bots' },
      reason: { type: 'string', description: 'Why it was stopped; logged silently for its next run' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined || !rt.isMain(sender.id)) refuse('Only a Main Bot can stop other Bots.')
      const target = rt.findBot(args.bot)
      if (target === undefined) refuse(`No Bot named ${args.bot}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}`)
      if (target.id === sender.id) refuse('You cannot stop yourself.')
      const { running } = activeSessions(target.id)
      const activeTasks = (target.tasks ?? []).filter(task => task && ['running', 'waiting_work', 'waiting_approval'].includes(task.status))
      const allOpenWorks = hasCoordDb()
        ? rt.coordDb.listWorks({ botId: target.id, activeOnly: true, limit: 200 })
            .filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup')
        : []
      const internalWorks = allOpenWorks.filter(w => w.originKind !== 'external')
      const externalWorks = hasCoordDb()
        ? (typeof rt.coordDb.listExternalWorksByBot === 'function'
            ? rt.coordDb.listExternalWorksByBot(target.id).filter(w => w && !TERMINAL_EXTERNAL_WORK_STATUSES.has(w.status))
            : allOpenWorks.filter(w => w.originKind === 'external'))
        : []
      const extRootTargets = new Map()
      for (const w of externalWorks) {
        const extRootId = w.rootWorkId ?? w.meta?.rootWorkId ?? (w.externalRunId ? w.workId : undefined)
        if (!extRootId || extRootTargets.has(extRootId)) continue
        const rootRow = rt.coordDb?.getWork?.(extRootId)
        if (rootRow && TERMINAL_EXTERNAL_WORK_STATUSES.has(rootRow.status)) continue
        const runId = rootRow?.externalRunId ?? rootRow?.external_run_id ?? w.externalRunId ?? rootRow?.meta?.external?.runId ?? null
        const threadEntry = Object.values(state.externalSessions ?? {}).find(e => e && (e.role ?? 'root') === 'root' && e.archivedAt == null && e.rootWorkId === extRootId)
        extRootTargets.set(extRootId, { rootWorkId: extRootId, runId, threadEntry })
      }
      for (const entry of Object.values(state.externalSessions ?? {})) {
        if (!entry || (entry.role ?? 'root') !== 'root' || entry.archivedAt != null || entry.botId !== target.id || !entry.rootWorkId) continue
        if (extRootTargets.has(entry.rootWorkId)) continue
        const rootRow = rt.coordDb?.getWork?.(entry.rootWorkId)
        if (!rootRow || TERMINAL_EXTERNAL_WORK_STATUSES.has(rootRow.status)) continue
        extRootTargets.set(entry.rootWorkId, {
          rootWorkId: entry.rootWorkId,
          runId: rootRow.externalRunId ?? rootRow.external_run_id ?? rootRow.meta?.external?.runId ?? null,
          threadEntry: entry,
        })
      }
      if (running.length === 0 && activeTasks.length === 0 && internalWorks.length === 0 && extRootTargets.size === 0) {
        refuse(`${target.name} is not running right now, so there is nothing to stop. Use delegate_work to assign work.`)
      }
      const nonTaskRunning = running.filter(sessionId => !rt.taskOwners?.has(sessionId))
      const originalTurns = new Map(nonTaskRunning.map(sessionId => [sessionId, rt.live.get(sessionId)?.turn]))
      const why = String(args.reason ?? '').trim() || `Stopped by ${sender.name}; previous turn was ended on purpose.`
      let stoppedInternalCount = 0
      for (const work of internalWorks) {
        const snapshot = rt.cancelWork?.(work.workId, { by: sender.id, reason: why, cascadeChildren: true })
        if (snapshot === undefined) continue
        stoppedInternalCount += 1
        const result = await rt.abortWorkExecution?.(snapshot, { reason: why, by: sender.id }).catch(() => {})
        for (const { sessionId, turn } of result?.cancelledTurns ?? []) {
          if (originalTurns.get(sessionId) === turn) originalTurns.delete(sessionId)
        }
      }
      let stoppedExternalCount = 0
      const extErrors = []
      for (const extTarget of extRootTargets.values()) {
        if (typeof rt.cancelExternalRun !== 'function') {
          extErrors.push(`${extTarget.rootWorkId}: external run cancellation is unavailable`)
          continue
        }
        const res = await rt.cancelExternalRun({
          ...(extTarget.runId ? { runId: extTarget.runId } : {}),
          rootWorkId: extTarget.rootWorkId,
          reason: why,
        }).catch(error => ({ ok: false, errors: [{ message: error?.message ?? String(error) }] }))
        if (res?.ok !== false) {
          stoppedExternalCount += 1
          if (extTarget.threadEntry?.threadId && extTarget.threadEntry.archivedAt == null) {
            await sendSilentNote({
              senderId: sender.id,
              senderName: sender.name,
              senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
              targetId: extTarget.threadEntry.botId,
              targetSession: extTarget.threadEntry.sessionId,
              targetAddress: rt.externalAddress?.(extTarget.threadEntry.threadId) ?? `ext:${extTarget.threadEntry.threadId}`,
              targetWorkId: extTarget.rootWorkId,
              role: 'stopped',
              text: why,
              dedupKey: `ext-stop:${extTarget.rootWorkId}:${Date.now()}`,
            }).catch(error => rt.warn?.('ds-bot: silent external stop notice failed: %s', error))
          }
        } else {
          extErrors.push(`${extTarget.rootWorkId}: ${(res.errors ?? []).map(e => e.message).join('; ') || res.status || 'failed'}`)
        }
      }
      const places = nonTaskRunning.map(whereOf)
      if (activeTasks.length > 0) {
        await rt.stopAllTasksOfBot?.(target, why, { tasks: activeTasks })
        places.push(`${activeTasks.length} background task${activeTasks.length === 1 ? '' : 's'}`)
      }
      for (const [sessionId, turn] of originalTurns) {
        // The work stop may have removed a queued delivery while the original turn kept running.
        if (rt.live.get(sessionId)?.turn !== turn) continue
        const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
        if (rt.live.get(sessionId)?.turn === turn) {
          agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
        }
      }
      if (places.length === 0) {
        if (stoppedInternalCount > 0) places.push(`${stoppedInternalCount} open work${stoppedInternalCount === 1 ? '' : 's'}`)
        if (stoppedExternalCount > 0) places.push(`${stoppedExternalCount} external run${stoppedExternalCount === 1 ? '' : 's'}`)
      } else if (stoppedExternalCount > 0) {
        places.push(`${stoppedExternalCount} external run${stoppedExternalCount === 1 ? '' : 's'}`)
      }
      rt.inboxChanged?.()
      if (places.length === 0 && extErrors.length > 0) {
        refuse(`Failed to stop ${target.name}'s external run(s): ${extErrors.join('; ')}`)
      }
      await sendSilentNote({
        senderId: sender.id,
        senderName: sender.name,
        senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
        targetId: target.id,
        role: 'stopped',
        text: why,
      }).catch(error => rt.warn?.('ds-bot: silent stop notice failed: %s', error))
      void rt.kickScheduler?.().catch(() => {})
      const errSuffix = extErrors.length > 0 ? ` External run errors: ${extErrors.join('; ')}.` : ''
      return `Stopped ${target.name} in ${places.join(' and ')}. The reason was logged silently; ${target.name} was not woken to reply.${errSuffix}`
    },
  }))

  const CHIEF_SELF_CAP_REFUSAL = 'Chief already has default access to all team-enabled, non-blocked capabilities (heavy execution, shell, and browser/device tools remain blocked). Disabled or unapproved items require user approval in Settings → Tools → Capabilities. Do not open a self-capability approval card.'
  const isAuthorizedChiefCall = (exec, self) => {
    const sid = exec?.agent?.id
    if (typeof sid === 'string' && (rt.externalOwners?.has?.(sid) === true || rt.externalPastOwners?.has?.(sid) === true)) {
      return false
    }
    return Boolean(self && rt.isMain(self))
  }
  const resolveExternalManageActor = (exec, actionVerb) => {
    const sid = exec?.agent?.id
    const extCtx = executionContextOf(exec)
    if (extCtx.isExternal || extCtx.isExternalPast || (typeof sid === 'string' && (rt.externalOwners?.has?.(sid) === true || rt.externalPastOwners?.has?.(sid) === true))) {
      refuse(`External sessions cannot ${actionVerb}.`)
    }
    const sender = callerBot(exec)
    if (sender === undefined) refuse(`Only Bots on the team can ${actionVerb}.`)
    return { sender, isChief: isAuthorizedChiefCall(exec, sender.id) }
  }
  const cleanChiefDir = async (rawInput) => {
    const text = unquote(String(rawInput ?? ''))
    if (text === '') return undefined
    const expanded = expandHome(text)
    if (!isAbsolute(expanded)) throw new Error(`Give the full path of the folder, not ${text}`)
    const cleaned = await rt.cleanWorkDir(text)
    const target = cleaned ?? await rt.real(expanded)
    const refusal = chiefDisallowedDirReason(target, { rt })
    if (refusal) throw new Error(refusal)
    return cleaned
  }
  const cleanChiefExtraDirs = async (rawInput) => {
    if (!Array.isArray(rawInput) || rawInput.some(item => typeof item !== 'string')) {
      throw new Error('extra_dirs must be an array of folder path strings.')
    }
    const dirs = await rt.cleanExtraDirs(rawInput)
    for (const dir of dirs) {
      const refusal = chiefDisallowedDirReason(dir, { rt })
      if (refusal) throw new Error(refusal)
    }
    return dirs
  }

  rt.teamTools.push(defineTool({
    name: 'list_external_runs',
    description: 'List external conversations and run states (waiting for input, waiting approval, paused, delegating, running, queued, or terminal) with threadId, runId, rootWorkId, and open question waitId. An entry Bot inspects its own external runs; the Main Bot (Chief) can inspect across all Bots.',
    parameters: {
      bot: { type: 'string', description: 'Optional exact Bot name from list_bots to filter by (Chief only for other Bots)' },
      status: { type: 'string', enum: ['active', 'waiting', 'running', 'all'], description: 'Status filter: "active" (default: waiting + running), "waiting", "running", or "all"' },
      include_archived: { type: 'boolean', description: 'Include archived external threads when status is "all"' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const { sender, isChief } = resolveExternalManageActor(exec, 'inspect external runs')
      let filterBot
      if (args.bot !== undefined && String(args.bot).trim() !== '') {
        filterBot = rt.findBot(String(args.bot).trim())
        if (filterBot === undefined) return `No Bot named ${args.bot}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}`
        if (!isChief && filterBot.id !== sender.id) {
          refuse('Only the Main Bot (Chief) can inspect another Bot\'s external runs. Leave out bot to inspect your own external runs, or ask Chief with delegate_work.')
        }
      }
      const mode = typeof args.status === 'string' && ['active', 'waiting', 'running', 'all'].includes(args.status)
        ? args.status
        : 'active'
      const includeArchived = mode === 'all' && args.include_archived === true
      const all = collectExternalRunRecords({ botId: isChief ? filterBot?.id : sender.id, includeArchived })
      const filtered = all.filter((rec) => {
        if (mode === 'waiting') return EXTERNAL_WAIT_STATUSES.has(rec.status)
        if (mode === 'running') return EXTERNAL_RUN_STATUSES.has(rec.status)
        if (mode === 'active') return EXTERNAL_ACTIVE_STATUSES.has(rec.status)
        return true
      })
      if (filtered.length === 0) {
        const scope = isChief ? (filterBot ? ` for ${filterBot.name}` : '') : ` for ${sender.name}`
        return `No ${mode === 'all' ? '' : `${mode} `}external runs${scope}.`
      }
      return [`External runs (${filtered.length}, filter: ${mode}):`, ...filtered.map(formatExternalRecordSummary)].join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'cancel_external_run',
    description: 'Precisely cancel an external run (and its delegated child works) from an internal session without affecting other external threads or desktop chat. An entry Bot can cancel its own external runs; the Main Bot (Chief) can cancel across all Bots.',
    parameters: {
      target: { type: 'string', description: 'External runId, rootWorkId, waitId, threadId, threadKey ("<caller> · <threadKey>"), or exact Bot name (optional for an entry Bot with a single active run)' },
      bot: { type: 'string', description: 'Optional exact Bot name to narrow matching (Chief only for other Bots)' },
      reason: { type: 'string', description: 'Optional reason logged silently in the external thread' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const { sender, isChief } = resolveExternalManageActor(exec, 'cancel external runs')
      if (!writableCoordDb() || typeof rt.cancelExternalRun !== 'function') {
        refuse('External run cancellation is unavailable right now.')
      }
      const rawTarget = String(args.target ?? '').trim()
      const rawBot = String(args.bot ?? '').trim()
      const implicitSelf = rawTarget === '' && rawBot === '' && !isChief
      const cleanTarget = rawTarget || rawBot
      if (!implicitSelf && cleanTarget === '') {
        return 'Specify target (runId, rootWorkId, waitId, threadId, threadKey, or Bot name).'
      }
      const matched = resolveExternalTarget(cleanTarget, {
        botFilter: args.bot,
        scopedBotId: isChief ? undefined : sender.id,
        preferOpenQuestion: false,
        implicitSelf,
      })
      if (matched.error) {
        if (!implicitSelf && cleanTarget !== '') {
          const directWork = rt.coordDb.getWork?.(cleanTarget) ?? rt.coordDb.getWorkByExternalRunId?.(cleanTarget)
          if (directWork && directWork.originKind === 'external') {
            if (!isChief && directWork.botId !== sender.id) refuse(EXTERNAL_CROSS_BOT_REFUSAL)
            if (TERMINAL_EXTERNAL_WORK_STATUSES.has(directWork.status)) {
              return `External run ${directWork.externalRunId ?? directWork.workId} is already ${directWork.status === 'done' ? 'completed' : directWork.status}; nothing left to cancel.`
            }
          }
        }
        return matched.error
      }
      const rec = matched.record
      if (!rec.rootWorkId) {
        return `External thread "${rec.threadId || rec.threadKey}" has no active run to cancel (status: ${rec.status}).`
      }
      if (TERMINAL_EXTERNAL_WORK_STATUSES.has(rec.work?.status) || ['completed', 'failed', 'stopped', 'idle'].includes(rec.status)) {
        return `External run ${rec.runId ?? rec.rootWorkId} is already ${rec.status}; nothing left to cancel.`
      }
      const cleanReason = String(args.reason ?? '').trim() || `Cancelled by ${sender.name}.`
      const res = await rt.cancelExternalRun({
        ...(rec.runId ? { runId: rec.runId } : {}),
        rootWorkId: rec.rootWorkId,
        reason: cleanReason,
      })
      if (res?.ok === false) {
        const detail = (res.errors ?? []).map(e => e.message).join('; ') || res.status || 'cancellation did not complete'
        refuse(`Could not finish cancelling external run ${rec.runId ?? rec.rootWorkId}: ${detail}`)
      }
      if (rec.threadEntry && rec.threadEntry.archivedAt == null) {
        await sendSilentNote({
          senderId: sender.id,
          senderName: sender.name,
          senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
          targetId: rec.botId,
          targetSession: rec.sessionId,
          targetAddress: rt.externalAddress?.(rec.threadId) ?? `ext:${rec.threadId}`,
          targetWorkId: rec.rootWorkId,
          role: 'stopped',
          text: cleanReason,
          dedupKey: `ext-cancel:${rec.rootWorkId}:${Date.now()}`,
        }).catch(error => rt.warn?.('ds-bot: silent external cancel notice failed: %s', error))
        rec.threadEntry.updatedAt = Date.now()
        await rt.save().catch(error => rt.warn?.('ds-bot: saving external thread timestamp failed: %s', error))
      }
      rt.inboxChanged?.()
      const label = [rec.caller, rec.threadKey || rec.threadId].filter(Boolean).join(' · ') || rec.rootWorkId
      return `Cancelled external run ${rec.runId ?? rec.rootWorkId} (${rec.botName} · ${label}, status: ${res?.status ?? 'stopped'}). Other threads and desktop chat were not affected.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'resolve_external_input',
    description: 'Close an already-handled external question card (needs_input) from an internal session and mark the external run completed WITHOUT waking the entry Bot to re-execute. An entry Bot can resolve its own open external question cards; the Main Bot (Chief) can resolve across all Bots.',
    parameters: {
      target: { type: 'string', description: 'External waitId, runId, rootWorkId, threadId, threadKey ("<caller> · <threadKey>"), or exact Bot name (optional for an entry Bot with a single open question)' },
      bot: { type: 'string', description: 'Optional exact Bot name to narrow matching (Chief only for other Bots)' },
      resolution: { type: 'string', description: 'Internal factual note recorded silently for the Bot in the external thread (never sent to the external caller)' },
      external_reply: { type: 'string', description: 'Optional short caller-safe status reply returned as the external run replyText (defaults to "Closed without re-running.")' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const { sender, isChief } = resolveExternalManageActor(exec, 'resolve external input waits')
      if (!writableCoordDb() || typeof rt.coordDb?.resolveExternalQuestionWait !== 'function') {
        refuse('Resolving external input waits is unavailable right now.')
      }
      const rawTarget = String(args.target ?? '').trim()
      const rawBot = String(args.bot ?? '').trim()
      const implicitSelf = rawTarget === '' && rawBot === '' && !isChief
      const cleanTarget = rawTarget || rawBot
      if (!implicitSelf && cleanTarget === '') {
        return 'Specify target (waitId, runId, rootWorkId, threadId, threadKey, or Bot name).'
      }
      const matched = resolveExternalTarget(cleanTarget, {
        botFilter: args.bot,
        scopedBotId: isChief ? undefined : sender.id,
        preferOpenQuestion: true,
        implicitSelf,
      })
      if (matched.error) return matched.error
      const rec = matched.record
      if (!rec.rootWorkId || !rec.openQuestionWait) {
        if (rec.status === 'running' || rec.status === 'delegating' || rec.status === 'queued' || rec.status === 'stopping') {
          return `External run ${rec.runId ?? rec.rootWorkId ?? rec.threadId} has no open question wait (currently ${rec.status}); use cancel_external_run to abort it.`
        }
        return `External thread ${rec.threadId || rec.rootWorkId} has no open question wait (status: ${rec.status}).`
      }
      if (rec.sessionId && (
        rt.live?.get?.(rec.sessionId)?.turn !== undefined
        || (rt.runningJobs?.(rec.sessionId)?.length ?? 0) > 0
        || rt.waitsForApproval?.(rec.sessionId) === true
        || rt.hasSubagents?.(rec.sessionId) === true
      )) {
        refuse(`External thread ${rec.threadId || rec.rootWorkId} is actively executing right now. Wait for it to pause or use cancel_external_run to abort it.`)
      }
      const cleanInternalNote = String(args.resolution ?? '').trim()
        || `Handled by ${sender.name}; closed pending question card without re-running.`
      const cleanExternalReply = String(args.external_reply ?? '').trim() || 'Closed without re-running.'
      let outcome
      try {
        outcome = rt.coordDb.resolveExternalQuestionWait({
          ...(rec.runId ? { runId: rec.runId } : {}),
          rootWorkId: rec.rootWorkId,
          waitId: rec.openQuestionWait.waitId,
          version: rec.openQuestionWait.version,
          externalReply: cleanExternalReply,
          internalSummary: cleanInternalNote,
          resolvedBy: isChief ? 'chief' : `bot:${sender.id}`,
        })
      } catch (error) {
        if (error?.status === 409 || error?.status === 404 || String(error?.code ?? '').startsWith('coordination/')) {
          refuse(error.message)
        }
        throw error
      }
      if (outcome?.replayed !== true) {
        if (rec.threadId && rec.threadEntry?.archivedAt == null) {
          await sendSilentNote({
            senderId: sender.id,
            senderName: sender.name,
            senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
            targetId: rec.botId,
            targetSession: rec.sessionId,
            targetAddress: rt.externalAddress?.(rec.threadId) ?? `ext:${rec.threadId}`,
            targetWorkId: rec.rootWorkId,
            role: 'note',
            text: cleanInternalNote,
            dedupKey: `ext-resolve:${rec.openQuestionWait.waitId}`,
          }).catch(error => rt.warn?.('ds-bot: silent external resolve notice failed: %s', error))
        }
        if (rec.threadEntry && rec.threadEntry.archivedAt == null) {
          rec.threadEntry.updatedAt = Date.now()
          rec.threadEntry.preview = oneLine(cleanInternalNote, 140)
          await rt.save().catch(error => rt.warn?.('ds-bot: saving resolved external thread preview failed: %s', error))
        }
        if (outcome?.snapshot) rt.emitExternalRunChanged?.(outcome.snapshot)
        rt.inboxChanged?.()
      }
      const label = [rec.caller, rec.threadKey || rec.threadId].filter(Boolean).join(' · ') || rec.rootWorkId
      return `Closed external question ${rec.openQuestionWait.waitId} (${rec.botName} · ${label}) and marked run ${rec.runId ?? rec.rootWorkId} completed without waking ${rec.botName} to re-run.`
    },
  }))
  const isDshIdGloballyDisabled = (id) => {
    const parsed = parseGrantId(id)
    if (!parsed) return true
    if (parsed.kind === 'tool') return teamDisabledToolsOf(rt).has(parsed.name)
    if (parsed.kind === 'skill') return teamDisabledSkillsOf(rt).has(parsed.name)
    if (parsed.kind === 'mcp') {
      return teamDisabledMcpServersOf(rt).has(parsed.name)
        || (parsed.tool !== undefined && teamDisabledToolsOf(rt).has(parsed.tool))
    }
    return true
  }
  const isDshIdInEnabledPool = async (id) => {
    const parsed = parseGrantId(id)
    if (!parsed) return false
    if (grantIdentity(rt, id) === undefined) return false
    if (isDshIdGloballyDisabled(id)) return false
    if (parsed.kind === 'skill' && typeof serviceOf(rt?.ctx, 'skills')?.list !== 'function') return false
    if (globalToolIds(rt).includes(id)) return true
    return isLiveDshCapability(rt, id)
  }
  const validateChiefDshAccessInput = async (rawDshAccess, target, { additive = false } = {}) => {
    if (!isPlainObject(rawDshAccess)) {
      throw new Error('dsh_access must be an object with selected canonical IDs.')
    }
    const badKeys = Object.keys(rawDshAccess).filter(key => key !== 'selected' && key !== 'mode')
    if (badKeys.length > 0 || (rawDshAccess.mode !== undefined && rawDshAccess.mode !== 'restrict') || !Array.isArray(rawDshAccess.selected)) {
      throw new Error('dsh_access only accepts selected (array of canonical IDs) and optional mode "restrict".')
    }
    if (rawDshAccess.selected.some(item => typeof item !== 'string')) {
      throw new Error('dsh_access.selected must contain canonical ID strings.')
    }
    const badIds = rawDshAccess.selected.filter(item => !parseGrantId(item))
    if (badIds.length > 0) {
      throw new Error(`Unsupported dsh_access.selected ID(s): ${badIds.join(', ')}.`)
    }
    const toolDefs = hasMcpServerShorthand(rawDshAccess.selected) ? await readBotToolDefs(rt) : undefined
    const expanded = []
    const seen = new Set()
    for (const raw of rawDshAccess.selected) {
      const parsed = parseGrantId(raw)
      if (parsed.kind === 'mcp' && parsed.tool === undefined) {
        const list = normalizeDshAccess({ mode: 'restrict', selected: [parsed.raw] }, { rt, ...(toolDefs === undefined ? {} : { toolDefs }) }).selected
        if (!Array.isArray(list) || list.length === 0) {
          throw new Error(`MCP server "${parsed.name}" has no live runtime tools available to assign.`)
        }
        for (const id of list) {
          if (!seen.has(id)) { seen.add(id); expanded.push(id) }
        }
      } else if (!seen.has(parsed.raw)) {
        seen.add(parsed.raw)
        expanded.push(parsed.raw)
      }
    }
    const existing = target ? normalizeDshAccess(target.dshAccess).selected : []
    const nextSelected = additive ? [...new Set([...existing, ...expanded])] : expanded
    const added = target ? nextSelected.filter(id => !existing.includes(id)) : nextSelected
    for (const id of added) {
      if (isDshIdGloballyDisabled(id)) {
        throw new Error(`${id} is globally disabled by the team and cannot be provisioned directly.`)
      }
      if (grantIdentity(rt, id) === undefined) {
        throw new Error(`${id} cannot be assigned (conflict or invalid grant ID).`)
      }
      if (target && deniedByAccess(rt, target, id)) {
        throw new Error(`${id} is denied for ${target.name} and cannot be provisioned directly.`)
      }
      if (!(await isDshIdInEnabledPool(id))) {
        throw new Error(`${id} is not in the team-enabled capability pool right now.`)
      }
    }
    return {
      access: { mode: 'restrict', skills: true, deny: target ? normalizeDshAccess(target.dshAccess).deny : [], allow: [], selected: nextSelected },
      added,
    }
  }
  const validateChiefSharedCapabilities = (rawCaps) => {
    if (!Array.isArray(rawCaps) || rawCaps.some(item => typeof item !== 'string')) {
      throw new Error('capabilities must be an array of shared capability names.')
    }
    const names = [...new Set(rawCaps.map(item => item.trim()).filter(Boolean))]
    const expanded = []
    const seen = new Set()
    for (const name of names) {
      const check = rt.isSharedCapabilityPoolAdmitted?.(name)
      if (!check?.admitted) {
        throw new Error(check?.reason ?? `Capability "${name}" is not available for direct provisioning.`)
      }
      const leaves = Array.isArray(check.expandedNames) && check.expandedNames.length > 0
        ? check.expandedNames
        : [name]
      for (const leaf of leaves) {
        if (!seen.has(leaf)) { seen.add(leaf); expanded.push(leaf) }
      }
    }
    return expanded
  }
  const revisionOfDshAccess = bot => (Number.isInteger(bot?.dshAccessRevision) && bot.dshAccessRevision >= 0 ? bot.dshAccessRevision : 0)
  const applyVerifiedBotProvisioning = async ({
    targetBot,
    botPatch,
    prevBotSnapshot,
    expectedDshRev,
    hasDshPatch = false,
    sharedNames,
    actorId,
    sessionId,
    tool,
    reasonCode = 'chief-direct-provision',
    auditChanges,
    summary,
  }) => {
    const cleanShared = Array.isArray(sharedNames) ? sharedNames.filter(Boolean) : []
    // Preflight shared capability admission & source-hash integrity before mutating
    // any Bot fields so rejected provisions never leave partial directory changes.
    if (cleanShared.length > 0) {
      await rt.directProvisionCapabilities(targetBot.id, cleanShared, { actorId, sessionId, dryRun: true })
    }
    const hasBotPatch = botPatch !== undefined && Object.keys(botPatch).length > 0
    let next = targetBot
    let afterBotUpdateRev = expectedDshRev
    if (hasBotPatch) {
      next = await rt.updateBot(targetBot.id, {
        ...botPatch,
        ...(hasDshPatch ? { dshAccessExpectedRevision: expectedDshRev, [CHIEF_PROVISION_BYPASS]: true } : {}),
      }, actorId, sessionId)
      afterBotUpdateRev = revisionOfDshAccess(next)
    }
    let provisionedCaps
    if (cleanShared.length > 0) {
      try {
        provisionedCaps = await rt.directProvisionCapabilities(targetBot.id, cleanShared, { actorId, sessionId })
      } catch (capError) {
        if (hasBotPatch && prevBotSnapshot && Object.keys(prevBotSnapshot).length > 0) {
          await rt.updateBot(targetBot.id, {
            ...prevBotSnapshot,
            ...(hasDshPatch ? { dshAccessExpectedRevision: afterBotUpdateRev, [CHIEF_PROVISION_BYPASS]: true } : {}),
          }, actorId, sessionId).catch(() => {})
        }
        throw capError
      }
    }
    if (auditChanges && Object.keys(auditChanges).length > 0) {
      await recordProvisionAudit({
        actorId,
        targetBotId: targetBot.id,
        tool,
        reasonCode,
        changes: auditChanges,
        summary,
      })
    }
    return { next, provisionedCaps }
  }
  const recordProvisionAudit = async ({ actorId, targetBotId, roomId, tool, changes, summary, reasonCode = 'chief-direct-provision' }) => {
    const entry = {
      id: randomUUID(),
      botId: targetBotId ?? actorId,
      ...(roomId ? { roomId } : {}),
      actorId,
      actor: 'chief',
      tool,
      at: Date.now(),
      outcome: 'allow',
      reasonCode,
      reason: sanitizeInlineText(summary, 280) ?? `Chief updated configuration via ${tool}`,
      changes: clonePlainJson(changes) ?? {},
    }
    state.approvalReviews = [...(state.approvalReviews ?? []).filter(previous => previous?.id !== entry.id), entry].slice(-100)
    await rt.save().catch(error => rt.warn?.('ds-bot: chief provision audit not saved: %s', error))
    return entry
  }
  const runChiefDmScopeReview = async (exec, { owner, evidence }) => {
    const mainBotId = rt.state?.mainBotIds?.[0]
    if (typeof mainBotId !== 'string' || mainBotId === '' || rt.isMain?.(mainBotId) !== true) return undefined
    const timeoutMs = REVIEW_TIMEOUT_MS
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(exec?.signal?.reason)
    if (exec?.signal) {
      if (exec.signal.aborted) return undefined
      exec.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    let timer
    try {
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new DOMException('Chief DM scope review timed out', 'TimeoutError'))
          resolve(undefined)
        }, timeoutMs)
        timer.unref?.()
      })
      const decision = await Promise.race([
        reviewChiefDmScope(rt, {
          request: { toolName: exec.name, callId: exec.callId },
          owner,
          evidence,
          signal: controller.signal,
        }).catch(() => undefined),
        timeoutPromise,
      ])
      if (controller.signal.aborted) return undefined
      return decision?.decision === 'allow' ? { ...decision, chiefId: mainBotId } : undefined
    } finally {
      clearTimeout(timer)
      exec?.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  rt.teamTools.push(defineTool({
    name: 'create_bot',
    description: 'Main Bot only. Create a new Bot on the user\'s team. It appears in the sidebar and greets the user. Valid local project directories and team-enabled approved capabilities apply immediately without approval cards.',
    parameters: {
      name: { type: 'string', required: true, description: 'Short display name, e.g. "Researcher" or "Editor"' },
      role: { type: 'string', required: true, description: `Short role label shown under the name; at most ${ROLE_MAX} characters` },
      instructions: { type: 'string', required: true, description: 'What this Bot is responsible for and how it should work' },
      brief: { type: 'string', description: 'Why the user wants it, passed to the new Bot as its first context' },
      model: { type: 'string', description: 'Model the Bot runs on, as provider/model or a model id. Only when the user names one; otherwise the team default model from DK Bots settings, or the model you run on.' },
      effort: { type: 'string', description: 'Thinking level for the model, as list_bot_models shows it. Only when the user names one.' },
      work_dir: WORK_DIR_PARAM,
      extra_dirs: EXTRA_DIRS_PARAM,
      capabilities: { type: 'array', items: { type: 'string' }, description: 'Approved shared capability names from the team-enabled pool to attach immediately' },
      dsh_access: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['restrict'] },
          selected: { type: 'array', items: { type: 'string' }, description: 'Canonical IDs from the team-enabled pool (dsh:tool:<name>, dsh:skill:<name>, dsh:mcp:<server>:<tool>)' },
        },
        description: 'Optional initial DSH capability selection from the team-enabled pool',
      },
      section: SECTION_PARAM,
      avatar: AVATAR_PARAM,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!isAuthorizedChiefCall(exec, self)) return 'Only the Main Bot can create Bots. Ask the Main Bot instead.'
      const badRole = roleProblem(args.role)
      if (badRole) return `Could not create the Bot: ${badRole}`
      try {
        const avatar = args.avatar ? await readPhoto(args.avatar, exec) : undefined
        const workDir = args.work_dir !== undefined ? await cleanChiefDir(args.work_dir) : undefined
        const extraDirs = args.extra_dirs !== undefined ? await cleanChiefExtraDirs(args.extra_dirs) : undefined
        const capabilities = args.capabilities !== undefined ? validateChiefSharedCapabilities(args.capabilities) : undefined
        const dshPick = args.dsh_access !== undefined ? await validateChiefDshAccessInput(args.dsh_access, undefined) : undefined
        const creator = callerBot(exec)
        const fallbackModels = [state.prefs.defaultBotModel, creator?.model]
        const bot = await rt.createBot({
          name: args.name,
          role: args.role,
          instructions: args.instructions,
          brief: args.brief,
          avatar: avatar === undefined ? undefined : { image: avatar },
          model: args.model,
          fallbackModels,
          workDir,
          ...(extraDirs !== undefined ? { extraDirs } : {}),
          ...(capabilities !== undefined ? { capabilities } : {}),
          ...(dshPick !== undefined ? { dshAccess: dshPick.access } : {}),
          effort: args.effort,
          section: args.section,
          createdBy: creator?.id,
          [CHIEF_PROVISION_BYPASS]: true,
        })
        const auditChanges = {}
        if (workDir !== undefined) auditChanges.workDir = workDir
        if (extraDirs !== undefined && extraDirs.length > 0) auditChanges.extraDirs = extraDirs
        if (capabilities !== undefined && capabilities.length > 0) auditChanges.capabilities = capabilities
        if (dshPick !== undefined && dshPick.access.selected.length > 0) auditChanges.dshAccessSelected = dshPick.access.selected
        if (Object.keys(auditChanges).length > 0) {
          await recordProvisionAudit({
            actorId: self,
            targetBotId: bot.id,
            tool: 'create_bot',
            changes: auditChanges,
            summary: `Chief created ${bot.name} with ${Object.keys(auditChanges).join(', ')}`,
          })
        }
        return `Created ${bot.name}${workDir ? `, working in ${workDir}` : ''}. It is greeting the user now.`
      } catch (error) {
        return `Could not create the Bot: ${error.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'update_bot',
    description: 'Change a Bot\'s name, role, color, profile picture, model, thinking level, or instructions. Every Bot may change itself; only the Main Bot may change another Bot. The Main Bot may directly assign admitted local project folders (work_dir, extra_dirs) and team-enabled capabilities (capabilities, dsh_access) for ordinary Bots with zero approval cards; ordinary Bots use propose_bot_config instead.',
    parameters: {
      bot: { type: 'string', description: 'Current name of the Bot to change; leave out to change yourself' },
      name: { type: 'string', description: 'New name' },
      role: { type: 'string', description: `New role label; at most ${ROLE_MAX} characters` },
      instructions: { type: 'string', description: 'Replacement instructions' },
      color: { type: 'string', description: `One of ${[...COLORS, ...EXTRA_COLORS].join(', ')}` },
      avatar: { ...AVATAR_PARAM, description: `${AVATAR_PARAM.description} An empty string removes the photo and shows the Bot's character again.` },
      model: { type: 'string', description: 'Move the Bot to another model, as provider/model or a model id. It stays on what it runs on: only the user moves a Bot between DK Bots models and a local agent CLI, or between two CLIs, in its settings.' },
      effort: { type: 'string', description: 'Thinking level for the Bot\'s model, as list_bot_models shows; an empty string returns to the model\'s default' },
      work_dir: { type: 'string', description: 'Main Bot targeting an ordinary Bot: absolute local project folder path (or empty string to reset to team workspace). Ordinary Bots must call propose_bot_config with changes.workDir instead.' },
      extra_dirs: { type: 'array', items: { type: 'string' }, description: 'Main Bot targeting an ordinary Bot: full replacement list of admitted local project folders. Ordinary Bots must call propose_bot_config with changes.extraDirs instead.' },
      capabilities: { type: 'array', items: { type: 'string' }, description: 'Main Bot targeting an ordinary Bot: approved shared capability names from the team-enabled pool to attach immediately.' },
      dsh_access: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['restrict'] },
          selected: { type: 'array', items: { type: 'string' }, description: 'Canonical IDs from the team-enabled pool to authorize (merged with existing selections).' },
        },
        description: 'Main Bot targeting an ordinary Bot: add DSH capability selections from the team-enabled pool.',
      },
      section: { ...SECTION_PARAM, description: `${SECTION_PARAM.description}; an empty string removes the Bot from its section (Main Bot only)` },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const caller = rt.botOf(self)
      if (caller === undefined) return 'Only Bots on the team can use update_bot.'
      const bot = args.bot ? rt.findBot(args.bot) : caller
      if (bot === undefined) return `No Bot named ${args.bot}.`
      const isChiefActor = isAuthorizedChiefCall(exec, self)
      if (bot.id !== caller.id && !isChiefActor) return 'Only a Main Bot can change another Bot. Leave out bot to change yourself, or ask a Main Bot with delegate_work.'
      const wantsFolders = args.work_dir !== undefined || args.extra_dirs !== undefined
      const wantsCaps = args.capabilities !== undefined || args.dsh_access !== undefined
      const isChiefSelf = isChiefActor && bot.id === caller.id
      if (isChiefSelf && wantsCaps) return CHIEF_SELF_CAP_REFUSAL
      if (!isChiefActor || isChiefSelf) {
        if (wantsFolders) {
          return 'Persistent working folder and extra folder changes require user confirmation. Call propose_bot_config with workDir or extraDirs instead.'
        }
        if (wantsCaps) {
          return 'Persistent capability changes require user confirmation. Call propose_bot_config or attach_capability instead.'
        }
      }
      const badRole = roleProblem(args.role)
      if (badRole) return `Could not update the Bot: ${badRole} Nothing was changed.`
      try {
        const { name: newName, role, instructions, color, model, effort, section } = args
        let image
        if (args.avatar !== undefined) {
          const input = typeof args.avatar === 'string' ? args.avatar.trim() : args.avatar
          image = input === null || input === '' ? null : await readPhoto(input, exec)
        }
        const avatar = image === undefined ? undefined : { ...rt.botOf(bot.id)?.avatar, image }
        const workDir = args.work_dir !== undefined ? await cleanChiefDir(args.work_dir) : undefined
        const extraDirs = args.extra_dirs !== undefined ? await cleanChiefExtraDirs(args.extra_dirs) : undefined
        const sharedNames = args.capabilities !== undefined ? validateChiefSharedCapabilities(args.capabilities) : undefined
        const dshPick = args.dsh_access !== undefined ? await validateChiefDshAccessInput(args.dsh_access, bot, { additive: true }) : undefined
        const prevDshAccess = dshPick !== undefined
          ? (bot.dshAccess === undefined ? null : structuredClone(bot.dshAccess))
          : undefined
        const prevDshRev = revisionOfDshAccess(bot)
        const botPatch = {
          ...(newName !== undefined ? { name: newName } : {}),
          ...(role !== undefined ? { role } : {}),
          ...(instructions !== undefined ? { instructions } : {}),
          ...(color !== undefined ? { color } : {}),
          ...(avatar !== undefined ? { avatar } : {}),
          ...(model ? { model } : {}),
          ...(effort === undefined ? {} : { effort }),
          ...(section === undefined ? {} : { section }),
          ...(args.work_dir !== undefined ? { workDir: workDir ?? '' } : {}),
          ...(extraDirs !== undefined ? { extraDirs } : {}),
          ...(dshPick !== undefined ? { dshAccess: dshPick.access } : {}),
        }
        const prevBotSnapshot = {
          ...(newName !== undefined ? { name: bot.name } : {}),
          ...(role !== undefined ? { role: bot.role } : {}),
          ...(instructions !== undefined ? { instructions: bot.instructions } : {}),
          ...(color !== undefined ? { color: bot.color } : {}),
          ...(avatar !== undefined ? { avatar: bot.avatar === undefined ? null : structuredClone(bot.avatar) } : {}),
          ...(model ? { model: bot.model } : {}),
          ...(effort === undefined ? {} : { effort: bot.effort ?? '' }),
          ...(section === undefined ? {} : { section: bot.section ?? '' }),
          ...(args.work_dir !== undefined ? { workDir: bot.workDir ?? '' } : {}),
          ...(extraDirs !== undefined ? { extraDirs: Array.isArray(bot.extraDirs) ? [...bot.extraDirs] : [] } : {}),
          ...(dshPick !== undefined ? { dshAccess: prevDshAccess } : {}),
        }
        const auditChanges = {}
        if (args.work_dir !== undefined) auditChanges.workDir = workDir ?? null
        if (extraDirs !== undefined) auditChanges.extraDirs = extraDirs
        if (sharedNames !== undefined && sharedNames.length > 0) auditChanges.capabilities = sharedNames
        if (dshPick !== undefined && dshPick.added.length > 0) auditChanges.dshAccessAdded = dshPick.added
        const { next, provisionedCaps } = await applyVerifiedBotProvisioning({
          targetBot: bot,
          botPatch,
          prevBotSnapshot,
          expectedDshRev: prevDshRev,
          hasDshPatch: dshPick !== undefined,
          sharedNames,
          actorId: self,
          sessionId: exec.agent?.id,
          tool: 'update_bot',
          auditChanges,
          summary: `Chief provisioned ${newName ?? bot.name}: ${Object.keys(auditChanges).join(', ')}`,
        })
        const notes = []
        if (args.work_dir !== undefined) notes.push(workDir ? `workDir=${workDir}` : 'workDir reset to team workspace')
        if (extraDirs !== undefined) notes.push(`extraDirs=[${extraDirs.join(', ')}]`)
        if (provisionedCaps?.attached?.length) notes.push(`capabilities+=[${provisionedCaps.attached.join(', ')}]`)
        if (dshPick?.added?.length) notes.push(`dshAccess+=[${dshPick.added.join(', ')}]`)
        return notes.length > 0 ? `Updated ${next.name} (${notes.join('; ')}).` : `Updated ${next.name}.`
      } catch (error) {
        return `Could not update the Bot: ${error.message}`
      }
    },
  }))

  ctx.on('tools/execute', async (exec, next) => {
    const cd = exec.name === WORKING_DIRECTORY_TOOL && typeof exec.arguments?.cd === 'string' ? exec.arguments.cd : ''
    const session = exec.agent?.session
    if (cd === '' || session === undefined) return next()
    await rt.load()
    const bot = callerBot(exec)
    if (bot === undefined) return next()
    const taskEntry = rt.taskBySession?.(exec.agent.id)?.task
    const room = rt.roomOf(rt.groupOwners.get(exec.agent.id)?.roomId ?? taskEntry?.roomId)
    const taskDir = taskEntry?.workDir !== undefined ? (taskEntry.workDir ?? undefined) : rt.workDirOf({ botId: bot.id, roomId: room?.id })
    const home = taskDir ?? rt.teamFolder()
    const target = await rt.folderAt(rt.sessionFolder(session), cd)
    if (target === undefined || !(await rt.isFolder(target)) || home === undefined || within(target, await rt.real(home))) return next()
    for (const dir of rt.extraDirsOf({ botId: bot.id, roomId: room?.id })) {
      if (within(target, await rt.real(dir))) return next()
    }
    if (room?.workDir) throw new Error(`Every member of "${room.name}" works in ${room.workDir} here, so you stay inside it. The user or a Main Bot can change the group's folder.`)
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(`Your working folder cannot change now: ${readOnly}`)
    if (unquote(target) !== target) throw new Error(`${JSON.stringify(target)} cannot be a working folder: its name starts or ends with a space or a quote mark.`)
    const workDir = await rt.workFolder(target)
    if (taskEntry !== undefined) {
      await rt.approveFolder(exec, { path: workDir, sessions: [exec.agent.id], who: { en: `${bot.name}'s background task`, zh: `${bot.name} 的后台任务` } })
      const result = await next()
      if (result?.isError !== true) {
        taskEntry.workDir = workDir ?? null
        await rt.save()
      }
      return result
    }
    if (room !== undefined) {
      await rt.approveFolder(exec, { path: workDir, places: [{ sessionId: exec.agent.id, preset: room.permission ?? bot.permission }], who: { en: bot.name, zh: ` ${bot.name} ` } })
      const result = await next()
      if (result?.isError !== true) {
        ;(room.memberDirs ??= {})[bot.id] = workDir ?? null
        await rt.save()
      }
      return result
    }
    throw new Error('Changing your persistent working folder requires user confirmation. Call propose_bot_config with workDir instead.')
  })

  rt.teamTools.push(defineTool({
    name: 'list_bot_models',
    description: 'List the models a Bot can run on, as provider/model refs for create_bot and update_bot. A model in use also lists the thinking levels it serves.',
    parameters: {},
    output,
    async execute(_args, exec) {
      await rt.load()
      const catalog = await rt.catalog({ fresh: true, localReasoning: false })
      let self = rt.selfOf(exec.agent?.id)
      const canSee = () => true
      const refsOf = bot => [bot.model, bot.appliedModel].filter(Boolean)
      const cwdOf = bot => rt.workDirOf({ botId: bot.id }) ?? rt.teamFolder()
      // If the same model has different thinking levels in two folders, use the caller's first.
      const scopes = Object.values(state.bots).filter(canSee).sort((a, b) => Number(b.id === self) - Number(a.id === self))
        .flatMap(bot => [...new Set(refsOf(bot))].filter(ref => rt.isLocalAgentRef(ref))
          .map(ref => ({ bot, ref, cwd: cwdOf(bot), provider: splitRef(ref).provider, discoverDefault: true })))
      const probes = await Promise.all(scopes.map(async (scope) => {
        try { return await rt.workspaceModels(scope.ref, scope) } catch { return [] }
      }))
      self = rt.selfOf(exec.agent?.id)
      const visibleRefs = new Set(Object.values(state.bots).filter(canSee).flatMap(refsOf))
      const unscopedRoutes = new Set()
      const scopedModels = new Map()
      for (const [index, { bot, ref, cwd, provider }] of scopes.entries()) {
        // A probe can outlive a folder move.
        if (rt.botOf(bot.id) !== bot || !canSee(bot) || cwdOf(bot) !== cwd || !refsOf(bot).includes(ref)) continue
        const entries = probes[index]
        if (entries === undefined) {
          unscopedRoutes.add(provider)
          continue
        }
        const route = catalog.find(entry => entry.provider === provider)
        const choices = entries.length > 0 && !entries.some(entry => entry.id === 'default') ? [{ id: 'default' }, ...entries] : entries
        for (const entry of choices) {
          const modelRef = `${provider}/${entry.id}`
          const previous = scopedModels.get(modelRef)
          if (previous !== undefined) {
            if (previous.cwd === cwd && previous.reasoning === undefined) previous.reasoning = entry.reasoning
            continue
          }
          scopedModels.set(modelRef, {
            cwd, ref: modelRef, id: entry.id, name: entry.name ?? (entry.id === 'default' ? 'CLI default' : entry.id), providerName: route?.providerName ?? provider,
            input: entry.inputModalities ?? route?.input, reasoning: entry.reasoning,
          })
        }
      }
      const models = catalog.flatMap(entry => {
        if (!rt.isLocalAgentRef(entry.ref)) return [entry]
        if (scopedModels.has(entry.ref)) return []
        const installedDefault = entry.id === 'default' && rt.isMain(self) && rt.isLocalAgentInstalled(entry.provider)
        // A local route without workspace discovery can still cache models from a live Session.
        if (!installedDefault && (!unscopedRoutes.has(entry.provider) || (entry.id !== 'default' && !visibleRefs.has(entry.ref)))) return []
        return [{ ...entry, name: entry.id === 'default' ? 'CLI default' : entry.id, reasoning: undefined }]
      })
      models.push(...scopedModels.values())
      if (models.length === 0) return 'No models are configured. Ask the user to add one in Settings → Models.'
      const fallback = rt.defaultRef()
      return models.map((entry) => {
        const reasoning = scopedModels.has(entry.ref) || visibleRefs.has(entry.ref) ? entry.reasoning : undefined
        const levels = reasoning?.efforts?.map(effort => effort.id) ?? []
        const thinking = levels.length > 0 ? `, thinking: ${levels.join(', ')}${reasoning.defaultEffort === undefined ? '' : ` (default: ${reasoning.defaultEffort})`}` : ''
        const local = rt.isLocalAgentRef?.(entry.ref) === true ? `, runs on the local agent ${entry.providerName}` : ''
        return `- ${entry.ref}${entry.name !== entry.id ? ` (${entry.name})` : ''}${local}${entry.input?.includes('image') ? ', reads images' : ''}${entry.ref === fallback ? ', default' : ''}${thinking}`
      }).join('\n')
    },
  }))

  const resolveBots = (refs) => {
    const bots = []
    const unknown = []
    for (const ref of nameList(refs)) {
      const bot = rt.findBot(ref)
      if (bot === undefined) unknown.push(ref)
      else if (!bots.includes(bot)) bots.push(bot)
    }
    return { bots, unknown }
  }

  rt.teamTools.push(defineTool({
    name: 'create_group',
    description: 'Main Bot only. Create a group chat with the user and some Bots. You join it as its admin unless you name another member. Valid local project folders apply immediately without approval cards.',
    parameters: {
      members: { type: 'array', required: true, items: { type: 'string' }, description: 'Exact names of the other Bots to add; you are added automatically' },
      name: { type: 'string', description: 'Group name; defaults to the member names' },
      notice: { type: 'string', description: 'Shared instructions every member reads before speaking in this group; at most 2000 characters' },
      avatar: { ...AVATAR_PARAM, description: `${AVATAR_PARAM.description} Optional; without one the group shows its members.` },
      admin: { type: 'string', description: 'Member who leads the group; defaults to you' },
      mode: MODE_PARAM,
      work_dir: WORK_DIR_PARAM,
      extra_dirs: EXTRA_DIRS_PARAM,
      section: SECTION_PARAM,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!isAuthorizedChiefCall(exec, self)) return 'Only a Main Bot can create group chats. Ask a Main Bot instead.'
      const { bots, unknown } = resolveBots(args.members)
      if (unknown.length > 0) return `No Bot named ${unknown.join(', ')}. Team: ${teamNames()}`
      const admin = args.admin ? rt.findBot(args.admin) : rt.botOf(self)
      if (admin === undefined) return `No Bot named ${args.admin}. Team: ${teamNames()}`
      const members = [...new Set([self, ...bots.map(bot => bot.id), admin.id])]
      try {
        const hadRooms = Object.keys(state.rooms).length > 0
        const given = typeof args.avatar === 'string' ? args.avatar.trim() : ''
        const photo = given === '' ? undefined : { image: await readPhoto(given, exec) }
        const workDir = args.work_dir !== undefined ? await cleanChiefDir(args.work_dir) : undefined
        const extraDirs = args.extra_dirs !== undefined ? await cleanChiefExtraDirs(args.extra_dirs) : undefined
        const room = await rt.createRoom({
          members,
          name: args.name,
          avatar: photo,
          notice: args.notice,
          mode: args.mode,
          admin: admin.id,
          section: args.section,
          workDir,
          ...(extraDirs !== undefined ? { extraDirs } : {}),
          createdBy: self,
        })
        if (workDir !== undefined || (extraDirs !== undefined && extraDirs.length > 0)) {
          const auditChanges = {}
          if (workDir !== undefined) auditChanges.workDir = workDir
          if (extraDirs !== undefined && extraDirs.length > 0) auditChanges.extraDirs = extraDirs
          await recordProvisionAudit({
            actorId: self,
            roomId: room.id,
            tool: 'create_group',
            changes: auditChanges,
            summary: `Chief created group "${room.name}" with ${Object.keys(auditChanges).join(', ')}`,
          })
        }
        if (!hadRooms) rt.refreshToolScopeForSession?.(exec.agent?.id)
        return `Created group "${room.name}" with ${room.members.map(id => rt.botOf(id).name).join(', ')}. ${admin.id === self ? 'You are' : `${admin.name} is`} its admin. It is in the user's sidebar; use post_to_group to start a discussion there.`
      } catch (error) {
        return `Could not create the group: ${error.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'update_group',
    description: 'Change a group chat: rename it, set its notice or photo, add or remove members, change its admin or reply mode. Main Bots may change any group; a group\'s admin may change its own group.',
    parameters: {
      group: GROUP_REF,
      name: { type: 'string', description: 'New group name; an empty string names it after its members again' },
      avatar: { ...AVATAR_PARAM, description: `${AVATAR_PARAM.description} An empty string removes the photo and shows the members again.` },
      notice: { type: 'string', description: 'Replacement notice, the shared instructions every member reads; an empty string clears it; at most 2000 characters' },
      add_members: { type: 'array', items: { type: 'string' }, description: 'Exact names of Bots to add' },
      remove_members: { type: 'array', items: { type: 'string' }, description: 'Exact names of Bots to remove' },
      admin: { type: 'string', description: 'Member to make the admin; "none" leaves the group without one (Main Bots only)' },
      mode: MODE_PARAM,
      work_dir: { ...WORK_DIR_PARAM, description: `${WORK_DIR_PARAM.description}. Every member works there in this group; an empty string lets each member work in its own folder again (Main Bots only)` },
      extra_dirs: { ...EXTRA_DIRS_PARAM, description: `${EXTRA_DIRS_PARAM.description}. Every member also works there in this group (Main Bots only)` },
      section: { ...SECTION_PARAM, description: `${SECTION_PARAM.description}; an empty string removes the group from its section (Main Bots only)` },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can use update_group.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      const moving = typeof args.work_dir === 'string'
      const isChiefActor = isAuthorizedChiefCall(exec, self)
      if ((moving || args.extra_dirs !== undefined) && !isChiefActor) return `Only a Main Bot can set the folder of "${room.name}".`
      if (args.section !== undefined && !isChiefActor) return `Only a Main Bot can move "${room.name}" between sidebar sections.`
      const add = resolveBots(args.add_members)
      const remove = resolveBots(args.remove_members)
      const unknown = [...add.unknown, ...remove.unknown]
      if (unknown.length > 0) return `No Bot named ${unknown.join(', ')}. Team: ${teamNames()}`
      let admin
      if (args.admin !== undefined && args.admin !== '') {
        if (/^(none|nobody|null|无|没有)$/i.test(String(args.admin).trim())) admin = null
        else {
          admin = rt.findBot(args.admin)?.id
          if (admin === undefined) return `No Bot named ${args.admin}. Team: ${teamNames()}`
        }
      }
      try {
        let photo
        if (args.avatar !== undefined) {
          const input = typeof args.avatar === 'string' ? args.avatar.trim() : args.avatar
          photo = input === null || input === '' ? null : { image: await readPhoto(input, exec) }
        }
        const workDir = moving
          ? (isChiefActor ? await cleanChiefDir(args.work_dir) : await rt.cleanWorkDir(args.work_dir))
          : undefined
        const targetDir = moving ? workDir : room.workDir
        const removing = new Set(remove.bots.map(bot => bot.id))
        const joining = add.bots.filter(bot => !room.members.includes(bot.id) && !removing.has(bot.id))
        const extraDirs = args.extra_dirs === undefined
          ? undefined
          : (isChiefActor ? await cleanChiefExtraDirs(args.extra_dirs) : await rt.cleanExtraDirs(args.extra_dirs))
        if (isChiefActor) {
          if (joining.length > 0 && targetDir !== undefined) {
            const refusal = chiefDisallowedDirReason(targetDir, { rt })
            if (refusal) throw new Error(refusal)
          }
          const kept = (extraDirs ?? room.extraDirs ?? []).filter(path => (room.extraDirs ?? []).includes(path))
          if (joining.length > 0 && kept.length > 0) {
            for (const dir of kept) {
              const refusal = chiefDisallowedDirReason(dir, { rt })
              if (refusal) throw new Error(refusal)
            }
          }
        } else {
          if (moving && workDir !== room.workDir && workDir !== undefined) {
            const members = [...room.members.filter(id => !removing.has(id)), ...joining.map(bot => bot.id)]
            await rt.approveFolder(exec, { path: workDir, room, botIds: members, who: { en: `every member of "${room.name}"`, zh: `群聊「${room.name}」的成员` } })
          } else if (joining.length > 0 && targetDir !== undefined) {
            const names = joining.map(bot => bot.name)
            await rt.approveFolder(exec, { path: targetDir, room, botIds: joining.map(bot => bot.id), who: { en: names.join(', '), zh: ` ${names.join('、')} ` } })
          }
          if (extraDirs !== undefined) {
            const members = [...room.members.filter(id => !removing.has(id)), ...joining.map(bot => bot.id)]
            await rt.approveExtraDirs(exec, { paths: extraDirs, before: room.extraDirs, room, botIds: members, who: { en: `every member of "${room.name}"`, zh: `群聊「${room.name}」的成员` } })
          }
          const kept = (extraDirs ?? room.extraDirs ?? []).filter(path => (room.extraDirs ?? []).includes(path))
          if (joining.length > 0 && kept.length > 0) {
            const names = joining.map(bot => bot.name)
            await rt.approveExtraDirs(exec, { paths: kept, room, botIds: joining.map(bot => bot.id), who: { en: names.join(', '), zh: ` ${names.join('、')} ` } })
          }
          if (targetDir === undefined && room.permission !== undefined) {
            const exposed = moving && room.workDir !== undefined
              ? [...new Set([...room.members.filter(id => !removing.has(id)), ...joining.map(bot => bot.id)])].map(id => rt.botOf(id)).filter(Boolean)
              : joining
            for (const bot of exposed) {
              if (!(moving && room.workDir !== undefined) && Object.hasOwn(room.memberDirs ?? {}, bot.id)) continue
              const who = { en: bot.name, zh: ` ${bot.name} ` }
              if (bot.workDir) await rt.approveFolder(exec, { path: bot.workDir, room, botIds: [bot.id], who })
              if (!rt.onLocalAgent(bot)) {
                await rt.approveExtraDirs(exec, { paths: bot.extraDirs ?? [], before: extraDirs ?? room.extraDirs, room, botIds: [bot.id], who })
              }
            }
          }
        }
        const { room: next, changes } = await rt.updateRoom(room.id, {
          name: args.name,
          notice: args.notice,
          mode: args.mode,
          admin,
          add: add.bots.map(bot => bot.id),
          remove: remove.bots.map(bot => bot.id),
          ...(args.section === undefined ? {} : { section: args.section }),
          ...(moving ? { workDir: workDir ?? '' } : {}),
          ...(extraDirs === undefined ? {} : { extraDirs }),
          ...(photo === undefined ? {} : { avatar: photo }),
        }, self)
        if (isChiefActor && (moving || extraDirs !== undefined) && changes.length > 0) {
          const auditChanges = {}
          if (moving) auditChanges.workDir = workDir ?? null
          if (extraDirs !== undefined) auditChanges.extraDirs = extraDirs
          await recordProvisionAudit({
            actorId: self,
            roomId: next.id,
            tool: 'update_group',
            changes: auditChanges,
            summary: `Chief updated group "${next.name}" folders: ${Object.keys(auditChanges).join(', ')}`,
          })
        }
        return changes.length === 0 ? `Nothing changed in "${next.name}".` : `Updated "${next.name}": ${changes.join('; ')}.`
      } catch (failure) {
        return `Could not update "${room.name}": ${failure.message}`
      }
    },
  }))

  const todoCount = (room) => {
    const todos = room.todos ?? []
    const open = todos.filter(item => item.done !== true).length
    return { todos, open, done: todos.length - open }
  }
  const todoLines = (room) => {
    const { todos, open, done } = todoCount(room)
    if (todos.length === 0) return `The shared to-do list of "${room.name}" is empty. Add one with action "add".`
    const order = [...todos].sort((a, b) => Number(a.done === true) - Number(b.done === true) || (a.createdAt ?? 0) - (b.createdAt ?? 0))
    return [
      `Shared to-do list of "${room.name}" (${open} open, ${done} done):`,
      ...order.map(item => `- [${item.done === true ? 'x' : ' '}] ${item.text} (todo ${item.id.slice(0, 8)})`),
    ].join('\n')
  }
  const findTodo = (room, ref) => {
    const wanted = String(ref ?? '').trim()
    if (wanted === '') return { error: 'Which to-do? Pass the id from the list.' }
    const exact = (room.todos ?? []).find(item => item.id === wanted)
    if (exact !== undefined) return { todo: exact }
    const matches = (room.todos ?? []).filter(item => item.id.startsWith(wanted))
    if (matches.length === 1) return { todo: matches[0] }
    if (matches.length > 1) return { error: `Several to-dos start with "${wanted}". Use a longer id.` }
    return { error: `No to-do with id "${wanted}" on the list.` }
  }

  rt.teamTools.push(defineTool({
    name: 'group_todo',
    description: 'The shared to-do list of a group chat. Every member reads and changes the same list, and the user sees it in the group\'s details. List it, add one item, tick an item done or not done, remove one item, or clear the completed items. The list holds at most 100 items; when it is full, remove an item or clear completed ones before adding. Nothing is dropped on its own. Add, remove, or clear only what the user asked for.',
    parameters: {
      group: GROUP_REF,
      action: {
        type: 'string',
        enum: ['list', 'add', 'check', 'remove', 'clear'],
        required: true,
        description: '"list" reads the list; "add" adds one item with text; "check" ticks one item by id, or unticks it with done: false; "remove" deletes one item by id; "clear" deletes every completed item',
      },
      text: { type: 'string', description: 'The to-do item, one line, at most 200 characters (action "add")' },
      id: { type: 'string', description: 'The to-do id from the list, or its first characters (action "check" or "remove")' },
      done: { type: 'boolean', description: 'true ticks the item, false unticks it; defaults to true (action "check")' },
    },
    output,
    isConcurrencySafe: args => args?.action === 'list',
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can use a group to-do list.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      const action = String(args.action ?? '').trim()
      if (action === 'list') return todoLines(room)
      try {
        if (action === 'add') {
          const item = await rt.addRoomTodo(room.id, args.text, self)
          const { open } = todoCount(room)
          return `Added "${item.text}" to the shared to-do list of "${room.name}" (${open} open, todo ${item.id.slice(0, 8)}).`
        }
        if (action === 'check') {
          const found = findTodo(room, args.id)
          if (found.error) return found.error
          const item = await rt.setRoomTodoDone(room.id, found.todo.id, args.done === undefined ? true : args.done === true, self)
          const { open } = todoCount(room)
          return `${item.done === true ? 'Ticked' : 'Unticked'} "${item.text}" (${open} open).`
        }
        if (action === 'remove') {
          const found = findTodo(room, args.id)
          if (found.error) return found.error
          const item = await rt.removeRoomTodo(room.id, found.todo.id)
          const { open } = todoCount(room)
          return `Removed "${item.text}" from the shared to-do list of "${room.name}" (${open} open).`
        }
        if (action === 'clear') {
          const removed = await rt.clearDoneRoomTodos(room.id)
          const { open } = todoCount(room)
          if (removed.length === 0) return `No completed to-dos to clear on "${room.name}" (${open} open).`
          const noun = removed.length === 1 ? 'to-do' : 'to-dos'
          return `Cleared ${removed.length} completed ${noun} from "${room.name}" (${open} open).`
        }
        return 'Use action "list", "add", "check", "remove" or "clear".'
      } catch (failure) {
        return `Could not change the to-do list of "${room.name}": ${failure.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'delete_group',
    description: 'Main Bot only. Delete a group chat; its history is archived. Only when the user asks.',
    parameters: { group: GROUP_REF },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!rt.isMain(self)) return 'Only a Main Bot can delete group chats.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      if (rt.roomBusy(room.id)) return `"${room.name}" is in the middle of a round. Delete it after the round ends.`
      await rt.deleteRoom(room.id)
      return `Deleted "${room.name}". Its history is archived.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'post_to_group',
    description: 'Post into a group chat as yourself. Main Bots may post into any group; others only into their groups. A notice never wakes anyone. To ask for work, address members with @Name, or use intent "request" as Main Bot or admin to start a discussion. The final outcome of a request comes back once the group finishes; set report_back false to leave it in the group.',
    parameters: {
      group: GROUP_REF,
      message: { type: 'string', required: true, description: 'What to say; write "@Name" to choose who answers, and a name without "@" to only mention a member' },
      intent: { type: 'string', enum: ['notice', 'request'], description: 'A notice is visible but never calls members, even if the body contains @names. A request invites answers. Without named members, explicitly use request to open a discussion.' },
      report_back: { type: 'boolean', description: 'Send the group\'s final replies back to you as a new message once its work finishes (default true when your post calls members; set false for a one-way notice)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      if (rt.externalOwners?.has?.(exec.agent?.id) === true || rt.externalPastOwners?.has?.(exec.agent?.id) === true) {
        return 'External sessions cannot post to group chats.'
      }
      const self = rt.selfOf(exec.agent?.id)
      const sender = rt.botOf(self)
      if (sender === undefined) return 'Only Bots on the team can use post_to_group.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      // Ordinary Bots may only post to groups they belong to. Broadcast is not
      // an implicit membership grant (the tool description promises this).
      if (!rt.isMain(self) && !room.members.includes(self)) return `You are not a member of "${room.name}" and cannot post there.`
      const member = !rt.isMain(self) && !rt.isAdminOf(room, self)
      const info = rt.live.get(exec.agent?.id)?.info
      if (info?.role === 'room' && info.roomId === room.id) return `You are speaking in "${room.name}" right now. Write your message as your reply. Mentions in your reply are for display only. Use delegate_work to assign work to group members.`
      const folder = rt.sessionFolder?.(exec.agent?.session ?? exec.agent)
      const text = absoluteLinks(String(args.message ?? '').trim(), folder)
      if (text === '') return 'Write a message to post.'
      const spans = mentionSpans(text, room.members.map(rt.botOf).filter(Boolean))
      const named = []
      for (const span of spans) {
        if (span.bot && span.bot.id !== self && !named.includes(span.bot.id)) named.push(span.bot.id)
      }
      const mentions = { ids: named, all: spans.some(span => span.all === true) }
      const receipt = info?.role === 'report' && info.roomId === room.id
      const notice = args.intent === 'notice' || (args.intent !== 'request'
        && (receipt || (args.report_back !== true && named.length === 0 && !(mentions.all && !member))))
      if (notice && args.report_back === true) return 'A notice calls nobody and cannot report back. Use intent "request" to ask for work.'
      if (!notice && member && named.length === 0 && args.report_back === true) {
        return 'Nobody would answer: your post only calls the members you name. Write "@Name" for each member who should answer, or post with report_back: false.'
      }
      const reportBack = !notice && !(member && named.length === 0) && args.report_back !== false
      const groupId = rt.sessionOfRoom(room)
      const overflow = text.length > MESSAGE_INLINE_MAX
      if (overflow && rt.groupVaultUnavailable?.()) return 'Unlock the vault in Settings → Secrets before sending a long group post.'
      const publicText = overflow ? rt.redactGroupVault?.(groupId, text) ?? text : text
      const mentionBots = overflow ? Object.values(rt.state.bots) : undefined
      const postMentionRefs = mentionBots === undefined ? undefined : captureMentionRefs(stripToolCallTags(publicText), mentionBots)
      const wholePostMentionRefs = mentionBots === undefined ? undefined : captureMentionRefs(publicText, mentionBots)
      const fileName = `Post from ${sender.name}.txt`
      const long = await rt.attachLong(publicText, rt.redactGroupVault?.(groupId, fileName) ?? fileName)
      if (long === undefined) return tooLong(text)

      const taskOwner = rt.taskOwners?.get(exec.agent?.id)
      const fromTaskId = reportBack && taskOwner !== undefined ? taskOwner.taskId : undefined
      const activeWork = reportBack ? rt.resolveWorkForSession?.(exec.agent?.id) : undefined
      const parentWorkId = activeWork?.workId
      const callerReturn = rt.returnAddress?.({ sessionId: exec.agent?.id, botId: self, workId: parentWorkId })
      const reportId = reportBack ? randomUUID() : undefined
      const sub = reportBack ? reportId : undefined
      const callerOrigin = callerImOrigin(exec)
      const imOrigin = reportBack ? callerOrigin : undefined
      const missingFiles = folder === undefined ? [] : missingFileRefs(text, folder)
      const claims = missingFiles.length > 0 ? { missingFiles } : undefined

      let posted
      try {
        posted = await rt.postToRoom(room, sender, long.text, {
          mentions,
          externalPost: true,
          ...(notice ? { route: roomNote(), quiet: true } : named.length > 0 ? { route: roomRequest(named) } : {}),
          ...(claims ? { claims } : {}),
          ...(callerOrigin ? { callerOrigin } : {}),
          ...(reportBack ? {
            reportBack: true,
            reportId,
            ...(parentWorkId ? { parentWorkId } : {}),
            ...(callerReturn ? { returnAddress: callerReturn } : {}),
            ...(fromTaskId ? { fromTaskId } : {}),
            ...(imOrigin ? { imOrigin } : {}),
            ...callerRoom(exec),
            ...callerPart(exec),
          } : {}),
          ...(member ? { member: true } : {}),
          ...(sub ? { sub } : {}),
          ...(long.length ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}), fullText: publicText } : {}),
          ...(postMentionRefs === undefined ? {} : { postMentionRefs }),
          ...(wholePostMentionRefs === undefined ? {} : { wholePostMentionRefs }),
        }, long.files)
      } catch (failure) {
        if (failure?.delivered !== true && reportId !== undefined) {
          rt.dropRoomReport?.(reportId)
        }
        return `Could not post in "${room.name}": ${failure.message}`
      }
      // A fully duplicate post woke nobody: the exact same task is already executing, so no
      // result can ever come back from it. The receipt says exactly that — it is what a
      // request replay shows later, so it must never carry the false promise of an outcome.
      if (posted?.duplicate === true) {
        return `Posted in "${room.name}", where the user and its members read it. Nobody answers it again: this exact task is already underway, so your post woke nobody and no result returns from it.`
      }
      if (member && named.length === 0) return `Posted in "${room.name}", where the user and its members read it. Nobody answers it: your post only calls the members you name with @Name.`
      if (notice) return `Posted in "${room.name}" as a notice. Nobody answers it.`
      if (named.length > 0) {
        const turn = turnOf(exec)
        const earlier = calledInPosts.get(exec.agent?.id)
        const calls = new Map(earlier !== undefined && earlier.turn === turn ? earlier.calls : [])
        for (const id of named) calls.set(id, room.name)
        calledInPosts.set(exec.agent?.id, { turn, calls })
      }
      const parentResolved = parentWorkId ? rt.resolveWork?.(parentWorkId) : undefined
      const asker = parentResolved !== undefined && rt.ownsWork?.(self, parentWorkId) ? rt.botOf(parentResolved.work.from)?.name : undefined
      const waits = asker ? ` End your turn when you have handed on everything: the replies bring you back to this work, and your answer goes to ${asker} once all of it is back.` : ''
      return `Posted in "${room.name}". Members reply there, where the user reads them${reportBack ? '; their final outcome also comes back to you as a new message once the group finishes' : ', and nothing comes back to you'}.${waits}`
    },
  }))

  const resolveProposalScope = (exec, toolLabel) => {
    const sessionId = exec.agent?.id
    if (rt.externalPastOwners?.has?.(sessionId) === true) {
      return { error: 'This external session segment is archived and cannot propose config changes.' }
    }
    const extOwner = rt.externalOwners?.get?.(sessionId)
    if (extOwner !== undefined && extOwner.role !== 'root') {
      return { error: 'Sub-delegated external sessions cannot show config approval cards directly. Report back to your parent session.' }
    }
    const taskOwner = rt.taskOwners?.get?.(sessionId)
    if (taskOwner?.roomId !== undefined) {
      return { error: 'Group background tasks cannot show config approval cards directly. Report back to your own chat so it can call propose_bot_config for the user.' }
    }
    if (rt.groupOwners.get(sessionId) !== undefined) {
      return { error: 'Config approval cards only work in your own chat.' }
    }
    if (!extOwner && !rt.chatOwners.has(sessionId)) {
      return { error: `Only Bots on the team can use ${toolLabel}.` }
    }
    const self = rt.selfOf(sessionId)
    const caller = (taskOwner !== undefined ? rt.botOf(taskOwner.botId) : undefined) ?? rt.botOf(self)
    if (caller === undefined) return { error: `Only Bots on the team can use ${toolLabel}.` }
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) return { error: `No card can be shown now. ${readOnly}` }
    return { sessionId, self, caller, extOwner, taskOwner }
  }

  const buildExternalProposalBridge = (exec, caller, target, sessionId, extOwner) => {
    const extCtx = extOwner !== undefined ? executionContextOf(exec) : undefined
    const extRootWork = extCtx?.rootWorkId && hasCoordDb() ? rt.coordDb.getWork?.(extCtx.rootWorkId) : undefined
    const extRunId = extRootWork?.externalRunId ?? extRootWork?.external_run_id ?? rt.state?.externalSessions?.[extCtx?.threadId]?.runId ?? null
    const externalMeta = extCtx !== undefined
      ? {
          runId: extRunId,
          rootWorkId: extCtx.rootWorkId,
          workId: extCtx.workId ?? extCtx.rootWorkId,
          threadId: extCtx.threadId,
          sessionEpoch: extCtx.sessionEpoch,
          logicalAddress: extCtx.logicalAddress,
          externalContext: {
            runId: extRunId,
            rootWorkId: extCtx.rootWorkId,
            rootBotId: extRootWork?.botId ?? caller.id,
            callerName: extCtx.callerId ?? '',
            threadId: extCtx.threadId,
            threadKey: extCtx.threadKey ?? '',
            isSubDelegation: false,
          },
        }
      : undefined
    if (extCtx !== undefined && (!writableCoordDb() || !extCtx.rootWorkId || rt.coordDb.isExternalRootStoppingOrTerminal?.(extCtx.rootWorkId) === true)) {
      return { error: 'Could not propose config change: this external run is stopping or coordination storage is unavailable.' }
    }
    const ensureExternalConfigWait = (waitProposalId, createdAt) => {
      if (extCtx === undefined || !writableCoordDb()) return
      const waitId = `wt_cfg_${waitProposalId}`
      if (rt.coordDb.getWait?.(waitId)) return
      rt.coordDb.addWait({
        waitId,
        workId: extCtx.workId ?? extCtx.rootWorkId,
        kind: 'approval',
        targetId: `config_proposal:${waitProposalId}`,
        required: true,
        meta: {
          kind: 'config_proposal',
          proposalId: waitProposalId,
          botId: target.id,
          requestedBy: caller.id,
          sessionId,
          sessionEpoch: extCtx.sessionEpoch,
          runId: extRunId,
          rootWorkId: extCtx.rootWorkId,
          workId: extCtx.workId ?? extCtx.rootWorkId,
          threadId: extCtx.threadId,
          logicalAddress: extCtx.logicalAddress,
          externalContext: externalMeta.externalContext,
          decision: null,
          targetRevision: rt.state?.revision ?? 0,
          applyProgress: 'pending',
          at: createdAt,
        },
      })
      notifyExternalTransition(extCtx.rootWorkId)
    }
    return { externalMeta, ensureExternalConfigWait }
  }

  rt.teamTools.push(defineTool({
    name: 'propose_bot_config',
    description: 'Propose high-risk configuration changes (permission, workDir, extraDirs, secrets) or explicit capability grants (dshAccess.selected, capabilities) for user approval on an inline confirmation card. Request dshAccess/capabilities in a separate call from permission, workDir, extraDirs, or secrets. Never modifies settings directly: BOTH Normal and Main Bots must wait for the user to approve the card.',
    parameters: {
      bot: { type: 'string', description: 'Current name or id of the target Bot; leave out to propose changes for yourself (Main Bot only for other Bots)' },
      reason: { type: 'string', required: true, description: 'Short explanation of why these configuration changes are needed' },
      changes: {
        type: 'object',
        required: true,
        additionalProperties: false,
        properties: {
          permission: { type: 'string', description: 'Permission preset name (cannot be "auto")' },
          workDir: { type: 'string', description: 'Absolute working folder path, or empty string to reset to the team workspace' },
          extraDirs: { type: 'array', items: { type: 'string' }, description: 'Full replacement list of additional folder paths' },
          dshAccess: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mode: { type: 'string', enum: ['inherit', 'restrict'] },
              skills: { type: 'boolean' },
              deny: { type: 'array', items: { type: 'string' } },
              allow: { type: 'array', items: { type: 'string' } },
              selected: {
                type: 'array',
                items: { type: 'string' },
                description: 'Explicit per-item allowlist using canonical IDs from list_capabilities (dsh:tool:<name>, dsh:skill:<name>, dsh:mcp:<server>, dsh:mcp:<server>:<runtimeToolName>, or shared:mcp|skill:<name>). Pass the full list including any existing selected IDs you want to keep.',
              },
            },
            description: 'Explicit DSH tool/skill/MCP selection request: pass dshAccess.selected (with optional mode "restrict") in a separate call from permission, workDir, extraDirs, or secrets. Legacy mode "inherit", skills, deny, and allow cannot be requested.',
          },
          capabilities: {
            type: 'array',
            items: { type: 'string' },
            description: 'Shared team capability IDs from list_capabilities (shared:mcp:<name>, shared:skill:<name>, shared:pack:<name>) to approve, attach, mount, and authorize in the same approval card (combine only with dshAccess.selected, never with permission, workDir, extraDirs, or secrets).',
          },
          secrets: {
            type: 'object',
            additionalProperties: false,
            properties: {
              grant: { type: 'array', items: { type: 'string' }, description: 'Existing secret key names to grant this Bot access to' },
              revoke: { type: 'array', items: { type: 'string' }, description: 'Existing secret key names to revoke from this Bot' },
            },
            description: 'Saved secret scope changes for this Bot (values are never exposed)',
          },
        },
      },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const scope = resolveProposalScope(exec, 'propose_bot_config')
      if (scope.error) return scope.error
      const { sessionId, self, caller, extOwner, taskOwner } = scope
      const target = args?.bot ? (rt.findBot(args.bot) ?? rt.botOf(args.bot)) : caller
      if (target === undefined) return `No Bot named ${args.bot}.`
      if (target.id !== caller.id && !rt.isMain(self)) {
        return 'Only a Main Bot can propose config changes for another Bot. Leave out bot to propose changes for yourself.'
      }
      if (!isPlainObject(args)) {
        return 'Could not propose config change: arguments must be an object.'
      }
      const unknownTopKeys = Object.keys(args).filter(key => args[key] !== undefined && !CONFIG_PROPOSAL_TOP_KEYS.has(key))
      if (unknownTopKeys.length > 0) {
        return `Could not propose config change: unexpected arguments (${unknownTopKeys.join(', ')}). Allowed arguments: bot, reason, changes.`
      }
      const reason = String(args?.reason ?? '').trim().slice(0, CONFIG_PROPOSAL_REASON_MAX)
      if (reason === '') return 'Could not propose config change: provide a short reason for the user.'
      const rawChanges = args?.changes
      if (!isPlainObject(rawChanges)) {
        return 'Could not propose config change: changes must be an object containing at least one allowed key (permission, workDir, extraDirs, dshAccess, capabilities, secrets).'
      }
      const changeKeys = Object.keys(rawChanges).filter(key => rawChanges[key] !== undefined)
      const unknownKeys = changeKeys.filter(key => !CONFIG_PROPOSAL_KEYS.has(key))
      if (unknownKeys.length > 0) {
        return `Could not propose config change: unsupported config keys (${unknownKeys.join(', ')}). Allowed keys: permission, workDir, extraDirs, dshAccess, capabilities, secrets.`
      }
      if (changeKeys.length === 0) {
        return 'Could not propose config change: specify at least one of permission, workDir, extraDirs, dshAccess, capabilities, or secrets.'
      }
      try {
        const bridge = buildExternalProposalBridge(exec, caller, target, sessionId, extOwner)
        if (bridge.error) return bridge.error
        const { externalMeta, ensureExternalConfigWait } = bridge
        // Permission v1: a request that only asks for explicit DSH selections and/or
        // shared capability IDs becomes a merged, per-item access card.
        const onlyAccessKeys = changeKeys.every(key => key === 'dshAccess' || key === 'capabilities')
        const isChiefActor = isAuthorizedChiefCall(exec, self)
        if (onlyAccessKeys && isChiefActor && target.id === caller.id) {
          return CHIEF_SELF_CAP_REFUSAL
        }
        if (onlyAccessKeys) {
          const hasDshKey = Object.hasOwn(rawChanges, 'dshAccess') && rawChanges.dshAccess !== undefined
          const hasCapKey = Object.hasOwn(rawChanges, 'capabilities') && rawChanges.capabilities !== undefined
          const dshRequested = []
          const sharedRequested = []
          if (hasCapKey) {
            if (!Array.isArray(rawChanges.capabilities) || rawChanges.capabilities.some(item => typeof item !== 'string')) {
              return 'Could not propose config change: capabilities must be an array of shared capability IDs (shared:mcp:<name>, shared:skill:<name>, shared:pack:<name>).'
            }
            const badCaps = rawChanges.capabilities.filter(item => !parseSharedCapabilityId(item))
            if (badCaps.length > 0) {
              return `Could not propose config change: capabilities must contain canonical shared IDs (shared:mcp:<name>, shared:skill:<name>, shared:pack:<name>). Unsupported: ${badCaps.join(', ')}.`
            }
            for (const raw of rawChanges.capabilities) sharedRequested.push(parseSharedCapabilityId(raw).raw)
          }
          const initialDshRev = revisionOfDshAccess(target)
          const initialDshAccess = hasDshKey ? (target.dshAccess === undefined ? null : structuredClone(target.dshAccess)) : undefined
          if (hasDshKey) {
            const rawAccess = rawChanges.dshAccess
            const currentAccess = target.dshAccess === undefined ? normalizeDshAccess(undefined) : normalizeDshAccess(target.dshAccess)
            const currentSelected = Array.isArray(currentAccess.selected) ? currentAccess.selected : []
            const shapeOk = isPlainObject(rawAccess) && Object.keys(rawAccess).every(key => key === 'selected' || key === 'mode')
            if (!shapeOk || (rawAccess.mode !== undefined && rawAccess.mode !== 'restrict') || !Array.isArray(rawAccess.selected)) {
              return 'Could not propose config change: DSH access changes must request explicit permissions. Pass changes.dshAccess.selected with the canonical IDs you need (mode "restrict"); inheritance or reset cannot be requested.'
            }
            const unknownRequested = rawAccess.selected.filter(item => !parseGrantId(item) && !parseSharedCapabilityId(item))
            if (unknownRequested.length > 0) {
              return `Could not propose config change: dshAccess.selected must contain exact selections (dsh:tool:<name>, dsh:skill:<name>, dsh:mcp:<server>:<tool>, or shared:mcp|skill|pack:<name>). Unsupported: ${unknownRequested.join(', ')}.`
            }
            const dshRaw = rawAccess.selected.filter(item => Boolean(parseGrantId(item)))
            for (const item of rawAccess.selected) {
              const parsedShared = parseSharedCapabilityId(item)
              if (parsedShared) sharedRequested.push(parsedShared.raw)
            }
            const mcpToolDefs = hasMcpServerShorthand(dshRaw) ? await readBotToolDefs(rt) : undefined
            const seenExpanded = new Set()
            for (const raw of dshRaw) {
              const parsed = parseGrantId(raw)
              if (parsed.kind === 'mcp' && parsed.tool === undefined) {
                const expanded = normalizeDshAccess({ mode: 'restrict', selected: [parsed.raw] }, { rt, ...(mcpToolDefs === undefined ? {} : { toolDefs: mcpToolDefs }) }).selected
                if (!Array.isArray(expanded) || expanded.length === 0) {
                  return `Could not propose config change: MCP server "${parsed.name}" has no live runtime tools available to approve right now.`
                }
                for (const toolId of expanded) {
                  if (!seenExpanded.has(toolId)) { seenExpanded.add(toolId); dshRequested.push(toolId) }
                }
              } else if (!seenExpanded.has(parsed.raw)) {
                seenExpanded.add(parsed.raw)
                dshRequested.push(parsed.raw)
              }
            }
            // Refuse requests that would silently drop existing selections: only additions are allowed.
            const dropped = currentSelected.filter(id => !dshRequested.includes(id))
            if (dropped.length > 0) {
              return 'Could not propose config change: include your existing dshAccess.selected IDs; this tool only asks for additional permissions (it never revokes).'
            }
            // Check deny rules only on newly added IDs so pre-existing team-paused
            // selections (e.g. a paused default tool) never block requesting another tool.
            const addedIds = dshRequested.filter(id => !currentSelected.includes(id))
            const deniedRequested = addedIds.filter(item => deniedByAccess(rt, target, item))
            if (deniedRequested.length > 0) {
              return `Could not propose config change: ${deniedRequested.join(', ')} is denied for this Bot and cannot be requested.`
            }
          }
          const requestedIds = [...new Set([...dshRequested, ...sharedRequested])]
          const currentSelected = hasDshKey ? normalizeDshAccess(target.dshAccess).selected : []
          const addedDsh = hasDshKey ? dshRequested.filter(id => !currentSelected.includes(id)) : []
          const sharedNames = [...new Set(sharedRequested.map(id => parseSharedCapabilityId(id)?.name).filter(Boolean))]
          const chiefDirectEligible = isChiefActor && target.id !== caller.id && !extOwner
          const dmReviewEligible = !isChiefActor && target.id === caller.id && !extOwner && !taskOwner
            && rt.groupOwners.get(sessionId) === undefined && target.permission !== 'read-only'
          if (chiefDirectEligible || dmReviewEligible) {
            const sharedAllAdmitted = sharedNames.every(name => rt.isSharedCapabilityPoolAdmitted?.(name)?.admitted === true)
            let dshAllAdmitted = true
            for (const id of addedDsh) {
              if (!(await isDshIdInEnabledPool(id))) { dshAllAdmitted = false; break }
            }
            if (sharedAllAdmitted && dshAllAdmitted) {
              let applyActorId = self
              let reasonCode = 'chief-direct-provision'
              let approved = chiefDirectEligible
              let dmApproved = false
              if (!approved && dmReviewEligible) {
                const reviewDecision = await runChiefDmScopeReview(exec, {
                  owner: { botId: caller.id, sessionId, ownerSessionId: sessionId },
                  evidence: { kind: 'capability', capabilities: sharedNames, dshAccessIds: addedDsh },
                })
                if (reviewDecision) {
                  approved = true
                  dmApproved = true
                  applyActorId = reviewDecision.chiefId
                  reasonCode = 'chief-dm-approved'
                }
              }
              if (approved) {
                if (hasDshKey && revisionOfDshAccess(rt.botOf(target.id) ?? target) !== initialDshRev) {
                  if (dmApproved) {
                    approved = false
                  } else {
                    throw new Error('The Bot permissions changed concurrently; retry with updated selections.')
                  }
                }
              }
              if (approved) {
                const botPatch = hasDshKey ? {
                  dshAccess: {
                    mode: 'restrict',
                    skills: true,
                    deny: normalizeDshAccess(initialDshAccess).deny,
                    allow: [],
                    selected: dshRequested,
                  },
                } : undefined
                const auditChanges = {}
                if (addedDsh.length > 0) auditChanges.dshAccessAdded = addedDsh
                if (sharedNames.length > 0) auditChanges.capabilities = sharedNames
                await applyVerifiedBotProvisioning({
                  targetBot: target,
                  botPatch,
                  prevBotSnapshot: hasDshKey ? { dshAccess: initialDshAccess } : undefined,
                  expectedDshRev: initialDshRev,
                  hasDshPatch: hasDshKey,
                  sharedNames,
                  actorId: applyActorId,
                  sessionId,
                  tool: 'propose_bot_config',
                  reasonCode,
                  auditChanges,
                  summary: `${dmApproved ? 'Chief verified DM authorization and provisioned' : 'Chief provisioned'} ${target.name}: ${Object.keys(auditChanges).join(', ') || 'already enabled'}`,
                })
                return dmApproved
                  ? `Chief verified your authorization and provisioned ${target.name} from the team-enabled capability pool (no approval card required).`
                  : `Provisioned ${target.name} directly from the team-enabled capability pool (no approval card required).`
              }
            }
          }
          const ownerBotId = taskOwner?.botId !== undefined && rt.botOf(taskOwner.botId) !== undefined ? taskOwner.botId : caller.id
          const result = await proposeAccessApproval(rt, {
            target,
            requestedBy: caller.id,
            sessionId,
            callId: exec.callId,
            reason,
            requested: requestedIds,
            ownerBotId,
            ...(taskOwner !== undefined ? { taskId: taskOwner.taskId } : {}),
            ...(externalMeta !== undefined ? { callDelta: { externalMeta }, onCreate: created => ensureExternalConfigWait(created.id, created.createdAt) } : {}),
            isMain: rt.isMain(caller.id) === true,
          })
          if (!result.ok) return result.message
          if (externalMeta !== undefined && result.proposal?.id) {
            ensureExternalConfigWait(result.proposal.id, result.proposal.createdAt ?? Date.now())
          }
          yieldTurn(exec, 'waiting_config_approval')
          return result.message
        }
        if (taskOwner !== undefined) {
          return 'Background tasks can only request additional permissions via changes.dshAccess.selected or changes.capabilities.'
        }
        if (Object.hasOwn(rawChanges, 'dshAccess') && rawChanges.dshAccess !== undefined) {
          return 'Could not propose config change: request dshAccess.selected (and optional capabilities) in a separate propose_bot_config call; do not combine dshAccess with permission, workDir, extraDirs, or secrets.'
        }
        if (Object.hasOwn(rawChanges, 'capabilities') && rawChanges.capabilities !== undefined) {
          return 'Could not propose config change: request shared capabilities separately or together with dshAccess.selected only (do not combine with permission, workDir, extraDirs, or secrets).'
        }
        if (isChiefActor && target.id !== caller.id && !extOwner && changeKeys.every(key => key === 'workDir' || key === 'extraDirs')) {
          const patch = {}
          const auditChanges = {}
          if (Object.hasOwn(rawChanges, 'workDir') && rawChanges.workDir !== undefined) {
            if (rawChanges.workDir !== null && typeof rawChanges.workDir !== 'string') {
              throw new Error('workDir must be a folder path string or null.')
            }
            const cleaned = await cleanChiefDir(rawChanges.workDir ?? '')
            patch.workDir = cleaned ?? ''
            auditChanges.workDir = cleaned ?? null
          }
          if (Object.hasOwn(rawChanges, 'extraDirs') && rawChanges.extraDirs !== undefined) {
            const cleaned = await cleanChiefExtraDirs(rawChanges.extraDirs)
            patch.extraDirs = cleaned
            auditChanges.extraDirs = cleaned
          }
          await rt.updateBot(target.id, patch, self, sessionId)
          await recordProvisionAudit({
            actorId: self,
            targetBotId: target.id,
            tool: 'propose_bot_config',
            changes: auditChanges,
            summary: `Chief updated ${target.name} folders: ${Object.keys(auditChanges).join(', ')}`,
          })
          return `Updated ${target.name}'s folders directly (no approval card required).`
        }
        if (!isChiefActor && target.id === caller.id && !extOwner && !taskOwner
          && rt.groupOwners.get(sessionId) === undefined && target.permission !== 'read-only'
          && changeKeys.every(key => key === 'workDir' || key === 'extraDirs')) {
          try {
            const patch = {}
            const auditChanges = {}
            const dirsToVerify = []
            if (Object.hasOwn(rawChanges, 'workDir') && rawChanges.workDir !== undefined) {
              if (rawChanges.workDir !== null && typeof rawChanges.workDir !== 'string') {
                throw new Error('workDir must be a folder path string or null.')
              }
              const cleaned = await cleanChiefDir(rawChanges.workDir ?? '')
              patch.workDir = cleaned ?? ''
              auditChanges.workDir = cleaned ?? null
              if (cleaned) dirsToVerify.push(cleaned)
            }
            if (Object.hasOwn(rawChanges, 'extraDirs') && rawChanges.extraDirs !== undefined) {
              const cleaned = await cleanChiefExtraDirs(rawChanges.extraDirs)
              patch.extraDirs = cleaned
              auditChanges.extraDirs = cleaned
              for (const dir of cleaned) if (!dirsToVerify.includes(dir)) dirsToVerify.push(dir)
            }
            if (dirsToVerify.length > 0) {
              let chiefId
              let allApproved = true
              for (const dir of dirsToVerify) {
                const decision = await runChiefDmScopeReview(exec, {
                  owner: { botId: caller.id, sessionId, ownerSessionId: sessionId },
                  evidence: { kind: 'folder', path: dir },
                })
                if (!decision) { allApproved = false; break }
                chiefId = decision.chiefId
              }
              if (allApproved && chiefId) {
                await rt.updateBot(target.id, { ...patch, [CHIEF_PROVISION_BYPASS]: true }, chiefId, sessionId)
                await recordProvisionAudit({
                  actorId: chiefId,
                  targetBotId: target.id,
                  tool: 'propose_bot_config',
                  reasonCode: 'chief-dm-approved',
                  changes: auditChanges,
                  summary: `Chief verified DM authorization and updated ${target.name} folders: ${Object.keys(auditChanges).join(', ')}`,
                })
                return `Chief verified your authorization and updated ${target.name}'s folders (no approval card required).`
              }
            }
          } catch { /* fall through to manual config proposal card */ }
        }
        const diff = []
        if (Object.hasOwn(rawChanges, 'permission') && rawChanges.permission !== undefined) {
          if (typeof rawChanges.permission !== 'string' || rawChanges.permission.trim() === '') {
            throw new Error('permission must be a non-empty preset string.')
          }
          const wanted = rawChanges.permission.trim()
          if (wanted === 'auto') {
            throw new Error("Auto review applies to one Session only and cannot be a Bot's permission.")
          }
          const catalog = rt.permissionCatalog?.()
          if (!catalog || !Array.isArray(catalog.options)) {
            throw new Error('Permissions are not available in this DeepSeek Harness.')
          }
          if (!catalog.options.some(option => option.value === wanted)) {
            throw new Error(`Unknown permission preset: ${wanted}.`)
          }
          diff.push({
            key: 'permission',
            before: target.permission ?? catalog.defaultPreset ?? null,
            after: wanted,
          })
        }
        if (Object.hasOwn(rawChanges, 'workDir') && rawChanges.workDir !== undefined) {
          if (rawChanges.workDir !== null && typeof rawChanges.workDir !== 'string') {
            throw new Error('workDir must be a folder path string or null.')
          }
          const cleaned = await rt.cleanWorkDir(rawChanges.workDir ?? '')
          diff.push({
            key: 'workDir',
            before: target.workDir ?? null,
            after: cleaned ?? null,
          })
        }
        if (Object.hasOwn(rawChanges, 'extraDirs') && rawChanges.extraDirs !== undefined) {
          if (!Array.isArray(rawChanges.extraDirs) || rawChanges.extraDirs.some(item => typeof item !== 'string')) {
            throw new Error('extraDirs must be an array of folder path strings.')
          }
          const cleaned = await rt.cleanExtraDirs(rawChanges.extraDirs)
          diff.push({
            key: 'extraDirs',
            before: Array.isArray(target.extraDirs) ? [...target.extraDirs] : [],
            after: cleaned,
          })
        }
        if (Object.hasOwn(rawChanges, 'secrets') && rawChanges.secrets !== undefined) {
          if (typeof rt.secretsView !== 'function') {
            throw new Error('Secrets are not available in this DeepSeek Harness.')
          }
          if (rt.secretStoreStatus?.()?.locked === true) {
            throw new Error('The secrets store is locked. Unlock it in Settings → Secrets before proposing secret access changes.')
          }
          const validated = validateConfigProposalSecrets(rawChanges.secrets, rt.secretsView(), target.id)
          diff.push({
            key: 'secrets',
            before: validated.before,
            after: validated.after,
          })
        }
        const riskKeys = buildConfigRiskKeys(diff)
        const proposalId = randomUUID()
        const proposal = {
          id: proposalId,
          botId: target.id,
          requestedBy: caller.id,
          sessionId,
          ...(exec.callId ? { callId: exec.callId } : {}),
          ...(externalMeta ?? {}),
          changes: diff,
          riskKeys,
          riskNote: riskKeys.join(' '),
          reason,
          status: 'pending',
          createdAt: Date.now(),
        }
        const commitStandardProposal = async () => {
          const storeMap = (state.configProposals && typeof state.configProposals === 'object' && !Array.isArray(state.configProposals))
            ? state.configProposals
            : (state.configProposals = {})
          const hadPrevList = Object.hasOwn(storeMap, caller.id)
          const existingList = hadPrevList && Array.isArray(storeMap[caller.id]) ? storeMap[caller.id] : []
          const list = [...existingList, proposal]
          const active = list.filter(isActiveCard)
          const settled = list.filter(entry => !isActiveCard(entry)).slice(-CONFIG_PROPOSAL_SETTLED_KEEP)
          storeMap[caller.id] = [...active, ...settled].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
          const removeCommittedProposal = () => {
            const current = state.configProposals?.[caller.id]
            if (!Array.isArray(current)) return
            const next = current.filter(entry => entry?.id !== proposalId)
            if (next.length === 0 && !hadPrevList) delete storeMap[caller.id]
            else storeMap[caller.id] = next
          }
          try {
            await rt.save()
          } catch (saveError) {
            removeCommittedProposal()
            throw saveError
          }
          try {
            ensureExternalConfigWait(proposalId, proposal.createdAt)
          } catch (waitError) {
            removeCommittedProposal()
            await rt.save().catch(() => {})
            throw waitError
          }
        }
        if (typeof rt.withBotLock === 'function') await rt.withBotLock(target.id, commitStandardProposal)
        else await commitStandardProposal()
        yieldTurn(exec, 'waiting_config_approval')
        return `The config change proposal for ${target.name} is on screen awaiting user approval. No settings have been changed yet.`
      } catch (error) {
        return `Could not propose config change: ${error.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'ask_user',
    description: 'Show the user a short multiple-choice question card in the chat (in your own chat, the user can also type their own answer). Use only when genuinely blocked on a user decision, approval, or missing intent — not for reversible details inside your authorized scope or optional post-completion follow-ups. Group cards accept listed choices only; do not set allowCustom in a group. Calling it ends your turn; the chosen answer arrives later as the user\'s next message.',
    parameters: {
      question: { type: 'string', required: true, description: 'One short question' },
      options: {
        type: 'array',
        required: true,
        description: 'Two to four answers',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true, description: 'Short answer shown on the option' },
            description: { type: 'string', description: 'Optional one-line explanation under the label' },
          },
        },
      },
      detail: { type: 'string', description: 'Optional one-line context shown under the question' },
      multiSelect: { type: 'boolean', description: 'Allow choosing several options' },
      allowCustom: { type: 'boolean', description: 'Also offer a field for an answer in the user\'s own words' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = exec.agent?.id
      if (rt.externalPastOwners?.has?.(id) === true) return 'This external session segment is archived.'
      const extOwner = rt.externalOwners?.get?.(id)
      if (extOwner !== undefined && extOwner.role !== 'root') {
        return 'Sub-delegated external sessions cannot call ask_user directly. Return your question to your parent session.'
      }
      if (rt.taskOwners?.has(id)) return 'Background tasks cannot show question cards directly. Put the question in your reply so it goes back to your own chat, where you can ask the user and start a follow-up task if needed.'
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined) return 'Question cards only work in your own chat. In a group, ask in your message instead.'
      if (!extOwner && owner === undefined && !rt.chatOwners.has(id)) return `Only Bots on the team can use ask_user. Use ${BLOCKING_QUESTION_TOOL} if it is available in this session, or ask the user in your reply.`
      args = rt.redactGroupVault?.(id, args) ?? args
      const options = (Array.isArray(args.options) ? args.options : [])
        .map(option => (typeof option === 'string' ? { label: option } : option ?? {}))
        .map(option => ({
          label: String(option.label ?? '').trim(),
          ...(option.description ? { description: String(option.description).trim() } : {}),
        }))
        .filter(option => option.label !== '')
        .slice(0, 6)
      if (options.length === 0) return 'Give at least one option.'
      if (extOwner !== undefined) {
        if (!writableCoordDb()) return 'Coordination database is unavailable; cannot wait for user input.'
        const extCtx = executionContextOf(exec)
        if (!extCtx.rootWorkId || rt.coordDb.isExternalRootStoppingOrTerminal?.(extCtx.rootWorkId) === true) {
          return 'This external run is stopping or finished.'
        }
        const qId = randomUUID()
        const questionText = String(args.question ?? '').trim()
        const detailText = args.detail ? String(args.detail).trim() : undefined
        let added
        rt.coordDb.transaction(() => {
          const openQuestions = rt.coordDb.listWaits?.({ workId: extCtx.rootWorkId, kind: 'user_question', status: 'open', limit: 20 }) ?? []
          for (const prev of openQuestions) {
            rt.coordDb.resolveWait({
              waitId: prev.waitId,
              status: 'cancelled',
              resolution: { reason: 'superseded', supersededBy: qId },
            })
          }
          added = rt.coordDb.addWait({
            waitId: `wt_q_${qId}`,
            workId: extCtx.rootWorkId,
            kind: 'user_question',
            targetId: `question:${qId}`,
            required: true,
            meta: {
              cardKind: 'question',
              questionId: qId,
              question: questionText,
              ...(detailText ? { detail: detailText } : {}),
              options,
              multiSelect: args.multiSelect === true,
              allowCustom: args.allowCustom === true,
              sessionId: id,
              sessionEpoch: extCtx.sessionEpoch,
              threadId: extCtx.threadId,
              rootWorkId: extCtx.rootWorkId,
              callId: exec.callId ?? null,
              version: 1,
            },
          })
        })
        const snap = added?.snapshot ?? rt.coordDb.evaluateExternalRootTransition?.(extCtx.rootWorkId)?.snapshot
        if (snap) rt.emitExternalRunChanged?.(snap)
        rt.inboxChanged?.()
        yieldTurn(exec, 'waiting_user_question')
        return 'Your question was sent to the external caller; your turn is paused until answer_input arrives.'
      }
      const prevQuestion = rt.own(state.questions, id)
      if (prevQuestion !== undefined && ((prevQuestion.callSessionId ?? id) !== id || prevQuestion.callId !== exec.callId)) {
        rt.closeCard(id, prevQuestion, 'dismissed')
      }
      const card = {
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        question: String(args.question ?? '').trim(),
        ...(args.detail ? { detail: String(args.detail).trim() } : {}),
        options,
        multiSelect: args.multiSelect === true,
        ...(args.allowCustom === true ? { allowCustom: true } : {}),
        askedAt: Date.now(),
      }
      state.questions[id] = card
      if (owner !== undefined) {
        rt.logRoom(rt.roomOf(owner.roomId), { who: rt.botOf(owner.botId).name, botId: owner.botId, questionId: card.id, text: `Asked: ${card.question}\n${options.map((option, index) => `${index + 1}. ${option.label}`).join('\n')}` })
      }
      if (writableCoordDb()) {
        const work = rt.resolveWorkForSession?.(id)
        if (work !== undefined) {
          rt.coordDb.transaction(() => {
            if (prevQuestion?.id) {
              rt.coordDb.resolveWait({
                workId: work.workId,
                kind: 'user_question',
                targetId: `question:${prevQuestion.id}`,
                status: 'cancelled',
                resolution: { reason: 'dismissed' },
              })
            }
            rt.coordDb.addWait({
              workId: work.workId,
              kind: 'user_question',
              targetId: `question:${card.id}`,
              required: true,
              meta: { cardKind: 'question', sessionId: id, questionId: card.id, callId: exec.callId ?? null, question: card.question },
            })
          })
        }
      }
      await rt.save()
      yieldTurn(exec, 'waiting_user_question')
      return 'The card is on screen; the user\'s answer arrives as their next message.'
    },
  }))

  const latestViews = new Map()
  const MAX_LATEST_VIEWS = 256
  const rememberViewSnapshot = (sessionId, viewId, snapshot) => {
    const key = `${sessionId}\0${viewId}`
    latestViews.delete(key)
    latestViews.set(key, snapshot)
    while (latestViews.size > MAX_LATEST_VIEWS) {
      const oldest = latestViews.keys().next().value
      if (oldest === undefined) break
      latestViews.delete(oldest)
    }
  }

  rt.teamTools.push(defineTool({
    name: 'show_view',
    description: `${showViewDescription({ where: 'your own chat or an IM-origin group' })} IM forms and multi-select views show instructions for replying with !card <code> and typed values. Group replies must mention the Bot. Bare codes never answer cards.`,
    parameters: {
      ...showViewParameters,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = exec.agent?.id
      if (rt.taskOwners?.has(id)) return 'Background tasks cannot show view cards directly. Report the data or question back to your own chat, where you can show a view to the user.'
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined) return 'View cards only work in your own chat. In a group, ask in your message instead.'
      if (owner === undefined && !rt.chatOwners.has(id)) return `Only Bots on the team can use show_view. Use ${BLOCKING_QUESTION_TOOL} if it is available in this session, or ask the user in your reply.`
      args = rt.redactGroupVault?.(id, args) ?? args
      const viewId = typeof args.view_id === 'string' && args.view_id.trim() !== '' ? args.view_id.trim() : undefined
      const baseRevision = args.base_revision
      if (baseRevision !== undefined && viewId === undefined) {
        return 'base_revision requires view_id.'
      }
      const existing = viewId === undefined ? undefined : latestViews.get(`${id}\0${viewId}`)
      if (baseRevision !== undefined) {
        if (existing === undefined) return `Unknown view_id "${viewId}" for base_revision ${baseRevision}.`
        if (baseRevision !== existing.revision) return `View "${viewId}" is at revision ${existing.revision}, not ${baseRevision}.`
      }
      const deepView = serviceOf(ctx, 'deepView')
      const resolveView = typeof deepView?.resolveViewInput === 'function' ? deepView.resolveViewInput : resolveViewInput
      const formatCardText = typeof deepView?.viewCardText === 'function' ? deepView.viewCardText : viewCardText
      const resolved = resolveView(args.title, args.view, baseRevision !== undefined ? existing : undefined)
      if (resolved.error !== undefined) return resolved.error
      const checked = resolved.shown
      const title = checked.title
      const view = checked.view
      if (!checked.interactive && args.await_reply === true) return 'This view has nothing to submit; call show_view with await_reply: false.'
      if (checked.interactive && args.await_reply === false) return 'This view has controls to submit, so it waits for the user\'s answer; call show_view without await_reply: false.'
      const revision = viewId === undefined ? undefined : (existing?.revision ?? 0) + 1
      if (viewId !== undefined) {
        rememberViewSnapshot(id, viewId, {
          id: viewId,
          title,
          view,
          interactive: checked.interactive,
          revision,
          ...(resolved.source !== undefined ? { source: resolved.source } : {}),
        })
      }
      let recordedPatch = false
      if (baseRevision !== undefined && exec.callId) {
        if (state.resolvedViews === undefined) state.resolvedViews = {}
        const nextBucket = { ...rt.own(state.resolvedViews, id), [exec.callId]: { title, view, interactive: checked.interactive } }
        const keys = Object.keys(nextBucket)
        while (keys.length > 64) delete nextBucket[keys.shift()]
        state.resolvedViews[id] = nextBucket
        recordedPatch = true
      }
      const revisionNote = viewId !== undefined ? ` (view_id: ${viewId}, revision: ${revision})` : ''
      const awaitReply = args.await_reply ?? checked.interactive
      if (!awaitReply) {
        if (owner !== undefined) {
          rt.logRoom(rt.roomOf(owner.roomId), { who: rt.botOf(owner.botId).name, botId: owner.botId, text: formatCardText({ title, view }) || title })
          await rt.save()
        } else if (recordedPatch) {
          await rt.save()
        }
        return `The view is on screen.${revisionNote}`
      }
      const prevView = rt.own(state.views, id)
      if (prevView !== undefined && ((prevView.callSessionId ?? id) !== id || prevView.callId !== exec.callId)) {
        rt.closeCard(id, prevView, 'dismissed')
      }
      const callSeq = exec.callId ? rt.callSeq?.(id, exec.callId) : undefined
      const card = {
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        ...(typeof callSeq === 'number' && Number.isInteger(callSeq) ? { callSeq } : {}),
        title,
        view,
        askedAt: Date.now(),
      }
      state.views[id] = card
      if (owner !== undefined) {
        rt.logRoom(rt.roomOf(owner.roomId), { who: rt.botOf(owner.botId).name, botId: owner.botId, viewId: card.id, text: formatCardText({ title, view }) || title })
      }
      if (writableCoordDb()) {
        const work = rt.resolveWorkForSession?.(id)
        if (work !== undefined) {
          rt.coordDb.transaction(() => {
            if (prevView?.id) {
              rt.coordDb.resolveWait({
                workId: work.workId,
                kind: 'user_question',
                targetId: `view:${prevView.id}`,
                status: 'cancelled',
                resolution: { reason: 'dismissed' },
              })
            }
            rt.coordDb.addWait({
              workId: work.workId,
              kind: 'user_question',
              targetId: `view:${card.id}`,
              required: true,
              meta: { cardKind: 'view', sessionId: id, viewId: card.id, callId: exec.callId ?? null, title },
            })
          })
        }
      }
      await rt.save()
      yieldTurn(exec, 'waiting_user_view')
      return 'The view is on screen; the user\'s answer arrives as their next message.'
    },
  }))

  // --- Tool Scoping & Masking ---

  const scopeOf = (id) => {
    const fallback = () => {
      const botId = rt.selfOf(id)
      const main = rt.isMain(botId)
      const isExternal = rt.externalOwners?.has?.(id) === true || rt.externalPastOwners?.has?.(id) === true
      const hasOwnExternal = !isExternal && botId !== undefined && (
        rt.botOf?.(botId)?.externalAccess === true
        || Object.values(state.externalSessions ?? {}).some(
          entry => entry && (entry.role ?? 'root') === 'root' && entry.botId === botId && entry.archivedAt == null,
        )
      )
      return {
        main,
        hasRooms: Object.keys(state.rooms ?? {}).length > 0,
        inRoom: rt.roomsOf?.(botId)?.length > 0,
        isGroup: rt.groupOwners?.has(id) === true,
        isTask: rt.taskOwners?.has(id) === true,
        hasTaskRoom: rt.taskOwners?.get(id)?.roomId !== undefined,
        preserveTaskPrefix: rt.taskOwners?.get(id)?.preservePrefix === true,
        isExternal,
        canManageExternal: !isExternal && (main || hasOwnExternal),
      }
    }
    return rt.toolScopeForTurn?.(id) ?? fallback()
  }
  // Codex caches tools/list and does not listen for the MCP list_changed notification.
  const mainGroupToolsAvailable = (id, scope) => {
    if (scope.hasRooms) return true
    const route = rt.engineOfBot?.(rt.botOf(rt.selfOf(id)))
    return (splitProfileRoute(route)?.baseRoute ?? route) === 'local-codex-cli'
  }
  const scopeKeyOf = (id) => {
    const s = scopeOf(id)
    const hideTaskTools = s.isTask && !s.preserveTaskPrefix
    const canScheduleInGroup = rt.canScheduleInGroup?.(id)
    const canScriptSchedule = rt.canScriptSchedule?.(id)
    return `${s.main ? 1 : 0}:${s.main && mainGroupToolsAvailable(id, s) ? 1 : 0}:${s.inRoom ? 1 : 0}:${(s.isGroup || s.hasTaskRoom) ? 1 : 0}:${hideTaskTools ? 1 : 0}:${hideTaskTools && s.hasTaskRoom ? 1 : 0}:${groupVaultShell(id) ? 1 : 0}:${canScheduleInGroup ? 1 : 0}:${canScriptSchedule ? 1 : 0}:${s.canManageExternal ? 1 : 0}`
  }

  const groupVaultShell = id => rt.groupOwners.has(id) && rt.isLocalAgentSession?.(id) !== true
  const hiddenTeamToolsFor = (id) => {
    const hidden = new Set()
    if (!rt.isBotSession(id)) return hidden
    const s = scopeOf(id)
    hidden.add(RELAY_ONLY_TOOL)
    if (!rt.canScheduleInGroup?.(id)) hidden.add('group_schedule_create')
    if (!rt.canScriptSchedule?.(id)) hidden.add('schedule_script')
    if (!groupVaultShell(id) || isChiefBot(rt, rt.selfOf(id))) hidden.add(VAULT_SHELL_TOOL)
    if (!s.canManageExternal) {
      for (const name of EXTERNAL_MANAGE_TOOLS) hidden.add(name)
    }
    if (!s.main) {
      for (const name of MAIN_ONLY_TOOLS) hidden.add(name)
      if (!s.inRoom) {
        for (const name of GROUP_ONLY_TOOLS) hidden.add(name)
      }
    } else if (!mainGroupToolsAvailable(id, s)) {
      for (const name of GROUP_ONLY_TOOLS) hidden.add(name)
      hidden.add('delete_group')
    }
    if (s.isTask && !s.preserveTaskPrefix) {
      for (const name of TASK_HIDDEN_TEAM_TOOLS) hidden.add(name)
      for (const name of TASK_HIDDEN_GLOBAL_TOOLS) hidden.add(name)
      if (s.hasTaskRoom) hidden.add('delegate_work')
    }
    return hidden
  }
  const hiddenSessionTools = (id) => {
    const hidden = hiddenTeamToolsFor(id)
    if (!rt.isBotSession(id)) return hidden
    for (const name of rt.hiddenBuiltinTools(id)) hidden.add(name)
    const s = scopeOf(id)
    if (s.isTask && !s.preserveTaskPrefix) {
      for (const name of TASK_HIDDEN_GLOBAL_TOOLS) hidden.add(name)
    }
    return hidden
  }

  const scoped = new Map()
  let disposed = false
  let mutationDepth = 0
  let currentMutationSessionId
  let toolsChangedDuringMutation = false
  let pendingNotifyAll = false
  const pendingNotifySessions = new Set()
  let suppressMutationNotify = false
  let reapplyScheduled = false
  let externalToolsChanged = false
  let delegatableGlobalRevision = 0
  const selfToolOpFrames = []

  // Cordis FiberState.DISPOSED = 4, FiberState.UNLOADING = 5 (const enum inlined as numbers).
  const FIBER_STATE_DISPOSED = 4
  const FIBER_STATE_UNLOADING = 5
  const isFiberInactive = (fiber) => {
    let current = fiber
    for (let depth = 0; current !== undefined && current !== null && depth < 64; depth += 1) {
      if (current.uid === null || current.disposed === true
        || current.state === FIBER_STATE_DISPOSED || current.state === FIBER_STATE_UNLOADING) {
        return true
      }
      const next = current.parent?.fiber
      if (next === current) break
      current = next
    }
    return false
  }
  const isContextDisposing = () => disposed || isFiberInactive(ctx.fiber)

  // Each direct `register`/`restrict`/`dispose`/`lift` call emits at most one
  // synchronous `tools/change` event. Tracking a per-call credit distinguishes
  // our own mutation from an external listener synchronously registering a
  // global tool while `withToolMutation` is active (#3000).
  const runSelfToolOp = (fn) => {
    selfToolOpFrames.push({ credit: 1 })
    try {
      return fn()
    } finally {
      selfToolOpFrames.pop()
    }
  }
  const consumeSelfToolOpCredit = () => {
    for (let i = selfToolOpFrames.length - 1; i >= 0; i -= 1) {
      if (selfToolOpFrames[i].credit > 0) {
        selfToolOpFrames[i].credit -= 1
        return true
      }
    }
    return false
  }

  // Guard self-originated tool mutations (`register`, `restrict`, `dispose`, `lift`)
  // so synchronous `tools/change` events they emit do not fan out `reapplyToolMasks()`
  // across every scoped Bot (#3000). Notifications coalesce once per outermost batch.
  const withToolMutation = (sessionId, fn, { notify = true } = {}) => {
    const prevSessionId = currentMutationSessionId
    const prevSuppress = suppressMutationNotify
    if (mutationDepth === 0) {
      currentMutationSessionId = sessionId
      suppressMutationNotify = !notify
    } else {
      if (currentMutationSessionId !== sessionId) currentMutationSessionId = undefined
      if (!notify) suppressMutationNotify = true
    }
    mutationDepth += 1
    try {
      return fn()
    } finally {
      mutationDepth -= 1
      currentMutationSessionId = prevSessionId
      if (mutationDepth === 0) {
        const shouldNotify = toolsChangedDuringMutation && !suppressMutationNotify
        const notifyAll = pendingNotifyAll
        const sessions = shouldNotify && !notifyAll ? [...pendingNotifySessions] : []
        toolsChangedDuringMutation = false
        pendingNotifyAll = false
        pendingNotifySessions.clear()
        suppressMutationNotify = false
        if (shouldNotify && !isContextDisposing()) {
          if (notifyAll || sessions.length !== 1) rt.notifyLocalAgentToolsChanged?.()
          else rt.notifyLocalAgentToolsChanged?.(sessions[0])
        }
      } else {
        suppressMutationNotify = prevSuppress
      }
    }
  }

  let knownGlobalTools

  const clearBurstRuleCaches = () => {}

  const addIncrementalDenials = (agent, names, lifts, denied) => {
    if (names.length === 0) return
    try {
      const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
      if (typeof lift === 'function') lifts.push(lift)
      for (const name of names) denied.add(name)
    } catch {
      for (const name of names) {
        try {
          const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
          if (typeof lift === 'function') lifts.push(lift)
          denied.add(name)
        } catch { /* a scoped name cannot be restricted via inherited deny */ }
      }
    }
  }

  // Synchronously deny newly added global tools on each scoped Bot whose
  // connector, plugin, or task rules cover them, without walking any Bot's
  // schemas. Keeps the full reapply pass coalesced per burst while ensuring
  // turned-off connector or denied plugin tools are never visible in scoped
  // schema reads or pre-queued SystemPrompt.assemble() calls (#3000).
  const DELEGATABLE_GLOBAL_TOOLS = ['web_search', 'web_fetch', 'skill']
  const UNOWNED_CONFLICT_TOOLS_SET = new Set(['job_list', 'job_kill', 'job_output'])
  const UNOWNED_RESTRICTED_GLOBAL_TOOLS_SET = new Set(['schedule_create', 'schedule_edit'])
  const teamToolNameSet = () => new Set((rt.teamTools ?? []).map(def => def?.name).filter(Boolean))
  const isDelegatedOrAllowedGlobal = (name) => {
    const teamNames = teamToolNameSet()
    for (const held of scoped.values()) {
      if (held.isolationMode !== 'allow') continue
      if (WORKSPACE_TOOLS.has(name) || name === 'skill') return true
      const sid = held.agent?.session?.id
      const bot = rt.isBotSession(sid) ? rt.botOf(rt.selfOf(sid)) : undefined
      if (bot && isChiefBot(rt, bot.id) && !isChiefBlockedTool(name)) return true
      if (delegatedByAccess(name, bot?.dshAccess)) return true
    }
    return teamNames.has('__never__')
  }
  const delegatedByAccess = (name, access) => {
    if (access?.selected !== undefined) return matchesDshSelection(name, access)
    return access?.allow?.length && normalizeDshAccess(access).allow.some(pattern => matchesToolPattern(name, pattern))
  }
  const anyBotHasAllow = () => {
    for (const held of scoped.values()) {
      if (held.isolationMode === 'allow') return true
      const sid = held.agent?.session?.id
      const bot = rt.isBotSession(sid) ? rt.botOf(rt.selfOf(sid)) : undefined
      if (bot?.dshAccess?.selected?.length || bot?.dshAccess?.allow?.length) return true
    }
    return false
  }
  const teamToolsPaused = () => Boolean(state.capabilities?.disabledTools?.length || state.capabilities?.disabledMcpServers?.length)
  const syncMaskAddedGlobalTools = () => {
    const current = toolNamesOf(ctx, undefined)
    if (current === undefined) {
      knownGlobalTools = undefined
      delegatableGlobalRevision += 1
      return
    }
    const before = knownGlobalTools
    knownGlobalTools = current
    const added = before === undefined
      ? [...current]
      : [...current].filter(name => !before.has(name))
    const delegatableRemoved = before !== undefined && DELEGATABLE_GLOBAL_TOOLS.some(name => before.has(name) && !current.has(name))
    let delegatableChanged = delegatableRemoved
    if (!delegatableChanged) {
      if (before !== undefined) {
        delegatableChanged = added.some(isDelegatedOrAllowedGlobal)
      } else {
        for (const held of scoped.values()) {
          if (!held.isolated || held.isolationMode !== 'allow') continue
          if (DELEGATABLE_GLOBAL_TOOLS.some(name => current.has(name) !== (held.nativeGlobals?.has(name) === true))) {
            delegatableChanged = true
            break
          }
          const sid = held.agent?.session?.id
          const bot = rt.isBotSession(sid) ? rt.botOf(rt.selfOf(sid)) : undefined
          if (added.some(name => delegatedByAccess(name, bot?.dshAccess))) {
            delegatableChanged = true
            break
          }
        }
      }
    }
    if (delegatableChanged) delegatableGlobalRevision += 1
    if (added.length === 0) return
    const teamNames = teamToolNameSet()
    withToolMutation(undefined, () => {
      for (const [id, held] of scoped.entries()) {
        const agent = held.agent
        if (agent === undefined || isAgentInactive(agent) || typeof agent.ctx?.tools?.restrict !== 'function') continue
        const fresh = added.filter(name => !held.added?.has(name))
        if (fresh.length === 0) continue
        const botId = rt.selfOf(id)
        const bot = botId ? rt.botOf(botId) : undefined
        try {
          if (!maskingHidden.has(agent)) {
            const deniedHidden = (held.hiddenDenied ??= new Set())
            const toDenyHidden = fresh.filter((name) => {
              if (deniedHidden.has(name)) return false
              if (HIDDEN_TOOL_SET.has(name) || name.startsWith('subagent')) return true
              if (teamNames.has(name)) return false
              if (UNOWNED_CONFLICT_TOOLS_SET.has(name) || UNOWNED_RESTRICTED_GLOBAL_TOOLS_SET.has(name)) return true
              return false
            })
            addIncrementalDenials(agent, toDenyHidden, held.disposers, deniedHidden)
          }
          if ((bot?.dshAccess !== undefined || teamToolsPaused()) && !held.relay && !maskingDshAccess.has(agent)) {
            const dshAccess = normalizeDshAccess(bot?.dshAccess)
            if (dshAccess.deny.length > 0 || dshAccess.skills === false || teamToolsPaused()) {
              const deniedAccess = (held.dshAccessDenied ??= new Set())
              const toDenyAccess = fresh.filter(name => !deniedAccess.has(name) && (
                (dshAccess.skills === false && name === 'skill' && !held.added?.has('skill'))
                || matchesDshDeny(rt, name, dshAccess, {
                  isBotConnector: isBotConnectorTool(rt, name),
                  isOwnedTool: teamNames.has(name),
                })
              ))
              addIncrementalDenials(agent, toDenyAccess, (held.dshAccessLifts ??= []), deniedAccess)
            }
          }
          if (isTaskGlobalMasked(id) && !maskingTaskGlobals.has(agent)) {
            const denied = (held.taskGlobalDenied ??= new Set())
            const toDeny = fresh.filter(name => !denied.has(name) && TASK_HIDDEN_GLOBAL_TOOLS.includes(name))
            addIncrementalDenials(agent, toDeny, (held.taskGlobalLifts ??= []), denied)
          }
        } catch (error) {
          rt.warn('ds-bot: new tool mask failed: %s', error)
        }
      }
    }, { notify: false })
  }

  // Drop the scheduled flag before the pass so tools/change during it can re-arm
  // a follow-up. An external change while `reapplying` sets `reapplyQueued`
  // instead, and that pass loops until clean rather than waiting for this
  // microtask. Read/assemble entry points call this synchronously so callers
  // never observe the unmasked window between the burst and the microtask.
  const flushPendingToolMasks = () => {
    if (!reapplyScheduled) return
    reapplyScheduled = false
    if (isContextDisposing()) {
      clearBurstRuleCaches()
      externalToolsChanged = false
      return
    }
    reapplyToolMasks()
  }
  const scheduleReapplyToolMasks = () => {
    if (isContextDisposing()) return
    externalToolsChanged = true
    if (reapplyScheduled) return
    reapplyScheduled = true
    queueMicrotask(flushPendingToolMasks)
  }

  const createServedReader = (agent) => {
    let cached = false
    let value
    return {
      read: () => {
        if (!cached) {
          value = toolNamesOf(ctx, agent)
          cached = true
        }
        return value
      },
      removeDenied: (names) => {
        if (!cached || value === undefined || names === undefined) return
        for (const name of names) value.delete(name)
      },
      invalidate: () => {
        cached = false
        value = undefined
      },
    }
  }

  const isTaskGlobalMasked = (id) => {
    if (!rt.isBotSession(id)) return false
    const override = rt.toolScopeForTurn?.(id)
    if (override !== undefined) return override.isTask === true && !override.preserveTaskPrefix
    return rt.taskOwners?.has(id) === true && rt.taskOwners?.get(id)?.preservePrefix !== true
  }

  const disposeScopedTool = (held, name) => {
    const dispose = held.toolLifts?.get(name)
    held.toolLifts?.delete(name)
    if (typeof dispose === 'function') {
      const idx = held.disposers.indexOf(dispose)
      if (idx !== -1) held.disposers.splice(idx, 1)
    }
    held.added?.delete(name)
    held.unlisted?.delete(name)
    if (typeof dispose === 'function') {
      try { runSelfToolOp(() => dispose()) } catch { /* already disposed */ }
    }
  }
  const unscope = (id) => {
    const held = scoped.get(id)
    if (held === undefined) return
    scoped.delete(id)
    clearTimeout(held.retryTimer)
    withToolMutation(id, () => {
      for (const lift of held.taskGlobalLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.taskGlobalLifts = []
      held.taskGlobalDenied = new Set()
      for (const lift of held.connectorLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.connectorLifts = []
      held.connectorDenied = new Set()
      for (const lift of held.pluginLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.pluginLifts = []
      held.pluginDenied = new Set()
      for (const lift of held.dshAccessLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.dshAccessLifts = []
      held.dshAccessDenied = new Set()
      held.dshAccessSig = undefined
      held.dshAccessEpochSig = undefined
      held.isolationMode = undefined
      for (const dispose of held.disposers) {
        try { runSelfToolOp(() => dispose()) } catch (error) { rt.warn('ds-bot: a scoped tool of %s was not removed: %s', id, error) }
      }
      for (const dispose of held.nonToolDisposers ?? []) {
        try { dispose() } catch (error) { rt.warn('ds-bot: a scoped cleanup of %s failed: %s', id, error) }
      }
      if (typeof held.liftGuard === 'function') {
        try { runSelfToolOp(() => held.liftGuard()) } catch { /* already lifted */ }
        held.liftGuard = undefined
      }
      held.guarded = false
      if (typeof held.liftIsolation === 'function') runSelfToolOp(() => held.liftIsolation())
      held.delegatableGlobalRevision = undefined
      held.nativeGlobals = undefined
    })
    rt.disposeBotSkillsScope?.(id)
  }
  const isAgentInactive = (agent) => agent === undefined
    || isFiberInactive(agent.ctx?.fiber)
    || (agent.session?.id !== undefined && rt.isSessionDisposing?.(agent.session.id) === true)

  // Track room orchestrator Sessions with a live turn so a part that rotates out
  // mid-turn keeps `group_relay` registered until its turn actually ends (preventing
  // `UNKNOWN_TOOL` on an already-selected `group_relay` call across a part switch).
  // Match the CURRENT room Session strictly via `rt.sessionOfRoom(room) === id` (never
  // `rt.roomOf(id) !== undefined` alone, since a room's canonical `room.id` equals its
  // first part's Session id even after the first part rotates out).
  const liveRoomPartTurns = new Set()
  const isCurrentRoomSession = (id) => {
    const room = rt.roomOf(id)
    return room !== undefined && rt.sessionOfRoom?.(room) === id && rt.deletingRooms?.has(room.id) !== true
  }
  const isActiveRotatedRoomPart = (id) => {
    const past = rt.pastOwners?.get(id)
    if (past === undefined || past.botId !== undefined || past.roomId === undefined) return false
    const room = rt.roomOf(past.roomId)
    if (room === undefined || rt.deletingRooms?.has(room.id) === true) return false
    if (liveRoomPartTurns.has(id) || rt.live?.get(id)?.turn !== undefined) return true
    return scoped.get(id)?.agent?.status === 'running'
  }
  const isRoomRelaySession = (id) => isCurrentRoomSession(id) || isActiveRotatedRoomPart(id)
  rt.botToolAllowed = (id, name) => (rt.isBotSession(id) || isRoomRelaySession(id)) && botToolAllowed(rt, scoped.get(id), id, name)

  const syncScopedSession = (id) => {
    if (id === undefined) return
    const held = scoped.get(id)
    if (held?.agent !== undefined) {
      hideBotUnusedTools(held.agent)
      void rt.syncBotSkillsScope?.(held.agent)
    }
  }
  let suppressingEpochSync = false
  const pendingEpochBumps = new Set()
  const queueOrBumpEpoch = (id) => {
    if (typeof rt.contextRuntime?.bumpEpoch !== 'function') return
    if (reapplying || suppressingEpochSync) {
      pendingEpochBumps.add(id)
      return
    }
    suppressingEpochSync = true
    try {
      rt.contextRuntime.bumpEpoch(id, 'dsh-access-changed')
    } finally {
      suppressingEpochSync = false
    }
  }
  const flushPendingEpochBumps = () => {
    if (pendingEpochBumps.size === 0 || typeof rt.contextRuntime?.bumpEpoch !== 'function') {
      pendingEpochBumps.clear()
      return
    }
    const ids = [...pendingEpochBumps]
    pendingEpochBumps.clear()
    suppressingEpochSync = true
    try {
      for (const id of ids) rt.contextRuntime.bumpEpoch(id, 'dsh-access-changed')
    } finally {
      suppressingEpochSync = false
    }
  }
  const syncScopedTools = () => {
    if (suppressingEpochSync) return
    withToolMutation(undefined, () => {
      for (const id of Array.from(scoped.keys())) {
        if (!rt.isBotSession(id) && !isRoomRelaySession(id)) unscope(id)
      }
      const agents = ctx.get?.('agents')
      const seen = new Set()
      for (const agent of agents?.list?.() ?? []) {
        if (agent?.session?.id !== undefined) seen.add(agent.session.id)
        hideBotUnusedTools(agent)
      }
      for (const [id, held] of Array.from(scoped.entries())) {
        if (seen.has(id) || held.agent === undefined) continue
        if (isAgentInactive(held.agent)) {
          unscope(id)
          continue
        }
        hideBotUnusedTools(held.agent)
      }
    })
  }
  const systemPromptPinner = createSystemPromptPinner({
    getEpoch: id => rt.contextRuntime?.epochOf?.(id) ?? 0,
  })
  const historicalToolsBySession = new Map()
  ctx.effect(() => () => {
    disposed = true
    reapplyScheduled = false
    externalToolsChanged = false
    systemPromptPinner.clear()
    historicalToolsBySession.clear()
    withToolMutation(undefined, () => {
      for (const id of Array.from(scoped.keys())) unscope(id)
    }, { notify: false })
  }, 'ds-bot: scoped team tools')

  const retryBotTools = (agent, held) => {
    if (held.retryTimer !== undefined || (held.retries ?? 0) >= 5) return
    held.retryTimer = setTimeout(() => {
      held.retryTimer = undefined
      held.retries = (held.retries ?? 0) + 1
      if (scoped.get(agent.session?.id) !== held) return
      shareBotTools(agent)
    }, 1000)
    held.retryTimer.unref?.()
  }

  const dshAccessSigFor = (bot) => {
    const { disabledTools, disabledSkills, disabledMcpServers, globalToolGrants } = state.capabilities ?? {}
    if (bot?.dshAccess === undefined && !teamToolsPaused() && !disabledSkills?.length && !globalToolGrants) return undefined
    // A team change must invalidate held scopes even when the Bot itself wasn't edited.
    return JSON.stringify([normalizeDshAccess(bot?.dshAccess), disabledTools, disabledSkills, disabledMcpServers, globalToolGrants])
  }

  const dshAccessEpochSigFor = (botId, bot) => {
    const access = dshAccessSigFor(bot) ?? ''
    return `${access}|||`
  }

  const supportsDirectGlobalLookup = () => (
    typeof ctx?.tools?.getRegistration === 'function' || typeof ctx?.tools?.get === 'function'
  )
  const isDirectGlobalTool = (name) => {
    const tools = ctx?.tools
    if (!tools || typeof name !== 'string' || name === '') return false
    if (typeof tools.getRegistration === 'function') {
      try { if (tools.getRegistration(name, undefined) !== undefined) return true } catch { /* fall through */ }
    }
    if (typeof tools.get === 'function') {
      try { if (tools.get(name, undefined) !== undefined) return true } catch { /* fall through */ }
    }
    return false
  }
  const restrictableNamesOf = (agent) => {
    if (!agent || typeof ctx?.tools?.names !== 'function') return undefined
    try {
      const names = ctx.tools.names(agent)?.restrictable
      return names instanceof Set ? names : undefined
    } catch {
      return undefined
    }
  }
  const isNativeDelegatableTool = (name, agent, preloaded) => {
    const restrictable = preloaded !== undefined ? preloaded.restrictable : restrictableNamesOf(agent)
    if (restrictable?.has(name) === true) return true
    const direct = preloaded !== undefined ? preloaded.direct : supportsDirectGlobalLookup()
    return direct && isDirectGlobalTool(name)
  }
  const collectNativeGlobals = (servedNames, agent) => {
    const direct = supportsDirectGlobalLookup()
    const restrictable = restrictableNamesOf(agent)
    const out = new Set()
    for (const name of DELEGATABLE_GLOBAL_TOOLS) {
      if (servedNames?.has(name) || restrictable?.has(name) === true || (direct && isDirectGlobalTool(name))) out.add(name)
    }
    return out
  }
  const shouldSkipTeamToolForNative = (id, name, relayOnly, held) => {
    if (relayOnly) return false
    if (name !== 'web_search' && name !== 'web_fetch' && name !== 'skill') return false
    const hasGlobal = held?.nativeGlobals?.has(name) === true || isNativeDelegatableTool(name, held?.agent)
    if (!hasGlobal) return false
    if (name !== 'skill') return true
    const self = rt.botOf?.(rt.selfOf?.(id))
    const access = normalizeDshAccess(self?.dshAccess)
    // The native skill loader cannot enforce per-name Bot filters.
    if (access.mode !== 'inherit' || access.skills === false || access.selected || state.capabilities?.disabledSkills?.length) return false
    return evaluateTool(rt, id, 'skill', { held: { isolated: true, added: new Set() }, requireScoped: true }).allow === true
  }
  const inheritedEntriesFor = (agent, servedReader, held) => {
    const restrictable = restrictableNamesOf(agent)
    const appendExtraInherited = (names, onAdd) => {
      if (supportsDirectGlobalLookup()) {
        for (const name of DELEGATABLE_GLOBAL_TOOLS) {
          if (name !== 'run_code' && !held?.added?.has(name) && !names.has(name) && isDirectGlobalTool(name)) {
            onAdd(name)
          }
        }
      }
      if (restrictable !== undefined) {
        for (const name of restrictable) {
          if (typeof name === 'string' && name !== '' && name !== 'run_code' && !held?.added?.has(name) && !names.has(name)) {
            onAdd(name)
          }
        }
      }
    }
    const scopedNames = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
    if (scopedNames === undefined) {
      const registrations = ctx?.tools?.registrations
      if (typeof registrations?.getAll !== 'function') return { scopedNames: undefined, entries: undefined }
      let regEntries
      for (const attempt of [() => registrations.getAll(agent), () => registrations.getAll(undefined)]) {
        try {
          const listed = attempt()
          if (Array.isArray(listed)) {
            regEntries = listed
            break
          }
        } catch { /* try unscoped fallback */ }
      }
      if (regEntries === undefined) return { scopedNames: undefined, entries: undefined }
      let inheritedSet = restrictable
      if (inheritedSet === undefined && held?.added?.size > 0) {
        try {
          const globalEntries = registrations.getAll(undefined)
          if (Array.isArray(globalEntries)) {
            inheritedSet = new Set(
              globalEntries
                .map(entry => entry?.name)
                .filter(name => typeof name === 'string' && name !== ''),
            )
          }
        } catch { /* best-effort inherited filter */ }
      }
      const names = new Set()
      const entries = []
      for (const entry of regEntries) {
        const name = entry?.name
        if (typeof name !== 'string' || name === '' || name === 'run_code') continue
        if (inheritedSet !== undefined) {
          if (!inheritedSet.has(name)) continue
        } else if (held?.added?.has(name)) {
          continue
        }
        if (names.has(name)) continue
        names.add(name)
        entries.push(entry)
      }
      appendExtraInherited(names, (name) => {
        names.add(name)
        entries.push({ name })
      })
      return { scopedNames: names, entries }
    }
    let names = scopedNames
    appendExtraInherited(names, (name) => {
      if (names === scopedNames) names = new Set(scopedNames)
      names.add(name)
    })
    return { scopedNames: names, entries: Array.from(names, name => ({ name })) }
  }

  const registerless = new WeakSet()
  const shareBotTools = (agent, servedReader, { forceReisolate = false } = {}) => {
    if (isContextDisposing() || isAgentInactive(agent)) return
    const id = agent.session?.id
    withToolMutation(id, () => {
      const owns = rt.isBotSession(id)
      const relayOnly = !owns && isRoomRelaySession(id)
      const wanted = owns || relayOnly
      let held = scoped.get(id)
      const self = owns ? rt.botOf(rt.selfOf(id)) : undefined
      if (held !== undefined && (!wanted || held.agent !== agent || held.relay !== relayOnly)) {
        unscope(id)
        held = undefined
      }
      if (!wanted) return
      if (held === undefined) {
        held = { agent, relay: relayOnly, tools: false, hiddenChecked: false, hiddenDenied: new Set(), hiddenPending: new Set(), disposers: [], unlisted: new Set() }
        scoped.set(id, held)
        agent.ctx?.effect?.(() => () => { if (scoped.get(id) === held) unscope(id) })
      }
      const nextDshAccessSig = dshAccessSigFor(self)
      const currentGlobalRevision = delegatableGlobalRevision
      const allowlistMode = isAllowlistIsolation(rt, id, { bot: self })
      const nextIsoMode = allowlistMode ? 'allow' : 'deny'
      if (
        held.isolated
        && (
          held.dshAccessSig !== nextDshAccessSig
          || held.isolationMode !== nextIsoMode
          || (allowlistMode && (held.delegatableGlobalRevision !== currentGlobalRevision || forceReisolate))
        )
        && typeof agent.ctx?.tools?.restrict === 'function'
      ) {
        // Drop obsolete denials before taking the inherited snapshot. Otherwise
        // a resumed tool is still hidden by the old pause when we rebuild allow.
        if (allowlistMode && held.dshAccessSig !== nextDshAccessSig && held.dshAccessDenied?.size) {
          maskDshAccessTools(agent, held, servedReader, { recheckDeniedOnly: true })
        }
        if (typeof held.liftIsolation === 'function') {
          try { runSelfToolOp(() => held.liftIsolation()) } catch { /* already lifted */ }
          held.liftIsolation = undefined
        }
        held.isolated = false
        if (allowlistMode) servedReader?.invalidate?.()
      }
      let isolatedNames
      if (!held.isolated && typeof agent.ctx?.tools?.restrict === 'function') {
        if (allowlistMode) {
          const { scopedNames, entries } = inheritedEntriesFor(agent, servedReader, held)
          isolatedNames = scopedNames
          held.liftIsolation = runSelfToolOp(() => restrictBotTools(agent, entries, relayOnly, { rt, sessionId: id }))
          held.isolationMode = 'allow'
          held.isolated = true
        } else {
          held.liftIsolation = undefined
          held.isolationMode = 'deny'
          held.isolated = true
          if (held.hiddenChecked !== true) {
            const servedForHidden = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
            if (held.nativeGlobals === undefined && !supportsDirectGlobalLookup()) isolatedNames = servedForHidden
            maskHiddenTools(agent, held, servedForHidden, servedReader)
          } else if (held.nativeGlobals === undefined && !supportsDirectGlobalLookup()) {
            isolatedNames = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
          }
        }
      }
      if (
        isolatedNames !== undefined
        || held.nativeGlobals === undefined
        || held.delegatableGlobalRevision !== currentGlobalRevision
        || forceReisolate
      ) {
        held.nativeGlobals = collectNativeGlobals(isolatedNames, agent)
      }
      held.dshAccessSig = nextDshAccessSig
      held.delegatableGlobalRevision = currentGlobalRevision
      if (!held.guarded && typeof agent.ctx?.tools?.guard === 'function') {
        held.liftGuard = runSelfToolOp(() => agent.ctx.tools.guard((exec) => {
          const currentId = exec.agent?.session?.id ?? exec.agent?.id ?? id
          const reason = evaluateBotToolExecution(currentId, exec, scoped.get(currentId) ?? held)
          return reason === undefined ? undefined : { reason }
        }))
        held.guarded = true
      }
      const scopedDenied = new Set()
      const connectorDenied = () => false
      const dshAccess = !relayOnly && self?.dshAccess !== undefined ? normalizeDshAccess(self.dshAccess) : undefined
      const dshAccessDenied = (name, def) => dshAccess !== undefined
        && ((dshAccess.skills === false && name === 'skill' && !hasBotOwnSkills(rt, id)) || matchesDshDeny(rt, name, dshAccess, {
          isBotConnector: isBotConnectorTool(rt, name, { toolDef: def }),
          isOwnedTool: true,
        }))
      const scopedTeamToolDef = (sessionId, def) => scopeToolDefForSession(sessionId, def)
      const hiddenScoped = relayOnly ? null : hiddenTeamToolsFor(id)
      const scopeKey = relayOnly ? 'relay' : scopeKeyOf(id)
      if (held?.tools === true) {
        const teamDefByName = new Map((rt.teamTools ?? []).map(def => [def?.name, def]))
        if (!relayOnly && held.scopeKey !== scopeKey) {
          held.scopeKey = scopeKey
          for (const name of held.added ?? []) {
            if (hiddenScoped.has(name) || dshAccessDenied(name, teamDefByName.get(name)) || shouldSkipTeamToolForNative(id, name, relayOnly, held)) disposeScopedTool(held, name)
          }
        } else {
          for (const name of held.added ?? []) {
            if (dshAccessDenied(name, teamDefByName.get(name)) || shouldSkipTeamToolForNative(id, name, relayOnly, held)) disposeScopedTool(held, name)
          }
        }
        for (const def of rt.teamTools) {
          if (relayOnly && def.name !== 'group_relay') continue
          if (!relayOnly && hiddenScoped.has(def.name)) continue
          if (shouldSkipTeamToolForNative(id, def.name, relayOnly, held)) continue
          const deniedByPlugin = !relayOnly && scopedDenied.has(def.name)
          const deniedByConnector = !relayOnly && connectorDenied(def.name, def)
          const deniedByAccess = dshAccessDenied(def.name, def)
          if (deniedByPlugin) (held.pluginHiddenScoped ??= new Set()).add(def.name)
          if (deniedByConnector) (held.connectorHiddenScoped ??= new Set()).add(def.name)
          if (deniedByPlugin || deniedByConnector || deniedByAccess) continue
          if (held.added?.has(def.name) === true) continue
          try {
            const dispose = runSelfToolOp(() => agent.ctx.tools.register(scopedTeamToolDef(id, def)))
            if (typeof dispose === 'function') {
              ;(held.toolLifts ??= new Map()).set(def.name, dispose)
              held.disposers.push(dispose)
            }
            ;(held.added ??= new Set()).add(def.name)
            held.foreign?.delete(def.name)
            held.unlisted.add(def.name)
          } catch (error) {
            if (/already registered/i.test(String(error?.message ?? error))) {
              // Another scope holds the name: retrying cannot free it, so it must not keep the
              // retry timer alive. The next prompt assembly tries again once that scope lets go.
              ;(held.foreign ??= new Set()).add(def.name)
              continue
            }
            if (held.missed?.has(def.name) === true) continue
            ;(held.missed ??= new Set()).add(def.name)
            rt.warn('ds-bot: team tool %s not added to %s: %s', def.name, id, error)
          }
        }
        if (rt.teamTools.some(def => (!relayOnly || def.name === 'group_relay') && (relayOnly || !hiddenScoped.has(def.name)) && !shouldSkipTeamToolForNative(id, def.name, relayOnly, held) && !scopedDenied.has(def.name) && (relayOnly || !connectorDenied(def.name, def)) && !dshAccessDenied(def.name, def) && !held.added?.has(def.name) && !held.foreign?.has(def.name))) {
          retryBotTools(agent, held)
        } else {
          clearTimeout(held.retryTimer)
          held.retryTimer = undefined
        }
        return
      }
      if (typeof agent.ctx?.tools?.register !== 'function') {
        if (!registerless.has(agent)) {
          registerless.add(agent)
          rt.warn('ds-bot: %s needs the team tools but its Agent cannot register them yet', id)
        }
        retryBotTools(agent, held)
        return
      }
      const disposers = []
      const failed = []
      const registered = []
      for (const def of rt.teamTools) {
        if (relayOnly && def.name !== 'group_relay') continue
        if (!relayOnly && hiddenScoped.has(def.name)) continue
        if (shouldSkipTeamToolForNative(id, def.name, relayOnly, held)) continue
        const deniedByPlugin = !relayOnly && scopedDenied.has(def.name)
        const deniedByConnector = !relayOnly && connectorDenied(def.name, def)
        const deniedByAccess = dshAccessDenied(def.name, def)
        if (deniedByPlugin) (held.pluginHiddenScoped ??= new Set()).add(def.name)
        if (deniedByConnector) (held.connectorHiddenScoped ??= new Set()).add(def.name)
        if (deniedByPlugin || deniedByConnector || deniedByAccess) continue
        try {
          const dispose = runSelfToolOp(() => agent.ctx.tools.register(scopedTeamToolDef(id, def)))
          if (typeof dispose === 'function') {
            disposers.push(dispose)
            held.toolLifts ??= new Map()
            held.toolLifts.set(def.name, dispose)
          }
          registered.push(def.name)
        } catch (error) {
          failed.push(`${def.name}: ${error.message ?? error}`)
        }
      }
      held.agent = agent
      held.relay = relayOnly
      held.tools = true
      held.scopeKey = scopeKey
      held.disposers.push(...disposers)
      held.added = new Set(registered)
      scoped.set(id, held)
      for (const name of registered) held.unlisted.add(name)
      if (failed.length > 0) rt.warn('ds-bot: team tools not served to %s: %s', id, failed.join('; '))
      if (failed.length > 0) retryBotTools(agent, held)
      else {
        clearTimeout(held.retryTimer)
        held.retryTimer = undefined
      }
    })
  }

  const connectorPrefixesFor = () => []
  const matchesConnectorPrefix = () => false
  const isConnectorDeniedTool = () => false

  // Tools joined after the first scoping (mail tools appear when the first
  // account is added) register into every held Agent and are offered once.
  const scopeToolDefForSession = (sessionId, def) => {
    if (def?.name === 'private_worker' && isChiefBot(rt, rt.selfOf?.(sessionId)) && def.parameters) {
      const props = def.parameters.properties
      if (props && typeof props === 'object') {
        return {
          ...def,
          parameters: {
            ...def.parameters,
            properties: {
              ...props,
              mode: { type: 'string', enum: ['read'], description: 'Read-only mode (delegate write work to ordinary Bots).' },
            },
          },
        }
      }
      return {
        ...def,
        parameters: {
          ...def.parameters,
          mode: { type: 'string', enum: ['read'], description: 'Read-only mode (delegate write work to ordinary Bots).' },
        },
      }
    }
    return def
  }
  const addTeamTool = (def) => {
    const entry = typeof rt.wrapExtensionTeamTool === 'function' ? rt.wrapExtensionTeamTool(def) : def
    if (rt.teamTools.some(tool => tool.name === entry.name)) return
    rt.teamTools.push(entry)
    withToolMutation(undefined, () => {
      for (const [id, held] of Array.from(scoped.entries())) {
        if (held.agent === undefined) continue
        if (isAgentInactive(held.agent)) {
          unscope(id)
          continue
        }
        if (held.relay || held.tools !== true || held.added?.has(entry.name) || typeof held.agent?.ctx?.tools?.register !== 'function') continue
        if (hiddenTeamToolsFor(id).has(entry.name)) continue
        const botId = rt.selfOf(id)
        const self = botId ? rt.botOf?.(botId) : undefined
        const dshAccess = self?.dshAccess !== undefined ? normalizeDshAccess(self.dshAccess) : undefined
        const deniedByAccess = dshAccess !== undefined
          && ((dshAccess.skills === false && entry.name === 'skill' && !hasBotOwnSkills(rt, id)) || matchesDshDeny(rt, entry.name, dshAccess, {
            isBotConnector: isBotConnectorTool(rt, entry.name, { toolDef: entry }),
            isOwnedTool: true,
          }))
        const deniedByPlugin = false
        const deniedByConnector = Boolean(botId && isConnectorDeniedTool(botId, entry.name))
        if (deniedByPlugin) (held.pluginHiddenScoped ??= new Set()).add(entry.name)
        if (deniedByConnector) (held.connectorHiddenScoped ??= new Set()).add(entry.name)
        if (deniedByPlugin || deniedByConnector || deniedByAccess) continue
        try {
          const dispose = runSelfToolOp(() => held.agent.ctx.tools.register(scopeToolDefForSession(id, entry)))
          if (typeof dispose === 'function') {
            held.disposers.push(dispose)
            ;(held.toolLifts ??= new Map()).set(entry.name, dispose)
          }
          ;(held.added ??= new Set()).add(entry.name)
          held.unlisted.add(entry.name)
        } catch { /* an agent that refuses it simply lacks the tool */ }
      }
    })
  }
  const removeTeamTool = (name) => {
    const at = rt.teamTools.findIndex(tool => tool.name === name)
    if (at !== -1) rt.teamTools.splice(at, 1)
    withToolMutation(undefined, () => {
      for (const [id, held] of Array.from(scoped.entries())) {
        if (held.agent !== undefined && isAgentInactive(held.agent)) {
          unscope(id)
          continue
        }
        const dispose = held.toolLifts?.get(name)
        if (typeof dispose === 'function') {
          const index = held.disposers.indexOf(dispose)
          if (index !== -1) held.disposers.splice(index, 1)
          try { runSelfToolOp(() => dispose()) } catch (error) { rt.warn('ds-bot: a scoped tool %s of %s was not removed: %s', name, id, error) }
        }
        held.toolLifts?.delete(name)
        held.added?.delete(name)
        held.unlisted.delete(name)
        held.connectorHiddenScoped?.delete(name)
        held.pluginHiddenScoped?.delete(name)
      }
    })
  }

  const didLiftDenied = (before, applied) => {
    for (const name of before) {
      if (!applied.has(name)) return true
    }
    return false
  }

  const maskConnectorTools = () => false
  const maskingPlugins = new WeakSet()
  const maskPluginTools = (agent, held, servedReader) => {
    if (maskingPlugins.has(agent)) return false
    maskingPlugins.add(agent)
    try {
      const botId = rt.selfOf(agent.session?.id)
      const rules = undefined
      const rawPrefixes = rules?.prefixes ?? []
      const prefixes = rawPrefixes.length === 0 ? rawPrefixes : rawPrefixes.filter(Boolean)
      const exact = rules?.exact ?? []
      const scopedDenied = rules?.scopedDenied ?? new Set()
      const protectedTools = rules?.protectedTools ?? new Set()

      if ((scopedDenied.size > 0 || (held.pluginHiddenScoped?.size ?? 0) > 0)
        && held.tools === true && !held.relay && typeof agent.ctx?.tools?.register === 'function') {
        const hiddenScoped = (held.pluginHiddenScoped ??= new Set())
        let hiddenTeam
        let scopedChanged = false
        for (const def of rt.teamTools) {
          const shouldHide = scopedDenied.has(def.name)
          const hasLift = held.toolLifts?.has(def.name) === true
          if (shouldHide) {
            hiddenScoped.add(def.name)
            if (hasLift) {
              disposeScopedTool(held, def.name)
              scopedChanged = true
            }
          } else if (hiddenScoped.has(def.name)) {
            hiddenScoped.delete(def.name)
            if (isConnectorDeniedTool(botId, def.name)) {
              ;(held.connectorHiddenScoped ??= new Set()).add(def.name)
            } else {
              hiddenTeam ??= hiddenTeamToolsFor(agent.session?.id)
              if (!hiddenTeam.has(def.name) && !held.added?.has(def.name)) {
                try {
                  const dispose = runSelfToolOp(() => agent.ctx.tools.register(def))
                  if (typeof dispose === 'function') {
                    held.disposers.push(dispose)
                    ;(held.toolLifts ??= new Map()).set(def.name, dispose)
                  }
                  ;(held.added ??= new Set()).add(def.name)
                  held.unlisted?.add(def.name)
                  scopedChanged = true
                } catch { /* ignore if unavailable */ }
              }
            }
          }
        }
        if (scopedChanged) servedReader?.invalidate()
      }

      if (typeof agent.ctx?.tools?.restrict !== 'function') return false
      if (prefixes.length === 0 && exact.length === 0) {
        if ((held.pluginLifts?.length ?? 0) === 0 && (held.pluginDenied?.size ?? 0) === 0) return false
        const prevLifts = held.pluginLifts ?? []
        const hadDenied = (held.pluginDenied?.size ?? 0) > 0
        held.pluginLifts = []
        held.pluginDenied = new Set()
        for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
        servedReader?.invalidate()
        return prevLifts.length > 0 || hadDenied
      }
      const rawServed = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
      // Exact-name denials fail closed when the host cannot enumerate (#2553):
      // they are applied blind (a name nothing serves fails without effect),
      // and old restrictions are lifted when the rules clear, whether
      // enumeration works or not. Only prefix expansion is skipped — a prefix
      // cannot enumerate blind — and prefix masks applied earlier stay in place
      // until enumeration works again, fail closed.
      let served = rawServed
      if (rawServed !== undefined && (held.pluginDenied?.size ?? 0) > 0) {
        served = new Set(rawServed)
        for (const name of held.pluginDenied) served.add(name)
      }
      const deny = new Set()
      for (const name of exact) {
        if ((served === undefined || served.has(name)) && !held.added?.has(name)) deny.add(name)
      }
      if (served !== undefined) {
        for (const prefix of prefixes) {
          for (const name of served) {
            if (deny.has(name) || protectedTools.has(name) || held.added?.has(name)) continue
            if (name.startsWith(prefix)) deny.add(name)
          }
        }
      } else {
        // A transient enumeration failure cannot expand a prefix, but it also
        // must not lift the prefix denials already in force: their names still
        // match the current rules, so keep them until enumeration recovers.
        for (const name of held.pluginDenied ?? []) {
          if (protectedTools.has(name) || held.added?.has(name)) continue
          if (prefixes.some(prefix => name.startsWith(prefix))) deny.add(name)
        }
      }
      const before = held.pluginDenied ?? new Set()
      if (deny.size === before.size && [...deny].every(name => before.has(name))) return false

      const prevLifts = held.pluginLifts ?? []
      held.pluginLifts = []
      held.pluginDenied = new Set()
      for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }

      if (deny.size === 0) {
        if (prevLifts.length > 0) servedReader?.invalidate()
        return prevLifts.length > 0 || before.size > 0
      }
      const names = [...deny]
      const applied = new Set()
      try {
        const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
        if (typeof lift === 'function') held.pluginLifts.push(lift)
        for (const name of names) applied.add(name)
      } catch {
        for (const name of names) {
          try {
            const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
            if (typeof lift === 'function') held.pluginLifts.push(lift)
            applied.add(name)
          } catch { /* scoped tool cannot be restricted via inherited deny */ }
        }
      }
      held.pluginDenied = applied
      if (prevLifts.length > 0) servedReader?.invalidate()
      else if (applied.size > 0) servedReader?.removeDenied(applied)
      return didLiftDenied(before, applied)
    } finally {
      maskingPlugins.delete(agent)
    }
  }
  const maskingTaskGlobals = new WeakSet()
  const maskTaskGlobalTools = (agent, held, servedReader) => {
    if (maskingTaskGlobals.has(agent)) return false
    if (typeof agent.ctx?.tools?.restrict !== 'function') return false
    const isTask = isTaskGlobalMasked(agent.session?.id)
    if (!isTask) {
      if ((held.taskGlobalLifts?.length ?? 0) === 0 && (held.taskGlobalDenied?.size ?? 0) === 0) return false
      maskingTaskGlobals.add(agent)
      try {
        const prevLifts = held.taskGlobalLifts ?? []
        const hadDenied = (held.taskGlobalDenied?.size ?? 0) > 0
        held.taskGlobalLifts = []
        held.taskGlobalDenied = new Set()
        for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
        servedReader?.invalidate()
        return prevLifts.length > 0 || hadDenied
      } finally {
        maskingTaskGlobals.delete(agent)
      }
    }
    maskingTaskGlobals.add(agent)
    try {
      const rawServed = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
      // Exact-name denials fail closed when the host cannot enumerate (#2553):
      // the known hidden names are denied blind — names the Agent never serves,
      // or its own scope registrations, fail one at a time without effect — and
      // old restrictions are lifted when the session stops being a task or the
      // rules clear, whether enumeration works or not. Prefix masks cannot
      // expand blind, but these are exact names.
      let served = rawServed
      if (rawServed !== undefined && (held.taskGlobalDenied?.size ?? 0) > 0) {
        served = new Set(rawServed)
        for (const name of held.taskGlobalDenied) served.add(name)
      }
      const deny = new Set()
      for (const name of TASK_HIDDEN_GLOBAL_TOOLS) {
        if ((served === undefined || served.has(name)) && !held.added?.has(name)) deny.add(name)
      }
      const before = held.taskGlobalDenied ?? new Set()
      if (deny.size === before.size && [...deny].every(name => before.has(name))) return false
      const prevLifts = held.taskGlobalLifts ?? []
      held.taskGlobalLifts = []
      held.taskGlobalDenied = new Set()
      for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      if (deny.size === 0) {
        if (prevLifts.length > 0) servedReader?.invalidate()
        return prevLifts.length > 0 || before.size > 0
      }
      const names = [...deny]
      const applied = new Set()
      try {
        const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
        if (typeof lift === 'function') held.taskGlobalLifts.push(lift)
        for (const name of names) applied.add(name)
      } catch {
        for (const name of names) {
          try {
            const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
            if (typeof lift === 'function') held.taskGlobalLifts.push(lift)
            applied.add(name)
          } catch { /* scoped tool cannot be restricted via inherited deny */ }
        }
      }
      held.taskGlobalDenied = applied
      if (prevLifts.length > 0) servedReader?.invalidate()
      else if (applied.size > 0) servedReader?.removeDenied(applied)
      return didLiftDenied(before, applied)
    } finally {
      maskingTaskGlobals.delete(agent)
    }
  }
  const maskingDshAccess = new WeakSet()
  const maskDshAccessTools = (agent, held, servedReader, { recheckDeniedOnly = false } = {}) => {
    if (maskingDshAccess.has(agent)) return false
    if (typeof agent?.ctx?.tools?.restrict !== 'function') return false
    const id = agent.session?.id
    const botId = rt.isBotSession(id) ? rt.selfOf(id) : undefined
    const bot = botId ? rt.botOf(botId) : undefined
    const teamPaused = !held.relay && teamToolsPaused()
    const dshAccess = !held.relay && (bot?.dshAccess !== undefined || teamPaused) ? normalizeDshAccess(bot?.dshAccess) : undefined
    const hasRules = dshAccess !== undefined && (teamPaused || dshAccess.deny.length > 0 || dshAccess.skills === false)
    if (!hasRules) {
      if ((held.dshAccessLifts?.length ?? 0) === 0 && (held.dshAccessDenied?.size ?? 0) === 0) return false
      maskingDshAccess.add(agent)
      try {
        const prevLifts = held.dshAccessLifts ?? []
        const hadDenied = (held.dshAccessDenied?.size ?? 0) > 0
        held.dshAccessLifts = []
        held.dshAccessDenied = new Set()
        for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
        servedReader?.invalidate()
        return prevLifts.length > 0 || hadDenied
      } finally {
        maskingDshAccess.delete(agent)
      }
    }
    maskingDshAccess.add(agent)
    try {
      const teamNames = teamToolNameSet()
      const excludedServers = excludedMcpServersOf(dshAccess)
      const deny = new Set()
      for (const server of excludedServers) {
        const loadTools = `mcp__${server}__load_tools`
        if (!held.added?.has(loadTools) && !isBotConnectorTool(rt, loadTools)) {
          deny.add(loadTools)
        }
      }
      if (dshAccess.skills === false && !held.added?.has('skill')) deny.add('skill')

      if (teamPaused || dshAccess.deny.length > 0) {
        // Before rebuilding isolation, only re-evaluate the existing denials.
        // The normal pass will scan the fresh scope once, not the stale one too.
        const rawServed = recheckDeniedOnly ? undefined : (servedReader ? servedReader.read() : toolNamesOf(ctx, agent))
        let served = rawServed
        if (rawServed !== undefined && (held.dshAccessDenied?.size ?? 0) > 0) {
          served = new Set(rawServed)
          for (const name of held.dshAccessDenied) served.add(name)
        }
        if (served !== undefined) {
          for (const name of served) {
            if (deny.has(name) || held.added?.has(name)) continue
            if (matchesDshDeny(rt, name, dshAccess, {
              isBotConnector: isBotConnectorTool(rt, name),
              isOwnedTool: teamNames.has(name),
            })) {
              deny.add(name)
            }
          }
        } else {
          for (const name of held.dshAccessDenied ?? []) {
            if (held.added?.has(name)) continue
            if (matchesDshDeny(rt, name, dshAccess, {
              isBotConnector: isBotConnectorTool(rt, name),
              isOwnedTool: teamNames.has(name),
            })) {
              deny.add(name)
            }
          }
        }
      }

      const before = held.dshAccessDenied ?? new Set()
      if (deny.size === before.size && [...deny].every(name => before.has(name))) return false

      const prevLifts = held.dshAccessLifts ?? []
      held.dshAccessLifts = []
      held.dshAccessDenied = new Set()
      for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }

      if (deny.size === 0) {
        if (prevLifts.length > 0) servedReader?.invalidate()
        return prevLifts.length > 0 || before.size > 0
      }

      const names = [...deny]
      const applied = new Set()
      try {
        const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
        if (typeof lift === 'function') held.dshAccessLifts.push(lift)
        for (const name of names) applied.add(name)
      } catch {
        for (const name of names) {
          try {
            const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
            if (typeof lift === 'function') held.dshAccessLifts.push(lift)
            applied.add(name)
          } catch { /* scoped or unavailable tool cannot be restricted via inherited deny */ }
        }
      }
      held.dshAccessDenied = applied
      if (prevLifts.length > 0) servedReader?.invalidate()
      else if (applied.size > 0) servedReader?.removeDenied(applied)
      return didLiftDenied(before, applied)
    } finally {
      maskingDshAccess.delete(agent)
    }
  }

  const maskingHidden = new WeakSet()
  const maskHiddenTools = (agent, held, served, servedReader) => {
    if (maskingHidden.has(agent)) return
    if (typeof agent?.ctx?.tools?.restrict !== 'function') return
    const teamNames = teamToolNameSet()
    const denied = (held.hiddenDenied ??= new Set())
    const pending = (held.hiddenPending ??= new Set())
    const initial = held.hiddenChecked !== true
    if (!initial && pending.size === 0) return
    const groups = HIDDEN_TOOL_GROUPS
      .map(group => group.filter(name => !denied.has(name) && !held.added?.has(name)
        && (initial ? (served === undefined || served.has(name)) : pending.has(name))))
      .filter(group => group.length > 0)
    if (initial && served !== undefined) {
      const dynamicHidden = []
      for (const name of served) {
        if (denied.has(name) || held.added?.has(name)) continue
        if (HIDDEN_TOOL_SET.has(name)) continue
        if (
          name.startsWith('subagent')
          || (!teamNames.has(name) && (UNOWNED_CONFLICT_TOOLS_SET.has(name) || UNOWNED_RESTRICTED_GLOBAL_TOOLS_SET.has(name)))
        ) {
          dynamicHidden.push(name)
        }
      }
      if (dynamicHidden.length > 0) groups.push(dynamicHidden)
    }
    held.hiddenChecked = true
    if (groups.length === 0) return
    maskingHidden.add(agent)
    try {
      const newlyDenied = []
      let lastRestrictError
      for (const deny of groups) {
        try {
          const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny }))
          if (typeof lift === 'function') held.disposers.push(lift)
          for (const name of deny) {
            denied.add(name)
            pending.delete(name)
            newlyDenied.push(name)
          }
        } catch {
          for (const name of deny) {
            try {
              const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
              if (typeof lift === 'function') held.disposers.push(lift)
              denied.add(name)
              pending.delete(name)
              newlyDenied.push(name)
            } catch (error) {
              lastRestrictError = error
              pending.add(name)
            }
          }
        }
      }
      if (newlyDenied.length > 0) {
        servedReader?.removeDenied(newlyDenied)
      } else if (denied.size === 0 && pending.size > 0 && lastRestrictError !== undefined) {
        held.hiddenChecked = false
        throw lastRestrictError
      }
    } finally {
      maskingHidden.delete(agent)
    }
  }

  const applyAgentMasks = (agent, held, { isolateErrors = false, servedReader = createServedReader(agent), skipPendingHidden = false } = {}) => {
    const run = (label, fn) => {
      if (!isolateErrors) return fn() === true
      try {
        return fn() === true
      } catch (error) {
        rt.warn('ds-bot: %s failed: %s', label, error)
        return false
      }
    }
    const id = agent.session?.id
    if (rt.isBotSession(id)) {
      const botId = rt.selfOf(id)
      const bot = rt.botOf(botId)
      const nextEpochSig = dshAccessEpochSigFor(botId, bot)
      if (held.dshAccessEpochSig === undefined) {
        held.dshAccessEpochSig = nextEpochSig
      } else if (held.dshAccessEpochSig !== nextEpochSig) {
        held.dshAccessEpochSig = nextEpochSig
        queueOrBumpEpoch(id)
      }
      if (typeof agent.ctx?.tools?.restrict === 'function') {
        const nextSig = dshAccessSigFor(bot)
        const allowlistMode = isAllowlistIsolation(rt, id, { bot })
        const nextIsoMode = allowlistMode ? 'allow' : 'deny'
        const restrictable = allowlistMode ? restrictableNamesOf(agent) : undefined
        const direct = supportsDirectGlobalLookup()
        const directNativeChanged = allowlistMode
          && (direct || restrictable !== undefined)
          && DELEGATABLE_GLOBAL_TOOLS.some(
            name => isNativeDelegatableTool(name, agent, { restrictable, direct }) !== (held.nativeGlobals?.has(name) === true),
          )
        if (
          nextSig !== held.dshAccessSig
          || held.isolationMode !== nextIsoMode
          || (allowlistMode && (held.delegatableGlobalRevision !== delegatableGlobalRevision || directNativeChanged))
        ) {
          const prevSig = held.dshAccessSig
          run('dshAccess isolation sync', () => {
            shareBotTools(agent, servedReader, { forceReisolate: directNativeChanged })
          })
          if (nextSig !== prevSig) void rt.syncBotSkillsScope?.(agent)
        }
      }
    }
    if (rt.isBotSession(id) && typeof agent.ctx?.tools?.restrict === 'function'
      && (held.hiddenChecked !== true || (!skipPendingHidden && (held.hiddenPending?.size ?? 0) > 0))) {
      run('hidden tool mask', () => {
        const served = held.hiddenChecked !== true ? servedReader.read() : undefined
        maskHiddenTools(agent, held, served, servedReader)
      })
    }
    run('task tool mask', () => maskTaskGlobalTools(agent, held, servedReader))
    const connectorLifted = run('connector mask', () => maskConnectorTools(agent, held, servedReader))
    const pluginLifted = run('plugin mask', () => maskPluginTools(agent, held, servedReader))
    const dshAccessLifted = run('dshAccess mask', () => maskDshAccessTools(agent, held, servedReader))
    // If a later mask lifted a restriction, an earlier mask may not have seen the
    // tool while it was hidden. Re-run earlier masks once on this same agent so
    // overlapping denials converge in O(1) without fanning out across other Bots.
    if (connectorLifted || pluginLifted || dshAccessLifted) {
      run('task tool mask', () => maskTaskGlobalTools(agent, held, servedReader))
    }
    if (pluginLifted || dshAccessLifted) {
      run('connector mask', () => maskConnectorTools(agent, held, servedReader))
    }
    if (dshAccessLifted) {
      run('plugin mask', () => maskPluginTools(agent, held, servedReader))
    }
  }

  let reapplying = false
  let reapplyQueued = false
  const reapplyToolMasks = () => {
    clearBurstRuleCaches()
    reapplyScheduled = false
    if (isContextDisposing()) {
      reapplyQueued = false
      externalToolsChanged = false
      return
    }
    if (reapplying) {
      reapplyQueued = true
      return
    }
    reapplying = true
    try {
      do {
        reapplyQueued = false
        withToolMutation(undefined, () => {
          do {
            reapplyScheduled = false
            reapplyQueued = false
            if (externalToolsChanged) {
              externalToolsChanged = false
              toolsChangedDuringMutation = true
              pendingNotifyAll = true
              if (scoped.size > 0 && (!supportsDirectGlobalLookup() || anyBotHasAllow())) {
                syncMaskAddedGlobalTools()
              }
            }
            for (const [id, held] of Array.from(scoped.entries())) {
              if (held.agent === undefined) continue
              if (isAgentInactive(held.agent)) {
                unscope(id)
                continue
              }
              if (scoped.get(id) !== held) continue
              try { rt.refreshShellShadows?.(held.agent) } catch (error) { rt.warn('ds-bot: shell shadow refresh failed: %s', error) }
              applyAgentMasks(held.agent, held, { isolateErrors: true })
            }
          } while (reapplyQueued && !isContextDisposing())
        })
      } while (reapplyQueued && !isContextDisposing())
    } finally {
      reapplying = false
      flushPendingEpochBumps()
    }
  }

  const shadowHiddenContexts = (agent, held) => {
    const systemPrompt = typeof agent?.ctx?.get === 'function' ? agent.ctx.get('systemPrompt') : agent?.ctx?.systemPrompt
    if (typeof systemPrompt?.context !== 'function') return
    const shadowed = (held.shadowedContexts ??= new Set())
    for (const name of HIDDEN_CONTEXTS) {
      if (shadowed.has(name)) continue
      try {
        const dispose = systemPrompt.context({
          name,
          order: 0,
          required: false,
          interpolate: false,
          text: '',
        })
        if (typeof dispose === 'function') (held.nonToolDisposers ??= []).push(dispose)
        shadowed.add(name)
      } catch (error) {
        if (/already registered/i.test(String(error?.message ?? error))) {
          shadowed.add(name)
          continue
        }
        rt.warn('ds-bot: shadowing %s for %s failed: %s', name, agent?.session?.id, error)
      }
    }
  }

  const hideBotUnusedTools = (agent) => {
    if (isContextDisposing()) return
    const id = agent?.session?.id
    if (isAgentInactive(agent)) {
      if (id !== undefined && scoped.get(id)?.agent === agent) unscope(id)
      return
    }
    withToolMutation(id, () => {
      const hadHiddenBefore = scoped.get(id)?.hiddenChecked === true
      // Isolation and deny masks consume the same pre-restriction inherited names.
      const servedReader = createServedReader(agent)
      shareBotTools(agent, servedReader)
      if (!rt.isBotSession(id)) return
      const shadows = rt.shadowShells?.(agent) ?? []
      if (shadows.length > 0) {
        const held = scoped.get(id) ?? { relay: false, tools: false, hiddenChecked: false, hiddenDenied: new Set(), hiddenPending: new Set(), disposers: [], unlisted: new Set() }
        held.agent = agent
        ;(held.nonToolDisposers ??= []).push(...shadows)
        scoped.set(id, held)
      }
      if (agent === undefined || !rt.isBotSession(id)) return
      const held = scoped.get(id) ?? { relay: false, tools: false, hiddenChecked: false, hiddenDenied: new Set(), hiddenPending: new Set(), disposers: [], unlisted: new Set() }
      held.agent = agent
      scoped.set(id, held)
      shadowHiddenContexts(agent, held)
      applyAgentMasks(agent, held, { isolateErrors: false, servedReader, skipPendingHidden: !hadHiddenBefore })
    })
  }
  ctx.on('tools/change', () => {
    if (isContextDisposing()) return
    if (mutationDepth > 0 && consumeSelfToolOpCredit()) {
      toolsChangedDuringMutation = true
      if (currentMutationSessionId !== undefined && !pendingNotifyAll) {
        pendingNotifySessions.add(currentMutationSessionId)
      } else {
        pendingNotifyAll = true
      }
      return
    }
    // External change: self-originated register/restrict already consumed a
    // credit above. If a mask pass is in flight, mark dirty and let that pass
    // loop until clean so already-visited Bots still see the new tool. Otherwise
    // coalesce into one microtask; flushPendingToolMasks closes the window.
    if (reapplying) {
      externalToolsChanged = true
      reapplyQueued = true
      return
    }
    if (scoped.size > 0) syncMaskAddedGlobalTools()
    else knownGlobalTools = undefined
    scheduleReapplyToolMasks()
  })
  const scheduleArgumentRefusal = (id, exec) => {
    if (exec.name === 'schedule_edit' && exec.arguments?.action === 'update') {
      const unsupported = Object.keys(exec.arguments).filter(field => !SCHEDULE_UPDATE_FIELDS.has(field))
      if (unsupported.length > 0) return `These schedule_edit fields are not editable: ${unsupported.join(', ')}. To change frequency, send rrule with a DTSTART anchor in the intended time zone followed by an RRULE line (for example, "DTSTART;TZID=Asia/Taipei:20261118T090000\nRRULE:FREQ=HOURLY;INTERVAL=3"); this converts the task to kind rrule.`
    }
    const target = exec.arguments?.target
    if (SCHEDULE_TARGET_TOOLS.includes(exec.name) && target !== undefined && target !== 'this_session') {
      return rt.canScheduleInGroup?.(id) ? GROUP_SCHEDULE_TARGET_REFUSAL : SCHEDULE_TARGET_REFUSAL
    }
    return undefined
  }
  const isHostScheduleFallback = (name) => {
    if (typeof name !== 'string' || !name.startsWith('schedule_')) return false
    const sched = serviceOf(rt.ctx, 'schedule')
    return sched !== undefined && sched !== null
      && typeof sched.edit === 'function'
      && typeof sched.listForSession !== 'function'
  }
  const evaluateBotToolExecution = (id, exec, heldOverride) => {
    if (!rt.isBotSession(id) && !isRoomRelaySession(id)) return undefined
    const isRelay = isRoomRelaySession(id)
    const held = heldOverride ?? scoped.get(id)
    const argRefusal = scheduleArgumentRefusal(id, exec)
    if (argRefusal !== undefined) return argRefusal
    const allowHostScheduleFallback = isHostScheduleFallback(exec.name)
    const explicitDecision = evaluateTool(rt, id, exec.name, {
      held,
      isRelay,
      allowHostScheduleFallback,
      skipAllowlistCheck: true,
    })
    if (!explicitDecision.allow) return explicitDecision.reason
    const full = evaluateTool(rt, id, exec.name, { held, isRelay, allowHostScheduleFallback, requireScoped: true })
    if (!full.allow) return full.reason
    return undefined
  }
  ctx.tools.guard((exec) => {
    const id = exec.agent?.session?.id ?? exec.agent?.id
    return evaluateBotToolExecution(id, exec)
  })
  const scriptPolicyExecs = (globalThis[Symbol.for('ds-bot:script-policy-execs')] ??= new WeakSet())
  ctx.on('tools/pre-execute', async (exec, next) => {
    const id = exec.agent?.session?.id ?? exec.agent?.id
    if (!rt.isBotSession(id) && !isRoomRelaySession(id)) return next()
    const held = scoped.get(id)
    const isRelay = isRoomRelaySession(id)
    const isScriptPolicy = scriptPolicyExecs.has(exec)
    const decision = evaluateTool(rt, id, exec.name, {
      held,
      isRelay,
      isScriptPolicy,
      allowHostScheduleFallback: isHostScheduleFallback(exec.name),
      requireScoped: held !== undefined,
      skipAllowlistCheck: false,
    })
    if (!decision.allow) return { kind: 'deny', reason: decision.reason }
    const argRefusal = scheduleArgumentRefusal(id, exec)
    if (argRefusal !== undefined) return { kind: 'deny', reason: argRefusal }
    if ((isExecutionCandidate(exec.name) || isChiefBlockedTool(exec.name)) && exec.name !== 'run_code') {
      const boundary = await executionBoundaryRefusal(rt, id, exec)
      if (boundary !== undefined) return { kind: 'deny', reason: boundary }
    }
    const fileBoundary = rt.guard?.fileBoundaryRefusal
    if (typeof fileBoundary === 'function') {
      const refusal = await fileBoundary(id, exec)
      if (refusal !== undefined) return { kind: 'deny', reason: refusal }
    }
    return next()
  })
  // This last-mile wrapper rechecks execution under the host's actual dispatch
  // path (including queued or rewritten calls and direct tool invocation).
  ctx.on('tools/execute', async (exec, next) => {
    const id = exec?.agent?.session?.id ?? exec?.agent?.id
    if (!rt.isBotSession(id) && !isRoomRelaySession(id)) return next()
    if (exec.name !== 'run_code') {
      const refusal = await executionBoundaryRefusal(rt, id, exec)
      if (refusal !== undefined) throw new Error(refusal)
    }
    if (typeof rt.guard?.fileBoundaryRefusal === 'function') {
      const refusal = await rt.guard.fileBoundaryRefusal(id, exec)
      if (refusal !== undefined) throw new Error(refusal)
    }
    return next()
  })
  // Host `dsh-plugin-manager` relies on `approveEscalation`, which returns early without
  // emitting `approval/request` when the session is already `danger-full-access`. Enforce
  // a direct local human-approval gate on non-read-only Bot calls in that path.
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'plugin_manager') return next()
    const id = exec.agent?.session?.id ?? exec.agent?.id
    if (!rt.isBotSession(id)) return next()
    const action = typeof exec.arguments?.action === 'string' ? exec.arguments.action : ''
    if (PLUGIN_MANAGER_READ_ACTIONS.has(action)) return next()
    let resolvedMode
    try {
      const policySvc = serviceOf(ctx, 'sandboxPolicy')
      resolvedMode = policySvc?.resolve?.(exec.agent === undefined ? {} : { session: exec.agent.session })?.mode
    } catch { /* let host tool handle sandbox policy failure */ }
    const hostSkipsApproval = resolvedMode === 'danger-full-access'
      || rt.isFullAccessSession?.(exec.agent) === true
    if (!hostSkipsApproval) return next()
    if (typeof rt.requestActionApproval !== 'function') {
      throw new Error('Plugin management writes require explicit human approval, which is unavailable in this session.')
    }
    const safeAction = sanitizeInlineText(action) ?? 'unknown'
    const safeTarget = sanitizeInlineText(exec.arguments?.target)
    const targetClauseEn = safeTarget ? ` on "${safeTarget}"` : ''
    const targetClauseZh = safeTarget ? `（目标：${safeTarget}）` : ''
    const en = `Approve plugin_manager action "${safeAction}"${targetClauseEn}? Profile plugin changes persist across sessions and run outside the workspace sandbox.`
    const zh = `是否允许执行 plugin_manager 操作“${safeAction}”${targetClauseZh}？插件变更会持久化影响整个配置，并在工作区沙箱外运行。`
    const outcome = await rt.requestActionApproval({
      agent: exec.agent,
      toolName: 'plugin_manager',
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: en,
      displayReason: { en, zh },
      localHumanOnly: true,
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, {
      kind: 'plugin-manager',
      localHumanOnly: true,
      tool: 'plugin_manager',
      arguments: clonePlainJson(exec.arguments ?? {}),
    }, { forceLocal: true })
    if (outcome !== 'allowed-once') {
      if (outcome === 'cancelled') exec.signal?.throwIfAborted?.()
      throw new Error(outcome === 'rejected'
        ? 'The plugin management operation was rejected by the user.'
        : outcome === 'cancelled'
          ? 'Approval for the plugin management operation was cancelled.'
          : 'Explicit human approval for this plugin management operation is unavailable in this session.')
    }
    exec.signal?.throwIfAborted?.()
    return next()
  })
  ctx.on('agent/created', async ({ agent, signal }) => {
    try {
      flushPendingToolMasks()
      signal?.throwIfAborted?.()
      await rt.load()
      signal?.throwIfAborted?.()
      flushPendingToolMasks()
      await rt.syncBotSkillsScope?.(agent, { awaitReady: true })
      signal?.throwIfAborted?.()
      hideBotUnusedTools(agent)
      scoped.get(agent?.session?.id)?.unlisted?.clear()
    } catch (error) {
      rt.warn('ds-bot: hiding %s on agent/created failed: %s', HIDDEN_TOOLS.join(', '), error)
    }
  })

  ctx.on('agent/pre-step', async function flushToolMasks(payload, next) {
    flushPendingToolMasks()
    const { agent } = payload
    const id = agent?.session?.id ?? agent?.id
    if (!rt.isBotSession(id) && !isRoomRelaySession(id)) return next()
    // The preset publishes its own durable catalog even when its tool is
    // shadowed. Keep the Bot's filtered section, before step messages commit.
    const decision = await withBotSkillGestures(payload, next)
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    const messages = decision.messages.filter(message => message?.source?.kind !== 'skill-catalog')
    return messages.length === decision.messages.length ? decision : { ...decision, messages }
  }, { prepend: true })

  const addToolName = (set, item) => {
    const name = typeof item === 'string' ? item : item?.name
    if (typeof name === 'string' && name !== '') set.add(name)
  }
  const recordHistoricalToolsFromSession = (id, session) => {
    let seen = historicalToolsBySession.get(id)
    if (seen !== undefined) return seen
    seen = new Set()
    historicalToolsBySession.set(id, seen)
    const headerTools = session?.header?.tools
    if (Array.isArray(headerTools)) {
      for (const item of headerTools) addToolName(seen, item)
    }
    let events
    try { events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined } catch { events = undefined }
    if (Array.isArray(events)) {
      for (const event of events) {
        if (event?.type === 'tool/call') addToolName(seen, event.data?.name)
        else if (event?.type === 'request/header' && Array.isArray(event.data?.header?.tools)) {
          for (const item of event.data.header.tools) addToolName(seen, item)
        }
        else if (event?.type === 'tool/update') {
          if (Array.isArray(event.data?.tools)) {
            for (const item of event.data.tools) addToolName(seen, item)
          }
          if (Array.isArray(event.data?.added)) {
            for (const item of event.data.added) addToolName(seen, item)
          }
        }
      }
    }
    return seen
  }
  const makeDropTool = (id, { requireScoped = true } = {}) => {
    const hidden = new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])
    const held = scoped.get(id)
    const isRelay = isRoomRelaySession(id)
    let cachedAccess
    let cachedSelection
    let accessComputed = false
    const ensureAccess = () => {
      if (!accessComputed) {
        accessComputed = true
        const botId = rt.isBotSession(id) ? rt.selfOf(id) : undefined
        const bot = botId ? rt.botOf(botId) : undefined
        if (bot) {
          cachedAccess = effectiveDshAccess(rt, bot)
          cachedSelection = Array.isArray(cachedAccess.selected) ? selectedSetsOf(cachedAccess) : undefined
        }
      }
    }
    const dropTool = (tool) => {
      if (hidden.has(tool?.name)) return true
      ensureAccess()
      return !evaluateTool(rt, id, tool?.name, {
        toolDef: tool,
        held,
        isRelay,
        requireScoped,
        honorTaskPrefixSchema: true,
        hiddenSessionTools: hidden,
        ...(cachedAccess !== undefined ? { dshAccess: cachedAccess, selection: cachedSelection } : {}),
      }).allow
    }
    return { hidden, held, isRelay, dropTool }
  }
  const systemPrompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  const assemblyToolSteps = new WeakMap()
  // DSH 0.3 projects toolStep.declarations after variables run. Filter a copy
  // of the captured identities, never mutate the execution step or the registry.
  systemPrompt?.variable?.('ds_bot_connector_scope', (context) => {
    const { agent, scope } = context
    const previous = assemblyToolSteps.get(context)
    if (previous && context.toolStep === previous.filtered) context.toolStep = previous.original
    assemblyToolSteps.delete(context)
    flushPendingToolMasks()
    const id = scope?.session?.id ?? agent?.session?.id ?? agent?.id
    if (!scope || !rt.isBotSession(id)) return
    if (!scoped.has(id) && rt.hasLoaded?.() !== false) {
      try { hideBotUnusedTools(scope) } catch { /* scopeTeamTools will retry/warn */ }
    }
    const original = context.toolStep
    const tools = original?.agent === scope ? original.declarations : scope.ctx?.tools?.getAll?.(scope)
    if (!Array.isArray(tools) || (tools.length === 1 && tools[0]?.name === 'run_code')) return
    const held = scoped.get(id)
    const { dropTool } = makeDropTool(id, { requireScoped: held !== undefined })
    const prefixes = connectorPrefixesFor(rt.selfOf(id))
    const enabled = tools.filter(tool => !dropTool(tool) && !matchesConnectorPrefix(tool?.name, prefixes))
    if (enabled.length === tools.length) return
    const filtered = ToolStep.capture({ getAll: () => enabled }, scope)
    context.toolStep = filtered
    assemblyToolSteps.set(context, { original, filtered })
  })

  const filterAssembled = (agent, id, assembled, context) => {
    if (!rt.isBotSession(id) || assembled === undefined || assembled === null) return assembled
    const { hidden, held, isRelay, dropTool } = makeDropTool(id)
    const dropSection = section => !evaluatePromptSection(rt, id, section?.name, {
      agent,
      held,
      isRelay,
      requireScoped: true,
      hiddenSessionTools: hidden,
    })
    const dropContext = contextEntry => HIDDEN_CONTEXTS.has(contextEntry?.name)
    const filterTools = Array.isArray(assembled.tools) && assembled.tools.some(dropTool)
    const nextTools = filterTools ? assembled.tools.filter(tool => !dropTool(tool)) : assembled.tools
    const filterSections = Array.isArray(assembled.sections) && assembled.sections.some(dropSection)
    let nextSections = filterSections ? assembled.sections.filter(section => !dropSection(section)) : assembled.sections
    const filterContexts = Array.isArray(assembled.contexts) && assembled.contexts.some(dropContext)
    const nextContexts = filterContexts ? assembled.contexts.filter(contextEntry => !dropContext(contextEntry)) : assembled.contexts

    let availabilityChanged = false
    if (!isRelay && Array.isArray(nextSections)) {
      const seen = recordHistoricalToolsFromSession(id, agent?.session)
      const activeTools = Array.isArray(nextTools)
        ? nextTools
        : (Array.isArray(context?.toolStep?.declarations)
          ? context.toolStep.declarations
          : (() => {
              try { return agent?.ctx?.tools?.getAll?.(agent) ?? [] } catch { return [] }
            })()).filter(tool => !dropTool(tool))
      const activeNames = new Set(activeTools.map(tool => tool?.name).filter(name => typeof name === 'string' && name !== ''))
      const revoked = [...seen]
        .filter(name => !activeNames.has(name) && name !== 'run_code' && !hidden.has(name))
        .sort()
        .slice(0, 24)
      for (const name of activeNames) seen.add(name)
      if (revoked.length > 0) {
        const lines = [
          '## Tool availability',
          'Only call tools present in your active tool declarations for this turn. Never attempt to call undeclared, revoked, or unapproved tools; if a task requires an unavailable tool, explain what is unavailable in plain text.',
          `Tools used or listed earlier in this conversation that are no longer available: ${revoked.join(', ')}. Do not call them.`,
        ]
        const entry = { name: 'bot-tool-availability', order: 10325, interpolate: false, text: lines.join('\n') }
        const withoutPrev = nextSections.filter(section => section?.name !== 'bot-tool-availability')
        let insertAt = withoutPrev.length
        for (let i = 0; i < withoutPrev.length; i += 1) {
          const secOrder = withoutPrev[i]?.order
          if (typeof secOrder === 'number' && secOrder > 10325) {
            insertAt = i
            break
          }
        }
        withoutPrev.splice(insertAt, 0, entry)
        nextSections = withoutPrev
        availabilityChanged = true
      }
    }

    if (!filterTools && !filterSections && !filterContexts && !availabilityChanged) return assembled
    return {
      ...assembled,
      ...filterTools ? { tools: nextTools } : {},
      ...(filterSections || availabilityChanged) ? { sections: nextSections } : {},
      ...filterContexts ? { contexts: nextContexts } : {},
    }
  }

  ctx.on('system-prompt/assemble', async function scopeTeamTools(_assembly, context, next) {
    flushPendingToolMasks()
    const agent = context?.agent
    if (agent === undefined) return next()
    const id = agent.session?.id ?? agent.id
    try {
      await rt.load()
      flushPendingToolMasks()
      if (!scoped.has(id)) await rt.syncBotSkillsScope?.(agent, { awaitReady: true })
      hideBotUnusedTools(agent)
    } catch (error) {
      rt.warn('ds-bot: scoping the tools of %s failed: %s', id, error)
    }
    let assembled = await next()
    const held = scoped.get(id)
    if (held?.unlisted !== undefined && held.unlisted.size > 0) {
      if (!Array.isArray(assembled?.tools)) {
        held.unlisted.clear()
      } else {
        const pending = [...held.unlisted]
        held.unlisted.clear()
        const schemas = toolSchemasOf(ctx, agent)
        if (!(assembled.tools.length === 1 && assembled.tools[0].name === 'run_code') && schemas !== undefined) {
          try {
            const wanted = new Set(pending)
            const current = new Map(schemas.filter(schema => wanted.has(schema.name)).map(schema => [schema.name, schema]))
            let changed = false
            const tools = assembled.tools.map((tool) => {
              const schema = current.get(tool.name)
              if (schema === undefined) return tool
              changed = true
              return schema
            })
            const present = new Set(assembled.tools.map(tool => tool.name))
            for (const name of pending) {
              if (present.has(name) || !current.has(name)) continue
              changed = true
              tools.push(current.get(name))
            }
            if (changed) assembled = { ...assembled, tools }
          } catch (error) {
            rt.warn('ds-bot: listing the scoped tools of %s failed: %s', id, error)
          }
        }
      }
    }
    const filtered = filterAssembled(agent, id, assembled, context)
    if (!rt.isBotSession(id) || rt.contextRuntime?.isLocal?.(agent?.session ?? id) === true) return filtered
    return systemPromptPinner.stabilize(agent, id, filtered)
  })

  const plainSchemas = new WeakMap()
  const resolvedSchemas = new WeakMap()
  // DSH appends prompt deltas. Do not resend superseded skill names or an
  // old native catalog. Keep the session log and other section indices intact.
  function projectSkillHistory(id, messages) {
    if (!Array.isArray(messages)) return messages
    let projected
    let seen = false
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.source?.kind === 'skill-catalog') {
        projected ??= messages.slice()
        projected.splice(i, 1)
        continue
      }
      if (message.source?.kind !== 'system-prompt') continue
      const section = message.source.sections?.find(s => s.name === 'bot-skills')
      if (!section) continue
      const keep = !seen && evaluatePromptSection(rt, id, 'bot-skills')
      seen = true
      if (keep || !message.content[section.contentIndex]?.text) continue
      const content = message.content.slice()
      content[section.contentIndex] = { type: 'text', text: '' }
      projected ??= messages.slice()
      projected[i] = { ...message, content }
    }
    return projected ?? messages
  }
  ctx.on('llm/stream', function plainConnectorSchemas(options, next) {
    if (!rt.isBotSession(options.sessionId) && !isRoomRelaySession(options.sessionId)) return next()
    flushPendingToolMasks()
    if (rt.isCacheAffinityRewritten?.(options)) return next()
    const messages = projectSkillHistory(options.sessionId, options.messages)
    if (messages !== options.messages) return ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, messages }))
    if (!Array.isArray(options.tools)) return next()
    // A connector can be switched off after the Agent captured its tools.
    const held = scoped.get(options.sessionId)
    const isRelay = isRoomRelaySession(options.sessionId)
    const enabled = options.tools.filter(tool => evaluateTool(rt, options.sessionId, tool?.name, {
      toolDef: tool,
      held,
      isRelay,
      requireScoped: true,
      honorTaskPrefixSchema: true,
    }).allow)
    let changed = enabled.length !== options.tools.length
    const tools = enabled.map((tool) => {
      if (tool === null || typeof tool !== 'object' || tool.parameters === null || typeof tool.parameters !== 'object') return tool
      const connector = tool.name?.startsWith('mcp__') === true
      const cache = connector ? plainSchemas : resolvedSchemas
      let entry = cache.get(tool.parameters)
      if (entry === undefined) {
        const plain = connector ? plainToolSchema(tool.parameters) : inlineToolSchemaRefs(tool.parameters)
        const same = plain === tool.parameters || (connector && JSON.stringify(plain) === JSON.stringify(tool.parameters))
        entry = { plain: same ? tool.parameters : plain, same }
        cache.set(tool.parameters, entry)
        cache.set(entry.plain, { plain: entry.plain, same: true })
      }
      if (entry.same) return tool
      changed = true
      return { ...tool, parameters: entry.plain }
    })
    return changed ? ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, tools })) : next()
  })

  let goals = null
  const attachGoals = (sub) => {
    const own = sub.goals
    goals = own
    sub.effect(() => () => { if (goals === own) goals = null }, 'ds-bot: goal service')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['goals'], attachGoals)
  else if (ctx.get?.('goals') !== undefined) attachGoals({ goals: ctx.get('goals'), effect: (execute, label) => ctx.effect(execute, label) })
  const blockGoal = async (sessionId) => {
    const service = goals
    if (service === null) return
    try {
      const agent = await rt.resolveAgent(sessionId)
      const goal = service.get(agent)
      if (goal?.phase !== 'active') return
      service.block(agent, { id: goal.id, revision: goal.revision }, { code: 'not-supported', message: GOAL_REFUSAL })
    } catch (error) {
      rt.warn('ds-bot: blocking the goal in %s failed: %s', sessionId, error)
    }
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call') {
      const id = session?.id
      if (id !== undefined && typeof event.data?.name === 'string' && event.data.name !== '' && rt.isBotSession(id)) {
        const seen = recordHistoricalToolsFromSession(id, session)
        seen.add(event.data.name)
      }
      return
    }
    if (event.type === 'request/header') {
      const id = session?.id
      const headerTools = event.data?.header?.tools
      if (id !== undefined && Array.isArray(headerTools) && rt.isBotSession(id)) {
        const seen = recordHistoricalToolsFromSession(id, session)
        for (const item of headerTools) addToolName(seen, item)
      }
      return
    }
    if (event.type === 'turn/start') {
      const id = session?.id
      if (id !== undefined) {
        const past = rt.pastOwners?.get(id)
        if (rt.roomOf(id) !== undefined || (past !== undefined && past.botId === undefined && past.roomId !== undefined)) {
          liveRoomPartTurns.add(id)
        }
      }
      return
    }
    if (event.type === 'turn/end') {
      const id = session?.id
      if (id !== undefined) {
        liveRoomPartTurns.delete(id)
        calledInPosts.delete(id)
        keptUp.delete(id)
        if (scoped.get(id)?.relay === true && !isCurrentRoomSession(id)) unscope(id)
      }
      return
    }
    if (event.type !== 'goal/change' || event.data?.goal?.phase !== 'active') return
    const id = session?.id
    if (!rt.isBotSession(id) && rt.roomOf(id) === undefined) return
    setTimeout(() => void blockGoal(id), 0)
  })
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id ?? agent?.session?.id
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string') {
      systemPromptPinner.forget(sessionId)
      historicalToolsBySession.delete(sessionId)
    }
    if (typeof id === 'string' && id !== sessionId) {
      systemPromptPinner.forget(id)
      historicalToolsBySession.delete(id)
    }
    if (id === undefined) return
    liveRoomPartTurns.delete(id)
    if (scoped.get(id)?.agent === agent) unscope(id)
    calledInPosts.delete(id)
    keptUp.delete(id)
  })
  rt.onSessionReleased?.((id) => {
    if (typeof id === 'string') {
      systemPromptPinner.forget(id)
      historicalToolsBySession.delete(id)
    }
    liveRoomPartTurns.delete(id)
    unscope(id)
    calledInPosts.delete(id)
    keptUp.delete(id)
  })

  // Only Bot-initiated persistent changes require this extra local decision.
  // Keep MCP credentials, commands and skill bodies out of approval evidence.
  const capabilityFields = {
    save_capability: ['name', 'kind', 'description', 'transport', 'command', 'args', 'env', 'url', 'headers', 'content'],
    delete_capability: ['name'],
    attach_capability: ['name', 'bot'],
    detach_capability: ['name', 'bot'],
  }
  const confirmCapabilityChange = async (tool, args, exec, caller) => {
    if (Object.keys(args).some(key => !capabilityFields[tool].includes(key))) return 'Unexpected capability arguments. Nothing changed.'
    const { name, kind } = args
    if (typeof name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(name)) return 'Invalid capability name.'
    const target = args.bot ? rt.findBot(args.bot) : caller
    if (!target) return 'Unknown target Bot.'
    if (target.id !== caller.id && !rt.isMain(caller.id)) return 'Only a Main Bot can change another Bot’s capabilities.'
    const who = sanitizeInlineText(target.name)
    const previous = rt.own(state.capabilities.items, name)
    let en, zh
    if (tool === 'save_capability') {
      if (!['mcp', 'skill'].includes(kind)) return 'Invalid capability type.'
      const type = kind === 'mcp' ? (args.transport === 'streamable-http' ? 'MCP (HTTP)' : 'MCP (stdio)') : kind
      en = `${previous ? 'Update' : 'Create'} shared ${type} “${name}”? This affects all Bots using it.`
      zh = `是否${previous ? '更新' : '创建'}共享${kind === 'skill' ? '技能' : type}“${name}”？此操作会影响所有使用它的 Bot。`
    } else if (tool === 'delete_capability') {
      en = `Delete “${name}” and remove it from all Bots?`
      zh = `是否删除“${name}”并从所有 Bot 中移除？`
    } else if (tool === 'attach_capability') {
      en = `Attach “${name}” to ${who}?`
      zh = `是否为 ${who} 挂载“${name}”？`
    } else {
      en = `Detach “${name}” from ${who}?`
      zh = `是否从 ${who} 移除“${name}”？`
    }
    if (exec.signal?.aborted) return 'Cancelled. Nothing changed.'
    const preSessionId = exec.agent?.id
    const preExt = typeof preSessionId === 'string' ? rt.externalOwners?.get?.(preSessionId) : undefined
    const preExtEpoch = preExt?.sessionEpoch ?? 0
    const preExtRoot = preExt?.rootWorkId
    const preLease = rt.teamWriteLease?.()
    let outcome
    try {
      outcome = await rt.requestActionApproval?.({
        agent: exec.agent, toolName: tool, callId: exec.callId, signal: exec.signal,
        reason: en, displayReason: { en, zh }, localHumanOnly: true,
      }, { kind: 'capability', tool, localHumanOnly: true, summary: en }, { forceLocal: true })
    } catch { outcome = 'unavailable' }
    if (exec.signal?.aborted || outcome === 'cancelled') return 'Cancelled. Nothing changed.'
    if (outcome !== 'allowed-once') {
      const reason = outcome === 'rejected' ? 'The user rejected this change.' : 'User confirmation is unavailable.'
      return `${reason} Nothing changed. The user can manage capabilities in Settings → Tools → Capabilities or the Bot’s settings.`
    }
    if (preExt !== undefined) {
      const liveExt = rt.externalOwners?.get?.(preSessionId)
      if (!liveExt || liveExt.threadId !== preExt.threadId || liveExt.rootWorkId !== preExtRoot || (liveExt.sessionEpoch ?? 0) !== preExtEpoch) {
        return 'The external session rotated during approval. Nothing changed.'
      }
      if (preExtRoot && hasCoordDb() && rt.coordDb.isExternalRootStoppingOrTerminal?.(preExtRoot) === true) {
        return 'This external run is stopping or finished. Nothing changed.'
      }
    }
    if (preLease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
      try {
        rt.assertTeamWriteLease(preLease, 'capability-change')
      } catch {
        return 'The host write lease changed during approval. Nothing changed.'
      }
    }
    if (rt.botOf(caller.id) !== caller || (args.bot && rt.findBot(args.bot) !== target) || rt.own(state.capabilities.items, name) !== previous) {
      return 'The Bot or capability changed during approval. Nothing changed.'
    }
  }

  rt.teamTools.push(defineTool({
    name: 'list_capabilities',
    description: 'List shared MCP servers and skills attached to Bots, plus read-only DSH host metadata (installed plugins, assignable DSH tools, global MCP servers, global skills, their canonical dshAccess.selected IDs, and their effective status for you).',
    parameters: {},
    output,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use list_capabilities.'
      const items = rt.capabilityLibraryView()
      let sharedSection
      if (items.length === 0) {
        sharedSection = 'No shared capabilities are saved yet.'
      } else {
        const statuses = rt.capabilityStatusesView()[bot.id] ?? {}
        const pendingGrants = rt.extensionGrantSummary?.(bot.id)?.pending ?? []
        const pendingCaps = new Set(pendingGrants.map(entry => entry.capability).filter(Boolean))
        const lines = items.map((item) => {
          const id = sharedCapabilityId(item.kind, item.name)
          const extra = item.kind === 'mcp' && item.transport === 'stdio' ? `; ${item.approved ? 'allowed' : 'needs user approval'}` : ''
          const itemStatus = statuses[item.name]
          const st = itemStatus ? ` (${itemStatus.state}${itemStatus.error ? `: ${itemStatus.error}` : ''})` : ''
          const memberPending = pendingCaps.has(item.name) ? '; pending member authorization' : ''
          const status = bot.capabilities?.includes(item.name) ? `; attached to you${st}` : ''
          const poolOk = isChiefBot(rt, bot.id)
            && (typeof rt.isSharedCapabilityPoolAdmitted === 'function'
              ? rt.isSharedCapabilityPoolAdmitted(item.name)?.admitted === true
              : (!item.disabled && (item.kind !== 'mcp' || item.transport === 'streamable-http' || item.approved === true)))
          const poolTag = poolOk ? '; in team-enabled pool' : ''
          const builtin = item.builtin ? '; built in' : ''
          return `- ${item.name} (${item.kind})${id ? ` [${id}]` : ''}${item.description ? ` — ${item.description}` : ''}${extra}${builtin}${poolTag}${status}${memberPending}`
        })
        sharedSection = ['Shared capabilities:', ...lines].join('\n')
      }
      const dsh = await inspectBotDshCapabilities(rt, bot.id).catch(() => undefined)
      if (!dsh) return sharedSection
      const accessParts = [
        `mode=${dsh.dshAccess.mode}`,
        `global skills=${dsh.dshAccess.skills ? 'on' : 'off'}`,
      ]
      const sanitizeList = list => list.map(item => sanitizeInlineText(item) ?? '').filter(Boolean)
      const denyList = sanitizeList(dsh.dshAccess.deny)
      const allowList = sanitizeList(dsh.dshAccess.allow)
      const policyExtras = []
      if (denyList.length > 0) policyExtras.push(`deny=${denyList.join(', ')}`)
      if (allowList.length > 0) policyExtras.push(`allow=${allowList.join(', ')}`)
      const selectedList = Array.isArray(dsh.dshAccess.selected) ? sanitizeList(dsh.dshAccess.selected) : undefined
      if (selectedList !== undefined) {
        policyExtras.push(`selected=${selectedList.length > 0 ? selectedList.join(', ') : '(none)'} (individual only)`)
      }
      const teamIds = sanitizeList(dsh.globalToolIds ?? [])
      policyExtras.push(`team allowlist=${teamIds.join(', ') || '(none)'} (see effective tool status below)`)
      const accessLine = `Access policy: ${accessParts.join(', ')}${policyExtras.length > 0 ? `; ${policyExtras.join('; ')}` : ''}`

      const pluginEntries = dsh.pluginInventory?.entries ?? []
      const pluginLines = pluginEntries.length > 0
        ? pluginEntries.map((entry) => {
          const rawLabel = entry.label ?? entry.name ?? entry.entryId ?? entry.moduleName
          const rawId = entry.entryId ?? entry.moduleName
          const label = sanitizeInlineText(rawLabel) ?? 'unknown'
          const id = sanitizeInlineText(rawId)
          const status = sanitizeInlineText(entry.status)
          const idSuffix = id && id !== label ? ` (${id})` : ''
          const statusSuffix = status ? ` (${status})` : ''
          return `- ${label}${idSuffix} — ${entry.enabled ? 'enabled' : 'disabled'}${statusSuffix}`
        })
        : [dsh.pluginInventory?.available ? '- (none)' : '- (unavailable)']

      const dshToolEntries = Array.isArray(dsh.dshTools) ? dsh.dshTools : []
      const dshToolLines = dshToolEntries.length > 0
        ? dshToolEntries.map((tool) => {
          const name = sanitizeInlineText(tool.name) ?? 'unknown'
          const id = sanitizeInlineText(tool.id)
          const blockedReason = sanitizeInlineText(tool.blockedReason)
          const desc = sanitizeInlineText(tool.description, 160)
          const status = tool.enabled ? 'enabled' : `disabled${blockedReason ? ` (${blockedReason})` : ''}`
          return `- ${name} — ${status}${id ? ` [${id}]` : ''}${desc ? ` — ${desc}` : ''}`
        })
        : ['- (none)']

      const mcpTools = (dsh.equipment?.tools ?? []).filter(t => t.source === 'dsh' && t.kind === 'mcp')
      const mcpLines = mcpTools.length > 0
        ? mcpTools.map((tool) => {
          const name = sanitizeInlineText(tool.name) ?? 'unknown'
          const id = sanitizeInlineText(`dsh:mcp:${tool.name}`)
          return `- ${name} — ${tool.enabled ? 'enabled' : 'disabled'}${id ? ` [${id}]` : ''}`
        })
        : ['- (none)']

      const dshSkillEntries = (dsh.equipment?.skills ?? []).filter(s => s.source === 'dsh')
      const skillLines = dshSkillEntries.length > 0
        ? dshSkillEntries.map((skill) => {
          const name = sanitizeInlineText(skill.name) ?? 'unknown'
          const blockedReason = sanitizeInlineText(skill.blockedReason)
          const id = sanitizeInlineText(`dsh:skill:${skill.name}`)
          return `- ${name} — ${skill.effective ? 'active' : `disabled${blockedReason ? ` (${blockedReason})` : ''}`}${id ? ` [${id}]` : ''}`
        })
        : ['- (none)']

      const dshSection = [
        'DSH host:',
        accessLine,
        'DSH plugins:',
        ...pluginLines,
        'DSH tools:',
        ...dshToolLines,
        'DSH MCP servers:',
        ...mcpLines,
        'DSH global skills:',
        ...skillLines,
        isChiefBot(rt, bot.id)
          ? 'As Chief, you already have default access to all team-enabled, non-blocked capabilities above (heavy execution, shell, and browser/device tools remain blocked). Use update_bot or attach_capability to assign admitted capabilities directly to ordinary Bots with zero approval cards. Disabled items, unapproved local stdio MCPs, save_capability MCP definitions, delete_capability, and secrets.grant still require user approval in Settings → Tools → Capabilities or via local confirmation card.'
          : 'To request DSH tools, skills, or MCP servers, call propose_bot_config with changes.dshAccess.selected using the [dsh:...] IDs above (keep existing selected IDs you want to retain, in a separate call from workDir, extraDirs, permission, or secrets). To request shared capabilities (including unapproved or pending shared MCPs or skills), pass their [shared:...] IDs to propose_bot_config or call attach_capability — one desktop approval card handles approval, mounting, and member authorization together. In your own chat, call propose_bot_config directly to show an inline approval card instead of only asking in text (or attach_capability / save_capability for shared capabilities).',
      ].join('\n')
      return `${sharedSection}\n\n${dshSection}`
    },
  }))
  const saveAllowedFields = new Set([...capabilityFields.save_capability, 'attach', 'bot', 'reason'])
  const attachAllowedFields = new Set([...capabilityFields.attach_capability, 'reason'])

  rt.teamTools.push(defineTool({
    name: 'save_capability',
    description: 'Create or update a shared MCP server or skill through a single desktop approval card. Pass attach: true to approve, mount, and authorize it for yourself in the same card.',
    parameters: {
      name: { type: 'string', required: true, description: 'Lowercase letters, digits, and single hyphens, up to 32 characters; "github" is reserved' },
      kind: { type: 'string', required: true, enum: ['mcp', 'skill'] },
      description: { type: 'string', description: 'What this capability provides' },
      transport: { type: 'string', enum: ['stdio', 'streamable-http'], description: 'How to reach an MCP server: a local command or an HTTP URL' },
      command: { type: 'string', description: 'Program that starts a local MCP server' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle instead of a raw key' },
      env: { type: 'object', additionalProperties: true, description: 'Environment variables for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value' },
      url: { type: 'string', description: 'MCP server URL; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle in the path or query to insert a secret, URL-encoded. Prefer headers for keys' },
      headers: { type: 'object', additionalProperties: true, description: 'HTTP headers; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value' },
      content: { type: 'string', description: 'Skill instructions' },
      attach: { type: 'boolean', description: 'Set true to attach, mount, and authorize this capability in the same approval card' },
      bot: { type: 'string', description: 'Optional target Bot when attach is true; only a Main Bot may attach to another Bot' },
      reason: { type: 'string', description: 'Short explanation shown on the approval card' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      if (!isPlainObject(args) || Object.keys(args).some(key => !saveAllowedFields.has(key))) {
        return 'Unexpected capability arguments. Nothing changed.'
      }
      const scope = resolveProposalScope(exec, 'save_capability')
      if (scope.error) return scope.error
      const { sessionId, self, caller, extOwner, taskOwner } = scope
      args = structuredClone(args)
      if (typeof args.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(args.name)) return 'Invalid capability name.'
      if (!['mcp', 'skill'].includes(args.kind)) return 'Invalid capability type.'
      if (args.attach !== undefined && typeof args.attach !== 'boolean') return 'attach must be true or false.'
      const target = args.bot ? (rt.findBot(args.bot) ?? rt.botOf(args.bot)) : caller
      if (!target) return 'Unknown target Bot.'
      if (target.id !== caller.id && !rt.isMain(self)) return 'Only a Main Bot can change another Bot’s capabilities.'
      const saveBody = {}
      for (const field of capabilityFields.save_capability) {
        if (Object.hasOwn(args, field) && args[field] !== undefined) saveBody[field] = args[field]
      }
      const bridge = buildExternalProposalBridge(exec, caller, target, sessionId, extOwner)
      if (bridge.error) return bridge.error
      const { externalMeta, ensureExternalConfigWait } = bridge
      const previous = rt.own(state.capabilities?.items, args.name)
      const saveId = sharedSaveId(args.kind, args.name)
      if (!saveId) return 'Invalid capability name.'
      const reason = String(args.reason ?? '').trim().slice(0, CONFIG_PROPOSAL_REASON_MAX)
        || `${previous ? 'Update' : 'Create'} shared ${args.kind} “${args.name}”${args.attach ? ` and attach to ${sanitizeInlineText(target.name)}` : ''}.`
      const ownerBotId = taskOwner?.botId !== undefined && rt.botOf(taskOwner.botId) !== undefined ? taskOwner.botId : caller.id
      const result = await proposeAccessApproval(rt, {
        target,
        requestedBy: caller.id,
        sessionId,
        callId: exec.callId,
        reason,
        requested: [],
        saveItems: [{
          capability: saveId,
          name: args.name,
          sharedKind: args.kind,
          body: saveBody,
          attach: args.attach === true,
          mode: 'always',
          requestedBy: caller.id,
        }],
        ownerBotId,
        ...(taskOwner !== undefined ? { taskId: taskOwner.taskId } : {}),
        ...(externalMeta !== undefined ? { callDelta: { externalMeta }, onCreate: created => ensureExternalConfigWait(created.id, created.createdAt) } : {}),
        isMain: rt.isMain(caller.id) === true,
      })
      if (!result.ok) return result.message
      if (externalMeta !== undefined && result.proposal?.id) {
        ensureExternalConfigWait(result.proposal.id, result.proposal.createdAt ?? Date.now())
      }
      yieldTurn(exec, 'waiting_config_approval')
      return result.message
    },
  }))
  rt.teamTools.push(defineTool({
    name: 'delete_capability',
    description: 'Remove a shared capability and detach it from every Bot.',
    parameters: { name: { type: 'string', required: true } },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const caller = rt.botOf(self)
      if (!caller) return 'Only Bots on the team can use delete_capability.'
      args = structuredClone(args)
      const gate = await confirmCapabilityChange('delete_capability', args, exec, caller)
      if (gate !== undefined) return gate
      try {
        await rt.capabilityDelete(args.name, { botId: self })
        return `Deleted ${args.name}; it was removed from every Bot. The change applies from their next message.`
      } catch (error) { return error.message }
    },
  }))
  rt.teamTools.push(defineTool({
    name: 'attach_capability',
    description: 'Request and attach a shared capability (approving local stdio MCPs, mounting, and granting tools in one desktop approval card). Leave out bot to attach to yourself; only a Main Bot may change another Bot.',
    parameters: {
      name: { type: 'string', required: true, description: 'Capability name from list_capabilities' },
      bot: { type: 'string', description: 'Optional Bot name; only a Main Bot may change another Bot' },
      reason: { type: 'string', description: 'Short explanation shown on the approval card' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      if (!isPlainObject(args) || Object.keys(args).some(key => !attachAllowedFields.has(key))) {
        return 'Unexpected capability arguments. Nothing changed.'
      }
      const scope = resolveProposalScope(exec, 'attach_capability')
      if (scope.error) return scope.error
      const { sessionId, self, caller, extOwner, taskOwner } = scope
      args = structuredClone(args)
      if (typeof args.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(args.name)) return 'Invalid capability name.'
      const target = args.bot ? (rt.findBot(args.bot) ?? rt.botOf(args.bot)) : caller
      if (!target) return 'Unknown target Bot.'
      const isChiefActor = isAuthorizedChiefCall(exec, self)
      if (target.id !== caller.id && !isChiefActor) return 'Only a Main Bot can change another Bot’s capabilities.'
      if (isChiefActor && target.id === caller.id) return CHIEF_SELF_CAP_REFUSAL
      const item = rt.capabilityLibraryView().find(entry => entry.name === args.name)
      if (!item) return `No capability named ${args.name}.`
      const capId = sharedCapabilityId(item.kind, item.name)
      if (!capId) return 'Invalid capability name.'
      if (isChiefActor && target.id !== caller.id && !extOwner) {
        const check = rt.isSharedCapabilityPoolAdmitted?.(item.name)
        if (check?.admitted === true) {
          try {
            const provisioned = await rt.directProvisionCapabilities(target.id, [item.name], { actorId: self, sessionId })
            await recordProvisionAudit({
              actorId: self,
              targetBotId: target.id,
              tool: 'attach_capability',
              changes: { capabilities: [item.name] },
              summary: `Chief attached "${item.name}" to ${target.name} from team-enabled pool`,
            })
            return provisioned.attached.length > 0
              ? `Attached ${item.name} to ${target.name} directly from the team-enabled pool (no approval card required).`
              : `${item.name} is already attached to ${target.name}.`
          } catch (error) {
            return `Could not attach ${item.name} to ${target.name}: ${error.message}`
          }
        }
      }
      if (!isChiefActor && target.id === caller.id && !extOwner && !taskOwner
        && rt.groupOwners.get(sessionId) === undefined && target.permission !== 'read-only') {
        const check = rt.isSharedCapabilityPoolAdmitted?.(item.name)
        if (check?.admitted === true) {
          const decision = await runChiefDmScopeReview(exec, {
            owner: { botId: caller.id, sessionId, ownerSessionId: sessionId },
            evidence: { kind: 'capability', capabilities: [item.name] },
          })
          if (decision) {
            try {
              const provisioned = await rt.directProvisionCapabilities(target.id, [item.name], { actorId: decision.chiefId, sessionId })
              await recordProvisionAudit({
                actorId: decision.chiefId,
                targetBotId: target.id,
                tool: 'attach_capability',
                reasonCode: 'chief-dm-approved',
                changes: { capabilities: [item.name] },
                summary: `Chief verified DM authorization and attached "${item.name}" to ${target.name}`,
              })
              return provisioned.attached.length > 0
                ? `Chief verified your authorization and attached ${item.name} to ${target.name} (no approval card required).`
                : `${item.name} is already attached to ${target.name}.`
            } catch { /* fall through to manual confirmation card */ }
          }
        }
      }
      const bridge = buildExternalProposalBridge(exec, caller, target, sessionId, extOwner)
      if (bridge.error) return bridge.error
      const { externalMeta, ensureExternalConfigWait } = bridge
      const reason = String(args.reason ?? '').trim().slice(0, CONFIG_PROPOSAL_REASON_MAX)
        || `Enable shared ${item.kind} “${item.name}” for ${sanitizeInlineText(target.name)}.`
      const ownerBotId = taskOwner?.botId !== undefined && rt.botOf(taskOwner.botId) !== undefined ? taskOwner.botId : caller.id
      const result = await proposeAccessApproval(rt, {
        target,
        requestedBy: caller.id,
        sessionId,
        callId: exec.callId,
        reason,
        requested: [capId],
        ownerBotId,
        ...(taskOwner !== undefined ? { taskId: taskOwner.taskId } : {}),
        ...(externalMeta !== undefined ? { callDelta: { externalMeta }, onCreate: created => ensureExternalConfigWait(created.id, created.createdAt) } : {}),
        isMain: rt.isMain(caller.id) === true,
      })
      if (!result.ok) return result.message
      if (externalMeta !== undefined && result.proposal?.id) {
        ensureExternalConfigWait(result.proposal.id, result.proposal.createdAt ?? Date.now())
      }
      yieldTurn(exec, 'waiting_config_approval')
      return result.message
    },
  }))
  rt.teamTools.push(defineTool({
    name: 'detach_capability',
    description: 'Detach a shared capability from yourself, or from another Bot if you are a Main Bot.',
    parameters: {
      name: { type: 'string', required: true, description: 'Capability name from list_capabilities' },
      bot: { type: 'string', description: 'Optional Bot name; only a Main Bot may change another Bot' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const caller = rt.botOf(self)
      if (!caller) return 'Only Bots on the team can use detach_capability.'
      args = structuredClone(args)
      const gate = await confirmCapabilityChange('detach_capability', args, exec, caller)
      if (gate !== undefined) return gate
      try {
        const result = await rt.changeCapabilityAttachment('detach', args, self)
        const whom = args.bot ? `from ${result.bot}` : 'from yourself'
        if (result.changed !== true) return `${args.name} was not attached to ${result.bot}; nothing changed.`
        return `Detached ${args.name} ${whom}. Changes apply from ${result.bot}'s next message.`
      } catch (error) { return error.message }
    },
  }))

  const hiddenToolsFor = id => new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])
  const scopedToolsOf = (id) => {
    const held = scoped.get(id)
    if (held?.added === undefined || held.added.size === 0) return []
    const hidden = hiddenToolsFor(id)
    const catalog = new Map(rt.teamTools.map(def => [def.name, def]))
    const projected = []
    for (const name of held.added) {
      if (hidden.has(name)) continue
      if (!evaluateTool(rt, id, name, {
        held,
        isRelay: held.relay === true,
        requireScoped: true,
        honorTaskPrefixSchema: true,
        hiddenSessionTools: hidden,
      }).allow) continue
      const schema = projectToolSchemaEntry(catalog.get(name))
      if (schema !== undefined) projected.push(schema)
    }
    return projected
  }
  Object.assign(rt, {
    pickRoom,
    hideBotUnusedTools,
    syncScopedTools,
    syncScopedSession,
    hiddenTeamToolsFor,
    hiddenSessionTools,
    hiddenToolsFor,
    scopedToolsOf,
    addTeamTool,
    removeTeamTool,
    reapplyToolMasks,
    flushPendingToolMasks,
    resumePausedWork,
    cancelWorkByUser,
  })
}
