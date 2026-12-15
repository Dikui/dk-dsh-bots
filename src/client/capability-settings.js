import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { DotsIcon, MemoryIcon, PlusIcon, StackIcon } from './icons.js'
import { t } from './i18n.js'
import { Segmented } from './motion.js'
import { SelectMenu } from './select-menu.js'

const blank = () => ({ name: '', kind: 'mcp', description: '', transport: 'stdio', command: '', argsText: '', envText: '{}', url: '', headersText: '{}', content: '', items: [] })
const parseMap = (text, label) => {
  let value
  try { value = JSON.parse(text || '{}') } catch { throw new Error(t('{label} must be valid JSON.', { label })) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('{label} must be a JSON object.', { label }))
  return value
}
const statusText = status => !status ? undefined : status.state === 'ready' ? t('Ready')
  : status.state === 'needs-approval' ? t('Needs approval')
    : status.state === 'error' ? t('Could not connect: {error}', { error: status.error ?? '' })
      : t('Connecting…')

function Field({ label, value, onChange, multiline = false, disabled = false, placeholder }) {
  return h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t(label))),
    h(multiline ? 'textarea' : 'input', {
      className: multiline ? 'bt-input bt-input-area' : 'bt-input',
      value,
      disabled,
      maxLength: label === 'Name' ? 32 : undefined,
      placeholder,
      spellCheck: false,
      onChange: event => onChange(event.target.value),
    }))
}

function CapabilityForm({ draft, setDraft, items, actions, onClose }) {
  const [error, setError] = useState('')
  const set = (key, value) => setDraft(previous => ({ ...previous, [key]: value }))
  const submit = async event => {
    event.preventDefault()
    setError('')
    let payload
    try {
      payload = { name: draft.name.trim(), kind: draft.kind, description: draft.description }
      if (draft.kind === 'mcp' && draft.transport === 'stdio') {
        payload.transport = 'stdio'
        payload.command = draft.command
        payload.args = draft.argsText.split('\n').filter(line => line !== '')
        payload.env = parseMap(draft.envText, t('Environment'))
      } else if (draft.kind === 'mcp') {
        payload.transport = 'streamable-http'
        payload.url = draft.url
        payload.headers = parseMap(draft.headersText, t('Headers'))
      } else if (draft.kind === 'skill') payload.content = draft.content
      else payload.items = draft.items
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      return
    }
    try {
      await actions.saveCapability(payload)
      onClose()
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    }
  }
  const available = items.filter(item => item.name !== draft.name && ['mcp', 'skill'].includes(item.kind))
  return h('form', { className: 'bt-set-card bt-task-form', onSubmit: submit },
    h(Field, { label: 'Name', value: draft.name, disabled: draft.originalName !== undefined, onChange: value => set('name', value), placeholder: 'my-tool' }),
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Type'))),
      h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Type'),
        value: draft.kind,
        disabled: draft.originalName !== undefined,
        options: ['mcp', 'skill', 'pack'].map(kind => ({ value: kind, label: t(kind === 'mcp' ? 'MCP server' : kind === 'skill' ? 'Skill' : 'Pack') })),
        onChange: value => set('kind', value),
      })),
    h(Field, { label: 'Description', value: draft.description, onChange: value => set('description', value) }),
    draft.kind === 'mcp' ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Connection'))),
      h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Connection'),
        value: draft.transport,
        options: [
          { value: 'stdio', label: t('Local command') },
          { value: 'streamable-http', label: t('HTTP server') },
        ],
        onChange: value => set('transport', value),
      })) : null,
    draft.kind === 'mcp' && draft.transport === 'stdio' ? h(Fragment, null,
      h(Field, { label: 'Command', value: draft.command, onChange: value => set('command', value) }),
      h(Field, { label: 'Arguments (one per line)', value: draft.argsText, onChange: value => set('argsText', value), multiline: true }),
      h(Field, { label: 'Environment', value: draft.envText, onChange: value => set('envText', value), multiline: true, placeholder: t('{"API_KEY": "$DSH_SECRET_MY_KEY"}') })) : null,
    draft.kind === 'mcp' && draft.transport === 'streamable-http' ? h(Fragment, null,
      h(Field, { label: 'URL', value: draft.url, onChange: value => set('url', value) }),
      h(Field, { label: 'Headers', value: draft.headersText, onChange: value => set('headersText', value), multiline: true, placeholder: t('{"API_KEY": "$DSH_SECRET_MY_KEY"}') })) : null,
    draft.kind === 'skill' ? h(Field, { label: 'Skill instructions', value: draft.content, onChange: value => set('content', value), multiline: true }) : null,
    draft.kind === 'pack' ? h(Fragment, null,
      available.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Save an MCP server or skill first.')))
        : available.map(item => h('label', { key: item.name, className: 'bt-set-row bt-bs-row' },
          h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, item.name)),
          h('input', { type: 'checkbox', checked: draft.items.includes(item.name), onChange: event => set('items', event.target.checked ? [...draft.items, item.name] : draft.items.filter(name => name !== item.name)) })))) : null,
    error ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, error)) : null,
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onClose }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm' }, draft.originalName ? t('Save changes') : t('Add capability'))))
}

function CapabilityRow({ item, onEdit, onDelete, onApprove, confirming, disabled = false }) {
  const detail = item.kind === 'pack' ? `${t('Pack')}: ${(item.items ?? []).join(', ') || t('No items')}`
    : item.kind === 'mcp' ? item.transport === 'stdio' ? t('Local command') : t('HTTP server')
      : t('Skill')
  const badge = item.kind === 'mcp' ? 'MCP' : item.kind === 'skill' ? t('Skill') : t('Pack')
  const secondary = item.kind === 'pack'
    ? [item.description, (item.items ?? []).join(', ') || t('No items')].filter(Boolean).join(' · ')
    : item.description || detail
  return h('div', { className: 'bt-connector' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-title' },
          h('span', { className: 'bt-connector-name' }, item.name),
          h('span', { className: 'bt-tag' }, badge)),
        h('span', { className: 'bt-connector-status' }, secondary)),
      h('span', { className: 'bt-connector-actions' },
        item.kind === 'mcp' && item.transport === 'stdio' && !item.approved
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onApprove }, t('Allow')) : null,
        item.builtin ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onEdit }, t('Edit')),
        item.builtin ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onDelete }, confirming ? t('Click again to delete.') : t('Delete')))))
}

const memoryError = failure => failure?.message ?? String(failure)

export function MemoryPackage({ entry, actions, run, readOnly = false }) {
  const engines = [...(entry.engines ?? [])]
  const notify = typeof run === 'function' ? run : promise => promise
  const [source, setSource] = useState('')
  const [installOpen, setInstallOpen] = useState(false)
  const [expanded, setExpanded] = useState(null)
  const [review, setReview] = useState(null)
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState('')
  const locked = useRef(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const disabled = readOnly || Boolean(busy)

  const act = async (key, payload) => {
    if (readOnly || locked.current) return { ok: false, skipped: true }
    locked.current = true
    setExpanded(null)
    setBusy(key)
    setError('')
    let failure = null
    try {
      const task = Promise.resolve().then(() => actions.manageMemoryPackage(payload))
      task.catch(caught => { failure = caught })
      let accepted
      try { accepted = await notify(task) } catch (caught) { throw caught ?? failure }
      let result
      try { result = await task } catch (caught) { throw caught ?? failure }
      if (accepted === false) throw failure ?? new Error(t('Operation failed.'))
      return { ok: true, result }
    } catch (caught) {
      const reason = caught ?? failure
      setError(memoryError(reason))
      return { ok: false, error: reason }
    } finally {
      locked.current = false
      setBusy(null)
    }
  }

  const acceptReview = (result, mode) => {
    if (!result?.reviewId || !result.id) { setError(t('Inspection did not return an install review.')); return }
    setReview({ ...result, mode })
  }

  const inspectSource = async event => {
    event?.preventDefault?.()
    if (disabled || locked.current) return
    const value = source.trim()
    if (!value) { setError(t('Enter a GitHub repository URL or an absolute local folder.')); return }
    setConfirming('')
    setReview(null)
    const outcome = await act('inspect', { action: 'inspect', source: value })
    if (outcome.ok) acceptReview(outcome.result, 'install')
  }

  const inspectUpdate = async id => {
    if (disabled || locked.current) return
    setConfirming('')
    setReview(null)
    const outcome = await act(`inspect:${id}`, { action: 'inspect', id })
    if (outcome.ok) acceptReview(outcome.result, 'update')
  }

  const installReview = async () => {
    if (!review?.reviewId || disabled || locked.current) return
    const { mode, id } = review
    const outcome = await act(`install:${id}`, { action: 'install', reviewId: review.reviewId })
    if (outcome.skipped) return
    setReview(null)
    if (outcome.ok && mode === 'install') { setSource(''); setInstallOpen(false) }
  }

  const enable = async id => {
    if (disabled || locked.current) return
    setConfirming('')
    const outcome = await act(`enable:${id}`, { action: 'enable', id })
    if (outcome.ok) setReview(null)
  }

  const disable = async id => {
    if (disabled || locked.current) return
    setConfirming('')
    const outcome = await act(`disable:${id}`, { action: 'disable', id })
    if (outcome.ok) setReview(null)
  }

  const uninstall = async id => {
    if (disabled || locked.current) return
    if (confirming !== id) { setConfirming(id); return }
    setConfirming('')
    const outcome = await act(`uninstall:${id}`, { action: 'uninstall', id })
    if (outcome.ok) setReview(null)
  }

  const button = (action, label, onClick, className = 'bt-soft bt-soft-sm') => h('button', {
    type: 'button', className, 'data-action': action, disabled, onClick,
  }, label)

  const meta = engine => {
    const parts = [engine.source]
    if (engine.revision) parts.push(t('Revision {revision}', { revision: engine.revision.slice(0, 12) }))
    return parts.filter(Boolean).join(' · ')
  }

  const infoRow = (label, value, code = false) => h('div', { className: 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t(label))),
    code ? h('code', { className: 'bt-plg-code' }, String(value ?? ''))
      : h('span', { className: 'bt-set-hint' }, String(value ?? '')))

  const reviewCard = review ? h('div', { className: 'bt-set-card', 'data-review': review.mode },
    h('div', { className: 'bt-set-row' }, h('strong', null, review.mode === 'update'
      ? t('Review update: {id}', { id: review.id }) : t('Review installation: {id}', { id: review.id }))),
    infoRow('Engine ID', review.id),
    infoRow('Version', review.version),
    infoRow('Source', review.source),
    infoRow('Revision', review.revision || t('Local folder')),
    infoRow('Digest', review.digest, true),
    h('div', { className: 'bt-set-row' }, h('div', { className: 'bt-plg-banner', 'data-tone': 'warn', role: 'alert' },
      h('span', null, t("Memory engines are native code and can run arbitrary code with Bots' host permissions. Only install packages you trust. Inspection does not run the package; installing saves this reviewed package, which runs when you enable it.")))),
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => { if (!disabled) setReview(null) } }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', 'data-action': 'confirm-install', disabled, onClick: () => installReview() },
        busy === `install:${review.id}` ? t('Installing…') : review.mode === 'update' ? t('Install update') : t('Install engine')))) : null

  const engineCard = engine => {
    const builtin = !engine
    const active = builtin ? !entry.active : entry.active === engine.id
    const open = !builtin && expanded === engine.id
    const name = builtin ? t('Built-in Memory') : engine.id
    return h('div', {
      key: builtin ? 'builtin' : `package:${engine.id}`, className: 'bt-set-card bt-memory-engine',
      'data-engine': engine?.id, 'data-builtin': builtin, 'data-active': active,
    },
    h('div', { className: 'bt-set-row' },
      h('div', { className: 'bt-engine-main' },
        h('span', { className: 'bt-engine-icon' }, h(builtin ? MemoryIcon : StackIcon)),
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-connector-title' }, h('strong', null, name),
            h('span', { className: 'bt-set-hint' }, builtin ? t('Default') : `v${engine.version}`)),
          h('span', { className: 'bt-set-hint' }, builtin ? t('Included with Bots') : meta(engine)))),
      h('div', { className: 'bt-connector-actions' },
        active ? h('span', { className: 'bt-engine-active' }, t('Active'))
          : button(builtin ? 'restore' : 'enable', t('Enable'), () => builtin ? disable(entry.active) : enable(engine.id)),
        builtin ? null : h('button', {
          type: 'button', className: 'bt-soft bt-soft-sm bt-engine-more', disabled, 'data-action': 'more',
          'aria-label': `${t('More')} · ${name}`, 'aria-expanded': open,
          onClick: () => { setConfirming(''); setExpanded(open ? null : engine.id) },
        }, h(DotsIcon)))),
    builtin ? null : h('div', { hidden: !open },
      h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-copy bt-set-hint' }, active
          ? t('Active for all Bots. Disable it before updating or uninstalling; disabling switches back to built-in memory.')
          : t('Uninstalling removes the engine package only; memories are kept.')),
        active ? button('disable', t('Disable'), () => disable(engine.id))
          : h('div', { className: 'bt-connector-actions' },
            button('update', busy === `inspect:${engine.id}` ? t('Inspecting…') : t('Check for update'), () => inspectUpdate(engine.id)),
            button('uninstall', confirming === engine.id ? t('Click again to uninstall.') : t('Uninstall'), () => uninstall(engine.id))))))
  }

  return h(Fragment, null,
    h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Memory'))),
    h('span', { className: 'bt-set-hint' }, t('Choose one memory engine for all Bots. Each Bot’s memories stay separate.')),
    readOnly ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint', role: 'status' }, t('Bots is read-only. Memory engines cannot be changed.'))) : null,
    entry.failed ? h('div', { className: 'bt-plg-banner', 'data-tone': 'error', role: 'alert' }, h('span', null, t('Engine failed to load. Using built-in memory.'))) : null,
    entry.legacy ? h('div', { className: 'bt-plg-banner', 'data-tone': 'warn', role: 'status' }, h('span', null, t('A previous Bots memory engine was found. Install an engine again to keep using it; your memories are kept.'))) : null,
    error ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, error)) : null,
    engineCard(null),
    engines.map(engineCard),
    h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon bt-engine-install', disabled,
      'data-action': 'toggle-install', 'aria-expanded': installOpen,
      onClick: () => {
        if (disabled) return
        setInstallOpen(!installOpen)
        if (review?.mode === 'install') setReview(null)
      },
    }, h(PlusIcon), t('Install a memory engine')),
    reviewCard,
    h('div', { className: 'bt-set-card', hidden: !installOpen, style: installOpen ? undefined : { display: 'none' } },
      h('form', { onSubmit: event => inspectSource(event) },
        h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
          h('span', { className: 'bt-set-copy' },
            h('span', { className: 'bt-bs-label' }, t('Install a memory engine')),
            h('span', { className: 'bt-set-hint' }, t('Enter an explicit GitHub repository URL or an absolute local folder. Inspection reads the package without running it.'))),
          h('input', {
            className: 'bt-input', type: 'text', value: source, disabled, spellCheck: false,
            placeholder: t('https://github.com/owner/repository or /absolute/local/folder'),
            'aria-label': t('Install source'),
            onChange: event => { setSource(event.target.value); if (review?.mode === 'install') setReview(null) },
          })),
        h('div', { className: 'bt-set-row bt-task-foot' },
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', 'data-action': 'inspect', disabled, onClick: () => inspectSource() },
            busy === 'inspect' ? t('Inspecting…') : t('Inspect package'))))))
}

export function CapabilitiesPage({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const items = [...(roster.capabilities ?? [])].sort((a, b) => a.name.localeCompare(b.name))
  const [draft, setDraft] = useState(null)
  const [confirming, setConfirming] = useState('')
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const startNew = () => { if (!readOnly) setDraft(blank()) }
  const edit = item => {
    if (readOnly) return
    setDraft({
      ...blank(),
      ...item,
      originalName: item.name,
      argsText: (item.args ?? []).join('\n'),
      envText: JSON.stringify(item.env ?? {}, null, 2),
      headersText: JSON.stringify(item.headers ?? {}, null, 2),
      items: [...(item.items ?? [])],
    })
  }
  const remove = item => {
    if (readOnly) return
    if (confirming !== item.name) { setConfirming(item.name); return }
    setConfirming('')
    void run(actions.deleteCapability(item.name))
  }
  return h('section', { className: 'bt-set-section' },
    roster.memoryPackage && actions.manageMemoryPackage ? h(MemoryPackage, { entry: roster.memoryPackage, actions, run, readOnly }) : null,
    h('div', { className: 'bt-la-sec-head' },
      h('h3', null, t('Shared capabilities')),
      draft ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'cap-add', disabled: readOnly, onClick: startNew }, h(PlusIcon), t('Add capability'))),
    draft && !readOnly ? h(CapabilityForm, { draft, setDraft, items, actions, onClose: () => setDraft(null) }) : null,
    h('div', { className: 'bt-set-card bt-connectors-card' },
      items.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No capabilities saved')))
        : items.map(item => h(CapabilityRow, {
          key: item.name,
          item,
          disabled: readOnly,
          confirming: confirming === item.name,
          onEdit: () => edit(item),
          onDelete: () => remove(item),
          onApprove: () => { if (!readOnly) void run(actions.approveCapability(item.name)) },
        }))))
}

export function BotCapabilitiesCard({ bot, roster, actions, run, Card, disabled = false }) {
  const pending = useRef(new Map())
  const [, redraw] = useState(0)
  const refresh = () => redraw(value => value + 1)
  const choose = (name, mode, value) => {
    if (disabled) return
    let entry = pending.current.get(name)
    if ((entry?.desired ?? mode) === value) return
    if (entry) {
      entry.desired = value
      refresh()
      return
    }
    entry = { desired: value, saved: mode }
    pending.current.set(name, entry)
    refresh()
    const save = async () => {
      try {
        while (entry.desired !== entry.saved) {
          const next = entry.desired
          await actions.setBotCapability(bot.id, name, next !== 'off', next === 'catalog' ? 'catalog' : 'always')
          entry.saved = next
        }
      } finally {
        pending.current.delete(name)
        refresh()
      }
    }
    void run(save())
  }
  const items = [...(roster.capabilities ?? [])].sort((a, b) => Number(b.kind === 'pack') - Number(a.kind === 'pack') || a.name.localeCompare(b.name))
  const builtinNames = new Set(items.filter(item => item.builtin).map(item => item.name))
  const attached = new Set(bot.capabilities ?? [])
  const catalog = new Set(bot.packs ?? [])
  const savedMode = name => attached.has(name) ? 'always' : catalog.has(name) ? 'catalog' : 'off'
  const modeOf = name => pending.current.get(name)?.desired ?? savedMode(name)
  const statuses = roster.capabilityStatuses?.[bot.id] ?? {}
  if (items.length === 0) return null
  return h(Card, { title: t('Capabilities') },
    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint bt-capability-hint' }, t('In catalog: the Bot loads this only when it needs it.'))),
    items.map(item => {
      const saved = savedMode(item.name)
      const mode = modeOf(item.name)
      const sources = mode !== 'always' ? items.filter(pack => pack.kind === 'pack' && pack.items?.includes(item.name)
        && (modeOf(pack.name) === 'always' || (mode === 'off' && modeOf(pack.name) === 'catalog'))) : []
      const needsApproval = (mode !== 'off' || sources.length > 0) && item.kind === 'mcp' && item.transport === 'stdio' && !item.approved
      const hint = mode === 'always' && !needsApproval ? statusText(statuses[item.name]) : undefined
      const catalogOnly = item.builtin || (item.kind === 'pack' && item.items?.some(name => builtinNames.has(name)))
      const options = [['catalog', 'In catalog'], ['off', 'Off']]
      if (!catalogOnly) options.unshift(['always', 'Always on'])
      return h('div', { key: item.name, className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, item.name),
          sources.map(pack => h('span', { key: pack.name, className: 'bt-set-hint bt-capability-hint' }, mode === 'off' ? `${t('Off')} · ` : null,
            modeOf(pack.name) === 'always' ? t('Always on via {name}', { name: pack.name }) : t('In catalog via {name}', { name: pack.name }))),
          needsApproval ? h('span', { className: 'bt-set-hint bt-capability-hint' }, t('Needs approval'), ' · ', t('Allow it in Shared capabilities.')) : null,
          hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
        h(Segmented, { label: item.name, value: mode }, options.map(([value, label]) => h('button', {
          key: value, type: 'button', 'aria-pressed': mode === value, disabled,
          onClick: () => choose(item.name, saved, value),
        }, t(label)))))
    }))
}
