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
  const window = { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 }
  const document = { body: {}, addEventListener() {}, removeEventListener() {}, activeElement: null, getElementById: () => null, querySelector: () => null }
  new Function('window', 'document', 'module', 'exports', 'require', code)(window, document, mod, mod.exports, id => (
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
  // Missing row is visible in Enabled view and is not assignable; its revoke action removes only the exact granted id.
  assert.match(textOf(tree), /Missing/)
  assert.equal(byLabel(tree, 'Assign gone to this Bot'), undefined)
  // Unassigned paused row appears in the Add capabilities sub-view with Blocked + Paused by team badges.
  buttonByText(tree, 'Add capabilities').props.onClick()
  tree = render()
  assert.match(textOf(tree), /Blocked/)
  assert.match(textOf(tree), /Paused by team/)
  buttonByText(tree, 'Back to enabled').props.onClick()
  tree = render()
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
  await flush()
  retryTree = render2()
  assert.doesNotMatch(textOf(retryTree), /catalog unavailable/)
  assert.ok(byLabel(retryTree, 'Assign tool-a to this Bot'))
})

test('Picker separates Enabled vs Add capabilities views and filters by kind, source, and Not added only', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const rows = [
    dshRow('assigned-tool'),
    dshRow('extra-tool'),
    sharedRow('team-skill', 'custom', 'skill'),
    dshRow('global-tool', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:global' }),
  ]
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:assigned-tool'] }, dshAccessRevision: 2 }),
    updateBot: async () => ({ ok: true }),
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()
  // Default view shows Enabled only (assigned-tool + global-tool), never unassigned rows.
  assert.match(textOf(tree), /Enabled \(2\)/)
  assert.ok(byLabel(tree, 'Assign assigned-tool to this Bot'))
  assert.equal(byLabel(tree, 'Assign extra-tool to this Bot'), undefined)
  assert.equal(byLabel(tree, 'Assignment for team-skill'), undefined)
  assert.equal(findAll(tree, n => n.type === 'details').length, 0)

  // Switch to Add capabilities: Not added only defaults to true.
  buttonByText(tree, 'Add capabilities').props.onClick()
  tree = render()
  assert.equal(byLabel(tree, 'Not added only').props['aria-checked'], true)
  assert.ok(byLabel(tree, 'Assign extra-tool to this Bot'))
  assert.ok(byLabel(tree, 'Assignment for team-skill'))
  assert.equal(byLabel(tree, 'Assign assigned-tool to this Bot'), undefined)
  assert.doesNotMatch(textOf(tree), /Included via team allowlist/)

  // Turning off Not added only reveals already-enabled and team-allowlisted rows.
  byLabel(tree, 'Not added only').props.onClick()
  tree = render()
  assert.ok(byLabel(tree, 'Assign assigned-tool to this Bot'))
  assert.match(textOf(tree), /Included via team allowlist/)

  // Kind pill filtering narrows to Skills only.
  buttonByText(tree, 'Skills').props.onClick()
  tree = render()
  assert.ok(byLabel(tree, 'Assignment for team-skill'))
  assert.equal(byLabel(tree, 'Assign extra-tool to this Bot'), undefined)

  // Back to All, then filter by Source = DSH hides custom team skill.
  buttonByText(tree, 'All').props.onClick()
  tree = render()
  byLabel(tree, 'Source').props.onClick({ detail: 0 })
  tree = render()
  findAll(tree, n => n.props?.role === 'option' && textOf(n) === 'DSH')[0].props.onClick()
  tree = render()
  assert.ok(byLabel(tree, 'Assign extra-tool to this Bot'))
  assert.equal(byLabel(tree, 'Assignment for team-skill'), undefined)

  // Back to Enabled returns to default view.
  buttonByText(tree, 'Back to enabled').props.onClick()
  tree = render()
  assert.match(textOf(tree), /Enabled \(2\)/)
})

test('Picker folds >3 enabled workspace-default tools behind a button disclosure and toggles individually', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const wsNames = ['read', 'write', 'edit', 'bash']
  const rows = [...wsNames.map(name => dshRow(name)), dshRow('custom-tool')]
  let access = { mode: 'restrict', skills: true, deny: [], allow: [], selected: [...wsNames.map(name => `dsh:tool:${name}`), 'dsh:tool:custom-tool'] }
  const updates = []
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: access, dshAccessRevision: 5 }),
    updateBot: async (id, patch) => { updates.push([id, patch]); access = { ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()
  assert.equal(findAll(tree, n => n.type === 'details').length, 0)
  const toggle = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-tc-group-head')[0]
  assert.ok(toggle)
  assert.equal(toggle.props['aria-expanded'], false)
  assert.match(textOf(toggle), /Workspace tools/)
  assert.match(textOf(toggle), /4 enabled/)
  assert.equal(byLabel(tree, 'Assign read to this Bot'), undefined)
  assert.ok(byLabel(tree, 'Assign custom-tool to this Bot'))

  toggle.props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-tc-group-head')[0].props['aria-expanded'], true)
  byLabel(tree, 'Assign read to this Bot').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 5)
  assert.equal(updates[0][1].dshAccess.selected.includes('dsh:tool:read'), false)
})

test('Picker approves inline extension members, auto-hides the pending banner at 0, and surfaces orphan extensions', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const matchedPending = { kind: 'mcp-tool', capability: 'docs', key: 'docs_read', digest: 'c'.repeat(64) }
  const orphanPending = { kind: 'skill', capability: 'missing-skill', key: 'missing-skill', digest: 'd'.repeat(64) }
  let summary = { members: [], pending: [matchedPending, orphanPending] }
  const decisions = []
  const rows = [dshRow('docs', { id: 'dsh:mcp:docs', kind: 'mcp', assignedBotIds: ['b1'], assignedBots: [{ id: 'b1', name: 'Bot One', mode: 'selected', effective: true, selectedIds: ['dsh:mcp:docs:docs_read'] }] })]
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:mcp:docs:docs_read'] }, dshAccessRevision: 1 }),
    listExtensionGrants: async botId => ({ botId, summary }),
    decideExtensionGrant: async (botId, entry, approve) => {
      decisions.push([botId, entry.key, approve])
      const nextPending = summary.pending.filter(item => item.key !== entry.key)
      const nextMembers = approve ? [...summary.members, entry] : summary.members
      summary = { members: nextMembers, pending: nextPending }
      return { botId, summary }
    },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()
  // Top banner shows 2 pending changes; orphan extension is visible in Other extension approvals.
  const banner = () => findAll(tree, n => n.props?.['data-banner'] === 'ext-pending')[0]
  assert.ok(banner())
  assert.match(textOf(banner()), /2 extension changes need review/)
  const other = () => findAll(tree, n => n.props?.['data-ext-other'] !== undefined)[0]
  assert.ok(other())
  assert.match(textOf(other()), /Other extension approvals/)
  assert.match(textOf(other()), /missing-skill/)

  // Clicking Review expands the inline extension panel for docs.
  buttonByText(banner(), 'Review').props.onClick()
  tree = render()
  const docsRow = findAll(tree, n => n.props?.['data-capability-id'] === 'dsh:mcp:docs')[0]
  assert.match(textOf(docsRow), /docs_read/)
  buttonByText(docsRow, 'Approve').props.onClick()
  await flush()
  tree = render()
  assert.match(textOf(banner()), /1 extension changes need review/)

  // Approve orphan extension -> top banner auto-hides when pending hits 0.
  buttonByText(other(), 'Approve').props.onClick()
  await flush()
  tree = render()
  assert.equal(banner(), undefined)
  assert.deepEqual(decisions, [['b1', 'docs_read', true], ['b1', 'missing-skill', true]])
})

test('Picker blocks and restores team-allowlisted DSH tools with dshAccessExpectedRevision', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const rows = [dshRow('grep', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep' })]
  let access = { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }
  let revision = 11
  const updates = []
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: access, dshAccessRevision: revision }),
    updateBot: async (id, patch) => { updates.push([id, patch]); access = { ...patch.dshAccess }; revision += 1; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()
  byLabel(tree, 'Block for this Bot grep').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 11)
  assert.deepEqual(updates[0][1].dshAccess.deny, ['grep'])
  assert.match(textOf(tree), /Blocked for this Bot/)

  byLabel(tree, 'Restore access grep').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 2)
  assert.equal(updates[1][1].dshAccessExpectedRevision, 12)
  assert.deepEqual(updates[1][1].dshAccess.deny, [])
})

test('Legacy DSH override helpers and cleanup banner preserve allowlisted denies and send revision', async () => {
  const { detectLegacyDshOverrides, clearLegacyDshOverrides, TeamCapabilityPicker, harness, React } = api()
  const rows = [dshRow('grep', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep' })]
  const legacyAccess = { mode: 'inherit', skills: false, allow: ['extra'], deny: ['grep', 'legacy_tool'], selected: ['dsh:tool:read'] }
  const detected = detectLegacyDshOverrides(legacyAccess, rows)
  assert.deepEqual(detected, { hasLegacy: true, isUnmigrated: false, skillsDisabled: true, extraDenyRules: ['legacy_tool'] })
  assert.deepEqual(clearLegacyDshOverrides(legacyAccess, rows), { mode: 'restrict', skills: true, allow: [], deny: ['grep'], selected: ['dsh:tool:read'] })
  const unmigrated = clearLegacyDshOverrides({ mode: 'inherit', skills: false, deny: ['grep', 'old'] }, rows)
  assert.equal(Object.hasOwn(unmigrated, 'selected'), false)
  assert.deepEqual(unmigrated.deny, ['grep'])

  let access = { ...legacyAccess }
  const updates = []
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: access, dshAccessRevision: 6 }),
    updateBot: async (id, patch) => { updates.push([id, patch]); access = { ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()
  const banner = findAll(tree, n => n.props?.['data-banner'] === 'legacy-overrides')[0]
  assert.ok(banner)
  assert.match(textOf(banner), /DSH skills/)
  assert.match(textOf(banner), /1 manual deny rules/)
  buttonByText(banner, 'Clear legacy overrides').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 6)
  assert.deepEqual(updates[0][1].dshAccess, { mode: 'restrict', skills: true, allow: [], deny: ['grep'], selected: ['dsh:tool:read'] })
  assert.equal(findAll(tree, n => n.props?.['data-banner'] === 'legacy-overrides').length, 0)
})

test('SystemLimitsDisclosure hides hard-conflict tools and host plugins from main lists and expands on click', async () => {
  const { TeamCapabilityPicker, TeamCapabilitiesPage, TeamCapabilityDraftPicker, harness, React } = api()
  const rows = [
    dshRow('read'),
    dshRow('subagent_spawn', { status: 'disabled', isolatable: false, meta: { assignable: false, reasons: ['hard-conflict'] } }),
    dshRow('im_send', { status: 'disabled', isolatable: false, meta: { assignable: false, reasons: ['hard-conflict'] } }),
    { id: 'dsh:plugin:core', name: 'dsh-core', kind: 'plugin', source: 'dsh', status: 'active', readOnly: true, isolatable: false, meta: { assignable: false } },
  ]
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:read'] }, dshAccessRevision: 1 }),
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }

  const renderPicker = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, hardConflictTools: ['terminal_open'] }))
  renderPicker()
  await flush()
  renderPicker()
  await flush()
  let pickerTree = renderPicker()
  assert.equal(findAll(pickerTree, n => n.type === 'details').length, 0)
  assert.equal(findAll(pickerTree, n => n.props?.['data-capability-id'] === 'dsh:tool:subagent_spawn').length, 0)
  assert.equal(findAll(pickerTree, n => n.props?.['data-capability-id'] === 'dsh:plugin:core').length, 0)
  const toggle = findAll(pickerTree, n => n.props?.className === 'bt-tc-sys-toggle')[0]
  assert.ok(toggle)
  assert.equal(toggle.props['aria-expanded'], false)
  assert.match(textOf(toggle), /3 blocked tools · 1 host plugins/)
  toggle.props.onClick()
  pickerTree = renderPicker()
  assert.ok(findAll(pickerTree, n => n.props?.['data-conflict-group'] === 'delegation').length === 1)
  assert.ok(findAll(pickerTree, n => n.props?.['data-conflict-group'] === 'host-im').length === 1)
  assert.ok(findAll(pickerTree, n => n.props?.['data-conflict-group'] === 'persistent-terminals').length === 1)
  assert.ok(findAll(pickerTree, n => n.props?.['data-conflict-group'] === 'host-plugins').length === 1)
  assert.match(textOf(pickerTree), /dsh-core/)

  const renderPage = () => harness.render(React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  renderPage()
  await flush()
  const pageTree = renderPage()
  assert.equal(findAll(pageTree, n => n.props?.['data-capability-id'] === 'dsh:tool:subagent_spawn').length, 0)
  assert.equal(findAll(pageTree, n => n.props?.['data-capability-id'] === 'dsh:plugin:core').length, 0)
  assert.ok(findAll(pageTree, n => n.props?.className === 'bt-tc-sys-toggle').length === 1)

  const draftTree = harness.render(React.createElement(TeamCapabilityDraftPicker, { value: [], onChange() {}, roster, catalog: { data: { items: rows }, rows } }))
  buttonByText(draftTree, 'Browse all capabilities').props.onClick()
  const draftOpen = harness.render(React.createElement(TeamCapabilityDraftPicker, { value: [], onChange() {}, roster, catalog: { data: { items: rows }, rows } }))
  assert.equal(findAll(draftOpen, n => n.props?.['data-capability-id'] === 'dsh:tool:subagent_spawn').length, 0)
  assert.equal(findAll(draftOpen, n => n.props?.['data-capability-id'] === 'dsh:plugin:core').length, 0)
})

test('TeamCapabilitiesPage filters by Team allowlist and toggles per-Bot deny with dshAccessExpectedRevision', async () => {
  const { TeamCapabilitiesPage, harness, React } = api()
  const rows = [
    dshRow('grep', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep' }),
    dshRow('extra-tool', { globalAllowed: false, globalEligible: true, globalIdentity: 'id:extra' }),
  ]
  let access = { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }
  let revision = 8
  const updates = []
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: access, dshAccessRevision: revision }),
    updateBot: async (id, patch) => { updates.push([id, patch]); access = { ...patch.dshAccess }; revision += 1; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  render()
  await flush()
  let tree = render()
  byLabel(tree, 'Status').props.onClick({ detail: 0 })
  tree = render()
  findAll(tree, n => n.props?.role === 'option' && textOf(n) === 'Team allowlist')[0].props.onClick()
  tree = render()
  assert.ok(findAll(tree, n => n.props?.['data-capability-id'] === 'dsh:tool:grep').length === 1)
  assert.equal(findAll(tree, n => n.props?.['data-capability-id'] === 'dsh:tool:extra-tool').length, 0)

  byLabel(tree, 'Assign to Bots grep').props.onClick()
  tree = render()
  byLabel(tree, 'Block grep for Bot One').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 8)
  assert.deepEqual(updates[0][1].dshAccess.deny, ['grep'])
  assert.equal(byLabel(tree, 'Block grep for Bot One').props['aria-checked'], true)
})

test('TeamCapabilityDraftPicker shows workspace defaults summary, quick add, removable extras, and catalog toggle', () => {
  const { TeamCapabilityDraftPicker, harness, React } = api()
  const rows = [
    dshRow('read'),
    dshRow('write'),
    dshRow('grep', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep' }),
    sharedRow('alpha-pack', 'custom', 'pack'),
    sharedRow('beta-skill', 'custom', 'skill'),
    sharedRow('gamma-mcp', 'custom', 'mcp'),
    sharedRow('delta-skill', 'builtin', 'skill'),
    sharedRow('epsilon-skill', 'builtin', 'skill'),
    dshRow('subagent_spawn', { status: 'disabled', isolatable: false, meta: { assignable: false, reasons: ['hard-conflict'] } }),
  ]
  let selected = ['dsh:tool:read', 'dsh:tool:grep']
  const onChange = next => { selected = next }
  const roster = { bots: [], revision: 1 }
  const catalog = { data: { items: rows }, rows }
  const render = () => harness.render(React.createElement(TeamCapabilityDraftPicker, { value: selected, onChange, roster, catalog }))

  let tree = render()
  assert.equal(findAll(tree, n => n.type === 'details').length, 0)
  const defaultsBtn = findAll(tree, n => n.props?.className === 'bt-tc-group-head')[0]
  assert.equal(defaultsBtn.props['aria-expanded'], false)
  assert.match(textOf(defaultsBtn), /Default workspace tools/)
  assert.match(textOf(defaultsBtn), /2\/3 selected/)

  // Quick add ranks pack -> custom skill/mcp -> other skill/mcp, capped at 4.
  const quickBtns = findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-tc-quick-pick'))
  assert.deepEqual(quickBtns.map(b => textOf(b)), ['alpha-pack', 'beta-skill', 'gamma-mcp', 'delta-skill'])

  quickBtns[0].props.onClick()
  tree = render()
  assert.deepEqual(selected, ['dsh:tool:read', 'dsh:tool:grep', 'custom:alpha-pack'])
  assert.match(textOf(tree), /Added \(1\)/)

  // Expand defaults and toggle write on (and confirm globalAllowed grep is toggleable).
  findAll(tree, n => n.props?.className === 'bt-tc-group-head')[0].props.onClick()
  tree = render()
  assert.equal(byLabel(tree, 'Select grep').props['aria-checked'], true)
  byLabel(tree, 'Select write').props.onClick()
  tree = render()
  assert.equal(selected.includes('dsh:tool:write'), true)
  assert.match(textOf(tree), /3\/3 selected/)

  // Expand full catalog, confirm globalAllowed row shows From team allowlist when ON and Blocked for this Bot when OFF.
  buttonByText(tree, 'Browse all capabilities').props.onClick()
  tree = render()
  assert.ok(buttonByText(tree, 'Hide capability catalog'))
  assert.match(textOf(tree), /From team allowlist/)
  assert.equal(findAll(tree, n => n.props?.['data-capability-id'] === 'dsh:tool:subagent_spawn').length, 0)
  const catalogGrepRow = () => findAll(tree, n => n.props?.['data-capability-id'] === 'dsh:tool:grep' && String(n.props?.className ?? '').includes('bt-tc-pick-row'))[0]
  assert.match(textOf(catalogGrepRow()), /From team allowlist/)
  findAll(catalogGrepRow(), n => n.props?.['aria-label'] === 'Select grep')[0].props.onClick()
  tree = render()
  assert.equal(selected.includes('dsh:tool:grep'), false)
  assert.match(textOf(catalogGrepRow()), /Blocked for this Bot/)
  assert.match(textOf(findAll(tree, n => n.props?.className === 'bt-tc-group-head')[0]), /2\/3 selected/)

  byLabel(tree, 'Remove alpha-pack').props.onClick()
  tree = render()
  assert.equal(selected.includes('custom:alpha-pack'), false)
})

test('dynamic team allowlist pure helpers handle patterns, exact/wildcard deny, and effective-on state', () => {
  const {
    matchesClientToolPattern,
    dshToolDenyState,
    isRowDeniedForBot,
    isDshRowEffectiveOn,
    toggleDshToolDeny,
    toggleDshSelection,
  } = api()

  assert.equal(matchesClientToolPattern('mcp__docs__search', 'mcp:docs'), true)
  assert.equal(matchesClientToolPattern('mcp__docs__search', 'mcp__docs__'), true)
  assert.equal(matchesClientToolPattern('mcp__docs__search', 'mcp__docs__*'), true)
  assert.equal(matchesClientToolPattern('terminal_open', 'terminal_'), true)
  assert.equal(matchesClientToolPattern('bash', '*'), true)
  assert.equal(matchesClientToolPattern('read', 'read'), true)
  assert.equal(matchesClientToolPattern('read', 'write'), false)

  assert.deepEqual(dshToolDenyState({ deny: ['*'] }, 'bash'), {
    denied: true, exactDenied: false, wildcardDenied: true, matchingPatterns: ['*'],
  })
  assert.deepEqual(dshToolDenyState({ deny: ['bash', '*'] }, 'bash'), {
    denied: true, exactDenied: true, wildcardDenied: true, matchingPatterns: ['bash', '*'],
  })
  assert.deepEqual(dshToolDenyState({ deny: ['bash'] }, 'bash'), {
    denied: true, exactDenied: true, wildcardDenied: false, matchingPatterns: ['bash'],
  })

  assert.equal(isRowDeniedForBot(dshRow('bash', {
    assignedBots: [{ id: 'b1', mode: 'global', blockedReasons: ['bot-denied'] }],
  }), 'b1'), true)

  const globalTool = dshRow('bash', { globalAllowed: true })
  assert.equal(isDshRowEffectiveOn(globalTool, { deny: [], selected: [] }, 'b1'), true)
  assert.equal(isDshRowEffectiveOn(globalTool, { deny: ['bash'], selected: [] }, 'b1'), false)
  assert.equal(isDshRowEffectiveOn(globalTool, { deny: ['*'], selected: [] }, 'b1'), false)
  assert.equal(isDshRowEffectiveOn(dshRow('bash', { globalAllowed: true, assignedBots: [{ id: 'b1', mode: 'global', blockedReasons: ['bot-denied'] }] }), null, 'b1'), false)
  assert.equal(isDshRowEffectiveOn(globalTool, null, 'b1'), true)

  // toggleDshToolDeny strips selected when blocking and never copies back when restoring.
  const blocked = toggleDshToolDeny({ mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:bash', 'dsh:tool:read'] }, 'bash', true)
  assert.deepEqual(blocked.deny, ['bash'])
  assert.deepEqual(blocked.selected, ['dsh:tool:read'])
  const unblocked = toggleDshToolDeny(blocked, 'bash', false)
  assert.deepEqual(unblocked.deny, [])
  assert.deepEqual(unblocked.selected, ['dsh:tool:read'])

  // toggleDshSelection for globalAllowed toggles exact deny without copying into selected.
  const off = toggleDshSelection({ mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:bash'] }, 'dsh:tool:bash', false, undefined, { globalAllowed: true, toolName: 'bash' })
  assert.deepEqual(off.deny, ['bash'])
  assert.deepEqual(off.selected, [])
  const on = toggleDshSelection({ mode: 'restrict', skills: true, deny: ['bash'], allow: [], selected: [] }, 'dsh:tool:bash', true, undefined, { globalAllowed: true, toolName: 'bash' })
  assert.deepEqual(on.deny, [])
  assert.deepEqual(on.selected, [])
  // Non-global tool ON clears exact deny and adds to selected.
  const customOn = toggleDshSelection({ mode: 'restrict', skills: true, deny: ['asset_catalog'], allow: [], selected: [] }, 'dsh:tool:asset_catalog', true, undefined, { globalAllowed: false, toolName: 'asset_catalog' })
  assert.deepEqual(customOn.deny, [])
  assert.deepEqual(customOn.selected, ['dsh:tool:asset_catalog'])
})

test('Picker folds globalAllowed workspace tools and guards wildcard deny against stripping *', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const wsNames = ['read', 'write', 'edit', 'bash']
  const rows = [...wsNames.map(name => dshRow(name, { globalAllowed: true, globalEligible: true, globalIdentity: `id:${name}` })), dshRow('extra')]
  let access = { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }
  const updates = []
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    describeBot: async () => ({ id: 'b1', dshAccess: access, dshAccessRevision: 3 }),
    updateBot: async (id, patch) => { updates.push([id, patch]); access = { ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()
  const groupHead = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-tc-group-head')[0]
  assert.ok(groupHead)
  assert.match(textOf(groupHead), /4 enabled/)
  groupHead.props.onClick()
  tree = render()
  byLabel(tree, 'Assign read to this Bot').props.onClick()
  await flush()
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0][1].dshAccess.deny, ['read'])
  assert.deepEqual(updates[0][1].dshAccess.selected, [])

  // Wildcard deny (Edge Bot): Restore access and non-global Assign switch are disabled and refuse to mutate deny: ['*'].
  const edge = api()
  const edgeUpdates = []
  const edgeActions = {
    listTeamCapabilities: async () => ({ items: [dshRow('grep', { globalAllowed: true }), dshRow('extra')], bots: [{ id: 'e1', name: 'Edge' }] }),
    describeBot: async () => ({ id: 'e1', dshAccess: { mode: 'restrict', skills: false, deny: ['*'], allow: [], selected: [] }, dshAccessRevision: 4 }),
    updateBot: async (id, patch) => { edgeUpdates.push([id, patch]); return { ok: true } },
  }
  const renderEdge = () => edge.harness.render(edge.React.createElement(edge.TeamCapabilityPicker, { bot: { id: 'e1', name: 'Edge' }, roster: { bots: [{ id: 'e1', name: 'Edge' }], revision: 1 }, actions: edgeActions, run: p => p }))
  renderEdge()
  await flush()
  renderEdge()
  await flush()
  let edgeTree = renderEdge()
  const restore = byLabel(edgeTree, 'Restore access grep')
  assert.ok(restore)
  assert.equal(restore.props.disabled, true)
  assert.match(textOf(edgeTree), /Blocked for this Bot/)
  // Non-global wildcard-denied tool appears as blocked/disabled in Enabled view (and refuses mutation).
  const assignExtra = byLabel(edgeTree, 'Assign extra to this Bot')
  assert.ok(assignExtra)
  assert.equal(assignExtra.props.disabled, true)
  assert.equal(edgeUpdates.length, 0)
})

test('TeamCapabilitiesPage hides Assign switch for globalAllowed tools, shows bot-denied/inherited hints, and guards wildcard deny', async () => {
  const { TeamCapabilitiesPage, harness, React } = api()
  const rows = [
    dshRow('grep', {
      globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep',
      assignedBots: [
        { id: 'b1', name: 'Bot One', mode: 'global', effective: true },
        { id: 'b2', name: 'Bot Two', mode: 'global', effective: false, blockedReasons: ['bot-denied'] },
        { id: 'e1', name: 'Edge', mode: 'global', effective: false, blockedReasons: ['bot-denied'] },
      ],
    }),
  ]
  const accessByBot = {
    b1: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:grep'] },
    b2: { mode: 'restrict', skills: true, deny: ['grep'], allow: [], selected: [] },
    e1: { mode: 'restrict', skills: false, deny: ['*'], allow: [], selected: [] },
  }
  const updates = []
  const bots = [{ id: 'b1', name: 'Bot One' }, { id: 'b2', name: 'Bot Two' }, { id: 'e1', name: 'Edge' }]
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots }),
    describeBot: async id => ({ id, dshAccess: accessByBot[id], dshAccessRevision: 2 }),
    updateBot: async (id, patch) => { updates.push([id, patch]); accessByBot[id] = { ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots, revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  render()
  await flush()
  let tree = render()
  byLabel(tree, 'Assign to Bots grep').props.onClick()
  tree = render()

  // No individual Assign switch for team-allowlisted tools.
  assert.equal(byLabel(tree, 'Assign grep to Bot One'), undefined)
  const botRow = id => findAll(tree, n => n.props?.['data-bot-id'] === id && String(n.props?.className ?? '').includes('bt-tc-bot-row'))[0]
  assert.match(textOf(botRow('b1')), /From team allowlist/)
  assert.match(textOf(botRow('b2')), /Blocked for this Bot/)

  // Blocking strips grep from selected; restoring clears deny without adding selected.
  byLabel(tree, 'Block grep for Bot One').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(updates[0][1].dshAccess.deny, ['grep'])
  assert.deepEqual(updates[0][1].dshAccess.selected, [])

  byLabel(tree, 'Block grep for Bot One').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(updates[1][1].dshAccess.deny, [])
  assert.deepEqual(updates[1][1].dshAccess.selected, [])

  // Attempting to unblock wildcard-denied Edge Bot aborts cleanly with an error instead of touching deny: ['*'].
  byLabel(tree, 'Block grep for Edge').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 2)
  assert.equal(byLabel(tree, 'Block grep for Edge').props.disabled, true)
  assert.match(textOf(tree), /Blocked for this Bot by its personal deny list\./)
})

test('TeamCapabilityPicker Review scrolls to matched pending capability row and Approve all approves in one batch', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const pendingItems = [
    { kind: 'mcp-tool', capability: 'playwright', key: 'mcp__playwright__browser_click', digest: 'a'.repeat(64) },
    { kind: 'mcp-tool', capability: 'playwright', key: 'mcp__playwright__browser_navigate', digest: 'b'.repeat(64) },
  ]
  let summary = { members: [], pending: pendingItems }
  const batchCalls = []
  const pwRowData = {
    id: 'custom:mcp:playwright', name: 'playwright', kind: 'mcp', source: 'custom', status: 'active',
    readOnly: false, isolatable: true, teamDisabled: false,
    assignedBotIds: ['b1'], assignedBots: [{ id: 'b1', name: 'Bot One', mode: 'always', effective: true }],
    meta: { assignable: true },
  }
  const actions = {
    listTeamCapabilities: async () => ({ items: [pwRowData], bots: [{ id: 'b1', name: 'Bot One' }] }),
    listExtensionGrants: async botId => ({ botId, summary }),
    decideExtensionGrants: async (botId, entries, approve) => {
      batchCalls.push([botId, entries.map(item => item.key), approve])
      summary = approve
        ? { members: [...summary.members, ...entries], pending: [] }
        : summary
      return { botId, summary }
    },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, run: p => p }))
  render()
  await flush()
  render()
  await flush()
  let tree = render()

  const pwRow = findAll(tree, n => n.props?.['data-capability-id'] === 'custom:mcp:playwright')[0]
  assert.ok(pwRow)
  const rowRef = pwRow.props?.ref ?? pwRow.ref
  assert.equal(typeof rowRef, 'function')
  const scrolled = []
  rowRef({ scrollIntoView: opts => scrolled.push(opts) })

  const banner = () => findAll(tree, n => n.props?.['data-banner'] === 'ext-pending')[0]
  assert.ok(banner())
  assert.match(textOf(banner()), /2 extension changes need review/)

  buttonByText(banner(), 'Review').props.onClick()
  await flush()
  tree = render()
  await flush()
  assert.ok(scrolled.length >= 1, 'Review must scroll to the first matched pending capability row')

  const approveAllBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-ext-approve-all'] === 'custom:mcp:playwright')[0]
  assert.ok(approveAllBtn, 'Approve all button must be rendered when multiple pending entries are approvable')
  approveAllBtn.props.onClick()
  await flush()
  tree = render()

  assert.deepEqual(batchCalls, [['b1', ['mcp__playwright__browser_click', 'mcp__playwright__browser_navigate'], true]])
  assert.equal(banner(), undefined)
})
