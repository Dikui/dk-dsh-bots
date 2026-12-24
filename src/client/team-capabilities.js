import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { PlusIcon, SearchIcon } from './icons.js'
import { SelectMenu, Switch } from './ui/controls.js'
import { blankCapability, CapabilityForm, CapabilitiesPage } from './capability-settings.js'
import { normalizeClientDshAccess } from './bot-dsh-access.js'

// One team-wide capability catalogue, shared by the team settings page and every Bot.
// Rows are never grouped by kind: the whole collection is one searchable, filterable list.

const SOURCE_LABELS = { builtin: 'Built-in', custom: 'Custom', dsh: 'DSH' }
const KIND_LABELS = { tool: 'Tool', skill: 'Skill', mcp: 'MCP server', plugin: 'DSH plugin', pack: 'Pack' }
const STATUS_LABELS = { active: 'Active', inactive: 'Inactive', disabled: 'Disabled', blocked: 'Blocked', pending: 'Pending', missing: 'Missing' }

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
export function filterCapabilityRows(rows, { q = '', source = 'all', status = 'all', kind = 'all' } = {}) {
  const tokens = String(q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  return (rows ?? []).filter(row => {
    if (source && source !== 'all' && row.source !== source) return false
    if (kind && kind !== 'all' && row.kind !== kind) return false
    if (status && status !== 'all') {
      if (status === 'active' && row.status !== 'active') return false
      if (status === 'inactive' && !['inactive', 'disabled', 'pending'].includes(row.status)) return false
      if (status === 'blocked' && row.status !== 'blocked' && !row.teamDisabled) return false
      if (!['active', 'inactive', 'blocked'].includes(status) && row.status !== status) return false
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
  return assignedEntryFor(row, botId)?.mode === 'denied'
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

/** Whether a catalog DSH row is covered by an explicit `dshAccess.selected` list. */
export function isDshSelected(selected, rowId) {
  const list = Array.isArray(selected) ? selected : []
  return list.some(id => id === rowId || (String(rowId).startsWith('dsh:mcp:') && String(id).startsWith(`${rowId}:`)))
}

/**
 * Toggle one DSH host row inside the full `dshAccess` object. The merged object keeps
 * mode/skills/deny/allow untouched. When `selected` is absent (a legacy Bot), the returned
 * object creates an explicit whitelist containing only the newly chosen rows.
 */
export function toggleDshSelection(access, rowId, on, initialSelected = undefined) {
  const base = normalizeClientDshAccess(access)
  const current = Array.isArray(base.selected) ? base.selected : (Array.isArray(initialSelected) ? uniqueStrings(initialSelected) : [])
  let next
  if (on) {
    next = isDshSelected(current, rowId) ? current : [...current, rowId]
  } else {
    next = current.filter(id => !(id === rowId || (String(rowId).startsWith('dsh:mcp:') && String(id).startsWith(`${rowId}:`))))
  }
  return { ...base, selected: uniqueStrings(next) }
}

/**
 * A legacy Bot's first switch never pre-selects anything from inherited rows: history and
 * visibility are not approval. The returned list is always empty; the explicit selection
 * starts from only the row the user switched on (or the row removed, if switching off).
 */
export function legacyDshSelectedFromRows(_rows, _botId) {
  return []
}

function unwrapDescribe(res) {
  if (res && typeof res === 'object' && Object.hasOwn(res, 'ok')) {
    if (!res.ok) throw new Error(res.error?.message || t('Could not load DSH access summary.'))
    return res.value
  }
  return res
}

function sharedRosterItem(roster, row) {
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

function RosterBots(catalogBots, roster) {
  if (catalogBots.length > 0) return catalogBots
  const bots = Array.isArray(roster?.bots) ? roster.bots.filter(bot => bot && typeof bot === 'object') : []
  if (bots.length > 0) return bots.map(bot => ({ id: bot.id, name: bot.name ?? bot.id, isMain: Boolean(bot.isMain) }))
  return Object.values(roster?.byId ?? {}).filter(bot => bot && bot.id !== undefined).map(bot => ({ id: bot.id, name: bot.name ?? bot.id, isMain: Boolean(bot.isMain) }))
}

function ErrorLine({ error }) {
  return error ? h('div', { className: 'bt-tc-error', role: 'alert' }, error) : null
}

function CatalogError({ error, onRetry, disabled = false }) {
  return error
    ? h('div', { className: 'bt-tc-error bt-tc-catalog-error', role: 'alert' },
        h('span', null, error),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onRetry }, t('Retry')))
    : null
}

function Badges({ row }) {
  return h(Fragment, null,
    h('span', { className: 'bt-tag bt-tc-badge', 'data-kind': row.kind }, capabilityKindLabel(row.kind)),
    h('span', { className: 'bt-tag bt-tc-badge', 'data-source': row.source }, capabilitySourceLabel(row.source)),
    h('span', { className: 'bt-tag bt-tc-badge', 'data-status': row.status }, capabilityStatusLabel(row.status)),
    row.teamDisabled ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-paused', 'data-paused': 'team' }, t('Paused by team')) : null)
}

function blockedHint(row) {
  const reasons = row.blockedReasons ?? []
  if (row.teamDisabled || reasons.includes('team-disabled')) return t('Paused by team. Restore it before Bots can use it again.')
  if (reasons.includes('source-disabled')) return t('Off because the source is disabled.')
  if (reasons.includes('grant-unverified')) return t('Source changed or cannot be verified. Approve it again to re-enable.')
  if (reasons.includes('bot-denied')) return t('Blocked for at least one Bot by its personal deny list.')
  return ''
}

function Members({ row }) {
  const members = Array.isArray(row.meta?.members) ? row.meta.members.filter(member => typeof member === 'string' && member) : []
  if (members.length === 0) return null
  const blocked = new Set(Array.isArray(row.meta?.blockedMembers) ? row.meta.blockedMembers : [])
  const label = row.kind === 'mcp' ? t('Tools') : t('Members')
  return h('div', { className: 'bt-tc-members', 'data-members-label': label },
    h('span', { className: 'bt-tc-members-label' }, `${label}:`),
    members.map(member => h('span', {
      key: member,
      className: blocked.has(member) ? 'bt-tag bt-tc-member bt-tc-member-blocked' : 'bt-tag bt-tc-member',
      'data-member': member,
      'data-member-blocked': blocked.has(member) ? 'true' : undefined,
    }, blocked.has(member) ? `${member} · ${t('Blocked')}` : member)))
}

function AssignedSummary({ row, bots }) {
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

function Toolbar({ q, setQ, source, setSource, status, setStatus, kind, setKind, statusOptions }) {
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
    h(SelectMenu, { className: 'bt-tc-select', 'aria-label': t('Source'), value: source, onChange: setSource, options: [
      { value: 'all', label: t('All sources') }, { value: 'builtin', label: t('Built-in') }, { value: 'custom', label: t('Custom') }, { value: 'dsh', label: t('DSH') },
    ] }),
    h(SelectMenu, { className: 'bt-tc-select', 'aria-label': t('Status'), value: status, onChange: setStatus, options: statusOptions.map(([value, label]) => ({ value, label })) }),
    kind === undefined ? null : h(SelectMenu, { className: 'bt-tc-select', 'aria-label': t('Type'), value: kind, onChange: setKind, options: [
      { value: 'all', label: t('All types') }, { value: 'tool', label: t('Tool') }, { value: 'skill', label: t('Skill') }, { value: 'mcp', label: t('MCP server') }, { value: 'plugin', label: t('DSH plugin') }, { value: 'pack', label: t('Pack') },
    ] }))
}

const PAGE_STATUS_OPTIONS = [['all', 'All statuses'], ['active', 'Active'], ['blocked', 'Blocked'], ['inactive', 'Inactive']]

// Global allowlist control. Only a row the host explicitly marks as an eligible,
// identifiable tool can be toggled; the switch reflects the host's `globalAllowed`
// fact only, never an inherited/legacy rule or assignment mode.
function AllowlistToggle({ row, readOnly, busy, onRequest }) {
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
function AllowlistConfirm({ row, enabled = true, onConfirm, onCancel, busy }) {
  return h('div', { className: 'bt-tc-confirm bt-tc-allow-confirm', role: 'alert', 'aria-label': enabled ? t('Confirm sharing with every Bot') : t('Confirm turning off for every Bot'), 'data-allowlist-confirm': row.id },
    h('p', { className: 'bt-tc-confirm-text' },
      enabled
        ? t('Turning this on lets every Bot use {name}, including Bots created later. Each Bot’s own restrictions and personal blocks still apply. Turning it off later does not remove individual grants.', { name: row.name })
        : t('Turning this off stops Bots from inheriting {name} automatically. Individual Bot grants stay in place.', { name: row.name })),
    h('div', { className: 'bt-tc-confirm-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, 'data-allowlist-cancel': '', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-tc-confirm-save', disabled: busy, 'data-allowlist-save': '', onClick: onConfirm }, enabled ? t('Allow for every Bot') : t('Turn off for all Bots'))))
}
const PICKER_STATUS_OPTIONS = [['all', 'All'], ['assigned', 'Assigned'], ['unassigned', 'Not assigned'], ['blocked', 'Blocked']]

/**
 * Team capability settings: one flat catalogue with search/filter, editing of shared items, team
 * pause/restore, and per-Bot assignment (including shared personal deny and DSH selection).
 */
export function TeamCapabilitiesPage({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const mode = useCapabilityMode(actions, roster?.revision)
  const { catalog } = mode
  const [q, setQ] = useState('')
  const [source, setSource] = useState('all')
  const [status, setStatus] = useState('all')
  const [kind, setKind] = useState('all')
  const [draft, setDraft] = useState(null)
  const [confirming, setConfirming] = useState('')
  const [expanded, setExpanded] = useState('')
  const [pendingRows, setPendingRows] = useState({})
  const [error, setError] = useState('')
  const [dshAccessByBot, setDshAccessByBot] = useState({})
  const [dshRevisionByBot, setDshRevisionByBot] = useState({})
  const [legacyConfirm, setLegacyConfirm] = useState({})
  const [dshBusyBots, setDshBusyBots] = useState({})
  const [allowConfirm, setAllowConfirm] = useState(null)
  const [allowBusy, setAllowBusy] = useState('')
  const dshInFlight = useRef(null)
  if (dshInFlight.current === null) dshInFlight.current = new Set()
  const dshConfirming = useRef(null)
  if (dshConfirming.current === null) dshConfirming.current = new Set()

  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timer)
  }, [confirming])

  const rows = filterCapabilityRows(catalog.rows, { q, source, status, kind })
  const bots = RosterBots(catalog.bots, roster)
  const canAdd = !readOnly && typeof actions?.saveCapability === 'function'
  const canPause = !readOnly && typeof actions?.setTeamCapabilityAvailability === 'function'

  const invoke = async work => {
    const promise = Promise.resolve().then(work)
    return run ? run(promise) : promise
  }

  const withRow = async (row, work, onError) => {
    if (pendingRows[row.id]) return
    setPendingRows(previous => ({ ...previous, [row.id]: true }))
    setError('')
    try {
      const result = await invoke(work)
      if (result === false) throw new Error(t('The change was rejected.'))
    } catch (failure) {
      onError?.()
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRows(previous => { const next = { ...previous }; delete next[row.id]; return next })
      catalog.reload()
    }
  }

  const startNew = () => { if (canAdd) setDraft(blankCapability()) }
  const editItem = item => {
    if (readOnly) return
    setDraft({
      ...blankCapability(),
      ...item,
      originalName: item.name,
      argsText: (item.args ?? []).join('\n'),
      envText: JSON.stringify(item.env ?? {}, null, 2),
      headersText: JSON.stringify(item.headers ?? {}, null, 2),
      items: [...(item.items ?? [])],
    })
  }
  const removeItem = item => {
    if (readOnly || typeof actions?.deleteCapability !== 'function') return
    if (confirming !== item.name) { setConfirming(item.name); return }
    setConfirming('')
    void invoke(() => actions.deleteCapability(item.name)).then(() => catalog.reload(), failure => setError(failure?.message ?? String(failure)))
  }
  const teamKindOf = row => row.teamKind
  const teamNameOf = row => row.teamName

  const toggleTeam = row => {
    if (!canPause) return
    const kindValue = teamKindOf(row)
    const nameValue = teamNameOf(row)
    if (!kindValue || !nameValue) return
    const enabled = row.teamDisabled === true
    void withRow(row, () => actions.setTeamCapabilityAvailability({ kind: kindValue, name: nameValue, enabled }))
  }

  const requestAllowlist = row => {
    if (readOnly || allowBusy || typeof actions?.setTeamCapabilityAllowlist !== 'function') return
    if (!row.globalAllowed && (!row.globalEligible || !row.globalIdentity)) return
    setAllowConfirm({ id: row.id, enabled: !row.globalAllowed })
  }
  const confirmAllowlist = async () => {
    const pending = allowConfirm
    const row = pending ? catalog.rows.find(entry => entry.id === pending.id) : null
    if (!pending || !row || allowBusy) return
    setAllowConfirm(null)
    setAllowBusy(row.id)
    setError('')
    try {
      const result = await invoke(() => actions.setTeamCapabilityAllowlist({ id: row.id, enabled: pending.enabled, identity: row.globalIdentity, confirmed: true }))
      if (result === false) throw new Error(t('The change was rejected.'))
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      setAllowBusy('')
      catalog.reload()
    }
  }

  const assignShared = (row, bot, attached) => {
    if (readOnly) return
    void withRow(row, () => actions.setBotCapability(bot.id, row.name, attached, attached ? sharedAssignmentMode(row) : undefined))
  }
  const denyShared = (row, bot, denied) => {
    if (readOnly) return
    void withRow(row, () => actions.setBotCapabilityDenied(bot.id, row.name, denied))
  }

  // Returns `{ raw, revision }` from the describe snapshot so every write can carry the
  // host's `dshAccessExpectedRevision` and never overwrite a newer grant decision.
  const loadDshAccess = async bot => {
    const cached = Object.hasOwn(dshAccessByBot, bot.id) ? dshAccessByBot[bot.id] : undefined
    const cachedRevision = dshRevisionByBot[bot.id]
    if (cached && typeof cached === 'object' && Number.isInteger(cachedRevision)) return { raw: cached, revision: cachedRevision }
    let raw
    let revision
    if (typeof actions?.describeBot === 'function') {
      const value = unwrapDescribe(await actions.describeBot(bot.id))
      raw = value?.dshAccess ?? bot.dshAccess
      revision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : undefined
    } else {
      raw = bot.dshAccess
    }
    if (raw && typeof raw === 'object') setDshAccessByBot(previous => ({ ...previous, [bot.id]: raw }))
    if (Number.isInteger(revision)) setDshRevisionByBot(previous => ({ ...previous, [bot.id]: revision }))
    return { raw, revision }
  }

  const lockDshBot = botId => {
    if (dshInFlight.current.has(botId)) return false
    dshInFlight.current.add(botId)
    setDshBusyBots(previous => ({ ...previous, [botId]: true }))
    return true
  }
  const unlockDshBot = botId => {
    dshInFlight.current.delete(botId)
    setDshBusyBots(previous => {
      if (!Object.hasOwn(previous, botId)) return previous
      const next = { ...previous }
      delete next[botId]
      return next
    })
  }

  const commitDsh = async (row, bot, on, raw, revision, forcedInitial = undefined) => {
    if (readOnly || typeof actions?.updateBot !== 'function') return
    await withRow(row, async () => {
      const initial = (Array.isArray(forcedInitial) ? forcedInitial : legacyDshSelectedFromRows(catalog.rows, bot.id))
      const next = toggleDshSelection(raw, row.id, on, initial)
      let result
      try {
        result = await actions.updateBot(bot.id, Number.isInteger(revision) ? { dshAccess: next, dshAccessExpectedRevision: revision } : { dshAccess: next })
      } catch (failure) {
        setDshAccessByBot(previous => { const copy = { ...previous }; delete copy[bot.id]; return copy })
        setDshRevisionByBot(previous => { const copy = { ...previous }; delete copy[bot.id]; return copy })
        throw failure
      }
      if (result === false) {
        setDshAccessByBot(previous => { const copy = { ...previous }; delete copy[bot.id]; return copy })
        setDshRevisionByBot(previous => { const copy = { ...previous }; delete copy[bot.id]; return copy })
        return false
      }
      // `selected` may contain a catalogue shorthand such as `dsh:mcp:<server>` that the
      // host expands into a tool snapshot. Never cache our request copy and save it again:
      // a later rewrite would silently grant tools added to that server in the meantime.
      // Re-read the stored, expanded selection instead; on failure drop the cache so the
      // next edit fetches authoritative state again.
      let stored = null
      let storedRevision
      if (typeof actions?.describeBot === 'function') {
        try {
          const value = unwrapDescribe(await actions.describeBot(bot.id))
          const access = value?.dshAccess
          if (access && typeof access === 'object') stored = access
          storedRevision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : undefined
        } catch { stored = null }
      }
      setDshAccessByBot(previous => {
        const copy = { ...previous }
        if (stored) copy[bot.id] = stored
        else delete copy[bot.id]
        return copy
      })
      setDshRevisionByBot(previous => {
        const copy = { ...previous }
        if (Number.isInteger(storedRevision)) copy[bot.id] = storedRevision
        else delete copy[bot.id]
        return copy
      })
      return result
    })
  }

  const toggleDsh = async (row, bot, on) => {
    if (readOnly || typeof actions?.updateBot !== 'function' || pendingRows[row.id] || dshInFlight.current.has(bot.id)) return
    if (!lockDshBot(bot.id)) return
    setError('')
    let awaitingConfirm = false
    try {
      const loaded = await loadDshAccess(bot)
      if (!Array.isArray(loaded.raw?.selected)) {
        // Legacy Bot: ask before converting its rules to an explicit selection list.
        // Keep the Bot locked until the user confirms or cancels so another row cannot
        // start a competing read-modify-write while the confirmation is open.
        setLegacyConfirm(previous => ({ ...previous, [`${row.id}\u0000${bot.id}`]: {
          rowId: row.id, botId: bot.id, on, raw: loaded.raw, revision: loaded.revision,
          // The Bot is locked for every other row while this confirmation is open, so the
          // confirmed toggle is the only change to apply on top of the legacy rule set.
          initial: on ? [row.id] : [],
        } }))
        awaitingConfirm = true
        return
      }
      await commitDsh(row, bot, on, loaded.raw, loaded.revision)
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      // A pending legacy confirmation keeps its lock; confirm/cancel release it.
      if (!awaitingConfirm) unlockDshBot(bot.id)
    }
  }

  const confirmLegacyDsh = async (rowId, botId) => {
    const key = `${rowId}\u0000${botId}`
    const pending = legacyConfirm[key]
    if (!pending || dshConfirming.current.has(key)) return
    dshConfirming.current.add(key)
    setLegacyConfirm(previous => { const next = { ...previous }; delete next[key]; return next })
    let bot = null
    try {
      const row = catalog.rows.find(entry => entry.id === pending.rowId)
      bot = bots.find(entry => entry.id === pending.botId)
      if (!row || !bot) return
      const raw = pending.raw ?? dshAccessByBot[bot.id] ?? bot.dshAccess ?? {}
      const initial = Array.isArray(pending.initial) ? pending.initial : undefined
      await commitDsh(row, bot, pending.on, raw, pending.revision ?? dshRevisionByBot[bot.id], initial)
    } finally {
      dshConfirming.current.delete(key)
      unlockDshBot(pending.botId)
    }
  }
  const cancelLegacyDsh = (rowId, botId) => {
    const key = `${rowId}\u0000${botId}`
    const pending = legacyConfirm[key]
    setLegacyConfirm(previous => { const next = { ...previous }; delete next[key]; return next })
    if (pending) unlockDshBot(pending.botId)
  }

  const statusLabels = PAGE_STATUS_OPTIONS.map(([value, label]) => [value, value === 'all' ? t(label) : capabilityStatusLabel(value)])
  const dshSelectedFor = (row, bot) => {
    const access = dshAccessByBot[bot.id]
    if (Array.isArray(access?.selected)) return isDshSelected(access.selected, row.id)
    const entry = (row.assignedBots ?? []).find(item => item?.botId === bot.id)
    if (entry?.mode === 'global') return false
    return isRowAssignedToBot(row, bot.id)
  }

  if (catalog.error) return h(Fragment, null, h(CapabilityNotice, { mode }),
    mode.legacy ? h(CapabilitiesPage, { roster, actions, run }) : null)
  return h('section', { className: 'bt-set-section bt-tc bt-tc-page', 'data-team-capabilities': '' },
    h('div', { className: 'bt-la-sec-head' },
      h('h3', null, t('Team capabilities')),
      draft || !canAdd ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'cap-add', disabled: readOnly, onClick: startNew }, h(PlusIcon), t('Add capability'))),
    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('All capabilities in one place. Search and filter the collection, manage shared items, and choose which Bots receive them.'))),
    draft && !readOnly ? h(CapabilityForm, {
      draft,
      setDraft,
      items: (roster?.capabilities ?? []),
      actions,
      onClose: () => setDraft(null),
      onSaved: () => catalog.reload(),
    }) : null,
    h(Toolbar, { q, setQ, source, setSource, status, setStatus, kind, setKind, statusOptions: statusLabels }),
    h(ErrorLine, { error }),
    h(CatalogError, { error: catalog.error, onRetry: catalog.reload }),
    catalog.loading && !catalog.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    catalog.data && rows.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, catalog.rows.length === 0 ? t('No capabilities yet') : t('No matching capabilities'))) : null,
    catalog.data && rows.length > 0 ? h('div', { className: 'bt-set-card bt-tc-list' },
      rows.map(row => {
        const item = sharedRosterItem(roster, row)
        const isDsh = isDshRow(row)
        const busy = Boolean(pendingRows[row.id])
        const expandable = true
        const editable = row.source === 'custom' && !row.teamDisabled && !readOnly && item && typeof actions?.saveCapability === 'function'
        const deletable = editable && typeof actions?.deleteCapability === 'function'
        const needsApproval = item && item.kind === 'mcp' && item.transport === 'stdio' && !item.approved && !row.teamDisabled && !readOnly && typeof actions?.approveCapability === 'function'
        const canPauseRow = canPause && !busy && Boolean(teamKindOf(row) && teamNameOf(row))
        const description = row.description || row.meta?.description || ''
        const hint = blockedHint(row)
        const isExpanded = expanded === row.id
        return h('div', {
          key: row.id,
          className: 'bt-tc-row',
          'data-capability-id': row.id,
          'data-kind': row.kind,
          'data-source': row.source,
          'data-status': row.status,
          'data-paused': row.teamDisabled ? 'true' : undefined,
          'data-global-allowed': row.globalAllowed ? 'true' : undefined,
        },
          h('div', { className: 'bt-tc-row-main' },
            h('div', { className: 'bt-tc-row-info' },
              h('div', { className: 'bt-tc-row-title' },
                h('span', { className: 'bt-tc-name' }, row.name),
                row.label && row.label !== row.name ? h('span', { className: 'bt-tc-label' }, row.label) : null,
                h(Badges, { row }),
                row.globalAllowed ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-global', 'data-global-badge': 'true' }, t('All Bots')) : null),
              description ? h('div', { className: 'bt-tc-desc' }, description) : null,
              h(Members, { row }),
              hint ? h('div', { className: 'bt-tc-hint bt-tc-hint-blocked' }, hint) : null,
              h('div', { className: 'bt-tc-assigned-line' }, h(AssignedSummary, { row, bots }))),
            row.hasGlobalAllowlist === true
              ? h('div', { className: 'bt-tc-allow-line' }, h(AllowlistToggle, { row, readOnly, busy: busy || allowBusy === row.id, onRequest: requestAllowlist }))
              : null,
            h('div', { className: 'bt-tc-row-actions' },
              needsApproval ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, 'aria-label': `${t('Allow')} ${row.name}`, onClick: () => void withRow(row, () => actions.approveCapability(item.name)) }, t('Allow')) : null,
              editable ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, 'aria-label': `${t('Edit')} ${row.name}`, onClick: () => editItem(item) }, t('Edit')) : null,
              deletable ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, 'aria-label': confirming === item.name ? `${t('Click again to delete.')} ${row.name}` : `${t('Delete')} ${row.name}`, onClick: () => removeItem(item) }, confirming === item.name ? t('Click again to delete.') : t('Delete')) : null,
              canPause && teamKindOf(row) && teamNameOf(row) ? h('button', {
                type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !canPauseRow, 'aria-label': `${row.teamDisabled ? t('Restore') : t('Pause')} ${row.name}`,
                'data-team-toggle': row.teamDisabled ? 'restore' : 'pause',
                onClick: () => toggleTeam(row),
              }, row.teamDisabled ? t('Restore') : t('Pause')) : null,
              expandable ? h('button', {
                type: 'button', className: 'bt-soft bt-soft-sm bt-tc-expand', disabled: busy,
                'aria-label': `${t('Assign to Bots')} ${row.name}`,
                'aria-expanded': isExpanded,
                'aria-controls': `bt-tc-bots-${row.id}`,
                onClick: () => setExpanded(previous => previous === row.id ? '' : row.id),
              }, `${t('Assign to Bots')} (${(row.assignedBotIds ?? []).length})`) : null)),
          allowConfirm && allowConfirm.id === row.id ? h(AllowlistConfirm, {
            row,
            enabled: allowConfirm.enabled,
            busy: allowBusy === row.id,
            onCancel: () => setAllowConfirm(null),
            onConfirm: () => void confirmAllowlist(),
          }) : null,
          isExpanded ? h('div', { className: 'bt-tc-bots', id: `bt-tc-bots-${row.id}`, 'data-bot-assignments': row.id },
            bots.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No Bots yet'))) : null,
            isDsh ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint bt-tc-dsh-note' }, t('Items listed here are individual grants for a named Bot. A Bot that still uses legacy DSH rules starts from an empty selection list, so only items you switch on are granted. Hard limits and required items are unaffected.'))) : null,
            ...Object.values(legacyConfirm).filter(entry => entry.rowId === row.id).map(entry => h(LegacyDshConfirm, {
              key: entry.botId,
              botName: bots.find(bot => bot.id === entry.botId)?.name ?? '',
              // The awaiting-confirmation Bot is deliberately locked against other
              // writes, but that lock must not disable its own Cancel/Save buttons.
              busy: Boolean(pendingRows[row.id]),
              onConfirm: () => confirmLegacyDsh(entry.rowId, entry.botId),
              onCancel: () => cancelLegacyDsh(entry.rowId, entry.botId),
            })),
            bots.map(bot => {
              const entry = assignedEntryFor(row, bot.id)
              const assigned = isRowAssignedToBot(row, bot.id)
              const denied = isRowDeniedForBot(row, bot.id)
              const sharedAssignable = isSharedAssignableRow(row)
              const dshAssignable = isDshAssignableRow(row)
              const assignable = sharedAssignable || dshAssignable
              const locked = Boolean(dshBusyBots[bot.id])
              const botControlDisabled = readOnly || busy || locked
              const rowDisabled = botControlDisabled || !assignable
              const revocableMissing = isDsh && !dshAssignable && row.meta?.revocable === true && assigned
              const botHint = row.status === 'missing' && !assignable ? t('This capability is no longer available. Revoke it from this Bot.')
                : row.teamDisabled ? t('Paused by team. You can configure it now; it takes effect after the team restores it.')
                : denied ? t('Blocked for this Bot')
                  : !assignable ? (isDsh ? (row.kind === 'plugin' ? t('DSH plugins are managed by the host and are read-only here.') : t('Provided by the host; it cannot be assigned here.')) : t('Provided by the team only; it cannot be assigned.'))
                    : entry?.effective === false ? t('Configured but not active')
                      : entry?.mode === 'catalog' ? t('In catalog')
                        : entry?.mode === 'global' && row.globalAllowed === true ? t('From team allowlist')
                          : isDsh && sharedAssignable === false && !isDshAssignableRow(row) ? '' : ''
              return h('div', { key: bot.id, className: 'bt-tc-bot-row', 'data-bot-id': bot.id },
                h('div', { className: 'bt-tc-bot-copy' },
                  h('span', { className: 'bt-bs-label' }, bot.name, bot.isMain ? ` · ${t('Main Bot')}` : ''),
                  botHint ? h('span', { className: 'bt-set-hint' }, botHint) : null),
                h('div', { className: 'bt-tc-bot-controls' },
                  assignable ? h('label', { className: 'bt-tc-switch' },
                    isDsh ? h(Switch, {
                      on: dshSelectedFor(row, bot),
                      label: t('Assign {name} to {bot}', { name: row.name, bot: bot.name }),
                      disabled: rowDisabled,
                      onChange: next => toggleDsh(row, bot, next),
                    }) : h(Switch, {
                      on: assigned,
                      label: t('Assign {name} to {bot}', { name: row.name, bot: bot.name }),
                      disabled: rowDisabled,
                      onChange: next => assignShared(row, bot, next),
                    })) : null,
                  sharedAssignable && typeof actions?.setBotCapabilityDenied === 'function' ? h('label', { className: 'bt-tc-switch bt-tc-switch-deny' },
                    h('span', { className: 'bt-tc-switch-label' }, t('Block for this Bot')),
                    h(Switch, {
                      on: denied,
                      label: t('Block {name} for {bot}', { name: row.name, bot: bot.name }),
                      disabled: rowDisabled || busy,
                      onChange: next => denyShared(row, bot, next),
                    })) : null,
                  revocableMissing ? h('button', {
                    type: 'button', className: 'bt-soft bt-soft-sm bt-tc-revoke', disabled: botControlDisabled,
                    'aria-label': `${t('Revoke missing item')} ${row.name} · ${bot.name}`,
                    onClick: () => void toggleDsh(row, bot, false),
                  }, t('Revoke missing item')) : null))
            })) : null)
      })) : null,
    catalog.data && catalog.loading ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Refreshing…'))) : null,
  )
}

/**
 * Bot settings / drawer: search the same team collection and choose what this Bot may
 * use. Shared items use mode controls; DSH host items update `dshAccess.selected`.
 */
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

export function TeamCapabilityPicker(props) {
  const catalog = useTeamCatalog(props.catalog ? null : props.actions, props.roster?.revision)
  return h(CapabilityPickerBody, { ...props, catalog: props.catalog ?? catalog })
}

function ExtensionReview({ botId, actions, readOnly, revision }) {
  const [summary, setSummary] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const loadSummary = async () => {
    if (typeof actions?.listExtensionGrants !== 'function') return
    setBusy(true)
    setError('')
    try {
      const result = unwrapDescribe(await actions.listExtensionGrants(botId))
      if (result?.botId !== botId || !result.summary) throw new Error(t('Unavailable'))
      setSummary(result.summary)
    } catch (err) { setError(err?.message || String(err)) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    if (!botId || typeof actions?.listExtensionGrants !== 'function') return undefined
    let cancelled = false
    Promise.resolve()
      .then(() => actions.listExtensionGrants(botId))
      .then(raw => {
        if (cancelled) return
        const result = unwrapDescribe(raw)
        if (result?.botId === botId && result.summary) setSummary(result.summary)
      }, () => {})
    return () => { cancelled = true }
  }, [botId, actions, revision])
  const review = async (row, approve) => {
    if (busy) return
    if (!row) { await loadSummary(); return }
    if (readOnly || typeof actions?.decideExtensionGrant !== 'function') return
    setBusy(true)
    setError('')
    try {
      const result = unwrapDescribe(await actions.decideExtensionGrant(botId, row, approve))
      if (result?.botId !== botId || !result.summary) throw new Error(t('Unavailable'))
      setSummary(result.summary)
      if (approve && !result.summary.members.some(entry => entry.key === row.key)) setError(t('The source changed. Review the current version before approving.'))
    } catch (err) { setError(err?.message || String(err)) }
    finally { setBusy(false) }
  }
  const kindLabel = kind => kind === 'mcp-tool' ? t('Tool') : kind === 'skill' ? t('Skill') : String(kind ?? '')
  const rows = (list, pending) => list.map(row => h('div', { className: 'bt-set-row bt-ext-row', key: row.key },
    h('span', { className: 'bt-set-hint' }, `${kindLabel(row.kind)} · ${row.capability || row.source || ''} · `,
      h('code', null, row.key),
      row.digest ? h('code', { title: row.digest }, ` · ${row.digest.slice(0, 12)}`) : null,
      row.changed ? h('span', { className: 'bt-tag bt-tc-badge' }, ` ${t('Changed')}`) : null,
      row.missing ? h('span', { className: 'bt-tag bt-tc-badge' }, ` ${t('Unavailable')}`) : null),
    h('div', { className: 'bt-tc-row-actions' },
      pending ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly || !row.digest || row.missing,
        onClick: () => review(row, true) }, t('Approve')) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly,
        onClick: () => review(row, false) }, t('Revoke')))))
  return h('div', { className: 'bt-ext-review' },
    h('div', { className: 'bt-set-row' }, h('strong', null, t('Extension permissions')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => review() }, summary ? t('Refresh') : t('Review extensions'))),
    h(ErrorLine, { error }),
    summary ? h('div', { className: 'bt-ext-groups' },
      h('div', { className: 'bt-set-hint' }, `${t('Pending')} (${summary.pending.length})`),
      rows(summary.pending, true),
      h('div', { className: 'bt-set-hint' }, `${t('Approved')} (${summary.members.length})`),
      rows(summary.members, false)) : null)
}

function CapabilityPickerBody({ bot, roster, actions, run, disabled = false, drawer = false, heading = null, catalog }) {
  const readOnly = disabled || Boolean(roster?.readOnly)
  const botId = bot?.id
  const [q, setQ] = useState('')
  const [source, setSource] = useState('all')
  const [view, setView] = useState('all')
  const [pendingRow, setPendingRow] = useState('')
  const [modeOverrides, setModeOverrides] = useState({})
  const [denyCleared, setDenyCleared] = useState({})
  const [dshOverrides, setDshOverrides] = useState({})
  const [dshAccess, setDshAccess] = useState(null)
  const [dshRevision, setDshRevision] = useState(null)
  const [dshLoading, setDshLoading] = useState(false)
  const [legacyConfirm, setLegacyConfirm] = useState(null)
  const [error, setError] = useState('')
  const dshRowsPresent = catalog.rows.some(row => isDshRow(row) && isDshAssignableRow(row))

  useEffect(() => {
    setDshAccess(null)
    setDshRevision(null)
    setDshOverrides({})
    setLegacyConfirm(null)
    setError('')
  }, [botId])

  // Preload the Bot's DSH access as soon as the catalogue has DSH rows, so the UI can
  // tell an explicit selection from a legacy rule set without guessing (and without
  // flashing a false "legacy" warning).
  useEffect(() => {
    if (!botId || !dshRowsPresent || dshAccess !== null) return undefined
    if (typeof actions?.describeBot !== 'function') {
      setDshAccess(bot?.dshAccess ?? {})
      return undefined
    }
    let cancelled = false
    setDshLoading(true)
    Promise.resolve()
      .then(() => actions.describeBot(botId))
      .then(value => {
        if (cancelled) return
        const data = unwrapDescribe(value)
        const raw = data?.dshAccess ?? bot?.dshAccess
        setDshAccess(raw && typeof raw === 'object' ? raw : {})
        setDshRevision(Number.isInteger(data?.dshAccessRevision) ? data.dshAccessRevision : null)
      }, failure => {
        if (!cancelled) setError(failure?.message ?? String(failure))
      })
      .finally(() => { if (!cancelled) setDshLoading(false) })
    return () => { cancelled = true }
  }, [botId, dshRowsPresent, dshAccess])

  if (!bot) return null

  const invoke = async work => {
    const promise = Promise.resolve().then(work)
    return run ? run(promise) : promise
  }

  const deniedFor = row => isRowDeniedForBot(row, botId) && !denyCleared[row.id]
  const assignedFor = row => (isRowDeniedForBot(row, botId) && denyCleared[row.id])
    ? false
    : isRowAssignedToBot(row, botId)
  const modeFor = row => {
    if (Object.hasOwn(modeOverrides, row.id)) return modeOverrides[row.id]
    if (deniedFor(row)) return 'off'
    return capabilityModeForBot(row, botId)
  }
  const dshCheckedFor = row => {
    if (Object.hasOwn(dshOverrides, row.id)) return dshOverrides[row.id]
    if (Array.isArray(dshAccess?.selected)) return isDshSelected(dshAccess.selected, row.id)
    return assignedFor(row)
  }

  const filtered = filterCapabilityRows(catalog.rows, { q, source })
  const rows = filtered.filter(row => {
    const assigned = assignedFor(row)
    const denied = deniedFor(row)
    if (view === 'assigned') return (assigned || denied) && !row.teamDisabled
    if (view === 'unassigned') return !assigned && !denied
    if (view === 'blocked') return row.teamDisabled || denied || row.status === 'blocked'
    return true
  })
  const statusOptions = PICKER_STATUS_OPTIONS.map(([value, label]) => [value, t(label)])
  const hasDshRows = dshRowsPresent
  const anyPending = Boolean(pendingRow) || dshLoading || Boolean(legacyConfirm)

  const changeSharedMode = async (row, nextMode) => {
    if (readOnly || anyPending) return
    const previous = modeFor(row)
    if (nextMode === previous) return
    if (typeof actions?.setBotCapability !== 'function') { setError(t('Could not update capabilities.')); return }
    setPendingRow(row.id)
    setModeOverrides(previousOverrides => ({ ...previousOverrides, [row.id]: nextMode }))
    setError('')
    try {
      const result = await invoke(() => actions.setBotCapability(botId, row.name, nextMode !== 'off', nextMode === 'catalog' ? 'catalog' : 'always'))
      if (result === false) throw new Error(t('The change was rejected.'))
    } catch (failure) {
      setModeOverrides(previousOverrides => { const next = { ...previousOverrides }; delete next[row.id]; return next })
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const allowAgain = async row => {
    if (readOnly || anyPending) return
    if (typeof actions?.setBotCapabilityDenied !== 'function') return
    setPendingRow(row.id)
    setError('')
    try {
      const result = await invoke(() => actions.setBotCapabilityDenied(botId, row.name, false))
      if (result === false) throw new Error(t('The change was rejected.'))
      setDenyCleared(previous => ({ ...previous, [row.id]: true }))
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const commitDsh = async (row, on, raw, revision) => {
    if (readOnly || pendingRow || dshLoading) return
    setPendingRow(row.id)
    setDshOverrides(previous => ({ ...previous, [row.id]: on }))
    setError('')
    try {
      const initial = legacyDshSelectedFromRows(catalog.rows, botId)
      const next = toggleDshSelection(raw, row.id, on, initial)
      const patch = Number.isInteger(revision) ? { dshAccess: next, dshAccessExpectedRevision: revision } : { dshAccess: next }
      const result = await invoke(() => actions.updateBot(botId, patch))
      if (result === false) throw new Error(t('The change was rejected.'))
      // Re-read the stored selection after saving: the host expands shorthand MCP
      // entries into explicit tool snapshots, and only that expanded form is safe to
      // base a subsequent rewrite on.
      let stored = null
      let storedRevision = null
      if (typeof actions?.describeBot === 'function') {
        try {
          const value = unwrapDescribe(await actions.describeBot(botId))
          const access = value?.dshAccess
          if (access && typeof access === 'object') stored = access
          storedRevision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : null
        } catch { stored = null }
      }
      setDshAccess(stored)
      setDshRevision(storedRevision)
      setDshOverrides(previous => { const copy = { ...previous }; delete copy[row.id]; return copy })
    } catch (failure) {
      setDshOverrides(previous => { const copy = { ...previous }; delete copy[row.id]; return copy })
      // A failed save may still have reached the host; force a fresh describe on retry.
      setDshAccess(null)
      setDshRevision(null)
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const toggleDsh = async (row, on) => {
    if (readOnly || anyPending) return
    if (typeof actions?.updateBot !== 'function') { setError(t('Could not update DSH access settings.')); return }
    setError('')
    let raw = dshAccess
    let revision = dshRevision
    if (raw === null) {
      setDshLoading(true)
      try {
        if (typeof actions?.describeBot === 'function') {
          const value = unwrapDescribe(await actions.describeBot(botId))
          raw = value?.dshAccess ?? bot.dshAccess ?? {}
          revision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : null
        } else {
          raw = bot.dshAccess ?? {}
        }
        setDshAccess(raw)
        setDshRevision(revision)
      } catch (failure) {
        setError(failure?.message ?? String(failure))
        return
      } finally {
        setDshLoading(false)
      }
    }
    if (!Array.isArray(raw?.selected)) {
      // Legacy Bot: ask before converting its rules to an explicit selection list.
      setLegacyConfirm({ rowId: row.id, on, raw, revision })
      return
    }
    await commitDsh(row, on, raw, revision)
  }

  const confirmLegacyDsh = async () => {
    const pending = legacyConfirm
    if (!pending) return
    setLegacyConfirm(null)
    const row = catalog.rows.find(entry => entry.id === pending.rowId)
    if (!row) return
    const raw = pending.raw ?? dshAccess ?? bot.dshAccess ?? {}
    await commitDsh(row, pending.on, raw, pending.revision ?? dshRevision)
  }

  return h('section', { className: drawer ? 'bt-tc bt-tc-picker bt-tc-drawer' : 'bt-set-section bt-tc bt-tc-picker', 'data-team-capabilities-picker': botId ?? '' },
    heading === null ? null : h('div', { className: 'bt-tc-head' },
      h('h3', { className: drawer ? 'bt-section-title' : null }, heading ?? t('Capabilities')),
      h('span', { className: 'bt-set-hint' }, t('Choose from the same team capability collection.'))),
    botId && typeof actions?.listExtensionGrants === 'function' ? h(ExtensionReview, { key: botId, botId, actions, readOnly: readOnly || anyPending, revision: roster?.revision }) : null,
    h(Toolbar, { q, setQ, source, setSource, status: view, setStatus: setView, statusOptions }),
    h(ErrorLine, { error }),
    h(CatalogError, { error: catalog.error, onRetry: catalog.reload }),
    hasDshRows ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint bt-tc-dsh-note' }, t('DSH legacy note: for a Bot still using legacy DSH rules, the first change to a DSH item asks for confirmation, then creates an empty explicit selection list. Only items you switch on are granted. Hard limits and required items are unaffected.'))) : null,
    catalog.loading && !catalog.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    catalog.data && rows.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, catalog.rows.length === 0 ? t('No capabilities yet') : t('No matching capabilities'))) : null,
    catalog.data && rows.length > 0 ? h('div', { className: 'bt-tc-list' },
      rows.map(row => {
        const busy = Boolean(pendingRow) || dshLoading
        const isDsh = isDshRow(row)
        const sharedAssignable = isSharedAssignableRow(row)
        const dshAssignable = isDshAssignableRow(row)
        const rowDisabled = readOnly || anyPending
        const revocableMissing = isDsh && !dshAssignable && row.meta?.revocable === true && assignedFor(row)
        const denied = !isDsh && deniedFor(row)
        const mode = modeFor(row)
        const checked = isDsh ? dshCheckedFor(row) : assignedFor(row)
        const description = row.description || row.meta?.description || ''
        const hint = row.teamDisabled ? t('Paused by team. You can configure it now; it takes effect after the team restores it.')
          : denied ? t('Blocked for this Bot by its personal deny list.')
            : !isDsh && row.status === 'blocked' ? blockedHint(row) : ''
        const catalogOnly = sharedAssignmentMode(row) === 'catalog'
        const options = catalogOnly
          ? [['catalog', 'In catalog'], ['off', 'Off']]
          : [['always', 'Always on'], ['catalog', 'In catalog'], ['off', 'Off']]
        const canAllowAgain = denied && !readOnly && !busy && typeof actions?.setBotCapabilityDenied === 'function'
        return h('div', {
          key: row.id,
          className: 'bt-tc-row bt-tc-pick-row',
          'data-capability-id': row.id,
          'data-kind': row.kind,
          'data-source': row.source,
          'data-status': row.status,
          'data-paused': row.teamDisabled ? 'true' : undefined,
        },
          h('div', { className: 'bt-tc-row-main' },
            h('div', { className: 'bt-tc-row-info' },
              h('div', { className: 'bt-tc-row-title' },
                h('span', { className: 'bt-tc-name' }, row.name),
                row.label && row.label !== row.name ? h('span', { className: 'bt-tc-label' }, row.label) : null,
                row.kind === 'tool' && isDsh ? null : h('span', { className: 'bt-tag bt-tc-badge', 'data-kind': row.kind }, capabilityKindLabel(row.kind)),
                h('span', { className: 'bt-tag bt-tc-badge', 'data-source': row.source }, capabilitySourceLabel(row.source)),
                row.status && row.status !== 'active' ? h('span', { className: 'bt-tag bt-tc-badge', 'data-status': row.status }, capabilityStatusLabel(row.status)) : null,
                row.teamDisabled ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-paused', 'data-paused': 'team' }, t('Paused by team')) : null,
                denied ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-blocked' }, t('Blocked for this Bot')) : null,
                !isDsh && row.status === 'blocked' && !denied && !row.teamDisabled ? h('span', { className: 'bt-tag bt-tc-badge', 'data-status': 'blocked' }, capabilityStatusLabel('blocked')) : null),
              description ? h('div', { className: 'bt-tc-desc' }, description) : null,
              h(Members, { row }),
              hint ? h('div', { className: 'bt-tc-hint' }, hint) : null,
              isDsh && row.globalAllowed === true && !checked ? h('div', { className: 'bt-tc-hint' }, t('From team allowlist')) : null,
              isDsh && dshAssignable && dshAccess !== null && !Array.isArray(dshAccess?.selected) && readOnly !== true ? h('div', { className: 'bt-tc-hint' }, t('This Bot still uses legacy DSH rules.')) : null),
            h('div', { className: 'bt-tc-row-actions' },
              dshAssignable ? h('label', { className: 'bt-tc-switch bt-tc-switch-right' },
                h('span', { className: 'bt-tc-switch-label' }, checked ? t('Assigned') : t('Not assigned')),
                h(Switch, {
                  on: checked,
                  label: t('Assign {name} to this Bot', { name: row.name }),
                  disabled: rowDisabled,
                  onChange: next => void toggleDsh(row, next),
                })) : null,
              sharedAssignable ? h(SelectMenu, {
                className: 'bt-tc-select bt-tc-mode-select',
                'aria-label': t('Assignment for {name}', { name: row.name }),
                value: mode,
                disabled: rowDisabled || denied,
                onChange: next => void changeSharedMode(row, next),
                options: options.map(([value, label]) => ({ value, label: t(label) })),
              }) : null,
              canAllowAgain ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: rowDisabled, 'aria-label': `${t('Allow for this Bot')} ${row.name}`, onClick: () => void allowAgain(row) }, t('Allow for this Bot')) : null,
              revocableMissing ? h('button', {
                type: 'button', className: 'bt-soft bt-soft-sm bt-tc-revoke', disabled: rowDisabled,
                'aria-label': `${t('Revoke missing item')} ${row.name}`,
                onClick: () => void toggleDsh(row, false),
              }, t('Revoke missing item')) : null,
              isDsh && !dshAssignable && !revocableMissing ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')) : null,
              !isDsh && !sharedAssignable ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')) : null)),
          legacyConfirm && legacyConfirm.rowId === row.id ? h(LegacyDshConfirm, {
            botName: bot.name ?? '',
            busy: busy || Boolean(legacyConfirm.onConfirmBusy),
            onConfirm: () => void confirmLegacyDsh(),
            onCancel: () => setLegacyConfirm(null),
          }) : null)
      })) : null,
    catalog.data && catalog.loading ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Refreshing…'))) : null,
  )
}

export const TEAM_CAPABILITIES_CSS = `
.bt-tc { display: flex; flex-direction: column; gap: 10px; }
.bt-tc-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.bt-tc-search { position: relative; display: flex; align-items: center; flex: 1 1 220px; min-width: 180px; }
.bt-tc-search-icon { position: absolute; left: 10px; display: flex; color: var(--bt-ink-3); pointer-events: none; }
.bt-tc-search-input { width: 100%; padding-left: 30px; }
.bt-tc-select { flex: 0 1 auto; min-width: 110px; max-width: 190px; }
.bt-tc-list { display: flex; flex-direction: column; }
.bt-tc-row { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--bt-line); }
.bt-tc-row:last-child { border-bottom: 0; }
.bt-tc-row[data-paused="true"] { opacity: 0.78; }
.bt-tc-row-main { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.bt-tc-row-info { min-width: 0; flex: 1 1 220px; display: flex; flex-direction: column; gap: 4px; }
.bt-tc-row-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.bt-tc-name { font-weight: 600; color: var(--bt-ink); overflow-wrap: anywhere; }
.bt-tc-label { color: var(--bt-ink-2); font-size: 0.92em; }
.bt-tc-badge { white-space: nowrap; }
.bt-tc-badge[data-source="dsh"] { border-color: var(--bt-accent); color: var(--bt-accent); }
.bt-tc-badge-paused { color: var(--bt-danger); }
.bt-tc-badge-blocked { color: var(--bt-danger); }
.bt-tc-desc { color: var(--bt-ink-2); font-size: 0.92em; overflow-wrap: anywhere; }
.bt-tc-members { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 0.86em; color: var(--bt-ink-3); }
.bt-tc-members-label { margin-right: 2px; }
.bt-tc-member { overflow-wrap: anywhere; }
.bt-tc-member-blocked { color: var(--bt-danger); }
.bt-tc-hint { color: var(--bt-ink-3); font-size: 0.86em; }
.bt-tc-hint-blocked { color: var(--bt-danger); }
.bt-tc-assigned-line { margin-top: 2px; }
.bt-tc-assigned { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.bt-tc-bot-chip[data-denied="true"], .bt-tc-bot-chip-denied { color: var(--bt-danger); }
.bt-tc-row-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.bt-tc-bots { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; margin: 2px 0 4px; border: 1px solid var(--bt-line); border-radius: 10px; background: var(--bt-card); }
.bt-tc-bot-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 4px 0; }
.bt-tc-bot-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.bt-tc-bot-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
.bt-tc-switch { display: inline-flex; align-items: center; gap: 6px; }
.bt-tc-switch-label { color: var(--bt-ink-2); font-size: 0.88em; white-space: nowrap; }
.bt-tc-switch-deny .bt-tc-switch-label { color: var(--bt-danger); }
.bt-tc-switch-right { justify-content: flex-end; }
.bt-tc-error { color: var(--bt-danger); font-size: 0.9em; }
.bt-tc-catalog-error { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.bt-tc-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.bt-tc-drawer { gap: 8px; }
.bt-tc-pick-row { padding: 10px 2px; }
.bt-tc-advanced { margin-top: 10px; border: 1px solid var(--bt-line); border-radius: 12px; padding: 8px 12px; }
.bt-tc-advanced > summary { cursor: pointer; font-weight: 600; color: var(--bt-ink-2); padding: 4px 0; }
.bt-tc-advanced > summary:hover { color: var(--bt-ink); }
.bt-tc-advanced[open] > summary { margin-bottom: 8px; }
.bt-tc-confirm { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--bt-accent); border-radius: 10px; background: var(--bt-card); }
.bt-tc-allow-line { margin-top: 2px; }
.bt-tc-allow { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.bt-tc-allow-hint { overflow-wrap: anywhere; }
.bt-tc-allow-confirm { margin: 2px 0 4px; }
.bt-tc-badge-global { border-color: var(--bt-accent); color: var(--bt-accent); }
.bt-tc-bot-chip-global { color: var(--bt-accent); }
.bt-tc-confirm-text { margin: 0; color: var(--bt-ink-2); font-size: 0.9em; line-height: 1.5; }
.bt-tc-confirm-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.bt-tc-confirm-save { font-weight: 600; }
@media (max-width: 640px) {
  .bt-tc-row-main { flex-direction: column; }
  .bt-tc-row-actions { justify-content: flex-start; }
  .bt-tc-select { max-width: none; flex: 1 1 130px; }
}
`

/**
 * Creation-flow helper: pick rows from the same team catalogue before a Bot exists.
 * `value` / `onChange` are arrays of canonical row ids (shared rows: `${source}:${kind}:${name}`,
 * DSH rows: `dsh:tool:<name>` / `dsh:skill:<name>` / `dsh:mcp:<server>`). It performs no writes.
 */
export function TeamCapabilityDraftPicker({ value = [], onChange, roster, catalog, disabled = false }) {
  const readOnly = disabled || Boolean(roster?.readOnly)
  const [q, setQ] = useState('')
  const [source, setSource] = useState('all')
  const [view, setView] = useState('all')
  const selected = new Set(Array.isArray(value) ? value : [])
  const rows = filterCapabilityRows(catalog.rows, { q, source }).filter(row => {
    if (view === 'selected') return selected.has(row.id)
    if (view === 'unselected') return !selected.has(row.id)
    return true
  })
  const statusOptions = [['all', t('All')], ['selected', t('Selected')], ['unselected', t('Not selected')]]
  const isSelectable = row => isDshRow(row)
    ? isDshAssignableRow(row)
    : isSharedAssignableRow(row)
  const toggle = (row, on) => {
    if (readOnly || !isSelectable(row)) return
    const next = new Set(selected)
    if (on) next.add(row.id)
    else next.delete(row.id)
    onChange?.(Array.from(next))
  }
  return h('section', { className: 'bt-set-section bt-tc bt-tc-draft-picker', 'data-team-capabilities-draft': '' },
    h('div', { className: 'bt-tc-head' },
      h('h3', null, t('Capabilities')),
      h('span', { className: 'bt-set-hint' }, t('Choose from the same team capability collection.'))),
    h(Toolbar, { q, setQ, source, setSource, status: view, setStatus: setView, statusOptions }),
    h(CatalogError, { error: catalog.error, onRetry: catalog.reload }),
    catalog.loading && !catalog.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    catalog.data && rows.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, catalog.rows.length === 0 ? t('No capabilities yet') : t('No matching capabilities'))) : null,
    catalog.data && rows.length > 0 ? h('div', { className: 'bt-tc-list' },
      rows.map(row => {
        const selectable = isSelectable(row)
        const checked = selected.has(row.id)
        const description = row.description || row.meta?.description || ''
        return h('div', {
          key: row.id,
          className: 'bt-tc-row bt-tc-pick-row',
          'data-capability-id': row.id,
          'data-kind': row.kind,
          'data-source': row.source,
          'data-status': row.status,
          'data-paused': row.teamDisabled ? 'true' : undefined,
        },
          h('div', { className: 'bt-tc-row-main' },
            h('div', { className: 'bt-tc-row-info' },
              h('div', { className: 'bt-tc-row-title' },
                h('span', { className: 'bt-tc-name' }, row.name),
                row.label && row.label !== row.name ? h('span', { className: 'bt-tc-label' }, row.label) : null,
                h('span', { className: 'bt-tag bt-tc-badge', 'data-kind': row.kind }, capabilityKindLabel(row.kind)),
                h('span', { className: 'bt-tag bt-tc-badge', 'data-source': row.source }, capabilitySourceLabel(row.source)),
                row.status && row.status !== 'active' ? h('span', { className: 'bt-tag bt-tc-badge', 'data-status': row.status }, capabilityStatusLabel(row.status)) : null,
                row.teamDisabled ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-paused', 'data-paused': 'team' }, t('Paused by team')) : null),
              description ? h('div', { className: 'bt-tc-desc' }, description) : null,
              h(Members, { row })),
            h('div', { className: 'bt-tc-row-actions' },
              selectable ? h(Switch, {
                on: checked,
                label: t('Select {name}', { name: row.name }),
                disabled: readOnly,
                onChange: next => toggle(row, next),
              }) : h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')))))
      })) : null,
    catalog.data && catalog.loading ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Refreshing…'))) : null,
  )
}
