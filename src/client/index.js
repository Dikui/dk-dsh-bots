// DSH client entry for dk-dsh-bots: DS-Bot dual-surface shell + dk-avatar/v1 3D SDF dynamic avatars.
import { SHELL_CSS, CONVERSATION_CSS, installStyleSheet } from './styles.js'
import { createBotsStore, PANEL_INBOX_KEY, RIGHT_TAB_KIND } from './state.js'
import { createBotAvatarComponent, getActiveClockCount } from './avatar/live.js'
import { computeRenderPlan } from './avatar/render.js'
import { createAvatarEngine } from './avatar/engine.js'
import { getAvatarBlueprint, listAvatarBlueprints, registerAvatarBlueprint } from './avatar/blueprints.js'
import { dictionaries } from './locale.js'
import { createComponents } from './components.js'

export const PLUGIN_ID = 'dk-dsh-bots'
export const inject = ['slots', 'locale']

const NS = 'dk-dsh-bots.ui'
const ENTRY_IDS = {
  footer: 'dk-dsh-bots:footer-trigger',
  sessionPill: 'dk-dsh-bots:session-header-pill',
  sidebarShadow: 'dk-dsh-bots:sidebar-shadow',
  headerShadow: 'dk-dsh-bots:header-shadow',
  chat: 'dk-dsh-bots:chat',
  rightTab: RIGHT_TAB_KIND,
  rightTitle: `${RIGHT_TAB_KIND}-title`,
  inbox: PANEL_INBOX_KEY,
  dialogOverlay: 'dk-dsh-bots:dialog-overlay',
}

export function freePriority(ctx, slotName, start = -10) {
  const entries = typeof ctx.slots?.entries === 'function'
    ? ctx.slots.entries(slotName)
    : (typeof ctx.slots?.entriesOfSlot === 'function' ? ctx.slots.entriesOfSlot(slotName) : [])
  const taken = (entries || []).map((e) => Number(e?.options?.priority ?? 0)).filter(Number.isFinite)
  const lowest = Math.min(start, ...taken)
  return lowest - 1
}

export function apply(ctx) {
  const React = require('react')
  const locale = ctx.get('locale')
  const unregister = locale?.register(NS, dictionaries)
  const t = locale?.bind(NS) ?? (key => dictionaries.en[key] ?? key)
  const store = createBotsStore(t)
  const BotAvatar = createBotAvatarComponent(React)
  // Only localize the stock roster. Names and roles supplied by users stay literal.
  const displayBot = bot => {
    if (!bot) return bot
    const field = key => {
      const value = bot[key]
      if (typeof value !== 'string') return t(value.key)
      const id = `${bot.id}.${key}`
      if (value === dictionaries.en[id] || value === dictionaries.zh[id]) return t(id)
      if (key === 'role' && value === dictionaries.zh.specialist) return t('specialist')
      return value
    }
    return { ...bot, name: field('name'), role: field('role') }
  }
  const uiError = uiKey => Object.assign(new Error(uiKey), { uiKey })

  const unsubscribe = locale?.subscribe(() => store.refreshLabels())

  const getCurrentSessionId = () => {
    const list = ctx.get('sessions')?.list.getSnapshot()
    return list?.ids.find(id => list.byId[id]?.retainedBy?.mainView) ?? null
  }

  let navigation = 0
  const pending = new Map()
  async function openConversation(botId, mode = 'resume') {
    const ticket = ++navigation
    store.clearNotice()
    store.setOpeningBot(botId)
    try {
      const sessions = ctx.get('sessions')
      const workspace = ctx.get('uiWorkspace')
      const bot = store.getSnapshot().bots.find(b => b.id === botId)
      if (!bot || !sessions || !workspace) throw uiError('noService')
      const previous = getCurrentSessionId()
      let id = mode === 'new' ? null : bot.currentSessionId
      if (mode === 'handoff') {
        if (!id) throw uiError('openFirst')
        const result = await store.handoffBot(botId)
        if (ticket !== navigation) return
        if (!result?.toSessionId || result.fromSessionId !== id || result.botId !== botId) throw uiError('handoffFailed')
        id = result.toSessionId
        await sessions.refresh()
      }
      if (!id) {
        const current = ctx.get('workspaces')?.list.getSnapshot().items.find(w => w.sessionIds.includes(previous))
        const cwd = sessions.list.getSnapshot().byId[previous]?.cwd
        if (!current && !cwd) throw uiError('workspace')
        // Never reuse a different Bot’s blank, even when both use the same preset.
        if (!pending.has(botId)) {
          const scope = current ? { workspaceId: current.workspaceId } : { cwd }
          pending.set(botId, sessions.create({ ...scope, agentPreset: 'dk-bot' })
            .finally(() => pending.delete(botId)))
        }
        id = await pending.get(botId)
        if (typeof id !== 'string' || !id || id === previous || store.findBotBySessionId(id)) {
          throw uiError('noSession')
        }
      }
      if (ticket !== navigation) return
      await sessions.using(id, { source: 'controllerOperation', facets: { conversation: true } }, () => {
        if (ticket !== navigation || getCurrentSessionId() !== previous) return
        workspace.openSession(id)
        if (getCurrentSessionId() !== id) throw uiError('noSwitch')
        store.sessionOpened(botId, id)
      })
    } catch (error) {
      if (ticket === navigation) store.sessionFailed(error)
    } finally {
      if (ticket === navigation) store.setOpeningBot(null)
    }
  }

  const actions = {
    getCurrentSessionId,
    enterBotMode() {
      store.setSurfaceMode('bot')
      actions.syncSurfaceMode('bot')
      actions.closeInbox()
      const bot = store.findBotBySessionId(getCurrentSessionId())
      if (bot) store.selectBot(bot.id)
      else if (store.getSnapshot().selectedBotId) return openConversation(store.getSnapshot().selectedBotId)
    },
    exitBotMode() {
      navigation++
      store.setOpeningBot(null)
      store.setSurfaceMode('agent')
      actions.syncSurfaceMode('agent')
      try {
        ctx.get?.('layout')?.selectPanel?.(null)
      } catch {
        // Ignore if layout unavailable in tests
      }
    },
    toggleSidebar() {
      try {
        ctx.get?.('layout')?.toggleSidebar?.()
      } catch {
        // Ignore
      }
    },
    openInbox() {
      navigation++
      store.setOpeningBot(null)
      store.setSurfaceMode('bot')
      actions.syncSurfaceMode('bot')
      try {
        ctx.get?.('layout')?.selectPanel?.(PANEL_INBOX_KEY)
      } catch {
        // Ignore
      }
    },
    closeInbox() {
      try {
        ctx.get?.('layout')?.selectPanel?.(null)
      } catch {
        // Ignore
      }
    },
    openDetailsDrawer(botId) {
      if (botId) store.selectBot(botId)
      try {
        const sr = ctx.get?.('sidebarRight')
        if (sr && typeof sr.openTab === 'function') {
          sr.openTab(RIGHT_TAB_KIND, { replaceTab: false, revealIfOpened: true })
          return
        }
      } catch {
        // Fall through to dialog fallback when sidebarRight has no open conversation
      }
      store.openDialog('memory', { botId: botId || store.getSnapshot().selectedBotId })
    },
    openBotConversation: botId => openConversation(botId),
    createAndOpenSession: botId => openConversation(botId, 'new'),
    handoffBot: botId => openConversation(botId, 'handoff'),
    syncSurfaceMode: null,
  }

  const components = createComponents({ React, t, store, BotAvatar, actions, displayBot })

  // Install persistent shell stylesheet cleanly removed on dispose
  const disposeShellCss = typeof document !== 'undefined'
    ? installStyleSheet(document, 'shell', SHELL_CSS)
    : () => {}

  // Keep the host's session binding and content factory; replace only its outer frame.
  let botSurfaceDisposers = []
  let botConvCssDispose = null

  const clearBotSurface = () => {
    for (const fn of botSurfaceDisposers.splice(0)) {
      try { fn?.() } catch { /* ignore */ }
    }
    if (botConvCssDispose) {
      try { botConvCssDispose() } catch { /* ignore */ }
      botConvCssDispose = null
    }
  }

  const mountBotSurface = () => {
    if (botSurfaceDisposers.length > 0) return
    if (typeof document !== 'undefined') {
      botConvCssDispose = installStyleSheet(document, 'conversation', CONVERSATION_CSS)
    }
    try {
      const d1 = ctx.slots.inject('sidebar', () => ctx.slots.register({
        name: 'sidebar',
        id: ENTRY_IDS.sidebarShadow,
        priority: freePriority(ctx, 'sidebar', -20),
      }, components.BotsSidebar))
      if (typeof d1 === 'function') botSurfaceDisposers.push(d1)
    } catch {
      // Sidebar slot may not exist in minimal host probe
    }
    try {
      const d2 = ctx.slots.inject('conversation.session.header', () => ctx.slots.register({
        name: 'conversation.session.header',
        id: ENTRY_IDS.headerShadow,
        priority: freePriority(ctx, 'conversation.session.header', -20),
      }, components.DynamicIslandHeader))
      if (typeof d2 === 'function') botSurfaceDisposers.push(d2)
    } catch {
      // Optional conversation header slot
    }
    tryInject('main.conversation', () => ctx.slots.register({
      name: 'main.conversation', id: ENTRY_IDS.chat,
      priority: freePriority(ctx, 'main.conversation', -20),
    }, components.BotConversation), botSurfaceDisposers)
    tryInject('conversation.input.placeholder', () => ctx.slots.register({
      name: 'conversation.input.placeholder',
      select: ({ sessionId }) => store.findBotBySessionId(sessionId) ?? null,
    }, ({ matched }) => t('message', { name: displayBot(matched).name })), botSurfaceDisposers)
  }

  actions.syncSurfaceMode = (mode) => {
    if (mode === 'bot') mountBotSurface()
    else clearBotSurface()
  }

  // Always-on lightweight mounts (footer pill in Agent mode, header action ONLY on bot sessions, inbox main panel, dialog overlay)
  const permanentDisposers = []

  const tryInject = (slotName, builder, disposers = permanentDisposers) => {
    try {
      const d = ctx.slots.inject(slotName, builder)
      if (typeof d === 'function') disposers.push(d)
    } catch {
      // Slot might be absent in headless/minimal mock hosts
    }
  }

  tryInject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: ENTRY_IDS.footer,
    order: -20,
  }, components.FooterModeTrigger))

  tryInject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: ENTRY_IDS.sessionPill,
    order: 20,
  }, components.SessionHeaderPill))

  tryInject('main', () => ctx.slots.register({
    name: 'main',
    key: ENTRY_IDS.inbox,
    label: () => t('inboxTitle'),
  }, components.InboxPanel))

  tryInject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: ENTRY_IDS.dialogOverlay,
    order: 40,
  }, components.DialogHost))

  // Right sidebar tab registration when @deepseek-ai/dsh-client-ui-sidebar-right is present
  ctx.inject?.(['sidebarRight', 'sidebarRightTabs', 'slots'], (injectedCtx) => {
    try {
      const disposeTabType = injectedCtx.sidebarRightTabs.register({
        id: RIGHT_TAB_KIND,
        kind: RIGHT_TAB_KIND,
        multiple: false,
        keepMounted: false,
        title: () => t('details'),
      })
      const dBody = injectedCtx.slots.inject('sidebar.right.pane.tab', () => injectedCtx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: ENTRY_IDS.rightTab,
      }, components.DetailsDrawer))
      const dTitle = injectedCtx.slots.inject('sidebar.right.pane.tab.title', () => injectedCtx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: ENTRY_IDS.rightTab,
      }, components.DetailsDrawerTitle))

      const cleanup = () => {
        try { disposeTabType?.() } catch { /* ignore */ }
        try { dBody?.() } catch { /* ignore */ }
        try { dTitle?.() } catch { /* ignore */ }
      }
      injectedCtx.effect?.(() => cleanup)
      return cleanup
    } catch {
      return undefined
    }
  })

  // Apply persisted surfaceMode ('agent' default, or 'bot' if user left it active)
  actions.syncSurfaceMode(store.getSnapshot().surfaceMode)

  // Non-blocking background sync with Host stage0 routes
  Promise.resolve().then(() => store.refreshStatus()).catch(() => {})

  ctx.effect?.(() => () => {
    navigation++
    clearBotSurface()
    for (const fn of permanentDisposers.splice(0)) {
      try { fn?.() } catch { /* ignore */ }
    }
    disposeShellCss()
    unsubscribe?.()
    unregister?.()
  })

  return undefined
}

export const __test = Object.freeze({
  PLUGIN_ID,
  ENTRY_IDS,
  PANEL_INBOX_KEY,
  RIGHT_TAB_KIND,
  freePriority,
  createBotsStore,
  createBotAvatarComponent,
  createAvatarEngine,
  computeRenderPlan,
  getAvatarBlueprint,
  listAvatarBlueprints,
  registerAvatarBlueprint,
  getActiveClockCount,
})
