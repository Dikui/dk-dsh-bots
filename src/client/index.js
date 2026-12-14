// DSH client entry for dk-dsh-bots: DS-Bot dual-surface shell + dk-avatar/v1 3D SDF dynamic avatars.
import { SHELL_CSS, CONVERSATION_CSS, installStyleSheet } from './styles.js'
import { createBotsStore, PANEL_INBOX_KEY, RIGHT_TAB_KIND } from './state.js'
import { createBotAvatarComponent, getActiveClockCount } from './avatar/live.js'
import { computeRenderPlan } from './avatar/render.js'
import { createAvatarEngine } from './avatar/engine.js'
import { getAvatarBlueprint, listAvatarBlueprints, registerAvatarBlueprint } from './avatar/blueprints.js'
import { dictionaries } from './locale.js'
import { createComponents } from './components.js'
import { MENU_CSS } from './menu.css'
import { copyBotConversation } from './copy.js'

export const PLUGIN_ID = 'dk-dsh-bots'
export const inject = ['slots', 'locale']

const NS = 'dk-dsh-bots.ui'
const ENTRY_IDS = { footer: 'dk-dsh-bots:footer-trigger', dialogOverlay: 'dk-dsh-bots:dialog-overlay' }

export function apply(ctx) {
  const React = require('react')
  const locale = ctx.get('locale')
  const unregister = locale?.register(NS, dictionaries)
  const t = locale?.bind(NS) ?? ((key, params) => (dictionaries.en[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => params?.[name] ?? match))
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
  const unsubscribe = locale?.subscribe(() => store.refreshLabels())
  function closeMobileSidebar() {
    if (!store.getSnapshot().collapsed && globalThis.matchMedia?.('(max-width: 720px)').matches) store.toggleSidebar()
  }
  const actions = {
    enterBotMode: () => store.setSurfaceMode('bot'),
    exitBotMode() {
      store.closeDialog()
      store.setPanel(null)
      store.setSurfaceMode('agent')
    },
    toggleSidebar: () => store.toggleSidebar(),
    openPanel(panel) {
      closeMobileSidebar()
      store.setPanel(panel)
    },
    closeInbox: () => store.setPanel(null),
    openDetailsDrawer(botId) {
      closeMobileSidebar()
      store.selectBot(botId)
      store.setPanel('details')
    },
    openBotConversation(botId) {
      closeMobileSidebar()
      store.selectBot(botId)
      store.setPanel(null)
      if (store.getSnapshot().bots.find(b => b.id === botId)?.unread) {
        store.updateBot(botId, 'flags', { unread: false }).catch(() => store.refreshStatus())
      }
    },
    updateBot: (id, action, fields) => store.menuAction(() => store.updateBot(id, action, fields)),
    copyConversation: (id, format) => store.menuAction(() => {
      const bot = displayBot(store.getSnapshot().bots.find(b => b.id === id))
      return copyBotConversation(store, bot, format, t('menuYou'))
    }, 'menuCopied'),
    deleteBot: id => store.deleteBot(id),
  }
  const components = createComponents({ React, t, store, BotAvatar, actions, displayBot })
  const disposeStyle = typeof document !== 'undefined'
    ? installStyleSheet(document, 'shell', SHELL_CSS + CONVERSATION_CSS + MENU_CSS) : () => {}
  const register = (name, id, order, component) => ctx.slots.inject(name, () =>
    ctx.slots.register({ name, id, order }, component))
  const footer = register('sidebar.footer.action', ENTRY_IDS.footer, -20, components.FooterModeTrigger)
  const overlay = register('shell.overlay', ENTRY_IDS.dialogOverlay, 40, components.BotWindow)
  store.refreshStatus()
  store.board('list')
  ctx.effect?.(() => () => {
    footer?.()
    overlay?.()
    disposeStyle()
    unsubscribe?.()
    unregister?.()
  })
}

export const __test = Object.freeze({
  PLUGIN_ID,
  ENTRY_IDS,
  PANEL_INBOX_KEY,
  RIGHT_TAB_KIND,
  createBotsStore,
  createBotAvatarComponent,
  createAvatarEngine,
  computeRenderPlan,
  getAvatarBlueprint,
  listAvatarBlueprints,
  registerAvatarBlueprint,
  getActiveClockCount,
})
