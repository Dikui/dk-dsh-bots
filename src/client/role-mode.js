import { createElement as h, Fragment, useState } from 'react'
import { createPortal } from 'react-dom'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { t } from './i18n.js'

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
