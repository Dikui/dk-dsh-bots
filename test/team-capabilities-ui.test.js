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
      dshRow('denied', { globalAllowed: true, assignedBots: [{ id: 'a', mode: 'global', blockedReasons: ['bot-denied'] }] }),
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

test('expanding a tool reveals a search match beyond the English preview', async () => {
  const { TeamCapabilitiesPage, harness, React } = api()
  const fullDescription = 'Delegate a task. Mentions are for display only.'
  const tool = sharedRow('delegate_work', 'builtin', 'tool', {
    description: 'Delegate a task…', meta: { assignable: false, fullDescription },
  })
  const actions = { listTeamCapabilities: async () => [tool] }
  const render = () => harness.render(React.createElement(TeamCapabilitiesPage, { roster: { bots: [] }, actions }))
  render()
  await flush()
  byLabel(render(), 'Search capabilities').props.onChange({ target: { value: 'mentions' } })
  const result = render()
  assert.ok(textOf(result).includes(tool.description))
  byLabel(result, 'Assign to Bots delegate_work').props.onClick()
  assert.equal(textOf(findAll(render(), n => n.props?.className === 'bt-tc-desc')), fullDescription)
})

test('team page attaches built-in skills and custom items with single positive toggle (no packs or modes)', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  const calls = []
  const rows = [sharedRow('builtin-skill', 'builtin', 'skill'), sharedRow('custom-skill', 'custom', 'skill')]
  const actions = {
    listTeamCapabilities: async () => ({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }),
    setBotCapability: async (...args) => { calls.push(args); return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const render = () => harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  let tree = render()
  await flush()
  tree = render()
  for (const name of ['builtin-skill', 'custom-skill']) {
    byLabel(tree, `Assign to Bots ${name}`).props.onClick()
    tree = render()
    byLabel(tree, `Enable ${name} for Bot One`).props.onClick()
    await flush()
    tree = render()
  }
  assert.deepEqual(calls, [
    ['b1', 'builtin-skill', true],
    ['b1', 'custom-skill', true],
  ])
})

test('team page serialises DSH writes per Bot while describe is pending and releases the lock', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  let dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }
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
    updateBot: async (id, patch) => { updates.push([id, patch]); dshAccess = { ...dshAccess, ...patch.dshAccess }; return { ok: true } },
  }
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }, { id: 'b2', name: 'Bot Two' }], revision: 1 }
  const render = () => harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  let tree = render()
  await flush()
  tree = render()
  byLabel(tree, 'Assign to Bots tool-a').props.onClick()
  tree = render()
  byLabel(tree, 'Enable tool-a for Bot One').props.onClick()
  tree = render()
  assert.equal(byLabel(tree, 'Enable tool-a for Bot One').props.disabled, true)
  byLabel(tree, 'Enable tool-a for Bot One').props.onClick()
  assert.equal(describeCalls, 1)
  releaseDescribe()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0][1].dshAccess.selected, ['dsh:tool:tool-a'])
  assert.equal(byLabel(tree, 'Enable tool-a for Bot One').props.disabled, false)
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
  assert.equal(byLabel(tree, 'Assign team-skill to this Bot'), undefined)
  assert.equal(findAll(tree, n => n.type === 'details').length, 0)

  // Switch to Add capabilities: Not added only defaults to true.
  buttonByText(tree, 'Add capabilities').props.onClick()
  tree = render()
  assert.equal(byLabel(tree, 'Not added only').props['aria-checked'], true)
  assert.ok(byLabel(tree, 'Assign extra-tool to this Bot'))
  assert.ok(byLabel(tree, 'Assign team-skill to this Bot'))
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
  assert.ok(byLabel(tree, 'Assign team-skill to this Bot'))
  assert.equal(byLabel(tree, 'Assign extra-tool to this Bot'), undefined)

  // Back to All, then filter by Source = DSH hides custom team skill.
  buttonByText(tree, 'All').props.onClick()
  tree = render()
  byLabel(tree, 'Source').props.onClick({ detail: 0 })
  tree = render()
  findAll(tree, n => n.props?.role === 'option' && textOf(n) === 'DSH')[0].props.onClick()
  tree = render()
  assert.ok(byLabel(tree, 'Assign extra-tool to this Bot'))
  assert.equal(byLabel(tree, 'Assign team-skill to this Bot'), undefined)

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

test('Picker shows capability-level approval badges without hashes, auto-hides banner at 0, and surfaces orphan extensions', async () => {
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
  const banner = () => findAll(tree, n => n.props?.['data-banner'] === 'ext-pending')[0]
  assert.ok(banner())
  assert.match(textOf(banner()), /2 capabilities need approval/)
  const other = () => findAll(tree, n => n.props?.['data-ext-other'] !== undefined)[0]
  assert.ok(other())
  assert.match(textOf(other()), /Other extension approvals/)
  assert.match(textOf(other()), /missing-skill/)
  assert.doesNotMatch(textOf(tree), /cccccccccccc|dddddddddddd|docs_read/)

  const docsRow = findAll(tree, n => n.props?.['data-capability-id'] === 'dsh:mcp:docs')[0]
  assert.match(textOf(docsRow), /Needs approval/)
  buttonByText(docsRow, 'Approve').props.onClick()
  await flush()
  tree = render()
  assert.match(textOf(banner()), /1 capabilities need approval/)

  buttonByText(other(), 'Approve').props.onClick()
  await flush()
  tree = render()
  assert.equal(banner(), undefined)
  assert.deepEqual(decisions, [['b1', 'docs_read', true], ['b1', 'missing-skill', true]])
})

test('Picker toggles team-allowlisted DSH tools with single positive switch and dshAccessExpectedRevision', async () => {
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
  assert.equal(byLabel(tree, 'Enable grep for this Bot').props['aria-checked'], true)
  byLabel(tree, 'Enable grep for this Bot').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 11)
  assert.deepEqual(updates[0][1].dshAccess.deny, ['grep'])
  assert.match(textOf(tree), /Disabled for this Bot/)

  byLabel(tree, 'Enable grep for this Bot').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 2)
  assert.equal(updates[1][1].dshAccessExpectedRevision, 12)
  assert.deepEqual(updates[1][1].dshAccess.deny, [])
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
  byLabel(tree, 'Enable grep for Bot One').props.onClick()
  await flush()
  tree = render()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 8)
  assert.deepEqual(updates[0][1].dshAccess.deny, ['grep'])
  assert.equal(byLabel(tree, 'Enable grep for Bot One').props['aria-checked'], false)
})

test('TeamCapabilityDraftPicker shows workspace defaults summary, quick add, removable extras, and catalog toggle', () => {
  const { TeamCapabilityDraftPicker, harness, React } = api()
  const rows = [
    dshRow('read'),
    dshRow('write'),
    dshRow('grep', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep' }),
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

  // Quick add ranks custom skill/mcp -> other skill/mcp, capped at 4.
  const quickBtns = findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-tc-quick-pick'))
  assert.deepEqual(quickBtns.map(b => textOf(b)), ['beta-skill', 'gamma-mcp', 'delta-skill', 'epsilon-skill'])

  quickBtns[0].props.onClick()
  tree = render()
  assert.deepEqual(selected, ['dsh:tool:read', 'dsh:tool:grep', 'custom:beta-skill'])
  assert.match(textOf(tree), /Added \(1\)/)

  // Expand defaults and toggle write on (and confirm globalAllowed grep is toggleable).
  findAll(tree, n => n.props?.className === 'bt-tc-group-head')[0].props.onClick()
  tree = render()
  assert.equal(byLabel(tree, 'Select grep').props['aria-checked'], true)
  byLabel(tree, 'Select write').props.onClick()
  tree = render()
  assert.equal(selected.includes('dsh:tool:write'), true)
  assert.match(textOf(tree), /3\/3 selected/)

  // Expand full catalog, confirm globalAllowed row shows From team allowlist when ON and Disabled for this Bot when OFF.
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
  assert.match(textOf(catalogGrepRow()), /Disabled for this Bot/)
  assert.match(textOf(findAll(tree, n => n.props?.className === 'bt-tc-group-head')[0]), /2\/3 selected/)

  byLabel(tree, 'Remove beta-skill').props.onClick()
  tree = render()
  assert.equal(selected.includes('custom:beta-skill'), false)
})

test('dynamic team allowlist pure helpers handle exact deny, *, and effective-on state', () => {
  const {
    isRowDeniedForBot,
    isDshRowEffectiveOn,
    toggleDshToolDeny,
    toggleDshSelection,
  } = api()

  assert.equal(isRowDeniedForBot(dshRow('bash', {
    globalAllowed: true,
    assignedBots: [{ id: 'b1', mode: 'global', blockedReasons: ['bot-denied'] }],
  }), 'b1'), true)

  const globalTool = dshRow('bash', { globalAllowed: true })
  assert.equal(isDshRowEffectiveOn(globalTool, { deny: [], selected: [] }, 'b1'), true)
  assert.equal(isDshRowEffectiveOn(globalTool, { deny: ['bash'], selected: [] }, 'b1'), false)
  assert.equal(isDshRowEffectiveOn(globalTool, { deny: ['*'], selected: [] }, 'b1'), false)
  assert.equal(isDshRowEffectiveOn(dshRow('bash', { globalAllowed: true, assignedBots: [{ id: 'b1', mode: 'global', blockedReasons: ['bot-denied'] }] }), null, 'b1'), false)
  assert.equal(isDshRowEffectiveOn(globalTool, null, 'b1'), true)

  // toggleDshToolDeny strips selected when disabling and never copies back when enabling.
  const blocked = toggleDshToolDeny({ mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:bash', 'dsh:tool:read'] }, 'bash', true)
  assert.deepEqual(blocked.deny, ['bash'])
  assert.deepEqual(blocked.selected, ['dsh:tool:read'])
  const unblocked = toggleDshToolDeny(blocked, 'bash', false)
  assert.deepEqual(unblocked.deny, [])
  assert.deepEqual(unblocked.selected, ['dsh:tool:read'])

  // toggleDshSelection for globalAllowed toggles exact deny without copying into selected.
  const off = toggleDshSelection({ mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:bash'] }, 'dsh:tool:bash', false, { globalAllowed: true, toolName: 'bash' })
  assert.deepEqual(off.deny, ['bash'])
  assert.deepEqual(off.selected, [])
  const on = toggleDshSelection({ mode: 'restrict', skills: true, deny: ['bash'], allow: [], selected: [] }, 'dsh:tool:bash', true, { globalAllowed: true, toolName: 'bash' })
  assert.deepEqual(on.deny, [])
  assert.deepEqual(on.selected, [])
  // Non-global tool ON clears exact deny and adds to selected.
  const customOn = toggleDshSelection({ mode: 'restrict', skills: true, deny: ['asset_catalog'], allow: [], selected: [] }, 'dsh:tool:asset_catalog', true, { globalAllowed: false, toolName: 'asset_catalog' })
  assert.deepEqual(customOn.deny, [])
  assert.deepEqual(customOn.selected, ['dsh:tool:asset_catalog'])
})

test('Picker folds globalAllowed workspace tools and preserves * deny sentinel', async () => {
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

  const edge = api()
  const edgeActions = {
    listTeamCapabilities: async () => ({ items: [dshRow('grep', { globalAllowed: true })], bots: [{ id: 'e1', name: 'Edge' }] }),
    describeBot: async () => ({ id: 'e1', dshAccess: { mode: 'restrict', skills: true, deny: ['*'], allow: [], selected: [] }, dshAccessRevision: 4 }),
    updateBot: async () => ({ ok: true }),
  }
  const renderEdge = () => edge.harness.render(edge.React.createElement(edge.TeamCapabilityPicker, { bot: { id: 'e1', name: 'Edge' }, roster: { bots: [{ id: 'e1', name: 'Edge' }], revision: 1 }, actions: edgeActions, run: p => p }))
  renderEdge()
  await flush()
  renderEdge()
  await flush()
  const edgeTree = renderEdge()
  assert.equal(byLabel(edgeTree, 'Enable grep for this Bot').props['aria-checked'], false)
  assert.match(textOf(edgeTree), /Disabled for this Bot/)
})

test('TeamCapabilitiesPage uses a single positive Enable switch for globalAllowed tools', async () => {
  const { TeamCapabilitiesPage, harness, React } = api()
  const rows = [
    dshRow('grep', {
      globalAllowed: true, globalEligible: true, globalIdentity: 'id:grep',
      assignedBots: [
        { id: 'b1', name: 'Bot One', mode: 'global', effective: true },
        { id: 'b2', name: 'Bot Two', mode: 'global', effective: false, blockedReasons: ['bot-denied'] },
      ],
    }),
  ]
  const accessByBot = {
    b1: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:grep'] },
    b2: { mode: 'restrict', skills: true, deny: ['grep'], allow: [], selected: [] },
  }
  const updates = []
  const bots = [{ id: 'b1', name: 'Bot One' }, { id: 'b2', name: 'Bot Two' }]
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

  assert.equal(byLabel(tree, 'Block grep for Bot One'), undefined)
  const botRow = id => findAll(tree, n => n.props?.['data-bot-id'] === id && String(n.props?.className ?? '').includes('bt-tc-bot-row'))[0]
  assert.match(textOf(botRow('b1')), /From team allowlist/)
  assert.match(textOf(botRow('b2')), /Disabled for this Bot/)
  assert.equal(byLabel(tree, 'Enable grep for Bot One').props['aria-checked'], true)
  assert.equal(byLabel(tree, 'Enable grep for Bot Two').props['aria-checked'], false)

  // Turning OFF strips grep from selected and records exact deny; turning ON clears deny without re-selecting.
  byLabel(tree, 'Enable grep for Bot One').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(updates[0][1].dshAccess.deny, ['grep'])
  assert.deepEqual(updates[0][1].dshAccess.selected, [])

  byLabel(tree, 'Enable grep for Bot One').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(updates[1][1].dshAccess.deny, [])
  assert.deepEqual(updates[1][1].dshAccess.selected, [])
})

test('Picker distinguishes Approve all vs Re-approve all, shows stale-source error in Add view, and supports approveExtensionGrants-only orphan Approve', async () => {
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
    approveExtensionGrants: async (botId, entries) => {
      batchCalls.push([botId, entries.map(item => item.key)])
      summary = { members: [...entries], pending: [] }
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
  const banner = () => findAll(tree, n => n.props?.['data-banner'] === 'ext-pending')[0]
  assert.ok(banner())
  assert.match(textOf(banner()), /1 capabilities need approval/)
  assert.doesNotMatch(textOf(tree), /aaaaaaaaaaaa|bbbbbbbbbbbb/)

  buttonByText(banner(), 'Approve all').props.onClick()
  await flush()
  tree = render()

  assert.deepEqual(batchCalls, [['b1', ['mcp__playwright__browser_click', 'mcp__playwright__browser_navigate']]])
  assert.equal(banner(), undefined)

  // Changed pending + orphan item with approveExtensionGrants only (no decideExtensionGrant),
  // simulating stale-source skip while viewing Add capabilities.
  const stalePending = [
    { kind: 'skill', capability: 'orphan-skill', key: 'orphan-skill', digest: 'c'.repeat(64), changed: true },
  ]
  const staleHarness = api()
  const staleCalls = []
  let staleSummary = { members: [], pending: stalePending }
  const staleActions = {
    listTeamCapabilities: async () => ({ items: [], bots: [{ id: 'b1', name: 'Bot One' }] }),
    listExtensionGrants: async botId => ({ botId, summary: staleSummary }),
    approveExtensionGrants: async (botId, entries) => {
      staleCalls.push([botId, entries.map(item => item.key)])
      // Simulate host skipping stale entry without throwing.
      return { botId, summary: staleSummary }
    },
  }
  const renderStale = () => staleHarness.harness.render(staleHarness.React.createElement(staleHarness.TeamCapabilityPicker, { bot: roster.bots[0], roster, actions: staleActions, run: p => p }))
  renderStale()
  await flush()
  renderStale()
  await flush()
  let staleTree = renderStale()
  const staleBanner = () => findAll(staleTree, n => n.props?.['data-banner'] === 'ext-pending')[0]
  assert.match(textOf(staleBanner()), /1 capabilities changed and need re-approval/)
  assert.ok(buttonByText(staleBanner(), 'Re-approve all'))

  // Orphan Approve button works even when decideExtensionGrant is absent.
  const other = findAll(staleTree, n => n.props?.['data-ext-other'] !== undefined)[0]
  assert.ok(other)
  buttonByText(other, 'Re-approve').props.onClick()
  await flush()
  staleTree = renderStale()
  assert.deepEqual(staleCalls, [['b1', ['orphan-skill']]])
  assert.match(textOf(staleTree), /The source changed\. Review the current version before approving\./)

  // Error remains visible in Add capabilities sub-view as well.
  buttonByText(staleTree, 'Add capabilities').props.onClick()
  staleTree = renderStale()
  assert.match(textOf(staleTree), /The source changed\. Review the current version before approving\./)
})

test('TeamCapabilityPicker renders compact single-line cards without description body while keeping tooltip and CSS layout fixes', async () => {
  const { TeamCapabilityPicker, TEAM_CAPABILITIES_CSS, harness, React } = api()
  const rows = [
    sharedRow('cua', 'custom', 'mcp', {
      description: 'Computer Use MCP bridge description.',
      assignedBots: [{ id: 'b1', name: 'Bot One' }],
      assignedBotIds: ['b1'],
    }),
    sharedRow('github', 'custom', 'mcp', {
      description: 'GitHub MCP server description.',
      assignedBots: [],
      assignedBotIds: [],
    }),
  ]
  const roster = { bots: [{ id: 'b1', name: 'Bot One' }], revision: 1 }
  const actions = {
    async listTeamCapabilities() { return { rows, bots: roster.bots } },
    async describeBot() { return { ok: true, value: { id: 'b1', dshAccess: explicitAccess([]) } } },
    async setBotCapability() { return true },
  }
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions, drawer: true, run: p => p }))
  render()
  await flush()
  let tree = render()

  assert.equal(findAll(tree, n => n.props?.className === 'bt-tc-desc').length, 0)
  const cuaRow = findAll(tree, n => n.props?.['data-capability-id'] === 'custom:cua')[0]
  assert.ok(cuaRow)
  assert.equal(cuaRow.props.title, 'Computer Use MCP bridge description.')
  assert.ok(byLabel(cuaRow, 'Assign cua to this Bot'))
  assert.equal(findAll(cuaRow, n => n.props?.className === 'bt-tc-switch-label').length, 0)

  buttonByText(tree, 'Add capabilities').props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.props?.className === 'bt-tc-desc').length, 0)
  const githubRow = findAll(tree, n => n.props?.['data-capability-id'] === 'custom:github')[0]
  assert.ok(githubRow)
  assert.equal(githubRow.props.title, 'GitHub MCP server description.')
  assert.ok(byLabel(githubRow, 'Assign github to this Bot'))
  assert.equal(findAll(githubRow, n => n.props?.className === 'bt-tc-switch-label').length, 0)

  assert.match(TEAM_CAPABILITIES_CSS, /\.bt-tc-head\s*>\s*h3\s*\{[^}]*margin:\s*0/)
  assert.doesNotMatch(TEAM_CAPABILITIES_CSS, /\.bt-tc-drawer\s+\.bt-tc-row-main\s*\{[^}]*flex-direction:\s*column/)
  assert.match(TEAM_CAPABILITIES_CSS, /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.bt-tc-row-info\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*width:\s*100%;/)
  assert.match(TEAM_CAPABILITIES_CSS, /\.bt-tc-picker\s+\.bt-tc-pick-row\b/)
  assert.match(TEAM_CAPABILITIES_CSS, /\.bt-tc-picker\s+\.bt-tc-row-main\b/)
  assert.match(TEAM_CAPABILITIES_CSS, /\.bt-tc-picker\s+\.bt-tc-select\s*\{[^}]*height:\s*30px/)
  assert.match(TEAM_CAPABILITIES_CSS, /\.bt-tc-picker\s+\.bt-tc-pill\s*\{[^}]*font-size:\s*12px/)
  assert.match(TEAM_CAPABILITIES_CSS, /\.bt-tc-picker\s+\.bt-tc-row-actions\s*\{[^}]*max-width:\s*100%/)
  assert.doesNotMatch(TEAM_CAPABILITIES_CSS, /\.bt-tc-switch-right\b/)
})
