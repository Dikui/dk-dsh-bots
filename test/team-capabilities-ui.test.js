import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: { contents: "export * from './src/client/team-capabilities.js'; export { DetailsDrawer } from './src/client/details-drawer.js'", resolveDir: repoRoot },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const code = outputFiles[0].text
const primitivesStub = new Proxy({}, { get: () => () => null })

function makeReact() {
  const states = new Map()
  const effects = new Map()
  const prevDeps = new Map()
  const cleanups = new Map()
  let activePath = ''
  let hook = 0
  const slot = () => `${activePath}#${hook++}`
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]))
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) }
    },
    useState(init) {
      const key = slot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      return [states.get(key), next => states.set(key, typeof next === 'function' ? next(states.get(key)) : next)]
    },
    useRef(init) {
      const key = slot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn) { slot(); return fn() },
    useCallback(fn) { return fn },
    useId: () => 'tc-id',
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useSyncExternalStore: (_, get) => get(),
    useEffect(fn, deps) { effects.set(slot(), { fn, deps }) },
    useLayoutEffect(fn, deps) { effects.set(slot(), { fn, deps }) },
  }
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${path}[${i}]`))
    if (!node || typeof node !== 'object') return node
    if (node.type === React.Fragment) return expand(node.children, `${path}.F`)
    if (typeof node.type === 'function') {
      const compPath = `${path}/${node.type.name || 'Fn'}:${node.props?.key ?? ''}`
      activePath = compPath
      hook = 0
      return expand(node.type({ ...node.props, children: node.children }), compPath)
    }
    return { ...node, children: expand(node.children ?? [], `${path}.${node.type}`) }
  }
  return {
    React,
    render(el) {
      effects.clear()
      const tree = expand(el)
      for (const [key, cleanup] of [...cleanups]) if (!effects.has(key)) { cleanup(); cleanups.delete(key); prevDeps.delete(key) }
      for (const [key, { fn, deps }] of effects) {
        if (!changed(prevDeps.get(key), deps)) continue
        cleanups.get(key)?.()
        prevDeps.set(key, deps)
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.set(key, cleanup)
        else cleanups.delete(key)
      }
      effects.clear()
      return tree
    },
  }
}

const api = () => {
  const harness = makeReact()
  const mod = { exports: {} }
  const window = { addEventListener() {}, removeEventListener() {} }
  new Function('window', 'module', 'exports', 'require', code)(window, mod, mod.exports, id => (
    id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  return { ...mod.exports, harness, React: harness.React }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('')
    : node && typeof node === 'object' ? (node.children ?? []).map(textOf).join('') : ''
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise(resolve => setTimeout(resolve, 0)) }
const byLabel = (tree, label) => findAll(tree, n => n.props?.['aria-label'] === label)[0]
const buttonByText = (tree, text) => findAll(tree, n => n.type === 'button' && textOf(n) === text)[0]

const dshRow = (name, extra = {}) => ({
  id: `dsh:tool:${name}`, name, kind: 'tool', source: 'dsh', status: 'active', readOnly: false, isolatable: true,
  teamDisabled: false, assignedBots: [], assignedBotIds: [], meta: { assignable: true, revocable: true }, ...extra,
})
const sharedRow = (name, source, kind, extra = {}) => ({
  id: `${source}:${name}`, name, kind, source, status: 'active', readOnly: false, isolatable: true,
  teamDisabled: false, assignedBots: [], assignedBotIds: [], meta: { assignable: true }, ...extra,
})
const explicitAccess = selected => ({ mode: 'restrict', skills: false, deny: [], allow: [], selected })

test('drawer settings link opens the current Bot capability tab without duplicating the picker', async () => {
  const { harness, React, DetailsDrawer } = api()
  const bot = { id: 'a', name: 'Writer', capabilities: [] }
  const props = {
    sessionId: bot.id, startTab: 'settings',
    roster: { byId: { a: bot }, roomsById: {}, rooms: [], models: [], bots: [bot], memory: false, exchangeTurns: {}, questions: {} },
    actions: { listTeamCapabilities: async () => [
      dshRow('one', { assignedBotIds: ['a'] }), dshRow('other', { assignedBotIds: ['b'] }),
      dshRow('disabled', { assignedBotIds: ['a'], teamDisabled: true }),
      dshRow('denied', { assignedBots: [{ id: 'a', mode: 'denied' }] }),
    ], updateBot() {} },
    useSessions: select => select({ byId: {} }), useSessionStatus: select => select(new Map()),
    useActivity: select => select({}), useWork: select => select({ bots: {}, approvals: [] }),
  }
  const render = () => harness.render(React.createElement(DetailsDrawer, props))
  render()
  await flush()
  const settings = render()
  assert.equal(byLabel(settings, 'Search capabilities'), undefined)
  assert.equal(textOf(settings).includes('Advanced DSH compatibility'), false)
  buttonByText(settings, 'CapabilitiesAssigned (1)Manage').props.onClick()
  render()
  await flush()
  const tab = render()
  assert.equal(textOf(findAll(tab, n => n.props?.['aria-selected'] === true && n.props.role === 'tab')[0]), 'Capabilities')
  assert.ok(byLabel(tab, 'Search capabilities'))
})

const legacyLabel = 'Use legacy rules instead of individual grants'
const unsupported = async () => { throw Object.assign(new Error('Unknown endpoint list-team-capabilities'), { code: 'bot/not-found' }) }

test('legacy editing checks current Bot access and refuses even an empty explicit selection', async () => {
  const { harness, React, useCapabilityMode, CapabilityNotice } = api()
  const bot = { id: 'a' }
  const actions = { listTeamCapabilities: unsupported, describeBot: async () => ({ dshAccess: explicitAccess([]) }) }
  function Editor() {
    const mode = useCapabilityMode(actions, 1, bot)
    return React.createElement('div', null, React.createElement(CapabilityNotice, { mode }), mode.legacy ? 'Legacy editor' : null)
  }
  const render = () => harness.render(React.createElement(Editor))
  render()
  await flush()
  await buttonByText(render(), legacyLabel).props.onClick()
  assert.match(textOf(render()), /Cannot safely convert/)
  assert.doesNotMatch(textOf(render()), /Legacy editor/)
  bot.dshAccess = explicitAccess(['dsh:skill:guide'])
  assert.equal(buttonByText(render(), legacyLabel), undefined)
  delete bot.dshAccess
  actions.describeBot = async () => ({ dshAccess: { mode: 'restrict', skills: false } })
  await buttonByText(render(), legacyLabel).props.onClick()
  assert.match(textOf(render()), /Legacy editor/)
  bot.id = 'b'
  assert.doesNotMatch(textOf(render()), /Legacy editor/)
})

test('team settings offer the old shared library only after confirmation', async () => {
  const { harness, React, TeamCapabilitiesPage } = api()
  const actions = { listTeamCapabilities: unsupported }
  const roster = { bots: [], capabilities: [{ name: 'demo-skill', kind: 'skill' }] }
  const render = () => harness.render(React.createElement(TeamCapabilitiesPage, { actions, roster }))
  render()
  await flush()
  assert.doesNotMatch(textOf(render()), /demo-skill/)
  await buttonByText(render(), legacyLabel).props.onClick()
  assert.match(textOf(render()), /demo-skill/)
})

test('legacy DSH snapshot uses catalogue exact selectedIds and never turns a partial MCP grant into the whole server', () => {
  const { legacyDshSelectedFromRows, toggleDshSelection, sharedAssignmentMode } = api()
  const rows = [
    dshRow('search', { assignedBots: [{ id: 'b1', mode: 'always', effective: true, selectedIds: ['dsh:tool:search'] }], assignedBotIds: ['b1'] }),
    { id: 'dsh:mcp:partial', name: 'partial', kind: 'mcp', source: 'dsh', meta: { assignable: true }, assignedBots: [{ id: 'b1', mode: 'always', effective: true, selectedIds: ['dsh:mcp:partial:mcp__one'] }] },
    // Without a snapshot we must not imply a whole-server grant from the shorthand id.
    { id: 'dsh:mcp:unknown', name: 'unknown', kind: 'mcp', source: 'dsh', meta: { assignable: true }, assignedBots: [{ id: 'b1', mode: 'always', effective: true }] },
    { id: 'dsh:tool:denied', name: 'denied', kind: 'tool', source: 'dsh', meta: { assignable: true }, assignedBots: [{ id: 'b1', mode: 'denied', effective: false, selectedIds: ['dsh:tool:denied'] }] },
  ]
  // Legacy history is never approval: the conversion starts from an empty selection,
  // never from inherited rows (catalogue selectedIds included).
  assert.deepEqual(legacyDshSelectedFromRows(rows, 'b1'), [])
  const converted = toggleDshSelection({ mode: 'inherit', deny: ['keep'] }, 'dsh:tool:extra', true, legacyDshSelectedFromRows(rows, 'b1'))
  assert.deepEqual(converted.selected, ['dsh:tool:extra'])
  assert.deepEqual(converted.deny, ['keep'])
  assert.deepEqual(toggleDshSelection(explicitAccess(['dsh:mcp:partial:mcp__one', 'dsh:tool:other']), 'dsh:mcp:partial', false).selected, ['dsh:tool:other'])
  assert.equal(sharedAssignmentMode(sharedRow('builtin-skill', 'builtin', 'skill')), 'catalog')
  assert.equal(sharedAssignmentMode(sharedRow('team-pack', 'custom', 'pack')), 'catalog')
  assert.equal(sharedAssignmentMode(sharedRow('custom-skill', 'custom', 'skill')), 'always')
})

test('team page attaches built-ins and packs in catalog mode and sends custom items in always mode', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  const calls = []
  const rows = [sharedRow('builtin-skill', 'builtin', 'skill'), sharedRow('team-pack', 'custom', 'pack'), sharedRow('custom-skill', 'custom', 'skill')]
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    setBotCapability: async (...args) => { calls.push(args); return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  let tree = render()
  await flush()
  tree = render()
  for (const name of ['builtin-skill', 'team-pack', 'custom-skill']) {
    byLabel(tree, `Assign to Bots ${name}`).props.onClick()
    tree = render()
    byLabel(tree, `Assign ${name} to Bot One`).props.onClick()
    await flush()
    tree = render()
  }
  assert.deepEqual(calls, [
    ['b1', 'builtin-skill', true, 'catalog'],
    ['b1', 'team-pack', true, 'catalog'],
    ['b1', 'custom-skill', true, 'always'],
  ])
})

test('team page serialises DSH writes per Bot from describe through confirmation/save and releases the lock', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  let dshAccess = { mode: 'inherit', skills: false, deny: [], allow: [] }
  const updates = []
  let releaseDescribe
  const describeGate = new Promise(resolve => { releaseDescribe = resolve })
  let firstDescribe = true
  let describeCalls = 0
  const actions = {
    listTeamCapabilities: async () => ({ items: [dshRow('tool-a'), dshRow('tool-b')], bots: [{ id: 'b1', name: 'Bot One' }, { id: 'b2', name: 'Bot Two' }] }),
    describeBot: async () => {
      describeCalls += 1
      if (firstDescribe) { firstDescribe = false; await describeGate }
      return { id: 'b1', dshAccess }
    },
    updateBot: async (id, patch) => { updates.push([id, patch]); dshAccess = { mode: 'inherit', skills: false, deny: [], allow: [], ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }, { id: 'b2', name: 'Bot Two' }], revision: 1 }
  const render = () => harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  let tree = render()
  await flush()
  tree = render()
  byLabel(tree, 'Assign to Bots tool-a').props.onClick()
  tree = render()
  byLabel(tree, 'Assign tool-a to Bot One').props.onClick()
  tree = render()
  // While describeBot is loading, every DSH switch for this Bot is locked; a stale
  // click is also rejected by the synchronous in-flight guard.
  assert.equal(byLabel(tree, 'Assign tool-a to Bot One').props.disabled, true)
  byLabel(tree, 'Assign tool-a to Bot One').props.onClick()
  assert.equal(describeCalls, 1)
  releaseDescribe()
  await flush()
  tree = render()
  // Legacy Bot: confirmation is shown inline inside the expanded row, not as a page banner.
  assert.equal(findAll(tree, n => n.props?.['data-legacy-confirm'] !== undefined).length, 1)
  assert.ok(findAll(tree, n => n.props?.['data-bot-assignments'] === 'dsh:tool:tool-a' && findAll(n, c => c.props?.['data-legacy-confirm'] !== undefined).length > 0).length > 0)
  assert.equal(findAll(tree, n => n.props?.['data-legacy-confirm-save'] !== undefined).length, 1)
  assert.equal(findAll(tree, n => n.props?.['data-legacy-confirm-save'] !== undefined)[0].props.disabled, false)
  findAll(tree, n => n.props?.['data-legacy-confirm-save'] !== undefined)[0].props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0][1].dshAccess.selected, ['dsh:tool:tool-a'])
  assert.equal(findAll(tree, n => n.props?.['data-legacy-confirm'] !== undefined).length, 0)
  assert.equal(byLabel(tree, 'Assign tool-a to Bot One').props.disabled, false)
})

test('Picker preloads selected, shows missing/non-active states, revokes exact missing ids and exposes retry on catalog errors', async () => {
  const { TeamCapabilityPicker, harness } = api()
  const missing = {
    id: 'dsh:mcp:gone', name: 'gone', kind: 'mcp', source: 'dsh', status: 'missing', readOnly: false, isolatable: false,
    teamDisabled: false, assignedBots: [{ id: 'b1', name: 'Bot One', mode: 'selected', effective: true, selectedIds: ['dsh:mcp:gone:mcp__probe'] }], assignedBotIds: ['b1'],
    meta: { missing: true, assignable: false, revocable: true, reasons: ['selected-item-missing'] },
  }
  const paused = { ...dshRow('paused-tool'), status: 'blocked', teamDisabled: true, teamKind: 'tool', teamName: 'paused-tool' }
  const rows = [dshRow('tool-a'), paused, missing]
  let access = explicitAccess(['dsh:tool:tool-a', 'dsh:mcp:gone:mcp__probe'])
  let failCatalog = false
  const updates = []
  const actions = {
    listTeamCapabilities: async () => { if (failCatalog) throw new Error('catalog unavailable'); return { items: rows, bots: [{ id: 'b1', name: 'Bot One' }] } },
    describeBot: async () => ({ id: 'b1', dshAccess: access }),
    updateBot: async (id, patch) => { updates.push([id, patch]); access = { ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const bot = { id: 'b1', name: 'Bot One' }
  const render = () => harness.render(harness.React.createElement(TeamCapabilityPicker, { bot, roster, actions, run: p => p }))
  let tree = render()
  await flush()
  tree = render()
  await flush()
  tree = render()
  // Explicit selection is preloaded: no false legacy warning, selected switch is on.
  assert.doesNotMatch(textOf(tree), /still uses legacy DSH rules/)
  assert.equal(byLabel(tree, 'Assign tool-a to this Bot').props['aria-checked'], true)
  // Non-active statuses are visible in the Picker.
  assert.match(textOf(tree), /Blocked/)
  assert.match(textOf(tree), /Paused by team/)
  assert.match(textOf(tree), /Missing/)
  // Missing row is not assignable; its revoke action removes only the exact granted id.
  assert.equal(byLabel(tree, 'Assign gone to this Bot'), undefined)
  const revoke = byLabel(tree, 'Revoke missing item gone')
  assert.ok(revoke)
  revoke.props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0][1].dshAccess.selected, ['dsh:tool:tool-a'])

  // Catalog failure exposes a working retry.
  failCatalog = true
  const retry = api()
  const second = { ...actions, listTeamCapabilities: async () => { if (failCatalog) throw new Error('catalog unavailable'); return { items: rows, bots: [{ id: 'b1', name: 'Bot One' }] } } }
  const render2 = () => retry.harness.render(retry.React.createElement(retry.TeamCapabilityPicker, { bot, roster, actions: second, run: p => p }))
  let retryTree = render2()
  await flush()
  retryTree = render2()
  assert.match(textOf(retryTree), /catalog unavailable/)
  failCatalog = false
  buttonByText(retryTree, 'Retry').props.onClick()
  retryTree = render2()
  await flush()
  retryTree = render2()
  assert.doesNotMatch(textOf(retryTree), /catalog unavailable/)
  assert.ok(byLabel(retryTree, 'Assign tool-a to this Bot'))
})
