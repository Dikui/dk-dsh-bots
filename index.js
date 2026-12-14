/** Owner-only Bot routes. No agent, session or native workspace services. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatHandler, openDatabase } from './src/host/chat.js'
import { createBoard } from './src/host/board.js'

export const name = 'dk-dsh-bots'
export const inject = ['connection']

async function readJsonBody(request) {
  try { return await request.json() } catch { return null }
}

function failure(status, error) {
  return Response.json({ ok: false, error }, { status })
}

function newBot({ name, role, avatarId, ink }) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bot'
  return {
    id: `${slug}-${randomUUID()}`, name, role, avatarId, ink, isMain: false,
    needsYouCount: 0, segmentEpoch: 1, contextRatio: 0.10,
  }
}

// The ordered roster is a single atomic record. Thread contents and bindings never belong here.
const legacyExamples = new Map([
  ['research-bot', ['Research Bot', 'Deep research & codebase review', 'sprout', 'moss']],
  ['writer-bot', ['Writer Bot', 'Notes & synthesis', 'cloud', 'violet']],
  ['repo-watcher', ['Repo Watcher', '代码仓只读巡检与提醒', 'radar', 'slate']],
])

// Keep customized examples and any Bot with existing conversations or assignments.
function unusedExample(db, bot) {
  const original = legacyExamples.get(bot.id)
  if (!original || bot.isMain || bot.hidden || bot.pinned || bot.muted || bot.unread || bot.section || bot.private) return false
  if (![bot.name, bot.role, bot.avatarId, bot.ink].every((v, i) => v === original[i])) return false
  if (db.prepare('SELECT 1 FROM threads WHERE bot = ? LIMIT 1').get(bot.id)) return false
  return !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'board_tasks'").get() ||
    !db.prepare('SELECT 1 FROM board_tasks WHERE assignee = ? LIMIT 1').get(bot.id)
}

function rosterStorage(db, profileDir, defaults) {
  db.exec('CREATE TABLE IF NOT EXISTS bot_roster (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL)')
  let data = db.prepare('SELECT data FROM bot_roster WHERE id = 1').get()?.data
  // An older host may have recorded more deletions after the first import.
  const removed = new Set()
  try {
    const legacy = JSON.parse(readFileSync(join(profileDir, 'dk-dsh-bots.removed.json'), 'utf8'))
    if (!Array.isArray(legacy)) throw new TypeError('Invalid legacy deletion list')
    for (const id of legacy) if (legacyExamples.has(id)) removed.add(id)
  } catch (err) {
    if (err.code !== 'ENOENT' && data === undefined) throw err
    if (err.code !== 'ENOENT') console.warn('dk-dsh-bots: unable to read legacy deletion list; keeping existing roster')
  }
  const keep = bot => bot.isMain || (!removed.has(bot.id) && !unusedExample(db, bot))
  if (data === undefined) {
    const initial = [...defaults]
    for (const { data } of db.prepare('SELECT data FROM custom_bots ORDER BY rowid').all()) {
      const { id, name, role, avatarId, ink, needsYouCount, segmentEpoch, contextRatio } = JSON.parse(data)
      initial.push({ id, name, role, avatarId, ink, needsYouCount, segmentEpoch, contextRatio, isMain: false })
    }
    data = JSON.stringify(initial)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO bot_roster VALUES (1, ?)').run(data)
      db.exec('DELETE FROM custom_bots; COMMIT')
    } catch (err) { db.exec('ROLLBACK'); throw err }
  }
  const write = db.prepare('UPDATE bot_roster SET data = ? WHERE id = 1 AND data = ?')
  function save(next) {
    const encoded = JSON.stringify(next)
    if (write.run(encoded, data).changes !== 1) throw new Error('Roster changed')
    data = encoded
  }
  const stored = JSON.parse(data)
  const bots = stored.filter(keep)
  if (bots.length !== stored.length) save(bots)
  return { bots, save }
}

export function apply(ctx) {
  const defaults = [
    {
      id: 'main-bot',
      name: 'Main Bot',
      role: '',
      isMain: true,
      avatarId: 'pebble',
      ink: 'teal',
      needsYouCount: 0,
      segmentEpoch: 1,
      contextRatio: 0.22,
    },
  ]

  const profileDir = ctx.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
  const db = openDatabase(profileDir)
  ctx.effect(() => () => db.close(), 'dk-dsh-bots: private threads')
  const { bots, save } = rosterStorage(db, profileDir, defaults)
  const board = createBoard(ctx, db)
  const snapshotStatus = () => ({ ok: true, plugin: name, bots })

  function commit(next, bot, previous) {
    try { save(next) } catch { return failure(500, 'Unable to save roster') }
    // Chat checks object identity after each model reply. Only deletion should invalidate it.
    if (previous) next[next.indexOf(bot)] = Object.assign(previous, bot)
    bots.splice(0, bots.length, ...next)
    return Response.json({ ok: true, bot, status: snapshotStatus() })
  }

  // DSH authenticates the shared /api channel and restricts exact routes to the owner.
  function registerRoute(subPath, method, fetch) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `/api/dk-dsh-bots/${subPath}`, methods: [method], requestBody: 'buffered', fetch,
    }), `dk-dsh-bots: ${method} ${subPath}`)
  }
  registerRoute('chat', 'POST', chatHandler(ctx, db, bots))
  registerRoute('board', 'POST', board.fetch)
  registerRoute('probe/status', 'GET', async () => Response.json(snapshotStatus()))

  registerRoute('probe/create-bot', 'POST', async (request) => {
    const body = await readJsonBody(request)
    if (body === null) return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 })
    const nameStr = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '协作助手'
    const bot = newBot({
      name: nameStr,
      role: typeof body.role === 'string' ? body.role.trim() : '',
      avatarId: typeof body.avatarId === 'string' && body.avatarId.trim() ? body.avatarId.trim() : 'pebble',
      ink: typeof body.ink === 'string' && body.ink.trim() ? body.ink.trim() : 'teal',
    })
    return commit([...bots, bot], bot)
  })

  registerRoute('probe/update-bot', 'POST', async request => {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return failure(415, 'JSON required')
    }
    const body = await readJsonBody(request)
    if (typeof body?.botId !== 'string') return failure(400, 'Invalid bot ID')
    const previous = bots.find(b => b.id === body.botId)
    if (!previous) return failure(404, 'Bot not found')
    const bot = { ...previous }
    switch (body.action) {
      case 'edit':
      case 'rename': {
        const fields = body.action === 'rename' ? ['name'] : ['name', 'role', 'avatarId', 'ink'].filter(k => k in body)
        if (!fields.length) return failure(400, 'Missing bot details')
        for (const key of fields) {
          if (typeof body[key] !== 'string' || (key !== 'role' && !body[key].trim())) return failure(400, `Invalid ${key}`)
          bot[key] = body[key].trim()
        }
        break
      }
      case 'duplicate': {
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : `${bot.name} (copy)`
        const copy = newBot({ ...bot, name })
        return commit([...bots, copy], copy)
      }
      case 'flags': {
        const keys = ['pinned', 'hidden', 'muted', 'unread'].filter(k => k in body)
        if (!keys.length || keys.some(k => typeof body[k] !== 'boolean')) return failure(400, 'Invalid flags')
        if (bot.isMain && body.hidden) return failure(403, 'Main Bot is protected')
        for (const key of keys) bot[key] = body[key]
        break
      }
      case 'section':
        if (typeof body.section !== 'string') return failure(400, 'Invalid section')
        bot.section = body.section.trim()
        break
      case 'main':
        if (typeof body.isMain !== 'boolean') return failure(400, 'Invalid main role')
        if (!body.isMain && !bots.some(b => b !== previous && b.isMain)) return failure(403, 'Last Main Bot is protected')
        bot.isMain = body.isMain
        if (bot.isMain) bot.hidden = false
        break
      default: return failure(400, 'Invalid action')
    }
    const next = bots.map(b => b === previous ? bot : b)
    if (!next[0].isMain) next.unshift(...next.splice(next.findIndex(b => b.isMain), 1))
    return commit(next, bot, previous)
  })

  registerRoute('probe/delete-bot', 'POST', async request => {
    const body = await readJsonBody(request)
    const index = bots.findIndex(b => b.id === body?.botId)
    if (index < 0) return Response.json({ ok: false, error: 'Bot not found' }, { status: 404 })
    const bot = bots[index]
    if (bot.isMain) return Response.json({ ok: false, error: 'Main Bot is protected' }, { status: 403 })
    try { save(bots.filter(b => b !== bot)) } catch { return failure(500, 'Unable to save roster') }
    bots.splice(index, 1)
    board.botDeleted(bot.id)
    return Response.json({ ok: true, botId: bot.id })
  })

}

export default { name, inject, apply }
