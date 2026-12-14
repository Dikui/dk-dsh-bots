// Reactive store for surface mode, Bot roster, board tasks, frozen approvals, FTS5 memory search, and dialogs.

export const MODE_STORAGE_KEY = 'dk-dsh-bots:mode'
export const MOTION_STORAGE_KEY = 'dk-dsh-bots:motion'
export const PANEL_INBOX_KEY = 'dk-dsh-bots-inbox'
export const RIGHT_TAB_KIND = 'dk-dsh-bots-details'

function safeStorageGet(key, fallback) {
  try {
    const val = globalThis.localStorage?.getItem?.(key)
    return val ?? fallback
  } catch {
    return fallback
  }
}

function safeStorageSet(key, value) {
  try {
    globalThis.localStorage?.setItem?.(key, value)
  } catch {
    // Ignore storage quota / headless privacy blocks
  }
}

function defaultAvatarForBot(bot, index) {
  if (bot.avatarId) return bot.avatarId
  if (bot.id === 'main-bot') return 'pebble'
  if (bot.id === 'research-bot') return 'sprout'
  if (bot.id === 'writer-bot') return 'cloud'
  if (bot.id === 'repo-watcher') return 'radar'
  const cycle = ['pebble', 'sprout', 'cloud', 'radar', 'lantern', 'acorn']
  return cycle[index % cycle.length]
}

function defaultInkForBot(bot, index) {
  if (bot.ink) return bot.ink
  if (bot.id === 'main-bot') return 'teal'
  if (bot.id === 'research-bot') return 'moss'
  if (bot.id === 'writer-bot') return 'violet'
  if (bot.id === 'repo-watcher') return 'slate'
  const cycle = ['teal', 'moss', 'violet', 'slate', 'amber', 'coral']
  return cycle[index % cycle.length]
}

function normalizeBotRecord(bot, index) {
  const isMain = bot.id === 'main-bot' || index === 0
  return {
    id: bot.id,
    name: bot.name || bot.id,
    role: bot.role || message('desktop'),
    isMain: Boolean(bot.isMain ?? isMain),
    pinned: !!bot.pinned, hidden: !!bot.hidden, muted: !!bot.muted, unread: !!bot.unread,
    section: bot.section || '', private: !!bot.private,
    avatarId: defaultAvatarForBot(bot, index),
    ink: defaultInkForBot(bot, index),
    needsYouCount: 0,
  }
}

// Keep UI messages unresolved so existing tasks, notices and snapshots follow DSH.
export function message(key, params) {
  return { key, params }
}

const INITIAL_RAW_BOTS = [
  { id: 'main-bot', isMain: true, avatarId: 'pebble', ink: 'teal' },
  { id: 'research-bot', avatarId: 'sprout', ink: 'moss' },
  { id: 'writer-bot', avatarId: 'cloud', ink: 'violet' },
  { id: 'repo-watcher', avatarId: 'radar', ink: 'slate' },
]

export function createBotsStore(t = key => key) {
  const initialBots = INITIAL_RAW_BOTS.map((bot, index) => normalizeBotRecord({ ...bot, name: message(`${bot.id}.name`), role: message(`${bot.id}.role`) }, index))
  let boardRevision = 0
  let polling = false
  const storedMode = safeStorageGet(MODE_STORAGE_KEY, 'agent')
  const storedMotion = safeStorageGet(MOTION_STORAGE_KEY, 'expressive')

  let state = {
    surfaceMode: storedMode === 'bot' ? 'bot' : 'agent',
    motionTier: ['off', 'subtle', 'expressive'].includes(storedMotion) ? storedMotion : 'expressive',
    bots: initialBots,
    chats: {}, panel: null, collapsed: globalThis.innerWidth < 720,
    selectedBotId: initialBots[0].id,
    activeDrawerTab: 'board', // 'board' | 'memory' | 'wiki' | 'patrol'
    inboxFilter: 'all', // 'all' | 'needs-you' | 'system'
    memoryQuery: '',
    dialog: null, // { type: 'new-bot' | 'new-task' | 'approval' | 'memory' | 'rollback' | 'search' | 'diagnostics', data?: any }
    tasks: [], boardBusy: false, boardError: false,
    memoryByBot: {}, wikiByBot: {}, patrolByBot: {},
    probeReport: null,
    syncing: false,
    error: null,
    lastNotice: null,
  }

  const listeners = new Set()
  const deleted = new Set()
  const offline = new Set()
  let rosterRevision = 0
  const notify = () => {
    for (const fn of [...listeners]) fn()
  }

  const setState = (patch) => {
    state = typeof patch === 'function' ? patch(state) : { ...state, ...patch }
    if (patch.tasks || patch.bots || patch.patrolByBot) {
      const counts = new Map()
      for (const task of state.tasks) {
        if (task.status === 'review') counts.set(task.assignee, (counts.get(task.assignee) || 0) + 1)
      }
      state.bots = state.bots.map(bot => ({ ...bot, needsYouCount: (counts.get(bot.id) || 0) +
        (state.patrolByBot[bot.id] || []).filter(p => p.frozenProposal?.status === 'pending').length }))
    }
    notify()
  }

  return {
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    getSnapshot() {
      return state
    },
    refreshLabels() {
      setState({})
    },
    setPanel(panel) { setState({ panel }) },
    toggleSidebar() { setState({ collapsed: !state.collapsed }) },
    draft(botId, draft) {
      const chat = state.chats[botId]
      if (!chat?.threadId || chat.busy) return
      setState({ chats: { ...state.chats, [botId]: { ...chat, draft } } })
    },
    async chat(botId, action = 'load', target) {
      const previous = state.chats[botId] || { messages: [], threads: [], draft: '' }
      if (previous.busy || !state.bots.some(b => b.id === botId)) return
      const text = action === 'send' ? previous.draft.trim() : undefined
      if (action === 'send' && (!text || !previous.threadId)) return
      const threadId = action === 'send' ? previous.threadId : target
      const update = value => setState({ chats: { ...state.chats, [botId]: value } })
      const pending = { ...previous, busy: action, failed: false }
      update(pending)
      try {
        const res = await fetch('/api/dk-dsh-bots/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ botId, action, threadId, text }),
        })
        if (!res.ok) throw new Error('Bot chat unavailable')
        const data = await res.json()
        if (!data.threadId || (threadId && data.threadId !== threadId) ||
            !Array.isArray(data.messages) || !Array.isArray(data.threads)) throw new Error('Invalid thread')
        if (state.chats[botId] !== pending) return
        const drafts = { ...previous.drafts }
        if (previous.threadId) drafts[previous.threadId] = text ? '' : previous.draft
        update({ threadId: data.threadId, messages: data.messages, threads: data.threads,
          drafts, draft: drafts[data.threadId] || '' })
      } catch {
        if (state.chats[botId] === pending) update({ ...previous, failed: true })
      }
    },
    setSurfaceMode(mode) {
      const next = mode === 'bot' ? 'bot' : 'agent'
      safeStorageSet(MODE_STORAGE_KEY, next)
      if (state.surfaceMode !== next) setState({ surfaceMode: next })
    },
    setMotionTier(tier) {
      const next = ['off', 'subtle', 'expressive'].includes(tier) ? tier : 'expressive'
      safeStorageSet(MOTION_STORAGE_KEY, next)
      setState({ motionTier: next })
    },
    selectBot(botId) {
      if (state.bots.some((b) => b.id === botId)) {
        setState({ selectedBotId: botId })
      }
    },
    setActiveDrawerTab(tab) {
      setState({ activeDrawerTab: tab })
    },
    setInboxFilter(filter) {
      setState({ inboxFilter: filter })
    },
    setMemoryQuery(q) {
      setState({ memoryQuery: q })
    },
    openDialog(type, data = null) {
      setState({ boardWriteError: false, dialog: { type, data }, deleteError: false, menuError: null, menuNotice: null })
    },
    closeDialog() {
      if (state.menuBusy || state.deleting) return
      setState({ dialog: null })
    },
    async menuAction(run, successKey) {
      if (state.menuBusy) return
      setState({ menuBusy: true, menuError: null })
      try {
        await run()
        setState({ menuBusy: false, dialog: null, menuNotice: successKey ? t(successKey) : null })
      } catch (err) {
        const key = { NO_SESSION: 'menuNoSession', EMPTY: 'menuEmpty', COPY_FAILED: 'menuCopyFailed' }[err.code]
        setState({ menuBusy: false, menuError: t(key || 'menuFailed') })
      }
    },
    async updateBot(botId, action, fields, fetchImpl = globalThis.fetch) {
      const res = await fetchImpl('/api/dk-dsh-bots/probe/update-bot', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...fields, botId, action }),
      })
      const result = await res.json()
      if (!res.ok || !result.ok || !result.status?.bots || !result.bot?.id) throw new Error('Update failed')
      this.applyStatusPayload(result.status)
      if (action === 'duplicate') setState({ selectedBotId: result.bot.id, panel: null })
      return result.bot
    },
    dismissMenuNotice() { setState({ menuNotice: null }) },
    clearNotice() {
      setState({ lastNotice: null })
    },
    applyStatusPayload(payload) {
      if (!payload || !Array.isArray(payload.bots)) return
      rosterRevision++
      const normalized = payload.bots.filter(b => !deleted.has(b.id)).map(normalizeBotRecord)
      normalized.push(...state.bots.filter(b => offline.has(b.id)))
      const selectedExists = normalized.some((b) => b.id === state.selectedBotId && !b.hidden)
      setState({
        bots: normalized,
        selectedBotId: selectedExists ? state.selectedBotId : normalized[0]?.id ?? null,
        probeReport: payload,
        error: null,
      })
    },
    async refreshStatus(fetchImpl = globalThis.fetch) {
      if (typeof fetchImpl !== 'function') return null
      const revision = rosterRevision
      setState({ syncing: true, error: null })
      try {
        const res = await fetchImpl('/api/dk-dsh-bots/probe/status')
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const payload = await res.json()
        if (revision === rosterRevision) this.applyStatusPayload(payload)
        setState({ syncing: false })
        return payload
      } catch (err) {
        setState({ syncing: false, error: message('syncFailed') })
        return null
      }
    },
    async createBot({ name, role, avatarId, ink }, fetchImpl = globalThis.fetch) {
      const trimmed = (name || '').trim() || t('newAssistant')
      const localId = `${trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'bot'}-${Date.now().toString(36)}`
      if (typeof fetchImpl === 'function') {
        try {
          const res = await fetchImpl('/api/dk-dsh-bots/probe/create-bot', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: trimmed, role, avatarId, ink }),
          })
          if (res.ok) {
            const data = await res.json()
            if (data.status) this.applyStatusPayload(data.status)
            if (data.bot?.id) setState({ selectedBotId: data.bot.id, lastNotice: message('created', { name: data.bot.name }), dialog: null })
            return data.bot
          }
        } catch {
          // Fall back cleanly to local update if offline/test mode
        }
      }
      const nextBot = normalizeBotRecord({ id: localId, name: trimmed, role, avatarId, ink, isMain: false }, state.bots.length)
      offline.add(localId)
      const bots = [...state.bots, nextBot]
      setState({ bots, selectedBotId: nextBot.id, lastNotice: message('created', { name: nextBot.name }), dialog: null })
      return nextBot
    },
    async deleteBot(botId, fetchImpl = globalThis.fetch) {
      const bot = state.bots.find(b => b.id === botId)
      if (!bot || bot.isMain || state.deleting) return false
      setState({ deleting: true, deleteError: false })
      try {
        if (!offline.has(botId)) {
          const res = await fetchImpl('/api/dk-dsh-bots/probe/delete-bot', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ botId }),
          })
          const result = await res.json()
          if (!res.ok || !result.ok || result.botId !== botId) throw new Error('Delete failed')
        }
        offline.delete(botId)
        deleted.add(botId)
        const bots = state.bots.filter(b => b.id !== botId)
        const patch = {}
        for (const key of ['chats', 'memoryByBot', 'wikiByBot', 'patrolByBot']) {
          patch[key] = { ...state[key] }
          delete patch[key][botId]
        }
        setState({ ...patch, bots, deleting: false, dialog: null, lastNotice: null,
          selectedBotId: state.selectedBotId === botId ? bots[0].id : state.selectedBotId })
        return true
      } catch {
        setState({ deleting: false, deleteError: true })
        return false
      }
    },
    async board(action = 'list', fields = {}, fetchImpl = globalThis.fetch) {
      const read = action === 'list'
      if (state.boardBusy || (read && polling)) return false
      const revision = ++boardRevision
      if (read) polling = true
      else setState({ boardBusy: true, boardWriteError: false })
      try {
        const res = await fetchImpl('/api/dk-dsh-bots/board', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...fields, action }),
        })
        const data = await res.json()
        if (!res.ok || !Array.isArray(data.tasks)) throw new Error('Invalid board response')
        if (revision !== boardRevision) return false
        if (!read || state.boardError || JSON.stringify(data.tasks) !== JSON.stringify(state.tasks)) {
          setState({ tasks: data.tasks, boardError: false, ...(!read && { boardWriteError: false }) })
        }
        return true
      } catch {
        if (revision === boardRevision) setState(read ? { boardError: true } : { boardWriteError: true })
        return false
      } finally {
        if (read) polling = false
        else setState({ boardBusy: false })
      }
    },
    resolveFrozenApproval(botId, proposalId, decision) {
      const list = state.patrolByBot[botId] || []
      const nextPatrol = list.map((p) => {
        if (p.frozenProposal?.id !== proposalId) return p
        return {
          ...p,
          frozenProposal: {
            ...p.frozenProposal,
            status: decision === 'approved' ? 'approved' : 'rejected',
          },
        }
      })
      setState({
        patrolByBot: { ...state.patrolByBot, [botId]: nextPatrol },
        dialog: null,
        lastNotice: decision === 'approved' ? message('applied') : message('declined'),
      })
    },
  }
}

export function deriveBotAvatarState(bot, snapshot) {
  if (!bot) return 'idle'
  if (bot.needsYouCount > 0) return 'waiting'
  const patrols = snapshot.patrolByBot?.[bot.id] || []
  if (patrols.some((p) => p.frozenProposal?.status === 'pending')) return 'waiting'
  if (patrols.some((p) => p.severity === 'error')) return 'error'
  if (snapshot.tasks?.some(task => task.assignee === bot.id && task.status === 'running')) return 'working'
  if (snapshot.selectedBotId === bot.id) return 'listening'
  return 'idle'
}
