// Team settings › Tools › Sharing rules: compact directed long-term sharing rules
// (issue 12). One rule names a provider Bot (source owner), a receiver Bot (consumer),
// one data kind + concrete resource key, and the shareable actions. Rules follow stable
// Bot ids, never session segments or chats; widening a rule is saved as an explicit edit
// (or a new rule) and revocation takes effect on the next delivery.
import { createElement as h, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { PlusIcon } from './icons.js'
import { SelectMenu } from './ui/controls.js'
import { EmptyState, StatusAlert, Switch } from './ui/controls.js'

const DEFAULT_DATA_KINDS = [
  { id: 'project', label: 'Project' },
  { id: 'folder', label: 'Folder' },
  { id: 'report', label: 'Report' },
]
const DEFAULT_ACTIONS = [{ id: 'summary_read', label: 'Read summary' }]

export function sharingKindLabel(kind, dataKinds) {
  const match = (dataKinds ?? []).find(entry => entry.id === kind)
  return match ? t(match.label) : kind
}
export function sharingActionLabel(action, actions) {
  const match = (actions ?? []).find(entry => entry.id === action)
  return match ? t(match.label) : action
}

export function normalizeSharingRulesPayload(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.rules)) return null
  const cleanBot = bot => (bot && typeof bot === 'object' && typeof bot.id === 'string' ? { id: bot.id, name: typeof bot.name === 'string' && bot.name ? bot.name : bot.id, sources: Array.isArray(bot.sources) ? bot.sources : [] } : null)
  const list = (items, fallback) => {
    const out = (Array.isArray(items) ? items : [])
      .filter(entry => entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id)
      .map(entry => ({ id: entry.id, label: typeof entry.label === 'string' && entry.label ? entry.label : entry.id }))
    return out.length > 0 ? out : fallback
  }
  return {
    rules: value.rules.filter(rule => rule && typeof rule === 'object' && typeof rule.id === 'string'),
    bots: (Array.isArray(value.bots) ? value.bots.map(cleanBot).filter(Boolean) : []),
    dataKinds: list(value.dataKinds, DEFAULT_DATA_KINDS),
    actions: list(value.actions, DEFAULT_ACTIONS),
    revoked: Array.isArray(value.revoked) ? value.revoked.filter(entry => entry && typeof entry === 'object') : [],
  }
}

function ruleDiff(current, draft) {
  const changed = []
  if (current.providerBotId !== draft.providerBotId) changed.push(t('Provider'))
  if (current.receiverBotId !== draft.receiverBotId) changed.push(t('Receiver'))
  if (current.dataKind !== draft.dataKind) changed.push(t('Data kind'))
  if (current.dataId !== draft.dataId) changed.push(t('Resource'))
  if (current.sourceId !== draft.sourceId || current.sourceIdentity !== draft.sourceIdentity) changed.push(t('Source'))
  const before = [...(current.actions ?? [])].sort().join('\u0000')
  const after = [...(draft.actions ?? [])].sort().join('\u0000')
  if (before !== after) changed.push(t('Actions'))
  return changed
}

function SharingRulesForm({ payload, editing, busy, onCancel, onSave }) {
  const [providerBotId, setProviderBotId] = useState('')
  const [receiverBotId, setReceiverBotId] = useState('')
  const [dataKind, setDataKind] = useState(payload.dataKinds[0]?.id ?? '')
  const [dataId, setDataId] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [actions, setActions] = useState([])
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    setSourceId(editing?.sourceId ?? '')
    if (editing) {
      setProviderBotId(editing.providerBotId ?? '')
      setReceiverBotId(editing.receiverBotId ?? '')
      setDataKind(editing.dataKind ?? payload.dataKinds[0]?.id ?? '')
      setDataId(editing.dataId ?? '')
      setActions(Array.isArray(editing.actions) ? [...editing.actions] : [])
      return
    }
    setProviderBotId('')
    setReceiverBotId('')
    setDataKind(payload.dataKinds[0]?.id ?? '')
    setDataId('')
    setActions([])
  }, [editing?.id])

  const botOptions = payload.bots.map(bot => ({ value: bot.id, label: bot.name }))
  const kindOptions = payload.dataKinds.map(entry => ({ value: entry.id, label: t(entry.label) }))
  const sources = payload.bots.find(bot => bot.id === providerBotId)?.sources ?? []
  const source = sources.find(item => item.id === sourceId)
  const draft = { providerBotId, receiverBotId, dataKind, dataId: dataId.trim(), actions, sourceId, sourceIdentity: source?.identity }
  const changed = editing
    ? ruleDiff(editing, editing.providerBotId === providerBotId && editing.receiverBotId === receiverBotId ? draft : { ...draft, providerBotId: editing.providerBotId, receiverBotId: editing.receiverBotId })
    : []
  const valid = Boolean(source?.identity && providerBotId && receiverBotId && providerBotId !== receiverBotId && dataKind && draft.dataId && actions.length > 0)

  const toggleAction = (id, on) => {
    setActions(previous => {
      const set = new Set(previous)
      if (on) set.add(id)
      else set.delete(id)
      return payload.actions.map(entry => entry.id).filter(entry => set.has(entry))
    })
  }

  const submit = () => {
    if (!valid || busy) {
      setError(t('Pick a provider, a receiver, a resource, and at least one action.'))
      return
    }
    if (editing && changed.length === 0) {
      setError(t('Nothing changed.'))
      return
    }
    setError('')
    onSave(editing ? { ...draft, ruleId: editing.id } : draft)
  }

  return h('div', { className: 'bt-sr-form', 'data-sharing-form': editing ? 'edit' : 'new' },
    h('div', { className: 'bt-sr-grid' },
      h('div', { className: 'bt-sr-field' },
        h('span', { className: 'bt-sr-field-label' }, t('Provider (shares from)')),
        h(SelectMenu, { value: providerBotId, onChange: id => { setProviderBotId(id); setSourceId('') }, options: botOptions, placeholder: t('Choose a Bot'), 'aria-label': t('Provider (shares from)'), disabled: busy || Boolean(editing) })),
      h('div', { className: 'bt-sr-field' },
        h('span', { className: 'bt-sr-field-label' }, t('Source')),
        h(SelectMenu, { value: sourceId, onChange: setSourceId, options: sources.map(item => ({ value: item.id, label: `${item.id} · ${item.identity.slice(-10)}` })), placeholder: sources.length ? t('Tool') : t('Unavailable'), 'aria-label': t('Source'), disabled: busy || !sources.length })),
      h('div', { className: 'bt-sr-field' },
        h('span', { className: 'bt-sr-field-label' }, t('Receiver (receives)')),
        h(SelectMenu, { value: receiverBotId, onChange: setReceiverBotId, options: botOptions, placeholder: t('Choose a Bot'), 'aria-label': t('Receiver (receives)'), disabled: busy || Boolean(editing) })),
      h('div', { className: 'bt-sr-field' },
        h('span', { className: 'bt-sr-field-label' }, t('Data kind')),
        h(SelectMenu, { value: dataKind, onChange: setDataKind, options: kindOptions, placeholder: t('Choose a kind'), 'aria-label': t('Data kind'), disabled: busy })),
      h('label', { className: 'bt-sr-field' },
        h('span', { className: 'bt-sr-field-label' }, t('Resource')),
        h('input', {
          type: 'text',
          className: 'bt-input bt-sr-input',
          value: dataId,
          placeholder: t('e.g. project id, folder path, or report name'),
          'aria-label': t('Resource'),
          disabled: busy,
          onChange: event => setDataId(event.target.value),
        }))),
    h('div', { className: 'bt-sr-actions' },
      h('span', { className: 'bt-sr-field-label' }, t('Actions')),
      h('div', { className: 'bt-sr-action-list' },
        payload.actions.map(entry => h('label', { key: entry.id, className: 'bt-sr-action-row' },
          h('span', { className: 'bt-sr-action-name' }, t(entry.label)),
          h(Switch, {
            on: actions.includes(entry.id),
            label: `${t('Allow')} ${t(entry.label)}`,
            disabled: busy,
            onChange: on => toggleAction(entry.id, on),
          }))))),
    editing && changed.length > 0
      ? h('p', { className: 'bt-sr-diff', role: 'note' }, t('This edit changes: {fields}', { fields: changed.join(', ') }))
      : null,
    editing
      ? h('p', { className: 'bt-set-hint' }, t('A wider scope applies only after you save it. A different provider or receiver needs a new rule. Existing deliveries are checked against the rule when they run.'))
      : null,
    h(StatusAlert, { error }),
    h('div', { className: 'bt-sr-form-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-sr-save', disabled: busy || !valid || (editing && changed.length === 0), 'data-sharing-save': '', onClick: submit }, editing ? t('Save changes') : t('Save rule'))))
}

export function SharingRulesPage({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const supported = typeof actions?.listSharingRules === 'function'
  const [state, setState] = useState({ loading: supported, error: '', data: null })
  const [tick, setTick] = useState(0)
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const reload = () => setTick(value => value + 1)

  useEffect(() => {
    if (!supported) return undefined
    let cancelled = false
    setState(previous => ({ ...previous, loading: true }))
    Promise.resolve()
      .then(() => actions.listSharingRules())
      .then(value => {
        if (cancelled) return
        const payload = normalizeSharingRulesPayload(value)
        if (!payload) throw new Error(t('Invalid sharing rules response.'))
        setState({ loading: false, error: '', data: payload })
      }, failure => {
        if (cancelled) return
        const message = failure?.message || String(failure)
        const unsupportedRoute = message === 'Unknown endpoint sharing-rules-list'
        setState(previous => ({ loading: false, error: unsupportedRoute ? '' : message, data: unsupportedRoute ? null : previous.data }))
      })
    return () => { cancelled = true }
  }, [actions, tick])

  const invoke = async work => {
    const promise = Promise.resolve().then(work)
    return run ? run(promise) : promise
  }

  const save = async draft => {
    if (readOnly || busy || typeof actions?.saveSharingRule !== 'function') return
    setBusy(true)
    setError('')
    try {
      const result = await invoke(() => actions.saveSharingRule(draft))
      if (result === false) throw new Error(t('The change was rejected.'))
      setForm(null)
      reload()
    } catch (failure) {
      setError(failure?.message || String(failure))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async rule => {
    if (readOnly || busy || typeof actions?.revokeSharingRule !== 'function') return
    setBusy(true)
    setError('')
    try {
      const result = await invoke(() => actions.revokeSharingRule(rule.id))
      if (result === false) throw new Error(t('The change was rejected.'))
      reload()
    } catch (failure) {
      setError(failure?.message || String(failure))
    } finally {
      setBusy(false)
    }
  }

  if (!supported) {
    return h('section', { className: 'bt-set-section bt-sr', 'data-sharing-rules': '' },
      h('h3', null, t('Sharing rules')),
      h(EmptyState, { className: 'bt-sr-empty' }, t('Sharing rules are not available on this Bot host.')))
  }

  const payload = state.data
  const active = (payload?.rules ?? []).filter(rule => rule.state !== 'revoked')
  const revoked = (payload?.rules ?? []).filter(rule => rule.state === 'revoked')
  const botName = id => payload?.bots.find(bot => bot.id === id)?.name ?? id
  const ruleRow = rule => {
    const titleChildren = [
      h('span', { key: 'p', className: 'bt-sr-bot' }, rule.providerName || botName(rule.providerBotId)),
      h('span', { key: 'a', className: 'bt-sr-arrow', 'aria-hidden': true }, '→'),
      h('span', { key: 'r', className: 'bt-sr-bot' }, rule.receiverName || botName(rule.receiverBotId)),
      h('span', { key: 's', className: 'bt-tag bt-tc-badge' }, rule.usable ? t('Active') : t('Unavailable')),
    ]
    const descChildren = [
      h('span', { key: 'k', className: 'bt-sr-kind' }, sharingKindLabel(rule.dataKind, payload.dataKinds)),
      h('code', { key: 'd', className: 'bt-sr-resource' }, rule.dataLabel || rule.dataId),
      h('code', { key: 'source', className: 'bt-sr-resource' }, rule.sourceId || t('Unavailable')),
      ...(rule.actions ?? []).map(action => h('span', { key: action, className: 'bt-tag bt-tc-badge' }, sharingActionLabel(action, payload.actions))),
    ]
    const actions = []
    if (!readOnly) {
      actions.push(h('button', {
        key: 'edit', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
        'aria-label': `${t('Edit rule')} ${rule.id}`,
        'data-sharing-edit': rule.id,
        onClick: () => { setForm({ mode: 'edit', rule }); setError('') },
      }, t('Edit rule')))
      actions.push(h('button', {
        key: 'revoke', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
        'aria-label': `${t('Revoke rule')} ${rule.id}`,
        'data-sharing-revoke': rule.id,
        onClick: () => void revoke(rule),
      }, t('Revoke rule')))
    }
    return h('div', { key: rule.id, className: 'bt-sr-row', 'data-sharing-rule': rule.id },
      h('div', { className: 'bt-sr-row-copy' },
        h('div', { className: 'bt-sr-row-title' }, ...titleChildren),
        h('div', { className: 'bt-sr-row-desc' }, ...descChildren),
        rule.revokedReason ? h('div', { className: 'bt-set-hint' }, rule.revokedReason) : null),
      h('div', { className: 'bt-sr-row-actions' }, ...actions))
  }

  return h('section', { className: 'bt-set-section bt-sr', 'data-sharing-rules': '' },
    h('div', { className: 'bt-la-sec-head' },
      h('h3', null, t('Sharing rules')),
      !form && payload && !readOnly ? h('button', {
        type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: busy,
        'data-sharing-new': '', onClick: () => { setForm({ mode: 'new' }); setError('') },
      }, h(PlusIcon), t('New rule')) : null),
    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Allow a receiver Bot to use data owned by a provider Bot for a named resource, without granting the provider’s tools or credentials.'))),
    !state.loading && !state.error && payload && active.length === 0 && revoked.length === 0
      ? h(EmptyState, { className: 'bt-sr-empty' }, t('No sharing rules yet.')) : null,
    state.loading && !payload ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))) : null,
    h(StatusAlert, { error: state.error || error }),
    form ? h(SharingRulesForm, {
      key: form.mode === 'edit' ? form.rule.id : 'new',
      payload,
      editing: form.mode === 'edit' ? form.rule : null,
      busy,
      onCancel: () => setForm(null),
      onSave: draft => void save(draft),
    }) : null,
    payload && active.length > 0 ? h('div', { className: 'bt-set-card bt-sr-list' }, active.map(rule => ruleRow(rule))) : null,
    revoked.length > 0 ? h('div', { className: 'bt-sr-revoked' },
      h('span', { className: 'bt-set-hint' }, `${t('Revoked rules')} (${revoked.length})`)) : null)
}

export const SHARING_RULES_CSS = `
.bt-sr { display: flex; flex-direction: column; gap: 10px; }
.bt-sr-empty { color: var(--bt-ink-3); font-size: 0.9em; }
.bt-sr-list { display: flex; flex-direction: column; }
.bt-sr-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border-bottom: 1px solid var(--bt-line); }
.bt-sr-row:last-child { border-bottom: 0; }
.bt-sr-row-copy { min-width: 0; flex: 1 1 220px; display: flex; flex-direction: column; gap: 4px; }
.bt-sr-row-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.bt-sr-bot { font-weight: 600; color: var(--bt-ink); overflow-wrap: anywhere; }
.bt-sr-arrow { color: var(--bt-ink-3); }
.bt-sr-row-desc { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 0.9em; color: var(--bt-ink-2); }
.bt-sr-resource { font-family: var(--bt-mono); font-size: 0.9em; overflow-wrap: anywhere; max-width: 100%; }
.bt-sr-row-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.bt-sr-form { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--bt-line); border-radius: 10px; background: var(--bt-card); }
.bt-sr-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.bt-sr-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.bt-sr-field-label { font-size: 0.86em; color: var(--bt-ink-2); }
.bt-sr-input { width: 100%; box-sizing: border-box; }
.bt-sr-actions { display: flex; flex-direction: column; gap: 6px; }
.bt-sr-action-list { display: flex; flex-wrap: wrap; gap: 8px 14px; }
.bt-sr-action-row { display: inline-flex; align-items: center; gap: 6px; }
.bt-sr-action-name { font-size: 0.92em; color: var(--bt-ink); }
.bt-sr-diff { margin: 0; font-size: 0.88em; color: var(--bt-warn); overflow-wrap: anywhere; }
.bt-sr-form-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.bt-sr-save { font-weight: 600; }
@media (max-width: 640px) {
  .bt-sr-row { flex-direction: column; }
  .bt-sr-row-actions { justify-content: flex-start; }
}
`
