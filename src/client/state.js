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
    avatarId: defaultAvatarForBot(bot, index),
    ink: defaultInkForBot(bot, index),
    needsYouCount: Number(bot.needsYouCount ?? 0),
    currentSessionId: bot.currentSessionId ?? null,
    pastSessionIds: Array.isArray(bot.pastSessionIds) ? [...bot.pastSessionIds] : [],
    segmentEpoch: Number(bot.segmentEpoch ?? 1),
    contextRatio: Number(bot.contextRatio ?? (isMain ? 0.24 : 0.38)),
  }
}

// Keep UI messages unresolved so existing tasks, notices and snapshots follow DSH.
export function message(key, params) {
  return { key, params }
}

function buildSeedBoard(bots) {
  const boardByBot = {}
  const memoryByBot = {}
  const wikiByBot = {}
  const patrolByBot = {}

  for (const bot of bots) {
    boardByBot[bot.id] = [
      {
        id: `${bot.id}-t1`,
        title: message('organizeContext', { botId: bot.id }),
        owner: 'bot',
        done: true,
        needsYou: false,
        tag: message('completed'),
      },
      {
        id: `${bot.id}-t2`,
        title: bot.needsYouCount > 0 ? message('confirmParams') : message('observe'),
        owner: bot.needsYouCount > 0 ? 'human' : 'bot',
        done: false,
        needsYou: bot.needsYouCount > 0,
        tag: bot.needsYouCount > 0 ? message('needsYou') : message('progress'),
      },
    ]

    memoryByBot[bot.id] = [
      {
        id: `${bot.id}-m1`,
        kind: 'pinned',
        title: message('boundaries'),
        summary: message('rules'),
        updatedAt: message('today'),
      },
      {
        id: `${bot.id}-m2`,
        kind: 'core',
        title: message('preferences'),
        summary: message('preferenceText'),
        updatedAt: message('yesterday'),
      },
      {
        id: `${bot.id}-m3`,
        kind: 'archive',
        title: message('summary'),
        summary: message('scan'),
        updatedAt: message('twoDays'),
      },
    ]

    wikiByBot[bot.id] = [
      {
        id: `${bot.id}-w1`,
        topic: message('notes', { botId: bot.id }),
        summary: message('wikiText'),
        entries: 4,
      },
    ]

    patrolByBot[bot.id] = bot.id === 'repo-watcher'
      ? [
          {
            id: `${bot.id}-p1`,
            title: message('found'),
            severity: 'info',
            summary: message('suggestTests'),
            frozenProposal: {
              id: `freeze-${bot.id}-1`,
              title: message('threshold'),
              params: { patrolIntervalSec: 900, silentMode: true, autoArchiveDays: 7 },
              status: 'pending',
            },
          },
        ]
      : [
          {
            id: `${bot.id}-p1`,
            title: message('healthy'),
            severity: 'ok',
            summary: message('stable'),
          },
        ]
  }
  return { boardByBot, memoryByBot, wikiByBot, patrolByBot }
}

const INITIAL_RAW_BOTS = [
  { id: 'main-bot', isMain: true, avatarId: 'pebble', ink: 'teal', needsYouCount: 0, segmentEpoch: 1, contextRatio: 0.22 },
  { id: 'research-bot', avatarId: 'sprout', ink: 'moss', needsYouCount: 1, segmentEpoch: 1, contextRatio: 0.42 },
  { id: 'writer-bot', avatarId: 'cloud', ink: 'violet', needsYouCount: 0, segmentEpoch: 1, contextRatio: 0.18 },
  { id: 'repo-watcher', avatarId: 'radar', ink: 'slate', needsYouCount: 1, segmentEpoch: 1, contextRatio: 0.31 },
]

export function createBotsStore(t = key => key) {
  const initialBots = INITIAL_RAW_BOTS.map((bot, index) => normalizeBotRecord({ ...bot, name: message(`${bot.id}.name`), role: message(`${bot.id}.role`) }, index))
  const seeds = buildSeedBoard(initialBots)
  const storedMode = safeStorageGet(MODE_STORAGE_KEY, 'agent')
  const storedMotion = safeStorageGet(MOTION_STORAGE_KEY, 'expressive')

  let state = {
    surfaceMode: storedMode === 'bot' ? 'bot' : 'agent',
    motionTier: ['off', 'subtle', 'expressive'].includes(storedMotion) ? storedMotion : 'expressive',
    bots: initialBots,
    selectedBotId: initialBots[0].id,
    activeDrawerTab: 'board', // 'board' | 'memory' | 'wiki' | 'patrol'
    inboxFilter: 'all', // 'all' | 'needs-you' | 'system'
    memoryQuery: '',
    dialog: null, // { type: 'new-bot' | 'new-task' | 'approval' | 'memory' | 'rollback' | 'search' | 'diagnostics', data?: any }
    boardByBot: seeds.boardByBot,
    memoryByBot: seeds.memoryByBot,
    wikiByBot: seeds.wikiByBot,
    patrolByBot: seeds.patrolByBot,
    cowSnapshotsByBot: {},
    probeReport: null,
    syncing: false,
    error: null,
    lastNotice: null,
  }

  const listeners = new Set()
  const notify = () => {
    for (const fn of [...listeners]) fn()
  }

  const setState = (patch) => {
    state = typeof patch === 'function' ? patch(state) : { ...state, ...patch }
    notify()
  }

  const ensureBotCollections = (bots, curState) => {
    const boardByBot = { ...curState.boardByBot }
    const memoryByBot = { ...curState.memoryByBot }
    const wikiByBot = { ...curState.wikiByBot }
    const patrolByBot = { ...curState.patrolByBot }
    const freshSeeds = buildSeedBoard(bots)
    for (const b of bots) {
      if (!boardByBot[b.id]) boardByBot[b.id] = freshSeeds.boardByBot[b.id]
      if (!memoryByBot[b.id]) memoryByBot[b.id] = freshSeeds.memoryByBot[b.id]
      if (!wikiByBot[b.id]) wikiByBot[b.id] = freshSeeds.wikiByBot[b.id]
      if (!patrolByBot[b.id]) patrolByBot[b.id] = freshSeeds.patrolByBot[b.id]
    }
    return { boardByBot, memoryByBot, wikiByBot, patrolByBot }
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
    setOpeningBot(openingBotId) {
      setState({ openingBotId })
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
      setState({ dialog: { type, data } })
    },
    closeDialog() {
      setState({ dialog: null })
    },
    clearNotice() {
      setState({ lastNotice: null })
    },
    findBotBySessionId(sessionId) {
      if (!sessionId) return null
      return state.bots.find(
        (b) => b.currentSessionId === sessionId || b.pastSessionIds.includes(sessionId),
      ) || null
    },
    applyStatusPayload(payload) {
      if (!payload || !Array.isArray(payload.bots)) return
      // The probe roster does not own native conversation bindings.
      const normalized = payload.bots.map(normalizeBotRecord).map(bot => {
        const local = state.bots.find(b => b.id === bot.id)
        return { ...bot, currentSessionId: local?.currentSessionId ?? null, pastSessionIds: local?.pastSessionIds ?? [] }
      })
      const collections = ensureBotCollections(normalized, state)
      const selectedExists = normalized.some((b) => b.id === state.selectedBotId)
      setState({
        bots: normalized,
        selectedBotId: selectedExists ? state.selectedBotId : normalized[0]?.id ?? null,
        probeReport: payload,
        error: null,
        ...collections,
      })
    },
    async refreshStatus(fetchImpl = globalThis.fetch) {
      if (typeof fetchImpl !== 'function') return null
      setState({ syncing: true, error: null })
      try {
        const res = await fetchImpl('/api/dk-dsh-bots/probe/status')
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const payload = await res.json()
        this.applyStatusPayload(payload)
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
      const bots = [...state.bots, nextBot]
      const collections = ensureBotCollections(bots, state)
      setState({ bots, selectedBotId: nextBot.id, lastNotice: message('created', { name: nextBot.name }), dialog: null, ...collections })
      return nextBot
    },
    sessionOpened(botId, sessionId) {
      const bots = state.bots.map(bot => {
        if (bot.id !== botId || bot.currentSessionId === sessionId) return bot
        const pastSessionIds = bot.currentSessionId ? [...bot.pastSessionIds, bot.currentSessionId] : bot.pastSessionIds
        return { ...bot, currentSessionId: sessionId, pastSessionIds }
      })
      setState({ bots, selectedBotId: botId, lastNotice: null })
    },
    sessionFailed(error) {
      setState({ lastNotice: message('failed', { reason: error?.uiKey || 'retry' }) })
    },
    async handoffBot(botId, query = 'F20', fetchImpl = globalThis.fetch) {
      const targetId = botId || state.selectedBotId
      // Take CoW rollback snapshot before advancing segment
      const bot = state.bots.find((b) => b.id === targetId)
      const prevBoard = state.boardByBot[targetId] || []
      const snapshot = {
        id: `cow-${Date.now().toString(36)}`,
        createdAt: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
        epoch: bot?.segmentEpoch ?? 1,
        board: prevBoard.map((i) => ({ ...i })),
      }

      if (typeof fetchImpl === 'function') {
        try {
          const res = await fetchImpl('/api/dk-dsh-bots/probe/handoff', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ botId: targetId, fromSessionId: bot?.currentSessionId, query }),
          })
          if (res.ok) {
            const data = await res.json()
            if (data.status) this.applyStatusPayload(data.status)
            setState((s) => ({
              ...s,
              cowSnapshotsByBot: { ...s.cowSnapshotsByBot, [targetId]: snapshot },
            }))
            return data
          }
          throw new Error(`HTTP ${res.status}`)
        } catch (error) {
          setState({ lastNotice: message('handoffFailed') })
          return null
        }
      }
      setState({ lastNotice: message('noHandoff') })
      return null
    },
    addBoardTask(botId, { title, owner = 'human', needsYou = false }) {
      const text = (title || '').trim()
      if (!text) return
      const item = {
        id: `task-${Date.now().toString(36)}`,
        title: text,
        owner,
        done: false,
        needsYou: Boolean(needsYou),
        tag: needsYou ? message('needsYou') : owner === 'human' ? message('todo') : message('shared'),
      }
      const list = state.boardByBot[botId] || []
      const bots = state.bots.map((b) =>
        b.id === botId && needsYou ? { ...b, needsYouCount: b.needsYouCount + 1 } : b,
      )
      setState({
        bots,
        boardByBot: { ...state.boardByBot, [botId]: [item, ...list] },
        dialog: null,
        lastNotice: message('added'),
      })
    },
    toggleBoardTask(botId, taskId) {
      const list = state.boardByBot[botId] || []
      let delta = 0
      const nextList = list.map((item) => {
        if (item.id !== taskId) return item
        const nextDone = !item.done
        if (item.needsYou) delta = nextDone ? -1 : 1
        return { ...item, done: nextDone, tag: nextDone ? message('completed') : item.needsYou ? message('needsYou') : message('progress') }
      })
      const bots = state.bots.map((b) =>
        b.id === botId ? { ...b, needsYouCount: Math.max(0, b.needsYouCount + delta) } : b,
      )
      setState({
        bots,
        boardByBot: { ...state.boardByBot, [botId]: nextList },
      })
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
      const bots = state.bots.map((b) =>
        b.id === botId ? { ...b, needsYouCount: Math.max(0, b.needsYouCount - 1) } : b,
      )
      setState({
        bots,
        patrolByBot: { ...state.patrolByBot, [botId]: nextPatrol },
        dialog: null,
        lastNotice: decision === 'approved' ? message('applied') : message('declined'),
      })
    },
    rollbackCowSnapshot(botId) {
      const snap = state.cowSnapshotsByBot[botId]
      if (!snap) return
      const nextSnaps = { ...state.cowSnapshotsByBot }
      delete nextSnaps[botId]
      setState({
        boardByBot: { ...state.boardByBot, [botId]: snap.board },
        cowSnapshotsByBot: nextSnaps,
        dialog: null,
        lastNotice: message('restored', { epoch: snap.epoch, time: snap.createdAt }),
      })
    },
    triggerAutoDream(botId) {
      const current = state.wikiByBot[botId] || []
      const nextEntry = {
        id: `wiki-dream-${Date.now().toString(36)}`,
        topic: message('dream'),
        summary: message('dreamText'),
        entries: 1,
      }
      setState({
        wikiByBot: { ...state.wikiByBot, [botId]: [nextEntry, ...current] },
        lastNotice: message('dreamDone'),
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
  const tasks = snapshot.boardByBot?.[bot.id] || []
  if (tasks.some((t) => !t.done && t.owner === 'bot')) return 'working'
  if (snapshot.selectedBotId === bot.id) return 'listening'
  return 'idle'
}
