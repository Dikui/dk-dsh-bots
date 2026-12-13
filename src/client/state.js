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
    role: bot.role || '桌面协作助手',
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

function buildSeedBoard(bots) {
  const boardByBot = {}
  const memoryByBot = {}
  const wikiByBot = {}
  const patrolByBot = {}

  for (const bot of bots) {
    boardByBot[bot.id] = [
      {
        id: `${bot.id}-t1`,
        title: `整理 ${bot.name} 当前工作区核心上下文`,
        owner: 'bot',
        done: true,
        needsYou: false,
        tag: '已完成',
      },
      {
        id: `${bot.id}-t2`,
        title: bot.needsYouCount > 0 ? '确认新会话段参数与写入边界' : '保持增量观察并汇总进展',
        owner: bot.needsYouCount > 0 ? 'human' : 'bot',
        done: false,
        needsYou: bot.needsYouCount > 0,
        tag: bot.needsYouCount > 0 ? '需要你' : '进行中',
      },
    ]

    memoryByBot[bot.id] = [
      {
        id: `${bot.id}-m1`,
        kind: 'pinned',
        title: '边界纪律',
        summary: '涉及外部变更、分支切换与参数覆写前先发起确认。',
        updatedAt: '今天',
      },
      {
        id: `${bot.id}-m2`,
        kind: 'core',
        title: '协作偏好',
        summary: '结论先行，代码改动需带最小可验证测试与文件链接。',
        updatedAt: '昨天',
      },
      {
        id: `${bot.id}-m3`,
        kind: 'archive',
        title: '上一轮会话摘要（CoW 快照已留存）',
        summary: '已完成插件目录扫描，保留关键结构索引以支持换段无损召回。',
        updatedAt: '2 天前',
      },
    ]

    wikiByBot[bot.id] = [
      {
        id: `${bot.id}-w1`,
        topic: `${bot.name} 领域主题笔记`,
        summary: '自动 Dream 整理自近 3 段会话与仓库关键文件，支持 trigram 检索。',
        entries: 4,
      },
    ]

    patrolByBot[bot.id] = bot.id === 'repo-watcher'
      ? [
          {
            id: `${bot.id}-p1`,
            title: '检测到未归档的设计草稿与测试扩展点',
            severity: 'info',
            summary: '只读巡检建议为关键客户端插槽补充回归断言，附参数冻存建议。',
            frozenProposal: {
              id: `freeze-${bot.id}-1`,
              title: '调整后台巡检静默阈值并记录主题标签',
              params: { patrolIntervalSec: 900, silentMode: true, autoArchiveDays: 7 },
              status: 'pending',
            },
          },
        ]
      : [
          {
            id: `${bot.id}-p1`,
            title: '日常只读健康巡检正常',
            severity: 'ok',
            summary: '近期会话流与工作区依赖状态稳定，无需干预。',
          },
        ]
  }
  return { boardByBot, memoryByBot, wikiByBot, patrolByBot }
}

const INITIAL_RAW_BOTS = [
  { id: 'main-bot', name: 'Main Bot', role: '全局统筹与日常对话助手', isMain: true, avatarId: 'pebble', ink: 'teal', needsYouCount: 0, segmentEpoch: 1, contextRatio: 0.22 },
  { id: 'research-bot', name: 'Research Bot', role: 'Deep research & codebase review', avatarId: 'sprout', ink: 'moss', needsYouCount: 1, segmentEpoch: 1, contextRatio: 0.42 },
  { id: 'writer-bot', name: 'Writer Bot', role: 'Notes & synthesis', avatarId: 'cloud', ink: 'violet', needsYouCount: 0, segmentEpoch: 1, contextRatio: 0.18 },
  { id: 'repo-watcher', name: 'Repo Watcher', role: '代码仓只读巡检与提醒', avatarId: 'radar', ink: 'slate', needsYouCount: 1, segmentEpoch: 1, contextRatio: 0.31 },
]

export function createBotsStore() {
  const initialBots = INITIAL_RAW_BOTS.map(normalizeBotRecord)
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
      const normalized = payload.bots.map(normalizeBotRecord)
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
        setState({ syncing: false, error: err?.message || '同步状态失败' })
        return null
      }
    },
    async createBot({ name, role, avatarId, ink }, fetchImpl = globalThis.fetch) {
      const trimmed = (name || '').trim() || '新协作助手'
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
            if (data.bot?.id) setState({ selectedBotId: data.bot.id, lastNotice: `已创建助手 ${data.bot.name}`, dialog: null })
            return data.bot
          }
        } catch {
          // Fall back cleanly to local update if offline/test mode
        }
      }
      const nextBot = normalizeBotRecord({ id: localId, name: trimmed, role, avatarId, ink, isMain: false }, state.bots.length)
      const bots = [...state.bots, nextBot]
      const collections = ensureBotCollections(bots, state)
      setState({ bots, selectedBotId: nextBot.id, lastNotice: `已创建助手 ${nextBot.name}`, dialog: null, ...collections })
      return nextBot
    },
    async createBotSession(botId, fetchImpl = globalThis.fetch) {
      const targetId = botId || state.selectedBotId
      if (typeof fetchImpl === 'function') {
        try {
          const res = await fetchImpl('/api/dk-dsh-bots/probe/create-bot-session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ botId: targetId }),
          })
          if (res.ok) {
            const data = await res.json()
            if (data.status) this.applyStatusPayload(data.status)
            setState({ selectedBotId: targetId, lastNotice: '已开启新对话会话' })
            return data
          }
        } catch {
          // Fallback in local/test environments
        }
      }
      const sid = `sess-${targetId}-${Date.now().toString(36)}`
      const bots = state.bots.map((b) =>
        b.id === targetId
          ? {
              ...b,
              pastSessionIds: b.currentSessionId ? [...b.pastSessionIds, b.currentSessionId] : b.pastSessionIds,
              currentSessionId: sid,
            }
          : b,
      )
      setState({ bots, selectedBotId: targetId, lastNotice: '已开启新对话会话' })
      return { botId: targetId, sessionId: sid }
    },
    async handoffBot(botId, query = 'F20', fetchImpl = globalThis.fetch) {
      const targetId = botId || state.selectedBotId
      // Take CoW rollback snapshot before advancing segment
      const bot = state.bots.find((b) => b.id === targetId)
      const prevBoard = state.boardByBot[targetId] || []
      const snapshot = {
        id: `cow-${Date.now().toString(36)}`,
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        epoch: bot?.segmentEpoch ?? 1,
        board: prevBoard.map((i) => ({ ...i })),
      }

      if (typeof fetchImpl === 'function') {
        try {
          const res = await fetchImpl('/api/dk-dsh-bots/probe/handoff', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ botId: targetId, query }),
          })
          if (res.ok) {
            const data = await res.json()
            if (data.status) this.applyStatusPayload(data.status)
            setState((s) => ({
              ...s,
              cowSnapshotsByBot: { ...s.cowSnapshotsByBot, [targetId]: snapshot },
              lastNotice: '已完成换段交接并召回关联记忆',
            }))
            return data
          }
        } catch {
          // Fallback
        }
      }
      const nextSid = `sess-${targetId}-ep${(bot?.segmentEpoch ?? 1) + 1}`
      const bots = state.bots.map((b) =>
        b.id === targetId
          ? {
              ...b,
              pastSessionIds: b.currentSessionId ? [...b.pastSessionIds, b.currentSessionId] : b.pastSessionIds,
              currentSessionId: nextSid,
              segmentEpoch: b.segmentEpoch + 1,
              contextRatio: 0.14,
            }
          : b,
      )
      setState({
        bots,
        cowSnapshotsByBot: { ...state.cowSnapshotsByBot, [targetId]: snapshot },
        lastNotice: '已完成换段交接，历史保留至记忆库',
      })
      return { newSessionId: nextSid }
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
        tag: needsYou ? '需要你' : owner === 'human' ? '待办' : '协同任务',
      }
      const list = state.boardByBot[botId] || []
      const bots = state.bots.map((b) =>
        b.id === botId && needsYou ? { ...b, needsYouCount: b.needsYouCount + 1 } : b,
      )
      setState({
        bots,
        boardByBot: { ...state.boardByBot, [botId]: [item, ...list] },
        dialog: null,
        lastNotice: '已添加至双向看板',
      })
    },
    toggleBoardTask(botId, taskId) {
      const list = state.boardByBot[botId] || []
      let delta = 0
      const nextList = list.map((item) => {
        if (item.id !== taskId) return item
        const nextDone = !item.done
        if (item.needsYou) delta = nextDone ? -1 : 1
        return { ...item, done: nextDone, tag: nextDone ? '已完成' : item.needsYou ? '需要你' : '进行中' }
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
        lastNotice: decision === 'approved' ? '已批准冻存参数并应用' : '已拒绝该参数调整建议',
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
        lastNotice: `已回滚至第 ${snap.epoch} 段快照 (${snap.createdAt})`,
      })
    },
    triggerAutoDream(botId) {
      const current = state.wikiByBot[botId] || []
      const nextEntry = {
        id: `wiki-dream-${Date.now().toString(36)}`,
        topic: 'Auto-Dream 增量提炼主题',
        summary: '已从近期对话片段提炼结构化上下文并同步至 FTS5 索引。',
        entries: 1,
      }
      setState({
        wikiByBot: { ...state.wikiByBot, [botId]: [nextEntry, ...current] },
        lastNotice: 'Auto-Dream 整理完成',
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
