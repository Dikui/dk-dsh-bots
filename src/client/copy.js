// A sidebar copy reads the selected private Bot thread, never a DSH conversation.
function copyError(code) {
  return Object.assign(new Error(code), { code })
}

async function readLatestThread(botId) {
  // Unlike 'load', 'peek' must not create a thread for an unused Bot.
  const response = await fetch('/api/dk-dsh-bots/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId, action: 'peek' }),
  })
  if (!response.ok) throw copyError('COPY_FAILED')
  const chat = await response.json()
  if (!chat?.ok) throw copyError('COPY_FAILED')
  return chat
}

function speaker(name) {
  return name.replace(/[\r\n]+/g, ' ').replace(/[\\*_`[\]<>]/g, '\\$&')
}

function writeClipboard(text) {
  const clipboard = globalThis.navigator?.clipboard
  if (clipboard?.writeText) return clipboard.writeText(text)

  // LAN HTTP often lacks the secure Clipboard API. Stay inside the active
  // modal if present: the browser makes everything behind it inert.
  const previous = document.activeElement
  const parent = previous?.closest('dialog[open]') || document.body
  const field = document.createElement('textarea')
  field.readOnly = true
  field.value = text
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  parent.appendChild(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    if (document.activeElement !== field || !document.execCommand('copy')) throw copyError('COPY_FAILED')
  } finally {
    field.remove()
    previous?.focus?.({ preventScroll: true })
  }
}

export async function copyBotConversation(store, bot, format, you = 'You') {
  if (!bot?.id) throw copyError('NO_SESSION')
  let chat = store.getSnapshot().chats[bot.id]
  if (chat?.busy && chat.busy !== 'send') throw copyError('COPY_FAILED')
  if (!chat?.threadId) {
    try { chat = await readLatestThread(bot.id) } catch { throw copyError('COPY_FAILED') }
  }
  if (!chat.threadId || typeof chat.threadId !== 'string') throw copyError('NO_SESSION')
  let text = chat.threadId
  if (format === 'markdown') {
    if (!Array.isArray(chat.messages)) throw copyError('COPY_FAILED')
    const name = typeof bot.name === 'string' && bot.name.trim() ? bot.name : 'Bot'
    text = chat.messages
      .filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map(m => `**${speaker(m.role === 'user' ? you : name)}:** ${m.content}`)
      .join('\n\n')
    if (!text) throw copyError('EMPTY')
  } else if (format !== 'id') throw copyError('COPY_FAILED')
  try { await writeClipboard(text) } catch { throw copyError('COPY_FAILED') }
}
