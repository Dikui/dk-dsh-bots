import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  SearchIcon,
  WarnIcon,
} from './icons.js'
import { SelectMenu, Switch } from './ui/controls.js'
import {
  Badges,
  CatalogError,
  ErrorLine,
  LegacyDshConfirm,
  Members,
  SystemLimitsDisclosure,
  blockedHint,
  capabilityModeForBot,
  clearLegacyDshOverrides,
  detectLegacyDshOverrides,
  dshToolDenyState,
  filterCapabilityRows,
  isDshAssignableRow,
  isDshRow,
  isDshRowEffectiveOn,
  isRowAssignedToBot,
  isRowDeniedForBot,
  isSharedAssignableRow,
  isSystemHiddenRow,
  isWorkspaceDefaultRow,
  legacyDshSelectedFromRows,
  sharedAssignmentMode,
  toggleDshSelection,
  toggleDshToolDeny,
  unwrapDescribe,
  useTeamCatalog,
} from './capability-catalog-model.js'

const KIND_PILLS = [
  ['all', 'All'],
  ['mcp', 'MCP'],
  ['pack', 'Packs'],
  ['skill', 'Skills'],
  ['tool', 'Tools'],
]

const WORKSPACE_FOLD_THRESHOLD = 3

function KindPills({ value, onChange }) {
  return h('div', { className: 'bt-tc-pills', role: 'group', 'aria-label': t('Type') },
    KIND_PILLS.map(([id, label]) => h('button', {
      key: id,
      type: 'button',
      className: 'bt-tc-pill',
      'aria-pressed': value === id,
      onClick: () => onChange(id),
    }, t(label))))
}

function SearchBox({ value, onChange }) {
  return h('div', { className: 'bt-tc-search' },
    h('span', { className: 'bt-tc-search-icon', 'aria-hidden': true }, h(SearchIcon)),
    h('input', {
      type: 'search',
      className: 'bt-input bt-tc-search-input',
      value,
      placeholder: t('Search capabilities'),
      'aria-label': t('Search capabilities'),
      onChange: event => onChange(event.target.value),
    }))
}

function extKindLabel(kind) {
  return kind === 'mcp-tool' ? t('Tool') : kind === 'skill' ? t('Skill') : String(kind ?? '')
}

function matchesExtEntry(entry, row) {
  return Boolean(entry && row && (entry.capability === row.name || entry.key === row.name))
}

function ExtMemberRows({ list, pending, busy, readOnly, canDecide, onReview, showMeta = false }) {
  return list.map(entry => h('div', {
    key: entry.key,
    className: pending ? 'bt-tc-ext-row bt-tc-ext-row-pending' : 'bt-tc-ext-row',
    'data-ext-key': entry.key,
  },
  h('div', { className: 'bt-tc-ext-info' },
    h('div', { className: 'bt-tc-row-title' },
      showMeta ? h('span', { className: 'bt-set-hint' }, `${extKindLabel(entry.kind)}${entry.capability || entry.source ? ` · ${entry.capability || entry.source}` : ''}`) : null,
      h('code', null, entry.key),
      entry.digest ? h('code', { className: 'bt-set-hint', title: entry.digest }, entry.digest.slice(0, 12)) : null,
      entry.changed ? h('span', { className: 'bt-tag bt-tc-badge' }, t('Changed')) : null,
      entry.missing ? h('span', { className: 'bt-tag bt-tc-badge' }, t('Unavailable')) : null),
    h('div', { className: 'bt-tc-hint' },
      pending ? t('First-time use or source changed; approve to enable.') : t('Approved for current snapshot.'))),
  h('div', { className: 'bt-tc-row-actions' },
    pending ? h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: busy || readOnly || !canDecide || !entry.digest || entry.missing,
      onClick: () => void onReview(entry, true),
    }, t('Approve')) : null,
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: busy || readOnly || !canDecide,
      onClick: () => void onReview(entry, false),
    }, t('Revoke')))))
}

export function TeamCapabilityPicker(props) {
  const ownCatalog = useTeamCatalog(props.catalog ? null : props.actions, props.roster?.revision)
  return h(CapabilityPickerBody, { ...props, catalog: props.catalog ?? ownCatalog })
}

function CapabilityPickerBody({
  bot,
  roster,
  actions,
  run,
  disabled = false,
  drawer = false,
  heading = null,
  catalog,
  describeData = null,
  hardConflictTools = [],
}) {
  const readOnly = disabled || Boolean(roster?.readOnly)
  const botId = bot?.id
  const [subView, setSubView] = useState('enabled')
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('all')
  const [addQ, setAddQ] = useState('')
  const [addKind, setAddKind] = useState('all')
  const [addSource, setAddSource] = useState('all')
  const [notAddedOnly, setNotAddedOnly] = useState(true)
  const [wsOpen, setWsOpen] = useState(false)
  const [extOpenMap, setExtOpenMap] = useState({})
  const [extSummary, setExtSummary] = useState(null)
  const [extBusy, setExtBusy] = useState(false)
  const [extError, setExtError] = useState('')
  const [pendingRow, setPendingRow] = useState('')
  const [modeOverrides, setModeOverrides] = useState({})
  const [denyCleared, setDenyCleared] = useState({})
  const [denyOverrides, setDenyOverrides] = useState({})
  const [dshOverrides, setDshOverrides] = useState({})
  const [dshAccess, setDshAccess] = useState(null)
  const [dshRevision, setDshRevision] = useState(null)
  const [dshLoading, setDshLoading] = useState(false)
  const [needsFreshDescribe, setNeedsFreshDescribe] = useState(false)
  const [localHardConflicts, setLocalHardConflicts] = useState([])
  const [legacyConfirm, setLegacyConfirm] = useState(null)
  const [error, setError] = useState('')
  const lastDescribeRef = useRef(undefined)
  const otherExtRef = useRef(null)
  const pendingRowRefs = useRef(new Map())
  const scrollTargetsRef = useRef({ firstPendingRowId: null, hasUnmatchedPending: false })
  const [pendingScrollNonce, setPendingScrollNonce] = useState(0)
  const dshRowsPresent = catalog.rows.some(row => isDshRow(row))

  // Reset per-Bot state before syncing `describeData` or fetching new snapshots.
  useEffect(() => {
    lastDescribeRef.current = undefined
    setSubView('enabled')
    setQ('')
    setKind('all')
    setAddQ('')
    setAddKind('all')
    setAddSource('all')
    setNotAddedOnly(true)
    setWsOpen(false)
    setExtOpenMap({})
    setExtSummary(null)
    setExtBusy(false)
    setExtError('')
    setPendingRow('')
    setModeOverrides({})
    setDenyCleared({})
    setDenyOverrides({})
    setDshOverrides({})
    setDshAccess(null)
    setDshRevision(null)
    setNeedsFreshDescribe(false)
    setLocalHardConflicts([])
    setLegacyConfirm(null)
    setError('')
    pendingRowRefs.current.clear()
    setPendingScrollNonce(0)
  }, [botId])

  // Seed DSH access state when caller supplies `describeData` (ignoring unchanged refs
  // so a stale parent prop never clobbers a fresher post-`updateBot` read).
  useEffect(() => {
    if (describeData === null || describeData === undefined) {
      lastDescribeRef.current = describeData
      return
    }
    if (describeData.id !== undefined && describeData.id !== botId) return
    if (describeData === lastDescribeRef.current) return
    lastDescribeRef.current = describeData
    if (describeData.dshAccess && typeof describeData.dshAccess === 'object') {
      setDshAccess(describeData.dshAccess)
      setDshRevision(Number.isInteger(describeData.dshAccessRevision) ? describeData.dshAccessRevision : null)
      setNeedsFreshDescribe(false)
    }
    if (Array.isArray(describeData.equipment?.hardConflictTools)) {
      setLocalHardConflicts(describeData.equipment.hardConflictTools)
    }
  }, [botId, describeData])

  // Preload `describeBot(botId)` when no fresh `describeData` was supplied and DSH rows exist.
  useEffect(() => {
    if (!botId || !dshRowsPresent || dshAccess !== null) return undefined
    if (!needsFreshDescribe && describeData?.dshAccess && typeof describeData.dshAccess === 'object' && (describeData.id === undefined || describeData.id === botId)) return undefined
    if (typeof actions?.describeBot !== 'function') {
      setDshAccess(bot?.dshAccess && typeof bot.dshAccess === 'object' ? bot.dshAccess : {})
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
        setNeedsFreshDescribe(false)
        if (Array.isArray(data?.equipment?.hardConflictTools)) {
          setLocalHardConflicts(data.equipment.hardConflictTools)
        }
      }, failure => {
        if (!cancelled) setError(failure?.message ?? String(failure))
      })
      .finally(() => { if (!cancelled) setDshLoading(false) })
    return () => { cancelled = true }
  }, [botId, dshRowsPresent, dshAccess, needsFreshDescribe, describeData, actions])

  // Background-load extension grants summary on mount and roster revision changes.
  useEffect(() => {
    if (!botId || typeof actions?.listExtensionGrants !== 'function') return undefined
    let cancelled = false
    Promise.resolve()
      .then(() => actions.listExtensionGrants(botId))
      .then(raw => {
        if (cancelled) return
        const result = unwrapDescribe(raw)
        if (result?.botId === botId && result.summary) setExtSummary(result.summary)
      }, () => {})
    return () => { cancelled = true }
  }, [botId, actions, roster?.revision])

  useEffect(() => {
    if (pendingScrollNonce === 0) return
    const { firstPendingRowId, hasUnmatchedPending } = scrollTargetsRef.current
    const target = (firstPendingRowId ? pendingRowRefs.current.get(firstPendingRowId) : null)
      ?? (hasUnmatchedPending ? otherExtRef.current : null)
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }, [pendingScrollNonce])

  if (!bot) return null

  const invoke = async work => {
    const promise = Promise.resolve().then(work)
    return run ? run(promise) : promise
  }

  const refreshDescribeAfterWrite = async () => {
    let stored = null
    let storedRevision = null
    if (typeof actions?.describeBot === 'function') {
      try {
        const value = unwrapDescribe(await actions.describeBot(botId))
        const access = value?.dshAccess
        if (access && typeof access === 'object') stored = access
        storedRevision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : null
        if (Array.isArray(value?.equipment?.hardConflictTools)) {
          setLocalHardConflicts(value.equipment.hardConflictTools)
        }
      } catch {
        stored = null
      }
    }
    setDshAccess(stored)
    setDshRevision(storedRevision)
    setNeedsFreshDescribe(stored === null)
  }

  const ensureDshAccess = async () => {
    if (dshAccess !== null) return { raw: dshAccess, revision: dshRevision }
    setDshLoading(true)
    try {
      let raw
      let revision = null
      if (typeof actions?.describeBot === 'function') {
        const value = unwrapDescribe(await actions.describeBot(botId))
        raw = value?.dshAccess ?? bot.dshAccess ?? {}
        revision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : null
        if (Array.isArray(value?.equipment?.hardConflictTools)) {
          setLocalHardConflicts(value.equipment.hardConflictTools)
        }
      } else {
        raw = bot.dshAccess ?? {}
      }
      const normalizedRaw = raw && typeof raw === 'object' ? raw : {}
      setDshAccess(normalizedRaw)
      setDshRevision(revision)
      setNeedsFreshDescribe(false)
      return { raw: normalizedRaw, revision }
    } finally {
      setDshLoading(false)
    }
  }

  const dshDenyStateOf = row => (
    isDshRow(row) && row.kind === 'tool' && dshAccess !== null
      ? dshToolDenyState(dshAccess, row.name)
      : { denied: false, exactDenied: false, wildcardDenied: false, matchingPatterns: [] }
  )

  const deniedFor = row => {
    if (Object.hasOwn(denyOverrides, row.id)) return denyOverrides[row.id]
    if (isDshRow(row)) {
      if (row.kind === 'tool' && dshAccess !== null) return dshDenyStateOf(row).denied
      return isRowDeniedForBot(row, botId) && !denyCleared[row.id]
    }
    return isRowDeniedForBot(row, botId) && !denyCleared[row.id]
  }

  const assignedFor = row => {
    if (isDshRow(row)) {
      if (Object.hasOwn(dshOverrides, row.id)) return dshOverrides[row.id]
      return isDshRowEffectiveOn(row, dshAccess, botId)
    }
    if (Object.hasOwn(modeOverrides, row.id)) return modeOverrides[row.id] !== 'off'
    if (isRowDeniedForBot(row, botId) && denyCleared[row.id]) return false
    return isRowAssignedToBot(row, botId)
  }

  const modeFor = row => {
    if (Object.hasOwn(modeOverrides, row.id)) return modeOverrides[row.id]
    if (deniedFor(row)) return 'off'
    return capabilityModeForBot(row, botId)
  }

  const anyPending = Boolean(pendingRow) || dshLoading || Boolean(legacyConfirm)
  const canDecideExt = typeof actions?.decideExtensionGrants === 'function' || typeof actions?.decideExtensionGrant === 'function'

  const loadExtSummary = async () => {
    if (typeof actions?.listExtensionGrants !== 'function') return
    setExtBusy(true)
    setExtError('')
    try {
      const result = unwrapDescribe(await actions.listExtensionGrants(botId))
      if (result?.botId !== botId || !result.summary) throw new Error(t('Unavailable'))
      setExtSummary(result.summary)
    } catch (failure) {
      setExtError(failure?.message || String(failure))
    } finally {
      setExtBusy(false)
    }
  }

  const reviewExtensions = async (entries, approve) => {
    if (extBusy || readOnly || !canDecideExt) return
    const targets = (Array.isArray(entries) ? entries : []).filter(entry => entry && (!approve || (entry.digest && !entry.missing)))
    if (targets.length === 0) return
    setExtBusy(true)
    setExtError('')
    try {
      let result = null
      if (typeof actions?.decideExtensionGrants === 'function') {
        result = unwrapDescribe(await actions.decideExtensionGrants(botId, targets, approve))
      } else {
        for (const entry of targets) {
          result = unwrapDescribe(await actions.decideExtensionGrant(botId, entry, approve))
          if (result?.botId !== botId || !result.summary) throw new Error(t('Unavailable'))
        }
      }
      if (result?.botId !== botId || !result.summary) throw new Error(t('Unavailable'))
      setExtSummary(result.summary)
      if (approve && targets.some(entry => !result.summary.members.some(item => item.key === entry.key))) {
        setExtError(t('The source changed. Review the current version before approving.'))
      }
    } catch (failure) {
      setExtError(failure?.message || String(failure))
    } finally {
      setExtBusy(false)
    }
  }

  const reviewExtension = async (entry, approve) => {
    if (extBusy) return
    if (!entry) { await loadExtSummary(); return }
    await reviewExtensions([entry], approve)
  }

  const changeSharedMode = async (row, nextMode) => {
    if (readOnly || anyPending) return
    if (nextMode === modeFor(row)) return
    if (typeof actions?.setBotCapability !== 'function') { setError(t('Could not update capabilities.')); return }
    setPendingRow(row.id)
    setModeOverrides(previous => ({ ...previous, [row.id]: nextMode }))
    setError('')
    try {
      const result = await invoke(() => actions.setBotCapability(botId, row.name, nextMode !== 'off', nextMode === 'catalog' ? 'catalog' : 'always'))
      if (result === false) throw new Error(t('The change was rejected.'))
    } catch (failure) {
      setModeOverrides(previous => { const next = { ...previous }; delete next[row.id]; return next })
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const allowSharedAgain = async row => {
    if (readOnly || anyPending || typeof actions?.setBotCapabilityDenied !== 'function') return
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
      // Legacy Bot conversion always starts empty (`[]`), never carrying over inherited rows.
      const initial = legacyDshSelectedFromRows(catalog.rows, botId)
      const next = toggleDshSelection(raw, row.id, on, initial, { globalAllowed: row.globalAllowed === true, toolName: row.name })
      const patch = Number.isInteger(revision) ? { dshAccess: next, dshAccessExpectedRevision: revision } : { dshAccess: next }
      const result = await invoke(() => actions.updateBot(botId, patch))
      if (result === false) throw new Error(t('The change was rejected.'))
      // Re-read the host-expanded selection instead of caching our request copy.
      await refreshDescribeAfterWrite()
      setDshOverrides(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
    } catch (failure) {
      setDshOverrides(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
      setDshAccess(null)
      setDshRevision(null)
      setNeedsFreshDescribe(true)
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
    let current
    try {
      current = await ensureDshAccess()
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      return
    }
    if (on && row.kind === 'tool' && dshToolDenyState(current.raw, row.name).wildcardDenied) {
      setError(t('Blocked for this Bot by its personal deny list.'))
      return
    }
    if (!Array.isArray(current.raw?.selected)) {
      setLegacyConfirm({ rowId: row.id, on, raw: current.raw, revision: current.revision })
      return
    }
    await commitDsh(row, on, current.raw, current.revision)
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

  const toggleDshDeny = async (row, nextDenied) => {
    if (readOnly || anyPending) return
    if (typeof actions?.updateBot !== 'function') { setError(t('Could not update DSH access settings.')); return }
    setError('')
    let current
    try {
      current = await ensureDshAccess()
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      return
    }
    if (!nextDenied && dshToolDenyState(current.raw, row.name).wildcardDenied) {
      setError(t('Blocked for this Bot by its personal deny list.'))
      return
    }
    setPendingRow(row.id)
    setDenyOverrides(previous => ({ ...previous, [row.id]: nextDenied }))
    setDenyCleared(previous => {
      const nextMap = { ...previous }
      if (nextDenied) delete nextMap[row.id]
      else nextMap[row.id] = true
      return nextMap
    })
    try {
      const next = toggleDshToolDeny(current.raw, row.name, nextDenied)
      const patch = Number.isInteger(current.revision)
        ? { dshAccess: next, dshAccessExpectedRevision: current.revision }
        : { dshAccess: next }
      const result = await invoke(() => actions.updateBot(botId, patch))
      if (result === false) throw new Error(t('The change was rejected.'))
      await refreshDescribeAfterWrite()
      setDenyOverrides(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
    } catch (failure) {
      setDenyOverrides(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
      setDenyCleared(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
      setDshAccess(null)
      setDshRevision(null)
      setNeedsFreshDescribe(true)
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const handleClearLegacyOverrides = async () => {
    if (readOnly || anyPending) return
    if (typeof actions?.updateBot !== 'function') { setError(t('Could not update DSH access settings.')); return }
    setError('')
    let current
    try {
      current = await ensureDshAccess()
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      return
    }
    setPendingRow('__legacy_overrides__')
    try {
      const next = clearLegacyDshOverrides(current.raw, catalog.rows)
      const patch = Number.isInteger(current.revision)
        ? { dshAccess: next, dshAccessExpectedRevision: current.revision }
        : { dshAccess: next }
      const result = await invoke(() => actions.updateBot(botId, patch))
      if (result === false) throw new Error(t('The change was rejected.'))
      await refreshDescribeAfterWrite()
      setDenyOverrides({})
      setDenyCleared({})
    } catch (failure) {
      setDshAccess(null)
      setDshRevision(null)
      setNeedsFreshDescribe(true)
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const visibleCatalogRows = catalog.rows.filter(row => !isSystemHiddenRow(row))
  const enabledRows = visibleCatalogRows.filter(row => {
    const isDsh = isDshRow(row)
    const assigned = assignedFor(row)
    const denied = deniedFor(row)
    const revocableMissing = isDsh && row.meta?.revocable === true && assigned
    return assigned || (isDsh && row.globalAllowed === true) || denied || revocableMissing
  })
  const enabledEffectiveCount = enabledRows.filter(row => !deniedFor(row) && !row.teamDisabled && row.status !== 'missing').length

  const extPendingList = Array.isArray(extSummary?.pending) ? extSummary.pending : []
  const extApprovedList = Array.isArray(extSummary?.members) ? extSummary.members : []
  const matchedPendingKeys = new Set()
  const matchedApprovedKeys = new Set()
  const rowExtMap = new Map()
  for (const row of enabledRows) {
    const pendingItems = extPendingList.filter(entry => matchesExtEntry(entry, row))
    const approvedItems = extApprovedList.filter(entry => matchesExtEntry(entry, row))
    if (pendingItems.length > 0 || approvedItems.length > 0) {
      rowExtMap.set(row.id, { pending: pendingItems, approved: approvedItems })
      for (const entry of pendingItems) matchedPendingKeys.add(entry.key)
      for (const entry of approvedItems) matchedApprovedKeys.add(entry.key)
    }
  }
  const unmatchedPending = extPendingList.filter(entry => !matchedPendingKeys.has(entry.key))
  const unmatchedApproved = extApprovedList.filter(entry => !matchedApprovedKeys.has(entry.key))
  const hasUnmatchedExt = unmatchedPending.length > 0 || unmatchedApproved.length > 0

  const filteredEnabled = filterCapabilityRows(enabledRows, { q, kind })
  const canFoldWorkspace = q.trim() === '' && (kind === 'all' || kind === 'tool')
  const candidateWsRows = canFoldWorkspace
    ? filteredEnabled.filter(row => (
        isWorkspaceDefaultRow(row)
        && !deniedFor(row)
        && !row.teamDisabled
        && row.status !== 'missing'
        && !rowExtMap.has(row.id)
      ))
    : []
  const foldWorkspace = candidateWsRows.length > WORKSPACE_FOLD_THRESHOLD
  const wsIdSet = new Set(foldWorkspace ? candidateWsRows.map(row => row.id) : [])
  const displayEnabledRows = foldWorkspace
    ? filteredEnabled.filter(row => !wsIdSet.has(row.id))
    : filteredEnabled

  const assignableRows = visibleCatalogRows.filter(row => isDshRow(row) ? isDshAssignableRow(row) : isSharedAssignableRow(row))
  const filteredAddRows = filterCapabilityRows(assignableRows, {
    q: addQ,
    kind: addKind,
    source: addSource === 'dsh' ? 'dsh' : 'all',
  }).filter(row => {
    if (addSource === 'team' && isDshRow(row)) return false
    if (notAddedOnly && (assignedFor(row) || deniedFor(row) || (isDshRow(row) && row.globalAllowed === true))) return false
    return true
  })

  const legacyInfo = dshAccess !== null ? detectLegacyDshOverrides(dshAccess, catalog.rows) : { hasLegacy: false }
  const legacySummaryParts = []
  if (legacyInfo.skillsDisabled) legacySummaryParts.push(t('DSH skills'))
  if (legacyInfo.extraDenyRules?.length > 0) {
    legacySummaryParts.push(t('{count} manual deny rules', { count: legacyInfo.extraDenyRules.length }))
  }
  const legacySummaryText = legacySummaryParts.join(' · ')

  const mergedHardConflicts = [
    ...(Array.isArray(hardConflictTools) ? hardConflictTools : []),
    ...localHardConflicts,
  ]

  const firstPendingRowId = displayEnabledRows.find(row => (rowExtMap.get(row.id)?.pending?.length ?? 0) > 0)?.id
    ?? enabledRows.find(row => (rowExtMap.get(row.id)?.pending?.length ?? 0) > 0)?.id
    ?? null
  scrollTargetsRef.current = { firstPendingRowId, hasUnmatchedPending: unmatchedPending.length > 0 }

  const reviewPendingClick = () => {
    setSubView('enabled')
    setQ('')
    setKind('all')
    setExtOpenMap(previous => {
      const next = { ...previous }
      for (const [id, info] of rowExtMap.entries()) {
        if (info.pending.length > 0) next[id] = true
      }
      return next
    })
    setPendingScrollNonce(n => n + 1)
  }

  const renderLegacyConfirm = row => legacyConfirm && legacyConfirm.rowId === row.id
    ? h(LegacyDshConfirm, {
        botName: bot.name ?? '',
        busy: anyPending,
        onConfirm: () => void confirmLegacyDsh(),
        onCancel: () => setLegacyConfirm(null),
      })
    : null

  const renderRow = (row, { inAddView = false } = {}) => {
    const isDsh = isDshRow(row)
    const sharedAssignable = isSharedAssignableRow(row)
    const dshAssignable = isDshAssignableRow(row)
    const rowDisabled = readOnly || anyPending
    const revocableMissing = isDsh && !dshAssignable && row.meta?.revocable === true && assignedFor(row)
    const denied = deniedFor(row)
    const dshDeny = dshDenyStateOf(row)
    const dshWildcardDenied = dshDeny.wildcardDenied
    const isAllowlisted = isDsh && row.globalAllowed === true
    const checked = isDsh ? assignedFor(row) : false
    const mode = sharedAssignable ? modeFor(row) : 'off'
    const description = row.description || row.meta?.description || ''
    const extInfo = !inAddView ? rowExtMap.get(row.id) : null
    const rowPendingExt = extInfo?.pending ?? []
    const rowApprovedExt = extInfo?.approved ?? []
    const extOpen = Boolean(extOpenMap[row.id])
    const approvablePending = rowPendingExt.filter(entry => entry.digest && !entry.missing)
    const hint = row.teamDisabled
      ? t('Paused by team. You can configure it now; it takes effect after the team restores it.')
      : denied
        ? t('Blocked for this Bot by its personal deny list.')
        : !isDsh && row.status === 'blocked'
          ? blockedHint(row)
          : isAllowlisted && !inAddView
            ? t('From team allowlist')
            : ''
    const catalogOnly = sharedAssignmentMode(row) === 'catalog'
    const options = catalogOnly
      ? [['catalog', 'In catalog'], ['off', 'Off']]
      : [['always', 'Always on'], ['catalog', 'In catalog'], ['off', 'Off']]
    const canAllowShared = !isDsh && denied && !readOnly && !anyPending && typeof actions?.setBotCapabilityDenied === 'function'
    const canToggleAllowlistDeny = !inAddView && typeof actions?.updateBot === 'function' && (isAllowlisted || (isDsh && denied && dshAccess !== null && dshDeny.exactDenied))
    const rowClass = [
      'bt-tc-row bt-tc-pick-row',
      denied ? 'bt-tc-row-denied' : '',
      rowPendingExt.length > 0 ? 'bt-tc-row-pending' : '',
    ].filter(Boolean).join(' ')

    return h('div', {
      key: row.id,
      ref: !inAddView
        ? node => {
            if (node) pendingRowRefs.current.set(row.id, node)
            else pendingRowRefs.current.delete(row.id)
          }
        : undefined,
      className: rowClass,
      'data-capability-id': row.id,
      'data-kind': row.kind,
      'data-source': row.source,
      'data-status': row.status,
      'data-paused': row.teamDisabled ? 'true' : undefined,
      'data-denied': denied ? 'true' : undefined,
      'data-pending-ext': rowPendingExt.length > 0 ? 'true' : undefined,
    },
    h('div', { className: 'bt-tc-row-main' },
      h('div', { className: 'bt-tc-row-info' },
        h('div', { className: 'bt-tc-row-title' },
          h('span', { className: 'bt-tc-name' }, row.name),
          row.label && row.label !== row.name ? h('span', { className: 'bt-tc-label' }, row.label) : null,
          h(Badges, { row }),
          isAllowlisted ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-global', 'data-global-badge': 'true' }, t('Team allowlist')) : null,
          denied ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-blocked' }, t('Blocked for this Bot')) : null),
        description ? h('div', { className: 'bt-tc-desc' }, description) : null,
        h(Members, { row, collapsible: true }),
        hint ? h('div', { className: denied ? 'bt-tc-hint bt-tc-hint-blocked' : 'bt-tc-hint' }, hint) : null),
      h('div', { className: 'bt-tc-row-actions' },
        inAddView && isAllowlisted && !denied ? h(Fragment, null,
          h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-global' }, t('Included via team allowlist')),
          h('span', { className: 'bt-tag bt-tc-badge' }, t('Active'))) : null,
        canToggleAllowlistDeny ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: rowDisabled || (denied && dshWildcardDenied),
          'aria-label': `${denied ? t('Restore access') : t('Block for this Bot')} ${row.name}`,
          onClick: () => void toggleDshDeny(row, !denied),
        }, denied ? t('Restore access') : t('Block for this Bot')) : null,
        dshAssignable && !isAllowlisted ? h('label', { className: 'bt-tc-switch bt-tc-switch-right' },
          h('span', { className: 'bt-tc-switch-label' }, checked ? t('Assigned') : t('Not assigned')),
          h(Switch, {
            on: checked,
            label: t('Assign {name} to this Bot', { name: row.name }),
            disabled: rowDisabled || (dshWildcardDenied && !checked),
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
        canAllowShared ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: rowDisabled,
          'aria-label': `${t('Allow for this Bot')} ${row.name}`,
          onClick: () => void allowSharedAgain(row),
        }, t('Allow for this Bot')) : null,
        revocableMissing ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-tc-revoke',
          disabled: rowDisabled,
          'aria-label': `${t('Revoke missing item')} ${row.name}`,
          onClick: () => void toggleDsh(row, false),
        }, t('Revoke missing item')) : null,
        !isAllowlisted && isDsh && !dshAssignable && !revocableMissing ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')) : null,
        !isDsh && !sharedAssignable ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')) : null)),
    extInfo ? h(Fragment, null,
      h('button', {
        type: 'button',
        className: 'bt-tc-members-toggle',
        'aria-expanded': extOpen,
        onClick: () => setExtOpenMap(previous => ({ ...previous, [row.id]: !previous[row.id] })),
      },
      rowPendingExt.length > 0
        ? t('Pending review ({count})', { count: rowPendingExt.length })
        : t('Extension members ({count})', { count: rowApprovedExt.length }),
      extOpen ? h(ChevronDownIcon) : h(ChevronRightIcon)),
      extOpen ? h('div', { className: 'bt-tc-ext-panel' },
        h(ErrorLine, { error: extError }),
        approvablePending.length > 1 ? h('div', { className: 'bt-tc-head' },
          h('span', { className: 'bt-set-hint' }, t('Pending review ({count})', { count: rowPendingExt.length })),
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            'data-ext-approve-all': row.id,
            disabled: extBusy || readOnly || anyPending || !canDecideExt,
            onClick: () => void reviewExtensions(approvablePending, true),
          }, t('Approve all'))) : null,
        h(ExtMemberRows, { list: rowPendingExt, pending: true, busy: extBusy, readOnly: readOnly || anyPending, canDecide: canDecideExt, onReview: reviewExtension }),
        h(ExtMemberRows, { list: rowApprovedExt, pending: false, busy: extBusy, readOnly: readOnly || anyPending, canDecide: canDecideExt, onReview: reviewExtension })) : null) : null,
    renderLegacyConfirm(row))
  }

  const renderWorkspaceGroup = () => {
    if (!foldWorkspace) return null
    const rowDisabled = readOnly || anyPending
    const groupLegacy = candidateWsRows.find(row => legacyConfirm && legacyConfirm.rowId === row.id) ?? null
    return h('div', { className: 'bt-tc-group', 'data-workspace-tools-group': '' },
      h('button', {
        type: 'button',
        className: 'bt-tc-group-head',
        'aria-expanded': wsOpen,
        onClick: () => setWsOpen(value => !value),
      },
      h('span', { className: 'bt-tc-row-title' },
        h('span', { className: 'bt-tc-name' }, t('Workspace tools')),
        h('span', { className: 'bt-tag bt-tc-badge' }, t('{count} enabled', { count: candidateWsRows.length }))),
      h('span', { className: 'bt-tc-row-actions' },
        h('span', { className: 'bt-set-hint' }, wsOpen ? t('Hide tools') : t('Show tools')),
        wsOpen ? h(ChevronDownIcon) : h(ChevronRightIcon))),
      wsOpen ? h('div', { className: 'bt-tc-tool-grid' },
        candidateWsRows.map(row => {
          const isGlobal = row.globalAllowed === true
          const on = isGlobal ? !deniedFor(row) : assignedFor(row)
          const wildcardBlocked = isGlobal && dshDenyStateOf(row).wildcardDenied
          return h('div', {
            key: row.id,
            className: 'bt-tc-mini-tool',
            'data-capability-id': row.id,
          },
          h('span', { className: 'bt-tc-name', title: row.name }, row.name),
          h(Switch, {
            on,
            label: t('Assign {name} to this Bot', { name: row.name }),
            disabled: rowDisabled || (wildcardBlocked && !on),
            onChange: next => void (isGlobal ? toggleDshDeny(row, !next) : toggleDsh(row, next)),
          }))
        })) : null,
      groupLegacy ? renderLegacyConfirm(groupLegacy) : null)
  }

  const renderOtherExtensions = () => {
    const anyExtPanelOpen = [...rowExtMap.keys()].some(id => Boolean(extOpenMap[id]))
    const showForError = Boolean(extError) && !hasUnmatchedExt && !anyExtPanelOpen && typeof actions?.listExtensionGrants === 'function'
    if (!hasUnmatchedExt && !showForError) return null
    const approvableUnmatched = unmatchedPending.filter(entry => entry.digest && !entry.missing)
    return h('div', { className: 'bt-tc-ext-other', ref: otherExtRef, 'data-ext-other': '' },
      h('div', { className: 'bt-tc-head' },
        h('strong', null, t('Other extension approvals')),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: extBusy,
          onClick: () => void reviewExtension(null, false),
        }, t('Refresh'))),
      h(ErrorLine, { error: extError }),
      unmatchedPending.length > 0 ? h(Fragment, null,
        h('div', { className: 'bt-tc-head' },
          h('span', { className: 'bt-set-hint' }, `${t('Pending')} (${unmatchedPending.length})`),
          approvableUnmatched.length > 1 ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            'data-ext-approve-all': 'other',
            disabled: extBusy || readOnly || anyPending || !canDecideExt,
            onClick: () => void reviewExtensions(approvableUnmatched, true),
          }, t('Approve all')) : null),
        h('div', { className: 'bt-tc-ext-panel' },
          h(ExtMemberRows, { list: unmatchedPending, pending: true, busy: extBusy, readOnly: readOnly || anyPending, canDecide: canDecideExt, onReview: reviewExtension, showMeta: true }))) : null,
      unmatchedApproved.length > 0 ? h(Fragment, null,
        h('div', { className: 'bt-set-hint' }, `${t('Approved')} (${unmatchedApproved.length})`),
        h('div', { className: 'bt-tc-ext-panel' },
          h(ExtMemberRows, { list: unmatchedApproved, pending: false, busy: extBusy, readOnly: readOnly || anyPending, canDecide: canDecideExt, onReview: reviewExtension, showMeta: true }))) : null)
  }

  return h('section', {
    className: drawer ? 'bt-tc bt-tc-picker bt-tc-drawer' : 'bt-set-section bt-tc bt-tc-picker',
    'data-team-capabilities-picker': botId ?? '',
    'data-view': subView,
  },
  subView === 'enabled' ? h('div', { className: 'bt-tc-head' },
    h('h3', { className: drawer ? 'bt-section-title' : null },
      heading !== null ? `${heading} · ${t('Enabled ({count})', { count: enabledEffectiveCount })}` : t('Enabled ({count})', { count: enabledEffectiveCount })),
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm bt-with-icon',
      disabled: readOnly && !catalog.data,
      onClick: () => setSubView('add'),
    }, h(PlusIcon), t('Add capabilities')))
    : h('div', { className: 'bt-tc-head' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-with-icon',
          onClick: () => setSubView('enabled'),
        }, h(ChevronLeftIcon), t('Back to enabled')),
        h('h3', { className: drawer ? 'bt-section-title' : null }, t('Add capabilities'))),

  extPendingList.length > 0 ? h('div', { className: 'bt-tc-banner bt-tc-banner-warn', role: 'status', 'data-banner': 'ext-pending' },
    h('span', { className: 'bt-tc-row-title' },
      h(WarnIcon),
      h('span', null, t('{count} extension changes need review', { count: extPendingList.length }))),
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      onClick: reviewPendingClick,
    }, t('Review'))) : null,

  legacyInfo.hasLegacy ? h('div', { className: 'bt-tc-banner bt-tc-banner-info', role: 'status', 'data-banner': 'legacy-overrides' },
    h('div', { className: 'bt-tc-row-info' },
      h('strong', null, t('Legacy DSH overrides active')),
      h('span', { className: 'bt-set-hint' }, t('This Bot still has legacy DSH overrides ({summary}).', { summary: legacySummaryText }))),
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: readOnly || anyPending,
      onClick: () => void handleClearLegacyOverrides(),
    }, t('Clear legacy overrides'))) : null,

  subView === 'enabled' ? h(Fragment, null,
    h('div', { className: 'bt-tc-toolbar' },
      h(SearchBox, { value: q, onChange: setQ }),
      h(KindPills, { value: kind, onChange: setKind })),
    h(ErrorLine, { error }),
    h(CatalogError, { error: catalog.error, onRetry: catalog.reload }),
    catalog.loading && !catalog.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    catalog.data && filteredEnabled.length === 0 ? h('div', { className: 'bt-set-row' },
      h('span', { className: 'bt-set-hint' },
        enabledRows.length === 0
          ? t('No enabled capabilities yet. Use Add capabilities to grant tools, skills, or MCP servers.')
          : t('No matching capabilities'))) : null,
    catalog.data && (foldWorkspace || displayEnabledRows.length > 0) ? h('div', { className: 'bt-tc-list' },
      renderWorkspaceGroup(),
      displayEnabledRows.map(row => renderRow(row, { inAddView: false }))) : null,
    renderOtherExtensions())
    : h(Fragment, null,
        h('div', { className: 'bt-tc-toolbar' },
          h(SearchBox, { value: addQ, onChange: setAddQ }),
          h(KindPills, { value: addKind, onChange: setAddKind }),
          h(SelectMenu, {
            className: 'bt-tc-select',
            'aria-label': t('Source'),
            value: addSource,
            onChange: setAddSource,
            options: [
              { value: 'all', label: t('All sources') },
              { value: 'team', label: t('Team') },
              { value: 'dsh', label: t('DSH') },
            ],
          }),
          h('label', { className: 'bt-tc-switch' },
            h('span', { className: 'bt-tc-switch-label' }, t('Not added only')),
            h(Switch, {
              on: notAddedOnly,
              label: t('Not added only'),
              onChange: setNotAddedOnly,
            }))),
        h(ErrorLine, { error }),
        h(CatalogError, { error: catalog.error, onRetry: catalog.reload }),
        catalog.loading && !catalog.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
        catalog.data && filteredAddRows.length === 0 ? h('div', { className: 'bt-set-row' },
          h('span', { className: 'bt-set-hint' }, catalog.rows.length === 0 ? t('No capabilities yet') : t('No matching capabilities'))) : null,
        catalog.data && filteredAddRows.length > 0 ? h('div', { className: 'bt-tc-list' },
          filteredAddRows.map(row => renderRow(row, { inAddView: true }))) : null),

  catalog.data && catalog.loading ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Refreshing…'))) : null,
  h(SystemLimitsDisclosure, { catalogRows: catalog.rows, hardConflictTools: mergedHardConflicts }))
}
