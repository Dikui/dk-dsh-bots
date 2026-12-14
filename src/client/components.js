// DS-Bot visual components built directly on React and DSH host tokens.
import { INKS, listAvatarBlueprints } from './avatar/blueprints.js'
import { deriveBotAvatarState, PANEL_INBOX_KEY } from './state.js'

function useStoreSnapshot(React, store) {
  if (typeof React.useSyncExternalStore === 'function') {
    return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  }
  const [snap, setSnap] = React.useState(() => store.getSnapshot())
  React.useEffect(() => store.subscribe(() => setSnap(store.getSnapshot())), [store])
  return snap
}

const stateLabel = (st) => {
  switch (st) {
    case 'waiting': return '待确认'
    case 'working': return '工作中'
    case 'thinking': return '思考中'
    case 'calling': return '检索中'
    case 'speaking': return '输出中'
    case 'error': return '需关注'
    case 'completed': return '已完成'
    case 'celebrating': return '完成庆祝'
    case 'resting': return '休眠中'
    case 'listening': return '专注就绪'
    default: return '就绪'
  }
}

export function createComponents({ React, t, store, BotAvatar, actions }) {
  const h = React.createElement
  const Frag = React.Fragment

  // Clean inline outline SVG icons
  const IconSearch = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true },
    h('circle', { cx: 7, cy: 7, r: 4.5 }),
    h('path', { d: 'M10.5 10.5L14 14', strokeLinecap: 'round' }))
  const IconPlus = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('path', { d: 'M8 3.2v9.6M3.2 8h9.6', strokeLinecap: 'round' }))
  const IconSidebar = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
    h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
    h('path', { d: 'M6 2.5v11' }))
  const IconInbox = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
    h('path', { d: 'M2.5 9.5l1.6-6h7.8l1.6 6v4H2.5z', strokeLinejoin: 'round' }),
    h('path', { d: 'M2.5 9.5h3.2l1 1.8h2.6l1-1.8h3.2' }))
  const IconBack = () => h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('path', { d: 'M10 3.5L5.5 8 10 12.5', strokeLinecap: 'round', strokeLinejoin: 'round' }))
  const IconClose = () => h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('path', { d: 'M4 4l8 8M12 4l-8 8', strokeLinecap: 'round' }))

  function FooterModeTrigger({ wide = true }) {
    const snap = useStoreSnapshot(React, store)
    if (snap.surfaceMode === 'bot') return null
    const mainBot = snap.bots[0]
    const totalNeedsYou = pendingCount(snap)
    const label = `${t('Bots')} · ${t('待处理')}: ${totalNeedsYou}`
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

  function SessionHeaderPill(props) {
    const snap = useStoreSnapshot(React, store)
    if (snap.surfaceMode === 'bot') return null
    const sid = props.sessionId ?? actions.getCurrentSessionId?.()
    const bot = store.findBotBySessionId(sid)
    // Ordinary DSH standard sessions must remain untouched.
    if (!bot) return null
    return h('button', {
      type: 'button',
      className: 'bt-ctx-pill',
      'data-dk-bots-session-pill': bot.id,
      onClick: () => actions.openDetailsDrawer(bot.id),
    },
    h(BotAvatar, {
      botId: bot.id,
      avatarId: bot.avatarId,
      ink: bot.ink,
      state: deriveBotAvatarState(bot, snap),
      motion: snap.motionTier,
      size: 18,
      interactive: false,
    }),
    h('span', null, bot.name),
    h('span', { className: 'bt-ctx-pill-sub' }, `第 ${bot.segmentEpoch} 段`),
    h('span', { className: 'bt-ctx-pill-sub' }, '详情 →'))
  }

  function BotsSidebar(props) {
    const snap = useStoreSnapshot(React, store)
    const activeId = store.findBotBySessionId(actions.getCurrentSessionId())?.id
    const wide = Boolean(props.drawer || !props.collapsed)
    const mainBot = snap.bots[0]
    const otherBots = snap.bots.slice(1)
    const totalNeedsYou = pendingCount(snap)

    if (!wide) {
      return h('aside', { className: 'bt-side is-rail', 'data-dk-bots-sidebar': 'rail' },
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: '展开侧栏',
          onClick: () => actions.toggleSidebar(),
        }, h(IconSidebar)),
        h('div', { className: 'bt-list', style: { alignItems: 'center', marginTop: 8 } },
          snap.bots.map((bot, idx) => h('button', {
            key: bot.id,
            type: 'button',
            className: 'bt-round',
            style: { width: 40, height: 40 },
            'aria-current': activeId === bot.id ? 'page' : undefined,
            title: bot.name,
            onClick: () => actions.openBotConversation(bot.id),
          }, h(BotAvatar, {
            botId: bot.id,
            avatarId: bot.avatarId,
            ink: bot.ink,
            state: deriveBotAvatarState(bot, snap),
            motion: snap.motionTier,
            size: idx === 0 ? 28 : 24,
            interactive: false,
          })))),
        h('div', { className: 'bt-side-foot' },
          h('button', { type: 'button', className: 'bt-round', title: '收件箱', onClick: () => actions.openInbox() }, h(IconInbox)),
          h('button', { type: 'button', className: 'bt-round', title: '返回 DSH', onClick: () => actions.exitBotMode() }, h(IconBack))))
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
        h('span', null, 'Bots')),
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: '新建助手',
          onClick: () => store.openDialog('new-bot'),
        }, h(IconPlus)),
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: '检索记忆与任务',
          onClick: () => store.openDialog('search'),
        }, h(IconSearch)),
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: '收起侧栏',
          onClick: () => actions.toggleSidebar(),
        }, h(IconSidebar))),

      h('div', { className: 'bt-list' },
        mainBot ? h('div', { className: 'bt-tile-wrap' },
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
          h('span', { className: 'bt-tile-name' }, mainBot.name),
          h('span', { className: 'bt-chip' }, mainBot.needsYouCount > 0 ? `${mainBot.needsYouCount} 项待确认` : mainBot.role))) : null,

        otherBots.map((bot) => h('button', {
          key: bot.id,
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
            h('span', { className: 'bt-row-title' }, bot.name)),
          h('div', { className: 'bt-row-sub' }, bot.role)),
        bot.needsYouCount > 0 ? h('span', { className: 'bt-unread' }, String(bot.needsYouCount)) : null))),

      h('div', { className: 'bt-side-foot' },
        h('button', {
          type: 'button',
          className: 'bt-side-nav',
          onClick: () => actions.openInbox(),
        },
        h(IconInbox),
        h('span', { style: { flex: 1, textAlign: 'left' } }, '收件箱'),
        totalNeedsYou > 0 ? h('span', { className: 'bt-unread' }, String(totalNeedsYou)) : null),
        h('button', {
          type: 'button',
          className: 'bt-exit-pill',
          'data-dk-bots-exit': 'agent',
          onClick: () => actions.exitBotMode(),
        },
        h(IconBack),
        h('span', null, '返回 DSH'))))
  }

  function BotConversation(props) {
    const snap = useStoreSnapshot(React, store)
    const { sessionId, useSession, useConversation, renderFactorySlot, openWorkspace } = props
    const bound = store.findBotBySessionId(sessionId)
    const opening = snap.bots.find(b => b.id === snap.openingBotId)
    const bot = opening || bound || snap.bots.find(b => b.id === snap.selectedBotId) || snap.bots[0]
    const blank = useSession(s => !!s && s.openState === 'open' && (s.blank || s.awaitingFirstTurn) && !s.running && !s.promptAttempted && !s.pendingInteraction)
    const quiet = useConversation(s => s?.activeTargets.size === 0)
    const welcome = !bound || (blank && quiet)
    // Never attach the input of an unrelated DSH session to a Bot landing page.
    const fallback = h('button', { className: 'bt-start', type: 'button', onClick: actions.exitBotMode }, t('返回 DSH'))
    return h('section', { className: 'bt-chat', 'data-dk-chat': bound?.id ?? 'home' },
      h('header', { className: 'bt-home-bar', 'data-window-drag': '' },
        h('button', { className: 'bt-round', type: 'button', title: t('切换侧栏'), onClick: actions.toggleSidebar }, h(IconSidebar)),
        bound && h(DynamicIslandHeader, { sessionId, useSession })),
      opening && h('div', { className: 'bt-opening', role: 'status' }, `${t('正在打开')} ${opening.name}…`),
      h('div', { className: 'bt-chat-body', inert: opening ? true : undefined },
        welcome && !opening && h('div', { className: 'bt-welcome', key: 'welcome' },
          bot && h(BotAvatar, { botId: bot.id, avatarId: bot.avatarId, ink: bot.ink, motion: snap.motionTier, size: 84, state: 'listening', interactive: false }),
          h('h1', null, bot?.name || t('Bots')),
          h('p', null, bot?.role),
          !bound && h('div', { className: 'bt-start-actions' },
            snap.lastNotice && h('p', { role: 'alert' }, snap.lastNotice),
            bot && h('button', { type: 'button', className: 'bt-start', onClick: () => actions.openBotConversation(bot.id) }, t('打开对话')),
            fallback)),
        bound && renderFactorySlot('conversation.content', {
          variant: 'main', phase: 'active', hero: false, onWorkspaceSelected: openWorkspace,
        }, { fallback })))
  }

  function DynamicIslandHeader(props) {
    const snap = useStoreSnapshot(React, store)
    const live = props.useSession?.(s => s?.pendingInteraction ? 'waiting' : s?.running ? 'working' : null)
    const sid = props.sessionId ?? actions.getCurrentSessionId?.()
    const bot = store.findBotBySessionId(sid)
    if (!bot) return h('div', { className: 'bt-island-bar', role: 'status' }, snap.lastNotice || '请选择助手打开对话')
    const status = deriveBotAvatarState(bot, snap)
    const avatarState = live === 'waiting' || status === 'waiting' ? 'waiting' : status === 'error' ? status : live || status
    const pendingProposal = (snap.patrolByBot[bot.id] || []).find((p) => p.frozenProposal?.status === 'pending')

    return h('div', { className: 'bt-island-bar', 'data-dk-bots-island': bot.id },
      h('div', { className: 'bt-island-stack' },
        h('button', {
          type: 'button',
          className: 'bt-island',
          title: `${bot.name} · ${t('Bot 详情')}`,
          onClick: () => actions.openDetailsDrawer(bot.id),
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
        h('span', { className: 'bt-island-state' }, stateLabel(avatarState), h('span', { className: 'bt-epoch' }, ` · 第 ${bot.segmentEpoch} 段`)),
        h('span', { className: 'bt-island-go' }, '详情 →')),

        pendingProposal ? h('button', {
          type: 'button',
          className: 'bt-island-pod',
          onClick: () => store.openDialog('approval', { botId: bot.id, item: pendingProposal }),
        },
        h('span', { className: 'bt-island-dot' }),
        h('span', null, `待审批：${pendingProposal.frozenProposal.title}`),
        h('span', { style: { color: 'var(--bt-accent)', fontWeight: 600 } }, '审阅')) : null,

        snap.lastNotice ? h('button', {
          type: 'button',
          className: 'bt-island-pod',
          onClick: () => store.clearNotice(),
        },
        h('span', null, snap.lastNotice),
        h('span', { style: { color: 'var(--bt-ink-3)' } }, '×')) : null),

      h('div', { className: 'bt-island-corner' },
        h('button', {
          type: 'button',
          className: 'bt-round',
          title: '展开右侧详情抽屉',
          onClick: () => actions.openDetailsDrawer(bot.id),
        }, h(IconSidebar))))
  }

  function DetailsDrawerTitle() {
    const snap = useStoreSnapshot(React, store)
    const bot = snap.bots.find((b) => b.id === snap.selectedBotId) || snap.bots[0]
    return h('span', null, bot ? `${bot.name} 详情` : '助手详情')
  }

  function DetailsDrawer() {
    const snap = useStoreSnapshot(React, store)
    const bot = snap.bots.find((b) => b.id === snap.selectedBotId) || snap.bots[0]
    if (!bot) return null

    const avatarState = deriveBotAvatarState(bot, snap)
    const tasks = snap.boardByBot[bot.id] || []
    const memories = snap.memoryByBot[bot.id] || []
    const wikis = snap.wikiByBot[bot.id] || []
    const patrols = snap.patrolByBot[bot.id] || []
    const cowSnap = snap.cowSnapshotsByBot[bot.id]
    const query = (snap.memoryQuery || '').trim().toLowerCase()
    const filteredMemories = query
      ? memories.filter((m) => (`${m.title} ${m.summary}`).toLowerCase().includes(query))
      : memories

    return h('div', { className: 'bt-panel', 'data-dk-bots-drawer': bot.id },
      h('div', { className: 'bt-drawer-head' },
        h(BotAvatar, {
          botId: bot.id,
          avatarId: bot.avatarId,
          ink: bot.ink,
          state: avatarState,
          motion: snap.motionTier,
          size: 64,
        }),
        h('div', { className: 'bt-drawer-name' }, bot.name),
        h('div', { className: 'bt-drawer-role' }, bot.role),
        h('div', { className: 'bt-drawer-stats' },
          `第 ${bot.segmentEpoch} 会话段 · 上下文占用 ${Math.round(bot.contextRatio * 100)}% · 历史 ${bot.pastSessionIds.length} 段`),
        h('div', { className: 'bt-drawer-actions' },
          h('div', { className: 'bt-act-col' },
            h('button', { type: 'button', className: 'bt-round bt-round-solid', onClick: () => actions.createAndOpenSession(bot.id) }, h(IconPlus)),
            h('span', null, '新对话')),
          h('div', { className: 'bt-act-col' },
            h('button', { type: 'button', className: 'bt-round bt-round-solid', onClick: () => actions.handoffBot(bot.id) }, '段'),
            h('span', null, '换段交接')),
          h('div', { className: 'bt-act-col' },
            h('button', { type: 'button', className: 'bt-round bt-round-solid', onClick: () => store.openDialog('memory', { botId: bot.id }) }, '记'),
            h('span', null, '记忆全览')),
          h('div', { className: 'bt-act-col' },
            h('button', { type: 'button', className: 'bt-round bt-round-solid', onClick: () => store.openDialog('diagnostics') }, '检'),
            h('span', null, '诊断')))),

      h('div', { className: 'bt-seg', role: 'tablist' },
        [['board', '看板'], ['memory', '记忆'], ['wiki', '知识'], ['patrol', '巡检']].map(([key, label]) =>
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
          h('span', { className: 'bt-card-meta' }, `人机双向待办 (${tasks.filter((x) => !x.done).length})`),
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.openDialog('new-task', { botId: bot.id }) }, '+ 新建任务')),
        cowSnap ? h('div', { className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, '可回滚快照 (CoW)'),
            h('button', { type: 'button', className: 'bt-btn bt-btn-danger', onClick: () => store.openDialog('rollback', { botId: bot.id, snapshot: cowSnap }) }, '回滚')),
          h('div', { className: 'bt-card-body' }, `第 ${cowSnap.epoch} 段换段前状态 · 保存于 ${cowSnap.createdAt}`)) : null,
        tasks.map((task) => h('div', { key: task.id, className: 'bt-task-row' },
          h('input', {
            type: 'checkbox',
            checked: task.done,
            onChange: () => store.toggleBoardTask(bot.id, task.id),
            style: { marginTop: 3 },
          }),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { textDecoration: task.done ? 'line-through' : 'none', color: task.done ? 'var(--bt-ink-3)' : 'var(--bt-ink)' } }, task.title),
            h('div', { className: 'bt-card-meta' }, `${task.owner === 'human' ? '由你负责' : bot.name} · ${task.tag}`))))) : null,

      snap.activeDrawerTab === 'memory' ? h(Frag, null,
        h('input', {
          type: 'search',
          className: 'bt-input',
          placeholder: '输入关键词实时检索记忆…',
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
          h('span', { className: 'bt-card-title' }, mem.title),
          h('span', { className: 'bt-chip' }, mem.kind === 'pinned' ? '置顶规则' : mem.kind === 'core' ? '核心记忆' : '归档')),
        h('div', { className: 'bt-card-body' }, mem.summary)))) : null,

      snap.activeDrawerTab === 'wiki' ? h(Frag, null,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('span', { className: 'bt-card-meta' }, 'Auto-Dream 主题知识库'),
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.triggerAutoDream(bot.id) }, '整理归档')),
        wikis.map((w) => h('div', { key: w.id, className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, w.topic),
            h('span', { className: 'bt-chip' }, `${w.entries} 篇`)),
          h('div', { className: 'bt-card-body' }, w.summary)))) : null,

      snap.activeDrawerTab === 'patrol' ? h(Frag, null,
        patrols.map((p) => h('div', { key: p.id, className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, p.title),
            h('span', { className: 'bt-chip' }, p.severity === 'ok' ? '正常' : '只读建议')),
          h('div', { className: 'bt-card-body' }, p.summary),
          p.frozenProposal ? h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 4 } },
            h('span', { className: 'bt-card-meta' },
              p.frozenProposal.status === 'pending' ? '待人类审批参数变更' : p.frozenProposal.status === 'approved' ? '已批准应用' : '已驳回'),
            p.frozenProposal.status === 'pending'
              ? h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: () => store.openDialog('approval', { botId: bot.id, item: p }) }, '审阅冻存参数')
              : null) : null)),
        h('div', { className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, '动效与运行诊断'),
            h('button', { type: 'button', className: 'bt-btn', onClick: () => store.openDialog('diagnostics') }, '打开诊断')),
          h('div', { className: 'bt-seg' },
            [['off', '关闭'], ['subtle', '微动效'], ['expressive', '生动']].map(([tier, lbl]) =>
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
      for (const tItem of snap.boardByBot[bot.id] || []) {
        if (!tItem.done && tItem.needsYou) {
          items.push({ id: `b-${tItem.id}`, category: 'needs-you', bot, title: tItem.title, summary: `${bot.name} 正在等待你的确认`, action: () => actions.openDetailsDrawer(bot.id) })
        }
      }
      for (const pItem of snap.patrolByBot[bot.id] || []) {
        if (pItem.frozenProposal?.status === 'pending') {
          items.push({ id: `p-${pItem.id}`, category: 'needs-you', urgent: true, bot, title: pItem.frozenProposal.title, summary: pItem.summary, action: () => store.openDialog('approval', { botId: bot.id, item: pItem }) })
        } else {
          items.push({ id: `p-${pItem.id}`, category: 'system', bot, title: pItem.title, summary: pItem.summary, action: () => actions.openDetailsDrawer(bot.id) })
        }
      }
    }

    return items
  }

  function pendingCount(snap) {
    return inboxItems(snap).filter((item) => item.category === 'needs-you').length
  }

  function InboxPanel() {
    const snap = useStoreSnapshot(React, store)
    const items = inboxItems(snap)
    const shown = items.filter((it) => snap.inboxFilter === 'all' || it.category === snap.inboxFilter)
    const urgent = items.find((it) => it.urgent)

    return h('div', { className: 'bt-inbox', 'data-dk-bots-inbox': 'root' },
      h('div', { className: 'bt-inbox-inner' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
          h('div', null,
            h('div', { className: 'bt-eyebrow' }, 'DSH Bots 收件箱'),
            h('h2', { style: { margin: '4px 0 0', fontSize: 20, fontWeight: 600 } }, '需要你关注的动态')),
          h('button', { type: 'button', className: 'bt-btn', onClick: () => actions.closeInbox() }, '返回对话')),

        h('div', { className: 'bt-seg', style: { maxWidth: 320 } },
          [['all', '全部'], ['needs-you', '需要你'], ['system', '系统巡检']].map(([key, label]) =>
            h('button', {
              key,
              type: 'button',
              className: 'bt-seg-btn',
              'aria-selected': snap.inboxFilter === key ? 'true' : 'false',
              onClick: () => store.setInboxFilter(key),
            }, label))),

        urgent ? h('div', { className: 'bt-deepview' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, `待审阅冻存建议 · ${urgent.bot.name}`),
            h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: urgent.action }, '立即审阅')),
          h('div', { className: 'bt-card-body' }, `${urgent.title} — ${urgent.summary}`)) : null,

        shown.length === 0
          ? h('div', { className: 'bt-card' }, h('div', { className: 'bt-card-body' }, '当前暂无需要你处理的事项。'))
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
              h('button', { type: 'button', className: 'bt-btn', onClick: it.action }, '查看详情')))))
  }

  function DialogHost() {
    const snap = useStoreSnapshot(React, store)
    const dlgRef = React.useRef(null)
    const [newName, setNewName] = React.useState('')
    const [newRole, setNewRole] = React.useState('')
    const [newAvatarId, setNewAvatarId] = React.useState('pebble')
    const [newInk, setNewInk] = React.useState('teal')
    const [taskTitle, setTaskTitle] = React.useState('')
    const [searchQ, setSearchQ] = React.useState('')

    React.useEffect(() => {
      const el = dlgRef.current
      if (!el || !snap.dialog) return undefined
      if (!el.open && typeof el.showModal === 'function') {
        try { el.showModal() } catch { /* ignore if already open */ }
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

    if (type === 'new-bot') {
      title = '新建协作助手'
      body = h('form', {
        onSubmit: (e) => {
          e.preventDefault()
          store.createBot({ name: newName, role: newRole || '专项协作助手', avatarId: newAvatarId, ink: newInk })
          setNewName('')
          setNewRole('')
        },
      },
      h('div', { className: 'bt-card-meta' }, '选择 3D SDF 角色造型'),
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
        h('span', null, bp.label)))),
      h('div', { className: 'bt-ink-row' },
        Object.values(INKS).map((k) => h('button', {
          key: k.id,
          type: 'button',
          className: 'bt-swatch',
          title: k.label,
          'aria-pressed': newInk === k.id ? 'true' : 'false',
          style: { background: k.dark },
          onClick: () => setNewInk(k.id),
        }))),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('input', { className: 'bt-input', placeholder: '助手名称（如：Code Reviewer）', value: newName, onChange: (e) => setNewName(e.target.value), required: true }),
        h('input', { className: 'bt-input', placeholder: '职责描述（可选）', value: newRole, onChange: (e) => setNewRole(e.target.value) }),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.closeDialog() }, '取消'),
          h('button', { type: 'submit', className: 'bt-btn bt-btn-primary' }, '创建'))))
    } else if (type === 'new-task') {
      title = '添加双向看板任务'
      body = h('form', {
        onSubmit: (e) => {
          e.preventDefault()
          store.addBoardTask(data.botId, { title: taskTitle, owner: 'human', needsYou: true })
          setTaskTitle('')
        },
      },
      h('input', { className: 'bt-input', placeholder: '输入待办或确认事项…', value: taskTitle, onChange: (e) => setTaskTitle(e.target.value), required: true }),
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } },
        h('button', { type: 'button', className: 'bt-btn', onClick: () => store.closeDialog() }, '取消'),
        h('button', { type: 'submit', className: 'bt-btn bt-btn-primary' }, '添加')))
    } else if (type === 'approval') {
      title = '冻存参数审批 (Frozen Approval)'
      const prop = data.item.frozenProposal
      body = h(Frag, null,
        h('div', { className: 'bt-card', style: { marginBottom: 12 } },
          h('div', { className: 'bt-card-title' }, prop.title),
          h('pre', { style: { margin: 0, fontSize: 12, fontFamily: 'var(--bt-mono)', color: 'var(--bt-ink-2)', whiteSpace: 'pre-wrap' } },
            JSON.stringify(prop.params, null, 2))),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.resolveFrozenApproval(data.botId, prop.id, 'rejected') }, '驳回建议'),
          h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: () => store.resolveFrozenApproval(data.botId, prop.id, 'approved') }, '批准并解冻写入')))
    } else if (type === 'memory') {
      wide = true
      title = 'Bot 记忆全览与归档'
      const list = snap.memoryByBot[data.botId] || []
      body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        list.map((m) => h('div', { key: m.id, className: 'bt-card' },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, m.title),
            h('span', { className: 'bt-chip' }, m.updatedAt)),
          h('div', { className: 'bt-card-body' }, m.summary))))
    } else if (type === 'rollback') {
      title = 'CoW 快照状态回滚'
      body = h(Frag, null,
        h('div', { className: 'bt-card-body', style: { marginBottom: 12 } },
          `确定将看板任务状态回滚到第 ${data.snapshot.epoch} 段快照（保存于 ${data.snapshot.createdAt}）吗？`),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.closeDialog() }, '保留当前'),
          h('button', { type: 'button', className: 'bt-btn bt-btn-danger', onClick: () => store.rollbackCowSnapshot(data.botId) }, '确认回滚')))
    } else if (type === 'search') {
      wide = true
      title = '检索 Bot 记忆与任务'
      const q = searchQ.trim().toLowerCase()
      const hits = []
      for (const b of snap.bots) {
        for (const m of snap.memoryByBot[b.id] || []) {
          if (!q || (`${b.name} ${m.title} ${m.summary}`).toLowerCase().includes(q)) {
            hits.push({ id: m.id, bot: b, label: m.title, desc: m.summary })
          }
        }
      }
      body = h(Frag, null,
        h('input', { className: 'bt-input', placeholder: '输入汉字或英文关键词检索…', value: searchQ, onChange: (e) => setSearchQ(e.target.value), style: { marginBottom: 10 } }),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 320, overflowY: 'auto' } },
          hits.slice(0, 12).map((hit) => h('button', {
            key: hit.id,
            type: 'button',
            className: 'bt-mem-row',
            onClick: () => { store.selectBot(hit.bot.id); store.closeDialog(); actions.openDetailsDrawer(hit.bot.id) },
          },
          h('div', { className: 'bt-card-head' },
            h('span', { className: 'bt-card-title' }, hit.label),
            h('span', { className: 'bt-chip' }, hit.bot.name)),
          h('div', { className: 'bt-card-body' }, hit.desc)))))
    } else if (type === 'diagnostics') {
      wide = true
      title = '技术探针与系统诊断'
      const report = snap.probeReport
      body = h(Frag, null,
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
          h('button', { type: 'button', className: 'bt-btn', onClick: () => store.refreshStatus() }, '刷新状态'),
          h('button', { type: 'button', className: 'bt-btn bt-btn-primary', onClick: () => actions.createAndOpenSession(snap.selectedBotId) }, '测试开启会话'),
          h('button', { type: 'button', className: 'bt-btn', onClick: () => actions.handoffBot(snap.selectedBotId) }, '测试换段与召回')),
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
      ref: dlgRef,
      className: wide ? 'bt-dialog is-wide' : 'bt-dialog',
      'data-dk-bots-dialog': type,
    },
    h('div', { className: 'bt-dialog-head' },
      h('span', { className: 'bt-dialog-title' }, title),
      h('button', { type: 'button', className: 'bt-round', onClick: () => store.closeDialog() }, h(IconClose))),
    body)
  }

  return {
    FooterModeTrigger,
    SessionHeaderPill,
    BotsSidebar,
    BotConversation,
    DynamicIslandHeader,
    DetailsDrawerTitle,
    DetailsDrawer,
    InboxPanel,
    DialogHost,
  }
}
