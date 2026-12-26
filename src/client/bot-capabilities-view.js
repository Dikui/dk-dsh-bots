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
  Members,
  SystemLimitsDisclosure,
  blockedHint,
  filterCapabilityRows,
  isDshAssignableRow,
  isDshRow,
  isDshRowEffectiveOn,
  isDshToolDeniedInAccess,
  isRowAssignedToBot,
  isRowDeniedForBot,
  isSharedAssignableRow,
  isSystemHiddenRow,
  isWorkspaceDefaultRow,
  toggleDshSelection,
  toggleDshToolDeny,
  unwrapDescribe,
  useTeamCatalog,
} from './capability-catalog-model.js'

const KIND_PILLS = [
  ['all', 'All'],
  ['mcp', 'MCP'],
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
  const [extSummary, setExtSummary] = useState(null)
  const [extBusy, setExtBusy] = useState(false)
  const [extError, setExtError] = useState('')
  const [pendingRow, setPendingRow] = useState('')
  const [sharedOverrides, setSharedOverrides] = useState({})
  const [denyOverrides, setDenyOverrides] = useState({})
  const [dshOverrides, setDshOverrides] = useState({})
  const [dshAccess, setDshAccess] = useState(null)
  const [dshRevision, setDshRevision] = useState(null)
  const [dshLoading, setDshLoading] = useState(false)
  const [needsFreshDescribe, setNeedsFreshDescribe] = useState(false)
  const [localHardConflicts, setLocalHardConflicts] = useState([])
  const [error, setError] = useState('')
  const lastDescribeRef = useRef(undefined)
  const dshRowsPresent = catalog.rows.some(row => isDshRow(row))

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
    setExtSummary(null)
    setExtBusy(false)
    setExtError('')
    setPendingRow('')
    setSharedOverrides({})
    setDenyOverrides({})
    setDshOverrides({})
    setDshAccess(null)
    setDshRevision(null)
    setNeedsFreshDescribe(false)
    setLocalHardConflicts([])
    setError('')
  }, [botId])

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

  const deniedFor = row => {
    if (!isDshRow(row) || row.globalAllowed !== true) return false
    if (Object.hasOwn(denyOverrides, row.id)) return denyOverrides[row.id]
    if (dshAccess !== null) return isDshToolDeniedInAccess(dshAccess, row.name)
    return isRowDeniedForBot(row, botId)
  }

  const assignedFor = row => {
    if (isDshRow(row)) {
      if (row.globalAllowed === true) return !deniedFor(row)
      if (Object.hasOwn(dshOverrides, row.id)) return dshOverrides[row.id]
      return isDshRowEffectiveOn(row, dshAccess, botId)
    }
    if (Object.hasOwn(sharedOverrides, row.id)) return sharedOverrides[row.id]
    return isRowAssignedToBot(row, botId)
  }

  const anyPending = Boolean(pendingRow) || dshLoading
  const canDecideExt = typeof actions?.approveExtensionGrants === 'function' || typeof actions?.decideExtensionGrant === 'function'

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

  const approveEntries = async entries => {
    const actionable = (entries ?? []).filter(entry => entry && entry.digest && !entry.missing)
    if (extBusy || readOnly || !canDecideExt || actionable.length === 0) return
    setExtBusy(true)
    setExtError('')
    try {
      let lastResult = null
      if (typeof actions?.approveExtensionGrants === 'function') {
        lastResult = unwrapDescribe(await actions.approveExtensionGrants(botId, actionable))
      } else {
        for (const entry of actionable) {
          lastResult = unwrapDescribe(await actions.decideExtensionGrant(botId, entry, true))
        }
      }
      if (lastResult?.botId === botId && lastResult.summary) {
        setExtSummary(lastResult.summary)
        const approvedKeys = new Set((lastResult.summary.members ?? []).map(item => item.key))
        if (actionable.some(entry => !approvedKeys.has(entry.key))) {
          setExtError(t('The source changed. Review the current version before approving.'))
        }
      } else {
        await loadExtSummary()
      }
    } catch (failure) {
      setExtError(failure?.message || String(failure))
    } finally {
      setExtBusy(false)
    }
  }

  const reviewSingleExtension = async (entry, approve) => {
    if (approve) {
      await approveEntries([entry])
      return
    }
    if (extBusy || readOnly || typeof actions?.decideExtensionGrant !== 'function') return
    setExtBusy(true)
    setExtError('')
    try {
      const result = unwrapDescribe(await actions.decideExtensionGrant(botId, entry, false))
      if (result?.botId !== botId || !result.summary) throw new Error(t('Unavailable'))
      setExtSummary(result.summary)
    } catch (failure) {
      setExtError(failure?.message || String(failure))
    } finally {
      setExtBusy(false)
    }
  }

  const toggleShared = async (row, nextOn) => {
    if (readOnly || anyPending) return
    if (typeof actions?.setBotCapability !== 'function') { setError(t('Could not update capabilities.')); return }
    setPendingRow(row.id)
    setSharedOverrides(previous => ({ ...previous, [row.id]: nextOn }))
    setError('')
    try {
      const result = await invoke(() => actions.setBotCapability(botId, row.name, nextOn))
      if (result === false) throw new Error(t('The change was rejected.'))
    } catch (failure) {
      setSharedOverrides(previous => { const next = { ...previous }; delete next[row.id]; return next })
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const commitDshPatch = async (row, nextVal, setOverrides, buildNext) => {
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
    setPendingRow(row.id)
    setOverrides(previous => ({ ...previous, [row.id]: nextVal }))
    try {
      const next = buildNext(current.raw)
      const patch = Number.isInteger(current.revision)
        ? { dshAccess: next, dshAccessExpectedRevision: current.revision }
        : { dshAccess: next }
      const result = await invoke(() => actions.updateBot(botId, patch))
      if (result === false) throw new Error(t('The change was rejected.'))
      await refreshDescribeAfterWrite()
      setOverrides(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
    } catch (failure) {
      setOverrides(previous => { const nextMap = { ...previous }; delete nextMap[row.id]; return nextMap })
      setDshAccess(null)
      setDshRevision(null)
      setNeedsFreshDescribe(true)
      setError(failure?.message ?? String(failure))
    } finally {
      setPendingRow('')
      catalog.reload()
    }
  }

  const toggleDsh = (row, on) => commitDshPatch(
    row,
    on,
    setDshOverrides,
    raw => toggleDshSelection(raw, row.id, on, { globalAllowed: false, toolName: row.name }),
  )

  const toggleDshDeny = (row, nextDenied) => commitDshPatch(
    row,
    nextDenied,
    setDenyOverrides,
    raw => toggleDshToolDeny(raw, row.name, nextDenied),
  )

  const visibleCatalogRows = catalog.rows.filter(row => !isSystemHiddenRow(row))
  const enabledRows = visibleCatalogRows.filter(row => {
    const isDsh = isDshRow(row)
    const assigned = assignedFor(row)
    const denied = deniedFor(row)
    const revocableMissing = isDsh && row.meta?.revocable === true && isRowAssignedToBot(row, botId)
    return assigned || (isDsh && row.globalAllowed === true) || denied || revocableMissing
  })
  const enabledEffectiveCount = enabledRows.filter(row => !deniedFor(row) && !row.teamDisabled && row.status !== 'missing').length

  const extPendingList = Array.isArray(extSummary?.pending) ? extSummary.pending : []
  const matchedPendingKeys = new Set()
  const rowExtMap = new Map()
  for (const row of enabledRows) {
    const pendingItems = extPendingList.filter(entry => matchesExtEntry(entry, row))
    if (pendingItems.length > 0) {
      rowExtMap.set(row.id, pendingItems)
      for (const entry of pendingItems) matchedPendingKeys.add(entry.key)
    }
  }
  const unmatchedPending = extPendingList.filter(entry => !matchedPendingKeys.has(entry.key))
  const extMissingMembers = (Array.isArray(extSummary?.members) ? extSummary.members : [])
    .filter(entry => entry && entry.missing && !extPendingList.some(pending => pending && pending.key === entry.key))
  const otherExtEntries = [...unmatchedPending, ...extMissingMembers]
  const actionablePendingCount = extPendingList.filter(entry => entry.digest && !entry.missing).length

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

  const mergedHardConflicts = [
    ...(Array.isArray(hardConflictTools) ? hardConflictTools : []),
    ...localHardConflicts,
  ]

  const pendingCapCount = rowExtMap.size + unmatchedPending.length
  const anyChangedPending = extPendingList.some(entry => entry.changed)

  const renderRow = (row, { inAddView = false } = {}) => {
    const isDsh = isDshRow(row)
    const sharedAssignable = isSharedAssignableRow(row)
    const dshAssignable = isDshAssignableRow(row)
    const rowDisabled = readOnly || anyPending
    const revocableMissing = isDsh && !dshAssignable && row.meta?.revocable === true && isRowAssignedToBot(row, botId)
    const denied = deniedFor(row)
    const isAllowlisted = isDsh && row.globalAllowed === true
    const isOn = assignedFor(row)
    const description = row.description || row.meta?.description || ''
    const rowPendingExt = !inAddView ? (rowExtMap.get(row.id) ?? []) : []
    const hasChangedPending = rowPendingExt.some(entry => entry.changed)
    const canApproveRow = rowPendingExt.some(entry => entry.digest && !entry.missing)
    const hint = row.teamDisabled
      ? t('Paused by team. You can configure it now; it takes effect after the team restores it.')
      : rowPendingExt.length > 0
        ? (hasChangedPending ? t('Source changed; re-approve to keep using it.') : t('Needs approval before this Bot can use it.'))
        : denied
          ? t('Disabled for this Bot')
          : !isDsh && row.status === 'blocked'
            ? blockedHint(row)
            : isAllowlisted && !inAddView
              ? t('From team allowlist')
              : ''
    const rowClass = [
      'bt-tc-row bt-tc-pick-row',
      denied ? 'bt-tc-row-denied' : '',
      rowPendingExt.length > 0 ? 'bt-tc-row-pending' : '',
    ].filter(Boolean).join(' ')

    return h('div', {
      key: row.id,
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
          rowPendingExt.length > 0 ? h('span', { className: 'bt-tag bt-tc-badge' }, hasChangedPending ? t('Needs re-approval') : t('Needs approval')) : null),
        description ? h('div', { className: 'bt-tc-desc' }, description) : null,
        h(Members, { row, collapsible: true }),
        hint ? h('div', { className: denied ? 'bt-tc-hint bt-tc-hint-blocked' : 'bt-tc-hint' }, hint) : null),
      h('div', { className: 'bt-tc-row-actions' },
        inAddView && isAllowlisted && !denied ? h(Fragment, null,
          h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-global' }, t('Included via team allowlist')),
          h('span', { className: 'bt-tag bt-tc-badge' }, t('Active'))) : null,
        rowPendingExt.length > 0 && canApproveRow && canDecideExt ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: rowDisabled || extBusy,
          'aria-label': `${hasChangedPending ? t('Re-approve') : t('Approve')} ${row.name}`,
          onClick: () => void approveEntries(rowPendingExt),
        }, hasChangedPending ? t('Re-approve') : t('Approve')) : null,
        (isAllowlisted && !inAddView && typeof actions?.updateBot === 'function') ? h('label', { className: 'bt-tc-switch bt-tc-switch-right' },
          h('span', { className: 'bt-tc-switch-label' }, isOn ? t('Enabled') : t('Off')),
          h(Switch, {
            on: isOn,
            label: t('Enable {name} for this Bot', { name: row.name }),
            disabled: rowDisabled,
            onChange: next => void toggleDshDeny(row, !next),
          })) : null,
        (dshAssignable && !isAllowlisted) ? h('label', { className: 'bt-tc-switch bt-tc-switch-right' },
          h('span', { className: 'bt-tc-switch-label' }, isOn ? t('Enabled') : t('Off')),
          h(Switch, {
            on: isOn,
            label: t('Assign {name} to this Bot', { name: row.name }),
            disabled: rowDisabled,
            onChange: next => void toggleDsh(row, next),
          })) : null,
        sharedAssignable ? h('label', { className: 'bt-tc-switch bt-tc-switch-right' },
          h('span', { className: 'bt-tc-switch-label' }, isOn ? t('Enabled') : t('Off')),
          h(Switch, {
            on: isOn,
            label: t('Assign {name} to this Bot', { name: row.name }),
            disabled: rowDisabled,
            onChange: next => void toggleShared(row, next),
          })) : null,
        revocableMissing ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-tc-revoke',
          disabled: rowDisabled,
          'aria-label': `${t('Revoke missing item')} ${row.name}`,
          onClick: () => void toggleDsh(row, false),
        }, t('Revoke missing item')) : null,
        !isAllowlisted && isDsh && !dshAssignable && !revocableMissing ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')) : null,
        !isDsh && !sharedAssignable ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-readonly' }, t('Read-only')) : null)))
  }

  const renderWorkspaceGroup = () => {
    if (!foldWorkspace) return null
    const rowDisabled = readOnly || anyPending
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
          return h('div', {
            key: row.id,
            className: 'bt-tc-mini-tool',
            'data-capability-id': row.id,
          },
          h('span', { className: 'bt-tc-name', title: row.name }, row.name),
          h(Switch, {
            on,
            label: t('Assign {name} to this Bot', { name: row.name }),
            disabled: rowDisabled,
            onChange: next => void (isGlobal ? toggleDshDeny(row, !next) : toggleDsh(row, next)),
          }))
        })) : null)
  }

  const renderOtherExtensions = () => {
    if (otherExtEntries.length === 0) return null
    return h('div', { className: 'bt-tc-ext-other', 'data-ext-other': '' },
      h('div', { className: 'bt-tc-head' },
        h('strong', null, t('Other extension approvals')),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: extBusy,
          onClick: () => void loadExtSummary(),
        }, t('Refresh'))),
      h('div', { className: 'bt-tc-ext-panel' },
        otherExtEntries.map(entry => h('div', {
          key: entry.key,
          className: 'bt-tc-ext-row bt-tc-ext-row-pending',
          'data-ext-key': entry.key,
        },
        h('div', { className: 'bt-tc-ext-info' },
          h('div', { className: 'bt-tc-row-title' },
            h('span', { className: 'bt-set-hint' }, `${extKindLabel(entry.kind)}${entry.capability || entry.source ? ` · ${entry.capability || entry.source}` : ''}`),
            h('span', { className: 'bt-tc-name' }, entry.name || entry.toolName || entry.key),
            entry.changed ? h('span', { className: 'bt-tag bt-tc-badge' }, t('Needs re-approval')) : null,
            entry.missing ? h('span', { className: 'bt-tag bt-tc-badge' }, t('Unavailable')) : null)),
        h('div', { className: 'bt-tc-row-actions' },
          !entry.missing ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: extBusy || readOnly || !canDecideExt || !entry.digest,
            onClick: () => void reviewSingleExtension(entry, true),
          }, entry.changed ? t('Re-approve') : t('Approve')) : null,
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: extBusy || readOnly || typeof actions?.decideExtensionGrant !== 'function',
            onClick: () => void reviewSingleExtension(entry, false),
          }, t('Revoke')))))))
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
      h('span', null, anyChangedPending
        ? t('{count} capabilities changed and need re-approval', { count: pendingCapCount })
        : t('{count} capabilities need approval', { count: pendingCapCount }))),
    actionablePendingCount > 0 && canDecideExt ? h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: extBusy || readOnly || anyPending,
      onClick: () => void approveEntries(extPendingList),
    }, anyChangedPending ? t('Re-approve all') : t('Approve all')) : null) : null,
  h(ErrorLine, { error: extError }),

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
