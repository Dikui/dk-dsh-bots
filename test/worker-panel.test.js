// The Bot work-items panel: grouping rules, the flat snapshot/command contract,
// request ids on create/send, lifecycle controls, read-only rosters and zh copy.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const sleep = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
const clone = value => JSON.parse(JSON.stringify(value))

async function load() {
  const code = await loadClientBundle(`
    export { WorkerPane, WorkerEntry, WORKER_POLL_MS, newRequestId, normalizeSnapshot, itemIsClosed,
      workerStatusKey, statusLabel, isFinalWorkerStatus, workerActions, modeLabel, buildWorkGroups, WORKER_CSS } from './src/client/worker-panel.js'
    export { registerLocalePack, installLocale } from './src/client/i18n.js'
    export { ZH } from './src/client/locales/zh.js'
    export { call } from './src/client/api.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : harness.React))
  return { harness, ...mod.exports }
}

test('windowed macOS reserves the traffic-light inset before the Work items title', async () => {
  const { WORKER_CSS } = await load()
  const rule = WORKER_CSS.match(/html\[data-platform=darwin\]:not\(\[data-fullscreen\]\) \.bt-wk-top\{([^}]+)\}/)
  assert.match(rule?.[1] ?? '', /padding-left:.*var\(--bt-caption-start,76px\).*\+ 12px/)
})

function withDom(t) {
  const names = ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame']
  const before = Object.fromEntries(names.map(name => [name, globalThis[name]]))
  const noop = () => {}
  const listens = { addEventListener: noop, removeEventListener: noop }
  globalThis.window = { ...listens }
  globalThis.document = { ...listens, visibilityState: 'visible', body: { hasAttribute: () => false } }
  t.after(() => {
    for (const name of names) {
      if (before[name] === undefined) delete globalThis[name]
      else globalThis[name] = before[name]
    }
  })
}

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) { for (const child of tree) all(child, match, out); return out }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}
const textOf = node => (node === null || node === undefined || typeof node === 'boolean' ? ''
  : typeof node !== 'object' ? String(node)
    : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.children ?? []))
const hasClass = (node, name) => String(node.props?.className ?? '').split(/\s+/).includes(name)
const button = (tree, label) => all(tree, node => node.type === 'button' && textOf(node) === label)[0]
const aria = (tree, label) => all(tree, node => node.props?.['aria-label'] === label)
const formOf = tree => all(tree, node => node.type === 'form' && hasClass(node, 'bt-wk-form'))[0]
const field = (tree, name) => all(tree, node => node.props?.name === name)[0]
const itemTrigger = tree => all(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Work item')[0]
const optionButtons = tree => all(tree, node => node.type === 'button' && node.props?.role === 'option')
const itemSections = (tree, group) => all(tree, node => hasClass(node, 'bt-wk-group') && node.props['data-group'] === group)
const workerRows = tree => all(tree, node => hasClass(node, 'bt-wk-worker'))

// In-memory backend speaking the host's workerSnapshot/workerCommand contract.
function makeBackend(initial) {
  const state = clone(initial)
  const calls = []
  let seq = 0
  const snap = botId => {
    assert.ok(botId in state, `unknown bot ${botId}`)
    return state[botId]
  }
  const api = {
    calls,
    state,
    snapshot: async ({ botId }) => {
      calls.push({ kind: 'snapshot', botId })
      return clone(snap(botId))
    },
    command: async (payload) => {
      calls.push({ kind: 'command', payload: clone(payload) })
      const s = snap(payload.botId)
      if (payload.action === 'create') {
        assert.ok(payload.requestId, 'create needs requestId')
        seq += 1
        const itemId = payload.itemId || `item-new-${seq}`
        if (!payload.itemId) s.items.push({ id: itemId, botId: payload.botId, status: 'open', title: payload.title, createdAt: seq, updatedAt: seq })
        s.workers.push({
          id: `worker-new-${seq}`, botId: payload.botId, status: 'queued', itemId,
          title: payload.title, sessionId: null, cwd: payload.cwd ?? null, mode: payload.mode ?? 'read',
          model: payload.model ?? null, createdAt: seq, updatedAt: seq,
        })
        s.runs.push({ id: `run-new-${seq}`, botId: payload.botId, status: 'queued', workerId: `worker-new-${seq}`, prompt: payload.prompt, result: null, createdAt: seq, updatedAt: seq })
      } else if (payload.action === 'send') {
        assert.ok(payload.requestId, 'send needs requestId')
        seq += 1
        const worker = s.workers.find(w => w.id === payload.workerId)
        assert.ok(worker, 'send target exists')
        assert.notEqual(worker.status, 'stopped', 'stopped worker rejects send')
        if (worker.status !== 'paused') worker.status = 'queued'
        s.runs.push({ id: `run-new-${seq}`, botId: payload.botId, status: 'queued', workerId: worker.id, prompt: payload.prompt, result: null, createdAt: seq, updatedAt: seq })
      } else if (payload.action === 'pause' || payload.action === 'resume' || payload.action === 'stop') {
        const worker = s.workers.find(w => w.id === payload.workerId)
        assert.ok(worker, 'worker exists')
        if (payload.action === 'pause') worker.status = 'paused'
        if (payload.action === 'resume') worker.status = s.runs.some(r => r.workerId === worker.id && r.status === 'running') ? 'running' : 'queued'
        if (payload.action === 'stop') {
          worker.status = 'stopped'
          for (const run of s.runs) if (run.workerId === worker.id && run.status === 'queued') run.status = 'cancelled'
        }
      } else if (payload.action === 'delete') {
        const worker = s.workers.find(w => w.id === payload.workerId)
        assert.ok(worker, 'delete target exists')
        assert.equal(s.runs.some(r => r.workerId === worker.id && r.status === 'running'), false, 'delete waits for a running run')
        s.workers = s.workers.filter(w => w.id !== worker.id)
        s.runs = s.runs.filter(r => r.workerId !== worker.id)
      } else if (payload.action === 'close') {
        const item = s.items.find(i => i.id === payload.itemId)
        assert.ok(item, 'close target exists')
        item.status = 'closed'
      } else if (payload.action === 'limit') {
        assert.ok(Number.isInteger(payload.limit) && payload.limit >= 1, 'valid limit')
        s.limit = payload.limit
      } else if (payload.action === 'approveMemory') {
        if (api.rejectMemory) throw new Error(api.rejectMemory)
        const run = s.runs.find(r => r.id === payload.runId && r.workerId === payload.workerId)
        assert.ok(run, 'memory run exists')
        assert.equal(run.status, 'completed', 'memory needs a completed run')
        assert.equal(typeof payload.excerpt, 'string', 'memory excerpt is a string')
        assert.ok(payload.excerpt.length > 0 && payload.excerpt.length <= 1000, 'memory excerpt length')
        assert.ok(String(run.result).includes(payload.excerpt), 'memory excerpt is a contiguous part of the result')
        s.memories = [...(s.memories ?? []), { workerId: payload.workerId, runId: payload.runId, excerpt: payload.excerpt }]
      } else {
        assert.fail(`unknown action ${payload.action}`)
      }
      return clone(s)
    },
    finishRunning(botId) {
      for (const run of snap(botId).runs) if (run.status === 'running') run.status = 'cancelled'
    },
  }
  return api
}

const BOT_A = 'bot-a'
const BOT_B = 'bot-b'
const ROSTER = { mainBotId: BOT_A, bots: [{ id: BOT_A, name: 'Alpha', accent: 1 }, { id: BOT_B, name: 'Beta', accent: 2 }] }

const initial = {
  [BOT_A]: {
    limit: 3,
    items: [
      { id: 'item-done', botId: BOT_A, status: 'done', title: 'Finished item', createdAt: 10, updatedAt: 10 },
      { id: 'item-open', botId: BOT_A, status: 'open', title: 'Open item', createdAt: 20, updatedAt: 20 },
      { id: 'item-active', botId: BOT_A, status: 'active', title: 'Active item', createdAt: 30, updatedAt: 30 },
      { id: 'item-closed', botId: BOT_A, status: 'closed', title: 'Closed item', createdAt: 40, updatedAt: 40 },
    ],
    workers: [
      { id: 'ws-running', botId: BOT_A, status: 'running', itemId: 'item-active', title: 'Runner', sessionId: 'sess-1', cwd: '/tmp/project', mode: 'write', model: 'model-x', createdAt: 31, updatedAt: 35 },
      { id: 'ws-idle', botId: BOT_A, status: 'idle', itemId: 'item-open', title: 'Idler', sessionId: null, cwd: null, mode: 'read', model: null, createdAt: 21, updatedAt: 22 },
      { id: 'ws-closed', botId: BOT_A, status: 'idle', itemId: 'item-closed', title: 'Archived worker', sessionId: null, cwd: null, mode: 'read', model: null, createdAt: 41, updatedAt: 41 },
    ],
    runs: [
      { id: 'run-done', botId: BOT_A, status: 'completed', workerId: 'ws-running', prompt: 'First task', result: 'First answer', createdAt: 32, updatedAt: 33 },
      { id: 'run-live', botId: BOT_A, status: 'running', workerId: 'ws-running', prompt: 'Second task', result: null, createdAt: 34, updatedAt: 35 },
      { id: 'run-idle', botId: BOT_A, status: 'cancelled', workerId: 'ws-idle', prompt: 'Stopped task', result: null, createdAt: 23, updatedAt: 24 },
    ],
  },
  [BOT_B]: {
    limit: 3,
    items: [{ id: 'item-b', botId: BOT_B, status: 'active', title: 'Beta item', createdAt: 50, updatedAt: 50 }],
    workers: [{ id: 'ws-b', botId: BOT_B, status: 'running', itemId: 'item-b', title: 'Beta worker', sessionId: null, cwd: null, mode: 'read', model: null, createdAt: 51, updatedAt: 52 }],
    runs: [{ id: 'run-b', botId: BOT_B, status: 'running', workerId: 'ws-b', prompt: 'Beta task', result: null, createdAt: 53, updatedAt: 54 }],
  },
}

async function openPane(t, { backend, roster = ROSTER, initialBotId = BOT_A, actions, page, dom = true } = {}) {
  if (dom) withDom(t)
  const loaded = page ?? await load()
  const api = actions ?? { workerSnapshot: args => backend.snapshot(args), workerCommand: args => backend.command(args) }
  const draw = () => loaded.harness.render(loaded.harness.React.createElement(loaded.WorkerPane, {
    paneLeft: 300, modal: false, roster, actions: api, initialBotId,
  }))
  t.after(() => loaded.harness.unmount())
  const settle = async () => {
    let tree = draw()
    for (let i = 0; i < 4; i += 1) { await sleep(0); tree = draw() }
    return tree
  }
  return { ...loaded, draw, settle }
}

test('grouping keeps open, active and done items in Active and only closed in Closed', async () => {
  const { buildWorkGroups, itemIsClosed } = await load()
  const groups = buildWorkGroups(initial[BOT_A], BOT_A)
  assert.deepEqual(groups.active.map(row => row.item.id), ['item-active', 'item-open', 'item-done'])
  assert.deepEqual(groups.closed.map(row => row.item.id), ['item-closed'])
  assert.equal(groups.active[0].workers[0].id, 'ws-running')
  assert.equal(groups.runsByWorker.get('ws-running').length, 2)
  assert.equal(groups.totalWorkers, 3)
  assert.equal(itemIsClosed({ status: 'done' }), false)
  assert.equal(itemIsClosed({ status: 'closed' }), true)
  assert.equal(itemIsClosed({ status: 'open', closedAt: 1 }), true)
  // Another Bot's rows never leak in, and a Worker without an item gets the trailing group.
  const other = buildWorkGroups({ items: [], workers: [{ id: 'w', botId: BOT_A, status: 'idle', itemId: 'missing' }, { id: 'x', botId: BOT_B }], runs: [] }, BOT_A)
  assert.equal(other.active.length, 1)
  assert.equal(other.active[0].item.virtual, true)
  assert.deepEqual(other.active[0].workers.map(w => w.id), ['w'])
})

test('snapshot normalization and lifecycle helpers follow the store contract', async () => {
  const { normalizeSnapshot, workerActions, statusLabel, modeLabel, newRequestId, isFinalWorkerStatus } = await load()
  assert.equal(normalizeSnapshot(null), null)
  assert.equal(normalizeSnapshot({ items: [] }), null)
  const flat = normalizeSnapshot({ items: [{ id: 'i' }], workers: [], runs: [], limit: 5, extra: true })
  assert.deepEqual(flat, { items: [{ id: 'i' }], workers: [], runs: [], limit: 5 })
  const wrapped = normalizeSnapshot({ snapshot: { items: [], workers: [{ id: 'w' }], runs: [] } })
  assert.deepEqual(wrapped, { items: [], workers: [{ id: 'w' }], runs: [] })
  assert.deepEqual(workerActions('running'), { pause: true, resume: false, stop: true })
  assert.deepEqual(workerActions('paused'), { pause: false, resume: true, stop: true })
  assert.deepEqual(workerActions('queued'), { pause: true, resume: false, stop: true })
  assert.deepEqual(workerActions('stopped'), { pause: false, resume: false, stop: false })
  assert.deepEqual(workerActions('idle'), { pause: true, resume: false, stop: true })
  assert.equal(isFinalWorkerStatus('stopped'), true)
  assert.equal(isFinalWorkerStatus('paused'), false)
  assert.equal(statusLabel('running'), 'Running')
  assert.equal(statusLabel('interrupted'), 'Interrupted')
  assert.equal(modeLabel('read'), 'Read only')
  assert.equal(modeLabel('write'), 'Read and write')
  assert.equal(modeLabel(null), 'Not set')
  const ids = new Set(Array.from({ length: 20 }, () => newRequestId()))
  assert.equal(ids.size, 20)
  for (const id of ids) assert.ok(typeof id === 'string' && id.length >= 8)
})

test('the panel loads the snapshot, groups items, and creates Workers with requestId and optional fields', async (t) => {
  const backend = makeBackend(initial)
  const { draw, settle, harness } = await openPane(t, { backend })

  let tree = draw()
  assert.match(textOf(tree), /Loading…/)
  tree = await settle()
  const active = itemSections(tree, 'active')
  const closed = itemSections(tree, 'closed')
  assert.equal(active.length, 1)
  assert.equal(closed.length, 1)
  assert.deepEqual(all(active[0], n => hasClass(n, 'bt-wk-item')).map(n => n.props['data-item-id']).sort(), ['item-active', 'item-done', 'item-open'])
  assert.deepEqual(all(closed[0], n => hasClass(n, 'bt-wk-item')).map(n => n.props['data-item-id']), ['item-closed'])
  assert.equal(backend.calls.filter(c => c.kind === 'snapshot')[0].botId, BOT_A)

  // Open the create form and fill every optional field.
  button(tree, 'New work item').props.onClick()
  tree = draw()
  const form = formOf(tree)
  assert.ok(form, 'create form is open')
  field(tree, 'title').props.onChange({ target: { value: 'New task' } })
  field(tree, 'prompt').props.onChange({ target: { value: 'Please investigate' } })
  field(tree, 'cwd').props.onChange({ target: { value: '/tmp/work' } })
  field(tree, 'model').props.onChange({ target: { value: 'model-y' } })
  tree = draw()
  button(tree, 'Read and write').props.onClick()
  tree = draw()
  assert.equal(field(tree, 'mode'), undefined)
  field(tree, 'isolate').props.onChange({ target: { checked: true } })
  tree = draw()
  assert.equal(field(tree, 'isolate').props.checked, true)
  let picker = itemTrigger(tree)
  assert.ok(picker, 'work item picker is rendered')
  assert.equal(picker.props['data-value'], '')
  assert.match(textOf(picker), /Create a new work item/)
  picker.props.onClick({ detail: 0 })
  tree = draw()
  const options = optionButtons(tree)
  const labels = options.map(option => textOf(option))
  assert.deepEqual([...labels].sort(), ['Create a new work item', 'Active item', 'Finished item', 'Open item'].sort())
  assert.equal(labels.includes('Closed item'), false, 'closed items cannot take new Workers')
  options.find(option => textOf(option) === 'Open item').props.onClick()
  tree = draw()
  picker = itemTrigger(tree)
  assert.equal(picker.props['data-value'], 'item-open')
  assert.match(textOf(picker), /Open item/)
  picker.props.onClick({ detail: 0 })
  tree = draw()
  optionButtons(tree).find(option => textOf(option) === 'Create a new work item').props.onClick()
  tree = draw()
  assert.equal(itemTrigger(tree).props['data-value'], '')
  await formOf(tree).props.onSubmit({ preventDefault() {} })
  tree = await settle()
  const created = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.equal(created.botId, BOT_A)
  assert.equal(created.action, 'create')
  assert.equal(created.title, 'New task')
  assert.equal(created.prompt, 'Please investigate')
  assert.equal(created.cwd, '/tmp/work')
  assert.equal(created.model, 'model-y')
  assert.equal(created.mode, 'write')
  assert.equal(created.isolate, true)
  assert.equal(typeof created.requestId, 'string')
  assert.ok(created.requestId.length > 0)
  assert.equal('itemId' in created, false)
  assert.equal(formOf(tree), undefined, 'form closes after create')
  assert.match(textOf(tree), /New task/)
  assert.equal(workerRows(tree).some(row => row.props['data-worker-id'] === 'worker-new-1'), true)

  // A second Worker attached to an existing item: read mode by default, no isolate or new item.
  const openItem = all(tree, n => hasClass(n, 'bt-wk-item') && n.props['data-item-id'] === 'item-open')[0]
  button(openItem, 'Add Worker').props.onClick()
  tree = draw()
  assert.match(textOf(formOf(tree)), /Worker title/)
  field(tree, 'title').props.onChange({ target: { value: 'Helper' } })
  field(tree, 'prompt').props.onChange({ target: { value: 'Help with this' } })
  tree = draw()
  assert.equal(itemTrigger(tree).props['data-value'], 'item-open')
  assert.equal(field(tree, 'isolate'), undefined)
  await formOf(tree).props.onSubmit({ preventDefault() {} })
  tree = await settle()
  const attached = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.equal(attached.action, 'create')
  assert.equal(attached.itemId, 'item-open')
  assert.equal(attached.mode, 'read')
  assert.equal('isolate' in attached, false)
  assert.equal('cwd' in attached, false)
  assert.equal('model' in attached, false)
  assert.notEqual(attached.requestId, created.requestId)
  const attachedRow = workerRows(tree).find(row => row.props['data-worker-id'].startsWith('worker-new-2'))
  assert.ok(attachedRow, 'new worker appears in the item')
  harness.unmount()
})

test('item navigation keeps one detail visible and retains the selection on refresh', async (t) => {
  const { draw, settle } = await openPane(t, { backend: makeBackend(initial) })
  const visible = tree => all(tree, n => hasClass(n, 'bt-wk-item') && !n.props.hidden).map(n => n.props['data-item-id'])
  let tree = await settle()
  assert.deepEqual(visible(tree), ['item-active'])
  all(tree, n => hasClass(n, 'bt-wk-choice') && textOf(n).includes('Closed item'))[0].props.onClick()
  tree = draw()
  assert.deepEqual(visible(tree), ['item-closed'])
  aria(tree, 'Refresh')[0].props.onClick()
  tree = await settle()
  assert.deepEqual(visible(tree), ['item-closed'])
  assert.equal(all(tree, n => hasClass(n, 'bt-wk-choice') && n.props['aria-current'] === 'page').length, 1)
})

test('empty form shows a validation error and does not call the host', async (t) => {
  const backend = makeBackend(initial)
  const { draw, settle } = await openPane(t, { backend })
  let tree = await settle()
  button(tree, 'New work item').props.onClick()
  tree = draw()
  await formOf(tree).props.onSubmit({ preventDefault() {} })
  tree = await settle()
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0)
  assert.equal(all(tree, n => n.props?.role === 'alert' && hasClass(n, 'bt-wk-err')).map(textOf)[0], 'Enter a title and a prompt.')
})

test('Worker details, runs, follow-ups and pause/resume/stop/delete round-trip through commands', async (t) => {
  const backend = makeBackend(initial)
  const { draw, settle } = await openPane(t, { backend })
  let tree = await settle()

  const runningRow = workerRows(tree).find(row => row.props['data-worker-id'] === 'ws-running')
  assert.match(textOf(runningRow), /Runner/)
  assert.match(textOf(runningRow), /Running/)
  // Delete is held back while a run is running; pause and stop are offered.
  assert.equal(aria(runningRow, 'Delete')[0].props.disabled, true)
  assert.equal(aria(runningRow, 'Pause queue')[0].props.disabled, false)
  assert.equal(aria(runningRow, 'Stop')[0].props.disabled, false)
  assert.equal(aria(runningRow, 'Resume').length, 0)
  assert.equal(aria(runningRow, 'Pause queue')[0].props.title, 'Pause after the current run finishes; queued runs stay queued')
  assert.equal(aria(runningRow, 'Stop')[0].props.title, 'Abort the current run and cancel queued runs')

  // Expand details: metadata and both runs (one with a result, one still running).
  all(runningRow, n => hasClass(n, 'bt-wk-worker-toggle'))[0].props.onClick()
  tree = draw()
  let row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.match(textOf(row), /\/tmp\/project/)
  assert.match(textOf(row), /Read and write/)
  assert.match(textOf(row), /model-x/)
  assert.match(textOf(row), /First answer/)
  assert.match(textOf(row), /Second task/)
  assert.match(textOf(row), /Waiting for a result…/)
  const runs = all(row, n => hasClass(n, 'bt-wk-run'))
  assert.equal(runs.length, 2)
  assert.match(textOf(runs[0]), /Completed/)
  assert.match(textOf(runs[1]), /Running/)

  // Follow-up send carries workerId, prompt and its own requestId.
  all(row, n => hasClass(n, 'bt-wk-follow-input'))[0].props.onChange({ target: { value: 'One more thing' } })
  tree = draw()
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  const send = button(row, 'Send')
  assert.equal(send.props.disabled, false)
  send.props.onClick?.()
  all(row, n => n.type === 'form' && hasClass(n, 'bt-wk-follow'))[0].props.onSubmit({ preventDefault() {} })
  tree = await settle()
  const sent = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(Object.keys(sent).sort(), ['action', 'botId', 'prompt', 'requestId', 'workerId'])
  assert.equal(sent.action, 'send')
  assert.equal(sent.workerId, 'ws-running')
  assert.equal(sent.prompt, 'One more thing')
  assert.equal(typeof sent.requestId, 'string')
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.equal(all(row, n => hasClass(n, 'bt-wk-run')).length, 3, 'follow-up appends a run')
  assert.equal(all(row, n => hasClass(n, 'bt-wk-follow-input'))[0].props.value, '')

  // Pause queue (does not claim to freeze the current run), then resume, then stop.
  aria(row, 'Pause queue')[0].props.onClick()
  tree = await settle()
  let cmd = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(cmd, { botId: BOT_A, action: 'pause', workerId: 'ws-running' })
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.equal(aria(row, 'Pause queue').length, 0)
  assert.equal(aria(row, 'Resume').length, 1)
  assert.match(textOf(row), /Paused/)
  aria(row, 'Resume')[0].props.onClick()
  tree = await settle()
  cmd = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(cmd, { botId: BOT_A, action: 'resume', workerId: 'ws-running' })
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.equal(aria(row, 'Resume').length, 0)
  aria(row, 'Stop')[0].props.onClick()
  tree = await settle()
  cmd = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(cmd, { botId: BOT_A, action: 'stop', workerId: 'ws-running' })
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.match(textOf(row), /Stopped/)
  assert.equal(aria(row, 'Stop').length, 0)
  assert.equal(aria(row, 'Pause queue').length, 0)
  assert.equal(aria(row, 'Delete')[0].props.disabled, true, 'running run keeps delete disabled until it finishes')
  assert.equal(all(row, n => hasClass(n, 'bt-wk-follow-input'))[0].props.disabled, true, 'stopped Worker takes no follow-up')
  assert.equal(button(row, 'Send').props.disabled, true)

  // Once the aborted run settles (via Refresh), delete needs confirmation.
  backend.finishRunning(BOT_A)
  aria(tree, 'Refresh')[0].props.onClick()
  tree = await settle()
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.equal(aria(row, 'Delete')[0].props.disabled, false)
  aria(row, 'Delete')[0].props.onClick()
  tree = draw()
  row = workerRows(tree).find(r => r.props['data-worker-id'] === 'ws-running')
  assert.match(textOf(row), /Delete this Worker\?/)
  assert.equal(backend.calls.filter(c => c.kind === 'command').at(-1).payload.action, 'stop', 'asking does not delete')
  const confirm = button(row, 'Delete')
  assert.ok(confirm, 'confirmation Delete button')
  confirm.props.onClick()
  tree = await settle()
  const del = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(del, { botId: BOT_A, action: 'delete', workerId: 'ws-running' })
  assert.equal(workerRows(tree).some(r => r.props['data-worker-id'] === 'ws-running'), false)
})

test('Close item waits for pending runs, then moves the item to Closed; limit applies through the host', async (t) => {
  const backend = makeBackend(initial)
  const { draw, settle } = await openPane(t, { backend })
  let tree = await settle()

  // Active item with a running run: Close item is disabled with an explanation.
  let activeItem = all(tree, n => hasClass(n, 'bt-wk-item') && n.props['data-item-id'] === 'item-active')[0]
  let closeBtn = button(activeItem, 'Close item')
  assert.equal(closeBtn.props.disabled, true)
  assert.match(closeBtn.props.title, /queued runs/)

  // Open item: only a cancelled run remains, so closing is allowed.
  let openItem = all(tree, n => hasClass(n, 'bt-wk-item') && n.props['data-item-id'] === 'item-open')[0]
  closeBtn = button(openItem, 'Close item')
  assert.equal(closeBtn.props.disabled, false)
  closeBtn.props.onClick()
  tree = await settle()
  let cmd = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(cmd, { botId: BOT_A, action: 'close', itemId: 'item-open' })
  const closed = itemSections(tree, 'closed')
  assert.equal(closed.length, 1)
  assert.deepEqual(all(closed[0], n => hasClass(n, 'bt-wk-item')).map(n => n.props['data-item-id']).sort(), ['item-closed', 'item-open'])
  openItem = all(tree, n => hasClass(n, 'bt-wk-item') && n.props['data-item-id'] === 'item-open')[0]
  assert.equal(button(openItem, 'Add Worker'), undefined, 'closed item takes no new Workers')
  const closedWorker = workerRows(openItem)[0]
  all(closedWorker, n => hasClass(n, 'bt-wk-worker-toggle'))[0].props.onClick()
  tree = draw()
  const expandedWorker = workerRows(itemSections(tree, 'closed')[0]).find(r => r.props['data-worker-id'] === 'ws-idle')
  assert.equal(all(expandedWorker, n => hasClass(n, 'bt-wk-follow-input'))[0].props.disabled, true, 'closed item takes no follow-ups')

  // Concurrency limit: Apply is disabled until the number changes.
  let num = all(tree, n => n.props?.type === 'number' && hasClass(n, 'bt-wk-num'))[0]
  assert.equal(num.props.value, '3')
  let apply = button(tree, 'Apply')
  assert.equal(apply.props.disabled, true)
  num.props.onChange({ target: { value: '5' } })
  tree = draw()
  apply = button(tree, 'Apply')
  assert.equal(apply.props.disabled, false)
  apply.props.onClick()
  tree = await settle()
  cmd = backend.calls.filter(c => c.kind === 'command').at(-1).payload
  assert.deepEqual(cmd, { botId: BOT_A, action: 'limit', limit: 5 })
  num = all(tree, n => n.props?.type === 'number' && hasClass(n, 'bt-wk-num'))[0]
  assert.equal(num.props.value, '5')
  assert.equal(button(tree, 'Apply').props.disabled, true)
})

test('bot pills switch the snapshot subscription between Bots', async (t) => {
  const backend = makeBackend(initial)
  const { settle } = await openPane(t, { backend })
  let tree = await settle()
  assert.match(textOf(tree), /Active item/)
  assert.doesNotMatch(textOf(tree), /Beta item/)
  const pill = all(tree, n => n.type === 'button' && hasClass(n, 'bt-wk-pill') && n.props['aria-label'] === 'Beta')[0]
  assert.ok(pill)
  assert.equal(pill.props['aria-pressed'], false)
  pill.props.onClick()
  tree = await settle()
  assert.match(textOf(tree), /Beta item/)
  assert.match(textOf(tree), /Beta worker/)
  assert.doesNotMatch(textOf(tree), /Active item/)
  assert.deepEqual(backend.calls.filter(c => c.kind === 'snapshot').map(c => c.botId), [BOT_A, BOT_B])
})

test('read-only rosters keep the view but disable every mutation, even if a handler fires', async (t) => {
  const backend = makeBackend(initial)
  const { draw, settle } = await openPane(t, { backend, roster: { ...ROSTER, readOnly: true } })
  let tree = await settle()
  assert.match(textOf(tree), /Read-only: work items cannot be changed\./)
  assert.match(textOf(tree), /Active item/)
  const newBtn = button(tree, 'New work item')
  assert.equal(newBtn.props.disabled, true)
  newBtn.props.onClick()
  tree = draw()
  assert.equal(formOf(tree), undefined, 'form does not open read-only')
  // Even invoking a rendered control directly must not send a command.
  const pause = aria(tree, 'Pause queue')[0]
  assert.equal(pause.props.disabled, true)
  pause.props.onClick()
  const del = aria(tree, 'Delete')[0]
  assert.equal(del.props.disabled, true)
  del.props.onClick()
  tree = await settle()
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0)
  // Close item / Add Worker / limit are locked too.
  for (const label of ['Add Worker', 'Close item', 'Apply']) {
    const btn = button(tree, label)
    if (btn) assert.equal(btn.props.disabled, true, `${label} locked`)
  }
  assert.equal(all(tree, n => n.props?.type === 'number')[0].props.disabled, true)
  assert.equal(aria(tree, 'Refresh')[0].props.disabled, false, 'reading stays available')
  const roRow = workerRows(tree).find(row => row.props['data-worker-id'] === 'ws-running')
  all(roRow, n => hasClass(n, 'bt-wk-worker-toggle'))[0].props.onClick()
  tree = draw()
  const expandedRow = workerRows(tree).find(row => row.props['data-worker-id'] === 'ws-running')
  const saveMemory = button(expandedRow, 'Save as project memory')
  assert.ok(saveMemory)
  assert.equal(saveMemory.props.disabled, true, 'memory confirmation is locked read-only')
  saveMemory.props.onClick()
  tree = draw()
  assert.equal(all(tree, n => hasClass(n, 'bt-wk-memory')).length, 0)
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0)
})

test('a host without worker APIs reports the feature as unavailable instead of crashing', async (t) => {
  const page = await load()
  const { draw, settle } = await openPane(t, { page, actions: {} })
  let tree = draw()
  tree = await settle()
  assert.match(textOf(tree), /Work items are not available\./)
  assert.equal(button(tree, 'New work item'), undefined)
  assert.equal(button(tree, 'Retry'), undefined, 'retry is only for load failures against a real channel')
})

test('a host failure shows an alert banner that can be dismissed', async (t) => {
  const backend = makeBackend(initial)
  let fail = true
  const actions = {
    workerSnapshot: args => backend.snapshot(args),
    workerCommand: async args => {
      if (fail) throw new Error('CONFLICT')
      return backend.command(args)
    },
  }
  fail = false
  const { draw, settle } = await openPane(t, { backend, actions })
  let tree = await settle()
  // Load once, then make pause fail.
  fail = true
  aria(tree, 'Pause queue')[0].props.onClick()
  tree = await settle()
  const banner = all(tree, n => n.props?.role === 'alert' && hasClass(n, 'bt-wk-banner'))[0]
  assert.ok(banner)
  assert.match(textOf(banner), /CONFLICT/)
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0, 'failed command was not applied')
  button(banner, 'Dismiss').props.onClick()
  tree = draw()
  assert.equal(all(tree, n => n.props?.role === 'alert' && hasClass(n, 'bt-wk-banner')).length, 0)
})

test('team actions forward worker snapshot and command through the host call transport', async () => {
  const code = await loadClientBundle(`export { teamActions } from './src/client/team-core/actions.js'`)
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : makeStatefulReact().React))
  const calls = []
  const call = async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    return { items: [], workers: [], runs: [] }
  }
  const actions = mod.exports.teamActions({
    call, after: async value => value, partFor: id => id,
    roster: { getSnapshot: () => ({}) }, ui: { set() {}, getSnapshot: () => ({}) },
    live: {}, cards: {}, heldCards: {}, turnClock: {}, panelFolded: () => false,
    questionDrafts: {}, foldWrites: {}, earlierMounted: {},
  })
  assert.deepEqual(await actions.workerSnapshot({ botId: 'bot-a' }), { items: [], workers: [], runs: [] })
  const command = { botId: 'bot-a', action: 'pause', workerId: 'w-1' }
  await actions.workerCommand(command)
  assert.deepEqual(calls, [
    { endpoint: 'workerSnapshot', payload: { botId: 'bot-a' } },
    { endpoint: 'workerCommand', payload: command },
  ])
})

test('completed runs with a result can be saved to project memory only after an editable confirmation', async (t) => {
  const backend = makeBackend(initial)
  const { draw, settle } = await openPane(t, { backend })
  let tree = await settle()
  let row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  all(row, n => hasClass(n, 'bt-wk-worker-toggle'))[0].props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  let saveButton = button(row, 'Save as project memory')
  assert.ok(saveButton, 'completed run with a result offers memory saving')
  assert.equal(saveButton.props.disabled, false)
  assert.equal(all(row, n => hasClass(n, 'bt-wk-memory-input')).length, 0, 'no editor before the first click')

  // First click opens the confirmation only; nothing is sent or saved yet.
  saveButton.props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0, 'opening the confirmation saves nothing')
  let group = all(row, n => hasClass(n, 'bt-wk-memory'))[0]
  assert.ok(group)
  assert.equal(group.props.role, 'group')
  assert.equal(group.props['aria-label'], 'Save as project memory')
  assert.match(textOf(group), /Only Workers of this Bot in the same project can read this memory\./)
  let input = all(group, n => n.type === 'textarea')[0]
  assert.equal(input.props.value, 'First answer', 'excerpt starts as the original result')
  assert.equal(input.props.maxLength, 1000)
  assert.match(textOf(group), /12\/1000/)
  assert.ok(button(group, 'Cancel'))
  assert.ok(button(group, 'Save memory'))

  // Cancel closes the editor and saves nothing.
  button(group, 'Cancel').props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  assert.equal(all(row, n => hasClass(n, 'bt-wk-memory')).length, 0)
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0, 'cancel saves nothing')

  // Reopen, edit to a contiguous excerpt, and confirm: one approveMemory command with the excerpt.
  button(row, 'Save as project memory').props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  all(row, n => hasClass(n, 'bt-wk-memory-input'))[0].props.onChange({ target: { value: 'rst ans' } })
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  assert.match(textOf(all(row, n => hasClass(n, 'bt-wk-memory-count'))[0]), /7\/1000/)
  button(row, 'Save memory').props.onClick()
  tree = await settle()
  const commands = backend.calls.filter(c => c.kind === 'command')
  assert.equal(commands.length, 1)
  assert.deepEqual(commands[0].payload, { botId: BOT_A, action: 'approveMemory', workerId: 'ws-running', runId: 'run-done', excerpt: 'rst ans' })
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-running')
  assert.match(textOf(row), /Saved to project memory\./)
  assert.equal(button(row, 'Save as project memory'), undefined)
  assert.equal(button(row, 'Save memory'), undefined)
  assert.equal(backend.state[BOT_A].runs.find(r => r.id === 'run-done').result, 'First answer', 'original run result is untouched')
  assert.deepEqual(backend.state[BOT_A].memories, [{ workerId: 'ws-running', runId: 'run-done', excerpt: 'rst ans' }])
  // Running runs are not eligible.
  const liveRun = all(row, n => hasClass(n, 'bt-wk-run') && n.props['data-status'] === 'running')[0]
  assert.ok(liveRun)
  assert.equal(button(liveRun, 'Save as project memory'), undefined)
})

test('memory excerpts must be non-empty contiguous parts of the result, at most 1000 characters, and host refusals show', async (t) => {
  const state = clone(initial)
  const longResult = 'Long result '.repeat(120)
  state[BOT_A].runs.push(
    { id: 'run-long', botId: BOT_A, status: 'completed', workerId: 'ws-idle', prompt: 'Long task', result: longResult, createdAt: 25, updatedAt: 26 },
    { id: 'run-short', botId: BOT_A, status: 'completed', workerId: 'ws-idle', prompt: 'Short task', result: 'Short result', createdAt: 27, updatedAt: 28 },
    { id: 'run-empty', botId: BOT_A, status: 'completed', workerId: 'ws-idle', prompt: 'Empty task', result: null, createdAt: 29, updatedAt: 30 },
    { id: 'run-failed', botId: BOT_A, status: 'failed', workerId: 'ws-idle', prompt: 'Failed task', result: 'Failure output', createdAt: 31, updatedAt: 32 },
  )
  const backend = makeBackend(state)
  const { draw, settle } = await openPane(t, { backend })
  let tree = await settle()
  let row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  all(row, n => hasClass(n, 'bt-wk-worker-toggle'))[0].props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  // Only completed runs with a result: run-long and run-short (not empty/failed/cancelled without result).
  assert.equal(all(row, n => n.type === 'button' && textOf(n) === 'Save as project memory').length, 2)

  // The long result is prefilled with its first 1000 characters, a contiguous prefix.
  const saveButtons = all(row, n => n.type === 'button' && textOf(n) === 'Save as project memory')
  assert.equal(saveButtons.length, 2)
  saveButtons[0].props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  let group = all(row, n => hasClass(n, 'bt-wk-memory'))[0]
  assert.ok(group)
  let input = all(group, n => n.type === 'textarea')[0]
  assert.equal(input.props.maxLength, 1000)
  assert.equal(input.props.value.length, 1000)
  assert.equal(input.props.value, longResult.slice(0, 1000))
  assert.equal(longResult.includes(input.props.value), true)
  assert.match(textOf(group), /1000\/1000/)

  // More than 1000 characters is rejected locally.
  input.props.onChange({ target: { value: longResult } })
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  button(row, 'Save memory').props.onClick()
  tree = await settle()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  assert.match(textOf(row), /The excerpt must be at most 1000 characters\./)
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0)

  // Text that is not a continuous part of the original result is rejected locally.
  all(row, n => hasClass(n, 'bt-wk-memory-input'))[0].props.onChange({ target: { value: 'not in the result' } })
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  button(row, 'Save memory').props.onClick()
  tree = await settle()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  assert.match(textOf(row), /The excerpt must be a continuous part of the run result\./)
  assert.equal(backend.calls.filter(c => c.kind === 'command').length, 0)

  // Whitespace-only cannot be saved (button disabled).
  all(row, n => hasClass(n, 'bt-wk-memory-input'))[0].props.onChange({ target: { value: '   ' } })
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  assert.equal(button(row, 'Save memory').props.disabled, true)

  // A valid contiguous snippet succeeds; then a backend refusal keeps the editor open and shows the message.
  all(row, n => hasClass(n, 'bt-wk-memory-input'))[0].props.onChange({ target: { value: ' result ' } })
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  button(row, 'Save memory').props.onClick()
  tree = await settle()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  assert.deepEqual(backend.calls.filter(c => c.kind === 'command').at(-1).payload, {
    botId: BOT_A, action: 'approveMemory', workerId: 'ws-idle', runId: 'run-long', excerpt: ' result ',
  })
  backend.rejectMemory = 'No memory engine is ready for this project.'
  // The remaining eligible short run.
  button(row, 'Save as project memory').props.onClick()
  tree = draw()
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  group = all(row, n => hasClass(n, 'bt-wk-memory'))[0]
  assert.equal(all(group, n => n.type === 'textarea')[0].props.value, 'Short result')
  button(group, 'Save memory').props.onClick()
  tree = await settle()
  const banner = all(tree, n => n.props?.role === 'alert' && hasClass(n, 'bt-wk-banner'))[0]
  assert.ok(banner)
  assert.match(textOf(banner), /No memory engine is ready for this project\./)
  row = workerRows(tree).find(w => w.props['data-worker-id'] === 'ws-idle')
  const shortRun = all(row, n => hasClass(n, 'bt-wk-run') && textOf(n).includes('Short task'))[0]
  assert.ok(shortRun)
  assert.match(textOf(shortRun), /Save memory/, 'editor stays open after refusal')
  assert.doesNotMatch(textOf(shortRun), /Saved to project memory\./)
  assert.equal((backend.state[BOT_A].memories ?? []).length, 1, 'refused excerpt is not saved')
  assert.equal(backend.state[BOT_A].runs.find(r => r.id === 'run-short').result, 'Short result')
})

test('a local-desktop refusal ends the work item subscription and offers a way back', async (t) => {
  const page = await load()
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: false, error: { code: 'bot/refused', details: { reason: 'local-desktop-required' } },
  }, { status: 403 }))
  const stop = t.mock.method(globalThis, 'clearInterval')
  const actions = {
    workerSnapshot: payload => page.call('workerSnapshot', payload),
    workerCommand: () => {},
    closeWorkers: t.mock.fn(),
  }
  const { settle } = await openPane(t, { page, actions })
  const tree = await settle()
  assert.match(textOf(tree), /only available in the local desktop app/)
  assert.equal(button(tree, 'Retry'), undefined)
  assert.equal(aria(tree, 'Refresh').length, 0)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(stop.mock.callCount(), 1)
  button(tree, 'Back to chat').props.onClick()
  assert.equal(actions.closeWorkers.mock.callCount(), 1)
})

test('a failed initial snapshot offers Retry with the host message', async (t) => {
  const page = await load()
  let attempts = 0
  const actions = {
    workerSnapshot: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('host offline')
      return clone(initial[BOT_A])
    },
    workerCommand: async () => { throw new Error('unused') },
  }
  withDom(t)
  const { draw, settle } = await openPane(t, { page, backend: null, actions })
  let tree = draw()
  tree = await settle()
  assert.match(textOf(tree), /Could not load work items\./)
  assert.match(textOf(tree), /host offline/)
  button(tree, 'Retry').props.onClick()
  tree = await settle()
  assert.equal(attempts, 2)
  assert.match(textOf(tree), /Active item/)
})

// Minimal locale service the client's real i18n binds to.
function makeLocale(active) {
  const dicts = new Map()
  return {
    dicts,
    getLocale: () => ({ active, locales: [] }),
    addLanguage() {},
    register(ns, langId, dict) {
      let map = dicts.get(ns)
      if (!map) { map = new Map(); dicts.set(ns, map) }
      map.set(langId.toLowerCase(), dict)
      return () => map.delete(langId.toLowerCase())
    },
    bind(ns) {
      return (key, params) => {
        let text = dicts.get(ns)?.get(active)?.[key] ?? key
        if (params) text = text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
        return text
      }
    },
    subscribe() { return () => {} },
    resolveText(text) { return text },
  }
}

test('Chinese locale translates the panel chrome and status labels', async (t) => {
  withDom(t)
  const { registerLocalePack, installLocale, ZH, statusLabel, modeLabel, WorkerEntry, WorkerPane, harness } = await load()
  registerLocalePack('zh', { dict: ZH })
  const uninstall = installLocale(makeLocale('zh'))
  t.after(uninstall)
  t.after(() => harness.unmount())
  assert.equal(statusLabel('paused'), '已暂停')
  assert.equal(statusLabel('running'), '运行中')
  assert.equal(statusLabel('queued'), '排队中')
  assert.equal(statusLabel('stopped'), '已停止')
  assert.equal(modeLabel('write'), '读写')
  assert.equal(modeLabel('read'), '仅可查看')
  assert.equal(modeLabel(null), '未设置')
  const entry = harness.render(harness.React.createElement(WorkerEntry, { open: true, onClick() {} }))
  assert.equal(entry.props['aria-label'], '工作事项')
  assert.equal(entry.props['aria-current'], 'page')
  const backend = makeBackend(initial)
  const actions = { workerSnapshot: args => backend.snapshot(args), workerCommand: args => backend.command(args) }
  const draw = () => harness.render(harness.React.createElement(WorkerPane, { paneLeft: 0, roster: ROSTER, actions }))
  draw()
  await sleep(0)
  const done = draw()
  assert.match(textOf(done), /工作事项/)
  assert.match(textOf(done), /私有工作事项/)
  assert.equal(button(done, '新建工作事项').props.disabled, false)
  assert.equal(button(done, '关闭事项').props.disabled, true)
  button(done, '新建工作事项').props.onClick()
  const open = draw()
  assert.ok(formOf(open))
  assert.match(textOf(open), /工作事项标题/)
  assert.match(textOf(open), /启动 Worker/)
  assert.equal(aria(open, '暂停队列').length >= 1, true)
  assert.equal(aria(open, '删除')[0].props.title, '请等待当前任务结束后再删除此 Worker。')
  assert.match(textOf(open), /1 个 Worker/)
  const zhRow = workerRows(open).find(row => row.props['data-worker-id'] === 'ws-running')
  all(zhRow, n => hasClass(n, 'bt-wk-worker-toggle'))[0].props.onClick()
  let zhTree = draw()
  const zhExpanded = workerRows(zhTree).find(row => row.props['data-worker-id'] === 'ws-running')
  button(zhExpanded, '保存为项目记忆').props.onClick()
  zhTree = draw()
  assert.match(textOf(zhTree), /仅本 Bot 同项目的 Worker 可读取这条记忆。/)
  const zhGroup = all(zhTree, n => hasClass(n, 'bt-wk-memory'))[0]
  assert.ok(zhGroup)
  assert.equal(all(zhGroup, n => n.type === 'textarea')[0].props['aria-label'], '记忆摘录')
  assert.ok(button(zhGroup, '保存记忆'))
  assert.ok(button(zhGroup, '取消'))
  harness.unmount()
})
