// DSH client entry for dk-dsh-bots: DS-Bot dual-surface shell + dk-avatar/v1 3D SDF dynamic avatars.
import { SHELL_CSS, CONVERSATION_CSS, installStyleSheet } from './styles.js'
import { createBotsStore, PANEL_INBOX_KEY, RIGHT_TAB_KIND } from './state.js'
import { createBotAvatarComponent, getActiveClockCount } from './avatar/live.js'
import { computeRenderPlan } from './avatar/render.js'
import { createAvatarEngine } from './avatar/engine.js'
import { getAvatarBlueprint, listAvatarBlueprints, registerAvatarBlueprint } from './avatar/blueprints.js'
import { createComponents } from './components.js'

export const PLUGIN_ID = 'dk-dsh-bots'
export const inject = ['slots']

const NS = 'plugin-dk-dsh-bots'
const ENTRY_IDS = {
  footer: 'dk-dsh-bots:footer-trigger',
  sessionPill: 'dk-dsh-bots:session-header-pill',
  sidebarShadow: 'dk-dsh-bots:sidebar-shadow',
  headerShadow: 'dk-dsh-bots:header-shadow',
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
  const store = createBotsStore()
  const BotAvatar = createBotAvatarComponent(React)
  const t = (key) => ctx.get('locale')?.bind(NS)(key) ?? key

  const getCurrentSessionId = () => {
    try {
      const sel = ctx.get?.('uiWorkspace')?.selection?.getSnapshot?.()
      if (typeof sel === 'string') return sel
      if (sel && typeof sel === 'object') return sel.sessionId ?? sel.currentSessionId ?? null
    } catch {
      // Optional service
    }
    return null
  }

  const actions = {
    getCurrentSessionId,
    enterBotMode() {
      store.setSurfaceMode('bot')
      actions.syncSurfaceMode('bot')
    },
    exitBotMode() {
      store.setSurfaceMode('agent')
      actions.syncSurfaceMode('agent')
      try {
        ctx.get?.('layout')?.selectPanel?.('conversation')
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
        ctx.get?.('layout')?.selectPanel?.('conversation')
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
    async openBotConversation(botId) {
      store.selectBot(botId)
      const bot = store.getSnapshot().bots.find((b) => b.id === botId)
      let sessionId = bot?.currentSessionId
      if (!sessionId) {
        const created = await store.createBotSession(botId)
        sessionId = created?.sessionId
      }
      try {
        ctx.get?.('layout')?.selectPanel?.('conversation')
        if (sessionId) ctx.get?.('uiWorkspace')?.openSession?.(sessionId)
      } catch {
        // Ignore when offline/headless test
      }
    },
    async createAndOpenSession(botId) {
      const created = await store.createBotSession(botId)
      try {
        ctx.get?.('layout')?.selectPanel?.('conversation')
        if (created?.sessionId) ctx.get?.('uiWorkspace')?.openSession?.(created.sessionId)
      } catch {
        // Ignore
      }
    },
    syncSurfaceMode: null,
  }

  const components = createComponents({ React, t, store, BotAvatar, actions })

  // Install persistent shell stylesheet cleanly removed on dispose
  const disposeShellCss = typeof document !== 'undefined'
    ? installStyleSheet(document, 'shell', SHELL_CSS)
    : () => {}

  // Surface Group: conditional Bot-mode slot shadows & conversation header skin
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
  }

  actions.syncSurfaceMode = (mode) => {
    if (mode === 'bot') mountBotSurface()
    else clearBotSurface()
  }

  // Always-on lightweight mounts (footer pill in Agent mode, header action ONLY on bot sessions, inbox main panel, dialog overlay)
  const permanentDisposers = []

  const tryInject = (slotName, builder) => {
    try {
      const d = ctx.slots.inject(slotName, builder)
      if (typeof d === 'function') permanentDisposers.push(d)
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
    label: () => t('Bots Inbox'),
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
        title: () => t('Bot 详情'),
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
    clearBotSurface()
    for (const fn of permanentDisposers.splice(0)) {
      try { fn?.() } catch { /* ignore */ }
    }
    disposeShellCss()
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
