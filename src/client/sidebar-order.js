import { activityTime, orderConversations } from '../shared/conversation-order.js'
import { currentPart } from './text.js'

export function orderedTeamEntries(roster, updatedAtOf) {
  const entries = [
    ...(roster.bots ?? []).filter(bot => bot.id !== roster.mainBotId).map(item => ({ kind: 'bot', item })),
    ...(roster.rooms ?? []).map(item => ({ kind: 'room', item })),
  ]
  return orderConversations(entries, ({ kind, item }) => {
    const savedAt = kind === 'bot' ? roster.botTails?.[item.id]?.lastAt : item.lastAt
    return Math.max(activityTime(updatedAtOf(currentPart(item))), activityTime(savedAt))
  }, { sections: roster.sections })
}
