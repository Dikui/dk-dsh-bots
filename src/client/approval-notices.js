import { isRootExternalThreadApproval } from './approval-match.js'
import { t } from './i18n.js'

// A system notification for each approval that starts waiting while this window is in
// the background or shows another conversation. Only where the platform already allows
// notifications: DS Bot never asks for the permission.
export function noticeApprovals({ work, roster, shownSession, chatCovered = () => false, openSession, openExternalThread, since = Date.now() }) {
  const told = new Set()
  const notify = () => {
    const approvals = work.getSnapshot().approvals ?? []
    for (const id of told) {
      if (!approvals.some(entry => entry.id === id)) told.delete(id)
    }
    if (typeof Notification !== 'function' || Notification.permission !== 'granted') return
    for (const entry of approvals) {
      if (told.has(entry.id)) continue
      told.add(entry.id)
      // Waiting before this window opened is no news: the sidebar shows it.
      if ((entry.at ?? 0) < since) continue
      const place = entry.roomId ?? entry.sessionId
      if (document.visibilityState === 'visible' && document.hasFocus() && shownSession() === place && !chatCovered()) continue
      const { byId, roomsById } = roster.getSnapshot()
      const room = entry.roomId ? roomsById[entry.roomId] : undefined
      const name = entry.botId ? (byId[entry.botId]?.name ?? t('A Bot')) : 'DSH Agent'
      const note = new Notification(t('{name} is waiting for your approval', { name }), {
        body: [room?.name, entry.tool].filter(Boolean).join(' · '),
        tag: `ds-bot-approval-${entry.id}`,
      })
      note.onclick = () => {
        window.focus()
        if (isRootExternalThreadApproval(entry) && typeof openExternalThread === 'function') {
          openExternalThread(entry.botId, entry.externalContext.threadId)
        } else {
          openSession(entry.roomId ?? entry.botId ?? entry.sessionId)
        }
        note.close()
      }
    }
  }
  notify()
  return work.subscribe(notify)
}
