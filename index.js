/** Owner-only Bot routes. No agent, session or native workspace services. */
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { chatHandler, openDatabase } from './src/host/chat.js'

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

export function apply(ctx) {
  const defaults = [
    {
      id: 'main-bot',
      name: 'Main Bot',
      role: '全局统筹与日常对话助手',
      isMain: true,
      avatarId: 'pebble',
      ink: 'teal',
      needsYouCount: 0,
      segmentEpoch: 1,
      contextRatio: 0.22,
    },
    {
      id: 'research-bot',
      name: 'Research Bot',
      role: 'Deep research & codebase review',
      isMain: false,
      avatarId: 'sprout',
      ink: 'moss',
      needsYouCount: 1,
      segmentEpoch: 1,
      contextRatio: 0.42,
    },
    {
      id: 'writer-bot',
      name: 'Writer Bot',
      role: 'Notes & synthesis',
      isMain: false,
      avatarId: 'cloud',
      ink: 'violet',
      needsYouCount: 0,
      segmentEpoch: 1,
      contextRatio: 0.18,
    },
    {
      id: 'repo-watcher',
      name: 'Repo Watcher',
      role: '代码仓只读巡检与提醒',
      isMain: false,
      avatarId: 'radar',
      ink: 'slate',
      needsYouCount: 1,
      segmentEpoch: 1,
      contextRatio: 0.31,
    },
  ]

  const profileDir = ctx.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
  const db = openDatabase(profileDir)
  ctx.effect(() => () => db.close(), 'dk-dsh-bots: private threads')
  const removedPath = join(profileDir, 'dk-dsh-bots.removed.json')
  const removed = new Set()
  try {
    for (const id of JSON.parse(readFileSync(removedPath, 'utf8'))) removed.add(id)
  } catch (err) { if (err.code !== 'ENOENT') throw err }
  const bots = defaults.filter(b => b.isMain || !removed.has(b.id))
  for (const row of db.prepare('SELECT data FROM custom_bots ORDER BY rowid').all()) bots.push(JSON.parse(row.data))
  const snapshotStatus = () => ({ ok: true, plugin: name, bots })

  // DSH authenticates the shared /api channel and restricts exact routes to the owner.
  function registerRoute(subPath, method, fetch) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `/api/dk-dsh-bots/${subPath}`, methods: [method], requestBody: 'buffered', fetch,
    }), `dk-dsh-bots: ${method} ${subPath}`)
  }
  registerRoute('chat', 'POST', chatHandler(ctx, db, bots))
  registerRoute('probe/status', 'GET', async () => Response.json(snapshotStatus()))

  registerRoute('probe/create-bot', 'POST', async (request) => {
    const body = await readJsonBody(request)
    if (body === null) return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 })
    const nameStr = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '协作助手'
    const bot = newBot({
      name: nameStr,
      role: typeof body.role === 'string' && body.role.trim() ? body.role.trim() : '专项协作助手',
      avatarId: typeof body.avatarId === 'string' && body.avatarId.trim() ? body.avatarId.trim() : 'pebble',
      ink: typeof body.ink === 'string' && body.ink.trim() ? body.ink.trim() : 'teal',
    })
    db.prepare('INSERT INTO custom_bots (id, data) VALUES (?, ?)').run(bot.id, JSON.stringify(bot))
    bots.push(bot)
    return Response.json({ ok: true, bot, status: snapshotStatus() })
  })

  registerRoute('probe/delete-bot', 'POST', async request => {
    const body = await readJsonBody(request)
    const index = bots.findIndex(b => b.id === body?.botId)
    if (index < 0) return failure(404, 'Bot not found')
    const bot = bots[index]
    if (bot.isMain) return failure(403, 'Main Bot is protected')
    if (defaults.includes(bot)) {
      const tmp = `${removedPath}.${randomUUID()}.tmp`
      writeFileSync(tmp, JSON.stringify([...removed, bot.id]), { flag: 'wx', mode: 0o600 })
      renameSync(tmp, removedPath)
      removed.add(bot.id)
    } else {
      db.prepare('DELETE FROM custom_bots WHERE id = ?').run(bot.id)
    }
    bots.splice(index, 1)
    return Response.json({ ok: true, botId: bot.id })
  })
}

export default { name, inject, apply }
