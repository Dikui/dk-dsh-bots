import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { PlusIcon, SearchIcon } from './icons.js'
import { SelectMenu, Switch } from './ui/controls.js'
import { blankCapability, CapabilityForm, CapabilitiesPage } from './capability-settings.js'
import {
  AllowlistConfirm,
  AllowlistToggle,
  assignedEntryFor,
  AssignedSummary,
  Badges,
  blockedHint,
  capabilityStatusLabel,
  CapabilityNotice,
  CatalogError,
  dshToolDenyState,
  ErrorLine,
  filterCapabilityRows,
  isDshAssignableRow,
  isDshRow,
  isDshRowEffectiveOn,
  isRowAssignedToBot,
  isRowDeniedForBot,
  isSharedAssignableRow,
  isSystemHiddenRow,
  LegacyDshConfirm,
  legacyDshSelectedFromRows,
  Members,
  RosterBots,
  sharedAssignmentMode,
  sharedRosterItem,
  SystemLimitsDisclosure,
  toggleDshSelection,
  toggleDshToolDeny,
  unwrapDescribe,
  useCapabilityMode,
} from './capability-catalog-model.js'

const KIND_PILLS = [
  ['all', 'All'],
  ['tool', 'Tools'],
  ['skill', 'Skills'],
  ['mcp', 'MCP'],
  ['pack', 'Packs'],
]

const PAGE_STATUS_OPTIONS = [
  ['all', 'All statuses'],
  ['active', 'Active'],
  ['allowlist', 'Team allowlist'],
  ['blocked', 'Blocked'],
  ['inactive', 'Inactive'],
]

const SOURCE_OPTIONS = [
  ['all', 'All sources'],
  ['builtin', 'Built-in'],
  ['custom', 'Custom'],
  ['dsh', 'DSH'],
]

/**
 * Team capability settings: one flat catalogue with search/filter, editing of shared items, team
 * pause/restore, team-wide allowlist controls, and per-Bot assignment (including personal deny on
 * shared items and team-allowlisted DSH tools). System-hidden host items live in a collapsed footer.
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

  const visibleCatalogRows = catalog.rows.filter(row => !isSystemHiddenRow(row))
  const rows = filterCapabilityRows(visibleCatalogRows, { q, source, status, kind })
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

  const dropDshCache = botId => {
    setDshAccessByBot(previous => {
      if (!Object.hasOwn(previous, botId)) return previous
      const copy = { ...previous }
      delete copy[botId]
      return copy
    })
    setDshRevisionByBot(previous => {
      if (!Object.hasOwn(previous, botId)) return previous
      const copy = { ...previous }
      delete copy[botId]
      return copy
    })
  }

  const refreshDshCache = async botId => {
    let stored = null
    let storedRevision
    if (typeof actions?.describeBot === 'function') {
      try {
        const value = unwrapDescribe(await actions.describeBot(botId))
        const access = value?.dshAccess
        if (access && typeof access === 'object') stored = access
        storedRevision = Number.isInteger(value?.dshAccessRevision) ? value.dshAccessRevision : undefined
      } catch { stored = null }
    }
    setDshAccessByBot(previous => {
      const copy = { ...previous }
      if (stored) copy[botId] = stored
      else delete copy[botId]
      return copy
    })
    setDshRevisionByBot(previous => {
      const copy = { ...previous }
      if (Number.isInteger(storedRevision)) copy[botId] = storedRevision
      else delete copy[botId]
      return copy
    })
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
      const initial = Array.isArray(forcedInitial) ? forcedInitial : legacyDshSelectedFromRows(catalog.rows, bot.id)
      const next = toggleDshSelection(raw, row.id, on, initial, { globalAllowed: row.globalAllowed === true, toolName: row.name })
      let result
      try {
        result = await actions.updateBot(bot.id, { dshAccess: next, ...(Number.isInteger(revision) ? { dshAccessExpectedRevision: revision } : {}) })
      } catch (failure) {
        dropDshCache(bot.id)
        throw failure
      }
      if (result === false) {
        dropDshCache(bot.id)
        return false
      }
      // `selected` may contain a catalogue shorthand such as `dsh:mcp:<server>` that the
      // host expands into a tool snapshot. Never cache our request copy and save it again:
      // re-read the stored, expanded selection instead; on failure drop the cache so the
      // next edit fetches authoritative state again.
      await refreshDshCache(bot.id)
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
      if (on && row.kind === 'tool' && dshToolDenyState(loaded.raw, row.name).wildcardDenied) {
        setError(t('Blocked for this Bot by its personal deny list.'))
        return
      }
      if (!Array.isArray(loaded.raw?.selected)) {
        // Legacy Bot: ask before converting its rules to an explicit selection list.
        // Keep the Bot locked until the user confirms or cancels so another row cannot
        // start a competing read-modify-write while the confirmation is open.
        setLegacyConfirm(previous => ({ ...previous, [`${row.id}\u0000${bot.id}`]: {
          rowId: row.id, botId: bot.id, on, raw: loaded.raw, revision: loaded.revision,
          // The Bot is locked for every other row while this confirmation is open, so the
          // confirmed toggle is the only change to apply on top of the legacy rule set.
          initial: on && !row.globalAllowed ? [row.id] : [],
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

  const toggleDshDeny = async (row, bot, denied) => {
    if (readOnly || typeof actions?.updateBot !== 'function' || pendingRows[row.id] || dshInFlight.current.has(bot.id)) return
    if (!lockDshBot(bot.id)) return
    setError('')
    try {
      const loaded = await loadDshAccess(bot)
      if (!denied && dshToolDenyState(loaded.raw, row.name).wildcardDenied) {
        setError(t('Blocked for this Bot by its personal deny list.'))
        return
      }
      await withRow(row, async () => {
        const updated = toggleDshToolDeny(loaded.raw, row.name, denied)
        let result
        try {
          result = await actions.updateBot(bot.id, { dshAccess: updated, ...(Number.isInteger(loaded.revision) ? { dshAccessExpectedRevision: loaded.revision } : {}) })
        } catch (failure) {
          dropDshCache(bot.id)
          throw failure
        }
        if (result === false) {
          dropDshCache(bot.id)
          return false
        }
        await refreshDshCache(bot.id)
        return result
      })
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      unlockDshBot(bot.id)
    }
  }

  const confirmLegacyDsh = async (rowId, botId) => {
    const key = `${rowId}\u0000${botId}`
    const pending = legacyConfirm[key]
    if (!pending || dshConfirming.current.has(key)) return
    dshConfirming.current.add(key)
    setLegacyConfirm(previous => { const next = { ...previous }; delete next[key]; return next })
    try {
      const row = catalog.rows.find(entry => entry.id === pending.rowId)
      const bot = bots.find(entry => entry.id === pending.botId)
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

  const statusLabels = PAGE_STATUS_OPTIONS.map(([value, label]) => [
    value,
    value === 'all' || value === 'allowlist' ? t(label) : capabilityStatusLabel(value),
  ])

  const dshSelectedFor = (row, bot) => isDshRowEffectiveOn(row, dshAccessByBot[bot.id], bot.id)

  const dshDeniedFor = (row, bot) => {
    if (Object.hasOwn(dshAccessByBot, bot.id)) return dshToolDenyState(dshAccessByBot[bot.id], row.name).denied
    return isRowDeniedForBot(row, bot.id)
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
      items: roster?.capabilities ?? [],
      actions,
      onClose: () => setDraft(null),
      onSaved: () => catalog.reload(),
    }) : null,
    h('div', { className: 'bt-tc-toolbar' },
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
      h('div', { className: 'bt-tc-pills', role: 'group', 'aria-label': t('Type') },
        KIND_PILLS.map(([value, label]) => h('button', {
          key: value,
          type: 'button',
          className: kind === value ? 'bt-tc-pill bt-tc-pill-active' : 'bt-tc-pill',
          'aria-pressed': kind === value,
          onClick: () => setKind(value),
        }, t(label)))),
      h(SelectMenu, {
        className: 'bt-tc-select',
        'aria-label': t('Source'),
        value: source,
        onChange: setSource,
        options: SOURCE_OPTIONS.map(([value, label]) => ({ value, label: t(label) })),
      }),
      h(SelectMenu, {
        className: 'bt-tc-select',
        'aria-label': t('Status'),
        value: status,
        onChange: setStatus,
        options: statusLabels.map(([value, label]) => ({ value, label })),
      })),
    h(ErrorLine, { error }),
    h(CatalogError, { error: catalog.error, onRetry: catalog.reload }),
    catalog.loading && !catalog.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    catalog.data && rows.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, visibleCatalogRows.length === 0 ? t('No capabilities yet') : t('No matching capabilities'))) : null,
    catalog.data && rows.length > 0 ? h('div', { className: 'bt-set-card bt-tc-list' },
      rows.map(row => {
        const item = sharedRosterItem(roster, row)
        const isDsh = isDshRow(row)
        const busy = Boolean(pendingRows[row.id])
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
                h(Badges, { row, showActive: false }),
                row.globalAllowed ? h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-global', 'data-global-badge': 'true' }, t('All Bots')) : null),
              description ? h('div', { className: 'bt-tc-desc' }, description) : null,
              h(Members, { row, collapsible: true }),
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
              h('button', {
                type: 'button', className: 'bt-soft bt-soft-sm bt-tc-expand', disabled: busy,
                'aria-label': `${t('Assign to Bots')} ${row.name}`,
                'aria-expanded': isExpanded,
                'aria-controls': `bt-tc-bots-${row.id}`,
                onClick: () => setExpanded(previous => previous === row.id ? '' : row.id),
              }, `${t('Assign to Bots')} (${(row.assignedBotIds ?? []).length})`))),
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
              const allowlistedDsh = isDsh && row.globalAllowed === true
              const denied = allowlistedDsh ? dshDeniedFor(row, bot) : isRowDeniedForBot(row, bot.id)
              const sharedAssignable = isSharedAssignableRow(row)
              const dshAssignable = isDshAssignableRow(row)
              const assignable = sharedAssignable || dshAssignable
              const locked = Boolean(dshBusyBots[bot.id])
              const botControlDisabled = readOnly || busy || locked
              const rowDisabled = botControlDisabled || !assignable
              const dshOn = dshSelectedFor(row, bot)
              const wildcardDenied = isDsh && row.kind === 'tool' && Object.hasOwn(dshAccessByBot, bot.id) && dshToolDenyState(dshAccessByBot[bot.id], row.name).wildcardDenied
              const revocableMissing = isDsh && !dshAssignable && row.meta?.revocable === true && assigned
              const botHint = row.status === 'missing' && !assignable ? t('This capability is no longer available. Revoke it from this Bot.')
                : row.teamDisabled ? t('Paused by team. You can configure it now; it takes effect after the team restores it.')
                : denied ? t('Blocked for this Bot')
                  : !assignable ? (isDsh ? (row.kind === 'plugin' ? t('DSH plugins are managed by the host and are read-only here.') : t('Provided by the host; it cannot be assigned here.')) : t('Provided by the team only; it cannot be assigned.'))
                    : entry?.effective === false ? t('Configured but not active')
                      : entry?.mode === 'catalog' ? t('In catalog')
                        : allowlistedDsh && dshOn ? t('From team allowlist')
                          : ''
              return h('div', { key: bot.id, className: denied ? 'bt-tc-bot-row bt-tc-row-denied' : 'bt-tc-bot-row', 'data-bot-id': bot.id },
                h('div', { className: 'bt-tc-bot-copy' },
                  h('span', { className: 'bt-bs-label' }, bot.name, bot.isMain ? ` · ${t('Main Bot')}` : ''),
                  botHint ? h('span', { className: 'bt-set-hint' }, botHint) : null),
                h('div', { className: 'bt-tc-bot-controls' },
                  assignable && !allowlistedDsh ? h('label', { className: 'bt-tc-switch' },
                    isDsh ? h(Switch, {
                      on: dshOn,
                      label: t('Assign {name} to {bot}', { name: row.name, bot: bot.name }),
                      disabled: rowDisabled || (wildcardDenied && !dshOn),
                      onChange: next => toggleDsh(row, bot, next),
                    }) : h(Switch, {
                      on: assigned,
                      label: t('Assign {name} to {bot}', { name: row.name, bot: bot.name }),
                      disabled: rowDisabled,
                      onChange: next => assignShared(row, bot, next),
                    })) : null,
                  allowlistedDsh && typeof actions?.updateBot === 'function' ? h('label', { className: 'bt-tc-switch bt-tc-switch-deny' },
                    h('span', { className: 'bt-tc-switch-label' }, t('Block for this Bot')),
                    h(Switch, {
                      on: denied,
                      label: t('Block {name} for {bot}', { name: row.name, bot: bot.name }),
                      disabled: botControlDisabled || (wildcardDenied && denied),
                      onChange: next => void toggleDshDeny(row, bot, next),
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
    h(SystemLimitsDisclosure, { catalogRows: catalog.rows }),
    catalog.data && catalog.loading ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Refreshing…'))) : null,
  )
}
