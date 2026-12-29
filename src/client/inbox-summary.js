// Lightweight sidebar & badge inbox helpers split out of inbox.js so TeamSidebar
// never pulls InboxPane (and every card/deep-view module it renders) into cold start.
import { createElement as h } from 'react'
import { t } from './i18n.js'
import { useExtensionRequestIndex } from './extension-requests.js'

const NONE = Object.freeze([])

/** The host's list, or none while it has not answered yet. */
export const inboxItems = roster => (Array.isArray(roster?.inbox?.items) ? roster.inbox.items : NONE)

export const secretRequestOf = (roster, item) => (roster.secretRequests?.[item.botId] ?? NONE).find(request => request.id === item.ref)
export const isInboxOnlySecret = (roster, item) => item.kind === 'secret' && secretRequestOf(roster, item)?.roomId !== undefined

// An item stops the chat it was asked in until the user answers; one from a background
// task, a proposal or something to fix does not stop the chat itself.
const blocks = item => item.group === 'decide' && item.taskId === undefined

const isRootExternalThreadItem = item => Boolean(
  item?.externalContext
  && !item.externalContext.isSubDelegation
  && typeof item.externalContext.threadId === 'string'
  && item.externalContext.threadId.trim() !== '',
)

/**
 * What waits in one chat, for the sidebar's marks: in a Bot's own chat (`botId`),
 * a root external thread (`botId` + `externalThreadId`), or a group chat (`roomId`).
 * `blocking` is the first item that stops it, `deferred` the first that does not;
 * the host's order puts the longest wait first.
 */
export function waitsOf(roster, { botId, roomId, externalThreadId }) {
  const items = inboxItems(roster).filter(item => {
    if (item.kind === 'extension-grant') return false
    if (roomId !== undefined) return item.roomId === roomId
    if (item.roomId !== undefined || item.botId !== botId) return false
    if (externalThreadId !== undefined) {
      return isRootExternalThreadItem(item) && item.externalContext.threadId === externalThreadId
    }
    if (isRootExternalThreadItem(item)) return false
    return !isInboxOnlySecret(roster, item)
  })
  return {
    blocking: items.find(blocks),
    deferred: items.find(item => !blocks(item)),
    // The sidebar can show a permission proposal ahead of older background work.
    config: items.find(item => item.kind === 'config'),
    any: items.length > 0,
  }
}

export function externalThreadWaitsOf(roster, botId, threadId) {
  if (!botId || !threadId) return { blocking: undefined, deferred: undefined, any: false }
  return waitsOf(roster, { botId, externalThreadId: threadId })
}

const LINES = {
  approval: 'Waiting for your approval', computer: 'Waiting for your approval', secret: 'Waiting for your approval',
  connector: 'Waiting for your approval', mail: 'Waiting for your approval', learning: 'Waiting for your approval',
  config: 'Waiting for your approval', extension: 'Waiting for your approval',
  question: 'Waiting for your answer', view: 'Waiting for your answer',
  paused: 'Paused', 'room-paused': 'Paused',
}

/** The row's line for an item that waits, or null. */
export const waitLineOf = item => (item === undefined ? null : t(LINES[item.kind] ?? (item.group === 'fix' ? 'Needs a fix' : 'Waiting for you')))

// Original stroke-only tray on the 20 × 20 canvas (ui-standard §7).
export function InboxIcon({ size = 16 }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M3.5 11.5L5.2 4.8A1.5 1.5 0 0 1 6.65 3.7h6.7a1.5 1.5 0 0 1 1.45 1.1l1.7 6.7' }),
    h('path', { d: 'M3.5 11.5h3.6l1.1 2h3.6l1.1-2h3.6v3.3a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-3.3z' }))
}

export function useInboxCount(roster) {
  const extIndex = useExtensionRequestIndex(roster)
  return (roster?.inbox?.count ?? 0) + extIndex.totalCount
}

export function InboxEntry({ roster, open, rail, actions }) {
  const count = useInboxCount(roster)
  const label = count > 0 ? t('Inbox, {count} waiting for you', { count }) : t('Inbox')
  const toggle = () => (open ? actions.closeInbox?.() : actions.openInbox?.())
  return h('button', {
    type: 'button', className: 'bt-round bt-ib-trigger', 'aria-label': label, title: rail ? label : undefined,
    'aria-current': open ? 'page' : undefined, 'data-has': count > 0 || undefined, 'data-rail': rail || undefined, onClick: toggle,
  },
  h(InboxIcon, { size: 16 }),
  count > 0 ? h('span', { className: 'bt-ib-badge', 'aria-hidden': true }, count > 99 ? '99+' : String(count)) : null)
}
