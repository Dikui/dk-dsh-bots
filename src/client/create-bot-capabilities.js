import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, SearchIcon } from './icons.js'
import { SelectMenu, Switch } from './ui/controls.js'
import {
  Badges,
  CatalogError,
  filterCapabilityRows,
  isDshAssignableRow,
  isDshRow,
  isSharedAssignableRow,
  isSystemHiddenRow,
  isWorkspaceDefaultRow,
  Members,
} from './capability-catalog-model.js'

const KIND_PILLS = [
  ['all', 'All'],
  ['tool', 'Tools'],
  ['skill', 'Skills'],
  ['mcp', 'MCP'],
  ['pack', 'Packs'],
]

const SOURCE_OPTIONS = [
  ['all', 'All sources'],
  ['builtin', 'Built-in'],
  ['custom', 'Custom'],
  ['dsh', 'DSH'],
]

function isSelectableRow(row) {
  if (!row || isSystemHiddenRow(row)) return false
  return isDshRow(row) ? isDshAssignableRow(row) : isSharedAssignableRow(row)
}

function quickAddRank(row) {
  if (row.kind === 'pack') return 0
  if (row.source === 'custom' && (row.kind === 'skill' || row.kind === 'mcp')) return 1
  if (row.kind === 'skill' || row.kind === 'mcp') return 2
  return 9
}

function uniqueIds(list) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/**
 * Creation-flow helper: pick capabilities from the team catalogue before a Bot exists.
 * `value` / `onChange` carry canonical row ids (`dsh:tool:<name>`, `dsh:skill:<name>`,
 * `dsh:mcp:<server>`, or shared ids). System-hidden host items are strictly excluded.
 */
export function TeamCapabilityDraftPicker({ value = [], onChange, roster, catalog = {}, disabled = false }) {
  const readOnly = disabled || Boolean(roster?.readOnly)
  const [defaultsOpen, setDefaultsOpen] = useState(false)
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [q, setQ] = useState('')
  const [source, setSource] = useState('all')
  const [kind, setKind] = useState('all')

  const allRows = Array.isArray(catalog?.rows) ? catalog.rows : []
  const selectedIds = uniqueIds(value)
  const selected = new Set(selectedIds)
  const selectableRows = allRows.filter(isSelectableRow)
  const catalogRows = allRows.filter(row => !isSystemHiddenRow(row) && (isSelectableRow(row) || row.globalAllowed === true))
  const rowById = new Map(catalogRows.map(row => [row.id, row]))

  const workspaceRows = selectableRows.filter(isWorkspaceDefaultRow)
  const workspaceIdSet = new Set(workspaceRows.map(row => row.id))
  const selectedDefaultCount = workspaceRows.filter(row => selected.has(row.id)).length

  const quickAddRows = selectableRows
    .filter(row => !isWorkspaceDefaultRow(row) && row.globalAllowed !== true && !row.teamDisabled && row.status !== 'blocked' && row.status !== 'missing' && quickAddRank(row) < 9)
    .sort((a, b) => quickAddRank(a) - quickAddRank(b) || a.name.localeCompare(b.name))
    .slice(0, 4)

  const extraIds = catalog?.data
    ? selectedIds.filter(id => {
      if (workspaceIdSet.has(id)) return false
      const row = rowById.get(id)
      if (row && (isWorkspaceDefaultRow(row) || row.globalAllowed === true)) return false
      return true
    })
    : []

  const filteredCatalog = filterCapabilityRows(catalogRows, { q, source, kind })

  const toggle = (row, on) => {
    if (readOnly || !isSelectableRow(row)) return
    const next = new Set(selected)
    if (on) next.add(row.id)
    else next.delete(row.id)
    onChange?.(Array.from(next))
  }

  const removeId = id => {
    if (readOnly) return
    const next = new Set(selected)
    next.delete(id)
    onChange?.(Array.from(next))
  }

  return h('section', { className: 'bt-set-section bt-tc bt-tc-draft-picker', 'data-team-capabilities-draft': '' },
    h('div', { className: 'bt-tc-head' },
      h('h3', null, t('Capabilities')),
      h('span', { className: 'bt-set-hint' }, t('Choose from the same team capability collection.'))),
    h(CatalogError, { error: catalog?.error, onRetry: catalog?.reload }),
    catalog?.loading && !catalog?.data ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    catalog?.data && workspaceRows.length > 0 ? h('div', { className: 'bt-tc-group', 'data-workspace-defaults': '' },
      h('button', {
        type: 'button',
        className: 'bt-tc-group-head',
        'aria-expanded': defaultsOpen,
        onClick: () => setDefaultsOpen(open => !open),
      },
        h('span', { className: 'bt-tc-group-title' }, t('Default workspace tools')),
        h('span', { className: 'bt-tc-group-count' }, t('{selected}/{total} selected', { selected: selectedDefaultCount, total: workspaceRows.length })),
        h('span', { className: 'bt-tc-group-chevron', 'aria-hidden': true }, defaultsOpen ? h(ChevronUpIcon) : h(ChevronDownIcon))),
      defaultsOpen ? h('div', { className: 'bt-tc-tool-grid' },
        workspaceRows.map(row => {
          const checked = selected.has(row.id)
          return h('div', {
            key: row.id,
            className: 'bt-tc-mini-tool',
            'data-capability-id': row.id,
            'data-global-allowed': row.globalAllowed === true ? 'true' : undefined,
          },
            h('span', { className: 'bt-tc-mini-tool-name', title: row.description || row.meta?.description || row.name }, row.name),
            h(Switch, {
              on: checked,
              label: t('Select {name}', { name: row.name }),
              disabled: readOnly,
              onChange: next => toggle(row, next),
            }))
        })) : null) : null,
    catalog?.data && quickAddRows.length > 0 ? h('div', { className: 'bt-tc-quick-section' },
      h('span', { className: 'bt-set-hint bt-tc-quick-label' }, t('Quick add')),
      h('div', { className: 'bt-tc-quick-picks' },
        quickAddRows.map(row => {
          const checked = selected.has(row.id)
          return h('button', {
            key: row.id,
            type: 'button',
            className: checked ? 'bt-tc-quick-pick bt-tc-quick-pick-active' : 'bt-tc-quick-pick',
            'aria-pressed': checked,
            disabled: readOnly,
            title: row.description || row.meta?.description || row.label || row.name,
            onClick: () => toggle(row, !checked),
          },
            checked ? h(CheckIcon) : null,
            h('span', null, row.name))
        }))) : null,
    catalog?.data && extraIds.length > 0 ? h('div', { className: 'bt-tc-extras-section' },
      h('span', { className: 'bt-set-hint bt-tc-extras-label' }, t('Added ({count})', { count: extraIds.length })),
      h('div', { className: 'bt-tc-extras' },
        extraIds.map(id => {
          const row = rowById.get(id)
          const label = row?.name ?? id
          return h('span', { key: id, className: 'bt-tag bt-tc-extra-chip', 'data-capability-id': id },
            h('span', null, label),
            h('button', {
              type: 'button',
              className: 'bt-tc-extra-remove',
              disabled: readOnly,
              'aria-label': t('Remove {name}', { name: label }),
              onClick: () => removeId(id),
            }, '×'))
        }))) : null,
    catalog?.data ? h('div', { className: 'bt-tc-catalog-toggle' },
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        'aria-expanded': catalogOpen,
        onClick: () => setCatalogOpen(open => !open),
      }, catalogOpen ? t('Hide capability catalog') : t('Browse all capabilities'))) : null,
    catalog?.data && catalogOpen ? h('div', { className: 'bt-tc-catalog-body', 'data-catalog-browser': '' },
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
        })),
      filteredCatalog.length === 0
        ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, catalogRows.length === 0 ? t('No capabilities yet') : t('No matching capabilities')))
        : h('div', { className: 'bt-tc-list' },
          filteredCatalog.map(row => {
            const globalIncluded = row.globalAllowed === true
            const selectable = isSelectableRow(row)
            const checked = selected.has(row.id)
            const description = row.description || row.meta?.description || ''
            const globalHint = globalIncluded ? (checked ? t('From team allowlist') : t('Blocked for this Bot')) : ''
            return h('div', {
              key: row.id,
              className: globalIncluded && !checked ? 'bt-tc-row bt-tc-pick-row bt-tc-row-denied' : 'bt-tc-row bt-tc-pick-row',
              'data-capability-id': row.id,
              'data-kind': row.kind,
              'data-source': row.source,
              'data-status': row.status,
              'data-paused': row.teamDisabled ? 'true' : undefined,
              'data-global-allowed': globalIncluded ? 'true' : undefined,
            },
              h('div', { className: 'bt-tc-row-main' },
                h('div', { className: 'bt-tc-row-info' },
                  h('div', { className: 'bt-tc-row-title' },
                    h('span', { className: 'bt-tc-name' }, row.name),
                    row.label && row.label !== row.name ? h('span', { className: 'bt-tc-label' }, row.label) : null,
                    h(Badges, { row, showActive: false })),
                  description ? h('div', { className: 'bt-tc-desc' }, description) : null,
                  globalHint ? h('div', { className: checked ? 'bt-tc-hint' : 'bt-tc-hint bt-tc-hint-blocked' }, globalHint) : null,
                  h(Members, { row, collapsible: true })),
                h('div', { className: 'bt-tc-row-actions' },
                  selectable
                    ? h(Switch, {
                      on: checked,
                      label: t('Select {name}', { name: row.name }),
                      disabled: readOnly,
                      onChange: next => toggle(row, next),
                    })
                    : globalIncluded
                      ? h('div', { className: 'bt-tc-global-note' },
                        h('span', { className: 'bt-tag bt-tc-badge bt-tc-badge-global', 'data-global-badge': 'true' }, t('Added')),
                        h('span', { className: 'bt-set-hint' }, t('Included via team allowlist')))
                      : null)))
          }))) : null,
    catalog?.data && catalog?.loading ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Refreshing…'))) : null,
  )
}
