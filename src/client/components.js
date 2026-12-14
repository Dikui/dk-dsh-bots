// DS-Bot visual components built directly on React and DSH host tokens.
import { INKS, listAvatarBlueprints } from './avatar/blueprints.js'
import { deriveBotAvatarState, PANEL_INBOX_KEY } from './state.js'
import { renderBotMenu } from './menu.js'

function useStoreSnapshot(React, store) {
  if (typeof React.useSyncExternalStore === 'function') {
    return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  }
  const [snap, setSnap] = React.useState(() => store.getSnapshot())
  React.useEffect(() => store.subscribe(() => setSnap(store.getSnapshot())), [store])
  return snap
}

const stateLabel = (t, st) => {
  switch (st) {
    case 'waiting': return t('waiting')
    case 'working': return t('working')
    case 'thinking': return t('thinking')
    case 'calling': return t('calling')
    case 'speaking': return t('speaking')
    case 'error': return t('error')
    case 'completed': return t('completed')
    case 'celebrating': return t('celebrating')
    case 'resting': return t('resting')
    case 'listening': return t('listening')
    default: return t('idle')
  }
}

export function createComponents({ React, t, store, BotAvatar, actions, displayBot }) {
  const h = React.createElement
  const Frag = React.Fragment
  function text(value) {
    if (!value || typeof value === 'string') return value
    const { key, params } = value
    if (params?.botId) {
      const bot = store.getSnapshot().bots.find(b => b.id === params.botId)
      return t(key, { name: displayBot(bot)?.name ?? params.botId })
    }
    if (key === 'failed') return t(key, { reason: t(params.reason) })
    return t(key, params)
  }
  function useSnapshot() {
    const snap = useStoreSnapshot(React, store)
    const bots = snap.bots.map(displayBot)
    return { ...snap, bots, lastNotice: text(snap.lastNotice) }
  }

  // Clean inline outline SVG icons
  const IconSearch = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true },
    h('circle', { cx: 7, cy: 7, r: 4.5 }),
    h('path', { d: 'M10.5 10.5L14 14', strokeLinecap: 'round' }))
  const IconPlus = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('path', { d: 'M8 3.2v9.6M3.2 8h9.6', strokeLinecap: 'round' }))
  const IconSidebar = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
    h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
    h('path', { d: 'M6 2.5v11' }))
  const IconBoard = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
    h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
    h('path', { d: 'M6 2.5v11M10 2.5v11' }))
  const IconHistory = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
    h('circle', { cx: 8, cy: 8, r: 6 }), h('path', { d: 'M8 4.5V8l2.5 1.5', strokeLinecap: 'round' }))
  const IconInbox = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
    h('path', { d: 'M2.5 9.5l1.6-6h7.8l1.6 6v4H2.5z', strokeLinejoin: 'round' }),
    h('path', { d: 'M2.5 9.5h3.2l1 1.8h2.6l1-1.8h3.2' }))
  const IconBack = () => h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('path', { d: 'M10 3.5L5.5 8 10 12.5', strokeLinecap: 'round', strokeLinejoin: 'round' }))
  const IconClose = () => h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('path', { d: 'M4 4l8 8M12 4l-8 8', strokeLinecap: 'round' }))

  function FooterModeTrigger({ wide = true }) {
    const snap = useSnapshot()
    if (snap.surfaceMode === 'bot') return null
    const mainBot = snap.bots[0]
    const totalNeedsYou = pendingCount(snap)
    const label = t('footer', { count: totalNeedsYou })
    return h('button', {
      type: 'button',
      className: wide ? 'bt-footer-pill' : 'bt-footer-pill is-rail',
      'data-dk-bots-entry': 'footer',
      title: label,
      'aria-label': label,
      onClick: () => actions.enterBotMode(),
    },
    mainBot ? h(BotAvatar, {
      botId: mainBot.id,
      avatarId: mainBot.avatarId,
      ink: mainBot.ink,
      state: deriveBotAvatarState(mainBot, snap),
      motion: snap.motionTier,
      size: 18,
      interactive: false,
    }) : null,
    totalNeedsYou > 0 ? h('span', { className: 'bt-footer-badge' }, String(totalNeedsYou)) : null)
  }

  function BotsSidebar(props) {
    function menu(event, bot) {
      event.preventDefault()
      event.stopPropagation()
      const rect = event.currentTarget.getBoundingClientRect()
      store.openDialog('bot-menu', { botId: bot.id, x: event.clientX || rect.left, y: event.clientY || rect.bottom })
    }
    const snap = useSnapshot()
    const activeId = snap.panel === 'board' || snap.panel === 'inbox' ? null : snap.selectedBotId
    const wide = Boolean(props.drawer || !props.collapsed)
    const mainBot = snap.bots[0]
    const groups = new Map()
    for (const bot of snap.bots.slice(1).filter(b => !b.hidden)) {
      const key = bot.pinned ? null : bot.section
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(bot)
    }
    const groupKeys = [...groups.keys()].sort((a,b) => Number(b === null) - Number(a === null) || Number(b === '') - Number(a === ''))
    const otherBots = groupKeys.flatMap(key => groups.get(key))
    const hasSections = groupKeys.some(Boolean)
    function indicators(bot) {
      return h(Frag, null,
        bot.isMain && bot !== mainBot && h('span', { title: t('menuMainLabel'), className: 'bt-main-star' }, '★'),
        bot.muted && h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-label': t('menuMuted') },
          h('path', { d: 'M2 2l12 12M4 5q-1 2-1 6h8M6 3q6-3 7 6M6 13q2 2 4 0' })),
        bot.unread && h('span', { className: 'bt-unread-dot', role: 'img', 'aria-label': t('menuUnreadStatus') }))
    }
    function more(bot) {
      const label = t('botOptions', { name: bot.name })
      return h('button', { type: 'button', className: 'bt-round bt-more', title: label,
        'aria-label': label, 'aria-haspopup': 'dialog', onClick: e => menu(e, bot) }, '⋯')
    }
    const totalNeedsYou = pendingCount(snap)

    function panelButton(panel, label, Icon, count) {
      return h('button', {
        type: 'button', className: wide ? 'bt-side-nav' : 'bt-round', title: label,
        'aria-current': snap.panel === panel ? 'page' : undefined,
        onClick: () => actions.openPanel(panel),
      }, h(Icon), wide && h('span', { style: { flex: 1, textAlign: 'left' } }, label),
      count > 0 && h('span', { className: 'bt-unread' }, String(count)))
    }
    const board = panelButton('board', t('globalBoard'), IconBoard)
    const inbox = panelButton('inbox', t('inbox'), IconInbox, totalNeedsYou)

    if (!wide) {
      return h('aside', { className: 'bt-side is-rail', 'data-dk-bots-sidebar': 'rail' },
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: t('expand'),
          onClick: () => actions.toggleSidebar(),
        }, h(IconSidebar)),
        h('div', { className: 'bt-list', style: { alignItems: 'center', marginTop: 8 } },
          [mainBot, ...otherBots].filter(Boolean).map((bot, idx) => h('button', {
            key: bot.id,
            type: 'button',
            className: 'bt-round',
            style: { width: 40, height: 40, position: 'relative' },
            'aria-current': activeId === bot.id ? 'page' : undefined,
            title: bot.name,
            onContextMenu: e => menu(e, bot),
            onClick: () => actions.openBotConversation(bot.id),
          }, h(BotAvatar, {
            botId: bot.id,
            avatarId: bot.avatarId,
            ink: bot.ink,
            state: deriveBotAvatarState(bot, snap),
            motion: snap.motionTier,
            size: idx === 0 ? 28 : 24,
            interactive: false,
          }), bot.unread && h('span', { className: 'bt-unread-dot' })))),
        h('div', { className: 'bt-side-foot' },
          board, inbox,
          h('button', { type: 'button', className: 'bt-round', title: t('back'), onClick: () => actions.exitBotMode() }, h(IconBack))))
    }

    return h('aside', { className: 'bt-side', 'data-dk-bots-sidebar': 'full' },
      h('div', { className: 'bt-side-top', 'data-window-drag': '' },
        h('button', {
          type: 'button',
          className: 'bt-brand',
          onClick: () => mainBot && actions.openBotConversation(mainBot.id),
        },
        h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'var(--bt-accent)', 'aria-hidden': true },
          h('rect', { x: 2, y: 3, width: 12, height: 10, rx: 5 })),
        h('span', null, t('bots'))),
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: t('newBot'),
          onClick: () => store.openDialog('new-bot'),
        }, h(IconPlus)),
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: t('search'),
          onClick: () => store.openDialog('search'),
        }, h(IconSearch)),
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: t('collapse'),
          onClick: () => actions.toggleSidebar(),
        }, h(IconSidebar))),

      h('div', { className: 'bt-list' },
        mainBot ? h('div', { className: 'bt-tile-wrap bt-row-wrap', onContextMenu: e => menu(e, mainBot) },
          h('button', {
            type: 'button',
            className: 'bt-tile',
            'aria-current': activeId === mainBot.id ? 'page' : undefined,
            onClick: () => actions.openBotConversation(mainBot.id),
          },
          h(BotAvatar, {
            botId: mainBot.id,
            avatarId: mainBot.avatarId,
            ink: mainBot.ink,
            state: deriveBotAvatarState(mainBot, snap),
            motion: snap.motionTier,
            size: 60,
          }),
          h('span', { className: 'bt-row-top bt-tile-name' },
            h('span', { className: 'bt-row-title' }, mainBot.name), indicators(mainBot),
            !mainBot.muted && mainBot.needsYouCount > 0 && h('span', { className: 'bt-unread',
              'aria-label': t('pending', { count: mainBot.needsYouCount }) }, String(mainBot.needsYouCount)))), more(mainBot)) : null,

        groupKeys.map(key => h(Frag, { key: JSON.stringify(key) },
          (key || key === null || hasSections) && h('div', { className: 'bt-section-name' },
            key === null ? t('menuPinnedLabel') : key || t('menuOthers')),
          groups.get(key).map((bot) => h('div', {
          key: bot.id, className: 'bt-row-wrap', onContextMenu: e => menu(e, bot),
        }, h('button', {
          type: 'button',
          className: 'bt-row',
          'aria-current': activeId === bot.id ? 'page' : undefined,
          onClick: () => actions.openBotConversation(bot.id),
        },
        h(BotAvatar, {
          botId: bot.id,
          avatarId: bot.avatarId,
          ink: bot.ink,
          state: deriveBotAvatarState(bot, snap),
          motion: snap.motionTier,
          size: 36,
        }),
        h('div', { className: 'bt-row-body' },
          h('div', { className: 'bt-row-top' },
            h('span', { className: 'bt-row-title' }, bot.name), indicators(bot))),
        !bot.muted && bot.needsYouCount > 0 ? h('span', { className: 'bt-unread' }, String(bot.needsYouCount)) : null), more(bot)))))),

      h('div', { className: 'bt-side-foot' },
        snap.bots.some(b => b.hidden) && h('button', { type: 'button', className: 'bt-side-nav',
          onClick: () => store.openDialog('bot-hidden') }, t('menuHidden'), ' · ', snap.bots.filter(b => b.hidden).length),
        board, inbox,
        h('button', {
          type: 'button',
          className: 'bt-exit-pill',
          'data-dk-bots-exit': 'agent',
          onClick: () => actions.exitBotMode(),
        },
        h(IconBack),
        h('span', null, t('back')))))
  }

  function PaneDivider({ right, width, min, max, setWidth, preview, collapse }) {
    const drag = React.useRef(null)
    React.useEffect(() => () => preview(false), [preview])
    const resize = (start, delta) => setWidth(Math.max(min, Math.min(max, start + (right ? -delta : delta))))
    return h('div', {
      className: 'bt-divider', role: 'separator', tabIndex: 0, title: t('resizePane'),
      'aria-label': t(right ? 'details' : 'bots'), 'aria-orientation': 'vertical',
      'aria-valuenow': width, 'aria-valuemin': min, 'aria-valuemax': max,
      onPointerDown(e) {
        if (e.button !== 0 || !e.isPrimary || drag.current) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { id: e.pointerId, x: e.clientX, width, snapped: false }
      },
      onPointerMove(e) {
        const start = drag.current
        if (start?.id !== e.pointerId) return
        const delta = e.clientX - start.x
        const proposed = start.width + (right ? -delta : delta)
        // Separate snap and release thresholds prevent flicker around the edge.
        start.snapped = proposed < min - (start.snapped ? 16 : 48)
        preview(start.snapped)
        if (!start.snapped) resize(start.width, delta)
      },
      onPointerUp(e) {
        const start = drag.current
        if (start?.id !== e.pointerId) return
        drag.current = null
        if (start.snapped) {
          setWidth(start.width)
          preview(false)
          collapse()
        }
      },
      onLostPointerCapture() {
        if (!drag.current) return
        setWidth(drag.current.width)
        drag.current = null
        preview(false)
      },
      onKeyDown(e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        resize(width, e.key === 'ArrowLeft' ? -16 : 16)
      },
    })
  }

  function BotWindow() {
    const snap = useSnapshot()
    const [leftWidth, setLeft] = React.useState(264)
    const [rightWidth, setRight] = React.useState(340)
    const [railPreview, previewLeft] = React.useState(false)
    const [closePreview, previewRight] = React.useState(false)
    const [viewport, setViewport] = React.useState(window.innerWidth)
    React.useLayoutEffect(() => {
      if (snap.surfaceMode !== 'bot') return
      const update = () => setViewport(window.innerWidth)
      update()
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }, [snap.surfaceMode])
    React.useEffect(() => {
      if (snap.surfaceMode !== 'bot') return
      let loading = false
      async function refresh() {
        if (document.hidden || loading) return
        loading = true
        try { await store.board('list') }
        catch { /* Keep the last snapshot and retry on the next visible tick. */ }
        finally { loading = false }
      }
      refresh()
      const timer = setInterval(refresh, 4000)
      document.addEventListener('visibilitychange', refresh)
      return () => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', refresh)
      }
    }, [snap.surfaceMode])
    React.useEffect(() => {
      if (!snap.menuNotice) return
      const timer = setTimeout(() => store.dismissMenuNotice(), 2200)
      return () => clearTimeout(timer)
    }, [snap.menuNotice])
    const ref = React.useRef(null)
    React.useLayoutEffect(() => {
      const el = ref.current
      if (!el) return
      el.showModal()
      return () => el.close()
    }, [snap.surfaceMode])
    if (snap.surfaceMode !== 'bot') return null
    // Reserve room for chat when reopening details or shrinking the window.
    const dockLeft = !snap.collapsed && viewport > 720
    const dockRight = snap.panel === 'details' && viewport > 1100
    const budget = viewport - 400
    const left = dockLeft ? Math.min(leftWidth, budget - (dockRight ? 310 : 0)) : 60
    const right = dockRight ? Math.min(rightWidth, budget - left) : 0
    return h('dialog', { className: 'bt-window', ref, 'aria-label': t('bots'),
      style: { '--bt-left': left + 'px', '--bt-right': (right || 340) + 'px' },
      onCancel: e => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        if (snap.panel) store.setPanel(null)
        else actions.exitBotMode()
      },
      onKeyDown: e => e.stopPropagation() },
      h(BotsSidebar, { collapsed: snap.collapsed || (dockLeft && railPreview) }),
      dockLeft && h(PaneDivider, {
        preview: previewLeft, collapse: actions.toggleSidebar,
        width: left, min: 210, max: Math.min(520, budget - right),
        setWidth(value) {
          // Keep a viewport-constrained details pane stationary during a left drag.
          if (dockRight) setRight(right)
          setLeft(value)
        },
      }),
      snap.panel === 'board' ? h(GlobalBoard) : snap.panel === 'inbox' ? h(InboxPanel) : h(BotConversation, { key: snap.selectedBotId }),
      dockRight && h(PaneDivider, {
        right: true, width: right, min: 310, max: Math.min(680, budget - left), setWidth: setRight,
        preview: previewRight, collapse: () => store.setPanel(null),
      }),
      snap.panel === 'details' && h('aside', { className: 'bt-private-details', hidden: dockRight && closePreview },
        h('button', { className: 'bt-round', title: t('close'), onClick: () => store.setPanel(null) }, h(IconClose)),
        h(DetailsDrawer)),
      snap.menuNotice && h('div', { role: 'status', className: 'bt-menu-notice' }, snap.menuNotice),
      h(DialogHost))
  }

  function BotConversation() {
    const snap = useSnapshot()
    const id = snap.selectedBotId
    const bot = snap.bots.find(b => b.id === id)
    const chat = snap.chats[id]
    const log = React.useRef(null)
    React.useEffect(() => { if (id && !store.getSnapshot().chats[id]) store.chat(id) }, [id])
    React.useLayoutEffect(() => {
      if (log.current) log.current.scrollTop = log.current.scrollHeight
    }, [chat?.messages, chat?.busy])
    if (!bot) return null
    const disabled = !chat?.threadId || !!chat.busy
    const send = () => store.chat(id, 'send')
    return h('section', { className: 'bt-chat', 'data-dk-chat': id },
      h('header', { className: 'bt-home-bar' },
        h(DynamicIslandHeader, { busy: chat?.busy === 'send' })),
      h('div', { className: 'bt-chat-body' },
        !chat?.messages.length && chat?.busy !== 'send' && h('div', { className: 'bt-welcome' },
          h(BotAvatar, { botId: id, avatarId: bot.avatarId, ink: bot.ink, motion: snap.motionTier, size: 84, state: 'listening', interactive: false }),
          h('h1', null, bot.name), bot.role && h('p', null, bot.role)),
        h('div', { className: 'bt-transcript', ref: log, role: 'log' },
          chat?.messages.map((m,i) => h('div', { key: i, className: m.role === 'user' ? 'bt-user' : 'bt-answer' }, m.content)),
          chat?.busy === 'send' && h(Frag, null, h('div', { className: 'bt-user' }, chat.draft), h('div', { role: 'status' }, t('thinking'))))),
      chat?.failed && h('div', { role: 'alert', className: 'bt-threads' }, t('chatUnavailable'),
        h('button', { className: 'bt-btn', onClick: () => store.chat(id, 'load', chat.threadId) }, t('reload'))),
      h('form', { className: 'bt-compose', onSubmit: e => { e.preventDefault(); send() } },
        h('textarea', { rows: 2, maxLength: 32000, disabled, placeholder: t('message', { name: bot.name }),
          value: chat?.busy === 'send' ? '' : chat?.draft || '', onChange: e => store.draft(id, e.target.value),
          onKeyDown: e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault(); send()
            }
          } }),
        h('div', { className: 'bt-compose-actions' },
          h('button', { type: 'button', className: 'bt-btn bt-history',
            onClick: () => store.openDialog('search', { botId: bot.id, history: true }) }, h(IconHistory), t('history')),
          h('button', { className: 'bt-btn bt-btn-primary', disabled: disabled || !chat.draft.trim() }, t('send')))))
  }

  function DynamicIslandHeader(props) {
    const snap = useSnapshot()
    const bot = snap.bots.find(b => b.id === snap.selectedBotId)
    if (!bot) return h('div', { className: 'bt-island-bar', role: 'status' }, snap.lastNotice || t('select'))
    const activity = deriveBotAvatarState(bot, snap)
    const avatarState = props.busy ? 'working' : snap.chats[bot.id]?.failed ? 'error' : activity === 'listening' ? 'idle' : activity
    const expanded = snap.panel === 'details'

    return h('div', { className: 'bt-island-bar', 'data-dk-bots-island': bot.id },
      h('div', { className: 'bt-island-stack' },
        h('button', {
          type: 'button',
          className: 'bt-island',
          title: `${bot.name} · ${t('details')}`,
          'aria-expanded': expanded,
          onClick: () => expanded ? store.setPanel(null) : actions.openDetailsDrawer(bot.id),
        },
        h(BotAvatar, {
          botId: bot.id,
          avatarId: bot.avatarId,
          ink: bot.ink,
          state: avatarState,
          motion: snap.motionTier,
          size: 24,
        }),
        h('span', { className: 'bt-island-name' }, bot.name),
        h('span', { className: 'bt-island-state' }, stateLabel(t, avatarState)),
        h('span', { className: 'bt-island-go' }, expanded ? t('close') : t('go'))),

        snap.lastNotice ? h('button', {
          type: 'button',
          className: 'bt-island-pod',
          onClick: () => store.clearNotice(),
        },
        h('span', null, snap.lastNotice),
        h('span', { style: { color: 'var(--bt-ink-3)' } }, '×')) : null))
  }

  function button(label, onClick, disabled = false, primary = false) {
    return h('button', { type: 'button', className: primary ? 'bt-btn bt-btn-primary' : 'bt-btn', onClick, disabled }, t(label))
  }

  const ended = task => ['done', 'cancelled'].includes(task.status)
  function boardNotice(snap) {
    return (snap.boardError || snap.boardWriteError) && h('div', { role: 'alert', className: 'bt-card-body' },
      t(snap.boardWriteError ? 'taskFailed' : 'boardUnavailable'), ' ', button('refresh', () => store.board()))
  }

  async function mutate(snap, action, id) {
    if (await store.board(action, { id }) && snap.dialog && store.getSnapshot().dialog === snap.dialog) store.closeDialog()
  }

  function taskCard(snap, task, full = false) {
    const owner = snap.bots.find(b => b.id === task.assignee)
    const dep = snap.tasks.find(x => x.id === task.dependsOn)
    const blocked = dep && dep.status !== 'done'
    const busy = snap.boardBusy
    return h('article', { className: 'bt-card bt-board-task', key: task.id },
      h('div', { className: 'bt-card-head' }, h('span', { className: 'bt-card-meta' }, owner ? '@' + owner.name : t('unassigned')),
        h('span', { className: 'bt-chip' }, t('task_' + task.status))),
      h('strong', { className: 'bt-card-title' }, task.title),
      dep && h('div', { className: 'bt-card-meta' }, t(blocked ? 'dependency' : 'depMet'), ' · ', dep.title),
      task.result && h('div', { className: 'bt-card-body', style: { whiteSpace: 'pre-wrap', maxHeight: full ? '45vh' : 110, overflow: 'auto' } },
        task.status === 'pending' ? t('retryTask') : task.result),
      h('div', { className: 'bt-board-actions' },
        !full && task.result && button('view', () => store.openDialog('task', { id: task.id })),
        !ended(task) && button(task.assignee ? 'reassign' : 'assignTask', () => store.openDialog('new-task', { id: task.id }), busy),
        task.status === 'pending' && button(task.assignee ? 'startTask' : 'finishTask', () => mutate(snap, task.assignee ? 'run' : 'complete', task.id), busy || blocked),
        task.status === 'review' && button('approveTask', () => mutate(snap, 'approve', task.id), busy, true),
        !ended(task) && button('cancelTask', () => store.openDialog('cancel-task', { id: task.id }), busy)))
  }

  function GlobalBoard() {
    const snap = useSnapshot()
    const [filter, setFilter] = React.useState('all')
    const shown = snap.tasks.filter(x => filter === 'all' || (filter === 'current' ? x.assignee === snap.selectedBotId : filter === 'unassigned' ? !x.assignee : x.status === filter))
    return h('main', { className: 'bt-global-board' },
      h('div', { className: 'bt-card-head' }, h('h2', null, t('globalBoard')),
        h('div', { className: 'bt-board-actions' }, button('return', () => store.setPanel(null)),
          button('newTask', () => { setFilter('all'); store.openDialog('new-task', {}) }, snap.boardBusy, true))),
      h('div', { className: 'bt-board-actions' }, ['all', 'current', 'review', 'done', 'unassigned', 'cancelled'].map(key =>
        h('button', { key, type: 'button', className: 'bt-btn', 'aria-pressed': filter === key, onClick: () => setFilter(key) },
          key === 'current' ? snap.bots.find(b => b.id === snap.selectedBotId)?.name : t(['all', 'unassigned'].includes(key) ? key : 'task_' + key)))),
      boardNotice(snap),
      h('div', { className: 'bt-board-columns' }, [['pending'], ['running'], ['review'], ['done', 'cancelled']].map(group => {
        const tasks = shown.filter(x => group.includes(x.status))
        if (filter !== 'all' && !tasks.length) return null
        return h('section', { key: group[0] }, h('strong', null, t(group.length > 1 ? 'taskClosed' : 'task_' + group[0]), ' · ', tasks.length),
          tasks.map(task => taskCard(snap, task)))
      })), !shown.length && h('p', { className: 'bt-card-meta' }, t('emptyBoard')))
  }

  function SearchResults({ botId }) {
    const snap = useSnapshot()
    const [query, setQuery] = React.useState('')
    const [results, setResults] = React.useState([])
    const [failed, setFailed] = React.useState(false)
    const [loading, setLoading] = React.useState(false)
    const ids = JSON.stringify(botId ? [botId] : snap.bots.map(b => b.id))
    const q = query.trim().toLowerCase()
    React.useEffect(() => {
      setResults([])
      setFailed(false)
      setLoading(Boolean(q || botId))
      if (!q && !botId) return
      const controller = new AbortController()
      const timer = setTimeout(async () => {
        const rows = await Promise.all(JSON.parse(ids).map(async id => {
          try {
            const res = await fetch('/api/dk-dsh-bots/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: q ? 'search' : 'recent', botId: id, query: q }), signal: controller.signal })
            if (!res.ok) throw new Error('Search failed')
            return (await res.json()).hits.map(hit => ({ ...hit, id }))
          } catch {
            if (!controller.signal.aborted) setFailed(true)
            return []
          }
        }))
        if (!controller.signal.aborted) { setResults(rows.flat()); setLoading(false) }
      }, 250)
      return () => { clearTimeout(timer); controller.abort() }
    }, [ids, q, botId])
    const tasks = botId ? [] : snap.tasks.filter(x => `${x.title} ${x.result}`.toLowerCase().includes(q))
    return h('div', { className: 'bt-board-form' },
      h('input', { type: 'search', maxLength: 256, className: 'bt-input', placeholder: t('keywords'), value: query, autoFocus: true, onChange: e => setQuery(e.target.value) }),
      failed && h('div', { role: 'alert' }, t('historyFailed')),
      h('div', { style: { maxHeight: '55vh', overflowY: 'auto' } },
        tasks.map(task => h('button', { key: task.id, className: 'bt-mem-row', onClick: () => store.openDialog('task', { id: task.id }) },
          h('small', null, t('globalBoard'), ' · ', t('task_' + task.status)), h('strong', null, task.title))),
        results.map((hit, i) => h('details', { className: 'bt-card bt-board-task', key: i },
          h('summary', null, snap.bots.find(b => b.id === hit.id)?.name, ' · ', hit.prompt),
          h('div', { style: { whiteSpace: 'pre-wrap' } }, hit.reply))),
        loading && h('small', { role: 'status' }, '…'),
        !loading && !failed && !tasks.length && !results.length && h('small', null, t('noResults'))))
  }

  function DetailsDrawerTitle() {
    const snap = useSnapshot()
    const bot = snap.bots.find((b) => b.id === snap.selectedBotId) || snap.bots[0]
    return h('span', null, bot ? t('botDetails', { name: bot.name }) : t('details'))
  }

  function DetailsDrawer() {
    const snap = useSnapshot()
    const bot = snap.bots.find((b) => b.id === snap.selectedBotId) || snap.bots[0]
    if (!bot) return null

    const tasks = snap.tasks.filter(task => task.assignee === bot.id)
    const memories = snap.memoryByBot[bot.id] || []
    const wikis = snap.wikiByBot[bot.id] || []
    const patrols = snap.patrolByBot[bot.id] || []
    const query = (snap.memoryQuery || '').trim().toLowerCase()
    const filteredMemories = query
      ? memories.filter((m) => (`${text(m.title)} ${text(m.summary)}`).toLowerCase().includes(query))
      : memories

    return h('div', { className: 'bt-panel', 'data-dk-bots-drawer': bot.id },
      h('div', { className: 'bt-card-title' }, t('details')),
      h('div', { className: 'bt-seg', role: 'tablist' },
        [['board', t('board')], ['memory', t('memory')], ['wiki', t('wiki')], ['patrol', t('patrol')]].map(([key, label]) =>
          h('button', {
            key,
            type: 'button',
            role: 'tab',
            className: 'bt-seg-btn',
            'aria-selected': snap.activeDrawerTab === key ? 'true' : 'false',
            onClick: () => store.setActiveDrawerTab(key),
          }, label))),

      snap.activeDrawerTab === 'board' ? h(Frag, null,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('span', { className: 'bt-card-meta' }, t('tasks', { count: tasks.filter(x => !ended(x)).length })),
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.openDialog('new-task', { botId: bot.id }) }, t('newTask'))),
        boardNotice(snap),
        tasks.map(task => taskCard(snap, task)),
        button('globalBoard', () => store.setPanel('board'))) : null,

      snap.activeDrawerTab === 'memory' ? h(Frag, null,
        !memories.length && h('div', { className: 'bt-card-meta' }, t('emptyMemory')),
        h('input', {
          type: 'search',
          className: 'bt-input',
          placeholder: t('query'),
          value: snap.memoryQuery,
          onChange: (e) => store.setMemoryQuery(e.target.value),
        }),
        filteredMemories.map((mem) => h('button', {
          key: mem.id,
          type: 'button',
          className: 'bt-mem-row',
          onClick: () => store.openDialog('memory', { botId: bot.id, item: mem }),
        },
        h('div', { className: 'bt-card-head' },
          h('span', { className: 'bt-card-title' }, text(mem.title)),
          h('span', { className: 'bt-chip' }, mem.kind === 'pinned' ? t('pinned') : mem.kind === 'core' ? t('core') : t('archive'))),
        h('div', { className: 'bt-card-body' }, text(mem.summary))))) : null,

      snap.activeDrawerTab === 'wiki' ? h(Frag, null,
        !wikis.length && h('div', { className: 'bt-card-meta' }, t('emptyWiki')),
        wikis.map((w) => h('div', { key: w.id, className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, text(w.topic)),
            h('span', { className: 'bt-chip' }, t('entries', { count: w.entries }))),
          h('div', { className: 'bt-card-body' }, text(w.summary))))) : null,

      snap.activeDrawerTab === 'patrol' ? h(Frag, null,
        patrols.map((p) => h('div', { key: p.id, className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, text(p.title)),
            h('span', { className: 'bt-chip' }, p.severity === 'ok' ? t('ok') : t('suggest'))),
          h('div', { className: 'bt-card-body' }, text(p.summary)),
          p.frozenProposal ? h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 4 } },
            h('span', { className: 'bt-card-meta' },
              p.frozenProposal.status === 'pending' ? t('pendingApproval') : p.frozenProposal.status === 'approved' ? t('approved') : t('rejected')),
            p.frozenProposal.status === 'pending'
              ? h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: () => store.openDialog('approval', { botId: bot.id, item: p }) }, t('reviewParams'))
              : null) : null)),
        h('div', { className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, t('motion')),
            h('button', { type: 'button', className: 'bt-btn', onClick: () => store.openDialog('diagnostics') }, t('openDiag'))),
          h('div', { className: 'bt-seg' },
            [['off', t('off')], ['subtle', t('subtle')], ['expressive', t('expressive')]].map(([tier, lbl]) =>
              h('button', {
                key: tier,
                type: 'button',
                className: 'bt-seg-btn',
                'aria-selected': snap.motionTier === tier ? 'true' : 'false',
                onClick: () => store.setMotionTier(tier),
              }, lbl))))) : null)
  }

  function inboxItems(snap) {
    const items = []
    for (const bot of snap.bots) {
      for (const task of snap.tasks) {
        if (task.assignee === bot.id && task.status === 'review') {
          items.push({ id: task.id, category: 'needs-you', bot, title: task.title, summary: bot.name,
            action: () => store.openDialog('task', { id: task.id }) })
        }
      }
      for (const pItem of snap.patrolByBot[bot.id] || []) {
        if (pItem.frozenProposal?.status === 'pending') {
          items.push({ id: `p-${pItem.id}`, category: 'needs-you', urgent: true, bot, title: text(pItem.frozenProposal.title), summary: text(pItem.summary), action: () => store.openDialog('approval', { botId: bot.id, item: pItem }) })
        } else {
          items.push({ id: `p-${pItem.id}`, category: 'system', bot, title: text(pItem.title), summary: text(pItem.summary), action: () => actions.openDetailsDrawer(bot.id) })
        }
      }
    }

    return items
  }

  function pendingCount(snap) {
    return snap.bots.reduce((n, bot) => n + bot.needsYouCount, 0)
  }

  function InboxPanel() {
    const snap = useSnapshot()
    const items = inboxItems(snap)
    const shown = items.filter(it => snap.inboxFilter === 'all' || it.category === snap.inboxFilter || it.bot.id === snap.inboxFilter)
    const urgent = items.find((it) => it.urgent)

    return h('div', { className: 'bt-inbox', 'data-dk-bots-inbox': 'root' },
      h('div', { className: 'bt-inbox-inner' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
          h('div', null,
            h('div', { className: 'bt-eyebrow' }, t('inboxBrand')),
            h('h2', { style: { margin: '4px 0 0', fontSize: 20, fontWeight: 600 } }, t('attention'))),
          h('button', { type: 'button', className: 'bt-btn', onClick: () => actions.closeInbox() }, t('return'))),

        h('div', { className: 'bt-seg', style: { maxWidth: 320 } },
          [['all', t('all')], ['needs-you', t('needsYou')], ['system', t('checks')]].map(([key, label]) =>
            h('button', {
              key,
              type: 'button',
              className: 'bt-seg-btn',
              'aria-selected': snap.inboxFilter === key ? 'true' : 'false',
              onClick: () => store.setInboxFilter(key),
            }, label))),

        boardNotice(snap),
        h('div', { className: 'bt-board-actions' }, snap.bots.map(bot => h('button', { type: 'button', key: bot.id,
          className: 'bt-btn', 'aria-pressed': snap.inboxFilter === bot.id, onClick: () => store.setInboxFilter(bot.id) }, `${bot.name} · ${bot.needsYouCount}`))),
        urgent && shown.includes(urgent) ? h('div', { className: 'bt-deepview' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, t('urgent', { name: urgent.bot.name })),
            h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: urgent.action }, t('reviewNow'))),
          h('div', { className: 'bt-card-body' }, `${urgent.title} — ${urgent.summary}`)) : null,

        shown.length === 0
          ? h('div', { className: 'bt-card' }, h('div', { className: 'bt-card-body' }, t('empty')))
          : shown.map((it) => h('div', { key: it.id, className: 'bt-inbox-item' },
              h(BotAvatar, {
                botId: it.bot.id,
                avatarId: it.bot.avatarId,
                ink: it.bot.ink,
                state: deriveBotAvatarState(it.bot, snap),
                motion: snap.motionTier,
                size: 32,
              }),
              h('div', { className: 'bt-inbox-item-main' },
                h('div', { className: 'bt-card-title' }, it.title),
                h('div', { className: 'bt-card-body' }, it.summary)),
              h('button', { type: 'button', className: 'bt-btn', onClick: it.action }, t('view'))))))
  }

  function DialogHost() {
    const snap = useSnapshot()
    const dlgRef = React.useRef(null)
    const [newName, setNewName] = React.useState('')
    const [newRole, setNewRole] = React.useState('')
    const [newAvatarId, setNewAvatarId] = React.useState('pebble')
    const [newInk, setNewInk] = React.useState('teal')
    const [taskTitle, setTaskTitle] = React.useState('')
    const [invalid, setInvalid] = React.useState(false)

    React.useEffect(() => {
      setInvalid(false)
      const el = dlgRef.current
      if (!el || !snap.dialog) return undefined
      if (!el.open && typeof el.showModal === 'function') {
        try {
          el.showModal()
          if (snap.dialog.type === 'bot-menu') {
            el.style.setProperty('--menu-height', `min(${el.offsetHeight}px, 100dvh - 16px)`)
          }
        } catch { /* ignore if already open */ }
      }
      const onClose = () => store.closeDialog()
      el.addEventListener('close', onClose)
      return () => {
        el.removeEventListener('close', onClose)
        if (el.open && typeof el.close === 'function') el.close()
      }
    }, [snap.dialog])

    if (!snap.dialog) return null
    const { type, data } = snap.dialog
    const blueprints = listAvatarBlueprints()

    let body = null
    let title = ''
    let wide = false

    if (type.startsWith('bot-')) {
      return renderBotMenu({ React, t, store, snap, actions, dlgRef, type, data, BotAvatar, listAvatarBlueprints, INKS })
    } else if (type === 'delete-bot') {
      const bot = snap.bots.find(b => b.id === data.botId)
      title = t('deleteBot')
      body = h(Frag, null,
        h('p', { style: { overflowWrap: 'anywhere' } }, bot ? t('deletePrompt', { name: bot.name }) : t('deleteFailed')),
        snap.deleteError && h('p', { role: 'alert', style: { color: 'var(--bt-danger)' } }, t('deleteFailed')),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', className: 'bt-btn', disabled: snap.deleting, onClick: () => store.closeDialog() }, t('cancel')),
          h('button', { type: 'button', className: 'bt-btn bt-btn-danger', disabled: !bot || bot.isMain || snap.deleting,
            onClick: () => actions.deleteBot(data.botId) }, snap.deleting ? t('deletingBot') : title)))
    } else if (type === 'new-bot') {
      title = t('createBot')
      body = h('form', {
        noValidate: true,
        onSubmit: (e) => {
          e.preventDefault()
          if (!newName.trim()) return setInvalid(true)
          store.createBot({ name: newName, role: newRole, avatarId: newAvatarId, ink: newInk })
          setNewName('')
          setNewRole('')
        },
      },
      h('div', { className: 'bt-card-meta' }, t('choose')),
      h('div', { className: 'bt-picker-grid' },
        blueprints.map((bp) => h('button', {
          key: bp.id,
          type: 'button',
          className: 'bt-picker-item',
          'aria-pressed': newAvatarId === bp.id ? 'true' : 'false',
          onClick: () => {
            setNewAvatarId(bp.id)
            setNewInk(bp.defaultInk || newInk)
          },
        },
        h(BotAvatar, { botId: `preview-${bp.id}`, avatarId: bp.id, ink: newInk, state: 'listening', motion: snap.motionTier, size: 42 }),
        h('span', null, bp.labelKey ? t(bp.labelKey) : bp.label)))),
      h('div', { className: 'bt-ink-row' },
        Object.values(INKS).map((k) => h('button', {
          key: k.id,
          type: 'button',
          className: 'bt-swatch',
          title: t(k.labelKey),
          'aria-pressed': newInk === k.id ? 'true' : 'false',
          style: { background: k.dark },
          onClick: () => setNewInk(k.id),
        }))),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('input', { className: 'bt-input', placeholder: t('botName'), value: newName, onChange: (e) => { setNewName(e.target.value); setInvalid(false) }, required: true, 'aria-invalid': invalid }),
        invalid && h('span', { role: 'alert' }, t('required')),
        h('input', { className: 'bt-input', placeholder: t('role'), value: newRole, onChange: (e) => setNewRole(e.target.value) }),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.closeDialog() }, t('cancel')),
          h('button', { type: 'submit', className: 'bt-btn bt-btn-primary' }, t('create')))))
    } else if (type === 'task' || type === 'cancel-task') {
      const task = snap.tasks.find(x => x.id === data.id)
      title = t(type === 'task' ? 'globalBoard' : 'cancelTask')
      body = !task ? t('empty') : type === 'task' ? h(Frag, null, boardNotice(snap), taskCard(snap, task, true)) :
        h(Frag, null, h('p', null, task.title), boardNotice(snap),
          button('confirm', () => mutate(snap, 'cancel', task.id), snap.boardBusy, true))
    } else if (type === 'new-task') {
      const task = snap.tasks.find(x => x.id === data.id)
      title = t(task ? 'assignTask' : 'addTask')
      body = h('form', { className: 'bt-board-form', onSubmit: async e => {
        e.preventDefault()
        if (!task && !taskTitle.trim()) return setInvalid(true)
        const form = new FormData(e.currentTarget)
        const assignee = form.get('assignee') || null
        const fields = task ? { id: task.id, assignee } : { title: taskTitle.trim(), assignee, dependsOn: form.get('dependsOn') || null }
        if (await store.board(task ? 'assign' : 'create', fields)) {
          setTaskTitle('')
          if (store.getSnapshot().dialog === snap.dialog) {
            store.closeDialog()
            if (snap.panel === 'details' && assignee !== snap.selectedBotId) store.setPanel('board')
          }
        }
      } },
      task ? h('strong', null, task.title) : h('input', { className: 'bt-input', placeholder: t('taskInput'), value: taskTitle,
        onChange: e => { setTaskTitle(e.target.value); setInvalid(false) }, required: true, 'aria-invalid': invalid }),
      invalid && h('span', { role: 'alert' }, t('required')),
      h('label', null, t('assignTask'), h('select', { name: 'assignee', className: 'bt-input', defaultValue: task?.assignee || data.botId || '' },
        h('option', { value: '' }, t('unassigned')), snap.bots.filter(b => !b.hidden || task?.assignee === b.id).map(b => h('option', { key: b.id, value: b.id }, '@' + b.name)))),
      !task && h('label', null, t('dependency'), h('select', { name: 'dependsOn', className: 'bt-input' },
        h('option', { value: '' }, t('noDependency')), snap.tasks.filter(x => x.status !== 'cancelled').map(x => h('option', { key: x.id, value: x.id }, x.title)))),
      h('small', { className: 'bt-card-meta' }, t('assignHint')), boardNotice(snap),
      h('button', { type: 'submit', className: 'bt-btn bt-btn-primary', disabled: snap.boardBusy }, t(task ? 'menuSave' : 'create')))
    } else if (type === 'approval') {
      title = t('approval')
      const prop = data.item.frozenProposal
      body = h(Frag, null,
        h('div', { className: 'bt-card', style: { marginBottom: 12 } },
          h('div', { className: 'bt-card-title' }, text(prop.title)),
          h('pre', { style: { margin: 0, fontSize: 12, fontFamily: 'var(--bt-mono)', color: 'var(--bt-ink-2)', whiteSpace: 'pre-wrap' } },
            JSON.stringify(prop.params, null, 2))),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.resolveFrozenApproval(data.botId, prop.id, 'rejected') }, t('reject')),
          h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: () => store.resolveFrozenApproval(data.botId, prop.id, 'approved') }, t('approve'))))
    } else if (type === 'memory') {
      wide = true
      title = t('memoryTitle')
      const list = snap.memoryByBot[data.botId] || []
      body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        list.map((m) => h('div', { key: m.id, className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, text(m.title)),
            h('span', { className: 'bt-chip' }, text(m.updatedAt))),
          h('div', { className: 'bt-card-body' }, text(m.summary)))))
    } else if (type === 'search') {
      wide = true
      title = t(data?.history ? 'history' : 'searchTitle')
      body = h(SearchResults, { botId: data?.history ? data.botId : null })
    } else if (type === 'diagnostics') {
      wide = true
      title = t('diagnostics')
      const report = snap.probeReport
      body = h(Frag, null,
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.refreshStatus() }, t('refresh'))),
        snap.error && h('div', { role: 'alert' }, text(snap.error)),
        h('pre', { style: { margin: 0, padding: 10, borderRadius: 10, background: 'var(--bt-bubble)', fontSize: 11.5, fontFamily: 'var(--bt-mono)', overflowX: 'auto' } },
          JSON.stringify({
            surfaceMode: snap.surfaceMode,
            motionTier: snap.motionTier,
            presetIsolation: report?.presetIsolation ?? 'pending',
            stewardModule: report?.stewardModule ?? 'dk-dsh-bots/steward',
            sqliteFts5Trigram: report?.sqliteFts5Trigram ?? 'pending',
            lastRecallHits: report?.lastRecallHits ?? 0,
          }, null, 2)))
    }

    return h('dialog', {
      key: type, 'aria-label': title, onCancel: e => { if (snap.deleting) e.preventDefault() },
      ref: dlgRef,
      className: wide ? 'bt-dialog is-wide' : 'bt-dialog',
      'data-dk-bots-dialog': type,
    },
    h('div', { className: 'bt-dialog-head' },
      h('span', { className: 'bt-dialog-title' }, title),
      h('button', { type: 'button', className: 'bt-round', disabled: snap.deleting, title: t('close'), onClick: () => store.closeDialog() }, h(IconClose))),
    body)
  }

  return {
    FooterModeTrigger,
    BotWindow,
    BotsSidebar,
    BotConversation,
    DynamicIslandHeader,
    DetailsDrawerTitle,
    DetailsDrawer,
    InboxPanel,
    DialogHost,
  }
}
