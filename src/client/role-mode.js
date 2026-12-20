import { createElement as h, Fragment, useState } from 'react'
import { createPortal } from 'react-dom'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { t } from './i18n.js'

const freezeAccess = (mode, skills = true, deny = [], allow = []) => Object.freeze({
  mode,
  skills,
  deny: Object.freeze([...deny]),
  allow: Object.freeze([...allow]),
})

// Built-in starting templates for Create Bot. Selecting a blueprint only pre-fills
// the form draft; no template reference is persisted on the created Bot.
export const BOT_BLUEPRINTS = Object.freeze([
  Object.freeze({
    id: 'blank',
    label: 'Blank',
    role: '',
    instructions: '',
    permission: undefined,
    dshAccess: freezeAccess('inherit'),
    capabilities: Object.freeze([]),
    packs: Object.freeze([]),
  }),
  Object.freeze({
    id: 'reviewer',
    label: 'Code reviewer',
    role: 'Code reviewer',
    instructions: 'Review diffs and code for bugs, edge cases, security risks, and missing tests. Explain findings concisely with file paths and line numbers before proposing fixes.',
    permission: 'read-only',
    dshAccess: freezeAccess('restrict'),
    capabilities: Object.freeze([]),
    packs: Object.freeze(['blast-radius', 'sharpen-ask']),
  }),
  Object.freeze({
    id: 'architect',
    label: 'Architect',
    role: 'Architect',
    instructions: 'Design clean, modular architectures with clear interfaces and minimal coupling. Trade off options explicitly, document invariants, and identify migration risks before implementation.',
    permission: 'read-only',
    dshAccess: freezeAccess('inherit'),
    capabilities: Object.freeze([]),
    packs: Object.freeze(['blast-radius', 'sharpen-ask']),
  }),
  Object.freeze({
    id: 'researcher',
    label: 'Researcher',
    role: 'Researcher',
    instructions: 'Gather primary-source evidence, verify claims directly against files or authoritative references, and deliver concise structured summaries with citations.',
    permission: 'read-only',
    dshAccess: freezeAccess('restrict'),
    capabilities: Object.freeze([]),
    packs: Object.freeze(['sharpen-ask']),
  }),
  Object.freeze({
    id: 'copy',
    label: 'Copywriter',
    role: 'Copywriter',
    instructions: 'Write clear, natural, audience-appropriate copy. Keep phrasing concise, preserve technical accuracy, and adapt tone cleanly across UI labels, docs, and announcements.',
    permission: 'workspace-write',
    dshAccess: freezeAccess('restrict'),
    capabilities: Object.freeze([]),
    packs: Object.freeze([]),
  }),
])

// Suggestions write the same free-form role used by the Bot identity prompt.
// Never replace the user's instructions or derive permissions from a title.
export function RoleChoices({ value, disabled, onPick, portalRef }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu()
  const [saving, setSaving] = useState(false)
  const titles = [t('Product manager'), t('Architect'), t('Software engineer'), t('Code reviewer'), t('Test engineer')]
  const options = h('div', {
    ref: menu, className: `bt-menu bt-model-menu${shownPlace?.bottom !== undefined ? ' bt-menu-up' : ''}`,
    role: 'menu', 'aria-label': t('Role Mode'), style: shownPlace, 'data-leaving': leaving || undefined,
  }, h('div', { className: 'bt-model-scroll' }, titles.map(title => h('button', {
      key: title, type: 'button', className: 'bt-preset-item', disabled: disabled || saving,
      role: 'menuitemradio', 'aria-checked': value === title,
      onClick: async () => {
        close()
        if (disabled || saving || value === title) return
        setSaving(true)
        try { await onPick(title) } finally { setSaving(false) }
      },
    }, title))))
  return h(Fragment, null,
    h('button', {
      ref: button, type: 'button', className: 'bt-model-trigger', disabled: disabled || saving,
      'aria-haspopup': 'menu', 'aria-expanded': isOpen, 'aria-label': t('Role Mode'), onClick: isOpen ? close : () => open(),
    }, h('span', { className: 'bt-model-name' }, value || t('Job title')), h(Caret)),
    shownPlace ? createPortal(options, portalRef?.current ?? document.body) : null)
}
