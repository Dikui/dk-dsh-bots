// Permission v1 UI (issue 04 allowlist, issue 01/02 access cards,
// issue 03 legacy no-prefill). Uses an isolated mini React harness, no real service.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/client/team-capabilities.js'",
      "export * from './src/client/config-proposal-card.js'",
    ].join('; '),
    resolveDir: repoRoot,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const code = outputFiles[0].text
const PORTAL = Symbol('portal')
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
      return [states.get(key), next => { states.set(key, typeof next === 'function' ? next(states.get(key)) : next) }]
    },
    useRef(init) {
      const key = slot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn) { slot(); return fn() },
    useCallback(fn) { return fn },
    useId: () => 'pid',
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
    if (node.type === PORTAL) return []
    if (typeof node.type === 'function') {
      const compPath = `${path}/${node.type.name || 'Fn'}:${String(node.props?.key ?? '')}`
      activePath = compPath
      hook = 0
      return expand(node.type({ ...node.props, children: node.children }), compPath)
    }
    return { ...node, children: expand(node.children ?? [], `${path}.${String(node.type)}`) }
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
  const window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }
  new Function('window', 'module', 'exports', 'require', code)(window, mod, mod.exports, id => (
    id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: (el, container) => ({ type: PORTAL, children: el, container }) } : harness.React
  ))
  return { ...mod.exports, harness, React: harness.React }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  if (node.props?.children) findAll(node.props.children, pred, out)
  return out
}
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('')
    : node && typeof node === 'object' ? (node.children ?? []).map(textOf).join('') : ''
const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await new Promise(resolve => setTimeout(resolve, 0)) }
const byLabel = (tree, label) => findAll(tree, n => n.props?.['aria-label'] === label)[0]
const buttonByText = (tree, text) => findAll(tree, n => n.type === 'button' && textOf(n) === text)[0]

const dshRow = (name, extra = {}) => ({
  id: `dsh:tool:${name}`, name, kind: 'tool', source: 'dsh', status: 'active', readOnly: false, isolatable: true,
  teamDisabled: false, assignedBots: [], assignedBotIds: [], meta: { assignable: true, revocable: true }, ...extra,
})
const explicitAccess = selected => ({ mode: 'restrict', skills: false, deny: [], allow: [], selected })

function actionsWith(catalog, extra = {}) {
  return {
    listTeamCapabilities: async () => catalog,
    describeBot: async () => ({ id: 'b1', dshAccess: explicitAccess(['dsh:tool:tool-a']), dshAccessRevision: 4 }),
    updateBot: async () => ({ ok: true }),
    setTeamCapabilityAllowlist: async () => ({ ok: true }),
    ...extra,
  }
}
const roster = { bots: [{ id: 'b1', name: 'Bot One' }, { id: 'b2', name: 'Bot Two' }], revision: 1 }

test('Bot picker reviews the pinned extension snapshot and revokes an approval', async () => {
  const { TeamCapabilityPicker, harness, React } = api()
  const row = { kind: 'skill', key: 'my-skill', digest: 'a'.repeat(64) }
  const calls = []
  const actions = actionsWith({ rows: [] }, {
    listExtensionGrants: async botId => ({ botId, summary: { members: [], pending: [row] } }),
    decideExtensionGrant: async (botId, item, approve) => {
      calls.push([botId, item.key, item.digest, approve])
      return { botId, summary: { members: approve ? [row] : [], pending: approve ? [] : [row] } }
    },
  })
  const render = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster, actions }))
  render()
  await flush()
  for (const label of ['Refresh', 'Approve', 'Revoke']) await buttonByText(render(), label).props.onClick()
  assert.deepEqual(calls, [true, false].map(on => ['b1', row.key, row.digest, on]))
})

test('04: team allowlist toggle requires a second confirmation, sends identity and confirmed:true, and shows the source', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  const calls = []
  const rows = [
    dshRow('tool-a', { globalAllowed: false, globalEligible: true, globalIdentity: 'id:a' }),
    dshRow('tool-b', { globalAllowed: true, globalEligible: true, globalIdentity: 'id:b' }),
    dshRow('tool-c', { globalAllowed: false, globalEligible: false, globalIdentity: 'id:c' }),
  ]
  const actions = actionsWith({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }, {
    setTeamCapabilityAllowlist: async body => { calls.push(body); return { ok: true } },
  })
  let tree = null
  const render = () => { tree = harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p })); return tree }
  tree = render()
  await flush()
  tree = render()
  const sw = id => findAll(tree, n => n.props && Object.hasOwn(n.props, 'data-allowlist-switch') && n.props['data-allowlist-switch'] === id)[0]
  assert.equal(sw('dsh:tool:tool-a').props['aria-checked'], false)
  assert.equal(sw('dsh:tool:tool-b').props['aria-checked'], true)
  assert.equal(sw('dsh:tool:tool-c').props.disabled, true)
  assert.equal(sw('dsh:tool:tool-a').props['aria-label'], 'Allow all Bots to use tool-a')
  assert.match(textOf(tree), /All Bots/)
  // Source is shown per row; ineligible rows are visibly not openable team-wide.
  const allowNodes = id => findAll(tree, n => n.props && Object.hasOwn(n.props ?? {}, 'data-allowlist') && n.props['data-allowlist'] === id)[0]
  assert.equal(allowNodes('dsh:tool:tool-a').props['data-allowlist-eligible'], 'true')
  assert.equal(allowNodes('dsh:tool:tool-c').props['data-allowlist-eligible'], 'false')
  assert.match(textOf(allowNodes('dsh:tool:tool-a')), /Only Bots you approve individually can use it/)
  assert.match(textOf(allowNodes('dsh:tool:tool-b')), /Usable by every Bot/)
  assert.match(textOf(allowNodes('dsh:tool:tool-c')), /Not eligible/)
  // An inherited assignment on a row that is not globally allowed must never
  // render the All-Bots badge.
  assert.equal(findAll(tree, n => Object.hasOwn(n.props ?? {}, 'data-global-badge') && n.props['data-global-badge'] === 'true').length, 1)
  sw('dsh:tool:tool-a').props.onClick()
  tree = render()
  assert.equal(calls.length, 0, 'nothing is saved before the confirmation')
  assert.ok(findAll(tree, n => Object.hasOwn(n.props ?? {}, 'data-allowlist-confirm') && n.props['data-allowlist-confirm'] === 'dsh:tool:tool-a').length > 0)
  buttonByText(tree, 'Cancel').props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => Object.hasOwn(n.props ?? {}, 'data-allowlist-confirm')).length, 0)
  assert.equal(calls.length, 0)
  byLabel(tree, 'Allow all Bots to use tool-a').props.onClick()
  tree = render()
  findAll(tree, n => Object.hasOwn(n.props ?? {}, 'data-allowlist-save'))[0].props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(calls, [{ id: 'dsh:tool:tool-a', enabled: true, identity: 'id:a', confirmed: true }])
  // Turning off an allowed row shows turn-off confirmation copy and still confirms once.
  byLabel(tree, 'Allow all Bots to use tool-b').props.onClick()
  tree = render()
  assert.match(textOf(tree), /Confirm turning off for every Bot|Turn off for all Bots/)
  findAll(tree, n => Object.hasOwn(n.props ?? {}, 'data-allowlist-save'))[0].props.onClick()
  await flush()
  assert.deepEqual(calls[1], { id: 'dsh:tool:tool-b', enabled: false, identity: 'id:b', confirmed: true })
})

test('allowlist toggle is hidden on non-tool rows', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  const rows = [
    dshRow('tool-a', { kind: 'tool', globalEligible: true, globalIdentity: 'id:a' }),
    dshRow('office', { id: 'dsh:skill:office', kind: 'skill', globalEligible: false }),
    dshRow('docs', { id: 'dsh:mcp:docs', kind: 'mcp', globalEligible: false }),
  ]
  const actions = actionsWith({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] })
  let tree = harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  await flush()
  tree = harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p }))
  assert.equal(findAll(tree, n => n.props?.['data-allowlist-switch'] === 'dsh:tool:tool-a').length, 1)
  assert.equal(findAll(tree, n => n.props?.['data-allowlist-switch'] === 'dsh:skill:office').length, 0)
  assert.equal(findAll(tree, n => n.props?.['data-allowlist-switch'] === 'dsh:mcp:docs').length, 0)
})

test('03: a legacy Bot conversion starts empty (never pre-filled from inherited rows) and carries the revision', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  const updates = []
  const rows = [
    // Inherited legacy row (switch shows on); converting must not carry it over.
    dshRow('tool-a', { assignedBots: [{ id: 'b1', mode: 'always' }], assignedBotIds: ['b1'] }),
    dshRow('tool-b'),
  ]
  let current = { mode: 'inherit', skills: true, deny: [], allow: [] }
  const actions = actionsWith({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }, {
    describeBot: async () => ({ id: 'b1', dshAccess: current, dshAccessRevision: 7 }),
    updateBot: async (id, patch) => { updates.push([id, patch]); current = { ...current, ...patch.dshAccess }; return { ok: true } },
  })
  let tree = null
  const render = () => { tree = harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p })); return tree }
  tree = render()
  await flush()
  tree = render()
  byLabel(tree, 'Assign to Bots tool-b').props.onClick()
  tree = render()
  byLabel(tree, 'Assign tool-b to Bot One').props.onClick()
  await flush()
  tree = render()
  const save = findAll(tree, n => n.type === 'button' && textOf(n) === 'Convert and save')[0]
  assert.ok(save)
  assert.match(textOf(tree), /starts empty/)
  save.props.onClick()
  await flush()
  assert.equal(updates.length, 1)
  // Only the toggled row is granted; the inherited row is not carried over.
  assert.deepEqual(updates[0][1].dshAccess.selected, ['dsh:tool:tool-b'])
  assert.equal(updates[0][1].dshAccessExpectedRevision, 7)
})

test('01: DSH grant writes send dshAccessExpectedRevision from the describe snapshot', async () => {
  const { TeamCapabilitiesPage, harness } = api()
  const updates = []
  let revision = 3
  const rows = [dshRow('tool-a')]
  const actions = actionsWith({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }, {
    describeBot: async () => ({ id: 'b1', dshAccess: explicitAccess([]), dshAccessRevision: revision }),
    updateBot: async (id, patch) => { updates.push([id, patch]); revision += 1; return { ok: true } },
  })
  let tree = null
  const render = () => { tree = harness.render(harness.React.createElement(TeamCapabilitiesPage, { roster, actions, run: p => p })); return tree }
  tree = render()
  await flush()
  tree = render()
  byLabel(tree, 'Assign to Bots tool-a').props.onClick()
  tree = render()
  byLabel(tree, 'Assign tool-a to Bot One').props.onClick()
  await flush()
  assert.equal(updates.length, 1)
  assert.equal(updates[0][1].dshAccessExpectedRevision, 3)
  // The picker path also sends the revision.
  const pickerUpdates = []
  const pickerActions = actionsWith({ items: rows, bots: [{ id: 'b1', name: 'Bot One' }] }, {
    describeBot: async () => ({ id: 'b1', dshAccess: explicitAccess([]), dshAccessRevision: 9 }),
    updateBot: async (id, patch) => { pickerUpdates.push([id, patch]); return { ok: true } },
  })
  const pk = api()
  const renderPicker = () => pk.harness.render(pk.React.createElement(pk.TeamCapabilityPicker, { bot: { id: 'b1', name: 'Bot One' }, roster, actions: pickerActions, run: p => p }))
  let pickerTree = null
  const page = () => { pickerTree = renderPicker(); return pickerTree }
  await flush()
  for (let i = 0; i < 6; i += 1) { page(); await flush(4) }
  const addBtn = buttonByText(pickerTree, 'Add capabilities')
  assert.ok(addBtn, 'enabled view exposes Add capabilities button')
  addBtn.props.onClick()
  page()
  const sw = () => byLabel(pickerTree, 'Assign tool-a to this Bot')
  assert.ok(sw(), 'picker add view renders the assign switch: ' + textOf(pickerTree).slice(0, 120))
  sw().props.onClick()
  await flush()
  assert.equal(pickerUpdates.length, 1)
  assert.equal(pickerUpdates[0][1].dshAccessExpectedRevision, 9)
})

test('02: access card approves only checked items with the card version, disables unverifiable items, and rejects selected items', async () => {
  const { ConfigProposalCard, harness } = api()
  const calls = []
  const bot = { id: 'b1', name: 'Worker' }
  const proposal = {
    id: 'p9', botId: 'b1', sessionId: 'b1', callId: 'c1', version: 2, revision: 5,
    kind: 'access', status: 'pending', reason: 'Need the issue tracker',
    accessItems: [
      { id: 'ai_1', capability: 'fuga:query_issues', label: 'Query issues', kind: 'business', source: 'account:fuga', scope: 'team', state: 'pending' },
      { id: 'ai_2', capability: 'dsh:tool:bash', label: 'Run commands', kind: 'tool', source: 'plugin:bash', scope: 'team', state: 'pending' },
      { id: 'ai_3', capability: 'mcp:ext', label: 'Unknown source', kind: 'unknown', source: 'plugin:gone', scope: 'team', state: 'pending', sourceUnavailable: true },
    ],
    createdAt: 1,
  }
  const actions = {
    configProposalAnswer: async (id, approve, options) => { calls.push([id, approve, options]); return { ok: true } },
    configProposalReopen: async () => ({ ok: true }),
  }
  let tree = null
  const render = () => { tree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal, roster: { byId: { b1: bot }, readOnly: false }, actions, inline: true })); return tree }
  tree = render()
  tree = render()
  // Default: both verifiable items are checked, the unverifiable one is not.
  const check = id => findAll(tree, n => n.props && Object.hasOwn(n.props ?? {}, 'data-access-item') && n.props['data-access-item'] === id)[0]
  const checkbox = id => findAll(check(id), n => n.type === 'input' && n.props?.type === 'checkbox')[0]
  assert.equal(checkbox('ai_1').props.checked, true)
  assert.equal(checkbox('ai_2').props.checked, true)
  assert.equal(checkbox('ai_3').props.disabled, true)
  assert.equal(checkbox('ai_3').props.checked, false)
  assert.match(textOf(tree), /cannot be verified/)
  // Uncheck the second item, then approve: only ai_1 is sent, with the card version.
  checkbox('ai_2').props.onChange({ target: { checked: false } })
  tree = render()
  const approve = buttonByText(tree, 'Approve 1')
  assert.ok(approve)
  approve.props.onClick()
  await flush()
  assert.deepEqual(calls[0], ['p9', true, { version: 2, items: ['ai_1'] }])
  // Reject selected: unchecking everything but ai_2 rejects only ai_2.
  // Uncheck ai_1 too: ai_1 and ai_2 are the unchecked (reject) side; ai_3 is unverifiable.
  tree = render()
  checkbox('ai_1').props.onChange({ target: { checked: false } })
  tree = render()
  assert.equal(checkbox('ai_1').props.checked, false)
  assert.equal(checkbox('ai_2').props.checked, false)
  const rejectBtn = buttonByText(tree, 'Reject 2')
  assert.ok(rejectBtn, 'reject button present: ' + findAll(tree, n => n.type === 'button').map(b => textOf(b)).join('|'))
  rejectBtn.props.onClick()
  await flush()
  assert.deepEqual(calls[1], ['p9', false, { version: 2, items: ['ai_1', 'ai_2'] }])
  // With nothing unchecked the same button rejects the whole card without an item list.
  tree = render()
  checkbox('ai_1').props.onChange({ target: { checked: true } })
  tree = render()
  checkbox('ai_2').props.onChange({ target: { checked: true } })
  tree = render()
  tree = render()
  const rejectAll = buttonByText(tree, 'Reject all')
  assert.ok(rejectAll)
  rejectAll.props.onClick()
  await flush()
  assert.deepEqual(calls[2], ['p9', false, { version: 2 }])
  // A stale version error from the host is shown on the card.
  const staleActions = { ...actions, configProposalAnswer: async () => { throw new Error('stale card version') } }
  const stale = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal, roster: { byId: { b1: bot }, readOnly: false }, actions: staleActions }))
  buttonByText(stale, 'Approve 2').props.onClick()
  await flush()
  const shown = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal, roster: { byId: { b1: bot }, readOnly: false }, actions: staleActions }))
  assert.match(textOf(shown), /stale card version/)
})

test('02: settled access card shows per-item states and offers Request again only when reopenable; legacy card cannot be approved', async () => {
  const { ConfigProposalCard, harness } = api()
  const bot = { id: 'b1', name: 'Worker' }
  const calls = []
  const actions = {
    configProposalAnswer: async (...args) => { calls.push(args); return { ok: true } },
    configProposalReopen: async (...args) => { calls.push(['reopen', ...args]); return { ok: true } },
  }
  const settled = {
    id: 'p10', botId: 'b1', kind: 'access', status: 'partially_approved', version: 4, canReopen: true,
    accessItems: [
      { id: 'ai_1', capability: 'fuga:query_issues', label: 'Query issues', kind: 'business', state: 'approved' },
      { id: 'ai_2', capability: 'dsh:tool:bash', label: 'Run commands', kind: 'tool', state: 'rejected' },
    ],
    changes: [], createdAt: 1,
  }
  let tree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: settled, roster: { byId: { b1: bot } }, actions }))
  tree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: settled, roster: { byId: { b1: bot } }, actions }))
  assert.match(textOf(tree), /Partially approved/)
  // The settled card is collapsed; expand it to read per-item states.
  const head = findAll(tree, n => n.props?.role === 'button' && Object.hasOwn(n.props ?? {}, 'aria-expanded'))[0]
  assert.ok(head, 'settled card has an expandable head')
  head.props.onClick()
  tree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: settled, roster: { byId: { b1: bot } }, actions }))
  assert.match(textOf(tree), /Approved/)
  assert.match(textOf(tree), /Rejected/)
  const reopen = buttonByText(tree, 'Request again')
  assert.ok(reopen, 'request-again: ' + findAll(tree, n => n.type === 'button').map(b => textOf(b)).join('|'))
  reopen.props.onClick()
  await flush()
  assert.deepEqual(calls, [['reopen', 'p10', 4]])

  // reopened:false is informational, not an error.
  const noopActions = { ...actions, configProposalReopen: async () => ({ proposal: settled, reopened: false }) }
  let noopTree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: settled, roster: { byId: { b1: bot } }, actions: noopActions }))
  noopTree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: settled, roster: { byId: { b1: bot } }, actions: noopActions }))
  buttonByText(noopTree, 'Request again').props.onClick()
  await flush()
  noopTree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: settled, roster: { byId: { b1: bot } }, actions: noopActions }))
  assert.match(textOf(noopTree), /Nothing is left to ask for again/)
  assert.equal(findAll(noopTree, n => n.props?.role === 'alert').length, 0)

  const notReopenable = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: { ...settled, status: 'rejected', canReopen: false }, roster: { byId: { b1: bot } }, actions }))
  assert.equal(buttonByText(notReopenable, 'Request again'), undefined)

  const purePermission = {
    id: 'p11', botId: 'b1', kind: 'legacy', status: 'pending', version: 1, reason: 'permission change',
    changes: [{ key: 'permission', before: 'read-only', after: 'workspace-write' }], createdAt: 1,
  }
  const permTree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: purePermission, roster: { byId: { b1: bot } }, actions }))
  const permApprove = buttonByText(permTree, 'Approve & Apply')
  assert.ok(permApprove)
  assert.equal(Boolean(permApprove.props.disabled), false)

  const legacyDsh = {
    id: 'p12', botId: 'b1', kind: 'legacy', status: 'pending', version: 1, reason: 'old dshAccess request',
    changes: [{ key: 'dshAccess', before: { mode: 'restrict' }, after: { mode: 'inherit' } }], createdAt: 1,
  }
  const legacyTree = harness.render(harness.React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: legacyDsh, roster: { byId: { b1: bot } }, actions }))
  assert.match(textOf(legacyTree), /cannot be approved/)
  const legacyApprove = buttonByText(legacyTree, 'Approve & Apply')
  assert.ok(legacyApprove)
  assert.equal(legacyApprove.props.disabled, true)
  const legacyReject = buttonByText(legacyTree, 'Reject')
  legacyReject.props.onClick()
  await flush()
  assert.deepEqual(calls.at(-1), ['p12', false])
})

test('partially_approved access card with pending items stays interactive and ExtensionReview handles read-only summary + missing-row revoke', async () => {
  const { ConfigProposalCard, TeamCapabilityPicker, harness, React } = api()
  const bot = { id: 'b1', name: 'Worker' }
  const calls = []
  const card = {
    id: 'p-partial', botId: 'b1', kind: 'access', status: 'partially_approved', version: 2, revision: 1,
    accessItems: [
      { id: 'ai_done', capability: 'dsh:tool:a', label: 'A', kind: 'tool', state: 'approved' },
      { id: 'ai_wait', capability: 'dsh:tool:b', label: 'B', kind: 'tool', state: 'pending', source: 'host', scope: 'team' },
    ],
    createdAt: 1,
  }
  const actions = {
    configProposalAnswer: async (...args) => { calls.push(args); return { ok: true } },
    configProposalReopen: async () => ({ ok: true }),
  }
  const renderCard = () => harness.render(React.createElement(ConfigProposalCard, { sessionId: 'b1', bot, proposal: card, roster: { byId: { b1: bot }, readOnly: false }, actions, inline: true }))
  renderCard()
  const tree = renderCard()
  const approve = buttonByText(tree, 'Approve 1')
  assert.ok(approve, 'pending item on partially_approved card stays approvable')
  approve.props.onClick()
  await flush()
  assert.deepEqual(calls[0], ['p-partial', true, { version: 2, items: ['ai_wait'] }])

  const missingRow = { kind: 'skill', key: 'gone-skill', digest: 'b'.repeat(64), missing: true }
  const revoked = []
  const pickerActions = actionsWith({ rows: [] }, {
    listExtensionGrants: async botId => ({ botId, summary: { members: [missingRow], pending: [] } }),
    decideExtensionGrant: async (botId, item, approveFlag) => { revoked.push([botId, item.key, approveFlag]); return { botId, summary: { members: [], pending: [] } } },
  })
  const renderPickerRo = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster: { ...roster, readOnly: true }, actions: pickerActions }))
  renderPickerRo()
  await flush()
  const pickerTreeRo = renderPickerRo()
  assert.match(textOf(pickerTreeRo), /gone-skill/)
  assert.equal(buttonByText(pickerTreeRo, 'Revoke').props.disabled, true)

  const renderPicker = () => harness.render(React.createElement(TeamCapabilityPicker, { bot: roster.bots[0], roster: { ...roster, readOnly: false }, actions: pickerActions }))
  renderPicker()
  await flush()
  const pickerTree = renderPicker()
  buttonByText(pickerTree, 'Revoke').props.onClick()
  await flush()
  assert.deepEqual(revoked, [['b1', 'gone-skill', false]])
})
