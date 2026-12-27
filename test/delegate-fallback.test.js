import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const textOfNode = (node) => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join('')
  return textOfNode(node.props?.children)
}

const findAll = (node, pred, out = []) => {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children !== undefined) findAll(node.props.children, pred, out)
  return out
}

function team(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Research', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'Research', sessionId: 'c', createdAt: 3 },
      d: { id: 'd', name: 'Scout', role: 'Research', sessionId: 'd', createdAt: 4 },
      ...extra.bots,
    },
    rooms: extra.rooms ?? {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function start(seed = team()) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-fallback-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const agents = new Map()
  let nextSession = 1
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `ext-sub-${nextSession++}` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      events: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  ctx.get = key => (key === 'agents' ? agents : undefined)
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data, extra) => {
    if (type === 'turn/start') agentOf(id).status = 'running'
    if (type === 'turn/end') agentOf(id).status = 'idle'
    if (type === 'user/message') agentOf(id).session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agentOf(id).session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const exchanges = async (a, b) => (await call('exchange', { a, b })).value ?? []
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { rt, ctx, agents, agentOf, emit, tool, exchanges, stop }
}

const { outputFiles: cellBundleFiles } = await build({
  stdin: {
    contents: `export { ToolCell } from './src/client/cells.js'`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'cells-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'c-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'c-stub' }, () => ({
        contents: `
          export const MarkdownText = ({ text }) => text ?? null
          export const writeClipboard = async () => true
          export const fileExtension = () => ''
          export const fileSizeText = () => ''
        `,
        loader: 'js',
      }))
    },
  }],
})

function loadToolCellHarness() {
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...props, children: children.flat(Infinity) },
  })
  const reactStub = {
    createElement,
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      render() { return this.props.children ?? null }
    },
    createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
    useContext: ctx => ctx?._currentValue,
    memo: fn => fn,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'cell-fb-id',
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: { activeElement: null, querySelector: () => null },
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react' ? reactStub : id === 'react-dom' ? { createPortal: n => n } : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(cellBundleFiles[0].text, sandbox)

  const renderTree = (node) => {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node.type === 'function') {
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const inst = new node.type(node.props)
        return renderTree(inst.render())
      }
      return renderTree(node.type(node.props))
    }
    if (node.props?.children !== undefined) {
      return { ...node, props: { ...node.props, children: renderTree(node.props.children) } }
    }
    return node
  }
  return {
    renderToolCell(props) {
      return renderTree(createElement(sandbox.module.exports.ToolCell, props))
    },
  }
}

test('fallback_to keeps the primary Bot when it is idle', async (t) => {
  const { agents, tool, stop } = await start()
  t.after(stop)

  const out = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer', 'Scout'], goal: 'Check release notes' }, 'a')
  assert.match(out, /^Delegated work #W1 to Writer\./)
  assert.doesNotMatch(out, /Switched from/)
  assert.equal(agents.get('b').calls.length, 1)
  assert.equal(agents.get('c')?.calls.length ?? 0, 0)
  assert.equal(agents.get('d')?.calls.length ?? 0, 0)
})

test('fallback_to switches to the first idle Bot when primary is busy and records work under it', async (t) => {
  const { rt, agents, emit, tool, exchanges, stop } = await start()
  t.after(stop)

  // Make Writer busy with a live running turn.
  emit('b', 'turn/start', { turn: 1 })
  const out = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer', 'Scout'], goal: 'Investigate AgentReach' }, 'a')
  assert.match(out, /^Delegated work #W1 to Reviewer\./)
  assert.match(out, /Switched from Writer \(working/)
  assert.equal(agents.get('b').calls.length, 0)
  assert.equal(agents.get('c').calls.length, 1)
  assert.equal(agents.get('d')?.calls.length ?? 0, 0)

  const work = rt.resolveWork('W1')?.dbWork
  assert.equal(work?.botId, 'c')
  assert.equal((await exchanges('a', 'c')).length, 1)
  assert.equal((await exchanges('a', 'b')).length, 0)
})

test('fallback_to switches away when primary is blocked by approval, question card, or paused work', async (t) => {
  const { rt, agents, tool, stop } = await start()
  t.after(stop)

  // 1. Pending user approval.
  const origApprovals = rt.approvalsView
  rt.approvalsView = () => [{ botId: 'b', sessionId: 'b', tool: 'bash', at: Date.now() }]
  try {
    const out1 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'Task 1' }, 'a')
    assert.match(out1, /^Delegated work #W1 to Reviewer\./)
    assert.match(out1, /Switched from Writer \(waiting for the user's approval/)
  } finally {
    rt.approvalsView = origApprovals
  }

  // 2. Pending question card (Reviewer is now running W1, so Scout should be picked).
  rt.state.questions.b = { askedAt: Date.now(), prompt: 'Pick one' }
  try {
    assert.equal(rt.botLoadOf('b').blocked, true)
    assert.equal(rt.botLoadOf('b').hasUserCard, true)
    const out2 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer', 'Scout'], goal: 'Task 2' }, 'a')
    assert.match(out2, /^Delegated work #W2 to Scout\./)
    assert.match(out2, /Switched from Writer \(/)
  } finally {
    delete rt.state.questions.b
  }

  // 3. Paused work on Writer (Reviewer and Scout are both busy now, so pick non-blocked least-loaded).
  const paused = rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'b' }).work
  rt.coordDb.pauseWork(paused.workId, { reason: 'user_pause' })
  assert.equal(rt.botLoadOf('b').blocked, true)
  assert.equal(rt.botLoadOf('b').pausedWorks, 1)
  const out3 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'Task 3' }, 'a')
  assert.match(out3, /^Delegated work #W3 to Reviewer \(queued while Reviewer is busy\)\./)
  assert.match(out3, /Switched from Writer \(/)
  assert.equal(agents.get('b')?.calls.length ?? 0, 0)
})

test('concurrent Promise.all delegations with identical fallback_to split across idle Bots', async (t) => {
  const { agents, tool, stop } = await start()
  t.after(stop)

  const [r1, r2] = await Promise.all([
    tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'Parallel A' }, 'a'),
    tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'Parallel B' }, 'a'),
  ])
  const targets = [r1, r2].map(out => out.match(/to (Writer|Reviewer)/)?.[1]).sort()
  assert.deepEqual(targets, ['Reviewer', 'Writer'])
  assert.equal(agents.get('b').calls.length, 1)
  assert.equal(agents.get('c').calls.length, 1)
})

test('botLoadOf ignores idle foreground rows and avoids double-counting speaking room turns', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  rt.ensureForegroundWorkForBot('b')
  const idleLoad = rt.botLoadOf('b')
  assert.equal(idleLoad.idle, true)
  assert.equal(idleLoad.activeCount, 0)

  const w = rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'b' }).work
  rt.coordDb.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'active work' })
  rt.coordDb.claimReady()
  emit('b', 'turn/start', { turn: 1 })
  rt.roomProgress.set('round-1', { roomId: 'r1', slots: [{ id: 'b', status: 'speaking' }] })
  try {
    const busyLoad = rt.botLoadOf('b')
    assert.equal(busyLoad.idle, false)
    assert.equal(busyLoad.activeCount, 1)
  } finally {
    rt.roomProgress.delete('round-1')
  }
})

test('when all candidates are busy, fallback_to picks least-loaded non-blocked Bot and ties keep primary', async (t) => {
  const { rt, emit, tool, stop } = await start()
  t.after(stop)

  // Writer has 1 running + 2 queued = 3 active; Reviewer has 1 running = 1 active.
  emit('b', 'turn/start', { turn: 1 })
  const b1 = rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'b' }).work
  rt.coordDb.receiveMessage({ workId: b1.workId, kind: 'request', bodyPreview: 'b1' })
  rt.coordDb.claimReady({ workId: b1.workId })
  const b2 = rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'b' }).work
  rt.coordDb.receiveMessage({ workId: b2.workId, kind: 'request', bodyPreview: 'b2' })
  const b3 = rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'b' }).work
  rt.coordDb.receiveMessage({ workId: b3.workId, kind: 'request', bodyPreview: 'b3' })

  emit('c', 'turn/start', { turn: 1 })
  const c1 = rt.coordDb.createWork({ botId: 'c', kind: 'task', sessionId: 'c' }).work
  rt.coordDb.receiveMessage({ workId: c1.workId, kind: 'request', bodyPreview: 'c1' })
  rt.coordDb.claimReady({ workId: c1.workId })

  // Mark live claims in the test harness so kickScheduler queues behind the active turns instead of starting immediately.
  const out1 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'Least loaded' }, 'a')
  assert.match(out1, /^Delegated work #W1 to Reviewer\b/)
  assert.match(out1, /Switched from Writer/)
  assert.equal(rt.resolveWork('W1')?.dbWork?.botId, 'c')

  // Add another queued task to Reviewer so both are equally loaded at 3 -> tie breaks back to primary (Writer).
  const c2 = rt.coordDb.createWork({ botId: 'c', kind: 'task', sessionId: 'c' }).work
  rt.coordDb.receiveMessage({ workId: c2.workId, kind: 'request', bodyPreview: 'c2' })
  assert.equal(rt.botLoadOf('b').activeCount, 3)
  assert.equal(rt.botLoadOf('c').activeCount, 3)
  const out2 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'Tie breaker' }, 'a')
  assert.match(out2, /^Delegated work #W2 to Writer\b/)
  assert.doesNotMatch(out2, /Switched from/)
  assert.equal(rt.resolveWork('W2')?.dbWork?.botId, 'b')
})

test('deliver_to user switches to an idle fallback Bot when primary is busy', async (t) => {
  const { agents, emit, tool, stop } = await start()
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  const out = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], deliver_to: 'user', goal: 'Say hi to user' }, 'a')
  assert.match(out, /^Delegated to Reviewer\. It will answer the user in its own chat/)
  assert.match(out, /Switched from Writer \(working/)
  assert.equal(agents.get('b').calls.length, 0)
  assert.equal(agents.get('c').calls.length, 1)
})

test('group chat delegate_work skips out-of-group fallbacks, switches to idle member, and still refuses out-of-group primary', async (t) => {
  const seed = team({
    rooms: {
      r1: {
        id: 'r1',
        name: 'Research',
        members: ['a', 'b', 'c'],
        mode: 'admin',
        admin: 'a',
        named: true,
        sessions: { a: 'ga', b: 'gb', c: 'gc' },
        log: [],
        seq: 0,
        seen: {},
      },
    },
  })
  const { rt, emit, tool, stop } = await start(seed)
  t.after(stop)

  const postedTo = []
  const origPostToRoom = rt.postToRoom
  rt.postToRoom = async (room, sender, message) => {
    postedTo.push({ roomId: room.id, senderId: sender.id, message })
    return { ok: true }
  }
  try {
    // Out-of-group primary still fails even if fallback is in the group.
    await assert.rejects(
      tool('delegate_work', { to: 'Scout', fallback_to: ['Reviewer'], goal: 'Check docs' }, 'ga'),
      /^Error: Not sent: Scout is not in "Research"/,
    )
    assert.equal(postedTo.length, 0)

    // Busy primary switches to idle in-group Reviewer, skipping out-of-group Scout.
    emit('gb', 'turn/start', { turn: 1 })
    const out = await tool('delegate_work', { to: 'Writer', fallback_to: ['Scout', 'Reviewer'], goal: 'Check docs' }, 'ga')
    assert.match(out, /^Called Reviewer in "Research"\./)
    assert.match(out, /Switched from Writer \(working/)
    assert.equal(postedTo.length, 1)
    assert.match(postedTo[0].message, /^@Reviewer /)
  } finally {
    rt.postToRoom = origPostToRoom
  }
})

test('fallback_to filters unknown names, self, upstream waiters, and Main Bots in external sessions', async (t) => {
  const { rt, agents, emit, tool, stop } = await start()
  t.after(stop)

  // Unknown name and self are ignored; valid fallback still works when Writer is busy.
  emit('b', 'turn/start', { turn: 1 })
  const out = await tool('delegate_work', { to: 'Writer', fallback_to: ['Ghost', 'Chief', 'Reviewer'], goal: 'Check' }, 'a')
  assert.match(out, /^Delegated work #W1 to Reviewer\./)

  // Upstream waiter is skipped even when Scout is busy (so Chief would otherwise be chosen).
  const w1Id = rt.resolveWork('W1').id
  emit('c', 'turn/start', { turn: 1 })
  emit('d', 'turn/start', { turn: 1 })
  rt.live.get('c').info = { work: w1Id }
  const upstreamOut = await tool('delegate_work', { to: 'Scout', fallback_to: ['Chief'], goal: 'Subtask' }, 'c')
  assert.match(upstreamOut, /^Delegated work #W2 to Scout\./)
  assert.doesNotMatch(upstreamOut, /Switched from/)
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)
  emit('d', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // External session: Main Bot in fallback_to is skipped, primary Main Bot is still refused.
  const extRoot = rt.coordDb.createWork({
    botId: 'b',
    kind: 'task',
    originKind: 'external',
    sessionId: 'ext-main',
    externalRunId: 'run-ext-1',
    logicalAddress: 'ext:t1',
    meta: { externalRole: 'root', threadId: 't1' },
  }).work
  rt.externalOwners.set('ext-main', {
    threadId: 't1',
    botId: 'b',
    callerId: 'caller-1',
    threadKey: 't1',
    role: 'root',
    rootWorkId: extRoot.workId,
    sessionEpoch: 1,
    createdAt: Date.now(),
  })
  await assert.rejects(
    tool('delegate_work', { to: 'Chief', fallback_to: ['Reviewer'], goal: 'Forbidden primary' }, 'ext-main'),
    /Not sent: "Chief" is not available in external sessions/,
  )
  // Make Scout busy in this external run -> skips Chief (Main Bot) and falls back to Reviewer.
  const extSub = rt.coordDb.createWork({
    botId: 'd',
    kind: 'task',
    originKind: 'external',
    parentWorkId: extRoot.workId,
    rootWorkId: extRoot.workId,
    sessionId: 'ext-sub-busy',
    logicalAddress: 'ext:sub:busy',
    meta: { externalRole: 'sub', rootWorkId: extRoot.workId },
  }).work
  rt.coordDb.receiveMessage({ workId: extSub.workId, kind: 'request', bodyPreview: 'busy sub' })
  rt.coordDb.claimReady({ workId: extSub.workId })
  const extOut = await tool('delegate_work', { to: 'Scout', fallback_to: ['Chief', 'Reviewer'], goal: 'External task' }, 'ext-main')
  assert.match(extOut, /^Delegated work #W3 to Reviewer\./)
  assert.match(extOut, /Switched from Scout \(busy\)\./)
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)
})

test('request_id replays the original fallback receipt after primary becomes idle', async (t) => {
  const { rt, agents, emit, tool, stop } = await start()
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  const first = await tool('delegate_work', {
    to: 'Writer',
    fallback_to: ['Reviewer'],
    goal: 'Idempotent check',
    request_id: 'fb-req-1',
  }, 'a')
  assert.match(first, /^Delegated work #W1 to Reviewer\./)

  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const replay = await tool('delegate_work', {
    to: 'Writer',
    fallback_to: ['Reviewer'],
    goal: 'Idempotent check',
    request_id: 'fb-req-1',
  }, 'a')
  assert.equal(replay, first)
  assert.equal(agents.get('b').calls.length, 0)
  assert.equal(agents.get('c').calls.length, 1)
  assert.equal(rt.coordDb.listWorks({ botId: 'b', kind: 'task' }).length, 0)
  assert.equal(rt.coordDb.listWorks({ botId: 'c', kind: 'task' }).length, 1)
})

test('ToolCell displays switched fallback Bot including overlapping CJK names and opens its exchange', () => {
  const { renderToolCell } = loadToolCellHarness()
  const opened = []
  const roster = {
    byId: {
      a: { id: 'a', name: 'Chief', color: 'gray' },
      r1: { id: 'r1', name: '信息专员', color: 'orange' },
      r2: { id: 'r2', name: '信息专员2', color: 'blue' },
    },
    bots: [
      { id: 'a', name: 'Chief', color: 'gray' },
      { id: 'r1', name: '信息专员', color: 'orange' },
      { id: 'r2', name: '信息专员2', color: 'blue' },
    ],
    rooms: [],
    roomsById: {},
    exchangeTurns: {},
  }
  const tree = renderToolCell({
    sessionId: 'a',
    node: {
      data: {
        root: {
          turn: 1,
          kind: 'tool-result',
          name: 'delegate_work',
          callId: 'c-fb-1',
          argsRaw: JSON.stringify({ to: '信息专员', fallback_to: ['信息专员', '信息专员2'], goal: '查 agentreach' }),
          content: [{ type: 'text', text: 'Delegated work #W7 to 信息专员2. Its result returns automatically and closes work #W7 when done; do not wait or poll. Switched from 信息专员 (working in its own chat).' }],
        },
      },
    },
    useRoster: sel => sel(roster),
    useUi: sel => sel({ reactions: {} }),
    useWork: sel => sel({ bots: {}, rooms: {} }),
    actions: { openExchange: (from, to) => opened.push([from, to]) },
  })
  const event = findAll(tree, n => n.props?.className === 'bt-event')[0]
  assert.ok(event, 'ToolCell should render an EventLine for delegate_work')
  assert.match(textOfNode(event), /信息专员2/)
  assert.equal(textOfNode(event).includes('信息专员2'), true)
  const btn = findAll(event, n => typeof n.props?.onClick === 'function')[0]
  assert.ok(btn, 'EventLine should be clickable')
  btn.props.onClick()
  assert.deepEqual(opened, [['a', 'r2']])
})

test('botLoadOf treats runningJobs, activeSubagents, and stopping works as busy and triggers fallback_to', async (t) => {
  const { rt, tool, stop } = await start()
  t.after(stop)

  const origRunningJobs = rt.runningJobs
  const origHasSubagents = rt.hasSubagents
  try {
    // 1. Background shell job on Writer (no live turn).
    rt.runningJobs = sid => (sid === 'b' ? [{ id: 'job-1' }] : [])
    rt.hasSubagents = () => false
    assert.equal(rt.botLoadOf('b').idle, false)
    assert.equal(rt.botLoadOf('b').runningJobs, 1)
    const out1 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'After shell job' }, 'a')
    assert.match(out1, /^Delegated work #W1 to Reviewer\./)
    assert.match(out1, /Switched from Writer/)

    // 2. Active subagent on Writer (Reviewer is now running W1, so pick Scout).
    rt.runningJobs = () => []
    rt.hasSubagents = sid => sid === 'b'
    assert.equal(rt.botLoadOf('b').idle, false)
    assert.equal(rt.botLoadOf('b').activeSubagents, 1)
    const out2 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer', 'Scout'], goal: 'During subagent' }, 'a')
    assert.match(out2, /^Delegated work #W2 to Scout\./)
    assert.match(out2, /Switched from Writer/)

    // 3. Stopping work on Writer marks it blocked and non-idle.
    rt.hasSubagents = () => false
    const origListWorks = rt.coordDb.listWorks
    const stoppingWork = rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'b' }).work
    rt.coordDb.listWorks = (opts) => origListWorks(opts).map(w => (w.workId === stoppingWork.workId ? { ...w, status: 'stopping' } : w))
    try {
      const load3 = rt.botLoadOf('b')
      assert.equal(load3.idle, false)
      assert.equal(load3.blocked, true)
      assert.equal(load3.stoppingWorks, 1)
      const out3 = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], goal: 'While stopping' }, 'a')
      assert.match(out3, /^Delegated work #W3 to Reviewer\b/)
      assert.match(out3, /Switched from Writer/)
    } finally {
      rt.coordDb.listWorks = origListWorks
    }
  } finally {
    rt.runningJobs = origRunningJobs
    rt.hasSubagents = origHasSubagents
  }
})

test('botLoadOf counts foreground unreadInbox depth even when runningWorks > 0', async (t) => {
  const { rt, emit, tool, stop } = await start()
  t.after(stop)

  const fgB = rt.ensureForegroundWorkForBot('b')
  const fgC = rt.ensureForegroundWorkForBot('c')
  emit('b', 'turn/start', { turn: 1 })
  emit('c', 'turn/start', { turn: 1 })
  for (let i = 1; i <= 3; i += 1) {
    rt.coordDb.receiveMessage({ workId: fgB.workId, kind: 'request', bodyPreview: `b-msg-${i}` })
  }
  rt.coordDb.receiveMessage({ workId: fgC.workId, kind: 'request', bodyPreview: 'c-msg-1' })
  rt.coordDb.claimReady({ workId: fgB.workId })
  rt.coordDb.claimReady({ workId: fgC.workId })
  // Receive additional unread messages while both foreground works are already running.
  rt.coordDb.receiveMessage({ workId: fgB.workId, kind: 'request', bodyPreview: 'b-msg-4' })
  rt.coordDb.receiveMessage({ workId: fgC.workId, kind: 'request', bodyPreview: 'c-msg-2' })

  const loadB = rt.botLoadOf('b')
  const loadC = rt.botLoadOf('c')
  assert.ok(loadB.runningWorks > 0 && loadC.runningWorks > 0)
  assert.ok(loadB.activeCount > loadC.activeCount, `expected Writer (${loadB.activeCount}) > Reviewer (${loadC.activeCount})`)

  const out = await tool('delegate_work', { to: 'Writer', fallback_to: ['Reviewer'], deliver_to: 'user', goal: 'Lighter inbox' }, 'a')
  assert.match(out, /^Delegated to Reviewer\./)
  assert.match(out, /Switched from Writer/)
})

test('request_id replays after a fallback Bot in fallback_to is deleted', async (t) => {
  const { rt, emit, tool, stop } = await start()
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  const first = await tool('delegate_work', {
    to: 'Writer',
    fallback_to: ['Scout', 'Reviewer'],
    goal: 'Delete-safe replay',
    request_id: 'fb-del-1',
  }, 'a')
  assert.match(first, /^Delegated work #W1 to Scout\./)

  delete rt.state.bots.d
  const replay = await tool('delegate_work', {
    to: 'Writer',
    fallback_to: ['Scout', 'Reviewer'],
    goal: 'Delete-safe replay',
    request_id: 'fb-del-1',
  }, 'a')
  assert.equal(replay, first)
})

test('ToolCell resolves primary prefix collisions, lowercase/@-prefixed fallbacks, and group paused receipts', () => {
  const { renderToolCell } = loadToolCellHarness()
  const roster = {
    byId: {
      a: { id: 'a', name: 'Chief', color: 'gray' },
      r1: { id: 'r1', name: '信息专员', color: 'orange' },
      r2: { id: 'r2', name: '信息专员 (测试)', color: 'blue' },
      r3: { id: 'r3', name: '信息专员2', color: 'green' },
      rev: { id: 'rev', name: 'Reviewer', color: 'purple' },
    },
    bots: [
      { id: 'a', name: 'Chief', color: 'gray' },
      { id: 'r1', name: '信息专员', color: 'orange' },
      { id: 'r2', name: '信息专员 (测试)', color: 'blue' },
      { id: 'r3', name: '信息专员2', color: 'green' },
      { id: 'rev', name: 'Reviewer', color: 'purple' },
    ],
    rooms: [],
    roomsById: {},
    exchangeTurns: {},
  }
  const renderCase = (args, text) => {
    const opened = []
    const tree = renderToolCell({
      sessionId: 'a',
      node: {
        data: {
          root: {
            turn: 1,
            kind: 'tool-result',
            name: 'delegate_work',
            callId: 'c-case',
            argsRaw: JSON.stringify(args),
            content: [{ type: 'text', text }],
          },
        },
      },
      useRoster: sel => sel(roster),
      useUi: sel => sel({ reactions: {} }),
      useWork: sel => sel({ bots: {}, rooms: {} }),
      actions: { openExchange: (from, to) => opened.push([from, to]) },
    })
    const event = findAll(tree, n => n.props?.className === 'bt-event')[0]
    assert.ok(event, `Expected EventLine for ${text}`)
    const btn = findAll(event, n => typeof n.props?.onClick === 'function')[0]
    btn?.props.onClick()
    return { label: textOfNode(event), opened }
  }

  // Primary name with parenthetical suffix must not be falsely matched as shorter fallback.
  const case1 = renderCase(
    { to: '信息专员 (测试)', fallback_to: ['信息专员'], goal: 'Check' },
    'Delegated work #W1 to 信息专员 (测试). Its result returns automatically.',
  )
  assert.match(case1.label, /信息专员 \(测试\)/)
  assert.deepEqual(case1.opened, [['a', 'r2']])

  // @-prefixed fallback resolves canonical roster name.
  const case2 = renderCase(
    { to: '信息专员', fallback_to: ['@信息专员2'], goal: 'Check' },
    'Delegated work #W2 to 信息专员2. Its result returns automatically.',
  )
  assert.match(case2.label, /信息专员2/)
  assert.deepEqual(case2.opened, [['a', 'r3']])

  // Lowercase fallback resolves canonical roster name.
  const case3 = renderCase(
    { to: 'Chief', fallback_to: ['reviewer'], goal: 'Check' },
    'Delegated work #W3 to Reviewer. Its result returns automatically.',
  )
  assert.match(case3.label, /Reviewer/)
  assert.deepEqual(case3.opened, [['a', 'rev']])

  // Group paused receipt resolves to the called Bot.
  const case4 = renderCase(
    { to: '信息专员', fallback_to: ['Reviewer'], goal: 'Check' },
    'Paused in "Research": no progress detected on this chain. The call to Reviewer waits until the user continues or writes in the group.',
  )
  assert.match(case4.label, /Reviewer/)
  assert.deepEqual(case4.opened, [['a', 'rev']])
})
