// Shared team action orchestration, update polling, and navigation helpers.
import { uploadBinary } from '../api.js'
import { noteClientError } from '../diagnostics.js'
import { chatOfSession } from '../draft-keep.js'
import { t } from '../i18n.js'
import { DELIVERY_PHASE, deliveryPhaseOf } from '../rpc-error.js'
import { newSendRequestId, updateSendRequest } from '../send-request.js'
import { getSideApp, isSideApp } from '../side-apps.js'
import { countCards, heldCardKey } from '../sources.js'
import { currentPart } from '../text.js'

const IMAGE_UPLOAD_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const MAX_INLINE_IMAGE_BYTES = 16 * 1024 * 1024

export function sectionFoldWrites() {
  const saved = new Map()
  return {
    note(id, collapsed, revision) { saved.set(id, { revision, collapsed }) },
    reconcile(sections, revision) {
      if (!sections || saved.size === 0) return sections
      for (const [id, fold] of saved) if (fold.revision <= revision) saved.delete(id)
      return saved.size === 0 ? sections : sections.map(section => {
        const fold = saved.get(section.id)
        return fold ? { ...section, collapsed: fold.collapsed } : section
      })
    },
  }
}

// The actions every window that draws the Bot views shares: dialogs and panels (the `ui`
// source), requests to the host, and the notes the transcript keeps. The shell around the
// views adds navigation and its own panels. `after` reads the team again once a request
// is done; `partFor` maps a Bot id, or any part of its chat, to its current part.
export function teamActions({ call, after, partFor, roster, ui, live, cards, heldCards, turnClock, panelFolded, questionDrafts, foldWrites, earlierMounted }) {
  const extGrantPayload = entry => ({ key: entry.key, kind: entry.kind, capability: entry.capability, digest: entry.digest })
  // A memory is a Bot's or a group chat's; both are opened by id.
  const memoryOf = id => (roster.getSnapshot().roomsById[id] ? { roomId: id } : { botId: id })
  const subjectOf = (snap, id) => snap.byId?.[id]?.id ?? snap.roomsById?.[id]?.id ?? id
  // Cards of long pastes, numbered as they come; each waits for the shell's attachment.
  let pastes = 0
  const pasteState = (state, sessionId, blocks) => ({ ...state, paste: { ...state.paste, [sessionId]: blocks } })
  // An action that shows the panel lands the yield with it: when a folded
  // panel's explicit opener fires, the column gives way in the same set.
  // `view` is the next view, since its minimum decides what fits; a yield already
  // given stays.
  const yieldTo = (state, view) => state.panelYield === true || panelFolded?.(view) === true
  // The panel on a side chat's view, on the chat the strip tab or menu named.
  const openSideChat = (sessionId, chatId) => {
    ui.set(state => ({ ...state, details: sessionId, view: 'side', side: chatId ?? null, renaming: false, tab: null, panelYield: yieldTo(state, 'side') }))
  }
  const clearShortcutsPatch = state => (state.shortcuts ? { shortcuts: false } : {})
  // `id` opens one Bot (page 'bots') or one group chat (page 'groups').
  const openSettings = (page = 'general', id = null) => { ui.set(state => ({ ...state, ...clearShortcutsPatch(state), settings: { page, id }, menu: null, palette: null, newChat: null, workers: null })) }
  const MAX_TURN_CLOCK_SESSIONS = 40
  const turnClockOrder = new Set()
  const setTurnClock = (state, sessionId, turns) => {
    turnClockOrder.delete(sessionId)
    turnClockOrder.add(sessionId)
    const next = { ...state, [sessionId]: turns }
    while (turnClockOrder.size > MAX_TURN_CLOCK_SESSIONS) {
      const oldest = turnClockOrder.values().next().value
      turnClockOrder.delete(oldest)
      delete next[oldest]
    }
    return next
  }
  const sectionSaves = new Map()
  const saveSection = async (payload) => {
    const { id, collapsed } = payload
    if (typeof id !== 'string' || !id || typeof collapsed !== 'boolean' || Object.keys(payload).some(key => key !== 'id' && key !== 'collapsed')) {
      return after(call('section-save', payload))
    }
    const previous = sectionSaves.get(id)
    const save = async () => {
      const reply = await call('section-save', { ...payload, withRevision: true })
      const { section: saved, revision } = reply
      if (!Number.isSafeInteger(revision)) return after(Promise.resolve(reply))
      if (!saved) return saved
      roster.set(state => {
        // The full roster revision describes the last state read, not this one field.
        if (state.revision >= revision) return state
        foldWrites?.note(id, saved.collapsed, revision)
        const section = state.sections?.find(section => section.id === id)
        if (!section || Boolean(section.collapsed) === Boolean(saved.collapsed)) return state
        return { ...state, sections: state.sections.map(entry => (entry === section ? { ...entry, collapsed: saved.collapsed } : entry)) }
      })
      return saved
    }
    const pending = previous ? previous.then(save, save) : Promise.resolve().then(save)
    sectionSaves.set(id, pending)
    ui.set(state => ({ ...state, sectionFolds: { ...state.sectionFolds, [id]: collapsed } }))
    try {
      return await pending
    } finally {
      if (sectionSaves.get(id) === pending) {
        sectionSaves.delete(id)
        ui.set(state => {
          const sectionFolds = { ...state.sectionFolds }
          delete sectionFolds[id]
          return { ...state, sectionFolds }
        })
      }
    }
  }
  return {
    // The pane starts at the rail's edge, so a floating drawer would stick out from under it.
    openNewChat: (mode, sectionId = null) => { ui.set(state => ({ ...state, ...clearShortcutsPatch(state), newChat: mode, newChatSection: sectionId ?? null, inbox: false, inboxTarget: null, workers: null, externalThread: null, menu: null, palette: null, leftDrawer: false })) },
    // The inbox page sits over the conversation column like New chat (inbox.js).
    openInbox: () => { ui.set(state => ({ ...state, ...clearShortcutsPatch(state), inbox: true, inboxTarget: null, newChat: null, newChatSection: null, workers: null, externalThread: null, exchange: null, menu: null, palette: null, groupSearch: null, leftDrawer: false })) },
    closeInbox: () => { ui.set(state => (state.inbox ? { ...state, inbox: false, inboxTarget: null } : state)) },
    // Private work items sit over the conversation column like the inbox (worker-panel.js).
    openWorkers: (botId = null) => { ui.set(state => ({ ...state, ...clearShortcutsPatch(state), workers: { botId }, inbox: false, inboxTarget: null, newChat: null, newChatSection: null, externalThread: null, exchange: null, menu: null, palette: null, groupSearch: null, leftDrawer: false })) },
    closeWorkers: () => { ui.set(state => (state.workers ? { ...state, workers: null } : state)) },
    openExternalThread: (botId, threadId) => {
      if (!botId || !threadId) return
      ui.set(state => ({
        ...state,
        ...clearShortcutsPatch(state),
        externalThread: { botId, threadId },
        newChat: null,
        newChatSection: null,
        inbox: false,
        inboxTarget: null,
        workers: null,
        exchange: null,
        menu: null,
        palette: null,
        groupSearch: null,
        leftDrawer: false,
        ...(state.details ? { details: botId } : {}),
      }))
    },
    closeExternalThread: () => { ui.set(state => (state.externalThread ? { ...state, externalThread: null } : state)) },
    setChatCovered: covered => ui.set(state => (Boolean(state.chatCovered) === Boolean(covered) ? state : { ...state, chatCovered: Boolean(covered) })),
    finishMessageJump: (jump) => { if (jump) ui.set(state => (state.messageJump === jump ? { ...state, messageJump: null } : state)) },
    openPalette: (query = '') => { ui.set(state => ({ ...state, ...clearShortcutsPatch(state), palette: { query, token: Date.now() }, newChat: null, menu: null })) },
    // The token keeps a late exit timer from closing a palette opened again since.
    closePalette: (token) => { ui.set(state => (state.palette && (token === undefined || state.palette.token === token) ? { ...state, palette: null } : state)) },
    // Searching one group's own history, from its header.
    openGroupSearch: (roomId) => { if (roomId) ui.set(state => ({ ...state, ...clearShortcutsPatch(state), groupSearch: { roomId, token: Date.now() }, palette: null, newChat: null, menu: null })) },
    closeGroupSearch: (token) => { ui.set(state => (state.groupSearch && (token === undefined || state.groupSearch.token === token) ? { ...state, groupSearch: null } : state)) },
    openGroupActivity: (roomId, botId, since, switching) => {
      if (!roster.getSnapshot().roomsById[roomId]?.members.includes(botId)) return
      ui.set(state => ({ ...state, groupActivity: { roomId, botId, since, switching } }))
    },
    closeGroupActivity: () => ui.set(state => (state.groupActivity ? { ...state, groupActivity: null } : state)),
    openExchange: (a, b) => { if (a && b) ui.set(state => ({ ...state, exchange: [a, b] })) },
    toggleDetails: (id, force) => {
      ui.set((state) => {
        const snap = roster.getSnapshot()
        const sameSubject = state.details !== null && subjectOf(snap, state.details) === subjectOf(snap, id)
        const details = force || !sameSubject || state.view !== 'details' ? id : null
        // A folded panel is open but not shown: its opener then means "show it"
        // (the column yields it room), not "close it".
        if (details === null && panelFolded?.('details') === true) return { ...state, renaming: false, tab: null, details: id, view: 'details', panelYield: true }
        return { ...state, renaming: false, tab: null, details, view: 'details', ...(details !== null ? { panelYield: yieldTo(state, 'details') } : {}), ...(details === null && state.rightPanel !== undefined ? { rightPanel: null } : {}) }
      })
    },
    // The open panel follows the main view; a subject with no browser (a group
    // chat, an outside Session) settles on the details view. So does one that
    // does not own the open side chat. Moving between parts of the same Bot or
    // group keeps the panel's current view, settings/rename state, and tab intact.
    // Workspace tabs persist across sessions; a non-team session (e.g. Classic Agent)
    // keeps workspace when tabs exist and closes the panel otherwise.
    followPanel: (id) => {
      ui.set((state) => {
        if (!state.details || state.details === id) return state
        const snap = roster.getSnapshot()
        const hasSubject = snap.byId[id] !== undefined || snap.roomsById?.[id] !== undefined
        const hasWorkspace = (state.rightPanel?.tabs?.length ?? 0) > 0
        if (!hasSubject) {
          if (hasWorkspace) return { ...state, details: id, view: 'workspace', task: null, renaming: false, tab: null, side: null }
          if (state.rightPanel !== undefined) return { ...state, details: null, view: 'details', task: null, renaming: false, tab: null, side: null }
        }
        if (subjectOf(snap, state.details) === subjectOf(snap, id)) return { ...state, details: id }
        const view = state.view === 'workspace'
          ? (state.rightPanel !== undefined && !hasWorkspace ? 'details' : 'workspace')
          : state.view === 'browser' && snap.byId[id] === undefined ? 'details'
            : state.view === 'side' && !(snap.sideChats?.[snap.byId[id]?.id] ?? []).some(chat => chat?.id === state.side) ? 'details'
              : state.view === 'task' ? 'details'
                : !hasSubject && getSideApp(state.view)?.teamOnly === true ? 'details'
                  : state.view
        return { ...state, details: id, view, task: null, renaming: false, tab: null }
      })
    },
    showDetails: (id, tab = null) => { ui.set(state => ({ ...state, inbox: false, workers: null, details: id, view: 'details', renaming: false, tab, panelYield: yieldTo(state, 'details') })) },
    // Opening the conversation would move focus to its composer and blur the name field.
    renameBot: (id) => { ui.set(state => ({ ...state, details: id, view: 'details', renaming: true, tab: null, panelYield: yieldTo(state, 'details') })) },
    openSettings,
    // DS Bot's own Models page: the providers DSH serves, their keys and models.
    openModels: () => openSettings('models'),
    closeSettings: () => { ui.set(state => (state.settings ? { ...state, settings: null } : state)) },
    openMemory: (id) => { ui.set(state => ({ ...state, memory: id, menu: null, palette: null })) },
    closeMemory: () => { ui.set(state => (state.memory ? { ...state, memory: null } : state)) },
    signIn: () => ui.set(state => ({ ...state, signIn: (state.signIn ?? 0) + 1 })),
    closeSignIn: () => ui.set(state => ({ ...state, signIn: null })),
    setPanelView: (view) => {
      if (!isSideApp(view) && view !== 'workspace') return
      ui.set(state => (state.details && state.view !== view ? { ...state, view, ...(view === 'details' ? { tab: null } : {}), panelYield: yieldTo(state, view) } : state))
    },
    // Text for a chat's composer. Like a quote, the composer takes it once and clears it.
    draftInsert: (sessionId, text) => ui.set(state => ({ ...state, draft: { sessionId: partFor(sessionId), text, token: Date.now() } })),
    clearDraftInsert: token => ui.set(state => (state.draft?.token === token ? { ...state, draft: null } : state)),
    openTaskDeck: (targetId, taskId = null) => {
      if (!targetId) return
      ui.set(state => ({ ...state, taskDeck: { targetId, taskId, token: Date.now() }, approvalOpen: null, goalOpen: null, goalCompose: null, menu: null, palette: null }))
    },
    toggleTaskDeck: (targetId) => {
      if (!targetId) return
      ui.set(state => (state.taskDeck?.targetId === targetId
        ? { ...state, taskDeck: null }
        : { ...state, taskDeck: { targetId, taskId: null, token: Date.now() }, approvalOpen: null, goalOpen: null, goalCompose: null, menu: null, palette: null }))
    },
    closeTaskDeck: () => { ui.set(state => (state.taskDeck ? { ...state, taskDeck: null } : state)) },
    openTask: (sessionId, botId, taskId) => {
      if (!sessionId || !botId || !taskId) return
      ui.set(state => ({ ...state, details: sessionId, view: 'task', task: { botId, taskId }, renaming: false, tab: null, panelYield: yieldTo(state, 'details') }))
    },
    closeTask: () => {
      ui.set(state => (state.details && state.view === 'task' ? { ...state, view: 'details', task: null, tab: null } : { ...state, task: null }))
    },
    stopTask: (botId, taskId) => after(call('bot-stop-task', { botId, taskId })),
    sendTask: (botId, taskId, text) => after(call('bot-task-send', { botId, taskId, text })),
    // Private work items and their Workers: the host's local-only worker routes.
    workerSnapshot: ({ botId } = {}) => call('workerSnapshot', { botId }),
    workerCommand: payload => call('workerCommand', payload),
    // External access gateway administration (DSH Owner route).
    edgeAdminStatus: () => call('edge-admin-status'),
    edgeAdminConfigUpdate: ({ publicBaseUrl, accessPasscode } = {}) => call('edge-admin-config-update', {
      ...(publicBaseUrl !== undefined ? { publicBaseUrl } : {}),
      ...(accessPasscode !== undefined ? { accessPasscode } : {}),
    }),
    edgeAdminUsersList: () => call('edge-admin-users-list'),
    edgeAdminUserSave: payload => call('edge-admin-user-save', payload),
    edgeAdminUserToggle: ({ id, enabled }) => call('edge-admin-user-toggle', { id, enabled: Boolean(enabled) }),
    edgeAdminTokensList: ({ userId } = {}) => call('edge-admin-tokens-list', userId ? { userId } : {}),
    edgeAdminTokenCreate: ({ userId, label } = {}) => call('edge-admin-token-create', { userId, ...(label ? { label } : {}) }),
    edgeAdminTokenRevoke: ({ tokenId }) => call('edge-admin-token-revoke', { tokenId }),
    edgeAdminGrantsList: ({ userId, botId } = {}) => call('edge-admin-grants-list', { ...(userId ? { userId } : {}), ...(botId ? { botId } : {}) }),
    edgeAdminGrantSet: ({ userId, botId, granted }) => call('edge-admin-grant-set', { userId, botId, granted: Boolean(granted) }),
    edgeAdminConnectInfo: ({ userId, publicBaseUrl } = {}) => call('edge-admin-connect-info', { userId, ...(publicBaseUrl ? { publicBaseUrl } : {}) }),
    edgeAdminThreadsList: ({ userId, botId } = {}) => call('edge-admin-threads-list', { ...(userId ? { userId } : {}), ...(botId ? { botId } : {}) }),
    edgeAdminRunCancel: ({ runId, rootWorkId }) => call('edge-admin-run-cancel', { runId, rootWorkId }),
    edgeAdminAccessRequestsList: () => call('edge-admin-access-requests-list'),
    edgeAdminAccessRequestApprove: payload => call('edge-admin-access-request-approve', payload),
    edgeAdminAccessRequestDeny: ({ requestId, reason } = {}) => call('edge-admin-access-request-deny', { requestId, ...(reason ? { reason } : {}) }),
    listExternalThreads: ({ botId, callerId, includeArchived } = {}) => call('external-threads-list', {
      ...(botId ? { botId } : {}),
      ...(callerId ? { callerId } : {}),
      ...(includeArchived ? { includeArchived: true } : {}),
    }),
    readExternalThreadMessages: ({ botId, threadId, before, cursor, limit, includeTools } = {}) => call('external-thread-messages', {
      ...(botId ? { botId } : {}),
      threadId,
      ...(before ? { before } : {}),
      ...(cursor ? { cursor } : {}),
      ...(Number.isInteger(limit) ? { limit } : {}),
      ...(includeTools === true ? { includeTools: true } : {}),
    }),
    answerExternalQuestion: ({ threadId, waitId, version, answer }) => call('external-thread-answer-question', {
      threadId,
      waitId,
      ...(Number.isInteger(version) ? { version } : {}),
      answer,
    }).then(
      async (value) => { await after(Promise.resolve()).catch(() => {}); return value },
      async (failure) => {
        if (failure?.code === 'bot/stale' || failure?.code === 'bot/not-found') {
          await after(Promise.resolve()).catch(() => {})
        }
        throw failure
      },
    ),
    dismissExternalQuestion: ({ threadId, waitId, version }) => call('external-thread-dismiss-question', {
      threadId,
      waitId,
      ...(Number.isInteger(version) ? { version } : {}),
    }).then(
      async (value) => { await after(Promise.resolve()).catch(() => {}); return value },
      async (failure) => {
        if (failure?.code === 'bot/stale' || failure?.code === 'bot/not-found') {
          await after(Promise.resolve()).catch(() => {})
        }
        throw failure
      },
    ),
    uploadExternalAttachment: async (file, signal) => {
      const hostImageMax = roster?.getSnapshot?.()?.imageLimits?.maxImageBytes
      const imageMax = Number.isFinite(hostImageMax) && hostImageMax > 0
        ? Math.min(hostImageMax, MAX_INLINE_IMAGE_BYTES)
        : MAX_INLINE_IMAGE_BYTES
      const kind = IMAGE_UPLOAD_TYPES.has(file?.type) && Number(file?.size ?? 0) <= imageMax
        ? 'image'
        : 'file'
      const res = await uploadBinary(file, { kind, target: 'external', signal })
      return { id: res?.id, kind }
    },
    sendExternalThreadMessage: ({ botId, threadId, text = '', images = [], files = [] }) => call('external-thread-send', {
      ...(botId ? { botId } : {}),
      threadId,
      text,
      ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
      ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
    }).then(
      async (value) => { await after(Promise.resolve()).catch(() => {}); return value },
      async (failure) => {
        if (failure?.code === 'bot/stale' || failure?.code === 'bot/not-found') {
          await after(Promise.resolve()).catch(() => {})
        }
        throw failure
      },
    ),
    readTask: (botId, taskId, cursor, steps = false) => call('bot-task-read', { botId, taskId, ...(cursor ? { cursor } : {}), ...(steps ? { steps: true } : {}) }),
    moveToBackground: (botId, sessionId, expectedTurn) => after(call('bot-move-to-background', {
      botId,
      ...(sessionId ? { sessionId } : {}),
      ...(typeof expectedTurn === 'number' ? { expectedTurn } : {}),
      operationId: typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `bg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    })),
    steerQueueBatch: (sessionId, ids) => call('bot-steer-queue', { sessionId, ids }),
    // A side chat on the panel's own view, opened from the strip, the `···`
    // menus or `/side`. Closing the panel keeps the chats; only a tab's × deletes.
    openSideChat,
    // The roster is pulled before the panel opens on a new chat: a view on a chat
    // the roster does not hold yet folds back into details.
    newSideChat: async (sessionId) => {
      const value = await after(call('side-new', { sessionId }))
      openSideChat(sessionId, value?.chatId)
      return value
    },
    sideCall: (name, body) => after(call(name, body)),
    askSide: (sessionId, chatId, text) => after(call('side-ask', { sessionId, chatId, text })),
    cancelSide: (chatId, entryId) => after(call('side-cancel', { chatId, entryId })),
    closeSideChat: (chatId) => {
      ui.set(state => (state.details && state.view === 'side' && state.side === chatId ? { ...state, view: 'details', side: null } : state))
      return after(call('side-close', { chatId }))
    },
    closePanel: () => {
      ui.set(state => (state.details || state.rightPanel
        ? { ...state, details: null, ...(state.rightPanel !== undefined ? { rightPanel: null } : {}), view: 'details', renaming: false, tab: null, side: null, task: null }
        : state))
    },
    quote: (sessionId, text) => ui.set(state => ({ ...state, quote: { sessionId, text, token: Date.now() } })),
    // A long paste becomes a card; its text stays here until it goes back into the box.
    addPaste: (sessionId, text, name, file = null) => {
      pastes += 1
      const block = { id: `paste-${pastes}`, text, name, attachmentId: null, ...(file != null ? { file } : {}) }
      ui.set(state => pasteState(state, sessionId, [...(state.paste?.[sessionId] ?? []), block]))
      return block.id
    },
    // The shell attachment whose label is that waiting card's own file name.
    linkPastes: (sessionId, links) => ui.set((state) => {
      const blocks = state.paste?.[sessionId] ?? []
      const byBlock = new Map()
      for (const link of links) byBlock.set(link.blockId, link.attachmentId)
      const linked = blocks.map((block) => {
        if (block.attachmentId !== null) return block
        const id = byBlock.get(block.id)
        return id === undefined ? block : { ...block, attachmentId: id }
      })
      return linked.every((block, index) => block === blocks[index]) ? state : pasteState(state, sessionId, linked)
    }),
    // Files put back into a draft get new attachment ids: the cards of `from` wait for
    // their files again in `to`, and bind by name as on a paste.
    reopenPastes: (from, to) => ui.set((state) => {
      const blocks = state.paste?.[from] ?? []
      if (blocks.length === 0) return state
      const waiting = blocks.map(block => ({ ...block, attachmentId: null }))
      if (from === to) return pasteState(state, to, waiting)
      const { [from]: _left, ...rest } = state.paste
      return { ...state, paste: { ...rest, [to]: [...(rest[to] ?? []), ...waiting] } }
    }),
    unlinkPastes: (sessionId, blockIds) => ui.set((state) => {
      const blocks = state.paste?.[sessionId] ?? []
      const waiting = blocks.map(block => (blockIds.includes(block.id) && block.attachmentId !== null ? { ...block, attachmentId: null } : block))
      return waiting.every((block, index) => block === blocks[index]) ? state : pasteState(state, sessionId, waiting)
    }),
    removePaste: (sessionId, blockIds) => ui.set((state) => {
      const blocks = state.paste?.[sessionId] ?? []
      const kept = blocks.filter(block => !blockIds.includes(block.id))
      return kept.length === blocks.length ? state : pasteState(state, sessionId, kept)
    }),
    clearQuote: token => ui.set(state => (state.quote?.token === token ? { ...state, quote: null } : state)),
    setFlags: (id, flags) => after(call('set-flags', { id, ...flags })),
    saveSection,
    reorderSections: ids => after(call('section-order', { ids })),
    reorderPinned: payload => after(call('pin-order', payload)),
    deleteSection: id => after(call('section-delete', { id })),
    beginSectionRename: id => ui.set(state => ({ ...state, renameSection: id })),
    endSectionRename: () => ui.set(state => (state.renameSection ? { ...state, renameSection: null } : state)),
    deleteRoom: id => after(call('delete-room', { id })),
    openMenu: (menu) => { ui.set(state => ({ ...state, menu, palette: null })) },
    closeMenu: () => { ui.set(state => (state.menu ? { ...state, menu: null } : state)) },
    closeNewChat: () => { ui.set(state => (state.newChat || state.newChatSection ? { ...state, newChat: null, newChatSection: null } : state)) },
    closeExchange: () => { ui.set(state => (state.exchange ? { ...state, exchange: null } : state)) },
    closeOverlay: () => {
      ui.set((state) => {
        const keepPanel = Boolean(state.newChat || state.exchange || state.inbox || state.workers || state.externalThread)
        return {
          ...state,
          newChat: null,
          newChatSection: null,
          exchange: null,
          inbox: false,
          workers: null,
          externalThread: null,
          groupActivity: null,
          details: keepPanel ? state.details : null,
          ...(keepPanel || state.rightPanel === undefined ? {} : { rightPanel: null }),
        }
      })
    },
    createBot: payload => after(call('create-bot', payload)),
    // The avatar library: photos the user imported once, kept by the host.
    avatarLibrary: (options = {}) => call('avatar-library', options),
    importAvatars: items => call('avatar-import', { items }),
    deleteAvatar: id => call('avatar-delete', { id }),
    createRoom: (members, options = {}) => after(call('create-room', { members, ...options })),
    describeBot: botId => call('describe-bot', { botId }),
    updateBot: (id, patch) => after(call('update-bot', { id, ...patch })),
    // Give up one wait the Bot has on a hand-off that will not come back.
    abandonWork: id => after(call('abandon-work', { id })),
    resumeWork: id => after(call('resume-work', { id })),
    cancelWork: (id, reason) => after(call('cancel-work', { id, ...(reason ? { reason } : {}) })),
    resumeRoomPause: roomId => after(call('resume-room-pause', { roomId })),
    refreshModels: () => after(call('models')).catch(() => {}),
    // The Agent presets of the profile: the directory the Agent preset picker shows.
    presets: () => call('presets'),
    efforts: ref => call('efforts', { ref }),
    // After a failed turn: the Bot answers the user's last unanswered message, which is never sent again.
    resume: (botId, target) => {
      const sessionId = typeof target === 'string' ? target : target?.sessionId
      return after(call('resume', { botId, ...(sessionId === undefined ? {} : { sessionId }), ...(target?.roomId === undefined ? {} : { roomId: target.roomId }) }))
    },
    // Dismiss one blocked-Bot failure notice (`botId`, optional `at`) or a batch (`[{ botId, at }]`).
    dismissBlocked: (botIdOrItems, at) => after(call('dismiss-blocked', Array.isArray(botIdOrItems)
      ? { items: botIdOrItems }
      : { botId: botIdOrItems, ...(typeof at === 'number' && Number.isFinite(at) ? { at } : {}) })),
    // Escape hatch when continuous context overflow prevents auto-switching, or manual `/new-part`.
    newPart: (botId, sessionId, options) => after(call('new-part', {
      botId,
      ...(sessionId ? { sessionId } : {}),
      ...(options?.manual ? { manual: true } : {}),
      ...(options?.clean ? { clean: true } : {}),
    })),
    // Manual `/new-part` in a group chat: clean-rotates idle target Bots (or all idle members).
    groupNewPart: (roomId, options) => after(call('group-new-part', {
      roomId,
      ...(Array.isArray(options?.botIds) && options.botIds.length > 0 ? { botIds: options.botIds } : {}),
    })),
    folders: () => call('folders'),
    folderPick: () => call('folder-pick'),
    folderList: (path, options) => call('folder-list', { path: path ?? '', ...(options?.includeHidden ? { includeHidden: true } : {}) }),
    folderMkdir: (path, name) => call('folder-mkdir', { path: path ?? '', name: name ?? '' }),
    openExternalUrl: (url) => {
      const target = typeof url === 'string' ? url.trim() : ''
      if (!/^https?:\/\//i.test(target)) return
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(target, '_blank', 'noopener,noreferrer')
      }
    },
    setTeamWorkspace: path => after(call('team-workspace', { path })),
    deleteBot: id => after(call('delete-bot', { id })),
    duplicateBot: id => after(call('duplicate-bot', { id })),
    setPrefs: prefs => after(call('set-prefs', prefs)),
    updateRoom: (id, patch) => after(call('update-room', { id, ...patch })),
    roomTodoCheck: (roomId, id, done) => after(call('room-todo', { roomId, id, done })),
    roomTodoRemove: (roomId, id) => after(call('room-todo', { roomId, id, action: 'remove' })),
    roomTodoClear: roomId => after(call('room-todo', { roomId, action: 'clear' })),
    send: (sessionId, text, options = {}) => {
      const explicitRequestId = typeof options.requestId === 'string' && options.requestId.trim() !== ''
        ? options.requestId.trim()
        : undefined
      const generatedFresh = options.request === undefined && explicitRequestId === undefined
      const request = options.request ?? { requestId: explicitRequestId ?? newSendRequestId() }
      const freshFirstAttempt = options.fresh === true || generatedFresh
      const payload = {
        sessionId: partFor(sessionId),
        text,
        requestId: request.requestId,
        ...(options.mode === 'steer' || options.mode === 'queue' ? { mode: options.mode } : {}),
        ...(options.images?.length ? { images: options.images } : {}),
        ...(options.files?.length ? { files: options.files } : {}),
      }
      const dispatch = async body => {
        const result = await call('send', body)
        if (result !== true) throw new Error(t('Request failed'))
        return result
      }
      const send = async () => {
        try {
          return await dispatch(freshFirstAttempt ? { ...payload, fresh: true } : payload)
        } catch (error) {
          if (deliveryPhaseOf(error) === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
            request.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
          }
          if (!updateSendRequest(request, error) || explicitRequestId) throw error
          try {
            return await dispatch({ ...payload, requestId: request.requestId })
          } catch (retryError) {
            if (deliveryPhaseOf(retryError) === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
              request.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
            }
            updateSendRequest(request, retryError)
            throw retryError
          }
        }
      }
      return send().then((value) => {
        // Refresh team state in the background once the host confirms durability so a slow
        // `state` pull never keeps the composer locked on an already-accepted draft.
        void Promise.resolve(after(Promise.resolve(value))).catch(() => {})
        return value
      })
    },
    stageImage: (mediaType, data, name, signal) => call('stage-image', { mediaType, data, ...(name ? { name } : {}) }, signal),
    stageFile: (name, data, mediaType, signal) => call('stage-file', { name, data, ...(mediaType ? { mediaType } : {}) }, signal),
    stopChat: botId => after(call('stop-chat', { botId })),
    answerQuestion: (sessionId, questionId, answer) => after(call('answer-question', { sessionId: partFor(sessionId), questionId, answer })),
    dismissQuestion: sessionId => after(call('dismiss-question', { sessionId })),
    answerView: (sessionId, viewId, action, values) => after(call('view-reply', { sessionId: partFor(sessionId), viewId, action, values })),
    dismissView: sessionId => after(call('dismiss-view', { sessionId: partFor(sessionId) })),
    answerApproval: (id, choice) => after(call('approval-answer', { id, choice })),
    learningAnswer: (id, approve, options) => after(call('learning-answer', {
      id,
      approve,
      ...(Array.isArray(options?.targetBotIds) && options.targetBotIds.length > 0 ? { targetBotIds: options.targetBotIds } : {}),
    })),
    configProposalAnswer: (id, approve, options = {}) => after(call('bot-config-proposal-answer', {
      id,
      approve,
      ...(options?.version !== undefined ? { version: options.version } : {}),
      ...(Array.isArray(options?.items) ? { items: options.items } : {}),
    })),
    configProposalReopen: (id, version) => after(call('bot-config-proposal-reopen', { id, ...(version !== undefined ? { version } : {}) })),
    stopMemberWork: (roomId, botId) => after(call('stop-member-work', { roomId, botId })),
    stopRoomWork: roomId => after(call('stop-room-work', { roomId })),
    goalDraft: (roomId, text) => after(call('goal-draft', { roomId, text })),
    goalControl: (roomId, goalId, action, stopWork) => after(call('goal-control', { roomId, goalId, action, ...(stopWork ? { stopWork: true } : {}) })),
    // The group task board: the user's note is kept on the task and posted to the
    // group as a user message that calls its owner; cancelling is the panel's own.
    taskNote: (roomId, id, text) => after(call('task-note', { roomId, id, text })),
    taskCancel: (roomId, id) => after(call('task-cancel', { roomId, id })),
    // The goal / approval island: `goalCompose` holds the room whose draft form is
    // open, `goalOpen` the room whose goal panel is open, `approvalOpen` the room
    // whose approval panel is open. Goal and approval panels stay mutually exclusive.
    composeGoal: roomId => ui.set(state => ({ ...state, goalCompose: roomId, goalOpen: roomId, approvalOpen: null, taskDeck: null })),
    closeGoalCompose: () => ui.set(state => (state.goalCompose ? { ...state, goalCompose: null } : state)),
    toggleGoal: roomId => ui.set(state => ({
      ...state,
      goalOpen: state.goalOpen === roomId ? null : roomId,
      approvalOpen: state.goalOpen === roomId ? state.approvalOpen : null,
      taskDeck: state.goalOpen === roomId ? state.taskDeck : null,
    })),
    openGoal: roomId => ui.set(state => ({ ...state, goalOpen: roomId, approvalOpen: null, taskDeck: null })),
    closeGoal: () => ui.set(state => (state.goalOpen ? { ...state, goalOpen: null } : state)),
    toggleApproval: roomId => ui.set(state => ({
      ...state,
      approvalOpen: state.approvalOpen === roomId ? null : roomId,
      goalOpen: state.approvalOpen === roomId ? state.goalOpen : null,
      goalCompose: state.approvalOpen === roomId ? state.goalCompose : null,
      taskDeck: state.approvalOpen === roomId ? state.taskDeck : null,
    })),
    openApproval: roomId => ui.set(state => ({ ...state, approvalOpen: roomId, goalOpen: null, goalCompose: null, taskDeck: null })),
    closeApproval: () => ui.set(state => (state.approvalOpen ? { ...state, approvalOpen: null } : state)),
    // Values go out in these requests and never come back in a response.
    secretSet: payload => after(call('secret-set', payload)),
    secretAllow: requestId => after(call('secret-allow', { requestId })),
    secretCancel: requestId => after(call('secret-cancel', { requestId })),
    secretUpdate: (name, { scope, purpose } = {}) => after(call('secret-update', { name, scope, purpose })),
    secretDelete: name => after(call('secret-delete', { name })),
    secretUnlock: passphrase => after(call('secret-unlock', { passphrase })),
    secretEncrypt: passphrase => after(call('secret-encrypt', { passphrase })),
    secretDecrypt: passphrase => after(call('secret-decrypt', { passphrase })),
    secretRefreshExternal: (providerId, resolve = false) => after(call('secret-refresh-external', { ...(providerId ? { providerId } : {}), ...(resolve ? { resolve: true } : {}) })),
    saveCapability: capability => after(call('capability-save', capability)),
    deleteCapability: name => after(call('capability-delete', { name })),
    approveCapability: name => after(call('capability-approve', { name })),
    setBotCapability: (botId, name, attached) => after(call('bot-capability', { botId, name, attached })),
    listTeamCapabilities: () => call('list-team-capabilities'),
    setTeamCapabilityAvailability: ({ kind, name, enabled }) => after(call('team-capability-availability', { kind, name, enabled })),
    // Team-wide allowlist: every Bot inherits the tool by default. User-only on the host.
    setTeamCapabilityAllowlist: ({ id, enabled, identity, confirmed = true }) => after(call('team-capability-allowlist', { id, enabled, identity, confirmed })),
    listExtensionGrants: botId => call('extension-grants-decide', { botId, action: 'summary' }),
    approveExtensionGrants: (botId, entries) => after(call('extension-grants-decide', {
      botId,
      approve: (Array.isArray(entries) ? entries : []).map(extGrantPayload),
    })),
    decideExtensionGrant: (botId, row, approve) => after(call('extension-grants-decide', {
      botId, ...(approve ? { approve: [extGrantPayload(row)] } : { deny: [row.key] }),
    })),
    schedules: () => call('schedules'),
    scheduleEnable: () => call('schedule-enable'),
    scheduleCreate: task => call('schedule-create', task),
    scheduleDelete: (sessionId, id) => call('schedule-delete', { sessionId, id }),
    schedulePause: (sessionId, id, active) => call('schedule-pause', { sessionId, id, active }),
    scheduleRun: (id, dryRun = false) => call('schedule-run', { id, dryRun }),
    scheduleTest: draft => call('schedule-test', draft),
    exchange: (a, b) => call('exchange', { a, b }).catch(() => []),
    exchangeText: (id, a, b) => call('exchange-text', { id, ...(a !== undefined && b !== undefined ? { a, b } : {}) }).catch(() => undefined),
    fileText: file => call('file-text', { file }).catch(() => undefined),
    roomProgress: roomId => call('room-progress', { roomId }).catch(() => []),
    groupRows: (roomId, from, to, anchor) => call('group-rows', { roomId, from, ...(to === undefined ? {} : { to }), ...(anchor === undefined ? {} : { anchor }) }).catch(() => null),
    groupRelayReplies: (sessionId, preview) => call('group-relay-replies', { sessionId, preview }).catch(() => null),
    earlier: (sessionId, cursor, deliverables = false) => call('earlier', { sessionId, cursor: cursor ?? null, ...(deliverables ? { deliverables: true } : {}) }),
    usage: () => call('usage', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    // The details panel's status line: turns, speed, cache hits and context for one Bot.
    runStats: botId => call('run-stats', { botId }),
    // `summarize` starts a summary when the entries changed; `regenerate` always does.
    memoryView: (id, flags = {}) => call('memory-view', { ...memoryOf(id), ...flags }),
    memoryAsk: (id, text) => call('memory-ask', { ...memoryOf(id), text }),
    memoryLayer: (id, entry, always) => call('memory-layer', { ...memoryOf(id), topic: entry.topic, text: entry.text, always }),
    memoryMove: (id, entry, to) => call('memory-move', { ...memoryOf(id), scope: entry.scope, topic: entry.topic, text: entry.text, to }),
    memoryTidyUndo: (id, scope, batch) => call('memory-tidy-undo', { ...memoryOf(id), scope, batch }),
    memoryDream: (id, scope, opts = {}) => call('memory-dream', {
      ...memoryOf(id),
      ...(scope ? { scope } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.planId ? { planId: opts.planId } : {}),
      ...(Array.isArray(opts.selectedIndices) ? { selectedIndices: opts.selectedIndices } : {}),
      ...(opts.allowMassDelete ? { allowMassDelete: true } : {}),
      ...(opts.dryRun || opts.planId ? {} : { force: opts.force !== false }),
    }),
    memoryImportLegacy: (id, scope) => call('memory-import-legacy', { ...memoryOf(id), ...(scope ? { scope } : {}) }),
    memoryPin: (id, entry, pin) => call('memory-pin', { ...memoryOf(id), scope: entry.scope, topic: entry.topic, text: entry.text, pin }),
    memoryForget: (id, entry) => call('memory-forget', { ...memoryOf(id), scope: entry.scope, topic: entry.topic, text: entry.text }),
    memoryClear: (id, scope) => call('memory-clear', { ...memoryOf(id), scope }),
    memoryHistory: (id, before) => call('memory-history', { ...memoryOf(id), ...(before === undefined ? {} : { before }) }),
    memoryRestore: (id, rowId) => call('memory-restore', { ...memoryOf(id), id: rowId }),
    diagnostics: payload => call('diagnostics', payload),
    diagnosticsLog: () => call('diagnostics-log'),
    diagnosticsClear: () => call('diagnostics-clear'),
    repoStars: () => call('repo-stars'),
    // A failed action away from any form (a menu, the palette) shows as a toast.
    reportError: (error, where = 'action') => {
      noteClientError(where, error)
      ui.set(state => ({ ...state, toast: { text: error?.message ?? String(error), token: Date.now() } }))
    },
    // A message with no failure behind it (a review that expired, a window without the
    // column, dictation notices, or `/new-part` feedback): a toast, not in the error log.
    notice: (text, options) => ui.set(state => ({
      ...state,
      toast: {
        text,
        ...(options?.tone ? { tone: options.tone } : {}),
        ...(options?.action && typeof options.action.run === 'function' ? { action: options.action } : {}),
        token: Date.now(),
      },
    })),
    // #3091: the earlier-parts surface reports how a steered jump walk ended ('done' |
    // 'limited' | 'error'), for the jump driver's continuation channel; null clears it.
    // The verdict carries the jump id it answers: one whose walk was superseded by a newer
    // jump before its result arrived must not pollute the new jump's state.
    finishEarlierJump: (status, id) => ui.set(state => (state.jumpEarlier === undefined || state.jumpEarlier === null
      || (id !== undefined && state.jumpEarlier.id !== id)
      ? state
      : status === null ? { ...state, jumpEarlier: null } : { ...state, jumpEarlier: { ...state.jumpEarlier, status } })),
    // #3091: track live EarlierParts mount count per sessionId so the plugin jump driver
    // knows whether an earlier-parts surface is mounted to answer `jumpEarlier`.
    noteEarlierMounted: (sessionId, mounted) => {
      if (!earlierMounted || typeof sessionId !== 'string' || sessionId === '') return
      const next = (earlierMounted.get(sessionId) ?? 0) + (mounted ? 1 : -1)
      if (next > 0) earlierMounted.set(sessionId, next)
      else earlierMounted.delete(sessionId)
    },
    dismissToast: token => ui.set(state => (state.toast && (token === undefined || state.toast.token === token) ? { ...state, toast: null } : state)),
    noteTurnTime: (sessionId, turn, key, time) => {
      if (sessionId === undefined || !Number.isFinite(turn) || !Number.isFinite(time)) return
      const update = turnClock.setBatched ?? turnClock.set
      update((state) => {
        const turns = state[sessionId] ?? {}
        const entry = turns[turn] ?? {}
        const next = key === 'first' && entry.first !== undefined ? Math.min(entry.first, time) : time
        if (entry[key] === next) return state
        return setTurnClock(state, sessionId, { ...turns, [turn]: { ...entry, [key]: next } })
      })
    },
    noteTurnPeer: (sessionId, turn, peerId) => {
      if (sessionId === undefined || !Number.isFinite(turn)) return
      const update = turnClock.setBatched ?? turnClock.set
      update((state) => {
        const turns = state[sessionId] ?? {}
        const entry = turns[turn] ?? {}
        if (entry.peer === peerId) return state
        return setTurnClock(state, sessionId, { ...turns, [turn]: { ...entry, peer: peerId } })
      })
    },
    noteLive: (sessionId, id, entry) => {
      if (sessionId === undefined) return
      live.set((state) => {
        const own = state[sessionId] ?? {}
        const prev = own[id]
        if (entry === null ? prev === undefined : prev !== undefined && JSON.stringify({ ...prev, at: 0 }) === JSON.stringify({ ...entry, at: 0 })) return state
        const next = { ...own }
        if (entry === null) delete next[id]
        else next[id] = { ...entry, at: prev?.at ?? Date.now() }
        return { ...state, [sessionId]: next }
      })
    },
    noteCards: (sessionId, callIds, delta) => {
      if (sessionId !== undefined) cards.set(state => countCards(state, sessionId, callIds, delta))
    },
    noteHeldCard: (sessionId, kind, requestId, delta) => {
      if (sessionId !== undefined) heldCards.set(state => countCards(state, sessionId, [heldCardKey(kind, requestId)], delta))
    },
    readQuestionDraft: (kind, id, subId) => questionDrafts?.readDraft(kind, id, subId) ?? '',
    noteQuestionDraft: (entry) => {
      if (!questionDrafts) return
      const chatId = entry.chatId ?? chatOfSession(roster?.getSnapshot?.(), entry.sessionId)?.id ?? null
      questionDrafts.noteDraft({ ...entry, chatId })
    },
    beginQuestionSettle: (kind, id, outcome) => questionDrafts?.beginSettle(kind, id, outcome),
    finishQuestionSettle: (kind, id, succeeded) => questionDrafts?.finishSettle(kind, id, succeeded),
    consumeRescuedDraft: (chatId, sessionId, taken) => questionDrafts?.consumeRescue(chatId, sessionId, taken),
    clearLive: sessionId => live.set((state) => {
      if (!state[sessionId]) return state
      const next = { ...state }
      delete next[sessionId]
      return next
    }),
  }
}

// Store-backed shared actions for unread marks, visits, reactions, sidebar prefs, and surface read.
export function createStoreActions({ store, clearPanelYieldOnToggle = false }) {
  return {
    surfaceMode: () => store.surface.getSnapshot().mode,
    setSidebarPref: pref => store.setSidebarPref(pref),
    setSidebarWidth: width => store.setSidebarWidth(width),
    toggleLeftHidden: () => store.toggleLeftHidden({ clearPanelYield: clearPanelYieldOnToggle }),
    setLeftDrawer: on => store.setLeftDrawer(on),
    setPanelYield: on => store.setPanelYield(on),
    markUnread: id => store.writeUnread(id, true),
    clearUnread: id => store.writeUnread(id, false),
    beginVisit: id => store.beginVisit(id),
    endVisit: id => store.endVisit(id),
    toggleReaction: (key, index, emoji, legacyKeys) => store.toggleReaction(key, index, emoji, legacyKeys),
    migrateReactions: (key, legacyKeys) => store.migrateReactions(key, legacyKeys),
  }
}

// Navigation sequence counter + shared retryOpening / recoverOpening / landOn orchestration.
export function createNavigationActions({
  call,
  after,
  pull,
  store,
  onRetry,
  onRecovered,
  onMissingAfterRecover,
  onLand,
  shouldAbortLand = null,
  canLandTarget = null,
  reportError,
}) {
  const { roster, partFor } = store
  let seq = 0
  const recovering = new Set()

  const bumpNavSeq = () => { seq += 1; return seq }
  const currentOfLast = (snap, last) => {
    if (!last) return undefined
    const bot = last.kind === 'room' ? undefined : snap.byId?.[last.botId ?? last.id]
    if (bot !== undefined) return currentPart(bot)
    const room = snap.roomsById?.[last.roomId ?? last.id]
    return room === undefined ? undefined : (room.sessionId ?? room.id)
  }

  return {
    bumpNavSeq,
    actions: {
      navSeq: () => seq,
      retryOpening: (target) => {
        if (!target) return
        onRetry(target)
      },
      recoverOpening: async (botId) => {
        if (!botId || recovering.has(botId)) return
        recovering.add(botId)
        const mySeq = ++seq
        try {
          await after(call('recover-session', { botId }))
          if (mySeq !== seq) return
          const bot = roster.getSnapshot().byId?.[botId]
          if (bot === undefined) {
            onMissingAfterRecover?.()
            return
          }
          onRecovered(currentPart(bot))
        } catch (error) {
          reportError?.(error, 'reopen-session')
        } finally {
          recovering.delete(botId)
        }
      },
      landOn: async (id, last, expectedSeq) => {
        if (expectedSeq !== undefined && expectedSeq !== seq) return
        const mySeq = ++seq
        if (!last && !shouldAbortLand) {
          const target = partFor(id)
          if (target && (!canLandTarget || canLandTarget(target, last))) onLand(target)
          return
        }
        let moved = currentOfLast(roster.getSnapshot(), last)
        if (last && (moved === undefined || moved === last.sessionId)) {
          await pull().catch(() => {})
          if (mySeq !== seq) return
          moved = currentOfLast(roster.getSnapshot(), last)
        }
        if (mySeq !== seq) return
        if (shouldAbortLand?.(last)) return
        const target = moved !== undefined && moved !== last?.sessionId ? moved : partFor(id)
        if (!target) return
        if (canLandTarget && !canLandTarget(target, last)) return
        onLand(target)
      },
    },
  }
}

// Canonical settings page ids recognized by `selectPanel` in standalone mode.
export const SETTINGS_PANEL_IDS = new Set([
  'overview', 'general', 'shortcuts',
  'models', 'bot-models',
  'bots', 'groups', 'schedules',
  'capabilities', 'secrets', 'external-access', 'usage',
])

// Shared action assembler: builds the complete shared-view action surface from
// team-core controllers plus narrow host callbacks, so neither adapter defines
// shared-view actions directly.
export function assembleTeamActions({
  call,
  after,
  store,
  foldWrites,
  panelFolded,
  nav,
  browserCtrl,
  earlierMounted,
  clearPanelYieldOnToggle = false,
  host = {},
  extra = {},
}) {
  const { roster, ui, live, cards, heldCards, turnClock, questionDrafts, partFor } = store
  const baseActions = teamActions({
    call,
    after,
    partFor,
    roster,
    ui,
    live,
    cards,
    heldCards,
    turnClock,
    panelFolded,
    questionDrafts,
    foldWrites,
    earlierMounted,
  })
  const storeActions = createStoreActions({ store, clearPanelYieldOnToggle })

  const actions = {}
  const sharedActions = {
    ...baseActions,
    ...storeActions,
    ...nav.actions,
    ...(browserCtrl?.actions ?? {}),

    closePanel: () => {
      baseActions.closePanel()
      host.afterClosePanel?.()
    },
    closeOverlay: () => {
      if (ui.getSnapshot().groupActivity) {
        actions.closeGroupActivity()
        return
      }
      const hadDialog = Boolean(ui.getSnapshot().newChat || ui.getSnapshot().exchange)
      baseActions.closeOverlay()
      if (!hadDialog) host.afterCloseOverlay?.()
    },
    toggleDetails: (id, force) => {
      baseActions.toggleDetails(id, force)
      host.afterToggleDetails?.()
    },

    openChanges: async (changes) => {
      if (changes === null || typeof changes !== 'object'
        || typeof changes.sessionId !== 'string'
        || !Number.isInteger(changes.seq)
        || (host.requireChangesTurn === true && !Number.isInteger(changes.turn))) return
      let available = false
      try { available = (await call('changes-check', { sessionId: changes.sessionId, seq: changes.seq })) === true } catch { available = false }
      if (!available) { actions.notice(t('These changes are no longer available')); return }
      await host.openChanges?.(changes, actions)
    },

    steerQueued: async (sessionId) => {
      if (!sessionId || typeof host.steerQueued !== 'function') return
      const tryBotBatch = async (ids) => {
        if (roster.getSnapshot().byId?.[sessionId] === undefined) return 'fallback'
        try {
          const result = await actions.steerQueueBatch(sessionId, ids)
          return result?.fallback === true ? 'fallback' : 'done'
        } catch (error) {
          return error?.code === 'bot/not-found' ? 'fallback' : 'failed'
        }
      }
      const reportSteerError = () => {
        actions.reportError(new Error(t('Couldn’t steer the queued messages. Try again.')), 'steer-queue')
      }
      await host.steerQueued(sessionId, { tryBotBatch, reportSteerError, actions })
    },

    isAgentSession: id => Boolean(host.isAgentSession?.(id)),
    openSession: (id, message) => {
      if (host.isAgentSession?.(id)) return actions.openAgentSession(id)
      nav.bumpNavSeq()
      const target = partFor(id)
      const fromInbox = ui.getSnapshot().inbox === true
      return host.openTeamSession?.({ id, target, fromInbox, message, actions })
    },
    openAgentSession: sessionId => host.openAgentSession?.(sessionId, { nav, actions }),
    setSurface: mode => host.setSurface?.(mode, { actions }),

    selectPanel: id => host.selectPanel?.(id, actions),
    toggleSidebar: () => (host.toggleSidebar ? host.toggleSidebar(actions) : actions.toggleLeftHidden()),
    setSidebarWide: next => (host.setSidebarWide ? host.setSidebarWide(next, actions) : actions.setSidebarPref(next ? 'open' : 'hidden')),

    canOpenFiles: () => Boolean(host.canOpenFiles?.()),
    openFiles: () => host.openFiles?.(actions),
    canOpenTerminal: () => Boolean(host.canOpenTerminal?.()),
    newTerminal: () => host.newTerminal?.(actions),
    watchAgentTerminals: sessionId => host.watchAgentTerminals?.(sessionId, actions) ?? (() => {}),

    canReferenceChat: () => Boolean(host.canReferenceChat?.()),
    referenceChat: (sessionId, arg) => host.referenceChat?.(sessionId, arg),

    speech: () => host.speech?.(),
    voiceSetup: providerId => host.voiceSetup?.(providerId) ?? null,
    closingReply: (sessionId, turn) => host.closingReply?.(sessionId, turn),
    turnFacts: sessionId => host.turnFacts?.(sessionId),
    watchTurns: (sessionId, listener) => host.watchTurns?.(sessionId, listener) ?? (() => {}),

    draftFiles: ids => host.drafts?.draftFiles?.(ids) ?? [],
    restoreDraftFiles: (sessionId, files) => host.drafts?.restoreDraftFiles?.(sessionId, files) ?? [],
    releaseDraftFiles: ids => host.drafts?.releaseDraftFiles?.(ids),

    signInEntry: () => host.account?.signInEntry?.() ?? null,
    canSignIn: () => Boolean(host.account?.canSignIn?.()),
    accountT: () => host.account?.accountT?.() ?? (key => key),

    holdSettingsLook: () => (host.holdSettingsLook ? host.holdSettingsLook() : () => {}),
  }

  for (const key of Object.keys(extra)) {
    if (Object.hasOwn(sharedActions, key)) {
      throw new Error(`assembleTeamActions: extra action "${key}" collides with a shared action`)
    }
  }
  return Object.assign(actions, sharedActions, extra)
}
