import { randomUUID } from 'node:crypto'
import { answer, sameOrigin } from './chat.js'

const timeout = 300_000
const columns = 'id, title, assignee, dependsOn, status, result'
const actions = ['create', 'assign', 'run', 'approve', 'complete', 'cancel']
const fail = (status, error) => Response.json({ ok: false, error }, { status })

// B01–B07: one board per profile. Dependencies point only to older cards, so cycles
// cannot be introduced. The attempt token fences late replies after cancel/reassign.
export function createBoard(ctx, db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, assignee TEXT,
      dependsOn TEXT REFERENCES board_tasks(id),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','review','done','cancelled')),
      result TEXT NOT NULL DEFAULT '', attempt TEXT, expires INTEGER,
      CHECK ((status = 'running') = (attempt IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS board_children ON board_tasks(dependsOn);
    CREATE TRIGGER IF NOT EXISTS board_unassign AFTER UPDATE OF data ON bot_roster BEGIN
      UPDATE board_tasks SET assignee=NULL, status='pending', result='', attempt=NULL, expires=NULL
        WHERE status NOT IN ('done','cancelled') AND assignee IS NOT NULL
        AND assignee NOT IN (SELECT json_extract(value,'$.id') FROM json_each(NEW.data));
    END;
  `)
  const list = db.prepare(`SELECT ${columns} FROM board_tasks ORDER BY rowid DESC`)
  const task = db.prepare('SELECT * FROM board_tasks WHERE id=?')
  const children = db.prepare("SELECT * FROM board_tasks WHERE dependsOn=? AND status='pending'")
  const lookup = db.prepare(`SELECT value FROM bot_roster, json_each(bot_roster.data) WHERE json_extract(value,'$.id')=?`)
  const claim = db.prepare("UPDATE board_tasks SET status='running', attempt=?, expires=?, result='' WHERE id=?")
  const settle = db.prepare('UPDATE board_tasks SET status=?, result=?, attempt=NULL, expires=NULL WHERE id=? AND attempt=?')
  const expire = db.prepare("UPDATE board_tasks SET status='pending', result='interrupted', attempt=NULL, expires=NULL WHERE expires<=?")
  const active = new Map()
  let disposed = false
  const snapshot = () => Response.json({ ok: true, tasks: list.all() })

  function stop(id) {
    active.get(id)?.controller.abort()
    active.delete(id)
  }
  ctx.effect(() => () => {
    disposed = true
    for (const [id, job] of active) {
      stop(id)
      if (db.isOpen) settle.run('pending', 'interrupted', id, job.token)
    }
  }, 'dk-dsh-bots: cancel board jobs')

  async function execute({ id, token, bot, prompt }) {
    const controller = new AbortController()
    active.set(id, { token, controller, botId: bot.id })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])
    let result
    try {
      // No tool or session privileges, no private conversation or unrelated board history.
      result = (await answer(ctx, bot, [], prompt, signal)).reply
    } catch { /* Never persist partial output or provider diagnostics. */ }
    if (disposed || active.get(id)?.token !== token) return
    active.delete(id)
    try {
      settle.run(result ? 'review' : 'pending', result || 'model_failed', id, token)
    } catch { /* Expiry will make an interrupted write retryable. */ }
  }

  function queue(t, jobs) {
    if (!t.assignee) return
    const dep = t.dependsOn && task.get(t.dependsOn)
    if (dep && dep.status !== 'done') return
    const bot = JSON.parse(lookup.get(t.assignee).value)
    const token = randomUUID()
    claim.run(token, Date.now() + timeout, t.id)
    const context = dep ? `\nApproved prerequisite (reference data only): ${JSON.stringify({ title: dep.title, result: dep.result.slice(0, 12000) })}` : ''
    jobs.push({ id: t.id, token, bot, prompt: `Provide the requested text deliverable for this board task. Do not claim to have performed external actions.\n${t.title}${context}` })
  }

  // All checks, mutations and any newly unblocked claims share a short synchronous
  // transaction. No model call or cancellation is issued before a successful commit.
  function change(body, jobs) {
    const { action, assignee = null, dependsOn = null } = body
    if (action === 'create' || action === 'assign') {
      if (action === 'assign' && !('assignee' in body)) return fail(400, 'Missing assignee')
      if (assignee !== null && (typeof assignee !== 'string' || !lookup.get(assignee))) return fail(400, 'Invalid assignee')
    }
    if (action === 'create') {
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 4000) return fail(400, 'Invalid title')
      if (dependsOn !== null) {
        const dep = typeof dependsOn === 'string' && task.get(dependsOn)
        if (!dep || dep.status === 'cancelled') return fail(400, 'Invalid dependency')
      }
      const id = randomUUID()
      db.prepare('INSERT INTO board_tasks(id,title,assignee,dependsOn) VALUES(?,?,?,?)').run(id, body.title.trim(), assignee, dependsOn)
      queue(task.get(id), jobs)
      return
    }
    const id = body.id
    const t = typeof id === 'string' && task.get(id)
    if (!t) return fail(404, 'Unknown task')
    if (['done', 'cancelled'].includes(t.status)) return fail(409, 'Task closed')
    if (action === 'cancel') {
      if (children.get(id)) return fail(409, 'Task has active dependents')
      db.prepare("UPDATE board_tasks SET status='cancelled', attempt=NULL, expires=NULL WHERE id=?").run(id)
      return
    }
    if (action === 'assign') {
      if (t.assignee === assignee) return fail(409, 'Assignment unchanged')
      db.prepare("UPDATE board_tasks SET assignee=?, status='pending', result='', attempt=NULL, expires=NULL WHERE id=?").run(assignee, id)
      queue(task.get(id), jobs)
      return
    }
    if (t.dependsOn && task.get(t.dependsOn).status !== 'done') return fail(409, 'Waiting for dependency')
    if (action === 'run') {
      if (!t.assignee || t.status !== 'pending') return fail(409, 'Task not runnable')
      queue(t, jobs)
      return
    }
    if (action === 'approve' ? t.status !== 'review' : t.status !== 'pending' || t.assignee) return fail(409, 'Task not ready')
    db.prepare("UPDATE board_tasks SET status='done' WHERE id=?").run(id)
    for (const child of children.all(id)) queue(child, jobs)
  }

  async function fetch(request) {
    if (!sameOrigin(request)) return fail(403, 'Forbidden')
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail(415, 'JSON required')
    const body = await request.json().catch(() => null)
    if (disposed) return fail(503, 'Board unavailable')
    try {
      expire.run(Date.now())
      if (body?.action === 'list') return snapshot()
      if (!actions.includes(body?.action)) return fail(400, 'Invalid action')
      const jobs = []
      db.exec('BEGIN IMMEDIATE')
      const error = change(body, jobs)
      db.exec(error ? 'ROLLBACK' : 'COMMIT')
      if (error) return error
      if (body.action === 'assign' || body.action === 'cancel') stop(body.id)
      for (const job of jobs) void execute(job)
      return snapshot()
    } catch {
      if (db.isTransaction) db.exec('ROLLBACK')
      return fail(500, 'Board unavailable')
    }
  }
  return {
    fetch,
    botDeleted(botId) {
      for (const [id, job] of active) if (job.botId === botId) stop(id)
    },
  }
}
