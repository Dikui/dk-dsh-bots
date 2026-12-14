// The parent overlay owns showModal, Escape/close handling and the dialog ref.
const paths = {
  pin: 'M15 3l6 6-3 1-5 5v4l-8-8h4l5-5zM9 15l-6 6',
  unread: 'M12 4H5a2 2 0 0 0-2 2v14l4-3h12a2 2 0 0 0 2-2v-4M21 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  bell: 'M18 9a6 6 0 0 0-12 0c0 5-2 6-3 8h18c-1-2-3-3-3-8M10 20q2 3 4 0',
  folder: 'M3 6q0-2 2-2h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2zM8 13h8m-3-3 3 3-3 3',
  pencil: 'M16 4l4 4L8 20l-5 1 1-5zM13 7l4 4',
  edit: 'M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  copy: 'M8 8h13v13H8zM5 16H3V3h13v2',
  star: 'M12 2l3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1z',
  markdown: 'M2 5h20v14H2zM6 15V9l3 4 3-4v6M17 9v6m-2-2 2 2 2-2',
  id: 'M10 3L6 21M18 3l-4 18M4 9h17M3 15h17',
  stop: 'M3 3h12v4M3 3v18h12v-4M9 12h13m-4-4 4 4-4 4',
  hide: 'M3 3l18 18M10 5q7-1 12 7l-3 4M6 6l-4 6q5 9 14 6M9 9a4 4 0 0 0 6 6',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'M4 12l5 5 11-11',
}

function navigateMenu(event) {
  const { key, currentTarget, target } = event
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
  event.preventDefault()
  const items = Array.from(currentTarget.querySelectorAll('button:enabled'))
  const offset = key === 'ArrowUp' ? -1 : 1
  const index = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (items.indexOf(target) + offset + items.length) % items.length
  items[index]?.focus()
}

export function renderBotMenu({ React, t, store, snap, actions, dlgRef, type, data, BotAvatar, listAvatarBlueprints, INKS }) {
  const h = React.createElement
  const bot = snap.bots.find(b => b.id === data?.botId)
  const busy = Boolean(snap.menuBusy)
  const close = () => { if (!busy) store.closeDialog() }
  const base = {
    ref: dlgRef, key: type, 'data-dk-bots-dialog': type, 'aria-busy': busy,
    onCancel: e => { if (busy) e.preventDefault() },
  }
  const icon = (name, slash = false) => h('svg', {
    width: 16, height: 16, viewBox: '0 0 24 24', stroke: 'currentColor', strokeWidth: 1.65,
    strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none', 'aria-hidden': true,
  }, h('path', { d: paths[name] + (slash ? 'M3 3l18 18' : '') }))
  const error = snap.menuError && h('div', { className: 'bt-options-error', role: 'alert' }, snap.menuError)
  const dialog = (title, ...body) => h('dialog', { ...base, className: 'bt-dialog bt-options-form', 'aria-label': title },
    h('div', { className: 'bt-dialog-head' }, h('span', { className: 'bt-dialog-title' }, title),
      h('button', { type: 'button', className: 'bt-round', disabled: busy, onClick: close, 'aria-label': t('close') }, icon('close'))),
    ...body, error)
  if (type === 'bot-hidden') {
    const hidden = snap.bots.filter(b => b.hidden)
    return dialog(t('menuHidden'), hidden.length ? hidden.map(b => h('div', { className: 'bt-options-hidden', key: b.id },
      h(BotAvatar, { botId: b.id, avatarId: b.avatarId, ink: b.ink, size: 32, interactive: false, motion: 'off' }),
      h('span', null, b.name), h('button', { type: 'button', className: 'bt-btn', disabled: busy,
        onClick: () => actions.updateBot(b.id, 'flags', { hidden: false }) }, t('menuRestore')))) : t('menuNoHidden'))
  }
  if (!bot) return dialog(t('menuMissing'))
  const update = (action, fields) => actions.updateBot(bot.id, action, fields)
  if (type === 'bot-menu') {
    const open = next => () => store.openDialog(next, data)
    const flags = fields => () => update('flags', fields)
    const tile = snap.bots[0]?.id === bot.id
    const main = tile || bot.isMain
    const item = (label, symbol, onClick, { danger, slash, key } = {}) => h('button', {
      key: key ?? symbol, type: 'button', role: 'menuitem', disabled: busy, onClick,
      className: danger ? 'is-danger' : undefined,
    }, icon(symbol, slash), h('span', null, label))
    const groups = [
      [!tile && item(t(bot.pinned ? 'menuUnpin' : 'menuPin'), 'pin', flags({ pinned: !bot.pinned }), { slash: bot.pinned }),
        item(t(bot.unread ? 'menuRead' : 'menuUnread'), 'unread', flags({ unread: !bot.unread })),
        item(t(bot.muted ? 'menuUnmute' : 'menuMute'), 'bell', flags({ muted: !bot.muted }), { slash: !bot.muted })],
      [!tile && item(t('menuMove'), 'folder', open('bot-section'))],
      [item(t('menuRename'), 'pencil', open('bot-rename')), item(t('menuEdit'), 'edit', open('bot-edit')),
        !bot.private && item(t('menuDuplicate'), 'copy', () => update('duplicate', { name: t('menuCopyName', { name: bot.name }) })),
        !main && !bot.private && item(t('menuMakeMain'), 'star', () => update('main', { isMain: true })),
        main && snap.bots.filter(b => b.isMain).length > 1 && item(t('menuRemoveMain'), 'star', () => update('main', { isMain: false }), { slash: true })],
      [item(t('menuMarkdown'), 'markdown', () => actions.copyConversation(bot.id, 'markdown')),
        item(t('menuID'), 'id', () => actions.copyConversation(bot.id, 'id'))],
      (bot.waits ?? []).map(wait => item(t('menuAbandon', { name: wait.name }), 'stop', () => actions.abandonWait(bot.id, wait.id), { key: wait.id })),
      [!main && item(t('menuHide'), 'hide', flags({ hidden: true })), !main && item(t('deleteBot'), 'trash', open('delete-bot'), { danger: true })],
    ]
    const title = t('botOptions', { name: bot.name })
    return h('dialog', { ...base, className: 'bt-dialog bt-options', 'aria-label': title,
      style: { '--menu-x': `${data.x ?? 8}px`, '--menu-y': `${data.y ?? 8}px` },
      onClick: e => { if (e.target === e.currentTarget) close() },
      onContextMenu: e => { e.preventDefault(); close() },
    }, error, h('div', { role: 'menu', 'aria-label': title, onKeyDown: navigateMenu },
      groups.map((group, index) => group.some(Boolean) && h('div', { key: index, role: 'group' }, group))))
  }
  const form = (submitLabel, onSubmit, ...children) => h('form', {
    onSubmit: e => { e.preventDefault(); if (!busy) onSubmit(new FormData(e.currentTarget)) },
  }, ...children, h('div', { className: 'bt-options-footer' },
    h('button', { type: 'button', className: 'bt-btn', onClick: close, disabled: busy }, t('cancel')),
    h('button', { type: 'submit', className: 'bt-btn bt-btn-primary', disabled: busy }, t(submitLabel))))
  const field = (name, label, value, required = true) => h('label', { className: 'bt-options-field' }, t(label),
    h('input', { name, className: 'bt-input', required, pattern: required ? '.*\\S.*' : undefined, defaultValue: value, disabled: busy }))
  if (type === 'bot-section') {
    const sections = ['', ...new Set(snap.bots.map(b => b.section).filter(Boolean))]
    const move = section => update('section', { section })
    return dialog(t('menuMove'), bot.pinned && h('p', null, t('menuPinnedHelp')), h('div', { className: 'bt-options-sections' }, sections.map(section => {
      const active = (bot.section || '') === section
      return h('button', { type: 'button', key: section, className: 'bt-btn', disabled: busy || active,
        'aria-current': active, onClick: () => move(section) }, section || t('menuUngrouped'), active && icon('check'))
    })), form('menuCreateMove', values => move(values.get('section').trim()), field('section', 'menuNewSection', '')))
  }
  if (type !== 'bot-edit' && type !== 'bot-rename') return null
  const edit = type === 'bot-edit'
  return dialog(t(edit ? 'menuEdit' : 'menuRename'), form('menuSave', values => {
    const name = values.get('name').trim()
    if (!edit) return update('rename', { name })
    return update('edit', { name, role: values.get('role').trim(), avatarId: values.get('avatarId'), ink: values.get('ink') })
  }, field('name', 'menuName', bot.name), edit && field('role', 'role', bot.role),
  edit && h('fieldset', { disabled: busy }, h('legend', null, t('choose')),
    h('div', { className: 'bt-picker-grid' }, listAvatarBlueprints().map(bp => h('label', { className: 'bt-picker-item', key: bp.id },
      h('input', { type: 'radio', name: 'avatarId', value: bp.id, defaultChecked: bot.avatarId === bp.id, required: true }),
      h(BotAvatar, { botId: `edit-${bp.id}`, avatarId: bp.id, ink: bot.ink, size: 34, motion: 'off', interactive: false }),
      bp.labelKey ? t(bp.labelKey) : bp.label)))),
  edit && h('fieldset', { disabled: busy }, h('legend', null, t('menuColor')),
    h('div', { className: 'bt-ink-row' }, Object.values(INKS).map(k => h('input', {
      type: 'radio', name: 'ink', className: 'bt-swatch', key: k.id, value: k.id, defaultChecked: bot.ink === k.id, required: true,
      'aria-label': t(k.labelKey), title: t(k.labelKey), style: { background: k.dark },
    }))))))
}
