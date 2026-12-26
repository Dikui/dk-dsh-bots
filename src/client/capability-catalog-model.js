import { createElement as h, Fragment, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { ChevronDownIcon, ChevronRightIcon, SearchIcon } from './icons.js'
import { SelectMenu, Switch } from './ui/controls.js'
import { normalizeClientDshAccess } from './bot-dsh-access.js'
import { DEFAULT_NEW_BOT_DSH_TOOL_SET } from '../shared/default-dsh-tools.js'

// Shared model helpers and UI primitives for the unified team capability catalogue,
// Bot capability views, and create-Bot draft picker.

const SOURCE_LABELS = { builtin: 'Built-in', custom: 'Custom', dsh: 'DSH' }
const KIND_LABELS = { tool: 'Tool', skill: 'Skill', mcp: 'MCP server', plugin: 'DSH plugin', pack: 'Pack' }
const STATUS_LABELS = { active: 'Active', inactive: 'Inactive', disabled: 'Disabled', blocked: 'Blocked', pending: 'Pending', missing: 'Missing' }

const KIND_PILLS = [
  ['all', 'All'],
  ['tool', 'Tools'],
  ['skill', 'Skills'],
  ['mcp', 'MCP'],
  ['pack', 'Packs'],
]

const CONFLICT_GROUPS = [
  {
    key: 'delegation',
    title: 'Delegation & subagents',
    note: 'Bots coordinate through team delegation instead of spawning host subagents or workflows.',
    exact: new Set(['list_subagent_models', 'send_message', 'interrupt_agent', 'list_agents', 'workflow', 'ralph', 'spawn_teammate', 'wait_agent']),
    prefixes: ['subagent', 'team_task_'],
  },
  {
    key: 'host-im',
    title: 'Host IM',
    note: 'Prevents bypassing team routing to read or send host IM channels directly.',
    exact: new Set(),
    prefixes: ['im_'],
  },
  {
    key: 'persistent-terminals',
    title: 'Persistent terminals',
    note: 'Bots run commands with bash or pwsh instead of persistent host terminals.',
    exact: new Set(['terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_signal', 'terminal_close']),
    prefixes: [],
  },
  {
    key: 'sessions-terminals',
    title: 'Sessions & user terminals',
    note: 'Protects other host conversations, context caches, and your personal terminals.',
    exact: new Set(['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read', 'compress', 'decompress', 'search_context']),
    prefixes: ['timeline_', 'acp_', 'user_terminal_'],
  },
  {
    key: 'questions-goals',
    title: 'Questions & goals',
    note: 'Avoids conflicting with Bot chat prompts and team goal workflows.',
    exact: new Set(['ask_user_question', 'exit_plan_mode', 'create_goal', 'update_goal', 'get_goal']),
    prefixes: [],
  },
]

const OTHER_CONFLICT_GROUP = {
  key: 'other',
  title: 'Other system limits',
  note: 'These host items are managed by DSH or conflict with Bot isolation. They cannot be assigned to Bots.',
}

export function capabilityKindLabel(kind) { return t(KIND_LABELS[kind] ?? kind) }
export function capabilitySourceLabel(source) { return t(SOURCE_LABELS[source] ?? source) }
export function capabilityStatusLabel(status) { return t(STATUS_LABELS[status] ?? status) }

// Built-in capabilities and packs must be attached in catalog mode; the host rejects
// "always" for them. Custom standalone items default to always-on when switched on.
export function sharedAssignmentMode(row) {
  return row?.source === 'builtin' || row?.kind === 'pack' || row?.meta?.catalogOnly === true ? 'catalog' : 'always'
}

function uniqueStrings(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

function globalAllowedDshToolNames(catalogRows) {
  const names = new Set()
  for (const row of Array.isArray(catalogRows) ? catalogRows : []) {
    if (row?.source === 'dsh' && row?.kind === 'tool' && row?.globalAllowed === true && typeof row.name === 'string' && row.name) {
      names.add(row.name)
    }
  }
  return names
}

export function normalizeCapabilityRow(row) {
  const source = row?.source ?? 'custom'
  const kind = row?.kind ?? 'skill'
  const meta = row?.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? row.meta : {}
  const assignedBots = (Array.isArray(row?.assignedBots) ? row.assignedBots : [])
    .filter(bot => bot && typeof bot === 'object' && bot.id !== undefined)
    .map(bot => ({ ...bot, isMain: Boolean(bot.isMain) }))
  const assignedBotIds = uniqueStrings([...(Array.isArray(row?.assignedBotIds) ? row.assignedBotIds : []), ...assignedBots.map(bot => bot.id)])
  const status = row?.status ?? (row?.active === false ? 'inactive' : 'active')
  return {
    ...row,
    id: row?.id ?? `${source}:${kind}:${row?.name ?? ''}`,
    name: row?.name ?? '',
    kind,
    source,
    status,
    readOnly: row?.readOnly === true,
    isolatable: row?.isolatable !== false,
    assignedBots,
    assignedBotIds,
    meta,
    teamDisabled: row?.teamDisabled === true,
    hasGlobalAllowlist: row !== null && typeof row === 'object' && row.kind === 'tool' && ('globalEligible' in row || 'globalAllowed' in row),
    globalAllowed: row?.globalAllowed === true,
    globalEligible: row?.globalEligible === true,
    globalIdentity: typeof row?.globalIdentity === 'string' ? row.globalIdentity : '',
    blockedReasons: uniqueStrings([
      ...(Array.isArray(meta.blockedReasons) ? meta.blockedReasons : []),
      ...(Array.isArray(meta.reasons) ? meta.reasons : []),
      ...(Array.isArray(row?.blockedReasons) ? row.blockedReasons : []),
    ]),
  }
}

function rowSearchText(row) {
  return [
    row.name, row.label, row.description, row.kind, KIND_LABELS[row.kind], row.source, SOURCE_LABELS[row.source],
    row.status, row.teamKind, row.teamName,
    ...(Array.isArray(row.meta?.members) ? row.meta.members : []),
    ...(row.assignedBots ?? []).map(bot => bot.name),
    ...(row.blockedReasons ?? []),
  ].filter(Boolean).join(' ').toLowerCase()
}

/** Filter the unified catalogue locally. Every whitespace-separated search token must match. */
export function filterCapabilityRows(rows, { q = '', source = 'all', status = 'all', kind = 'all', allowlistOnly = false } = {}) {
  const tokens = String(q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  return (rows ?? []).filter(row => {
    if (allowlistOnly === true && row.globalAllowed !== true) return false
    if (source && source !== 'all' && row.source !== source) return false
    if (kind && kind !== 'all' && row.kind !== kind) return false
    if (status && status !== 'all') {
      if (status === 'allowlist' && row.globalAllowed !== true) return false
      if (status === 'active' && row.status !== 'active') return false
      if (status === 'inactive' && !['inactive', 'disabled', 'pending'].includes(row.status)) return false
      if (status === 'blocked' && row.status !== 'blocked' && !row.teamDisabled) return false
      if (!['allowlist', 'active', 'inactive', 'blocked'].includes(status) && row.status !== status) return false
    }
    if (tokens.length > 0) {
      const haystack = rowSearchText(row)
      if (!tokens.every(token => haystack.includes(token))) return false
    }
    return true
  })
}

export function assignedEntryFor(row, botId) {
  return (row?.assignedBots ?? []).find(bot => bot.id === botId)
}

export function isRowDeniedForBot(row, botId) {
  if ((row?.meta?.deniedBotIds ?? []).includes(botId)) return true
  const entry = assignedEntryFor(row, botId)
  return entry?.mode === 'denied' || (Array.isArray(entry?.blockedReasons) && entry.blockedReasons.includes('bot-denied'))
}

export function isRowAssignedToBot(row, botId) {
  if (isRowDeniedForBot(row, botId)) return (row?.assignedBots ?? []).some(bot => bot.id === botId) || (row?.assignedBotIds ?? []).includes(botId)
  const entry = assignedEntryFor(row, botId)
  if (entry) return entry.mode !== 'denied'
  return (row?.assignedBotIds ?? []).includes(botId)
}

export function capabilityModeForBot(row, botId) {
  const entry = assignedEntryFor(row, botId)
  if (entry) return entry.mode === 'denied' ? 'off' : (entry.mode ?? 'always')
  if (isRowDeniedForBot(row, botId)) return 'off'
  return isRowAssignedToBot(row, botId) ? 'always' : 'off'
}

export function isDshRow(row) { return row?.source === 'dsh' }
export function isDshAssignableRow(row) {
  return isDshRow(row) && ['tool', 'skill', 'mcp'].includes(row.kind) && row.meta?.assignable !== false && row.isolatable !== false
}
export function isSharedAssignableRow(row) {
  return Boolean(row) && !isDshRow(row) && ['skill', 'mcp', 'pack'].includes(row.kind) && row.meta?.assignable !== false && row.isolatable !== false
}

export function isHardConflictRow(row) {
  if (!row || typeof row !== 'object') return false
  if (Array.isArray(row.meta?.reasons) && row.meta.reasons.includes('hard-conflict')) return true
  return row.source === 'dsh' && row.kind === 'tool' && row.status === 'disabled' && row.isolatable === false
}

export function isReadOnlyHostPluginRow(row) {
  return row?.source === 'dsh' && row?.kind === 'plugin'
}

export function isSystemHiddenRow(row) {
  return isHardConflictRow(row) || isReadOnlyHostPluginRow(row)
}

export function isWorkspaceDefaultRow(row) {
  return row?.source === 'dsh' && row?.kind === 'tool' && DEFAULT_NEW_BOT_DSH_TOOL_SET.has(row.name)
}

/** Whether a catalog DSH row is covered by an explicit `dshAccess.selected` list. */
export function isDshSelected(selected, rowId) {
  const list = Array.isArray(selected) ? selected : []
  return list.some(id => id === rowId || (String(rowId).startsWith('dsh:mcp:') && String(id).startsWith(`${rowId}:`)))
}

/**
 * Mirror host `matchesToolPattern` so client UI accurately detects exact and
 * wildcard deny patterns (including `*`, `mcp:<server>`, `mcp__<s>__`, and `_` prefixes).
 */
export function matchesClientToolPattern(toolName, pattern) {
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
 * Inspect `dshAccess.deny` for exact and wildcard patterns matching a DSH tool name.
 */
export function dshToolDenyState(access, toolName) {
  const deny = normalizeClientDshAccess(access).deny
  if (typeof toolName !== 'string' || !toolName) {
    return { denied: false, exactDenied: false, wildcardDenied: false, matchingPatterns: [] }
  }
  const matchingPatterns = deny.filter(pattern => matchesClientToolPattern(toolName, pattern))
  const exactDenied = deny.includes(toolName)
  const wildcardDenied = matchingPatterns.some(pattern => pattern !== toolName)
  return { denied: matchingPatterns.length > 0, exactDenied, wildcardDenied, matchingPatterns }
}

/** Whether a DSH row is effectively enabled for a Bot given loaded `dshAccess` (or catalog fallback). */
export function isDshRowEffectiveOn(row, access, botId) {
  if (row?.kind === 'tool') {
    if (access && typeof access === 'object') {
      if (dshToolDenyState(access, row.name).denied) return false
      if (row.globalAllowed === true) return true
      if (Array.isArray(access.selected)) return isDshSelected(access.selected, row.id)
    }
    if (isRowDeniedForBot(row, botId)) return false
    if (row.globalAllowed === true) return true
    return isRowAssignedToBot(row, botId)
  }
  if (Array.isArray(access?.selected)) return isDshSelected(access.selected, row.id)
  return isRowAssignedToBot(row, botId)
}

/**
 * Toggle one DSH host row inside the full `dshAccess` object. The merged object keeps
 * mode/skills/deny/allow untouched unless toggling a tool row: global-allowlisted tools
 * toggle via exact `deny` (never copying into `selected`), while turning on a non-global
 * tool also clears an exact `deny` entry. When `selected` is absent (a legacy Bot), the
 * returned object creates an explicit whitelist from `initialSelected`.
 */
export function toggleDshSelection(access, rowId, on, initialSelected = undefined, options = {}) {
  const base = normalizeClientDshAccess(access)
  const current = Array.isArray(base.selected) ? base.selected : (Array.isArray(initialSelected) ? uniqueStrings(initialSelected) : [])
  const isTool = typeof rowId === 'string' && rowId.startsWith('dsh:tool:')
  const toolName = options?.toolName || (isTool ? rowId.slice('dsh:tool:'.length) : '')
  if (isTool && options?.globalAllowed === true) {
    if (on) {
      const deny = toolName ? base.deny.filter(pattern => pattern !== toolName) : base.deny
      return { ...base, deny, selected: uniqueStrings(current) }
    }
    const deny = toolName ? uniqueStrings([...base.deny, toolName]) : base.deny
    const selected = current.filter(id => id !== rowId)
    return { ...base, deny, selected: uniqueStrings(selected) }
  }
  if (isTool) {
    if (on) {
      const deny = toolName ? base.deny.filter(pattern => pattern !== toolName) : base.deny
      const next = isDshSelected(current, rowId) ? current : [...current, rowId]
      return { ...base, deny, selected: uniqueStrings(next) }
    }
    const next = current.filter(id => id !== rowId)
    return { ...base, selected: uniqueStrings(next) }
  }
  let next
  if (on) {
    next = isDshSelected(current, rowId) ? current : [...current, rowId]
  } else {
    next = current.filter(id => !(id === rowId || (String(rowId).startsWith('dsh:mcp:') && String(id).startsWith(`${rowId}:`))))
  }
  return { ...base, selected: uniqueStrings(next) }
}

/**
 * Whether a DSH tool name is currently denied in `dshAccess.deny` (exact or wildcard).
 */
export function isDshToolDeniedInAccess(access, rowName) {
  return dshToolDenyState(access, rowName).denied
}

/**
 * Add or remove an exact DSH tool name in `dshAccess.deny` while preserving `mode`,
 * `skills`, and `allow`. Blocking also strips `dsh:tool:<name>` from `selected` when
 * present; unblocking never copies the tool into `selected`.
 */
export function toggleDshToolDeny(access, rowName, denied) {
  const base = normalizeClientDshAccess(access)
  const name = typeof rowName === 'string' ? rowName.trim() : ''
  if (!name) return base
  const rowId = `dsh:tool:${name}`
  const deny = denied
    ? uniqueStrings([...base.deny, name])
    : base.deny.filter(entry => entry !== name)
  if (!Array.isArray(base.selected)) return { ...base, deny }
  const selected = denied
    ? base.selected.filter(id => id !== rowId)
    : base.selected
  return { ...base, deny, selected: uniqueStrings(selected) }
}

/**
 * Inspect loaded `dshAccess` for legacy overrides outside team-allowlisted DSH tool denies.
 */
export function detectLegacyDshOverrides(access, catalogRows) {
  const normalized = normalizeClientDshAccess(access)
  const isUnmigrated = !Array.isArray(access?.selected)
  const skillsDisabled = access?.skills === false
  const allowlisted = globalAllowedDshToolNames(catalogRows)
  const extraDenyRules = normalized.deny.filter(entry => !allowlisted.has(entry))
  return {
    hasLegacy: skillsDisabled || extraDenyRules.length > 0,
    isUnmigrated,
    skillsDisabled,
    extraDenyRules,
  }
}

/**
 * Clear legacy DSH overrides while keeping deny entries that target currently global-allowed
 * DSH tools. Preserves unique `selected` strings only when `access.selected` was present.
 */
export function clearLegacyDshOverrides(access, catalogRows) {
  const normalized = normalizeClientDshAccess(access)
  const allowlisted = globalAllowedDshToolNames(catalogRows)
  const next = {
    mode: 'restrict',
    skills: true,
    allow: [],
    deny: normalized.deny.filter(entry => allowlisted.has(entry)),
  }
  if (Array.isArray(access?.selected)) next.selected = normalized.selected
  return next
}

/**
 * A legacy Bot's first switch never pre-selects anything from inherited rows: history and
 * visibility are not approval. The returned list is always empty; the explicit selection
 * starts from only the row the user switched on (or the row removed, if switching off).
 */
export function legacyDshSelectedFromRows(_rows, _botId) {
  return []
}

function conflictGroupKeyFor(name) {
  for (const group of CONFLICT_GROUPS) {
    if (group.exact.has(name) || group.prefixes.some(prefix => name.startsWith(prefix))) {
      return group.key
    }
  }
  return OTHER_CONFLICT_GROUP.key
}

/**
 * Deduplicate, sort, and group hard-conflict host tool names into plain-language categories,
 * omitting empty groups.
 */
export function groupHardConflictTools(toolNames) {
  const sorted = uniqueStrings(toolNames).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const buckets = new Map()
  for (const name of sorted) {
    const key = conflictGroupKeyFor(name)
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(name)
  }
  const out = []
  for (const group of CONFLICT_GROUPS) {
    const tools = buckets.get(group.key)
    if (tools && tools.length > 0) {
      out.push({ key: group.key, title: group.title, note: group.note, tools })
    }
  }
  const other = buckets.get(OTHER_CONFLICT_GROUP.key)
  if (other && other.length > 0) {
    out.push({ key: OTHER_CONFLICT_GROUP.key, title: OTHER_CONFLICT_GROUP.title, note: OTHER_CONFLICT_GROUP.note, tools: other })
  }
  return out
}

export function unwrapDescribe(res) {
  if (res && typeof res === 'object' && Object.hasOwn(res, 'ok')) {
    if (!res.ok) throw new Error(res.error?.message || t('Could not load DSH access summary.'))
    return res.value
  }
  return res
}

export function sharedRosterItem(roster, row) {
  // DSH rows are host rows, never team-library items. In particular a DSH MCP
  // server may share its name with a custom stdio MCP entry; it must not borrow
  // that entry's transport/approval state or expose its approval button.
  if (!row || row.source === 'dsh') return null
  return (roster?.capabilities ?? []).find(item => item?.name === row.name && item?.kind === row.kind) ?? null
}

/** Load the read-only team catalogue from the host; search and filters stay client-side. */
export function useTeamCatalog(actions, revision) {
  const loader = actions?.listTeamCapabilities
  const [state, setState] = useState({ error: '', data: null })
  const [tick, setTick] = useState(0)
  useEffect(function loadTeamCatalog() {
    if (typeof loader !== 'function') return undefined
    let cancelled = false
    const request = { loader, revision, tick }
    Promise.resolve()
      .then(() => loader())
      .then(value => {
        if (cancelled) return
        const items = Array.isArray(value?.rows) ? value.rows : Array.isArray(value?.items) ? value.items : Array.isArray(value) ? value : null
        if (!items) throw new Error(t('Invalid team capability response.'))
        const bots = Array.isArray(value?.bots) ? value.bots.filter(bot => bot && typeof bot === 'object') : []
        setState({
          ...request,
          error: '',
          data: {
            ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}),
            items,
            total: typeof value?.total === 'number' ? value.total : items.length,
            generatedAt: value?.generatedAt,
            bots,
          },
        })
      }).catch(error => {
        if (cancelled) return
        const message = error?.message || String(error)
        const unsupported = message === 'Unknown endpoint list-team-capabilities' && (!error?.code || error.code === 'bot/not-found')
        setState({ ...request, unsupported, error: unsupported ? t('The Bot host does not support individual grants. Reload the plugin or restart DSH, then retry.') : message, data: null })
      })
    return () => { cancelled = true }
  }, [loader, revision, tick])
  const reload = () => setTick(value => value + 1)
  const standalone = typeof loader !== 'function'
  const loading = !standalone && (loader !== state.loader || !Object.is(revision, state.revision) || tick !== state.tick)
  // Keep rows mounted during a background refresh of the same working host.
  const data = standalone || loader !== state.loader ? null : state.data
  const rows = (data?.items ?? []).map(normalizeCapabilityRow)
  return { loading, standalone, unsupported: !loading && !standalone && state.unsupported, error: loading || standalone ? '' : state.error, data, rows, bots: data?.bots ?? [], reload }
}

// A missing action identifies an embedded legacy form. The bundled client always
// supplies the action, so only its actual RPC response can enable a downgrade.
export function useCapabilityMode(actions, revision, bot, protectSelection = false) {
  const catalog = useTeamCatalog(actions, revision)
  const [consent, setConsent] = useState(null)
  const [failure, setFailure] = useState('')
  const [checking, setChecking] = useState(false)
  const protectedAccess = protectSelection || Array.isArray(bot?.dshAccess?.selected)
  const legacy = !protectedAccess && (catalog.standalone || Boolean(catalog.unsupported && consent?.id === bot?.id && consent?.loader === actions?.listTeamCapabilities && consent?.revision === revision))
  const reload = () => { setConsent(null); setFailure(''); catalog.reload() }
  const accept = async () => {
    if (!catalog.unsupported || protectedAccess || checking) return
    setFailure('')
    if (bot) {
      setChecking(true)
      try {
        const current = unwrapDescribe(await actions.describeBot?.(bot.id))?.dshAccess
        if (!current || !['inherit', 'restrict'].includes(current.mode) || current.selected !== undefined) {
          setFailure(t('Cannot safely convert this access policy. Upgrade the Bot host first.'))
          return
        }
      } catch (error) {
        setFailure(error?.message || String(error))
        return
      } finally { setChecking(false) }
    }
    setConsent({ id: bot?.id, loader: actions.listTeamCapabilities, revision })
  }
  return { catalog, legacy, ready: Boolean(catalog.data) && !catalog.loading, protectedAccess, accept, reload, failure, checking }
}

export function CapabilityNotice({ mode, onAccept, disabled = false }) {
  const { catalog, legacy, protectedAccess, accept, reload, failure, checking } = mode
  if (catalog.loading) return h('span', { className: 'bt-set-hint', role: 'status' }, t('Loading…'))
  if (!catalog.error) return null
  return h('div', { className: 'bt-tc' },
    h(CatalogError, { error: catalog.error, onRetry: reload, disabled: checking || disabled }),
    catalog.unsupported && !legacy && !protectedAccess ? h('button', {
      type: 'button', className: 'bt-soft', disabled: checking || disabled, onClick: onAccept ?? accept,
    }, t('Use legacy rules instead of individual grants')) : null,
    h(ErrorLine, { error: protectedAccess && catalog.unsupported ? t('Cannot safely convert this access policy. Upgrade the Bot host first.') : failure }))
}

/**
 * Explicit confirmation shown before the first DSH change on a Bot that still uses the
 * legacy rule format. Converting starts from an empty explicit selection list and
 * applies only the requested toggle; previously inherited items are not carried over.
 */
export function LegacyDshConfirm({ botName = '', busy = false, onConfirm, onCancel }) {
  return h('div', { className: 'bt-tc-confirm', role: 'alert', 'aria-label': t('Confirm DSH access conversion'), 'data-legacy-confirm': '' },
    h('p', { className: 'bt-tc-confirm-text' }, botName
      ? t('{bot} still uses legacy DSH rules. Saving converts it to an explicit DSH selection list that starts empty: only the items you switch on are granted. Previously inherited items are not carried over. Hard limits and required items are unaffected.', { bot: botName })
      : t('This Bot still uses legacy DSH rules. Saving converts it to an explicit DSH selection list that starts empty: only the items you switch on are granted. Previously inherited items are not carried over. Hard limits and required items are unaffected.')),
    h('div', { className: 'bt-tc-confirm-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-tc-confirm-save', disabled: busy, onClick: onConfirm, 'data-legacy-confirm-save': '' }, t('Convert and save'))))
}

export function RosterBots(catalogBots, roster) {
  if (catalogBots.length > 0) return catalogBots
  const bots = Array.isArray(roster?.bots) ? roster.bots.filter(bot => bot && typeof bot === 'object') : []
  if (bots.length > 0) return bots.map(bot => ({ id: bot.id, name: bot.name ?? bot.id, isMain: Boolean(bot.isMain) }))
  return Object.values(roster?.byId ?? {}).filter(bot => bot && bot.id !== undefined).map(bot => ({ id: bot.id, name: bot.name ?? bot.id, isMain: Boolean(bot.isMain) }))
}

export function ErrorLine({ error }) {
  return error ? h('div', { className: 'bt-tc-error', role: 'alert' }, error) : null
}

export function CatalogError({ error, onRetry, disabled = false }) {
  return error
    ? h('div', { className: 'bt-tc-error bt-tc-catalog-error', role: 'alert' },
        h('span', null, error),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onRetry }, t('Retry')))
    : null
}

export function Badges({ row, showActive = false }) {
  const showStatus = Boolean(row.status) && (showActive || row.status !== 'active')
  return h(Fragment, null,
    h('span', { className: 'bt-tag bt-tc-badge', 'data-kind': row.kind }, capabilityKindLabel(row.kind)),
    h('span', { className: 'bt-tag bt-tc-badge', 'data-source': row.source }, capabilitySourceLabel(row.source)),
    showStatus ? h('span', { className: 'bt-tag bt-tc-badge', 'data-status': row.status }, capabilityStatusLabel(row.status)) : null,
    row.teamDisabled ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-paused', 'data-paused': 'team' }, t('Paused by team')) : null)
}

export function blockedHint(row) {
  const reasons = row.blockedReasons ?? []
  if (row.teamDisabled || reasons.includes('team-disabled')) return t('Paused by team. Restore it before Bots can use it again.')
  if (reasons.includes('source-disabled')) return t('Off because the source is disabled.')
  if (reasons.includes('grant-unverified')) return t('Source changed or cannot be verified. Approve it again to re-enable.')
  if (reasons.includes('bot-denied')) return t('Blocked for at least one Bot by its personal deny list.')
  return ''
}

export function Members({ row, collapsible = false }) {
  const [open, setOpen] = useState(false)
  const members = Array.isArray(row.meta?.members) ? row.meta.members.filter(member => typeof member === 'string' && member) : []
  if (members.length === 0) return null
  const blocked = new Set(Array.isArray(row.meta?.blockedMembers) ? row.meta.blockedMembers : [])
  const label = row.kind === 'mcp' ? t('Tools') : t('Members')
  const toggleLabel = row.kind === 'mcp'
    ? t('Tools ({count})', { count: members.length })
    : t('Members ({count})', { count: members.length })
  const chips = () => members.map(member => h('span', {
    key: member,
    className: blocked.has(member) ? 'bt-tag bt-tc-member bt-tc-member-blocked' : 'bt-tag bt-tc-member',
    'data-member': member,
    'data-member-blocked': blocked.has(member) ? 'true' : undefined,
  }, blocked.has(member) ? `${member} · ${t('Blocked')}` : member))
  if (collapsible) {
    return h('div', { className: 'bt-tc-members bt-tc-members-collapsible', 'data-members-label': label },
      h('button', {
        type: 'button',
        className: 'bt-tc-members-toggle',
        'aria-expanded': open,
        onClick: () => setOpen(previous => !previous),
      },
      h('span', { className: 'bt-tc-chevron', 'aria-hidden': true }, open ? h(ChevronDownIcon) : h(ChevronRightIcon)),
      h('span', null, toggleLabel)),
      open ? h('div', { className: 'bt-tc-members-chips' }, chips()) : null)
  }
  return h('div', { className: 'bt-tc-members', 'data-members-label': label },
    h('span', { className: 'bt-tc-members-label' }, `${label}:`),
    chips())
}

export function AssignedSummary({ row, bots }) {
  const names = new Map(bots.map(bot => [bot.id, bot.name]))
  const assigned = (row.assignedBotIds ?? []).map(id => ({ id, name: names.get(id) ?? row.assignedBots?.find(bot => bot.id === id)?.name ?? id }))
  const globalChip = row.globalAllowed
    ? h('span', { className: 'bt-tag bt-tc-bot-chip bt-tc-bot-chip-global', 'data-global-chip': 'true' }, t('All Bots'))
    : null
  if (assigned.length === 0) return globalChip ?? h('span', { className: 'bt-set-hint bt-tc-assigned-empty' }, t('Not assigned to any Bot'))
  return h('span', { className: 'bt-tc-assigned' },
    globalChip,
    h('span', { className: 'bt-set-hint' }, t('Assigned to')),
    assigned.map(bot => h('span', {
      key: bot.id,
      className: isRowDeniedForBot(row, bot.id) ? 'bt-tag bt-tc-bot-chip bt-tc-bot-chip-denied' : 'bt-tag bt-tc-bot-chip',
      'data-bot-id': bot.id,
    }, bot.name, isRowDeniedForBot(row, bot.id) ? ` · ${t('Blocked')}` : '')))
}

export function Toolbar({ q, setQ, source, setSource, status, setStatus, kind, setKind, statusOptions, kindPills = false, sourceOptions = undefined }) {
  const resolvedSourceOptions = Array.isArray(sourceOptions) ? sourceOptions : [
    { value: 'all', label: t('All sources') },
    { value: 'builtin', label: t('Built-in') },
    { value: 'custom', label: t('Custom') },
    { value: 'dsh', label: t('DSH') },
  ]
  return h('div', { className: 'bt-tc-toolbar' },
    h('div', { className: 'bt-tc-search' },
      h('span', { className: 'bt-tc-search-icon', 'aria-hidden': true }, h(SearchIcon)),
      h('input', {
        type: 'search',
        className: 'bt-input bt-tc-search-input',
        value: q,
        placeholder: t('Search capabilities'),
        'aria-label': t('Search capabilities'),
        onChange: event => setQ(event.target.value),
      })),
    kind !== undefined && kindPills
      ? h('div', { className: 'bt-tc-pills', role: 'group', 'aria-label': t('Type') },
          KIND_PILLS.map(([value, label]) => h('button', {
            key: value,
            type: 'button',
            className: kind === value ? 'bt-tc-pill bt-tc-pill-active' : 'bt-tc-pill',
            'aria-pressed': kind === value,
            'data-kind-pill': value,
            onClick: () => setKind(value),
          }, t(label))))
      : null,
    source === undefined ? null : h(SelectMenu, { className: 'bt-tc-select', 'aria-label': t('Source'), value: source, onChange: setSource, options: resolvedSourceOptions }),
    Array.isArray(statusOptions) && statusOptions.length > 0
      ? h(SelectMenu, { className: 'bt-tc-select', 'aria-label': t('Status'), value: status, onChange: setStatus, options: statusOptions.map(([value, label]) => ({ value, label })) })
      : null,
    kind === undefined || kindPills ? null : h(SelectMenu, { className: 'bt-tc-select', 'aria-label': t('Type'), value: kind, onChange: setKind, options: [
      { value: 'all', label: t('All types') }, { value: 'tool', label: t('Tool') }, { value: 'skill', label: t('Skill') }, { value: 'mcp', label: t('MCP server') }, { value: 'plugin', label: t('DSH plugin') }, { value: 'pack', label: t('Pack') },
    ] }))
}

// Global allowlist control. Only a row the host explicitly marks as an eligible,
// identifiable tool can be toggled; the switch reflects the host's `globalAllowed`
// fact only, never an inherited/legacy rule or assignment mode.
export function AllowlistToggle({ row, readOnly, busy, onRequest }) {
  const eligible = row.globalEligible === true && typeof row.globalIdentity === 'string' && row.globalIdentity !== ''
  const allowed = row.globalAllowed === true
  const canToggle = !readOnly && !busy && (eligible || allowed) && typeof onRequest === 'function'
  const hint = readOnly ? ''
    : allowed ? t('Usable by every Bot')
      : !eligible ? t('Not eligible for team-wide use')
        : t('Only Bots you approve individually can use it')
  return h('div', { className: 'bt-tc-allow', 'data-allowlist': row.id, 'data-allowlist-eligible': eligible ? 'true' : 'false' },
    h('span', { className: 'bt-tc-switch-label' }, t('All Bots')),
    h(Switch, {
      on: allowed,
      className: 'bt-tc-allow-switch',
      labelProps: { 'data-allowlist-switch': row.id },
      label: t('Allow all Bots to use {name}', { name: row.name }),
      disabled: !canToggle,
      onChange: () => { if (eligible || allowed) onRequest?.(row) },
    }),
    hint ? h('span', { className: 'bt-set-hint bt-tc-allow-hint' }, hint) : null)
}

/** Confirm dialog before team-wide inheritance changes; widening and disabling both show clear copy. */
export function AllowlistConfirm({ row, enabled = true, onConfirm, onCancel, busy }) {
  return h('div', { className: 'bt-tc-confirm bt-tc-allow-confirm', role: 'alert', 'aria-label': enabled ? t('Confirm sharing with every Bot') : t('Confirm turning off for every Bot'), 'data-allowlist-confirm': row.id },
    h('p', { className: 'bt-tc-confirm-text' },
      enabled
        ? t('Turning this on lets every Bot use {name}, including Bots created later. Each Bot’s own restrictions and personal blocks still apply. Turning it off later does not remove individual grants.', { name: row.name })
        : t('Turning this off stops Bots from inheriting {name} automatically. Individual Bot grants stay in place.', { name: row.name })),
    h('div', { className: 'bt-tc-confirm-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, 'data-allowlist-cancel': '', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-tc-confirm-save', disabled: busy, 'data-allowlist-save': '', onClick: onConfirm }, enabled ? t('Allow for every Bot') : t('Turn off for all Bots'))))
}

/**
 * Single collapsed footer disclosure surfacing hard-conflict host tools (grouped into
 * plain categories) and read-only host plugins. Uses a button toggle with aria-expanded.
 */
export function SystemLimitsDisclosure({ catalogRows = [], hardConflictTools = [] }) {
  const [open, setOpen] = useState(false)
  const rows = Array.isArray(catalogRows) ? catalogRows : []
  const conflictNames = uniqueStrings([
    ...(Array.isArray(hardConflictTools) ? hardConflictTools : []),
    ...rows.filter(isHardConflictRow).map(row => row.name),
  ])
  const seenPlugins = new Set()
  const plugins = []
  for (const row of rows) {
    if (!isReadOnlyHostPluginRow(row)) continue
    const key = row.id || row.name
    if (!key || seenPlugins.has(key)) continue
    seenPlugins.add(key)
    plugins.push(row)
  }
  if (conflictNames.length === 0 && plugins.length === 0) return null
  const summary = conflictNames.length > 0 && plugins.length > 0
    ? t('{conflicts} blocked tools · {plugins} host plugins', { conflicts: conflictNames.length, plugins: plugins.length })
    : conflictNames.length > 0
      ? t('{conflicts} blocked tools', { conflicts: conflictNames.length })
      : t('{plugins} host plugins', { plugins: plugins.length })
  const groups = groupHardConflictTools(conflictNames)
  return h('div', { className: 'bt-tc-sys', 'data-system-limits': '' },
    h('button', {
      type: 'button',
      className: 'bt-tc-sys-toggle',
      'aria-expanded': open,
      onClick: () => setOpen(previous => !previous),
    },
    h('span', { className: 'bt-tc-chevron', 'aria-hidden': true }, open ? h(ChevronDownIcon) : h(ChevronRightIcon)),
    h('span', { className: 'bt-tc-sys-title' }, t('System limits & host environment')),
    h('span', { className: 'bt-tc-sys-summary' }, summary)),
    open ? h('div', { className: 'bt-tc-sys-body' },
      h('p', { className: 'bt-tc-sys-intro' }, t('These host items are managed by DSH or conflict with Bot isolation. They cannot be assigned to Bots.')),
      groups.map(group => h('div', { key: group.key, className: 'bt-tc-conflict-group', 'data-conflict-group': group.key },
        h('div', { className: 'bt-tc-conflict-head' },
          h('span', null, t(group.title)),
          h('span', { className: 'bt-tc-conflict-count' }, String(group.tools.length))),
        h('p', { className: 'bt-tc-conflict-note' }, t(group.note)),
        h('div', { className: 'bt-tc-conflict-chips' },
          group.tools.map(name => h('span', { key: name, className: 'bt-tag bt-tc-conflict-chip', 'data-conflict-tool': name }, name))))),
      plugins.length > 0 ? h('div', { className: 'bt-tc-conflict-group', 'data-conflict-group': 'host-plugins' },
        h('div', { className: 'bt-tc-conflict-head' },
          h('span', null, t('Read-only host plugins')),
          h('span', { className: 'bt-tc-conflict-count' }, String(plugins.length))),
        h('p', { className: 'bt-tc-conflict-note' }, t('Managed globally by DSH and cannot be toggled per Bot.')),
        h('div', { className: 'bt-tc-conflict-chips' },
          plugins.map(row => h('span', {
            key: row.id || row.name,
            className: 'bt-tag bt-tc-conflict-chip',
            'data-host-plugin': row.name,
            title: row.description || undefined,
          }, row.label && row.label !== row.name ? `${row.name} · ${row.label}` : row.name)))) : null) : null)
}
