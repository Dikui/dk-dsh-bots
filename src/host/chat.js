import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openDatabase(profile) {
  if (!profile) throw new Error('Bot chat requires a DSH profile directory')
  const dir = join(profile, 'dk-dsh-bots')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'chat.sqlite'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_bots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY, bot TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
      updated INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS by_bot ON threads(bot, updated);
    CREATE TABLE IF NOT EXISTS turns (
      seq INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id),
      prompt TEXT NOT NULL, reply TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_thread ON turns(thread, seq);
    CREATE TRIGGER IF NOT EXISTS update_thread AFTER INSERT ON turns BEGIN
      UPDATE threads SET title = CASE WHEN title = '' THEN substr(NEW.prompt, 1, 48) ELSE title END,
        updated = (SELECT max(updated) + 1 FROM threads) WHERE id = NEW.thread;
    END;
  `)
  return db
}

function fail(status, error) {
  return Response.json({ ok: false, error }, { status })
}

function sameOrigin(request) {
  // The DSH bridge builds request.url against dsh.internal, retaining the original Host header.
  const origin = request.headers.get('origin')
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin') return false
  if (!origin) return true // Non-browser clients still require DSH owner authentication.
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol) && url.host === (request.headers.get('host') ?? new URL(request.url).host)
  } catch { return false }
}

function transcript(turns) {
  return turns.flatMap(t => [{ role: 'user', content: t.prompt }, { role: 'assistant', content: t.reply }])
}

async function answer(ctx, bot, turns, text, signal) {
  const llm = ctx.get('llm')
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  if (!llm || !selection?.provider || !selection.model) throw new Error('No default model')
  const user = value => ({ role: 'user', content: [{ type: 'text', text: value }] })
  // Bound each request without dropping any saved history. Include only complete recent turns.
  let budget = 48000 - text.length
  let start = turns.length
  while (start > 0) {
    const t = turns[start - 1]
    budget -= t.prompt.length + t.reply.length
    if (budget < 0) break
    start--
  }
  const messages = turns.slice(start).flatMap(t => [user(t.prompt), {
    role: 'assistant', id: `bot-reply-${t.seq}`,
    source: { kind: 'model', provider: t.provider, model: t.model },
    content: [{ type: 'text', text: t.reply }],
  }])
  messages.push(user(text))
  const options = {
    ...selection, messages, signal,
    system: `You are ${bot.name}. Role: ${bot.role}. This is a private text chat. You cannot access DSH sessions or execute tools.`,
  }
  let delta = '', complete = '', stopped = false
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'text-delta') delta += chunk.text
    if (chunk.type === 'block-end' && chunk.block.type === 'text') complete += chunk.block.text
    if (chunk.type === 'finish') stopped = chunk.reason.kind === 'stop'
  }
  const reply = complete || delta
  if (!stopped || !reply.trim() || signal.aborted) throw new Error('Incomplete response')
  return { ...selection, reply }
}

export function chatHandler(ctx, db, bots) {
  const list = db.prepare('SELECT id, title FROM threads WHERE bot = ? ORDER BY updated DESC, rowid DESC')
  const create = db.prepare('INSERT INTO threads (bot, id, updated) SELECT ?, ?, coalesce(max(updated), 0) + 1 FROM threads')
  const history = db.prepare('SELECT * FROM turns WHERE thread = ? ORDER BY seq')
  const append = db.prepare('INSERT INTO turns (thread, prompt, reply, provider, model) VALUES (?, ?, ?, ?, ?)')
  const busy = new Set()
  const disposed = new AbortController()
  ctx.effect(() => () => disposed.abort(), 'dk-dsh-bots: cancel pending calls')
  return async request => {
    if (!sameOrigin(request)) return fail(403, 'Forbidden')
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail(415, 'JSON required')
    const body = await request.json().catch(() => null)
    if (!body) return fail(400, 'Invalid JSON')
    const bot = bots.find(b => b.id === body?.botId)
    if (!bot) return fail(404, 'Unknown Bot')
    const { action, threadId, text } = body
    if (!['load', 'peek', 'new', 'send'].includes(action)) return fail(400, 'Invalid action')
    if (action === 'send' && (typeof text !== 'string' || !text.trim() || text.length > 32000)) return fail(400, 'Invalid message')
    const threads = list.all(bot.id)
    if (threadId != null && !threads.some(t => t.id === threadId)) return fail(404, 'Unknown thread')
    let id = threadId ?? threads[0]?.id
    if (action === 'peek' && !id) return Response.json({ ok: true, threadId: null, threads: [], messages: [] })
    if (action === 'new' || !id) {
      id = randomUUID()
      create.run(bot.id, id)
    }
    if (action === 'send') {
      if (busy.has(id)) return fail(409, 'Thread busy')
      busy.add(id)
      try {
        const signal = AbortSignal.any([request.signal, disposed.signal, AbortSignal.timeout(300000)])
        const result = await answer(ctx, bot, history.all(id), text, signal)
        if (!bots.includes(bot)) return fail(404, 'Unknown Bot')
        append.run(id, text, result.reply, result.provider, result.model)
      } catch {
        return fail(502, 'Unable to complete Bot reply')
      } finally { busy.delete(id) }
    }
    return Response.json({ ok: true, threadId: id, threads: list.all(bot.id), messages: transcript(history.all(id)) })
  }
}
