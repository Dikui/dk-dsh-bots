import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CommandPalette } from './palette.js'
import { GroupSearch } from './group-search.js'
import { GroupActivityDialog } from './group-activity.js'
import { NewChat } from './new-chat.js'
import { InboxPane } from './inbox.js'
import { WorkerPane } from './worker-panel.js'
import { ExternalThreadPane } from './external-threads-viewer.js'
import { ExchangeDialog } from './exchange.js'
import { SettingsDialog } from './settings.js'
import { ContextMenu } from './context-menu.js'
import { PANEL_LINGER_MS, BotPanel } from './browser-pane.js'
import { frameLayout, FALLBACK_SIDEBAR_WIDTH } from './frame-layout.js'
import { MemoryDialog } from './memory-panel.js'
import { reducedMotion, useLinger } from './motion.js'
import { OpeningCover, openingModel } from './opening.js'
import { OverlayBoundary } from './overlay-boundary.js'

// How long a closing dialog or menu stays for its exit (see their [data-leaving] CSS).
const DIALOG_EXIT_MS = 160
const MENU_EXIT_MS = 120

const useDefaultFrame = () => ({ viewport: typeof window === 'undefined' ? 0 : window.innerWidth, sidebarWidth: FALLBACK_SIDEBAR_WIDTH, collapsedWidth: 0 })
const useDefaultSidebarPref = () => 'open'

export const coversConversation = (ui, roster = null) => Boolean(ui.newChat)
  || ui.inbox === true
  || ui.workers != null
  || (ui.externalThread != null && (!roster?.byId || Boolean(roster.byId[ui.externalThread.botId])))

export function Overlays({ useRoster, useUi, useSessions, useSessionStatus, useActivity, useWork, useComputer, useRegistry, useBrowserPages, useBrowserTabs, useBrowserHolds, useBotCompletions, useFrame, useSidebarPref, dsh, actions, workspace }) {
  const roster = useRoster(value => value)
  const ui = useUi(value => value)
  const groupActivity = ui.groupActivity
  const activityRoom = roster.roomsById[groupActivity?.roomId]
  const activityBot = roster.byId[groupActivity?.botId]
  useRegistry(value => value)
  const useReadFrame = useFrame ?? useDefaultFrame
  const useReadSidebarPref = useSidebarPref ?? useDefaultSidebarPref
  const frameSnap = useReadFrame(value => value)
  const pref = useReadSidebarPref(value => value)
  const current = useSessions(list => Object.values(list.byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)
  // An open panel follows the conversation in the main view. Only a change of the
  // main view moves it, so opening details for another id (Rename) is not undone.
  const previous = useRef(current)
  useEffect(() => {
    if (previous.current === current) return
    previous.current = current
    if (current) actions.followPanel?.(current)
  }, [current])
  const open = ui.details ? { id: ui.details, view: ui.view ?? 'details', renaming: ui.renaming, tab: ui.tab, side: ui.side, task: ui.task } : null
  // A panel that no longer fits folds away: its state stays open, it just is not
  // mounted — the usual exit plays and the webview goes with it — until the room
  // returns and it shows again on its own.
  const layout = frameLayout({
    viewport: frameSnap.viewport, sidebarWidth: frameSnap.sidebarWidth,
    pref, drawer: ui.leftDrawer === true,
    panel: open ? { view: open.view, yielded: ui.panelYield === true } : null,
  })
  const shown = open !== null && layout.panel !== 'folded' ? open : null
  const [kept, setKept] = useState(shown)
  useEffect(() => {
    if (shown) { setKept(shown); return undefined }
    const timer = setTimeout(() => setKept(null), reducedMotion() ? 0 : PANEL_LINGER_MS)
    return () => clearTimeout(timer)
  }, [ui.details, ui.view, ui.renaming, ui.tab, ui.side, ui.task, shown === null])
  const pane = shown ?? kept
  const [settings, settingsLeaving] = useLinger(ui.settings, DIALOG_EXIT_MS)
  // The memory dialog shows a Bot's memory or a group chat's.
  const memoryOwner = (id) => {
    const bot = roster.byId[id]
    if (bot) return { id: bot.id, name: bot.name }
    const room = roster.roomsById[id]
    return room ? { id: room.id, name: room.name, group: true } : null
  }
  const [memory, memoryLeaving] = useLinger(ui.memory && memoryOwner(ui.memory) ? ui.memory : null, DIALOG_EXIT_MS)
  const owner = memory ? memoryOwner(memory) : null
  const [menu, menuLeaving] = useLinger(ui.menu, MENU_EXIT_MS)
  // A Session the Host made a moment ago is not in the shell's list yet: the asked-for
  // Bot fills the conversation area instead of the chat that was there before.
  const opening = openingModel({ pending: ui.pendingOpen ?? null, current, roster })
  const missingExtBot = ui.externalThread != null && !roster.byId[ui.externalThread.botId]
  useEffect(() => {
    if (missingExtBot) actions.closeExternalThread?.()
  }, [missingExtBot])
  const cmdKey = ui.palette?.token
  const roomKey = ui.groupSearch?.token
  return h(Fragment, null,
    opening ? h(OverlayBoundary, { name: 'opening', reset: opening.id, notify: false },
      createPortal(h(OpeningCover, { model: opening, column: layout.column, onNewSession: actions?.recoverOpening, onRetry: actions?.retryOpening }), document.body)) : null,
    pane ? h(OverlayBoundary, {
      name: 'panel', active: shown !== null, notify: shown !== null,
      reset: `${roster.byId[pane.id]?.id ?? roster.roomsById[pane.id]?.id ?? pane.id}:${pane.view}:${pane.tab ?? ''}:${pane.side ?? ''}:${pane.task?.botId ?? ''}:${pane.task?.taskId ?? ''}:${workspace?.active ?? ''}`,
      onDismiss: () => actions.closePanel?.(), actions,
    }, createPortal(h(BotPanel, { pane, leaving: shown === null, covered: coversConversation(ui), room: layout.room, overlay: layout.panel === 'overlay', roster, actions, useSessions, useSessionStatus, useActivity, useWork, useComputer, useBrowserTabs, useBrowserPages, useBrowserHolds, workspace }), document.body)) : null,
    ui.newChat ? h(OverlayBoundary, {
      name: 'new-chat', reset: `${ui.newChat}:${ui.newChatSection ?? ''}`,
      onDismiss: () => (actions.closeNewChat ?? actions.closeOverlay)?.(), actions,
    }, createPortal(h(NewChat, { key: `${ui.newChat}:${ui.newChatSection ?? ''}`, mode: ui.newChat, sectionId: ui.newChatSection ?? null, paneLeft: layout.column, roster, actions }), document.body)) : null,
    ui.inbox === true && !ui.newChat ? h(OverlayBoundary, {
      name: 'inbox', reset: 'inbox',
      onDismiss: () => actions.closeInbox?.(), actions,
    }, createPortal(h(InboxPane, { paneLeft: layout.column, modal: !ui.settings && !settings, roster, actions, useSessions, useWork, useComputer, useSessionStatus, useBotCompletions, useBrowserHolds, useBrowserTabs, useBrowserPages }), document.body)) : null,
    ui.workers != null && !ui.newChat && !ui.inbox ? h(OverlayBoundary, {
      name: 'workers', reset: `workers:${ui.workers.botId ?? ''}`,
      onDismiss: () => actions.closeWorkers?.(), actions,
    }, createPortal(h(WorkerPane, { key: `workers:${ui.workers.botId ?? ''}`, paneLeft: 0, modal: !ui.settings && !settings, roster, actions, initialBotId: ui.workers.botId ?? null }), document.body)) : null,
    ui.externalThread != null && !ui.newChat && !ui.inbox && ui.workers == null && roster.byId[ui.externalThread.botId] ? h(OverlayBoundary, {
      name: 'external-thread', reset: `${ui.externalThread.botId}:${ui.externalThread.threadId}`,
      onDismiss: () => actions.closeExternalThread?.(), actions,
    }, createPortal(h(ExternalThreadPane, {
      key: `${ui.externalThread.botId}:${ui.externalThread.threadId}`,
      paneLeft: layout.column,
      modal: !ui.settings && !settings,
      bot: roster.byId[ui.externalThread.botId],
      threadId: ui.externalThread.threadId,
      roster,
      actions,
      useWork,
      readOnly: Boolean(roster.readOnly),
    }), document.body)) : null,
    ui.palette ? h(OverlayBoundary, {
      name: 'palette', reset: cmdKey,
      onDismiss: () => actions.closePalette?.(cmdKey), actions,
    }, createPortal(h(CommandPalette, { key: cmdKey, start: ui.palette.query, token: cmdKey, roster, actions, useSessions }), document.body)) : null,
    ui.groupSearch && roster.roomsById[ui.groupSearch.roomId]
      ? h(OverlayBoundary, {
          name: 'group-search', reset: roomKey,
          onDismiss: () => actions.closeGroupSearch?.(roomKey), actions,
        }, createPortal(h(GroupSearch, { key: roomKey, room: roster.roomsById[ui.groupSearch.roomId], roster, token: roomKey, actions }), document.body))
      : null,
    ui.exchange ? h(OverlayBoundary, {
      name: 'exchange', reset: Array.isArray(ui.exchange) ? ui.exchange.join(':') : String(ui.exchange),
      onDismiss: () => (actions.closeExchange ?? actions.closeOverlay)?.(), actions,
    }, createPortal(h(ExchangeDialog, { pair: ui.exchange, paneLeft: layout.column, roster, actions }), document.body)) : null,
    activityBot && activityRoom?.members.includes(activityBot.id) ? h(OverlayBoundary, {
      name: 'group-activity', reset: groupActivity, onDismiss: actions.closeGroupActivity, actions,
    }, createPortal(h(GroupActivityDialog, { selection: groupActivity, room: activityRoom, bot: activityBot, actions, useWork, useComputer, readOnly: Boolean(roster.readOnly) }), document.body)) : null,
    menu ? h(OverlayBoundary, {
      name: 'menu', active: !menuLeaving, notify: !menuLeaving,
      reset: `${menu.kind ?? ''}:${menu.id}:${menu.x}:${menu.y}`,
      onDismiss: () => actions.closeMenu?.(), actions,
    }, createPortal(h(ContextMenu, { key: `${menu.kind ?? ''}:${menu.id}:${menu.x}:${menu.y}`, menu, roster, actions, useWork, useSessions, leaving: menuLeaving }), document.body)) : null,
    settings ? h(OverlayBoundary, {
      name: 'settings', active: !settingsLeaving, notify: !settingsLeaving,
      reset: `${settings.page}:${settings.id ?? ''}`,
      onDismiss: () => actions.closeSettings?.(), actions,
    }, createPortal(h(SettingsDialog, { page: settings.page, id: settings.id, roster, actions, dsh, leaving: settingsLeaving }), document.body)) : null,
    owner ? h(OverlayBoundary, {
      name: 'memory', active: !memoryLeaving, notify: !memoryLeaving,
      reset: owner.id,
      onDismiss: () => actions.closeMemory?.(), actions,
    }, createPortal(h(MemoryDialog, { key: owner.id, owner, actions, leaving: memoryLeaving, readOnly: Boolean(roster.readOnly) }), document.body)) : null)
}
