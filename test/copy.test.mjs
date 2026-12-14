// DS-Bot sidebar parity: copy only the requested private conversation, without navigation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyBotConversation } from '../src/client/copy.js'
import { chatHandler, openDatabase } from '../src/host/chat.js'

const bot = { id: 'notes', name: 'Notes' }
const store = chat => ({ getSnapshot: () => ({ chats: { notes: chat, other: { threadId: 'unrelated' } } }) })

// Capture browser clipboard writes without using a system clipboard.
function clipboard(t) {
  const writes = []
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => writes.push(value) } })
  t.after(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else delete navigator.clipboard
  })
  return writes
}

test('Markdown copies only saved user and bot messages in order [small spec]', async t => {
  const writes = clipboard(t)
  const chat = { threadId: 'selected', draft: 'unsent', messages: [
    { role: 'user', content: 'Hello' }, { role: 'system', content: 'private' },
    { role: 'assistant', content: '```js\n  run()\n```' },
  ] }
  await copyBotConversation(store(chat), bot, 'markdown', '你')
  assert.deepEqual(writes, ['**你:** Hello\n\n**Notes:** ```js\n  run()\n```'])
})

test('An empty selected thread has a copyable ID but no Markdown [small spec]', async t => {
  const writes = clipboard(t)
  const state = store({ threadId: 'chosen', messages: [] })
  await copyBotConversation(state, bot, 'id')
  await assert.rejects(copyBotConversation(state, bot, 'markdown'), { code: 'EMPTY' })
  assert.deepEqual(writes, ['chosen'])
})

test('Copying an unloaded Bot reads its latest private thread without creating one [medium spec]', async t => {
  const writes = clipboard(t)
  const dir = mkdtempSync(join(tmpdir(), 'bot-copy-'))
  const db = openDatabase(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true }) })
  // Route fetch to the actual SQLite handler in a disposable profile instead of the live server.
  const handler = chatHandler({ effect: fn => t.after(fn()) }, db, [bot])
  t.mock.method(globalThis, 'fetch', (path, options) => handler(new Request('http://example.test' + path, options)))
  const state = store()
  await assert.rejects(copyBotConversation(state, bot, 'id'), { code: 'NO_SESSION' })
  assert.equal(db.prepare('SELECT count(*) AS n FROM threads').get().n, 0)
  db.exec(`INSERT INTO threads (id,bot,updated) VALUES ('older','notes',1), ('latest','notes',2), ('unrelated','other',3);
    INSERT INTO turns (thread,prompt,reply,provider,model) VALUES ('latest','question','answer','test','test')`)
  await copyBotConversation(state, bot, 'id')
  await copyBotConversation(state, bot, 'markdown')
  assert.deepEqual(writes, ['latest', '**You:** question\n\n**Notes:** answer'])
})

test('Clipboard denial is reported as a copy failure [small spec]', async t => {
  clipboard(t)
  navigator.clipboard.writeText = async () => { throw new Error('Permission denied') }
  await assert.rejects(copyBotConversation(store({ threadId: 'chosen' }), bot, 'id'), { code: 'COPY_FAILED' })
})
