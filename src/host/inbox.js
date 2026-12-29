// The inbox: everything across the team that waits on the user, in one list.
// It is derived from the state that already holds each thing — approvals, cards,
// requests, holds, blocked Bots, proposals — and adds no record of its
// own. Every surface reads this one list: the sidebar's counts and marks, the inbox
// page, the phone's Needs you page and its pushes, and the desktop notifications.
//
// Groups, in the order they are worked:
//   decide  — a Bot stopped on the user's answer;
//   fix     — a Bot or group that cannot go on until something is fixed;
//   suggest — proposals that stop nothing.
// Inside a group the item that has waited longest comes first.

import { groupBlockSession, pendingPartSwitchSession } from './store.js'

// The channel endpoints that act on the inbox's fix items. `dismiss-blocked` is a
// registered route (channel.js keeps no inline case for it): a write, so read-only
// windows are refused by the registry's default.
export function inboxRoutes(rt) {
  return {
    'dismiss-blocked': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        // Dismiss one or more blocked-Bot failure notices from Inbox without retrying.
        const targets = Array.isArray(body.items)
          ? body.items.slice(0, 200)
          : typeof body.botId === 'string' && body.botId.trim() !== ''
            ? [{ botId: body.botId.trim(), ...(typeof body.at === 'number' && Number.isFinite(body.at) ? { at: body.at } : {}) }]
            : null
        if (targets === null) throw Object.assign(new Error('Choose a Bot first'), { code: 'bot/invalid' })
        return rt.dismissBlocked(targets)
      },
    },
  }
}

export const INBOX_GROUPS = ['decide', 'fix', 'suggest']
const GROUP_OF = {
  approval: 'decide', question: 'decide', view: 'decide', secret: 'decide', config: 'decide',
  computer: 'decide', handoff: 'decide', goal: 'decide',
  blocked: 'fix', model: 'fix', 'room-paused': 'fix',
  learning: 'suggest', 'extension-grant': 'suggest',
}
const TEXT_MAX = 300
const clip = value => (typeof value === 'string' ? value.trim().slice(0, TEXT_MAX) : '')
const time = value => (Number.isFinite(value) ? value : 0)

// An extra source's items, kept to the shape every client reads.
function sourceItem(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  const ref = typeof raw.ref === 'string' ? raw.ref : ''
  const group = INBOX_GROUPS.includes(raw.group) ? raw.group : 'fix'
  if (kind === '' || ref === '') return undefined
  return {
    id: `${kind}:${ref}`, kind, group, ref, at: time(raw.at),
    ...(typeof raw.botId === 'string' ? { botId: raw.botId } : {}),
    ...(typeof raw.roomId === 'string' ? { roomId: raw.roomId } : {}),
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.taskId === 'string' && raw.taskId !== '' ? { taskId: raw.taskId } : {}),
    ...(clip(raw.text) ? { text: clip(raw.text) } : {}),
  }
}

export function install(rt) {
  const { state } = rt
  const sources = new Set()
  const listeners = new Set()
  const changeListeners = new Set()

  // Where a card was asked: the Bot, and the group or background task it was asked in.
  const ownerOf = (sessionId) => {
    const task = rt.taskOwners?.get(sessionId)
    const group = rt.groupOwners?.get(sessionId)
    const botId = rt.selfOf?.(sessionId) ?? task?.botId ?? group?.botId
    const roomId = group?.roomId ?? task?.roomId ?? (rt.roomOf?.(sessionId) ? sessionId : undefined)
    return { botId, roomId: roomId ?? undefined, taskId: task?.taskId }
  }
  // A card left in an earlier segment of a chat is not shown there any more.
  const archived = sessionId => rt.pastOwners?.has?.(sessionId) === true
  // A card asked in a background task does not stop the Bot's own chat.
  const task = ({ taskId }) => (taskId === undefined ? {} : { taskId })
  const known = (botId, roomId) => (typeof botId === 'string' && rt.botOf(botId) !== undefined) || (typeof roomId === 'string' && rt.roomOf(roomId) !== undefined)
  const where = ({ botId, roomId, sessionId }) => ({
    ...(typeof botId === 'string' && rt.botOf(botId) !== undefined ? { botId } : {}),
    ...(typeof roomId === 'string' && rt.roomOf(roomId) !== undefined ? { roomId } : {}),
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
  })

  const existingCoord = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))

  // Active external root `user_question` waits projected as desktop-answerable cards,
  // keyed by `threadId`. Compatible with read-only windows via `existingCoordDb()`.
  function externalQuestionsView(precomputedExternalState = null) {
    const db = precomputedExternalState ? null : existingCoord()
    if (!precomputedExternalState && (!db || db.isClosed?.() || typeof db.getWork !== 'function' || typeof db.listWaits !== 'function')) return {}
    const out = {}
    for (const entry of Object.values(state.externalSessions ?? {})) {
      if (!entry || (entry.role ?? 'root') !== 'root' || entry.archivedAt != null) continue
      const threadId = typeof entry.threadId === 'string' ? entry.threadId.trim() : ''
      const rootWorkId = typeof entry.rootWorkId === 'string' ? entry.rootWorkId.trim() : ''
      if (!threadId || !rootWorkId || rt.botOf?.(entry.botId) === undefined) continue
      let work
      let openWaits
      try {
        if (precomputedExternalState) {
          const cached = precomputedExternalState.get(threadId)
          if (!cached) continue
          work = cached.work
          if (!work || work.originKind !== 'external' || ['stopping', 'done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(work.status)) continue
          openWaits = (Array.isArray(cached.openWaits) ? cached.openWaits : []).filter(item => item?.kind === 'user_question' && (item.status === undefined || item.status === 'open'))
        } else {
          work = db.getWork(rootWorkId)
          if (!work || work.originKind !== 'external' || ['stopping', 'done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(work.status)) continue
          openWaits = db.listWaits({ workId: rootWorkId, kind: 'user_question', status: 'open', limit: 10 }) ?? []
        }
      } catch {
        continue
      }
      const w = openWaits.find((item) => {
        if (!item || typeof item.waitId !== 'string' || item.waitId.trim() === '') return false
        const meta = item.meta && typeof item.meta === 'object' ? item.meta : {}
        const q = typeof meta.question === 'string' ? meta.question.trim() : (typeof meta.prompt === 'string' ? meta.prompt.trim() : '')
        return q !== ''
      })
      if (!w) continue
      const meta = w.meta && typeof w.meta === 'object' ? w.meta : {}
      const question = (typeof meta.question === 'string' ? meta.question.trim() : String(meta.prompt ?? '').trim())
      const detail = typeof meta.detail === 'string' && meta.detail.trim() !== '' ? meta.detail.trim() : undefined
      const options = (Array.isArray(meta.options) ? meta.options : [])
        .map(opt => (typeof opt === 'string' ? { label: opt } : opt ?? {}))
        .map(opt => ({
          label: String(opt.label ?? '').trim(),
          ...(typeof opt.description === 'string' && opt.description.trim() !== '' ? { description: opt.description.trim() } : {}),
        }))
        .filter(opt => opt.label !== '')
      const runId = work.externalRunId ?? work.meta?.external?.runId ?? null
      const sessionId = (typeof meta.sessionId === 'string' && meta.sessionId !== '' ? meta.sessionId : null)
        || (typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null)
      out[threadId] = {
        id: String(meta.questionId ?? w.waitId),
        waitId: w.waitId,
        version: Number.isInteger(meta.version) ? meta.version : 1,
        runId,
        rootWorkId,
        threadId,
        botId: entry.botId,
        sessionId,
        ...(typeof meta.callId === 'string' && meta.callId !== '' ? { callId: meta.callId } : {}),
        question,
        ...(detail !== undefined ? { detail } : {}),
        options,
        multiSelect: meta.multiSelect === true,
        allowCustom: true,
        askedAt: time(w.createdAt ?? work.updatedAt ?? entry.updatedAt),
        externalContext: {
          threadId,
          threadKey: entry.threadKey ?? '',
          callerId: entry.callerId ?? '',
          callerName: entry.callerName ?? work.meta?.callerName ?? entry.callerId ?? '',
          rootBotId: entry.botId,
          rootWorkId,
          ...(runId ? { runId } : {}),
          isSubDelegation: false,
        },
      }
    }
    return out
  }

  function collect(precomputed) {
    const items = []
    const add = (kind, ref, at, place, extra = {}) => {
      if (!known(place.botId, place.roomId)) return
      items.push({ id: `${kind}:${ref}`, kind, group: GROUP_OF[kind], ref: String(ref), at: time(at), ...where(place), ...extra })
    }

    // Tool approvals in a Bot's chat, a group, a background task, or an external session.
    // One the model is still reviewing is not the user's yet; one this window cannot answer is another's.
    // Every approval stays strictly assigned to its executing `approval.botId` (preserving
    // `externalContext` for origin badges and thread routing).
    const seenExternalApprovalIds = new Set()
    for (const approval of precomputed?.approvals ?? rt.approvalsView?.() ?? []) {
      if (approval.answerable === false || approval.review?.status === 'reviewing') continue
      const extCtx = approval.externalContext
      const displayBotId = approval.botId
      if (extCtx !== undefined) {
        const dedupKey = String(approval.id)
        if (seenExternalApprovalIds.has(dedupKey)) continue
        seenExternalApprovalIds.add(dedupKey)
      }
      const code = clip(approval.detail?.code)
      const note = clip(approval.detail?.text)
      add('approval', approval.id, approval.at, { ...approval, botId: displayBotId }, {
        tool: String(approval.tool ?? ''),
        ...(code ? { text: code } : {}),
        ...(note ? { note } : {}),
        ...(approval.taskId !== undefined && extCtx === undefined ? { taskId: approval.taskId } : {}),
        ...(approval.taskTitle && extCtx === undefined ? { taskTitle: clip(approval.taskTitle) } : {}),
        ...(extCtx !== undefined ? { externalContext: extCtx } : {}),
      })
    }

    // Question and view cards, by the Session they were asked in, plus open external
    // root `user_question` waits so the desktop can always triage and answer them.
    for (const [sessionId, card] of Object.entries(state.questions ?? {})) {
      if (card?.id === undefined || archived(sessionId)) continue
      const owner = ownerOf(sessionId)
      add('question', card.id, card.askedAt, { ...owner, sessionId }, { text: clip(card.question), ...task(owner) })
    }
    const externalQuestions = precomputed?.externalQuestions ?? externalQuestionsView()
    for (const card of Object.values(externalQuestions)) {
      add('question', card.waitId, card.askedAt, {
        botId: card.botId,
        ...(typeof card.sessionId === 'string' && card.sessionId !== '' ? { sessionId: card.sessionId } : {}),
      }, {
        text: clip(card.question),
        externalContext: card.externalContext,
      })
    }
    for (const [sessionId, card] of Object.entries(state.views ?? {})) {
      if (card?.id === undefined || archived(sessionId)) continue
      const owner = ownerOf(sessionId)
      add('view', card.id, card.askedAt, { ...owner, sessionId }, { text: clip(card.title), ...task(owner) })
    }

    // Requests a Bot made through a card (secrets).
    const pending = (map, each, sessionOf = (_botId, request) => request.sessionId) => {
      for (const [botId, list] of Object.entries(map ?? {})) {
        for (const request of Array.isArray(list) ? list : []) {
          if ((request?.status !== 'pending' && request?.answerPending !== true) || request.id === undefined || request.id === '') continue
          const sessionId = sessionOf(botId, request)
          if (sessionId !== undefined && archived(sessionId)) continue
          each(botId, request, sessionId)
        }
      }
    }
    const requestPlace = (botId, request) => {
      const owner = ownerOf(request.sessionId)
      return [{ ...owner, botId, sessionId: request.sessionId }, task(owner)]
    }
    pending(state.secretRequests, (botId, request, sessionId) => {
      if (request.roomId !== undefined && sessionId === undefined) return
      const [place, extra] = request.roomId === undefined ? requestPlace(botId, request) : [{ botId }, {}]
      add('secret', request.id, request.askedAt, place, { text: clip(request.name), need: request.kind === 'fill' ? 'fill' : 'allow', ...extra })
    }, (botId, request) => request.roomId === undefined ? request.sessionId : rt.actionableGroupSecretSession(botId, request))

    for (const room of Object.values(state.rooms ?? {})) {
      // A group goal whose admin found nothing left to do without the user.
      const goal = room.goal
      if (goal?.status === 'active' && goal.idle === true) {
        const stage = (goal.stages ?? [])[goal.current]
        add('goal', goal.id ?? room.id, goal.updatedAt, { roomId: room.id, botId: room.admin ?? undefined }, { text: clip(stage?.title ?? goal.title) })
      }
      // A group stopped at its relay limit, waiting for Continue.
      if (room.idlePaused != null) {
        add('room-paused', room.id, room.idlePaused.at, { roomId: room.id }, { limit: room.idlePaused.limit, count: room.idlePaused.count })
      }
    }

    // A Bot a model failure stopped, or one still waiting for a model to be picked —
    // known only once the model list has been read.
    const catalogKnown = (rt.cachedCatalog?.() ?? []).length > 0
    for (const bot of Object.values(state.bots ?? {})) {
      if (bot.blocked != null) {
        const { roomId } = bot.blocked
        const liveSessionId = roomId === undefined
          ? (rt.chatOf?.(bot.id) ?? bot.blocked.sessionId)
          : groupBlockSession(state.rooms, bot.id, bot.blocked)
        const pendingSwitchSid = roomId !== undefined && liveSessionId === undefined
          ? pendingPartSwitchSession(state.switching, state.rooms, bot.id, bot.blocked)
          : undefined
        if (roomId !== undefined && liveSessionId === undefined && pendingSwitchSid === undefined) continue
        const sessionId = liveSessionId ?? pendingSwitchSid
        // The DM repair action has always followed its current part.
        const target = roomId === undefined ? { sessionId } : { sessionId, roomId }
        add('blocked', bot.id, bot.blocked.at, { botId: bot.id, ...target }, {
          text: String(bot.blocked.code ?? ''),
          ...(bot.blocked.status !== undefined ? { status: bot.blocked.status } : {}),
          ...(bot.blocked.provider ? { provider: String(bot.blocked.provider) } : {}),
        })
      } else if (bot.kickoff != null && catalogKnown && rt.isUsable?.(bot.model) === false) {
        add('model', bot.id, bot.createdAt, { botId: bot.id, sessionId: rt.chatOf?.(bot.id) })
      }
    }

    // Active config & permission proposals, attributed to the Bot whose chat holds
    // the card (`ownerBotId`). Skip orphaned proposals when either the owning chat
    // Bot or target Bot has been deleted so no ghost wait leaks onto another row.
    for (const [ownerBotId, list] of Object.entries(state.configProposals ?? {})) {
      for (const proposal of Array.isArray(list) ? list : []) {
        if (!proposal || typeof proposal.id !== 'string' || proposal.id.trim() === '') continue
        const activePending = proposal.status === 'pending'
          || (proposal.kind === 'access' && proposal.status === 'partially_approved' && Array.isArray(proposal.accessItems) && proposal.accessItems.some(i => i?.state === 'pending'))
        if (!activePending) continue
        if (typeof proposal.sessionId === 'string' && proposal.sessionId !== '' && archived(proposal.sessionId)) continue
        if (rt.botOf(ownerBotId) === undefined) continue
        if (typeof proposal.botId === 'string' && proposal.botId !== '' && rt.botOf(proposal.botId) === undefined) continue
        const botId = ownerBotId
        add('config', proposal.id, proposal.createdAt, { botId, ...(typeof proposal.sessionId === 'string' ? { sessionId: proposal.sessionId } : {}) }, {
          ...(clip(proposal.reason) ? { text: clip(proposal.reason) } : {}),
          ...(proposal.taskId !== undefined ? { taskId: proposal.taskId } : {}),
          ...(proposal.externalContext !== undefined ? { externalContext: proposal.externalContext } : {}),
        })
      }
    }

    // Pending or changed extension snapshot approvals (per Bot, non-blocking suggestion).
    if (typeof rt.extensionGrantSummary === 'function') {
      for (const bot of Object.values(state.bots ?? {})) {
        if (!bot || typeof bot.id !== 'string' || rt.botOf(bot.id) === undefined) continue
        const pending = rt.extensionGrantSummary(bot.id)?.pending
        if (!Array.isArray(pending) || pending.length === 0) continue
        const actionable = pending.filter(entry =>
          entry
          && !entry.missing
          && typeof entry.digest === 'string'
          && /^[0-9a-f]{64}$/.test(entry.digest))
        if (actionable.length === 0) continue
        const capKeys = new Set(actionable.map(entry => entry.capability || entry.key).filter(Boolean))
        const capabilityCount = Math.max(1, capKeys.size)
        const changed = actionable.some(entry => entry.changed === true)
        const names = [...new Set(actionable.map(entry => entry.capability || entry.name || entry.toolName || entry.key).filter(Boolean))]
        add('extension-grant', bot.id, bot.updatedAt ?? bot.createdAt ?? 0, { botId: bot.id }, {
          count: actionable.length,
          capabilityCount,
          ...(changed ? { changed: true } : {}),
          ...(clip(names.join(', ')) ? { text: clip(names.join(', ')) } : {}),
        })
      }
    }

    // Sources other modules add (event alerts, a stalled turn, future Auto-Dream proposals).
    for (const source of sources) {
      let extra
      try { extra = source() } catch (error) { rt.warn?.('ds-bot: an inbox source failed: %s', error?.message ?? error); continue }
      for (const raw of Array.isArray(extra) ? extra : []) {
        const item = sourceItem(raw)
        if (item !== undefined && known(item.botId, item.roomId)) items.push(item)
      }
    }

    const order = item => INBOX_GROUPS.indexOf(item.group)
    const seen = new Set()
    return items
      .filter(item => (seen.has(item.id) ? false : (seen.add(item.id), true)))
      .sort((a, b) => order(a) - order(b) || a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  const inboxView = (precomputed) => {
    const items = collect(precomputed)
    const counts = Object.fromEntries(INBOX_GROUPS.map(group => [group, items.filter(item => item.group === group).length]))
    return { count: items.length, counts, items }
  }

  // New items, for notifications: the ids already shown are remembered, and the first
  // look after start only learns them, so a restart does not announce the old ones.
  // Change listeners hear about any addition, removal, or update so live SSE clients
  // refresh immediately instead of waiting for the next poll.
  let shown = null
  let lastSnapshot = null
  const refresh = ({ live = true } = {}) => {
    if (listeners.size === 0 && changeListeners.size === 0) {
      shown = null
      lastSnapshot = null
      return
    }
    let items
    try { items = collect() } catch (error) { rt.warn?.('ds-bot: the inbox could not be read: %s', error?.message ?? error); return }
    if (listeners.size === 0) {
      shown = null
    } else {
      const before = shown
      shown = new Set(items.map(item => item.id))
      if (before !== null) {
        for (const item of items) {
          if (before.has(item.id)) continue
          for (const listener of listeners) {
            try { listener(item) } catch (error) { rt.warn?.('ds-bot: an inbox listener failed: %s', error?.message ?? error) }
          }
        }
      }
    }
    if (changeListeners.size === 0) {
      lastSnapshot = null
    } else {
      const snapshot = JSON.stringify(items)
      if (snapshot !== lastSnapshot) {
        const hadBaseline = lastSnapshot !== null
        lastSnapshot = snapshot
        if (hadBaseline && live) {
          for (const listener of changeListeners) {
            try { listener() } catch (error) { rt.warn?.('ds-bot: an inbox change listener failed: %s', error?.message ?? error) }
          }
        }
      }
    }
  }
  const onInboxAdded = (listener) => {
    listeners.add(listener)
    if (shown === null) refresh({ live: false })
    return () => listeners.delete(listener)
  }
  const onInboxChanged = (listener) => {
    changeListeners.add(listener)
    if (lastSnapshot === null) refresh({ live: false })
    return () => changeListeners.delete(listener)
  }
  const addInboxSource = (source) => {
    sources.add(source)
    refresh()
    return () => { sources.delete(source); refresh() }
  }

  // What can add or remove an item: a save (cards, requests, blocks, pauses, goals —
  // already broadcast as a state revision, so no extra live ping), an approval, a
  // browser hold. Computer asks/holds and learning proposals call inboxChanged themselves.
  const offSaved = rt.onSaved?.(() => refresh({ live: false }))
  const offApproval = rt.onApproval?.(() => refresh())
  const offExternal = rt.onExternalRunChanged?.(() => refresh())
  rt.ctx.effect?.(() => () => {
    offSaved?.()
    offApproval?.()
    offExternal?.()
    listeners.clear()
    changeListeners.clear()
    sources.clear()
  }, 'ds-bot: inbox')

  Object.assign(rt, { inboxView, externalQuestionsView, inboxChanged: () => refresh(), onInboxAdded, onInboxChanged, addInboxSource })
}
