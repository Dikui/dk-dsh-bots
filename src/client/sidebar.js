import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { memo } from './memo.js'
import { FishLogo } from './dsh-primitives.js'
import { inkFill } from './inks.js'
import { botOwnedSessionIds, hasBotRelatedAncestor, isBotRelatedSession, isMainOf, sectionCollapsed } from './sources.js'
import { currentPart, previewOf } from './text.js'
import { activityTime, reorderIdList } from '../shared/conversation-order.js'
import { orderedTeamEntries } from './sidebar-order.js'
import { PlusIcon, SearchIcon, SidebarIcon, ClockIcon, GaugeIcon, GearIcon, GlobeIcon, PinMarkIcon, SwitchIcon, SignOutIcon, SlidersIcon, ChevronRightIcon, DotsIcon, FolderIcon } from './icons.js'
import { MAIN_LOOK } from './characters.js'
import { botState, lastTurnFailed, latestTurnOf, BotMark, BotAvatar, RoomAvatar } from './mark.js'
export { botPendingOf } from './mark.js'
import { resumeLiveMarks, suspendLiveMarks } from './avatar/live.js'
import { reducedMotion } from './activity-row.js'
import { Shimmer, workPhrase } from './cells.js'
import { HoverTip, createHoverGroup } from './ui/hover.js'
import { plainMarkdownText } from '../shared/text-count.js'
import { isPassSentinelText } from '../shared/assistant-text.js'
import { SPRING_GLIDE, SPRING_POP, SPRING_SLIDE, SPRING_TAP, liveSprings, stepMenuFocus, useAutoHideScrollbar, useViewport, viewBottom } from './motion.js'
import { hostText, t } from './i18n.js'
import { clientErrors } from './diagnostics.js'
import { frameLayout, dragColumn, RAIL_WIDTH, FALLBACK_SIDEBAR_WIDTH, userSidebarToggle, measuredLeftInset } from './frame-layout.js'
import { chatRoom, dshCollapsed } from './chat-room.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { InboxEntry, useInboxCount, waitLineOf, waitsOf } from './inbox-summary.js'
import { isRootExternalThreadProposal } from './config-proposal-card.js'
import { rootExternalApprovalThreadIdsByBot, rootExternalApprovalThreadIdsOf } from './approval-match.js'
import { useExtensionRequestIndex } from './extension-requests.js'
import { summarizeBotExternalThreads } from './external-threads-viewer.js'
import { WorkerEntry } from './worker-panel.js'
import { awayText, minutesLabel, statusFacts, useMinuteNow, waitText } from './bot-status.js'

// Maximum retries to collapse DSH's own sidebar before stopping, so a shell that
// stays uncollapsed never spins data-bt-collapsing and re-renders forever (#2050).
export const MAX_COLLAPSE_RETRIES = 3

// -------------------------------------------------------------------------
// Sidebar

// Manual "Mark as Unread" lasts until the conversation is opened again.
function useMarkedUnread(id, active, marked, actions) {
  useEffect(() => {
    if (active && marked) actions.clearUnread(id)
  }, [active, marked])
}

const PinMark = () => h('span', { className: 'bt-pin', 'aria-hidden': true }, h(PinMarkIcon))

const sidebarTips = createHoverGroup()
const sideTip = (label, child, side = 'bottom') => h(HoverTip, { label, side, group: sidebarTips }, child)

const previewText = text => plainMarkdownText(text).replace(/\s+/g, ' ').trim().replace(/^(.{80}).+$/u, '$1…')

// A question carries the prompt in text. For approvals that field can contain
// the full command, so only show the task and tool names outside the inbox.
function waitDetail(item) {
  if (item?.kind === 'question' || item?.kind === 'view') return previewText(item.text)
  if (item?.kind === 'approval') return [item.tool, previewText(item.taskTitle)].filter(Boolean).join(' · ')
  return ''
}

const showClippedName = (event) => {
  const row = event.currentTarget
  const name = row.querySelector('.bt-row-title')
  if (name && name.scrollWidth > name.clientWidth) row.title = name.textContent
  else row.removeAttribute('title')
}

// Let React replace a resolved prompt even when the pointer stays on the row.
// Only a name without any other details needs a layout check on hover.
function rowTooltip(wide, name, ...lines) {
  const details = lines.filter(Boolean)
  return wide && !details.length
    ? { onMouseEnter: showClippedName }
    : { title: [name, ...details].join('\n') }
}

const useFalse = () => false
const useNull = () => null
const useEmptyArrayJson = () => '[]'
const useNullJson = () => 'null'
const EMPTY_LIST = Object.freeze([])
const EMPTY_EXT_THREAD_SUMMARY = Object.freeze({ waitCount: 0, runningCount: 0 })
const extThreadWaitText = count => (
  count === 1
    ? t('1 external thread waiting')
    : count > 1
      ? t('{count} external threads waiting', { count })
      : null
)
const extThreadRunningText = count => (
  count === 1
    ? t('1 external thread running…')
    : count > 1
      ? t('{count} external threads running…', { count })
      : null
)
const hasOwnKeys = (obj) => {
  if (!obj) return false
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) return true
  }
  return false
}

// What waits for the user in a Bot's own chat or a group chat comes from the host's
// one list (inbox.js), the same one the inbox page, the phone and the notifications
// read: a group's cards mark the group's row, not the member's own chat (#1623).

// Work running in group Sessions, as "botId|tool" keys so a row redraws only when it
// changes: the groups one Bot works in, or the members at work in one group.
// Picked as text, so a row redraws only when what it shows changes.
const useGroupWork = (useWork, pick) => {
  const useReadWork = useWork ?? useEmptyArrayJson
  const raw = useReadWork(work => (hasOwnKeys(work?.rooms) ? JSON.stringify(pick(work.rooms)) : '[]'))
  return useMemo(() => (raw === '[]' ? EMPTY_LIST : JSON.parse(raw)), [raw])
}
const doingOf = ({ tool, said, note, target, switching, since }) => ({ tool, said, note, target, switching, since })
const workLine = (lead, doing, more) => h(Shimmer, null, `${lead} · ${workPhrase(doing)}…${more > 0 ? ` +${more}` : ''}`)
// The row already names the Bot; its own-chat preview is just what it is doing.
const doingLine = doing => h(Shimmer, null, `${workPhrase(doing)}…`)
// The text span takes the ellipsis, so a long line never cuts the time after it.
const previewLine = (className, content, time) => h('span', { className: `${className} bt-row-line` }, h('span', { className: 'bt-row-text' }, content), time ? h('span', { className: 'bt-row-time' }, time) : null)
const withTime = (text, time) => (time ? `${text} · ${time}` : text)

function dropHalf(event) {
  const rect = event.currentTarget?.getBoundingClientRect?.()
  if (!rect || rect.height <= 0 || typeof event.clientY !== 'number') return 'before'
  return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

const sameBotRow = (a, b) => a.bot === b.bot
  && a.wide === b.wide
  && a.marked === b.marked
  && a.actions === b.actions
  && a.canDrag === b.canDrag
  && a.dragging === b.dragging
  && a.dropPos === b.dropPos
  && a.onDragStart === b.onDragStart
  && a.onDragOverRow === b.onDragOverRow
  && a.onDropRow === b.onDropRow
  && a.onKeyDownRow === b.onKeyDownRow
  && a.useSessions === b.useSessions
  && a.useUi === b.useUi
  && a.useBotCompletions === b.useBotCompletions
  && a.useSessionStatus === b.useSessionStatus
  && a.useSessionRetainInfo === b.useSessionRetainInfo
  && a.useActivity === b.useActivity
  && a.useWork === b.useWork
  && a.roster.mainBotId === b.roster.mainBotId
  && a.roster.mainBotIds === b.roster.mainBotIds
  && a.roster.byId === b.roster.byId
  && a.roster.roomsById === b.roster.roomsById
  && a.roster.exchangeTurns === b.roster.exchangeTurns
  && a.roster.botTails?.[a.bot.id]?.preview === b.roster.botTails?.[b.bot.id]?.preview
  && a.roster.secretRequests?.[a.bot.id] === b.roster.secretRequests?.[b.bot.id]
  && a.roster.externalThreads === b.roster.externalThreads
  && a.roster.externalQuestions === b.roster.externalQuestions
  && a.roster.sessionOwners === b.roster.sessionOwners
  && a.roster.configProposals?.[a.bot.id] === b.roster.configProposals?.[b.bot.id]
  && a.roster.inbox === b.roster.inbox

const BotRow = memo(function BotRow({ bot, roster, actions, useSessions, useUi, useBotCompletions, useSessionStatus, useSessionRetainInfo, useActivity, useWork, wide, marked, canDrag, dragging, dropPos, onDragStart, onDragOverRow, onDropRow, onKeyDownRow }) {
  const id = bot.id
  const part = currentPart(bot)
  const livePreview = useSessions(list => previewOf(list, part, roster.exchangeTurns[part]))
  const savedPreview = roster.botTails?.[id]?.preview
  const latest = livePreview || (isPassSentinelText(savedPreview) ? '' : savedPreview)
  const preview = useMemo(() => previewText(latest), [latest])
  const completionUnread = useBotCompletions(unread => unread[part] === true)
  const running = useSessionStatus(map => map.get(part)?.running === true)
  const active = useSessionRetainInfo(part, info => (info?.retainedBy?.mainView ?? 0) > 0)
  const pendingInteraction = useSessionStatus(map => map.get(part)?.pendingInteraction !== undefined)
  const unread = pendingInteraction || completionUnread || (marked && !active)
  const finished = completionUnread && !active
  useMarkedUnread(id, active, marked, actions)
  const main = isMainOf(roster, id)
  const tile = roster.mainBotId === id
  const useReadUi = useUi ?? useNull
  const activeExtThreadId = useReadUi(state => (state?.externalThread?.botId === id ? state.externalThread.threadId : null))
  const hasOpenExtThread = useReadUi(state => state?.externalThread != null)
  const extIndex = useExtensionRequestIndex(roster)
  const extBotItems = extIndex.byBot[id] ?? EMPTY_LIST
  const extProposalCount = extBotItems.length
  const useReadWork = useWork ?? useEmptyArrayJson
  const extThreadApprovalIdsRaw = useReadWork((work) => {
    if (main || tile) return '[]'
    const ids = rootExternalApprovalThreadIdsOf(work?.approvals, id)
    return ids.length > 0 ? JSON.stringify(ids) : '[]'
  })
  const extThreadApprovalIds = useMemo(
    () => (extThreadApprovalIdsRaw === '[]' ? EMPTY_LIST : JSON.parse(extThreadApprovalIdsRaw)),
    [extThreadApprovalIdsRaw],
  )
  const extThreadSummary = !main && !tile
    ? summarizeBotExternalThreads(id, { roster, extIndex, approvalThreadIds: extThreadApprovalIds })
    : EMPTY_EXT_THREAD_SUMMARY
  const hasAnyExtThreadWait = extThreadSummary.waitCount > 0
  const hasAnyExtThreadRunning = !hasAnyExtThreadWait && extThreadSummary.runningCount > 0
  // What stops this chat (an approval, a card, a hand-off) overrides what it is doing;
  // a background task's approval, a proposal or a fix shows only while it is idle.
  const asks = waitsOf(roster, { botId: id })
  const hasDmCfg = (roster.configProposals?.[id] ?? EMPTY_LIST).some(p => p && !isRootExternalThreadProposal(p) && (p.status === 'pending' || (p.kind === 'access' && p.status === 'partially_approved' && Array.isArray(p.accessItems) && p.accessItems.some(i => i?.state === 'pending'))))
  const dmAlert = asks.any || extProposalCount > 0 || hasDmCfg
  const alert = dmAlert || hasAnyExtThreadWait
  const doing = useActivity(map => map[id])
  // Work in a group runs in a Session of its own, so the Bot's chat stays idle meanwhile.
  const groups = useGroupWork(useWork, rooms => Object.entries(rooms).flatMap(([roomId, entries]) => entries.filter(entry => entry.botId === id).map(entry => ({ roomId, ...doingOf(entry) }))))
  const away = !running && groups.length > 0
  // Group approvals live on the group's row and header island, not on the Bot's
  // own DM avatar (#1623). Blocking DM approvals/questions/handoffs override 'working' so
  // a running turn paused on a card still wears the alert mark; any remaining
  // 'alert' activity comes from a group, background-task, or unanswerable approval
  // and is stripped while the foreground turn runs.
  const failed = lastTurnFailed(bot, useSessions(list => latestTurnOf(list, part)))
  const dmDoing = asks.blocking ? 'alert' : doing === 'alert' ? undefined : doing
  const markAlert = Boolean(asks.blocking) || extProposalCount > 0 || hasDmCfg || (asks.deferred !== undefined && asks.deferred.kind !== 'blocked') || hasAnyExtThreadWait
  const state = botState(running || away || (!dmAlert && hasAnyExtThreadRunning), dmDoing, markAlert, {
    failed,
    background: false,
    replied: finished,
  })
  const primaryAsk = asks.blocking ?? (hasDmCfg ? asks.config : undefined)
  const waitLine = waitLineOf(primaryAsk) ?? (hasDmCfg ? t('Waiting for your approval') : null) ?? (extProposalCount > 0 ? extIndex.waitLabelFor(extBotItems) : null)
  const deferredWaitLine = waitLineOf(asks.deferred)
  const extThreadWaitLine = extThreadWaitText(extThreadSummary.waitCount)
  const extThreadRunningLine = extThreadRunningText(extThreadSummary.runningCount)
  // A Bot running in its own chat previews what it is doing, like a group's row.
  const runningLine = running && !asks.blocking ? doingLine(dmDoing ?? 'working') : null
  const awayLine = away ? awayText(roster, groups[0], groups.length - 1) : ''
  const useReadWaits = useWork ?? useNullJson
  const waitsRaw = useReadWaits((work) => {
    const entry = work?.waiting?.[id]
    return entry === undefined ? 'null' : JSON.stringify(entry)
  })
  const waits = useMemo(() => (waitsRaw === 'null' ? null : JSON.parse(waitsRaw)), [waitsRaw])
  // The hand-off waits show whenever the Bot is idle here and in its groups, whatever
  // its avatar says: an approval or a reply can mark it while it still waits.
  const waitFacts = statusFacts(bot, { rooms: groups, waiting: waits }, roster, { running }).filter(fact => fact.kind === 'wait')
  const waitsFor = waitText(waitFacts.map(fact => fact.name))
  const waitsAt = Math.min(...waitFacts.map(fact => fact.at ?? Infinity))
  const now = useMinuteNow()
  const ask = primaryAsk ?? (waitLine ? undefined : asks.deferred)
  const askTime = minutesLabel(ask?.at, now)
  const detail = waitDetail(ask)
  const awayTime = away ? minutesLabel(groups[0].since, now) : ''
  const waitsTime = minutesLabel(waitsAt, now)
  const statusLines = [
    waitLine || deferredWaitLine ? withTime(waitLine || deferredWaitLine, askTime) : '',
    detail,
    runningLine ? `${workPhrase(dmDoing ?? 'working')}…` : '',
    awayLine ? withTime(awayLine, awayTime) : '',
    extThreadWaitLine || '',
    waitsFor ? withTime(waitsFor, waitsTime) : '',
    !extThreadWaitLine && extThreadRunningLine ? extThreadRunningLine : '',
  ].filter(Boolean)
  const excerpt = wide && !statusLines.length ? preview : ''
  const rowSelected = activeExtThreadId != null || (active && !hasOpenExtThread)
  if (bot.hidden && !rowSelected && !main) return null
  const onContextMenu = (event) => {
    event.preventDefault()
    actions.openMenu({ kind: 'bot', id, x: event.clientX, y: event.clientY })
  }
  const pinned = bot.pinned === true && !tile
  const external = !main && bot.externalAccess === true
  const label = [bot.name, bot.role ?? '', main ? t('Main Bot') : '', external ? t('External') : '', pinned ? t('Pinned') : '', running || away || hasAnyExtThreadRunning ? t('Working') : '', waitsFor, waitLine || deferredWaitLine || extThreadWaitLine || '', unread ? t('Unread activity') : ''].filter(Boolean).join(', ')
  if (tile && wide) {
    return h('div', { className: 'bt-tile-wrap' }, h('button', {
      type: 'button', className: 'bt-tile', 'aria-label': label, 'aria-current': active && !hasOpenExtThread ? 'page' : undefined,
      'aria-description': detail || excerpt || undefined,
      'data-bot-id': id, title: [bot.name, bot.role, ...statusLines, excerpt].filter(Boolean).join('\n'), onClick: () => actions.openSession(id), onContextMenu,
    },
    h(BotAvatar, { bot, size: 60, state, main: true }),
    alert && !active && state !== 'alert' ? h('span', { className: 'bt-dot bt-dot-wait', 'aria-hidden': true }) : null,
    h('span', { className: 'bt-tile-name' }, bot.name),
    bot.role ? h('span', { className: 'bt-chip' }, bot.role) : null))
  }
  const draggable = wide && !tile && (canDrag ?? Boolean(onDragStart)) && Boolean(onDragStart)
  const canDropPin = wide && !tile && pinned && Boolean(onDragOverRow && onDropRow)
  return h('button', {
    type: 'button', className: 'bt-row', 'aria-label': label, 'aria-current': rowSelected ? 'page' : undefined,
    'data-bot-id': id, 'aria-description': detail || excerpt || undefined,
    ...rowTooltip(wide, bot.name, wide && bot.role, ...statusLines, excerpt),
    'data-dragging': dragging ? 'true' : undefined,
    'data-drop-pos': dropPos || undefined,
    draggable: draggable ? true : undefined,
    onDragStart: draggable ? event => onDragStart(event, id) : undefined,
    onDragOver: canDropPin ? event => onDragOverRow(event, id) : undefined,
    onDrop: canDropPin ? event => onDropRow(event, id) : undefined,
    onKeyDown: canDropPin && onKeyDownRow ? event => onKeyDownRow(event, id) : undefined,
    onClick: () => actions.openSession(id), onContextMenu,
  },
  h(BotAvatar, { bot, size: wide ? 36 : 44, state, main }),
  pinned && !wide ? h(PinMark) : null,
  wide ? h('span', { className: 'bt-row-body' },
    h('span', { className: 'bt-row-name' },
      h('span', { className: 'bt-row-title' }, bot.name),
      external ? h('span', { className: 'bt-row-external', 'data-external-badge': '', 'aria-hidden': true, title: t('External') }, h(GlobeIcon)) : null, pinned ? h(PinMark) : null),
    waitLine ? previewLine('bt-row-preview bt-row-preview-wait', waitLine, askTime)
      : runningLine ? h('span', { className: 'bt-row-preview' }, runningLine)
        : awayLine ? previewLine('bt-row-preview', h(Shimmer, null, awayLine), awayTime)
          : deferredWaitLine ? previewLine('bt-row-preview bt-row-preview-wait', deferredWaitLine, askTime)
            : extThreadWaitLine ? previewLine('bt-row-preview bt-row-preview-wait', extThreadWaitLine, '')
              : waitsFor ? previewLine('bt-row-preview', waitsFor, waitsTime)
                : extThreadRunningLine ? h('span', { className: 'bt-row-preview' }, h(Shimmer, null, extThreadRunningLine))
                  : excerpt ? h('span', { className: 'bt-row-preview' }, excerpt) : null) : null,
  wide && alert && !rowSelected ? h('span', { className: 'bt-unread bt-unread-wait', 'aria-hidden': true })
    : wide && unread && !rowSelected ? h('span', { className: 'bt-unread', 'aria-hidden': true })
      : !wide && !rowSelected && (alert || unread) ? h('span', { className: `bt-dot${alert ? ' bt-dot-wait' : ''}`, 'aria-hidden': true }) : null)
}, sameBotRow, 'BotRow')

const sameRoomRow = (a, b) => a.room === b.room
  && a.wide === b.wide
  && a.marked === b.marked
  && a.actions === b.actions
  && a.canDrag === b.canDrag
  && a.dragging === b.dragging
  && a.dropPos === b.dropPos
  && a.onDragStart === b.onDragStart
  && a.onDragOverRow === b.onDragOverRow
  && a.onDropRow === b.onDropRow
  && a.onKeyDownRow === b.onKeyDownRow
  && a.useSessions === b.useSessions
  && a.useUi === b.useUi
  && a.useSessionStatus === b.useSessionStatus
  && a.useSessionRetainInfo === b.useSessionRetainInfo
  && a.useWork === b.useWork
  && a.roster.byId === b.roster.byId
  && a.roster.sessionOwners === b.roster.sessionOwners
  && a.roster.inbox === b.roster.inbox

const RoomRow = memo(function RoomRow({ room, roster, actions, useSessions, useUi, useSessionStatus, useSessionRetainInfo, useWork, wide, marked, canDrag, dragging, dropPos, onDragStart, onDragOverRow, onDropRow, onKeyDownRow }) {
  const id = room.id
  // The group's own Session is a chain of parts; the row shows the current one.
  const sessionId = room.sessionId ?? id
  const fallback = useSessions(list => previewOf(list, sessionId))
  const preview = useMemo(() => previewText(room.preview) || previewText(fallback), [room.preview, fallback])
  const active = useSessionRetainInfo(sessionId, info => (info?.retainedBy?.mainView ?? 0) > 0)
  const hasOpenExtThread = (useUi ?? useNull)(state => state?.externalThread != null)
  const unread = useSessionStatus(map => map.get(sessionId)?.completionUnread === true) || (marked && !active)
  useMarkedUnread(id, active, marked, actions)
  // Anything a member asked here, the group's goal, a relay pause.
  const extIndex = useExtensionRequestIndex(roster)
  const extRoomItems = extIndex.byRoom[id] ?? EMPTY_LIST
  const waits = waitsOf(roster, { roomId: id })
  const approval = waits.any || extRoomItems.length > 0
  const ask = waits.blocking ?? waits.deferred
  const waitLine = waitLineOf(ask) ?? (extRoomItems.length > 0 ? extIndex.waitLabelFor(extRoomItems) : null)
  const detail = waitDetail(ask)
  const members = useGroupWork(useWork, rooms => (rooms[id] ?? []).filter(entry => entry.botId !== undefined).map(entry => ({ id: entry.botId, ...doingOf(entry) })))
  const first = roster.byId[members[0]?.id]
  const workingLine = first ? workLine(first.name, members[0], members.length - 1) : null
  if (room.hidden && !active) return null
  const pinned = room.pinned === true
  const excerpt = wide && !approval && !workingLine ? preview : ''
  const label = [room.name, pinned ? t('Pinned') : '', members.length > 0 ? t('Working') : '', waitLine ?? ''].filter(Boolean).join(', ')
  const draggable = wide && (canDrag ?? Boolean(onDragStart)) && Boolean(onDragStart)
  const canDropPin = wide && pinned && Boolean(onDragOverRow && onDropRow)
  return h('button', {
    type: 'button', className: 'bt-row', 'aria-label': label, 'aria-current': active && !hasOpenExtThread ? 'page' : undefined,
    'data-room-id': id, 'aria-description': detail || excerpt || undefined,
    ...rowTooltip(wide, room.name, waitLine, detail, excerpt),
    'data-dragging': dragging ? 'true' : undefined,
    'data-drop-pos': dropPos || undefined,
    draggable: draggable ? true : undefined,
    onDragStart: draggable ? event => onDragStart(event, id) : undefined,
    onDragOver: canDropPin ? event => onDragOverRow(event, id) : undefined,
    onDrop: canDropPin ? event => onDropRow(event, id) : undefined,
    onKeyDown: canDropPin && onKeyDownRow ? event => onKeyDownRow(event, id) : undefined,
    onClick: () => actions.openSession(id),
    onContextMenu: (event) => { event.preventDefault(); actions.openMenu({ kind: 'room', id, x: event.clientX, y: event.clientY }) },
  },
  h(RoomAvatar, { room, roster, size: wide ? 36 : 44 }),
  pinned && !wide ? h(PinMark) : null,
  wide ? h('span', { className: 'bt-row-body' },
    h('span', { className: 'bt-row-name' }, h('span', { className: 'bt-row-title' }, room.name), pinned ? h(PinMark) : null),
    approval ? h('span', { className: 'bt-row-preview bt-row-preview-wait' }, waitLine)
      : workingLine ? h('span', { className: 'bt-row-preview' }, workingLine)
        : excerpt ? h('span', { className: 'bt-row-preview' }, excerpt) : null) : null,
  wide && approval && !active ? h('span', { className: 'bt-unread bt-unread-wait', 'aria-hidden': true })
    : wide && unread && !active ? h('span', { className: 'bt-unread', 'aria-hidden': true })
      : !wide && !active && (approval || unread) ? h('span', { className: `bt-dot${approval ? ' bt-dot-wait' : ''}`, 'aria-hidden': true }) : null)
}, sameRoomRow, 'RoomRow')

function renderSidebarEntry(entry, rowProps, markedUnread, rowDrag) {
  const id = entry.item.id
  const dragProps = rowDrag ? {
    canDrag: rowDrag.canDrag(entry),
    dragging: rowDrag.dragId === id,
    dropPos: rowDrag.dropRow?.id === id ? rowDrag.dropRow.pos : null,
    onDragStart: rowDrag.onDragStart,
    onDragOverRow: rowDrag.onDragOverRow,
    onDropRow: rowDrag.onDropRow,
    onKeyDownRow: rowDrag.onKeyDownRow,
  } : null
  return entry.kind === 'bot'
    ? h(BotRow, { key: id, ...rowProps, ...dragProps, bot: entry.item, marked: markedUnread[id] === true })
    : h(RoomRow, { key: id, ...rowProps, ...dragProps, room: entry.item, marked: markedUnread[id] === true })
}

const entrySessionIds = entry => (
  entry.kind === 'bot' ? [currentPart(entry.item)] : [entry.item.sessionId ?? entry.item.id]
)

// The folded pile shows who is stopped on the user first, then who has a deferred card, then who
// is working; ties keep the section order.
function pileFaces(bots, roster, parsedStatuses, extThreadSummaryByBot = null) {
  const running = new Map(parsedStatuses.map(([id, run]) => [id, run === 1]))
  const face = (bot, rank, line) => ({ bot, rank, title: [bot.name, line].filter(Boolean).join(' · ') })
  return bots.map((bot) => {
    const w = waitsOf(roster, { botId: bot.id })
    if (w.blocking) return face(bot, 0, waitLineOf(w.blocking))
    if (w.any) return face(bot, 1, waitLineOf(w.deferred))
    const extSummary = extThreadSummaryByBot?.get(bot.id)
    if (extSummary?.waitCount > 0) return face(bot, 1, extThreadWaitText(extSummary.waitCount))
    if (running.get(currentPart(bot))) return face(bot, 2, t('Working'))
    if (extSummary?.runningCount > 0) return face(bot, 2, extThreadRunningText(extSummary.runningCount))
    return face(bot, 3)
  }).sort((a, b) => a.rank - b.rank).slice(0, 3)
}

const EMPTY_SECTION_ENTRIES = Object.freeze([])

const SectionBlock = memo(function SectionBlock({ section, entries, rowProps, markedUnread, renaming, dropTarget, dragging, canDragSection, rowDrag, onDragStartSec, onDragOverSec, onDropSec, onKeyDownSec }) {
  const { roster, actions, useSessions, useBotCompletions, useSessionStatus, useWork, wide } = rowProps
  const input = useRef(null)
  const head = useRef(null)
  const renameDone = useRef(false)
  const restoreHeadFocus = useRef(false)
  // In live browser UI, lazily unmount collapsed section rows after the CSS grid-template-rows
  // collapse finishes so collapsed sections hold zero mounted BotRows or LiveMark canvases.
  const canLazyUnmount = typeof document !== 'undefined' && typeof requestAnimationFrame === 'function' && globalThis.IS_REACT_ACT_ENVIRONMENT !== true
  const settledCollapsedRef = useRef(section.collapsed && canLazyUnmount)
  if (!section.collapsed) settledCollapsedRef.current = false
  const [, setFoldTick] = useState(0)
  const prevCollapsedRef = useRef(section.collapsed)
  const holdingMarksRef = useRef(false)
  const foldReleaseTimerRef = useRef(0)
  const expandRunSeenRef = useRef(false)
  const setHoldingSectionMarks = (on) => {
    if (on === holdingMarksRef.current) return
    holdingMarksRef.current = on
    if (on) suspendLiveMarks()
    else resumeLiveMarks()
  }
  const releaseSectionMarks = () => {
    if (foldReleaseTimerRef.current) {
      clearTimeout(foldReleaseTimerRef.current)
      foldReleaseTimerRef.current = 0
    }
    setHoldingSectionMarks(false)
  }
  useLayoutEffect(() => {
    const wasCollapsed = prevCollapsedRef.current
    prevCollapsedRef.current = section.collapsed
    if (!canLazyUnmount || !wide) {
      expandRunSeenRef.current = false
      releaseSectionMarks()
      return undefined
    }
    if (wasCollapsed && !section.collapsed) {
      expandRunSeenRef.current = false
      setHoldingSectionMarks(true)
      if (foldReleaseTimerRef.current) clearTimeout(foldReleaseTimerRef.current)
      foldReleaseTimerRef.current = setTimeout(() => {
        foldReleaseTimerRef.current = 0
        expandRunSeenRef.current = false
        setHoldingSectionMarks(false)
      }, reducedMotion() ? 0 : (SPRING_SLIDE.duration + 80))
    } else if (section.collapsed) {
      expandRunSeenRef.current = false
      releaseSectionMarks()
    }
    return undefined
  }, [canLazyUnmount, wide, section.collapsed])
  useEffect(() => () => releaseSectionMarks(), [])
  useEffect(() => {
    if (!canLazyUnmount || !section.collapsed || settledCollapsedRef.current) return undefined
    const delay = reducedMotion() ? 0 : (SPRING_SLIDE.duration + 40)
    const id = setTimeout(() => {
      settledCollapsedRef.current = true
      setFoldTick(value => value + 1)
    }, delay)
    return () => clearTimeout(id)
  }, [canLazyUnmount, section.collapsed])
  const shouldRenderBody = !canLazyUnmount || !section.collapsed || !settledCollapsedRef.current
  useLayoutEffect(() => {
    renameDone.current = false
    if (renaming) {
      input.current?.focus()
      input.current?.select()
      return
    }
    if (restoreHeadFocus.current) {
      restoreHeadFocus.current = false
      head.current?.focus()
    }
  }, [renaming])
  const visibleEntries = useMemo(
    () => entries.filter(entry => !entry.item.hidden || (entry.kind === 'bot' && isMainOf(roster, entry.item.id))),
    [entries, roster],
  )
  const botsInSec = useMemo(() => {
    const seen = new Set()
    const list = []
    for (const entry of visibleEntries) {
      if (entry.kind === 'bot') {
        if (!seen.has(entry.item.id)) { seen.add(entry.item.id); list.push(entry.item) }
      } else if (entry.kind === 'room') {
        for (const memberId of entry.item.members ?? []) {
          const bot = roster.byId[memberId]
          if (bot && !seen.has(bot.id)) { seen.add(bot.id); list.push(bot) }
        }
      }
    }
    return list
  }, [visibleEntries, roster.byId])
  const sessionIds = useMemo(() => entries.flatMap(entrySessionIds), [entries])
  const activeSession = useSessions(list => sessionIds.find(id => (list.byId[id]?.retainedBy?.mainView ?? 0) > 0) ?? '')
  const openExtBotId = (rowProps.useUi ?? useNull)(state => state?.externalThread?.botId ?? null)
  const activeEntry = useMemo(() => {
    if (openExtBotId != null) return entries.find(entry => entry.kind === 'bot' && entry.item.id === openExtBotId)
    if (activeSession === '') return undefined
    return entries.find(entry => (
      entry.kind === 'bot' ? currentPart(entry.item) === activeSession
        : entry.kind === 'room' ? (entry.item.sessionId ?? entry.item.id) === activeSession
          : (entry.item.sessions ?? []).includes(activeSession)
    ))
  }, [entries, activeSession, openExtBotId])
  const shownEntries = useMemo(() => entries.filter(entry => (
    !entry.item.hidden || entry === activeEntry || (entry.kind === 'bot' && isMainOf(roster, entry.item.id))
  )), [entries, activeEntry, roster])
  const shownSessionIds = useMemo(() => shownEntries.flatMap(entrySessionIds), [shownEntries])
  const shownBotParts = useMemo(
    () => new Set(shownEntries.filter(entry => entry.kind === 'bot').map(entry => currentPart(entry.item))),
    [shownEntries],
  )
  const statusBits = useSessionStatus(map => JSON.stringify(shownSessionIds.map(id => [
    id,
    map.get(id)?.running === true ? 1 : 0,
    (!shownBotParts.has(id) && map.get(id)?.completionUnread === true) || map.get(id)?.pendingInteraction !== undefined ? 1 : 0,
  ])))
  const useReadSectionWork = useWork ?? useFalse
  const hasRoomWork = useReadSectionWork((work) => {
    const botIds = new Set(shownEntries.filter(e => e.kind === 'bot').map(e => e.item.id))
    const roomIds = new Set(shownEntries.filter(e => e.kind === 'room').map(e => e.item.id))
    return Object.entries(work.rooms ?? {}).some(([rId, list]) => (
      (roomIds.has(rId) && list.some(e => e.botId !== undefined)) || list.some(e => botIds.has(e.botId))
    ))
  })
  const parsedStatuses = useMemo(() => JSON.parse(statusBits), [statusBits])
  const sectionExtIndex = useExtensionRequestIndex(roster)
  const sectionExtBotIds = useMemo(() => {
    const ids = new Set()
    for (const entry of shownEntries) {
      if (entry.kind === 'bot' && !isMainOf(roster, entry.item.id)) ids.add(entry.item.id)
    }
    if (section.collapsed) {
      for (const bot of botsInSec) {
        if (!isMainOf(roster, bot.id)) ids.add(bot.id)
      }
    }
    return ids
  }, [shownEntries, botsInSec, section.collapsed, roster])
  const useReadSectionExtApprovals = useWork ?? useEmptyArrayJson
  const sectionExtApprovalsRaw = useReadSectionExtApprovals((work) => {
    if (!section.collapsed || sectionExtBotIds.size === 0) return '[]'
    const pairs = rootExternalApprovalThreadIdsByBot(work?.approvals, sectionExtBotIds)
    return pairs.length > 0 ? JSON.stringify(pairs) : '[]'
  })
  const sectionExtApprovalsByBot = useMemo(
    () => (sectionExtApprovalsRaw === '[]' ? null : new Map(JSON.parse(sectionExtApprovalsRaw))),
    [sectionExtApprovalsRaw],
  )
  const sectionExtSummaryByBot = useMemo(() => {
    if (!section.collapsed || sectionExtBotIds.size === 0) return null
    const map = new Map()
    for (const botId of sectionExtBotIds) {
      const summary = summarizeBotExternalThreads(botId, {
        roster,
        extIndex: sectionExtIndex,
        approvalThreadIds: sectionExtApprovalsByBot?.get(botId) ?? null,
      })
      if (summary.waitCount > 0 || summary.runningCount > 0) map.set(botId, summary)
    }
    return map.size > 0 ? map : null
  }, [section.collapsed, sectionExtBotIds, roster, sectionExtIndex, sectionExtApprovalsByBot])
  const hasAlert = shownEntries.some((entry) => {
    if (entry.kind === 'bot') {
      const botId = entry.item.id
      if (waitsOf(roster, { botId }).any) return true
      if ((sectionExtIndex.byBot[botId]?.length ?? 0) > 0) return true
      if ((roster.configProposals?.[botId] ?? EMPTY_LIST).some(p => p && !isRootExternalThreadProposal(p) && (p.status === 'pending' || (p.kind === 'access' && p.status === 'partially_approved' && Array.isArray(p.accessItems) && p.accessItems.some(i => i?.state === 'pending'))))) return true
      if (!isMainOf(roster, botId) && (sectionExtSummaryByBot?.get(botId)?.waitCount ?? 0) > 0) return true
      return false
    }
    if (entry.kind === 'room') {
      return waitsOf(roster, { roomId: entry.item.id }).any || (sectionExtIndex.byRoom[entry.item.id]?.length ?? 0) > 0
    }
    return false
  })
  const hasDmOrRoomWorking = hasRoomWork || parsedStatuses.some(([, run]) => run === 1)
  const hasExtWorking = Boolean(
    section.collapsed && !hasAlert && !hasDmOrRoomWorking && sectionExtSummaryByBot
    && shownEntries.some(entry => entry.kind === 'bot' && (sectionExtSummaryByBot.get(entry.item.id)?.runningCount ?? 0) > 0),
  )
  const hasWorking = hasDmOrRoomWorking || hasExtWorking
  const useReadSectionBotCompletions = useBotCompletions ?? useFalse
  const hasBotUnread = useReadSectionBotCompletions(unread => [...shownBotParts].some(id => id !== activeSession && unread[id] === true))
  const hasUnread = hasBotUnread || parsedStatuses.some(([id, , unread]) => unread === 1 && id !== activeSession)
    || shownEntries.some(entry => markedUnread[entry.item.id] === true && entry !== activeEntry)
  const statusKind = hasAlert ? 'alert' : hasWorking ? 'working' : hasUnread ? 'unread' : null
  const faces = section.collapsed && botsInSec.length > 0 ? pileFaces(botsInSec, roster, parsedStatuses, sectionExtSummaryByBot) : []
  const toggle = () => {
    void Promise.resolve(actions.saveSection({ id: section.id, collapsed: !section.collapsed })).catch(error => actions.reportError(error, 'section'))
  }
  const openSecMenu = (kind, x, y) => actions.openMenu({ kind, id: section.id, x, y })
  if (!wide) {
    if (section.collapsed) {
      const folderRoom = { id: section.id, name: section.name, members: botsInSec.map(bot => bot.id) }
      return h('div', { className: 'bt-rail-sec', 'data-sec-id': section.id },
        h('div', { className: 'bt-rail-sec-div', title: section.name, onClick: toggle },
          h('span', { className: 'bt-rail-sec-pill', style: section.color ? { background: inkFill(section.color) } : undefined })),
        h('button', {
          type: 'button', className: 'bt-rail-folder', 'aria-label': section.name, title: `${section.name} (${visibleEntries.length})`,
          'aria-current': activeEntry ? 'page' : undefined,
          onClick: toggle,
          onContextMenu: (event) => { event.preventDefault(); openSecMenu('section', event.clientX, event.clientY) },
        },
        botsInSec.length > 0 ? h(RoomAvatar, { room: folderRoom, roster, size: 38 }) : h(FolderIcon),
        statusKind ? h('span', { className: `bt-dot${statusKind === 'alert' ? ' bt-dot-wait' : ''}`, style: statusKind === 'working' ? { background: 'var(--bt-green)' } : undefined, 'aria-hidden': true }) : null))
    }
    return h(Fragment, null,
      h('div', { className: 'bt-rail-sec-div', 'data-sec-id': section.id, title: section.name, onClick: toggle },
        h('span', { className: 'bt-rail-sec-pill', style: section.color ? { background: inkFill(section.color) } : undefined })),
      entries.map(entry => renderSidebarEntry(entry, rowProps, markedUnread)))
  }
  const commitRename = (keep, refocus = false) => {
    if (renameDone.current) return
    renameDone.current = true
    restoreHeadFocus.current = refocus
    const value = input.current?.value ?? ''
    actions.endSectionRename()
    if (!keep || value.trim() === '' || value.trim() === section.name) return
    void Promise.resolve(actions.saveSection({ id: section.id, name: value.trim() })).catch(error => actions.reportError(error, 'section-rename'))
  }
  const boxDrop = dropTarget?.kind === 'section-box' && dropTarget.id === section.id
  const lineDrop = dropTarget?.kind === 'section-line' && dropTarget.id === section.id ? dropTarget.pos : undefined
  const headDraggable = canDragSection && !renaming && Boolean(onDragStartSec)
  return h('div', {
    className: 'bt-sec',
    'data-sec-id': section.id,
    'data-collapsed': section.collapsed ? 'true' : 'false',
    'data-dragging': dragging ? 'true' : undefined,
    'data-drop': boxDrop ? 'true' : undefined,
    'data-drop-pos': lineDrop,
    onDragOver: onDragOverSec ? event => onDragOverSec(event, section.id) : undefined,
    onDrop: onDropSec ? event => onDropSec(event, section.id) : undefined,
  },
  renaming
    ? h('div', { className: 'bt-sec-edit' },
        h('input', {
          ref: input, defaultValue: section.name, maxLength: 32, 'aria-label': t('Rename section'),
          onKeyDown: (event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') { event.preventDefault(); commitRename(true, true) }
            else if (event.key === 'Escape') { event.preventDefault(); commitRename(false, true) }
          },
          onBlur: () => commitRename(true, false),
        }))
    : h('div', { className: 'bt-sec-head-wrap' },
        h('button', {
          ref: head, type: 'button', className: 'bt-sec-head', 'aria-expanded': !section.collapsed,
          draggable: headDraggable ? true : undefined,
          onDragStart: headDraggable ? event => onDragStartSec(event, section.id) : undefined,
          onClick: toggle,
          onKeyDown: (event) => {
            if (event.key === 'F2') {
              event.preventDefault()
              event.stopPropagation()
              actions.beginSectionRename(section.id)
              return
            }
            if (headDraggable && onKeyDownSec) onKeyDownSec(event, section.id)
          },
          onContextMenu: (event) => { event.preventDefault(); event.stopPropagation(); openSecMenu('section', event.clientX, event.clientY) },
        },
        h('span', { className: 'bt-sec-chev', 'aria-hidden': true }, h(ChevronRightIcon)),
        section.color ? h('span', { className: 'bt-sec-dot', style: { background: inkFill(section.color) }, 'aria-hidden': true }) : null,
        h('span', { className: 'bt-sec-title' }, section.name),
        h('span', { className: 'bt-sec-count' }, visibleEntries.length),
        h('span', { className: 'bt-sec-tail' },
          section.collapsed && botsInSec.length > 0
            ? h('span', { className: 'bt-sec-pile', 'aria-hidden': true },
                faces.map(({ bot, title }) => h('span', { key: bot.id, className: 'bt-sec-pile-item', title }, h(BotMark, { bot, size: 18 }))),
                botsInSec.length > 3 ? h('span', { className: 'bt-sec-pile-more' }, `+${botsInSec.length - 3}`) : null)
            : null,
          section.collapsed && statusKind
            ? h('span', { className: 'bt-sec-status', 'data-kind': statusKind, 'aria-hidden': true }, statusKind === 'alert' ? '?' : null)
            : null)),
        h('span', { className: 'bt-sec-acts' },
          h('button', {
            type: 'button', className: 'bt-sec-act', 'aria-label': t('Add to {name}', { name: section.name }), title: t('Add to {name}', { name: section.name }),
            onClick: (event) => {
              event.stopPropagation()
              const rect = event.currentTarget.getBoundingClientRect()
              openSecMenu('section-add', rect.left, rect.bottom + 4)
            },
          }, h(PlusIcon)),
          h('button', {
            type: 'button', className: 'bt-sec-act', 'aria-label': t('{name} actions', { name: section.name }), title: t('{name} actions', { name: section.name }),
            onClick: (event) => {
              event.stopPropagation()
              const rect = event.currentTarget.getBoundingClientRect()
              openSecMenu('section', rect.left, rect.bottom + 4)
            },
          }, h(DotsIcon)))),
  h('div', {
    className: 'bt-sec-body',
    inert: section.collapsed ? true : undefined,
    'aria-hidden': section.collapsed ? true : undefined,
    onTransitionRun: (event) => {
      if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows' && !section.collapsed) {
        expandRunSeenRef.current = true
      }
    },
    onTransitionEnd: (event) => {
      if (event.target !== event.currentTarget || event.propertyName !== 'grid-template-rows') return
      if (!section.collapsed) {
        expandRunSeenRef.current = false
        releaseSectionMarks()
      } else if (!settledCollapsedRef.current) {
        settledCollapsedRef.current = true
        setFoldTick(value => value + 1)
      }
    },
    onTransitionCancel: (event) => {
      if (event.target !== event.currentTarget || event.propertyName !== 'grid-template-rows') return
      if (!section.collapsed && !expandRunSeenRef.current) return
      expandRunSeenRef.current = false
      releaseSectionMarks()
    },
  },
    h('div', { className: 'bt-sec-body-in' },
      shouldRenderBody ? entries.map(entry => renderSidebarEntry(entry, rowProps, markedUnread, rowDrag)) : null)))
})

// Layout Y of `row` inside `list`, walking through nested offsetParents such as
// `.bt-sec-body-in` (`position: relative`) while ignoring active transforms.
function topInList(row, list) {
  let top = 0
  let node = row
  while (node && node !== list) {
    top += node.offsetTop
    node = node.offsetParent
  }
  return node === list ? top : row.offsetTop
}

function useListGlide(listRef, layout, key, mounted = true) {
  const tops = useRef({ layout, map: new Map() })
  useLayoutEffect(() => {
    const list = mounted ? listRef.current : null
    if (!list) {
      tops.current = { layout, map: new Map() }
      return undefined
    }
    const measure = (animate) => {
      const next = new Map()
      const secDeltas = animate ? new Map() : null
      for (const row of list.querySelectorAll('[data-bot-id],[data-room-id],[data-agent-id],[data-sec-id]')) {
        if (row.closest?.('[aria-hidden="true"]')) continue
        const isSec = Boolean(row.dataset.secId)
        const id = isSec ? `sec:${row.dataset.secId}` : (row.dataset.botId ?? row.dataset.roomId ?? row.dataset.agentId)
        const top = topInList(row, list)
        next.set(id, top)
        if (animate) {
          const before = tops.current.map.get(id)
          if (before !== undefined) {
            const delta = before - top
            const parentSec = isSec ? null : row.closest?.('[data-sec-id]')
            const parentDelta = parentSec ? (secDeltas.get(parentSec) ?? 0) : 0
            const localDelta = delta - parentDelta
            if (isSec && Math.abs(delta) > 0.5) secDeltas.set(row, delta)
            if (Math.abs(localDelta) > 0.5) {
              for (const running of row.getAnimations?.() ?? []) {
                if (running.id === 'bt-list-glide') running.cancel()
              }
              row.animate?.(
                [{ transform: `translateY(${localDelta}px)` }, { transform: 'none' }],
                { duration: SPRING_GLIDE.duration, easing: SPRING_GLIDE.easing, id: 'bt-list-glide' },
              )
            }
          }
        }
      }
      tops.current = { layout, map: next }
    }
    if (reducedMotion()) {
      tops.current = { layout, map: new Map() }
      return undefined
    }
    const still = tops.current.layout !== layout || tops.current.map.size === 0
    // Keep baseline coordinates synced whenever height transitions (section fold,
    // DSH Agent drawer, preview wrap) shift rows without changing `key`.
    const foldingBodies = new Set()
    const isFolding = () => {
      for (const node of foldingBodies) {
        if (node.isConnected === false) foldingBodies.delete(node)
      }
      return foldingBodies.size > 0
    }
    let observer = null
    const observe = () => {
      if (typeof ResizeObserver !== 'function') return
      observer?.disconnect()
      observer = new ResizeObserver(() => {
        if (isFolding()) return
        if (tops.current.layout === layout && tops.current.map.size > 0 && !reducedMotion()) {
          measure(false)
        }
      })
      observer.observe(list)
      for (const child of list.children ?? []) observer.observe(child)
    }
    const onTransitionRun = (event) => {
      if (event.propertyName === 'grid-template-rows' && event.target) {
        foldingBodies.add(event.target)
      }
    }
    const finishFold = (event) => {
      if (event.propertyName !== 'grid-template-rows') return
      foldingBodies.delete(event.target)
      if (!isFolding() && tops.current.layout === layout && tops.current.map.size > 0 && !reducedMotion()) {
        measure(false)
      }
    }
    list.addEventListener?.('transitionrun', onTransitionRun)
    list.addEventListener?.('transitionend', finishFold)
    list.addEventListener?.('transitioncancel', finishFold)
    let frame = 0
    if (!still) {
      measure(true)
      observe()
    } else if (typeof requestAnimationFrame === 'function') {
      // Defer initial/layout-switch baseline capture past first paint so boot never
      // triggers a forced synchronous layout for rows that have no prior position to glide from.
      frame = requestAnimationFrame(() => {
        frame = 0
        measure(false)
        observe()
      })
    } else {
      measure(false)
      observe()
    }
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      foldingBodies.clear()
      observer?.disconnect()
      list.removeEventListener?.('transitionrun', onTransitionRun)
      list.removeEventListener?.('transitionend', finishFold)
      list.removeEventListener?.('transitioncancel', finishFold)
    }
  }, [layout, key, mounted])
}

// In the Bot view the left column is ours, drawn on <body> over the shell's
// collapsed sidebar: the open column or the avatar rail push the conversation
// over, the drawer floats above it. Its right edge drags the open width, and
// down to the rail.
function LeftColumn({ columnRef, mode, width, onGrip, leaving, children }) {
  return createPortal(h('div', { ref: columnRef, className: 'bt-leftcol', 'data-left': mode, 'data-leaving': leaving || undefined, 'aria-hidden': leaving || undefined, style: { width: `${width}px` } },
    children,
    h('div', { className: 'bt-leftcol-grip', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': t('Resize sidebar'), title: t('Resize sidebar'), onPointerDown: onGrip })), document.body)
}

// The top-left switch hides the whole column and brings it back. Under a
// Windows title bar it takes the shell's own place in the title band; elsewhere
// it shows only while the column is hidden, since the column's own top row
// carries it otherwise.
function TitleToggle({ hidden, mode, onToggle }) {
  if (typeof document === 'undefined') return null
  const titlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  if (!titlebar && !hidden) return null
  const label = t(hidden ? 'Expand sidebar' : 'Collapse sidebar')
  return createPortal(h('button', {
    type: 'button', className: titlebar ? 'bt-title-toggle' : 'bt-round bt-title-toggle', 'data-left': mode, 'aria-label': label, title: label, onClick: onToggle,
  }, h(SidebarIcon)), document.body)
}

// The Bot-API-down hint cannot send the user to Settings → Feedback: its
// diagnostics request needs the same API. What still works in this state is
// the last error this window recorded, and the engine's own startup output —
// its console, or the app's startup error box (#516). With no Bot team there is
// nothing to use on this surface, so the hint also offers the classic view.
const bootHint = () => {
  const last = clientErrors().at(-1)?.text
  return last === undefined
    ? t('The Bot team could not start. The engine’s startup output — its console, or the app’s startup error box — has the cause.')
    : t('The Bot team could not start. {error}. The engine’s startup output — its console, or the app’s startup error box — has the cause.', { error: last })
}

function BootFailed({ actions }) {
  return h('div', { className: 'bt-hint bt-boot-failed', role: 'alert' },
    h('div', null, bootHint()),
    typeof actions.setSurface === 'function'
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.setSurface('agent') }, t('Switch to classic Agent mode'))
      : null)
}

function switchLabel(label, count) {
  return count ? `${label} · ${t('Unread activity')}: ${count}` : label
}

function switchBadge(count) {
  return count ? h('span', { className: 'bt-return-dot', 'aria-hidden': true }) : null
}

export function TeamSidebar(props) {
  const { wide, useRoster, useUi, useSessions, actions } = props
  const listRef = useRef(null)
  const onListScroll = useAutoHideScrollbar()
  const roster = useRoster(value => value)
  const markedUnread = useUi(value => value.unread)
  const extraBotSessions = useMemo(() => botOwnedSessionIds(roster), [roster?.rooms, roster?.externalThreads])
  // The host status map includes the team's older parts, external threads, group member
  // sessions, and background tasks too; wait until the roster is ready before counting.
  const unreadIds = props.useSwitchStatus?.(map => {
    if (!roster?.ready) return '[]'
    const ids = []
    for (const [id, status] of map) {
      if (status?.completionUnread && !isBotRelatedSession(roster, id, extraBotSessions)) ids.push(id)
    }
    return JSON.stringify(ids)
  })
  const candidates = useMemo(() => JSON.parse(unreadIds ?? '[]'), [unreadIds])
  // DSH stores archive membership on the workspace registry, not the session row.
  const archivedIds = props.useWorkspaces?.(state => state.archivedSessionIds)
  const archived = useMemo(() => new Set(archivedIds), [archivedIds])
  const agentCount = useSessions(list => candidates.filter(id => {
    const row = list.byId[id]
    if (!row || row.archived || archived.has(id)) return false
    if (row.origin === 'subagent' || row.origin === 'side') return false
    if (hasBotRelatedAncestor(roster, list.byId, row, extraBotSessions)) return false
    return !row.blank || (row.retainedBy?.mainView ?? 0) > 0
  }).length)
  const agentLabel = switchLabel(t('Switch to classic Agent mode'), agentCount)
  const leftDrawer = useUi(value => value.leftDrawer === true)
  const details = useUi(value => value.details ?? null)
  const view = useUi(value => value.view ?? 'details')
  const panelYield = useUi(value => value.panelYield === true)
  const bootFailed = useUi(value => value.bootFailed === true)
  const renameSection = useUi(value => value.renameSection)
  const sectionFolds = useUi(value => value.sectionFolds)
  const inboxOpen = useUi(value => value.inbox === true)
  const workersOpen = useUi(value => value.workers != null)
  const toggleWorkers = () => (workersOpen ? actions.closeWorkers?.() : actions.openWorkers?.())
  props.useRegistry(value => value)
  const frameSnap = props.useFrame ? props.useFrame(value => value) : { viewport: typeof window === 'undefined' ? 0 : window.innerWidth, sidebarWidth: FALLBACK_SIDEBAR_WIDTH, collapsedWidth: 0 }
  const pref = props.useSidebarPref ? props.useSidebarPref(value => value) : 'open'
  const layout = frameLayout({
    viewport: frameSnap.viewport, sidebarWidth: frameSnap.sidebarWidth,
    pref, drawer: leftDrawer,
    panel: details ? { view, yielded: panelYield } : null,
  })
  // A drag of the column's edge shows where it would land, live; an explicit
  // hide takes precedence so toggling the sidebar mid-drag aborts the drag.
  const [drag, setDrag] = useState(null)
  const mode = layout.left === 'hidden' ? 'hidden' : (drag?.left ?? layout.left)
  // A hidden column stays mounted until the slide spring reaches rest; `shown` is
  // the last visible mode it slides out from.
  const leftColRef = useRef(null)
  const lastShownRef = useRef(mode === 'hidden' ? null : mode)
  if (mode !== 'hidden') lastShownRef.current = mode
  const [, setHiddenTick] = useState(0)
  const shown = mode !== 'hidden' ? mode : (lastShownRef.current ?? 'hidden')
  const leaving = mode === 'hidden' && lastShownRef.current !== null
  const wideContent = shown !== 'rail'
  const updated = useSessions(list => {
    const stamps = {}
    for (const id of list.ids) {
      const at = activityTime(list.byId[id]?.updatedAt)
      if (at > 0) stamps[id] = at
    }
    return JSON.stringify(stamps)
  })
  const order = useMemo(() => {
    const stamps = JSON.parse(updated)
    return orderedTeamEntries(roster, id => stamps[id])
  }, [roster, updated])
  const sections = useMemo(() => {
    const sections = roster.sections ?? []
    return sectionFolds ? sections.map(section => {
      const collapsed = sectionCollapsed(section, sectionFolds)
      return collapsed === section.collapsed ? section : { ...section, collapsed }
    }) : sections
  }, [roster.sections, sectionFolds])
  const sectionSet = useMemo(() => new Set(sections.map(sec => sec.id)), [sections])
  const ungrouped = useMemo(
    () => order.filter(entry => !entry.item.sectionId || !sectionSet.has(entry.item.sectionId)),
    [order, sectionSet],
  )
  const entriesBySection = useMemo(() => {
    const map = new Map()
    for (const entry of order) {
      const secId = entry.item.sectionId
      if (!secId || !sectionSet.has(secId)) continue
      let list = map.get(secId)
      if (!list) { list = []; map.set(secId, list) }
      list.push(entry)
    }
    return map
  }, [order, sectionSet])
  const main = roster.byId[roster.mainBotId]
  // In wide mode, section expand/collapse animates via CSS grid-template-rows; only
  // reorder/membership changes (and rail fold switches, which mount/unmount rows) glide.
  const glideKey = useMemo(
    () => `${sections.map(s => (wideContent ? s.id : `${s.id}:${s.collapsed ? 1 : 0}`)).join(',')}|${order.map(entry => `${entry.item.id}:${entry.item.sectionId ?? ''}`).join(',')}`,
    [sections, order, wideContent],
  )
  useListGlide(listRef, wideContent, glideKey, shown !== 'hidden')
  useLandOnMainBot(roster, useSessions, actions)
  const dragItemRef = useRef(null)
  const [dragItem, setDragItem] = useState(null)
  const [dropTarget, setDropTarget] = useState(null)
  const dragCtx = useRef(null)
  dragCtx.current = { order, sections, sectionSet, actions, readOnly: Boolean(roster.readOnly) }
  const clearDrag = useCallback(() => {
    dragItemRef.current = null
    setDragItem(null)
    setDropTarget(null)
  }, [])
  const updateDrop = useCallback((next) => {
    setDropTarget(prev => {
      if (prev === next) return prev
      if (prev && next && prev.kind === next.kind && prev.id === next.id && prev.pos === next.pos) return prev
      return next
    })
  }, [])
  const ownerSectionOf = (entry, secSet) => (entry.item.sectionId && secSet.has(entry.item.sectionId) ? entry.item.sectionId : null)
  const pinnedIdsIn = (list, secSet, secId, keepIds) => list
    .filter(entry => entry.item.pinned === true && (!entry.item.hidden || keepIds?.has(entry.item.id)) && ownerSectionOf(entry, secSet) === secId)
    .map(entry => entry.item.id)
  const onDragStart = useCallback((event, id) => {
    const ctx = dragCtx.current
    if (!ctx || ctx.readOnly) return
    const entry = ctx.order.find(item => item.item.id === id)
    if (!entry) return
    const payload = { kind: 'entry', id, pinned: entry.item.pinned === true, sectionId: ownerSectionOf(entry, ctx.sectionSet) }
    dragItemRef.current = payload
    setDragItem(payload)
    event.dataTransfer?.setData?.('text/plain', id)
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
  }, [])
  const onDragOverRow = useCallback((event, targetId) => {
    const active = dragItemRef.current
    const ctx = dragCtx.current
    if (!active || active.kind !== 'entry' || !active.pinned || !ctx || ctx.readOnly) return
    const target = ctx.order.find(item => item.item.id === targetId)
    if (!target || target.item.pinned !== true) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    if (active.id === targetId) { updateDrop(null); return }
    const pos = dropHalf(event)
    const targetSec = ownerSectionOf(target, ctx.sectionSet)
    const ids = pinnedIdsIn(ctx.order, ctx.sectionSet, targetSec, new Set([active.id, targetId]))
    const next = reorderIdList(ids, active.id, targetId, pos)
    updateDrop(next ? { kind: 'row-line', id: targetId, pos } : null)
  }, [updateDrop])
  const onDropRow = useCallback((event, targetId) => {
    const active = dragItemRef.current
    const ctx = dragCtx.current
    if (!active || active.kind !== 'entry' || !active.pinned || !ctx || ctx.readOnly) return
    const target = ctx.order.find(item => item.item.id === targetId)
    if (!target || target.item.pinned !== true) return
    event.preventDefault()
    event.stopPropagation()
    const pos = dropHalf(event)
    const targetSec = ownerSectionOf(target, ctx.sectionSet)
    const ids = pinnedIdsIn(ctx.order, ctx.sectionSet, targetSec, new Set([active.id, targetId]))
    const next = reorderIdList(ids, active.id, targetId, pos)
    clearDrag()
    if (!next) return
    void Promise.resolve(ctx.actions.reorderPinned({ moveId: active.id, targetId, position: pos, sectionId: targetSec, baseOrder: ids }))
      .catch(error => ctx.actions.reportError(error, 'pin-order'))
  }, [clearDrag])
  const onKeyDownRow = useCallback((event, id) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const ctx = dragCtx.current
    if (!ctx || ctx.readOnly) return
    const entry = ctx.order.find(item => item.item.id === id)
    if (!entry || entry.item.pinned !== true) return
    const secId = ownerSectionOf(entry, ctx.sectionSet)
    const ids = pinnedIdsIn(ctx.order, ctx.sectionSet, secId, new Set([id]))
    const index = ids.indexOf(id)
    const targetIndex = event.key === 'ArrowUp' ? index - 1 : index + 1
    if (index < 0 || targetIndex < 0 || targetIndex >= ids.length) return
    event.preventDefault()
    event.stopPropagation()
    const targetId = ids[targetIndex]
    const position = event.key === 'ArrowUp' ? 'before' : 'after'
    void Promise.resolve(ctx.actions.reorderPinned({ moveId: id, targetId, position, sectionId: secId, baseOrder: ids }))
      .catch(error => ctx.actions.reportError(error, 'pin-order'))
  }, [])
  const onDragStartSec = useCallback((event, secId) => {
    const ctx = dragCtx.current
    if (!ctx || ctx.readOnly || ctx.sections.length < 2) return
    event.stopPropagation()
    const payload = { kind: 'section', id: secId }
    dragItemRef.current = payload
    setDragItem(payload)
    event.dataTransfer?.setData?.('text/plain', secId)
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
  }, [])
  const onKeyDownSec = useCallback((event, secId) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const ctx = dragCtx.current
    if (!ctx || ctx.readOnly || ctx.sections.length < 2) return
    const ids = ctx.sections.map(s => s.id)
    const index = ids.indexOf(secId)
    const targetIndex = event.key === 'ArrowUp' ? index - 1 : index + 1
    if (index < 0 || targetIndex < 0 || targetIndex >= ids.length) return
    event.preventDefault()
    event.stopPropagation()
    const next = reorderIdList(ids, secId, ids[targetIndex], event.key === 'ArrowUp' ? 'before' : 'after')
    if (!next) return
    void Promise.resolve(ctx.actions.reorderSections(next)).catch(error => ctx.actions.reportError(error, 'section'))
  }, [])
  const onDragOverSec = useCallback((event, secId) => {
    const active = dragItemRef.current
    const ctx = dragCtx.current
    if (!active || !ctx || ctx.readOnly) return
    if (active.kind === 'section') {
      if (secId === '__none__') { updateDrop(null); return }
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      if (active.id === secId) { updateDrop(null); return }
      const pos = dropHalf(event)
      const next = reorderIdList(ctx.sections.map(s => s.id), active.id, secId, pos)
      updateDrop(next ? { kind: 'section-line', id: secId, pos } : null)
      return
    }
    const destSec = secId === '__none__' ? null : secId
    if ((active.sectionId ?? null) === destSec) { updateDrop(null); return }
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    updateDrop({ kind: 'section-box', id: secId })
  }, [updateDrop])
  const onDropSec = useCallback((event, secId) => {
    const active = dragItemRef.current
    const ctx = dragCtx.current
    if (!active || !ctx || ctx.readOnly) return
    if (active.kind === 'section') {
      if (!secId) { clearDrag(); return }
      event.preventDefault()
      const pos = dropHalf(event)
      const next = reorderIdList(ctx.sections.map(s => s.id), active.id, secId, pos)
      clearDrag()
      if (!next) return
      void Promise.resolve(ctx.actions.reorderSections(next)).catch(error => ctx.actions.reportError(error, 'section'))
      return
    }
    event.preventDefault()
    const id = active.id
    const sameSec = (active.sectionId ?? null) === (secId ?? null)
    clearDrag()
    if (!id || sameSec) return
    void Promise.resolve(ctx.actions.setFlags(id, { sectionId: secId })).catch(error => ctx.actions.reportError(error, 'section'))
    if (secId && ctx.sections.find(s => s.id === secId)?.collapsed) {
      void Promise.resolve(ctx.actions.saveSection({ id: secId, collapsed: false })).catch(() => {})
    }
  }, [clearDrag])

  // Our column pushes the conversation over by what it takes beyond the shell's
  // collapsed track; a drawer floats over the rail's place, so it pushes as much
  // as the rail and the chat stays put when it opens or closes.
  const openWidth = drag?.width ?? frameSnap.sidebarWidth
  const ourWidth = shown === 'rail' ? RAIL_WIDTH : openWidth
  const pushed = mode === 'open' ? openWidth : mode === 'hidden' ? 0 : RAIL_WIDTH
  const collapsedWidth = frameSnap.collapsedWidth ?? 0
  const targetMargin = Math.max(0, pushed - collapsedWidth)
  const targetSlide = mode === 'hidden' ? 0 : (mode === 'rail' ? RAIL_WIDTH : openWidth)
  const settleTimer = useRef(0)
  const springTimer = useRef(0)
  const activeDrag = useRef(null)
  const dragRef = useRef(drag)
  dragRef.current = drag
  const collapsedWidthRef = useRef(collapsedWidth)
  collapsedWidthRef.current = collapsedWidth
  const modeRef = useRef(mode)
  modeRef.current = mode
  // The host can fold its own sidebar track after this commit has painted. Follow
  // the rendered overlap instead of the collapsed-width snapshot (#936): adding the
  // visible overlap to the inset already applied converges without overshooting.
  const correctRoom = () => {
    const m = modeRef.current
    const state = slideRef.current
    if (typeof document === 'undefined' || (m !== 'open' && m !== 'rail') || activeDrag.current || state?.springs?.isRunning()) return
    const panel = document.querySelector?.('.bt-leftcol')
    const column = document.querySelector?.('[data-bt-center]')
    if (!panel || !column) return
    const current = parseFloat(document.defaultView?.getComputedStyle(column).marginLeft) || 0
    const next = measuredLeftInset(panel.getBoundingClientRect().right, column.getBoundingClientRect().left, current)
    if (next - current < 0.5) return
    if (state) state.finalMargin = next
    chatRoom.setLeft(next)
  }
  // One critically damped spring drives .bt-leftcol's transform, _centerCol's
  // left margin, and any open .bt-pane in the exact same animation frame commit.
  // Keeping all three on the same frame prevents the compositor thread from
  // running ahead of main-thread layout (which previously detached the scrollbar
  // and painted the transparent macOS sidebar over the chat) and lets mid-flight
  // reversals turn smoothly with preserved velocity.
  const slideRef = useRef(null)
  if (slideRef.current === null) {
    const snapPx = (value) => {
      const dpr = (typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0) ? window.devicePixelRatio : 1
      return Math.round(value * dpr) / dpr
    }
    const state = {
      initialized: false,
      prevHidden: false,
      prevViewport: 0,
      docked: shown !== 'drawer',
      collapsedWidth,
      width: ourWidth,
      finalMargin: targetMargin,
      finalPushed: pushed,
      activeCols: [],
      activePanes: [],
      drawerLayout: false,
      holdingMarks: false,
      lastTx: null,
      lastMargin: null,
      lastPaneLeft: null,
      snapPx,
      setHoldingMarks(on) {
        if (on === state.holdingMarks) return
        state.holdingMarks = on
        if (on) suspendLiveMarks()
        else resumeLiveMarks()
      },
      clearInline(restorePanes) {
        for (const col of state.activeCols) {
          if (col.dataset) delete col.dataset.btSliding
          chatRoom.setColumnLeft(col, null)
        }
        state.activeCols = []
        for (const pane of state.activePanes) {
          if (restorePanes && pane.isConnected) pane.style.left = `${state.finalPushed}px`
        }
        state.activePanes = []
        state.lastTx = null
        state.lastMargin = null
        state.lastPaneLeft = null
      },
      settle() {
        state.springs.stop()
        state.setHoldingMarks(false)
        if (typeof document !== 'undefined') chatRoom.setLeft(state.finalMargin)
        state.clearInline(true)
        const col = leftColRef.current
        if (col) {
          delete col.dataset.sliding
          col.style.transform = modeRef.current === 'hidden' ? `translate3d(${-state.width}px,0,0)` : ''
        }
        state.springs.seed({
          slide: modeRef.current === 'hidden' ? 0 : state.width,
          margin: state.finalMargin,
          pane: state.finalPushed,
        })
      },
      stop(clearDom) {
        state.springs.stop()
        state.setHoldingMarks(false)
        if (!clearDom) return
        state.clearInline(false)
        const col = leftColRef.current
        if (col) {
          delete col.dataset.sliding
          col.style.transform = ''
        }
      },
      springs: null,
    }
    state.springs = liveSprings((values, moving) => {
      const col = leftColRef.current
      const width = state.width
      if (moving) {
        const slide = Math.max(0, Math.min(width, snapPx(values.slide)))
        const tx = Math.min(0, slide - width)
        // When docked, derive margin directly from slide so a host with a non-zero
        // collapsed track (e.g. 56px) stays flush with the column's right edge.
        const margin = state.docked
          ? Math.max(0, snapPx(slide - state.collapsedWidth))
          : Math.max(0, snapPx(values.margin))
        const paneLeft = state.docked ? slide : Math.max(0, snapPx(values.pane))
        if (col && tx !== state.lastTx) {
          state.lastTx = tx
          col.dataset.sliding = ''
          col.style.transform = `translate3d(${tx}px,0,0)`
        }
        if (margin !== state.lastMargin) {
          state.lastMargin = margin
          if (state.activeCols.length > 0) {
            for (const center of state.activeCols) {
              chatRoom.setColumnLeft(center, margin, { mirrorVar: state.drawerLayout })
            }
          } else if (typeof document !== 'undefined') {
            chatRoom.setLeft(margin)
          }
        }
        if (paneLeft !== state.lastPaneLeft) {
          state.lastPaneLeft = paneLeft
          for (const pane of state.activePanes) pane.style.left = `${paneLeft}px`
        }
        return
      }
      if (typeof document !== 'undefined') chatRoom.setLeft(state.finalMargin)
      state.clearInline(true)
      if (col) {
        delete col.dataset.sliding
        // Keep the column parked off-screen until React unmounts it on hide.
        col.style.transform = modeRef.current === 'hidden' ? `translate3d(${-width}px,0,0)` : ''
      }
      state.setHoldingMarks(false)
      correctRoom()
      if (modeRef.current === 'hidden' && lastShownRef.current !== null) {
        lastShownRef.current = null
        setHiddenTick(value => value + 1)
      }
    })
    slideRef.current = state
  }
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    const state = slideRef.current
    const current = activeDrag.current
    let abortedDrag = false
    if (current !== null && (mode === 'hidden' || (current.settling && (mode !== current.landedMode || pushed !== current.landedPushed)))) {
      current.cancel(false)
      abortedDrag = true
    }
    const docked = shown !== 'drawer'
    chatRoom.setLeftInset(mode === 'hidden' ? 0 : pushed)
    if (activeDrag.current !== null) {
      state.springs.seed({ slide: targetSlide, margin: targetMargin, pane: pushed })
      state.docked = docked
      state.collapsedWidth = collapsedWidth
      state.width = ourWidth
      state.finalMargin = targetMargin
      state.finalPushed = pushed
      state.prevHidden = mode === 'hidden'
      state.prevViewport = frameSnap.viewport
      chatRoom.setLeft(targetMargin)
      return
    }
    const isHidden = mode === 'hidden'
    const col = leftColRef.current
    const curves = { slide: SPRING_SLIDE, margin: SPRING_SLIDE, pane: SPRING_SLIDE }
    if (!state.initialized) {
      state.initialized = true
      state.prevHidden = isHidden
      state.prevViewport = frameSnap.viewport
      state.docked = docked
      state.collapsedWidth = collapsedWidth
      state.width = ourWidth
      state.finalMargin = targetMargin
      state.finalPushed = pushed
      state.springs.set({ slide: targetSlide, margin: targetMargin, pane: pushed }, curves, true)
      return
    }
    const hiddenChanged = isHidden !== state.prevHidden
    const viewportChanged = frameSnap.viewport !== state.prevViewport
    state.prevHidden = isHidden
    state.prevViewport = frameSnap.viewport
    state.docked = docked
    state.collapsedWidth = collapsedWidth
    state.width = ourWidth
    state.finalMargin = targetMargin
    state.finalPushed = pushed
    const inFlight = state.springs.isRunning()
    const canAnimate = typeof requestAnimationFrame === 'function' && !reducedMotion() && !viewportChanged
    if (abortedDrag && col) {
      // Reconcile any direct DOM width written by startDrag before the slide starts.
      col.style.width = `${ourWidth}px`
    }
    if (!canAnimate || (!hiddenChanged && !inFlight)) {
      state.springs.set({ slide: targetSlide, margin: targetMargin, pane: pushed }, curves, true)
      return
    }
    // If an active or settling drag was aborted by hiding, seed from the reconciled
    // column width so .bt-leftcol width, state.width, and _centerCol margin match 1:1.
    if (abortedDrag) {
      const startPushed = docked ? ourWidth : RAIL_WIDTH
      const startMargin = Math.max(0, startPushed - collapsedWidth)
      state.springs.seed({ slide: ourWidth, margin: startMargin, pane: startPushed })
      chatRoom.setLeft(startMargin)
    }
    const nextCols = chatRoom.columns()
    for (const prevCol of state.activeCols) {
      if (!nextCols.includes(prevCol)) {
        if (prevCol.dataset) delete prevCol.dataset.btSliding
        chatRoom.setColumnLeft(prevCol, null)
      }
    }
    state.activeCols = nextCols
    for (const center of state.activeCols) {
      if (center.dataset) center.dataset.btSliding = ''
    }
    state.drawerLayout = document.documentElement?.getAttribute?.('data-dsh-app-layout') === 'drawer'
    state.lastTx = null
    state.lastMargin = null
    state.lastPaneLeft = null
    state.setHoldingMarks(true)
    state.activePanes = [...document.querySelectorAll('.bt-pane')]
    // Keep open panes pinned at the spring's current edge before first paint, since
    // Overlays already updated their React `left` prop to the final target in this commit.
    const liveNow = state.springs.current()
    if (liveNow !== null && state.activePanes.length > 0) {
      const paneNow = docked
        ? Math.max(0, Math.min(ourWidth, state.snapPx(liveNow.slide)))
        : Math.max(0, state.snapPx(liveNow.pane))
      for (const pane of state.activePanes) pane.style.left = `${paneNow}px`
    }
    if (!isHidden && !inFlight && col) {
      col.dataset.sliding = ''
      col.style.transform = `translate3d(${-ourWidth}px,0,0)`
    }
    state.springs.set({ slide: targetSlide, margin: targetMargin, pane: pushed }, curves, false)
  }, [mode, shown, ourWidth, pushed, targetMargin, targetSlide, collapsedWidth, frameSnap.viewport])
  // Follow the host frame after a mode switch: the shell may fold its sidebar track
  // after our first paint, and a panel settle can move the column again. Observing
  // the real boxes keeps the conversation clear (#936).
  useEffect(() => {
    if (typeof document === 'undefined' || (mode !== 'open' && mode !== 'rail')) return
    correctRoom()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(correctRoom) : null
    if (observer) for (const el of document.querySelectorAll('.bt-leftcol,[data-bt-center]')) observer.observe(el)
    // The host can fold its sidebar track after this paint; recheck once it settles.
    const timer = setTimeout(correctRoom, 500)
    return () => {
      observer?.disconnect()
      clearTimeout(timer)
    }
  }, [mode, shown, pushed, ourWidth, frameSnap.viewport])

  useEffect(() => () => {
    activeDrag.current?.cancel(false)
    slideRef.current?.stop(true)
    if (typeof document !== 'undefined') {
      chatRoom.setLeft(null)
      chatRoom.setLeftInset(0)
    }
  }, [])

  // The edge drag: live while the pointer moves, the column's new state on release.
  // Per frame the drag writes the column's own inline style and each conversation
  // column's inline margin — the same path the panel's resize takes — so nothing
  // re-renders or restyles the chat while the pointer moves. A render only happens
  // when the drag crosses the rail's snap line, and the spring (`data-folding`)
  // rides that switch alone: it comes off when the switch settles, so a drag that
  // keeps going afterwards follows the cursor frame by frame again.
  const startDrag = (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    slideRef.current?.settle()
    activeDrag.current?.cancel(false)
    const grip = event.currentTarget
    const column = grip.parentElement
    // A re-grab can land while a previous spring still stands: the new drag owns
    // the column from here, so its fold state starts clean.
    delete column.dataset.folding
    grip.setPointerCapture?.(event.pointerId)
    chatRoom.hold(true)
    const columns = chatRoom.columns()
    for (const col of columns) col.style.setProperty('transition', 'none', 'important')
    const panes = [...document.querySelectorAll('.bt-pane')]
    const drawerLayout = document.documentElement?.getAttribute?.('data-dsh-app-layout') === 'drawer'
    let holdingDragMarks = false
    const holdDragMarks = (on) => {
      if (on === holdingDragMarks) return
      holdingDragMarks = on
      if (on) suspendLiveMarks()
      else resumeLiveMarks()
    }
    let last = null
    let liveLeft = mode
    let done = false
    const write = (at) => {
      const width = at.left === 'rail' ? RAIL_WIDTH : at.width
      column.style.width = `${width}px`
      column.style.setProperty('--bt-lc-w', `${width}px`)
      const occupied = at.left === 'open' ? width : RAIL_WIDTH
      const push = Math.max(0, occupied - collapsedWidthRef.current)
      for (const col of columns) chatRoom.setColumnLeft(col, push, { mirrorVar: drawerLayout })
      for (const pane of panes) pane.style.left = `${occupied}px`
    }
    // A snap crossing arms the spring for the switch's glide; the timer takes it
    // back off once the switch has had its duration, or immediately if the pointer
    // keeps resizing the open column past its minimum width.
    let springUntil = 0
    const springOff = () => {
      if (springTimer.current) { clearTimeout(springTimer.current); springTimer.current = 0 }
      springUntil = 0
      delete column.dataset.folding
      holdDragMarks(false)
      for (const col of columns) {
        if (col.dataset) delete col.dataset.btSliding
        col.style.setProperty('transition', 'none', 'important')
      }
    }
    const springOn = () => {
      column.dataset.folding = ''
      holdDragMarks(true)
      for (const col of columns) {
        if (col.dataset) col.dataset.btSliding = ''
        col.style.setProperty('transition', `margin-left ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing}`, 'important')
      }
      springUntil = performance.now() + SPRING_SLIDE.duration
      if (springTimer.current) clearTimeout(springTimer.current)
      springTimer.current = setTimeout(springOff, SPRING_SLIDE.duration)
    }
    const track = (x) => {
      const prev = last
      last = dragColumn(x, window.innerWidth)
      if (last.left !== liveLeft) {
        liveLeft = last.left
        if (!reducedMotion()) springOn()
        setDrag(last)
      } else if (springUntil > 0 && prev !== null && last.left !== 'rail' && last.width !== prev.width) {
        springOff()
      }
      write(last)
    }
    const onMove = (move) => track(move.clientX)
    const ends = ['pointerup', 'pointercancel', 'lostpointercapture']
    // The rules and props take the landed geometry back over; while the fold's
    // spring still runs this waits it out so the landing does not snap. The
    // inline `width` stays: it is the landed geometry, and React writes its width
    // prop only when the value changes, so removing it would leave the edge at
    // its CSS fallback (57px on the rail).
    const dragState = {
      settling: false,
      landedMode: null,
      landedPushed: null,
      cancel(commitLanded) {
        if (!done) {
          done = true
          grip.removeEventListener('pointermove', onMove)
          for (const name of ends) grip.removeEventListener(name, onEnd)
          if (dragRef.current !== null) setDrag(null)
        }
        if (settleTimer.current) { clearTimeout(settleTimer.current); settleTimer.current = 0 }
        if (springTimer.current) { clearTimeout(springTimer.current); springTimer.current = 0 }
        if (activeDrag.current === dragState) activeDrag.current = null
        if (commitLanded && column.isConnected && !column.hasAttribute('data-leaving') && modeRef.current !== 'hidden' && dragState.landedPushed !== null) {
          chatRoom.setLeft(Math.max(0, dragState.landedPushed - collapsedWidthRef.current))
        }
        holdDragMarks(false)
        for (const col of columns) {
          if (col.dataset) delete col.dataset.btSliding
          chatRoom.setColumnLeft(col, null)
          col.style.removeProperty('transition')
        }
        column.style.removeProperty('--bt-lc-w')
        delete column.dataset.folding
        chatRoom.hold(false)
      },
    }
    activeDrag.current = dragState
    const onEnd = (end) => {
      if (done) return
      done = true
      if (end.type === 'pointerup') track(end.clientX)
      grip.removeEventListener('pointermove', onMove)
      for (const name of ends) grip.removeEventListener(name, onEnd)
      setDrag(null)
      if (last === null) { dragState.cancel(false); return }
      // The drag is the latest explicit gesture: it takes back a yielded panel's room.
      actions.setPanelYield?.(false)
      if (last.left === 'rail') { actions.setLeftDrawer?.(false); actions.setSidebarPref?.('rail') }
      else {
        actions.setSidebarWidth?.(last.width)
        actions.setSidebarPref?.('open')
        actions.setLeftDrawer?.(last.left === 'drawer')
      }
      dragState.settling = true
      dragState.landedMode = last.left
      dragState.landedPushed = last.left === 'open' ? last.width : RAIL_WIDTH
      if (springUntil === 0) dragState.cancel(true)
      else settleTimer.current = setTimeout(() => dragState.cancel(true), Math.max(0, springUntil - performance.now()) + 60)
    }
    grip.addEventListener('pointermove', onMove)
    for (const name of ends) grip.addEventListener(name, onEnd)
  }

  // In the Bot view the shell's own sidebar stays collapsed under our column. A
  // flip we did not ask for is the user's own switch gesture (the shell's button
  // or shortcut where it still reaches), unless the width just crossed the
  // shell's auto-collapse line, which re-applies the shell's own rule.
  const dsh = useRef(null)
  const requested = useRef(false)
  const collapseRetries = useRef(0)
  const retryScope = useRef({ wide, collapsed: frameSnap.collapsed })
  // The request mark always lapses on its own: a re-render before the shell's
  // flip must not leave it set, or the user's next switch would read as ours.
  // A lapse checks the shell again, since our flip and another one landing in
  // the same frame cancel out and no flip arrives to settle it.
  const requestLapse = useRef(0)
  const [lapsed, setLapsed] = useState(0)
  useEffect(() => () => clearTimeout(requestLapse.current), [])
  // The window's own resize event lands before the shell's next-frame measure,
  // so it dates a width change even while our frame source still holds the old one.
  const resizedAt = useRef(0)
  useEffect(() => {
    const onResize = () => { resizedAt.current = performance.now() }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const quiet = (on) => {
    // Our own collapse of the shell's sidebar lands at once: its slide would drag
    // the conversation across under our column.
    if (on) document.documentElement.setAttribute('data-bt-collapsing', '')
    else document.documentElement.removeAttribute('data-bt-collapsing')
  }
  useEffect(() => () => quiet(false), [])
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof actions.toggleSidebar !== 'function') return undefined
    const scope = retryScope.current
    if (scope.wide !== wide || scope.collapsed !== frameSnap.collapsed) {
      retryScope.current = { wide, collapsed: frameSnap.collapsed }
      collapseRetries.current = 0
    }
    const collapsed = dshCollapsed() ?? (props.useFrame ? frameSnap.collapsed : !wide)
    const prev = dsh.current
    const viewport = window.innerWidth
    dsh.current = { collapsed, viewport }
    if (prev !== null && collapsed !== prev.collapsed) {
      if (requested.current) requested.current = false
      else if (!collapsed && userSidebarToggle({ before: prev, after: { collapsed, viewport }, sinceResize: performance.now() - resizedAt.current })) {
        toggleRef.current()
      }
    }
    if (collapsed) {
      clearTimeout(requestLapse.current)
      requested.current = false
      collapseRetries.current = 0
      quiet(false)
      return undefined
    }
    if (requested.current || collapseRetries.current >= MAX_COLLAPSE_RETRIES) return undefined
    collapseRetries.current += 1
    requested.current = true
    quiet(true)
    actions.toggleSidebar()
    clearTimeout(requestLapse.current)
    requestLapse.current = setTimeout(() => { requested.current = false; quiet(false); setLapsed(value => value + 1) }, 300)
    return undefined
  }, [wide, frameSnap.viewport, frameSnap.collapsed, lapsed])

  // The drawer closes on a row pick, on Escape and on a press outside it.
  useEscape(() => actions.setLeftDrawer?.(false), mode === 'drawer')
  useEffect(() => {
    if (mode !== 'drawer') return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && event.target.closest('.bt-leftcol')) return
      actions.setLeftDrawer?.(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('mousedown', onDown) }
  }, [mode])

  const leftDrawerRef = useRef(leftDrawer)
  leftDrawerRef.current = leftDrawer
  const rowActions = useMemo(() => {
    const navigate = (open, id) => {
      const result = open(id)
      if (leftDrawerRef.current) actions.setLeftDrawer?.(false)
      return result
    }
    return {
      ...actions,
      openSession: id => navigate(actions.openSession, id),
      openInbox: () => {
        const result = actions.openInbox?.()
        if (leftDrawerRef.current) actions.setLeftDrawer?.(false)
        return result
      },
    }
  }, [actions])
  const useBotCompletions = props.useBotCompletions ?? useFalse
  const rowProps = useMemo(
    () => ({ roster, actions: rowActions, useSessions, useUi, useBotCompletions, useSessionStatus: props.useSessionStatus, useSessionRetainInfo: props.useSessionRetainInfo, useActivity: props.useActivity, useWork: props.useWork, wide: wideContent }),
    [roster, rowActions, useSessions, useUi, useBotCompletions, props.useSessionStatus, props.useSessionRetainInfo, props.useActivity, props.useWork, wideContent],
  )
  // Typing while the sidebar has focus starts a search.
  const typeToSearch = (event) => {
    if (event.defaultPrevented || event.key.length !== 1 || event.key === ' ' || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.target instanceof Element && event.target.closest('input,textarea,[contenteditable]')) return
    event.preventDefault()
    actions.openPalette(event.key)
  }
  // The switch (top-left button, the shortcut) hides the whole column or brings
  // back the one it hid.
  const onToggle = () => actions.toggleLeftHidden?.()
  // The shell's sidebar shortcut is caught on its way down, before the shell's
  // own listener on window sees it: left to the shell, it would expand the shell's
  // sidebar first and our sync would pull it back, a visible flash.
  const toggleRef = useRef(onToggle)
  toggleRef.current = onToggle
  useEffect(() => {
    const onKey = (event) => {
      if (event.defaultPrevented || event.isComposing || !pressesShellShortcut(event, 'sidebar.left.toggle')) return
      if (event.target instanceof Element && event.target.closest('.xterm')) return
      if (document.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      toggleRef.current()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])
  const workerLabel = typeof window !== 'undefined' && !window.dshDesktop ? [t('Work items'), t('Desktop')].join(' · ') : t('Work items')
  const top = wideContent
    ? h('div', { className: 'bt-side-top', role: 'group', 'aria-label': 'DK Bots' },
        sideTip(t('Inbox'), h(InboxEntry, { roster, open: inboxOpen, actions: rowActions })),
        sideTip(workerLabel, h(WorkerEntry, { open: workersOpen, onClick: toggleWorkers })),
        sideTip(t('Search'), h('button', { type: 'button', className: 'bt-round', 'aria-label': t('Search'), onClick: () => actions.openPalette() }, h(SearchIcon))),
        sideTip(t('New…'), h('button', { type: 'button', className: 'bt-round', 'aria-label': t('New…'), onClick: () => actions.openNewChat('new') }, h(PlusIcon))),
        sideTip(t('Collapse sidebar'), h('button', { type: 'button', className: 'bt-round bt-side-collapse', 'aria-label': t('Collapse sidebar'), onClick: onToggle }, h(SidebarIcon))))
    : h('div', { className: 'bt-rail-top' },
        h('button', { type: 'button', className: 'bt-round bt-side-collapse', 'aria-label': t('Collapse sidebar'), title: t('Collapse sidebar'), onClick: onToggle }, h(SidebarIcon)),
        main ? h(BotRow, { ...rowProps, bot: main, marked: markedUnread[main.id] === true }) : roster.ready ? null : bootFailed ? h(BootFailed, { actions }) : h('div', { className: 'bt-hint' }, t('Setting up your Main Bot…')),
        h('span', { className: 'bt-rail-sep', 'aria-hidden': true }))
  const returnToAgent = typeof actions.setSurface === 'function'
    ? h('button', {
        type: 'button', className: 'bt-return bt-return-agent', title: wideContent ? undefined : agentLabel,
        'aria-label': agentLabel, onClick: event => props.switchFromIcon ? props.switchFromIcon('agent', event.currentTarget) : actions.setSurface('agent'),
      }, h(FishLogo, { size: 24 }), switchBadge(agentCount))
    : null
  const foot = wideContent
    ? h('div', { className: 'bt-leftcol-foot' },
        returnToAgent && sideTip(agentLabel, returnToAgent, 'top'),
        sideTip(t('Settings and more'), h(AccountLauncher, { seat: false, roster, actions, label: t('Settings and more') }), 'top'),
        props.renderFooterActions?.(wideContent))
    : h('div', { className: 'bt-leftcol-foot bt-leftcol-foot-rail' },
        h(InboxEntry, { roster, open: inboxOpen, rail: true, actions: rowActions }),
        h(WorkerEntry, { open: workersOpen, rail: true, onClick: toggleWorkers }),
        h('button', { type: 'button', className: 'bt-round', 'aria-label': t('New…'), title: t('New…'), onClick: () => actions.openNewChat('new') }, h(PlusIcon)),
        returnToAgent,
        h(AccountLauncher, { seat: false, roster, actions }),
        props.renderFooterActions?.(wideContent))
  const hasSections = sections.length > 0
  const ungroupedPinnedCount = useMemo(
    () => ungrouped.filter(entry => entry.item.pinned === true && !entry.item.hidden).length,
    [ungrouped],
  )
  const entryDragId = dragItem?.kind === 'entry' ? dragItem.id : null
  const rowDropTarget = dropTarget?.kind === 'row-line' ? dropTarget : null
  const rowDrag = useMemo(() => (wideContent && !roster.readOnly ? {
    canDrag: entry => hasSections || (entry.item.pinned === true && ungroupedPinnedCount >= 2),
    dragId: entryDragId,
    dropRow: rowDropTarget,
    onDragStart,
    onDragOverRow,
    onDropRow,
    onKeyDownRow,
  } : null), [wideContent, roster.readOnly, hasSections, ungroupedPinnedCount, entryDragId, rowDropTarget, onDragStart, onDragOverRow, onDropRow, onKeyDownRow])
  const canDragSection = wideContent && !roster.readOnly && sections.length > 1
  const content = h('div', { className: wideContent ? 'bt-side' : 'bt-side bt-rail', onKeyDown: typeToSearch },
    top,
    wideContent && roster.readOnly ? h('div', { className: 'bt-hint bt-read-only', role: 'status' }, hostText(roster.readOnly)) : null,
    h('div', {
      ref: listRef, className: 'bt-list', role: 'region', 'aria-label': t('Bot list'),
      onScroll: onListScroll,
      onDragOver: () => { if (dragItemRef.current) updateDrop(null) },
      onDragEnd: clearDrag,
      onDragLeave: (event) => {
        const nextTarget = event.relatedTarget
        if (!(nextTarget && typeof event.currentTarget?.contains === 'function' && event.currentTarget.contains(nextTarget))) {
          updateDrop(null)
        }
      },
    },
      props.renderPluginRows?.(wideContent),
      wideContent ? (main ? h(BotRow, { ...rowProps, bot: main, marked: markedUnread[main.id] === true }) : roster.ready ? null : bootFailed ? h(BootFailed, { actions }) : h('div', { className: 'bt-hint' }, t('Setting up your Main Bot…'))) : null,
      sections.length > 0 && wideContent
        ? h('div', {
            className: 'bt-sec-ungrouped',
            'data-dragging': dragItem?.kind === 'entry' ? 'true' : undefined,
            'data-drop': dropTarget?.kind === 'section-box' && dropTarget.id === '__none__' ? 'true' : undefined,
            onDragOver: event => onDragOverSec(event, '__none__'),
            onDrop: event => onDropSec(event, null),
          }, ungrouped.map(entry => renderSidebarEntry(entry, rowProps, markedUnread, rowDrag)))
        : ungrouped.map(entry => renderSidebarEntry(entry, rowProps, markedUnread, rowDrag)),
      sections.map(section => h(SectionBlock, {
        key: section.id,
        section,
        entries: entriesBySection.get(section.id) ?? EMPTY_SECTION_ENTRIES,
        rowProps,
        markedUnread,
        renaming: renameSection === section.id,
        dropTarget: (dropTarget?.kind === 'section-box' || dropTarget?.kind === 'section-line') && dropTarget.id === section.id ? dropTarget : null,
        dragging: dragItem?.kind === 'section' && dragItem.id === section.id,
        canDragSection,
        rowDrag,
        onDragStartSec,
        onDragOverSec,
        onDropSec,
        onKeyDownSec,
      }))),
    foot)
  const hideTitleToggle = props.hideTitleToggle === true
  return h(Fragment, null,
    hideTitleToggle ? null : h(TitleToggle, { hidden: mode === 'hidden', mode, onToggle }),
    shown === 'hidden' ? null : h(LeftColumn, { columnRef: leftColRef, mode: shown, width: ourWidth, onGrip: startDrag, leaving }, content))
}

// Account seat of the Settings trigger: the visible label stays for assistive tech only.
export function YouAvatar() {
  return h('span', { className: 'bt-you-wrap' },
    h('span', { className: 'bt-you', 'aria-hidden': true }, h(GearIcon)),
    h('span', { style: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' } }, t('Settings')))
}

let shellShortcuts = null

export function holdShellShortcuts(shortcuts) {
  shellShortcuts = shortcuts
  return () => { if (shellShortcuts === shortcuts) shellShortcuts = null }
}

// Whether a key press is the shell's current binding for one of its shortcuts.
function pressesShellShortcut(event, id) {
  const binding = shellShortcuts?.catalog.getSnapshot().find(row => row.id === id)?.binding
  if (!binding) return false
  const held = new Set(binding.modifiers)
  return event.code === binding.code && event.ctrlKey === held.has('control') && event.altKey === held.has('alt')
    && event.shiftKey === held.has('shift') && event.metaKey === held.has('meta')
}

const NO_SUBSCRIBE = () => () => {}
const NO_SNAPSHOT = () => null

// The footer avatar opens an account menu above itself, with Bot settings as one
// entry. Shell panels hidden from the Bot sidebar (plugins, automation) live here too.
// `seat` is the shell's settings.launcher seat: at priority -10 the whale wins it
// over a shell account plugin's own launcher (the Desktop's "··· More"), which comes
// back in Agent mode; FooterAccount stands in while no seat exists at all.
export function AccountLauncher({ seat = true, label = t('Account'), settingsOpen, openSettings: seatOpenSettings, actions: rawActions }) {
  const actions = rawActions && typeof rawActions.openSettings === 'function'
    ? rawActions
    : {
      ...rawActions,
      ...(typeof seatOpenSettings === 'function' ? { openSettings: (page) => seatOpenSettings(page) } : {}),
    }
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    if (!seat) return undefined
    actions.seatAccount?.(true)
    return () => actions.seatAccount?.(false)
  }, [seat])
  const [box, setBox] = useState(null)
  const button = useRef(null)
  const menuRef = useRef(null)
  useEffect(() => { if (settingsOpen) setOpen(false) }, [settingsOpen])
  useEscape(() => { setOpen(false); button.current?.focus() }, open, { priority: ESCAPE_PRIORITY.MENU })
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && (event.target.closest('.bt-account-menu') || button.current?.contains(event.target))) return
      setOpen(false)
    }
    const onKey = (event) => {
      stepMenuFocus(menuRef.current, event, button.current)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [open])
  // The shell's account plugin lends its sign-out operation; the item shows only
  // when the plugin's entry is there and its account snapshot says signed in. The
  // entry can arrive after this mounts, so its operations follow the entry.
  const signIn = actions.signInEntry?.() ?? null
  const ops = useMemo(() => signIn?.inject?.() ?? {}, [signIn])
  const accountSource = ops.hooks?.account
  const account = useSyncExternalStore(accountSource?.subscribe ?? NO_SUBSCRIBE, accountSource ? () => accountSource.getSnapshot() : NO_SNAPSHOT)
  const signedIn = signIn !== null && typeof ops.signOut === 'function' && account?.view?.status === 'credential-stored'
  const accountT = actions.accountT?.() ?? (key => key)
  const [confirm, setConfirm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const askSignOut = async () => {
    setSignOutError('')
    let state = 'none'
    try {
      if (await ops.hasRunningAccountTasks?.()) state = 'running'
    } catch { state = 'unknown' }
    setConfirm(state)
  }
  const cancelSignOut = () => { setConfirm(null); setSignOutError('') }
  const runSignOut = async () => {
    setBusy(true)
    setSignOutError('')
    try {
      await ops.signOut()
      setConfirm(null)
      setOpen(false)
    } catch (error) {
      setSignOutError(String(error?.message ?? error))
    } finally {
      setBusy(false)
    }
  }
  const tick = useViewport(open)
  const anchor = () => {
    const rect = button.current?.getBoundingClientRect()
    if (rect) setBox({ left: rect.left, bottom: viewBottom() - rect.top + 5 })
  }
  useLayoutEffect(() => { if (open) anchor() }, [open, tick])
  const toggle = () => { if (!open) anchor(); setOpen(value => !value) }
  // Closing the menu drops a half-finished sign-out confirm with it.
  useEffect(() => {
    if (open) return
    setConfirm(null)
    setSignOutError('')
    setBusy(false)
  }, [open])
  const openModels = actions.openModels
  const groups = [
    [
      openModels ? [t('Models and API keys'), SlidersIcon, () => openModels()] : null,
      [t('Scheduled tasks'), ClockIcon, () => actions.openSettings('schedules')],
      [t('Usage'), GaugeIcon, () => actions.openSettings('usage')],
      [t('Settings'), GearIcon, () => actions.openSettings('overview')],
    ].filter(Boolean),
    typeof actions.setSurface === 'function' ? [[t('Switch to classic Agent mode'), SwitchIcon, () => actions.setSurface('agent')]] : null,
  ].filter(Boolean)
  if (signedIn) {
    groups.push([[accountT('signOut'), SignOutIcon, askSignOut, undefined, true]])
  }
  const confirmLabel = accountT('signOut')
  const confirmText = accountT(confirm === 'running' ? 'signOutRunningDescription' : confirm === 'unknown' ? 'signOutUnknownDescription' : 'signOutDescription')
  return h(Fragment, null,
    h('button', { ref: button, type: 'button', className: 'bt-account', 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: toggle },
      h('span', { className: 'bt-you', 'aria-hidden': true }, h(GearIcon))),
    open && box ? createPortal(h('div', { ref: menuRef, className: 'bt-menu bt-menu-up bt-account-menu', role: 'menu', 'aria-label': t('Account'), style: box },
      confirm !== null ? h(Dialog, { variant: 'inline', role: 'alertdialog', label: confirmLabel, className: 'bt-confirm', dismiss: 'none' },
        h('p', { className: 'bt-confirm-text' }, confirmText),
        signOutError !== '' ? h('p', { className: 'bt-confirm-error', role: 'alert' }, signOutError) : null,
        h('div', { className: 'bt-confirm-row' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: cancelSignOut }, t('Cancel')),
          h('button', { type: 'button', className: 'bt-confirm-go', disabled: busy, onClick: () => { void runSignOut() } }, confirmLabel)))
        : groups.map((group, index) => h(Fragment, { key: index },
          index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
          group.map(([label, Icon, run, hint, stay]) => h('button', {
            key: label, type: 'button', role: 'menuitem',
            onClick: () => {
              if (stay !== true) setOpen(false)
              try {
                void Promise.resolve(run()).catch(error => actions.reportError?.(error, 'menu'))
              } catch (error) {
                actions.reportError?.(error, 'menu')
              }
            },
          }, h(Icon), h('span', { className: 'bt-menu-label' }, label), hint ? h('span', { className: 'bt-menu-hint' }, hint) : null))))), document.body) : null)
}

// The desktop app keeps its main window hidden until the team interface has drawn
// Decides how the main view follows part switches and recovers from an empty/blank
// view. Returning a primitive key lets `useLandOnMainBot` depend on the actual landing
// target instead of re-firing on every unrelated roster poll.
export function landingPlan({ mainView, roster, isAgentSession, last }) {
  if (!roster.ready || !roster.mainBotId) return { kind: 'wait', key: 'wait', nextLast: last }
  const [id, blank] = mainView.split('|')
  const bot = id === '' ? undefined : roster.byId[id]
  if (bot !== undefined) {
    const target = currentPart(bot)
    const nextLast = { kind: 'bot', id: bot.id, botId: bot.id, sessionId: id }
    return target !== id
      ? { kind: 'follow-bot', id: bot.id, key: `follow-bot:${bot.id}:${id}:${target}`, nextLast }
      : { kind: 'stay', key: `stay-bot:${bot.id}:${id}`, nextLast }
  }
  const room = id === '' ? undefined : roster.roomsById[id]
  if (room !== undefined) {
    const target = room.sessionId ?? room.id
    const nextLast = { kind: 'room', id: room.id, roomId: room.id, sessionId: id }
    return target !== id
      ? { kind: 'follow-room', id: room.id, key: `follow-room:${room.id}:${id}:${target}`, nextLast }
      : { kind: 'stay', key: `stay-room:${room.id}:${id}`, nextLast }
  }
  // A DSH Agent Session, blank or not, is a real destination: it stays.
  if (id !== '' && ((isAgentSession?.(id) ?? roster.agentOf[id] !== undefined) || blank !== '1')) {
    return { kind: 'stay', key: `stay-other:${id}`, nextLast: null }
  }
  const lastOwner = last?.kind === 'room' ? roster.roomsById[last.id] : last ? roster.byId[last.botId ?? last.id] : undefined
  const lastTarget = lastOwner === undefined ? '' : (last.kind === 'room' ? (lastOwner.sessionId ?? lastOwner.id) : currentPart(lastOwner))
  return {
    kind: 'home',
    id: roster.mainBotId,
    last,
    delay: last ? 0 : 400,
    key: `home:${roster.mainBotId}:${last?.id ?? ''}:${last?.sessionId ?? ''}:${lastTarget}`,
    nextLast: last,
  }
}

// Opens the Main Bot whenever the main view holds no Bot conversation, the way
// The view always lands on a Bot rather than an empty New Session page.
// When a Bot's chat moves on to a fresh part, the shell clears the view of the part
// it archived; the chat then goes on in the Bot's current part instead.
function useLandOnMainBot(roster, useSessions, actions) {
  const mainView = useSessions((list) => {
    const row = Object.values(list.byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)
    return row ? `${row.id}|${row.blank ? 1 : 0}` : ''
  })
  const lastChat = useRef(null)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const plan = landingPlan({ mainView, roster, isAgentSession: actions?.isAgentSession, last: lastChat.current })
  const planRef = useRef(plan)
  planRef.current = plan
  const canLand = typeof actions?.landOn === 'function'
  const canOpenSession = typeof actions?.openSession === 'function'
  useEffect(() => {
    const current = planRef.current
    lastChat.current = current.nextLast
    if (current.kind === 'follow-bot') {
      actionsRef.current?.landOn?.(current.id)
      return undefined
    }
    if (current.kind === 'follow-room') {
      actionsRef.current?.openSession?.(current.id)
      return undefined
    }
    if (current.kind !== 'home') return undefined
    if (typeof actionsRef.current?.landOn !== 'function') return undefined
    const armedSeq = actionsRef.current?.navSeq?.()
    const timer = setTimeout(() => actionsRef.current?.landOn?.(current.id, current.last, armedSeq), current.delay)
    return () => clearTimeout(timer)
  }, [plan.key, canLand, canOpenSession])
}

// The Plugins icon beside the foot's account gear: it opens the shell's plugin
// manager panel. Wherever that panel's navigation face is absent — such as a
// profile the peer may not list bundles in — nothing renders.
export function PluginsButton() { return null }

export function FooterAccount(props) {
  const seated = props.useUi(value => value.accountSeated === true)
  if (seated) return null
  return h('span', { className: 'bt-foot-account' }, h(AccountLauncher, { ...props, seat: false }))
}

// The only entry registered in every mode: in Agent mode the whole Bot surface is
// withdrawn, and this button in the shell's own footer is the way back.
export function BotReturn({ useSurface, useRoster, useBotCompletions = useFalse, useSwitchStatus = useFalse, actions, switchFromIcon }) {
  const mode = useSurface(value => value.mode)
  const team = useRoster(value => value)
  const main = team.byId[team.mainBotId]
  const count = useInboxCount(team)
  const botUnread = useBotCompletions(unread => team.bots.some(bot => unread[currentPart(bot)] === true))
  const roomUnread = useSwitchStatus(map => team.rooms.some(room => map.get(room.sessionId ?? room.id)?.completionUnread === true))
  if (mode !== 'agent') return null
  const hasUnread = botUnread || roomUnread
  const label = count > 0
    ? `${t('Back to DK Bots')} · ${t('Inbox, {count} waiting for you', { count })}`
    : hasUnread ? `${t('Back to DK Bots')} · ${t('Unread activity')}` : t('Back to DK Bots')
  const icon = main
    ? h(BotAvatar, { bot: main, size: 24, badge: false, live: false })
    : h(BotMark, { look: MAIN_LOOK, size: 24 })
  return h('button', { type: 'button', className: 'bt-return bt-return-avatar', 'aria-label': label, title: label, onClick: event => switchFromIcon ? switchFromIcon('bot', event.currentTarget) : actions.setSurface('bot') },
    icon, switchBadge(count > 0 || hasUnread))
}

// Agent mode has none of the shell-group styles, so the return button carries its own.
export const RETURN_CSS = `
.bt-return{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;flex:none;width:36px;height:36px;padding:0;border:0;border-radius:50%;background:transparent;color:inherit;cursor:pointer}
.bt-return{position:relative;overflow:visible}
.bt-return-dot{position:absolute;z-index:1;top:calc(50% - 14px);right:calc(50% - 14px);width:5px;height:5px;border-radius:50%;background:var(--bt-return-badge,#e53945);pointer-events:none}
.bt-side:not(.bt-rail) .bt-leftcol-foot{padding:8px 2px 0;gap:6px}
.bt-side:not(.bt-rail) .bt-leftcol-foot :is(.bt-return-agent,.bt-account){color:var(--bt-ink-2);border-radius:10px}
.bt-side:not(.bt-rail) .bt-leftcol-foot :is(.bt-return-agent,.bt-account):is(:hover,[aria-expanded=true]){background:var(--bt-hover);color:var(--bt-ink)}
.bt-side:not(.bt-rail) .bt-leftcol-foot .bt-you{background:none;box-shadow:none;color:inherit}
.bt-side:not(.bt-rail) .bt-leftcol-foot .bt-you svg{width:20px;height:20px}
.bt-return-agent svg{width:24px;height:24px}
.bt-return:focus-visible{outline:2px solid currentColor;outline-offset:1px}
.bt-return:active{transform:scale(.96)}
.bt-return .bt-mark{position:relative;display:inline-flex;flex:none;line-height:0}
.bt-return .bt-mark svg{display:block;flex:none;width:100%;height:100%;overflow:visible}
.bt-return .bt-mark-img{width:100%;height:100%;border-radius:50%;corner-shape:round;object-fit:cover;display:block}
.bt-return .bt-mark-live{position:absolute;pointer-events:none}
.bt-return .bt-mark[data-live3d]>svg{visibility:hidden}
/* Tint the rendered character, including live frames, without flattening uploaded photos. */
.bt-return-avatar .bt-mark[data-shape]:not([data-shape=image]){filter:brightness(0)}
body[data-ds-dark-theme] .bt-return-avatar .bt-mark[data-shape]:not([data-shape=image]){filter:brightness(0) invert(1)}
/* Agent mode: the way back to the team is the Main Bot's small avatar, no label. */
.bt-return-avatar{width:32px;height:32px;padding:4px}
.bt-return-avatar:hover{background:transparent}
`

export function BrandMark({ size = 24 }) {
  return h('span', { className: 'bt-brand-whale' }, h(BotMark, { look: MAIN_LOOK, size }))
}
export function BrandName() {
  return h('span', { style: { fontWeight: 600, fontSize: 14 } }, 'DK Bots')
}

// With the whale holding the settings seat, the Bot row is just the account menu;
// FooterAccount only shows when the seat went to no one. The shell's footer classes
// are CSS-module names, so they match on their stems.
export const SIDEBAR_CSS = `
.bt-confirm{width:100%;max-width:260px;box-sizing:border-box;padding:10px 12px 12px;display:flex;flex-direction:column;gap:10px}
.bt-confirm-text{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2)}
.bt-confirm-error{margin:0;font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-confirm-row{display:flex;justify-content:flex-end;gap:8px}
.bt-menu .bt-confirm button{width:auto;min-height:0}
.bt-confirm-go{height:28px;padding:0 14px;border:0;border-radius:999px;background:var(--bt-accent);color:var(--bt-accent-ink);font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:opacity .12s ease}
.bt-confirm-go:hover:not(:disabled){opacity:.9}
.bt-confirm-go:disabled{opacity:.6;cursor:default}
.bt-pin{flex:none;display:inline-flex;color:var(--bt-ink-3)}
.bt-rail .bt-row{position:relative}
.bt-rail .bt-pin{position:absolute;top:1px;left:calc(50% + 14px)}
.bt-side .bt-read-only{margin:4px 8px 6px;padding:8px 10px;border-radius:10px;background:var(--bt-hover);font-size:12px;line-height:1.45;text-align:left}

/* Sidebar sections: collapsible header with a 3D character pile and live status when
   folded, active conversation peek, drag-and-drop highlight, and 88px rail cluster. */
.bt-sec-ungrouped{display:flex;flex-direction:column;gap:3px;border-radius:10px;transition:min-height .14s ease,background-color .14s ease,box-shadow .14s ease}
.bt-sec-ungrouped[data-dragging=true]:empty{min-height:28px;margin-bottom:2px;box-shadow:inset 0 0 0 1px var(--bt-line-2)}
.bt-sec-ungrouped[data-drop=true]{background:color-mix(in srgb,var(--bt-accent) 9%,transparent);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--bt-accent) 65%,transparent)}
.bt-row,.bt-sec{position:relative}
.bt-row[data-dragging=true],.bt-sec[data-dragging=true]{opacity:.42}
.bt-row[data-drop-pos]::after,.bt-sec[data-drop-pos]::after{content:'';position:absolute;left:8px;right:8px;height:2px;border-radius:999px;background:var(--bt-accent);pointer-events:none;z-index:4}
.bt-row[data-drop-pos=before]::after{top:-2px}
.bt-row[data-drop-pos=after]::after{bottom:-2px}
.bt-sec[data-drop-pos=before]::after{top:-4px}
.bt-sec[data-drop-pos=after]::after{bottom:-2px}
.bt-sec{display:flex;flex-direction:column;margin-top:6px;border-radius:12px;transition:background-color .14s ease,box-shadow .14s ease,opacity .12s ease}
.bt-sec[data-drop=true]{background:color-mix(in srgb,var(--bt-accent) 9%,transparent);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--bt-accent) 65%,transparent)}
.bt-sec-head-wrap{position:relative;display:flex;align-items:center}
.bt-sec-head{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px 0 6px;border:0;border-radius:8px;background:transparent;color:var(--bt-ink-2);font-family:var(--bt-font);font-size:12px;line-height:16px;font-weight:600;cursor:pointer;width:100%;text-align:left;transition:background-color .12s ease,color .12s ease}
.bt-sec-head-wrap:hover .bt-sec-head{background:var(--bt-hover);color:var(--bt-ink)}
.bt-sec-head:active{background:var(--bt-active)}
.bt-sec-head:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-sec-chev{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;color:var(--bt-ink-3);transition:transform ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing},color .12s ease}
.bt-sec-head-wrap:hover .bt-sec-chev{color:var(--bt-ink-2)}
.bt-sec[data-collapsed=false] .bt-sec-chev{transform:rotate(90deg)}
.bt-sec-chev svg{width:12px;height:12px}
.bt-sec-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none}
.bt-sec-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto}
.bt-sec-count{font-size:11px;line-height:16px;font-weight:500;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;flex:none}
.bt-sec-tail{margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex:none;transition:padding-right ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing}}
.bt-sec-head-wrap:is(:hover,:has(:focus-visible)) .bt-sec-tail{padding-right:62px}
.bt-sec-pile{display:inline-flex;align-items:center;animation:bt-sec-pile-in ${SPRING_POP.duration}ms ${SPRING_POP.easing}}
@keyframes bt-sec-pile-in{from{opacity:0;transform:translateX(6px) scale(.82)}to{opacity:1;transform:none}}
.bt-sec-pile-item{display:inline-flex;border-radius:50%;corner-shape:round;background:var(--bt-sidebar);box-shadow:0 0 0 1.5px var(--bt-sidebar)}
.bt-sec-pile-item+.bt-sec-pile-item{margin-left:-5px}
.bt-sec-pile-more{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);margin-left:3px;font-variant-numeric:tabular-nums}
.bt-sec-status{width:8px;height:8px;border-radius:50%;corner-shape:round;flex:none}
.bt-sec-status[data-kind=working]{background:var(--bt-green);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-green) 22%,transparent)}
.bt-sec-status[data-kind=alert]{width:12px;height:12px;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:8.5px;line-height:12px;font-weight:600;display:inline-flex;align-items:center;justify-content:center}
.bt-sec-status[data-kind=unread]{background:var(--bt-accent)}
.bt-sec-acts{position:absolute;right:4px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;gap:2px;opacity:0;pointer-events:none;transition:opacity .12s ease}
.bt-sec-head-wrap:is(:hover,:has(:focus-visible)) .bt-sec-acts{opacity:1;pointer-events:auto}
.bt-sec-act{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--bt-ink-3);cursor:pointer;transition:background-color .12s ease,color .12s ease,transform ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
.bt-sec-act::after{content:"";position:absolute;inset:0}
.bt-sec-act:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-sec-act:active{transform:scale(.9)}
.bt-sec-act:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-sec-act svg{width:13px;height:13px}
.bt-sec-edit{display:flex;align-items:center;height:30px;padding:0 4px}
.bt-sec-edit input{width:100%;box-sizing:border-box;height:24px;padding:0 8px;border:0;border-radius:6px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:12px;line-height:16px;font-weight:600;outline:none;box-shadow:inset 0 0 0 1.5px var(--bt-accent)}
.bt-sec-body{display:grid;grid-template-rows:1fr;transition:grid-template-rows ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing}}
.bt-sec[data-collapsed=true] .bt-sec-body{grid-template-rows:0fr}
.bt-sec-body-in{overflow:hidden;min-height:0;display:flex;flex-direction:column;gap:3px;padding-left:10px;position:relative;opacity:1;transition:opacity .16s ease}
.bt-sec[data-collapsed=true] .bt-sec-body-in{opacity:0;transition-duration:.1s}
.bt-sec-body-in>:first-child{margin-top:2px}
.bt-sec[data-collapsed=false]:hover .bt-sec-body-in::before{content:'';position:absolute;left:3px;top:6px;bottom:6px;width:1.5px;border-radius:999px;background:var(--bt-line-2);opacity:.55;pointer-events:none}
.bt-rail-sec{display:flex;flex-direction:column;align-items:center;gap:4px;width:100%}
.bt-rail-sec-div{display:flex;align-items:center;justify-content:center;width:100%;padding:5px 0 2px;cursor:pointer}
.bt-rail-sec-pill{width:22px;height:3px;border-radius:999px;background:var(--bt-line-2);transition:width .14s ease,background-color .14s ease}
.bt-rail-sec-div:hover .bt-rail-sec-pill{width:30px;background:var(--bt-ink-3)}
.bt-rail-folder{position:relative;display:flex;align-items:center;justify-content:center;width:56px;height:56px;padding:0;border:0;border-radius:16px;background:color-mix(in srgb,var(--bt-ink) 5%,transparent);color:var(--bt-ink-2);box-shadow:inset 0 0 0 .5px var(--bt-line-2);cursor:pointer;transition:background-color .12s ease,transform ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
.bt-rail-folder:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-rail-folder:active{transform:scale(.95)}
.bt-rail-folder:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-rail-folder[aria-current=page]{background:var(--bt-active);box-shadow:inset 0 0 0 1.5px var(--bt-accent)}
.bt-menu-sub-head{padding:4px 8px 2px;font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);user-select:none}
.bt-menu-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;text-align:left}
.bt-menu-hint{margin-left:auto;font-size:11px;line-height:16px;color:var(--bt-ink-3);flex:none}
.bt-menu-check{margin-left:auto;color:var(--bt-accent);display:inline-flex;flex:none}
.bt-menu-colors{display:flex;align-items:center;gap:6px;padding:4px 8px 6px}
.bt-menu-color-dot{width:16px;height:16px;border-radius:50%;corner-shape:round;border:0;padding:0;cursor:pointer;box-shadow:inset 0 0 0 1px var(--bt-line-2)}
.bt-menu-color-dot[aria-pressed=true]{outline:2px solid var(--bt-ink);outline-offset:1.5px}
.bt-menu-color-dot:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-sec-add-menu{max-width:260px}
.bt-sec-add-list{display:flex;flex-direction:column;gap:2px;max-height:240px;overflow-y:auto}
@media (prefers-reduced-motion:reduce){.bt-sec-body,.bt-sec-body-in,.bt-sec-chev,.bt-sec-tail,.bt-sec-act,.bt-rail-folder{transition:none}.bt-sec-pile{animation:none}}
`
