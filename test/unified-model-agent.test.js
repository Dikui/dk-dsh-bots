import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { consumeEarlierPages, peekEarlierPage, peekEarlierPages, primeEarlierPages } from '../src/client/earlier-cache.js'

let instance = null
const slot = () => instance.slots[instance.cursor++] ??= {}
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial) {
    const own = instance
    const entry = slot()
    if (!('value' in entry)) entry.value = typeof initial === 'function' ? initial() : initial
    return [entry.value, (next) => {
      const value = typeof next === 'function' ? next(entry.value) : next
      if (Object.is(value, entry.value)) return
      entry.value = value
      own.update()
    }]
  },
  useRef(initial) {
    const entry = slot()
    entry.ref ??= { current: initial }
    return entry.ref
  },
  useEffect(run, deps) {
    const entry = slot()
    if (entry.deps && deps && deps.every((dep, index) => Object.is(dep, entry.deps[index]))) return
    entry.deps = deps
    instance.effects.push(() => { entry.cleanup?.(); entry.cleanup = run() })
  },
  useMemo: make => make(),
  useCallback: fn => fn,
  createContext: (value) => { const ctx = { value }; ctx.Provider = ({ children }) => children; return ctx },
  useContext: ctx => ctx.value,
  useSyncExternalStore: (_sub, get) => get(),
}
react.useLayoutEffect = react.useEffect

function mount(Component, firstProps) {
  const self = {
    props: firstProps, slots: [], cursor: 0, effects: [], tree: null, busy: false, again: false,
    update() {
      if (self.busy) { self.again = true; return }
      self.busy = true
      do {
        self.again = false
        instance = self
        self.cursor = 0
        self.effects = []
        try { self.tree = Component(self.props) } finally { instance = null }
        assert.equal(self.cursor, self.hookCount ??= self.cursor, 'hook count changed between renders')
        for (const effect of self.effects) effect()
      } while (self.again)
      self.busy = false
    },
  }
  self.update()
  return {
    get tree() { return self.tree },
    rerender(props) { self.props = props; self.update() },
    unmount() { for (const entry of self.slots) entry?.cleanup?.() },
  }
}

const listeners = []
let fetchResponses = {}
const sandbox = {
  window: {
    innerWidth: 1024, innerHeight: 768,
    addEventListener: (name, fn, capture) => listeners.push({ name, fn, capture }),
    removeEventListener: (name, fn) => { const at = listeners.findIndex(entry => entry.name === name && entry.fn === fn); if (at >= 0) listeners.splice(at, 1) },
    matchMedia: () => ({ matches: false }),
  },
  document: { activeElement: null, body: {} },
  navigator: { clipboard: { writeText: async () => {} } },
  fetch: async (url, options) => {
    const key = String(url).split('/').pop()
    let endpoint = key
    try { endpoint = JSON.parse(options?.body ?? '{}').endpoint ?? key } catch {}
    const value = fetchResponses[endpoint] ?? fetchResponses[key] ?? { detected: [], profiles: [], custom: [] }
    const body = { ok: true, value }
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body }
  },
  setTimeout, clearTimeout, btoa, unescape, encodeURIComponent,
}

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/shared/agent-routes.js'
      export * from './src/client/agent-cards.js'
      export * from './src/client/model-menu.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const mod = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  ...sandbox,
  module: mod, exports: mod.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
})
const {
  botEngineOf, engineOfRef,
  localAgentModelsFor, mergeLocalAgents, filterLocalAgents,
  LocalAgentMenuList, AGENT_CARDS_CSS, MODEL_CSS, ModelMenu, engineSwitchPatch,
  MODEL_SOURCES, DSH_MODELS_ONLY,
} = mod.exports

const renderTree = (tree) => {
  if (!tree || typeof tree !== 'object') return tree
  if (typeof tree.type === 'function') {
    const prev = instance
    instance = { slots: [], cursor: 0, effects: [], update() {} }
    try { return renderTree(tree.type(tree.props)) } finally { instance = prev }
  }
  return { ...tree, children: (tree.children ?? []).map(renderTree) }
}

const nodes = (tree, match) => {
  if (!tree || typeof tree !== 'object') return []
  return [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))]
}
const settle = () => new Promise(done => setTimeout(done, 15))
const plain = value => JSON.parse(JSON.stringify(value))

test('engineOfRef and botEngineOf tell a Harness model from a local CLI, and from which CLI', () => {
  assert.equal(engineOfRef('ds/chat'), undefined)
  assert.equal(engineOfRef('local-claude-code/claude-sonnet-4-5'), 'local-claude-code')
  assert.equal(engineOfRef('local-claude-code@work/default'), 'local-claude-code@work')
  assert.equal(engineOfRef('local-acp-custom/default'), 'local-acp-custom')

  assert.equal(botEngineOf({ id: 'b1', name: 'Writer', model: 'ds/chat' }), undefined)
  assert.equal(botEngineOf({ id: 'b2', name: 'Fresh' }), undefined)
  assert.equal(botEngineOf({ id: 'b3', name: 'Coder', model: 'local-claude-code/default', engine: 'local-claude-code' }), 'local-claude-code')
  assert.equal(botEngineOf({ id: 'b4', name: 'Work', model: 'local-claude-code@work/default', engine: 'local-claude-code@work' }), 'local-claude-code@work')
})

test('localAgentModelsFor, mergeLocalAgents and filterLocalAgents support fallback defaults and search', () => {
  const agents = [
    { route: 'local-claude-code', name: 'Claude Code', signedIn: true },
    { route: 'local-codex-cli', name: 'Codex', signedIn: false, signIn: 'codex login' },
  ]
  const rosterModels = [
    { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' },
    { ref: 'local-claude-code/default', id: 'default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
    { ref: 'local-claude-code/claude-opus-4-6', id: 'claude-opus-4-6', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Opus 4.6' },
  ]

  // Codex has no entries in rosterModels yet: falls back to CLI default so user can pick immediately.
  assert.deepEqual(plain(localAgentModelsFor(rosterModels, agents[1]).map(m => m.ref)), ['local-codex-cli/default'])
  assert.deepEqual(plain(localAgentModelsFor(rosterModels, agents[0]).map(m => m.ref)), [
    'local-claude-code/default',
    'local-claude-code/claude-opus-4-6',
  ])

  // mergeLocalAgents keeps a CLI visible while discovery has not returned yet, from the
  // routes the roster already models; a route discovery lists is never doubled.
  assert.deepEqual(plain(mergeLocalAgents([], rosterModels).map(a => a.route)), ['local-claude-code'])
  assert.deepEqual(plain(mergeLocalAgents(agents, rosterModels).map(a => a.route)), ['local-claude-code', 'local-codex-cli'])

  // Query matching CLI name keeps all models of that CLI; query matching one model keeps only that model.
  assert.deepEqual(plain(filterLocalAgents(agents, rosterModels, 'claude').map(g => g.models.map(m => m.ref))), [
    ['local-claude-code/default', 'local-claude-code/claude-opus-4-6'],
  ])
  assert.deepEqual(plain(filterLocalAgents(agents, rosterModels, 'opus').map(g => g.models.map(m => m.ref))), [
    ['local-claude-code/claude-opus-4-6'],
  ])
  assert.deepEqual(plain(filterLocalAgents(agents, rosterModels, 'nonexistent')), [])
})

const SCAN = {
  detected: [
    { route: 'local-claude-code', name: 'Claude Code', signedIn: true },
    { route: 'local-codex-cli', name: 'Codex', signedIn: false, signIn: 'codex login' },
  ],
  profiles: [],
  custom: [],
}
// The picker refreshes the list on every opening, so both endpoints answer the same.
const CLIENTS = { 'local-agents': SCAN, 'local-agent-refresh': SCAN }
const ROSTER = {
  ready: true,
  defaultModel: 'ds/chat',
  rooms: [{ id: 'r1', members: ['writer'] }],
  models: [
    { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' },
    { ref: 'ds/reasoner', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Reasoner' },
    { ref: 'local-claude-code/default', id: 'default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
    { ref: 'local-claude-code/claude-sonnet-4-5', id: 'claude-sonnet-4-5', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Sonnet 4.5' },
  ],
}

test('one inline list holds the Harness models and the local agents, and cross-engine edits confirm the handoff', async () => {
  fetchResponses = CLIENTS
  const updates = []
  const probed = []
  const actions = {
    updateBot: (id, patch) => { updates.push([id, patch]); return Promise.resolve(true) },
    agentModels: (route) => { probed.push(route); return Promise.resolve() },
    refreshModels: () => {},
    openSettings: () => {},
  }
  const bot = { id: 'writer', name: 'Writer', model: 'ds/chat', capabilities: ['github'] }
  const props = { bot, sources: MODEL_SOURCES, roster: ROSTER, actions, run: p => p, wide: true, inline: true }
  const el = ModelMenu(props)
  const view = mount(el.type, el.props)
  const trigger = () => nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0]

  // Opening shows both sources under one search box: no engine tabs, no confirmation.
  trigger().props.onClick()
  await settle()
  assert.equal(nodes(view.tree, n => n.props.className === 'bt-model-tabs').length, 0)
  const [search] = nodes(view.tree, n => n.props.className === 'bt-input bt-model-search-input')
  assert.equal(search.props.placeholder, 'Search models and local agents…')
  assert.deepEqual(nodes(view.tree, n => n.props.className === 'bt-model-section').map(n => n.children[0]), ['DSH Models', 'Local agents'])
  const models = nodes(view.tree, n => n.props.className === 'bt-model-scroll')[0]
  const [groupList, localList] = nodes(models, n => n.type?.name === 'ModelGroupList' || n.type?.name === 'LocalAgentMenuList')
  assert.deepEqual(plain(groupList.props.groups.flatMap(([, list]) => list.map(m => m.ref))), ['ds/chat', 'ds/reasoner'])

  // A Harness model saves directly.
  groupList.props.onPick('ds/reasoner')
  assert.deepEqual(plain(updates), [['writer', { model: 'ds/reasoner' }]])

  // A local agent saves the same way: the picker clears effort and authorizes the engine switch.
  trigger().props.onClick()
  await settle()
  const list = () => nodes(view.tree, n => n.type?.name === 'LocalAgentMenuList')[0]
  list().props.onExpand('local-claude-code')
  assert.deepEqual(probed, ['local-claude-code'])
  list().props.onPick('local-claude-code/claude-sonnet-4-5', { agent: CLIENTS['local-agents'].detected[0] })
  assert.equal(updates.length, 1)
  nodes(view.tree, n => n.type?.name === 'EngineSwitchConfirm')[0].props.onConfirm()
  await settle()
  assert.deepEqual(plain(updates.at(-1)), ['writer', { model: 'local-claude-code/claude-sonnet-4-5', effort: null, changeEngine: true }])
  assert.equal(updates.length, 2)
  view.unmount()
})

test('the picker shows a local agent Bot on the same list, and a pick keeps its CLI logo in the trigger', async () => {
  fetchResponses = CLIENTS
  const updates = []
  const roster = { ...ROSTER, models: [ROSTER.models[0], ROSTER.models[2], ROSTER.models[3]] }
  // This Bot's trigger is the popup, which needs a DOM to place itself in.
  sandbox.document.body = {}
  const bot = { id: 'coder', name: 'Coder', model: 'local-claude-code/default', engine: 'local-claude-code' }
  const el = ModelMenu({
    bot, roster, sources: MODEL_SOURCES,
    actions: { updateBot: (id, patch) => { updates.push([id, patch]); return Promise.resolve(true) }, agentModels: () => {}, refreshModels: () => {} },
    run: p => p,
  })
  const view = mount(el.type, el.props)
  const trigger = () => nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0]
  trigger().props.ref.current = { getBoundingClientRect: () => ({ left: 200, right: 420, width: 220, top: 200, bottom: 234 }) }
  assert.equal(nodes(trigger(), n => n.props.className === 'bt-model-cli-logo').length, 1)
  trigger().props.onClick()
  await settle()
  await settle()
  // The Bot's own CLI is open by itself, and every Harness model is there too.
  const list = nodes(view.tree, n => n.type?.name === 'LocalAgentMenuList')[0]
  assert.deepEqual(plain(list.props.agents.map(a => a.route)), ['local-claude-code', 'local-codex-cli'])
  const [groupList] = nodes(view.tree, n => n.type?.name === 'ModelGroupList')
  assert.deepEqual(plain(groupList.props.groups.flatMap(([, models]) => models.map(m => m.ref))), ['ds/chat'])
  // Picking a Harness model from a CLI Bot is one edit, like any other.
  groupList.props.onPick('ds/chat')
  assert.deepEqual(plain(updates), [['coder', { model: 'ds/chat', changeEngine: true, effort: null }]])
  view.unmount()
})

test('the picker searches Harness models and local agents with one query', async () => {
  fetchResponses = CLIENTS
  const el = ModelMenu({ sources: MODEL_SOURCES, bot: { id: 'writer', name: 'Writer', model: 'ds/chat' }, roster: ROSTER, actions: { refreshModels: () => {} }, run: p => p, inline: true })
  const view = mount(el.type, el.props)
  nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0].props.onClick()
  await settle()
  const search = () => nodes(view.tree, n => n.props.className === 'bt-input bt-model-search-input')[0]
  search().props.onChange({ target: { value: 'codex' } })
  const list = () => nodes(view.tree, n => n.type?.name === 'LocalAgentMenuList')
  assert.deepEqual(plain(list().map(n => n.props.query)), ['codex'])
  search().props.onChange({ target: { value: 'nothing-matches' } })
  const [empty] = nodes(view.tree, n => n.props.className === 'bt-model-none' && n.children?.[0] === 'No matching models or local agents.')
  assert.ok(empty, 'one empty state for both sources')
  view.unmount()
})

test('earlier-cache stores multi-page preloads for same-Bot rollovers, consumes one-shot, and bounds entries', () => {
  primeEarlierPages('s-roll-1', [
    { page: { items: [{ kind: 'user', text: 'p1' }], cursor: { part: 0 }, startedAt: 200 }, cursorUsed: undefined },
    { page: { items: [{ kind: 'bot', texts: ['p0'] }], cursor: undefined, startedAt: 100 }, cursorUsed: { part: 0 } },
  ])
  const entries = peekEarlierPages('s-roll-1')
  assert.equal(entries?.length, 2)
  assert.equal(peekEarlierPage('s-roll-1')?.startedAt, 200)
  consumeEarlierPages('s-roll-1')
  assert.equal(peekEarlierPages('s-roll-1'), null, 'consumeEarlierPages removes one-shot preloaded snapshot')
  primeEarlierPages('s-roll-2', [{ page: { items: [], cursor: undefined }, cursorUsed: undefined }])
  for (let i = 0; i < 10; i += 1) {
    primeEarlierPages(`s-evict-${i}`, [{ page: { items: [], cursor: undefined }, cursorUsed: undefined }])
  }
  assert.equal(peekEarlierPages('s-roll-2'), null, 'LRU evicts oldest preloaded rollover entries')
  assert.ok(peekEarlierPages('s-evict-9'))
})

test('LocalAgentMenuList keeps hook order stable across loading, empty, auto-expanded single CLI, and no-match search', () => {
  const expanded = []
  const baseProps = {
    rosterModels: [],
    current: 'ds/chat',
    query: '',
    opening: 1,
    readingRoute: '',
    onExpand: route => expanded.push(route),
    onPick: () => {},
    refresh: () => {},
  }
  const view = mount(LocalAgentMenuList, { ...baseProps, agents: [], known: false, scanning: true })
  view.rerender({ ...baseProps, agents: [], known: true, scanning: false })
  view.rerender({
    ...baseProps,
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
  })
  assert.deepEqual(expanded, ['local-codex-cli'], 'auto-expanded single CLI group probes its models')
  view.rerender({
    ...baseProps,
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
    query: 'non-existent-cli',
  })
  view.rerender({
    ...baseProps,
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
    query: '',
  })
  view.unmount()
})

test('the local agent part of the picker leaves an empty list to the picker, not a second empty state', () => {
  const base = { rosterModels: [], current: undefined, query: '', opening: 1, readingRoute: '', onExpand: () => {}, onPick: () => {}, refresh: () => {} }
  const view = mount(LocalAgentMenuList, { ...base, agents: [], known: false, scanning: true })
  // Nothing known yet: the picker's own status line speaks for both sources.
  assert.equal(JSON.stringify(view.tree ?? null), 'null')
  // A machine with no CLI says what to do about it, right under the heading.
  view.rerender({ ...base, agents: [], known: true, scanning: false, actions: { openSettings: () => {} } })
  const empty = JSON.stringify(renderTree(view.tree))
  // A query that matches no CLI leaves the notice out: the picker says so once, for both sources.
  view.rerender({ ...base, agents: [], known: true, scanning: false, query: 'codex' })
  // (The rows are already built when a query arrives, so the tree only shrinks on the
  // next render; what matters is that no second "no match" line is drawn here.)
  assert.equal(JSON.stringify(view.tree ?? null).includes('No matching local agents'), false)
  view.unmount()
  assert.match(empty, /No agent CLIs found/)
  assert.match(empty, /bt-cli-none-actions/)
  // Keep the handoff warning, not a separate engine selector.
  assert.match(AGENT_CARDS_CSS, /bt-runmode-confirm/)
  assert.doesNotMatch(MODEL_CSS, /bt-model-tabs|bt-model-confirm/)
  // The one list has its own heading and search styles.
  assert.match(AGENT_CARDS_CSS, /\.bt-model-section\{/)
})

test('a picker that takes a DSH model alone lists no local agents and touches none', async () => {
  let fetched = 0
  const previous = sandbox.fetch
  sandbox.fetch = async (...args) => { fetched += 1; return previous(...args) }
  try {
    const props = {
      bot: { id: 'approval-model', name: 'Approval model', model: 'ds/chat' },
      roster: ROSTER, actions: { refreshModels() {} }, run: p => p, inline: true,
      withEfforts: false, sources: DSH_MODELS_ONLY, onPick() {},
    }
    const el = ModelMenu(props)
    const view = mount(el.type, el.props)
    nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0].props.onClick()
    await settle()
    assert.equal(nodes(view.tree, n => n.type?.name === 'LocalAgentMenuList').length, 0)
    // The heading that stands over the DeepSeek Harness models stays; no CLI section does.
    assert.deepEqual(nodes(view.tree, n => n.props.className === 'bt-model-section').map(n => n.children[0]), ['DSH Models'])
    assert.equal(nodes(view.tree, n => n.props['aria-label'] === 'Search models')[0].props.placeholder, 'Search models…')
    assert.equal(fetched, 0, 'a DSH-only picker never asks this machine for CLIs')
    view.unmount()

    // The same setting with the sources of a Bot's model keeps them.
    assert.equal(MODEL_SOURCES.localAgents, true)
  } finally {
    sandbox.fetch = previous
  }
})

test('a Bot on a CLI still refreshes the DSH list when its picker opens', async () => {
  fetchResponses = CLIENTS
  let refreshed = 0
  const el = ModelMenu({
    bot: { id: 'coder', name: 'Coder', model: 'local-claude-code/default', engine: 'local-claude-code' },
    roster: ROSTER, actions: { refreshModels: () => { refreshed += 1 }, agentModels: () => {} }, run: p => p,
    inline: true, sources: MODEL_SOURCES,
  })
  const view = mount(el.type, el.props)
  nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0].props.onClick()
  await settle()
  assert.ok(refreshed >= 1, 'opening a CLI Bot picker asks for the DSH models too')
  assert.ok(nodes(view.tree, n => n.type?.name === 'ModelGroupList').length === 1, 'and lists them beside the CLIs')
  view.unmount()
})
