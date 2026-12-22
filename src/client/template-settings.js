import { createElement as h, useEffect, useState } from 'react'
import {
  TEMPLATE_INSTRUCTIONS_MAX,
  TEMPLATE_NAME_MAX,
  TEMPLATE_ROLE_MAX,
} from '../shared/bot-templates.js'
import { savedTemplatesForRoster } from './bot-templates.js'
import { PlusIcon } from './icons.js'
import { t } from './i18n.js'
import { isImeComposing } from './enter-key.js'

const blankDraft = () => ({ id: undefined, name: '', role: '', instructions: '' })

const previewLine = (item) => {
  const first = String(item.instructions ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean)
  return first || item.role || ''
}

function TemplateForm({ draft, setDraft, actions, onClose }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const editing = draft.id !== undefined
  const set = (key, value) => setDraft(prev => (prev ? { ...prev, [key]: value } : prev))
  const submit = async (event) => {
    event.preventDefault()
    if (busy) return
    const name = draft.name.trim()
    const role = draft.role.trim()
    const instructions = draft.instructions.trim()
    if (!name) { setError(t('Enter a template name')); return }
    if (!role && !instructions) { setError(t('Enter a label or instructions for the template')); return }
    setError('')
    setBusy(true)
    try {
      const payload = { ...(editing ? { id: draft.id } : {}), name, role, instructions }
      await actions.saveTemplate(payload)
      onClose()
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      setBusy(false)
    }
  }
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && !isImeComposing(event)) {
      event.preventDefault?.()
      event.stopPropagation?.()
      event.nativeEvent?.stopPropagation?.()
      onClose()
    }
  }
  return h('form', { className: 'bt-set-card bt-task-form', onSubmit: submit, onKeyDown },
    h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Template name'))),
      h('input', {
        className: 'bt-input',
        value: draft.name,
        disabled: busy,
        maxLength: TEMPLATE_NAME_MAX,
        placeholder: t('e.g. Asset manager'),
        'aria-label': t('Template name'),
        onChange: event => set('name', event.target.value),
      })),
    h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Label'))),
      h('input', {
        className: 'bt-input',
        value: draft.role,
        disabled: busy,
        maxLength: TEMPLATE_ROLE_MAX,
        placeholder: t('Research, admin…'),
        'aria-label': t('Label'),
        onChange: event => set('role', event.target.value),
      })),
    h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Instructions'))),
      h('textarea', {
        className: 'bt-input bt-input-area bt-create-instructions',
        value: draft.instructions,
        disabled: busy,
        maxLength: TEMPLATE_INSTRUCTIONS_MAX,
        placeholder: t('What this Bot is responsible for…'),
        'aria-label': t('Instructions'),
        onChange: event => set('instructions', event.target.value),
      })),
    error ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, error)) : null,
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onClose }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy }, editing ? t('Save changes') : t('Save template'))))
}

function TemplateRow({ item, onEdit, onDelete, confirming, disabled = false }) {
  return h('div', { className: 'bt-connector', 'data-template-row': item.id },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-title' },
          h('span', { className: 'bt-connector-name' }, item.name),
          item.role && item.role !== item.name ? h('span', { className: 'bt-tag' }, item.role) : null),
        h('span', { className: 'bt-connector-status' }, previewLine(item))),
      h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onEdit }, t('Edit')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onDelete }, confirming ? t('Click again to delete.') : t('Delete')))))
}

export function TemplatesPage({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const items = savedTemplatesForRoster(roster)
  const [draft, setDraft] = useState(null)
  const [confirming, setConfirming] = useState('')
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const startNew = () => { if (!readOnly) setDraft(blankDraft()) }
  const edit = (item) => {
    if (readOnly) return
    setConfirming('')
    setDraft({
      id: item.id,
      name: item.name,
      role: item.role,
      instructions: item.instructions,
    })
  }
  const remove = (item) => {
    if (readOnly) return
    if (confirming !== item.id) { setConfirming(item.id); return }
    setConfirming('')
    if (draft?.id === item.id) setDraft(null)
    void run(actions.deleteTemplate(item.id))
  }
  return h('section', { className: 'bt-set-section', 'data-setting': 'templates' },
    h('div', { className: 'bt-la-sec-head' },
      h('h3', null, t('Templates · {count}', { count: items.length })),
      draft ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'template-add', disabled: readOnly, onClick: startNew }, h(PlusIcon), t('New template'))),
    draft && !readOnly ? h(TemplateForm, { key: draft.id ?? 'new', draft, setDraft, actions, onClose: () => setDraft(null) }) : null,
    h('div', { className: 'bt-set-card bt-connectors-card' },
      items.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No templates saved yet.')))
        : items.map(item => h(TemplateRow, {
          key: item.id,
          item,
          disabled: readOnly,
          confirming: confirming === item.id,
          onEdit: () => edit(item),
          onDelete: () => remove(item),
        }))))
}
