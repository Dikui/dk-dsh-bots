import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = join(__dirname, '..')

async function loadBundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: PLUGIN_DIR },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

function makeStatefulReact() {
  const slotsByPath = new Map()
  let active = null
  let pendingEffects = []
  const slot = () => {
    const idx = active.cursor++
    return { map: active.slots, idx }
  }
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      setState(update) { Object.assign(this.state, typeof update === 'function' ? update(this.state, this.props) : update) }
    },
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
      return { type, props: props ?? {}, children: flat }
    },
    useState(init) {
      const { map, idx } = slot()
      if (!map.has(idx)) map.set(idx, typeof init === 'function' ? init() : init)
      const set = (next) => { map.set(idx, typeof next === 'function' ? next(map.get(idx)) : next) }
      return [map.get(idx), set]
    },
    useRef(init) {
      const { map, idx } = slot()
      if (!map.has(idx)) map.set(idx, { current: init })
      return map.get(idx)
    },
    useMemo(fn, deps) {
      const { map, idx } = slot()
      const prev = map.get(idx)
      if (!prev || !deps || !prev.deps || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))) {
        map.set(idx, { deps: deps ?? [], value: fn() })
      }
      return map.get(idx).value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const { map, idx } = slot()
      const prev = map.get(idx)
      const changed = !prev || !deps || !prev.deps || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))
      if (changed) {
        const record = { deps, cleanup: prev?.cleanup }
        map.set(idx, record)
        pendingEffects.push({ record, fn })
      }
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useId() { const { idx } = slot(); return `:r${idx}:` },
    useSyncExternalStore(_sub, snap) { return snap() },
    createContext(defaultValue) {
      const ctx = {
        _value: defaultValue,
        Provider: ({ value, children }) => React.createElement(React.Fragment, null, ...(Array.isArray(children) ? children : [children])),
      }
      return ctx
    },
    useContext(ctx) { return ctx?._value },
    memo(fn) { return fn },
    forwardRef(fn) { return (props, ref) => fn(props, ref) },
  }
  React.default = React
  const expand = (node, path = '0') => {
    if (Array.isArray(node)) return node.map((item, i) => expand(item, `${path}.${i}`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      if (node.type.prototype?.render) {
        const inst = new node.type({ ...node.props, children: node.children })
        return expand(inst.render(), key)
      }
      let slots = slotsByPath.get(key)
      if (!slots) { slots = new Map(); slotsByPath.set(key, slots) }
      const prev = active
      active = { slots, cursor: 0 }
      let out
      try { out = node.type({ ...node.props, children: node.children }) } finally { active = prev }
      return expand(out, key)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => expand(child, `${path}.${i}`)) }
  }
  const render = (el) => {
    pendingEffects = []
    const tree = expand(el, 'root')
    const queue = pendingEffects
    pendingEffects = []
    for (const item of queue) {
      item.record.cleanup?.()
      item.record.cleanup = item.fn()
    }
    return tree
  }
  const flush = async (el) => {
    for (let i = 0; i < 6; i += 1) {
      render(el)
      await new Promise(resolve => setImmediate(resolve))
    }
    return render(el)
  }
  const unmount = () => {
    for (const slots of slotsByPath.values()) {
      for (const record of slots.values()) {
        if (record && typeof record.cleanup === 'function') {
          try { record.cleanup() } catch {}
          record.cleanup = undefined
        }
      }
    }
    slotsByPath.clear()
  }
  return { React, render, flush, unmount }
}

function evalBundle(code, React) {
  const mod = { exports: {} }
  const ReactDOM = { createPortal: (node) => node }
  const uiPrimitives = new Proxy({}, {
    get: (_target, prop) => (props, ...children) => React.createElement(String(prop), props, ...children),
  })
  const req = (id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return uiPrimitives
    throw new Error(`Unexpected require: ${id}`)
  }
  const fn = new Function('require', 'module', 'exports', code)
  fn(req, mod, mod.exports)
  return mod.exports
}

function findAll(node, pred, out = []) {
  if (!node) return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children ?? []).map(textOf).join('')
  return ''
}

function withDom(fn) {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevMO = globalThis.MutationObserver
  const prevRAF = globalThis.requestAnimationFrame
  const prevCAF = globalThis.cancelAnimationFrame
  globalThis.MutationObserver = class MutationObserver {
    observe() {}
    disconnect() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    confirm: () => true,
  }
  globalThis.document = {
    activeElement: null,
    body: { dataset: {}, style: { getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} } },
    documentElement: { hasAttribute: () => false },
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  const restore = () => {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
    if (prevMO === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = prevMO
    if (prevRAF === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRAF
    if (prevCAF === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = prevCAF
  }
  try {
    const out = fn()
    if (out && typeof out.then === 'function') return out.finally(restore)
    restore()
    return out
  } catch (error) {
    restore()
    throw error
  }
}

test('display-vs-auth routing: external sub-Bot approvals project to rootBotId without mutating botId or approval.id', async () => {
  const code = await loadBundle(`
    export { approvalDisplayBotId, foregroundApprovalsOf, matchCallApprovals } from './src/client/approval-match.js'
    export { probeApproval } from './src/client/request-registry.js'
    export { waitsOf } from './src/client/inbox-summary.js'
    export { useBotApprovals } from './src/client/mark.js'
    export { HeaderPill } from './src/client/header.js'
    export { InboxPane, itemDisplayBotId } from './src/client/inbox.js'
    export { ApprovalIslandPod } from './src/client/member-status.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)

  const extApproval = Object.freeze({
    id: 'apv_sub_42',
    botId: 'sub_reviewer',
    sessionId: 'ses_ext_sub_1',
    callId: 'call_0',
    tool: 'bash',
    detail: { code: 'ls -la' },
    answerable: true,
    at: 1000,
    externalContext: Object.freeze({
      runId: 'run_1',
      rootWorkId: 'w_ext_run_1',
      rootBotId: 'root_researcher',
      callerName: 'Alice',
      threadId: 'thr_1',
      threadKey: 'default',
      isSubDelegation: true,
      subBotName: 'Code Reviewer',
    }),
  })

  assert.equal(mod.approvalDisplayBotId(extApproval), 'root_researcher')
  assert.equal(extApproval.botId, 'sub_reviewer')
  assert.equal(extApproval.id, 'apv_sub_42')

  const fgRoot = mod.foregroundApprovalsOf([extApproval], 'root_researcher')
  const fgSub = mod.foregroundApprovalsOf([extApproval], 'sub_reviewer')
  assert.equal(fgRoot.length, 1)
  assert.equal(fgRoot[0].botId, 'sub_reviewer')
  assert.equal(fgRoot[0].id, 'apv_sub_42')
  assert.equal(fgSub.length, 0)

  // Inline tool-call matching stays strictly scoped to executing botId & sessionId.
  assert.equal(mod.matchCallApprovals([extApproval], { sessionId: 'ses_root_dm', botId: 'root_researcher', callId: 'call_0' }).length, 0)
  assert.equal(mod.matchCallApprovals([extApproval], { sessionId: 'ses_ext_sub_1', botId: 'sub_reviewer', callId: 'call_0' }).length, 1)

  // request-registry probeApproval routes to rootBotId.
  assert.equal(mod.probeApproval({ approvals: [extApproval] }, 'root_researcher', 'ses_root_dm'), true)
  assert.equal(mod.probeApproval({ approvals: [extApproval] }, 'sub_reviewer', 'ses_sub_dm'), false)

  // mark.js useBotApprovals routes to rootBotId.
  const useWork = selector => selector({ approvals: [extApproval] })
  const useComputer = selector => selector({ asks: {} })
  function MarkProbe({ id }) {
    const res = mod.useBotApprovals(id, useWork, useComputer)
    return React.createElement('div', { 'data-fg': String(res.fgApproval), 'data-bg': String(res.bgApproval) })
  }
  assert.equal(render(React.createElement(MarkProbe, { id: 'root_researcher' })).props['data-fg'], 'true')
  assert.equal(render(React.createElement(MarkProbe, { id: 'sub_reviewer' })).props['data-fg'], 'false')

  // inbox-summary waitsOf routes external sub-Bot items to rootBotId.
  const roster = {
    bots: [
      { id: 'root_researcher', name: 'Researcher', sessionId: 'ses_root_dm', externalAccess: true },
      { id: 'sub_reviewer', name: 'Code Reviewer', sessionId: 'ses_sub_dm' },
    ],
    byId: {
      root_researcher: { id: 'root_researcher', name: 'Researcher', sessionId: 'ses_root_dm', externalAccess: true },
      ses_root_dm: { id: 'root_researcher', name: 'Researcher', sessionId: 'ses_root_dm', externalAccess: true },
      sub_reviewer: { id: 'sub_reviewer', name: 'Code Reviewer', sessionId: 'ses_sub_dm' },
      ses_sub_dm: { id: 'sub_reviewer', name: 'Code Reviewer', sessionId: 'ses_sub_dm' },
    },
    rooms: [],
    roomsById: {},
    inbox: {
      count: 1,
      items: [
        { id: 'i1', kind: 'approval', group: 'decide', botId: 'sub_reviewer', ref: 'apv_sub_42', at: 1000, externalContext: extApproval.externalContext },
        { id: 'i2', kind: 'approval', group: 'decide', botId: 'root_researcher', ref: 'apv_sub_42', at: 1000, externalContext: extApproval.externalContext },
      ],
    },
  }
  assert.equal(mod.waitsOf(roster, { botId: 'root_researcher' }).blocking?.ref, 'apv_sub_42')
  assert.equal(mod.waitsOf(roster, { botId: 'sub_reviewer' }).any, false)
  assert.equal(mod.itemDisplayBotId(roster.inbox.items[0], [extApproval]), 'root_researcher')

  await withDom(async () => {
    // header.js projects to root Bot, dedups duplicate entry.id, and desktop tailApv.callId does not suppress external call_0.
    const headerTree = render(React.createElement(mod.HeaderPill, {
      sessionId: 'ses_root_dm',
      roster,
      dockOwnsForegroundApprovals: true,
      useRoster: selector => selector(roster),
      useTurnClock: selector => selector({}),
      useLive: selector => selector({}),
      useCards: selector => selector({}),
      useConversationViews: selector => selector([]),
      useStore: selector => selector({}),
      useSessions: selector => selector({ byId: {}, projectionsBySession: {} }),
      useSessionStatus: selector => selector(new Map([['ses_root_dm', { pendingInteraction: { kind: 'approval', id: 'apv_local_99', callId: 'call_0', tool: 'bash' } }]])),
      useActivity: selector => selector({}),
      useUi: selector => selector({ approvalOpen: 'root_researcher' }),
      useWork: selector => selector({ approvals: [extApproval, { ...extApproval }], rooms: {}, bots: {} }),
      useBrowserHolds: selector => selector({}),
      useComputer: selector => selector({ asks: {}, holds: {} }),
      actions: { beginVisit: () => {}, endVisit: () => {}, toggleApproval: () => {}, answerApproval: () => {}, clearLive: () => {}, noteLive: () => {} },
    }))
    const pods = findAll(headerTree, node => node.props?.['data-approval-card'] !== undefined)
    assert.equal(pods.length, 1, 'duplicate approval entry.id must render only once in header')
    assert.ok(textOf(pods[0]).includes('Code Reviewer'), 'header approval card must show subBotName')

    // Inbox dedups by item.ref, filters under root Bot pill, and answers with exact original approval.id.
    const answered = []
    const inboxTree = render(React.createElement(mod.InboxPane, {
      paneLeft: 0,
      roster,
      actions: {
        closeInbox: () => {},
        openSession: () => {},
        answerApproval: (id, choice) => { answered.push([id, choice]); return Promise.resolve() },
      },
      useWork: selector => selector({ approvals: [extApproval] }),
      useComputer: selector => selector({ asks: {}, holds: {} }),
      useSessionStatus: selector => selector(new Map()),
      useBrowserHolds: selector => selector({}),
    }))
    const approvalCards = findAll(inboxTree, node => node.props?.['data-approval-card'] !== undefined)
    assert.equal(approvalCards.length, 1, 'duplicate inbox items referencing the same approval must dedup to 1 card')
    const allowBtn = findAll(approvalCards[0], node => node.type === 'button' && textOf(node).includes('Allow once'))[0]
    assert.ok(allowBtn)
    allowBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(answered, [['apv_sub_42', 'allow']])
    unmount()
  })
})

test('external origin badge renders callerName, threadKey, and subBotName on ToolApprovalCard and ConfigProposalCard', async (t) => {
  const code = await loadBundle(`
    export { ToolApprovalCard, ExternalOriginBadge, externalOriginInfo } from './src/client/approval-card.js'
    export { ConfigProposalCard, ConfigProposalTail } from './src/client/config-proposal-card.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)

  const extCtx = {
    runId: 'run_7',
    rootWorkId: 'w_ext_run_7',
    rootBotId: 'root_1',
    callerName: 'Alice',
    threadId: 'thr_7',
    threadKey: 'review-pr',
    isSubDelegation: true,
    subBotName: 'Security Auditor',
  }
  const roster = { byId: { root_1: { id: 'root_1', name: 'Researcher' }, sub_1: { id: 'sub_1', name: 'Security Auditor' } } }
  const cardTree = render(React.createElement(mod.ToolApprovalCard, {
    approval: { id: 'apv_7', botId: 'sub_1', tool: 'bash', detail: { code: 'npm audit' }, externalContext: extCtx },
    botName: 'Researcher',
    roster,
    actions: { answerApproval: () => {} },
  }))
  const cardText = textOf(cardTree)
  assert.ok(cardText.includes('External'))
  assert.ok(cardText.includes('Alice'))
  assert.ok(cardText.includes('review-pr'))
  assert.ok(cardText.includes('Security Auditor'))
  assert.ok(cardText.includes('not the root Bot'))
  assert.ok(cardText.includes('Allow Security Auditor to run this command?'), 'card title must name executing sub-Bot, not root Bot')

  const propTree = render(React.createElement(mod.ConfigProposalCard, {
    sessionId: 'ses_root',
    bot: roster.byId.root_1,
    roster,
    proposal: {
      id: 'cfg_1',
      botId: 'sub_1',
      status: 'pending',
      reason: 'Need read access',
      changes: [{ key: 'permission', before: 'restricted', after: 'workspace' }],
      externalContext: extCtx,
    },
    actions: { configProposalAnswer: () => Promise.resolve() },
  }))
  const propText = textOf(propTree)
  assert.ok(propText.includes('External'))
  assert.ok(propText.includes('Alice'))
  assert.ok(propText.includes('review-pr'))
  assert.ok(propText.includes('Security Auditor'))
  assert.ok(propText.includes('not the root Bot'))
  assert.ok(propText.includes('Config change requested for Security Auditor'))

  // ConfigProposalTail projects external proposal by rootBotId.
  const tailTree = render(React.createElement(mod.ConfigProposalTail, {
    ctx: {
      sessionId: 'ses_root',
      actions: { configProposalAnswer: () => Promise.resolve() },
      use: {
        roster: sel => sel({
          ...roster,
          byId: { ...roster.byId, ses_root: { id: 'root_1', name: 'Researcher', sessionId: 'ses_root' } },
          configProposals: {
            sub_1: [{ id: 'cfg_2', botId: 'sub_1', status: 'pending', changes: [], externalContext: extCtx }],
          },
        }),
        cards: sel => sel({}),
        heldCards: sel => sel({}),
      },
    },
  }))
  assert.ok(textOf(tailTree).includes('Security Auditor'))
})

test('Main Bot <-> externalAccess exclusion in createPayload, CreateBot, BotSettingsForm, and External badge', async (t) => {
  const code = await loadBundle(`
    export { createPayload } from './src/client/bot-draft.js'
    export { CreateBot } from './src/client/create-bot.js'
    export { BotSettingsForm } from './src/client/bot-settings.js'
    export { TeamSidebar } from './src/client/sidebar.js'
    export { SettingsDialog } from './src/client/settings.js'
  `)
  const { React, render, flush, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)

  const look = { shape: 'star', color: 'blue' }
  assert.equal('externalAccess' in mod.createPayload({ name: 'A', look, model: 'cloud/m' }), false)
  assert.equal(mod.createPayload({ name: 'A', look, model: 'cloud/m', externalAccess: true }).externalAccess, true)
  assert.equal('externalAccess' in mod.createPayload({ name: 'A', look, model: 'cloud/m', main: true, externalAccess: true }), false)

  // CreateBot: turning externalAccess ON then Main Bot ON forces externalAccess OFF and disables it.
  const createdPayloads = []
  const baseRoster = {
    revision: 1,
    mainBotId: 'm1',
    mainBotIds: ['m1'],
    bots: [
      { id: 'm1', name: 'Boss', sessionId: 'ses_m1', externalAccess: false },
      { id: 'b1', name: 'Helper', sessionId: 'ses_b1', externalAccess: true },
    ],
    byId: {
      m1: { id: 'm1', name: 'Boss', sessionId: 'ses_m1', externalAccess: false },
      ses_m1: { id: 'm1', name: 'Boss', sessionId: 'ses_m1', externalAccess: false },
      b1: { id: 'b1', name: 'Helper', sessionId: 'ses_b1', externalAccess: true },
      ses_b1: { id: 'b1', name: 'Helper', sessionId: 'ses_b1', externalAccess: true },
    },
    rooms: [],
    roomsById: {},
    models: [{ ref: 'cloud/m', name: 'M', provider: 'cloud' }],
    defaultModel: 'cloud/m',
    prefs: {},
    exchangeTurns: {},
    capabilities: [],
    templates: [],
    sections: [],
    inbox: { count: 0, items: [] },
    memory: false,
  }
  const createEl = React.createElement(mod.CreateBot, {
    roster: baseRoster,
    inline: true,
    onBack: () => {},
    onCreated: () => {},
    actions: {
      createBot: async (payload) => { createdPayloads.push(payload); return { id: 'b2', ...payload } },
      listTeamCapabilities: async () => ({ legacy: false, ready: true, rows: [] }),
    },
  })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    confirm: () => true,
  }
  globalThis.document = {
    activeElement: null,
    body: { dataset: {}, style: { getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} } },
    documentElement: { hasAttribute: () => false },
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }
  try {
    let tree = await flush(createEl)
    const getSwitch = (t, label) => findAll(t, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === label)[0]
    const extSw = getSwitch(tree, 'Allow external access (parallel sessions)')
    assert.ok(extSw)
    assert.equal(extSw.props['aria-checked'], false)
    assert.equal(extSw.props.disabled, false)
    extSw.props.onClick()
    tree = render(createEl)
    assert.equal(getSwitch(tree, 'Allow external access (parallel sessions)').props['aria-checked'], true)
    getSwitch(tree, 'Main Bot').props.onClick()
    tree = render(createEl)
    const extAfterMain = getSwitch(tree, 'Allow external access (parallel sessions)')
    assert.equal(extAfterMain.props['aria-checked'], false)
    assert.equal(extAfterMain.props.disabled, true)
    // Flip Main off, turn external back on, and create.
    getSwitch(tree, 'Main Bot').props.onClick()
    tree = render(createEl)
    getSwitch(tree, 'Allow external access (parallel sessions)').props.onClick()
    tree = render(createEl)
    const goBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Create')[0]
    goBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(createdPayloads.length, 1)
    assert.equal(createdPayloads[0].externalAccess, true)
    assert.equal(createdPayloads[0].main, undefined)

    // BotSettingsForm: Main Bot disables switch; ordinary external Bot shows unavailable hint + External Access shortcut.
    const mainSettings = render(React.createElement(mod.BotSettingsForm, {
      bot: baseRoster.bots[0],
      roster: baseRoster,
      actions: { updateBot: async () => true, openSettings: () => {} },
      run: p => p,
    }))
    assert.equal(getSwitch(mainSettings, 'Allow external access (parallel sessions)').props.disabled, true)
    assert.ok(textOf(mainSettings).includes('Main Bots cannot be exposed externally.'))

    const openedSettings = []
    const extSettingsEl = React.createElement(mod.BotSettingsForm, {
      bot: baseRoster.bots[1],
      roster: baseRoster,
      actions: {
        updateBot: async () => true,
        openSettings: (...args) => openedSettings.push(args),
        edgeAdminStatus: async () => ({ available: false, reason: 'addon-missing' }),
      },
      run: p => p,
    })
    const extSettings = await flush(extSettingsEl)
    assert.equal(getSwitch(extSettings, 'Allow external access (parallel sessions)').props.disabled, false)
    assert.equal(getSwitch(extSettings, 'Allow external access (parallel sessions)').props['aria-checked'], true)
    assert.ok(textOf(extSettings).includes('not installed or not running'))
    const manageLink = findAll(extSettings, n => n.type === 'button' && textOf(n).includes('Manage external access'))[0]
    assert.ok(manageLink)
    manageLink.props.onClick()
    assert.deepEqual(openedSettings, [['external-access']])

    // A failed grant write must not change the checked state.
    const grantEl = React.createElement(mod.BotSettingsForm, {
      bot: baseRoster.bots[1], roster: baseRoster, run: p => p,
      actions: {
        edgeAdminStatus: async () => ({ available: true }),
        edgeAdminUsersList: async () => [{ id: 'alice' }],
        edgeAdminGrantsList: async () => [{ botId: 'b1', userId: 'alice' }],
        edgeAdminGrantSet: async () => ({ available: false, reason: 'ELOCKLOST' }),
      },
    })
    const grantBox = tree => findAll(findAll(tree, n => n.props?.['data-external-grants'] !== undefined)[0], n => n.props?.type === 'checkbox')[0]
    const before = grantBox(await flush(grantEl))
    assert.equal(before.props.checked, true)
    before.props.onChange({ target: { checked: false } })
    const after = await flush(grantEl)
    assert.equal(grantBox(after).props.checked, true)
    assert.match(textOf(after), /write lease was lost/)

    // Settings -> Bots page shows External badge only on ordinary external Bot.
    const botsTree = render(React.createElement(mod.SettingsDialog, {
      page: 'bots',
      roster: baseRoster,
      actions: { openSettings: () => {}, closeSettings: () => {} },
    }))
    const badges = findAll(botsTree, n => n.props?.['data-external-badge'] !== undefined)
    assert.equal(badges.length, 1)
    assert.equal(textOf(badges[0]), 'External')
  } finally {
    unmount()
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})

test('ExternalAccessPage: unavailable state, HTTPS validation, one-time token modal, eligible grants, connect info & cancel', async (t) => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevCreateObjectURL = globalThis.URL?.createObjectURL
  const prevRevokeObjectURL = globalThis.URL?.revokeObjectURL
  const copiedTexts = []
  const downloadedFiles = []
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => { copiedTexts.push(txt) },
      },
    },
  })
  globalThis.URL.createObjectURL = (blob) => {
    blob.text().then(text => downloadedFiles.push({ text })).catch(() => {})
    return 'blob:mock-skill'
  }
  globalThis.URL.revokeObjectURL = () => {}
  globalThis.document = {
    activeElement: null,
    body: {
      dataset: {},
      style: { getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} },
      appendChild: () => {},
    },
    documentElement: { hasAttribute: () => false },
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    createElement: (tag) => {
      if (tag === 'a') {
        const el = { href: '', download: '', click() { this.clicked = true; el._record?.() }, remove() {} }
        el._record = () => { downloadedFiles.push({ filename: el.download, href: el.href }) }
        return el
      }
      return { style: {}, appendChild: () => {}, remove: () => {} }
    },
  }
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
    if (prevNavigatorDesc === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc)
    if (prevCreateObjectURL === undefined) delete globalThis.URL.createObjectURL
    else globalThis.URL.createObjectURL = prevCreateObjectURL
    if (prevRevokeObjectURL === undefined) delete globalThis.URL.revokeObjectURL
    else globalThis.URL.revokeObjectURL = prevRevokeObjectURL
  })
  const code = await loadBundle(`
    export { ExternalAccessPage, validatePublicBaseUrl, eligibleExternalBots, formatConnectTemplates } from './src/client/external-access-page.js'
    export { SETTINGS_PANEL_IDS, teamActions } from './src/client/team-core/actions.js'
  `)
  const { React, render, flush, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)

  assert.equal(mod.SETTINGS_PANEL_IDS.has('external-access'), true)

  // Verify HTTPS URL validation.
  assert.deepEqual(mod.validatePublicBaseUrl(''), { ok: true, value: '' })
  assert.deepEqual(mod.validatePublicBaseUrl('https://bot.example.com/'), { ok: true, value: 'https://bot.example.com' })
  assert.equal(mod.validatePublicBaseUrl('http://bot.example.com').ok, false)
  assert.equal(mod.validatePublicBaseUrl('https://user:pass@bot.example.com').ok, false)
  assert.equal(mod.validatePublicBaseUrl('https://bot.example.com?x=1').ok, false)
  assert.equal(mod.validatePublicBaseUrl('not-a-url').ok, false)

  // Verify eligibleExternalBots excludes Main Bots and externalAccess=false Bots.
  const roster = {
    mainBotId: 'm1',
    mainBotIds: ['m1'],
    bots: [
      { id: 'm1', name: 'Boss', externalAccess: true },
      { id: 'b_off', name: 'Private Bot', externalAccess: false },
      { id: 'b_on', name: 'Researcher', externalAccess: true, role: 'Research' },
    ],
    byId: { m1: { id: 'm1', name: 'Boss' }, b_off: { id: 'b_off', name: 'Private Bot' }, b_on: { id: 'b_on', name: 'Researcher' } },
  }
  assert.deepEqual(mod.eligibleExternalBots(roster).map(b => b.id), ['b_on'])

  // Verify connect templates use placeholder token (never raw plaintext) and cover zh & en.
  const tpls = mod.formatConnectTemplates({ publicBaseUrl: 'https://bot.example.com' }, { lang: 'en' })
  assert.deepEqual(tpls.map(t => t.id), ['ai-prompt', 'ai-skill', 'claude-code', 'codex', 'dsh', 'mcp-remote'])
  for (const tpl of tpls) assert.equal(tpl.text.includes('dke_live_'), false)
  assert.match(tpls[0].text, /https:\/\/bot\.example\.com\/mcp/)
  assert.match(tpls[0].text, /\/oauth\/device/)
  assert.equal(tpls[2].text, 'claude mcp add --transport http dk-bots https://bot.example.com/mcp')
  assert.match(tpls[1].text, /^---\nname: dk-bots/m)
  const zhTpls = mod.formatConnectTemplates({ publicBaseUrl: 'https://bot.example.com' }, { lang: 'zh' })
  assert.match(zhTpls[0].text, /请帮我接入一个远程 Bot 服务/)
  assert.match(zhTpls[0].text, /\/oauth\/device/)
  assert.match(zhTpls[0].text, /<YOUR_DKE_LIVE_TOKEN>/)
  assert.match(zhTpls[1].text, /DK Bots 远程协作技能/)
  assert.equal(zhTpls[0].text.includes('dke_live_'), false)
  assert.equal(zhTpls[1].text.includes('dke_live_'), false)

  // Unavailable addon state (including host-emitted edge-gateway-unavailable).
  for (const reason of ['addon-missing', 'edge-gateway-unavailable']) {
    const unavailTree = await flush(React.createElement(mod.ExternalAccessPage, {
      roster,
      actions: { edgeAdminStatus: async () => ({ available: false, reason }) },
      run: p => p,
    }))
    assert.ok(findAll(unavailTree, n => n.props?.['data-external-unavailable'] !== undefined).length === 1)
    assert.ok(textOf(unavailTree).includes('not installed'), `expected friendly hint for ${reason}`)
  }

  for (const [code, hint] of [['HTTP_401', 'Sign in again'], ['HTTP_403', 'request origin']]) {
    const denied = await flush(React.createElement(mod.ExternalAccessPage, {
      roster, actions: { edgeAdminStatus: async () => { throw Object.assign(new Error(code), { code }) } },
    }))
    assert.ok(textOf(denied).includes(hint))
    assert.ok(!textOf(denied).includes(code))
  }

  // Full interactive available state.
  const calls = []
  let users = [{ id: 'alice', name: 'Alice', enabled: true, rateLimitPerMin: 30, dailyQuota: 200, maxConcurrentRuns: 4 }]
  let tokens = [{ id: 'tok_old', userId: 'alice', tokenPrefix: 'dke_live_old', label: 'old-laptop', revokedAt: null }]
  let grants = []
  let threads = [
    {
      threadId: 'thr_99',
      threadKey: 'default',
      userId: 'alice',
      userName: 'Alice',
      botId: 'b_on',
      activeRun: { runId: 'run_99', rootWorkId: 'w_ext_run_99', status: 'waiting_approval' },
    },
  ]
  let accessRequests = [
    {
      requestId: 'req_pending_1',
      applicantName: 'Charlie',
      clientName: 'Claude Code',
      clientIp: '203.0.113.7',
      note: 'Need research access',
      status: 'pending',
    },
    {
      requestId: 'req_pending_2',
      applicantName: 'Mallory',
      clientName: 'Unknown Client',
      clientIp: '198.51.100.9',
      status: 'pending',
    },
  ]
  const actions = {
    openSettings: () => {},
    edgeAdminStatus: async () => ({ available: true, writable: true, port: 17900, writeLease: { access: 'locked' }, publicBaseUrl: 'https://bot.example.com', accessPasscode: 'TEAM42' }),
    edgeAdminConfigUpdate: async (p) => { calls.push(['config', p]); return { ok: true } },
    edgeAdminUsersList: async () => users,
    edgeAdminUserSave: async (p) => { calls.push(['user-save', p]); return { ok: true } },
    edgeAdminUserToggle: async (p) => { calls.push(['user-toggle', p]); return { ok: true } },
    edgeAdminTokensList: async () => tokens,
    edgeAdminTokenCreate: async (p) => {
      calls.push(['token-create', p])
      tokens = [...tokens, { id: 'tok_new', userId: 'alice', tokenPrefix: 'dke_live_new', label: p.label ?? '', revokedAt: null }]
      return { id: 'tok_new', token: 'dke_live_SECRET_ONCE_XYZ', tokenPrefix: 'dke_live_new' }
    },
    edgeAdminTokenRevoke: async (p) => { calls.push(['token-revoke', p]); return { ok: true } },
    edgeAdminGrantsList: async () => grants,
    edgeAdminGrantSet: async (p) => {
      calls.push(['grant-set', p])
      grants = p.granted ? [{ userId: p.userId, botId: p.botId }] : []
      return { ok: true }
    },
    edgeAdminConnectInfo: async (p) => {
      calls.push(['connect-info', p])
      return {
        publicBaseUrl: p.publicBaseUrl ?? 'https://bot.example.com',
        canSignShortcut: true,
        ...(p.buildShortcut ? { shortcut: { filename: '导入DKBot.shortcut', signed: true, actionCount: 77, base64: 'QUVBMQ==' } } : {}),
      }
    },
    edgeAdminThreadsList: async () => threads,
    edgeAdminRunCancel: async (p) => {
      calls.push(['run-cancel', p])
      threads = [{ ...threads[0], activeRun: { ...threads[0].activeRun, status: 'stopping' } }]
      return { ok: true }
    },
    edgeAdminAccessRequestsList: async () => ({ requests: accessRequests }),
    edgeAdminAccessRequestApprove: async (p) => {
      calls.push(['request-approve', p])
      accessRequests = accessRequests.map(r => (r.requestId === p.requestId ? { ...r, status: 'approved' } : r))
      return { ok: true }
    },
    edgeAdminAccessRequestDeny: async (p) => {
      calls.push(['request-deny', p])
      accessRequests = accessRequests.map(r => (r.requestId === p.requestId ? { ...r, status: 'denied' } : r))
      return { ok: true }
    },
  }

  const pageEl = React.createElement(mod.ExternalAccessPage, { roster, actions, run: p => p })
  let tree = await flush(pageEl)

  // Only b_on appears in Bot grants.
  const grantRows = findAll(tree, n => n.props?.['data-grant-bot'] !== undefined)
  assert.deepEqual(grantRows.map(n => n.props['data-grant-bot']), ['b_on'])

  // Reject non-HTTPS URL without calling config update.
  const urlInput = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Public HTTPS URL')[0]
  urlInput.props.onChange({ target: { value: 'http://insecure.example.com' } })
  tree = render(pageEl)
  const saveUrlBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  saveUrlBtn.props.onClick()
  tree = await flush(pageEl)
  assert.ok(findAll(tree, n => n.props?.['data-url-error'] !== undefined).length === 1)
  assert.equal(calls.some(([k]) => k === 'config'), false)

  // Restore valid HTTPS URL and save.
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Public HTTPS URL')[0].props.onChange({ target: { value: 'https://mcp.example.com/' } })
  tree = render(pageEl)
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k]) => k === 'config'), ['config', { publicBaseUrl: 'https://mcp.example.com' }])

  // A lease can disappear after opening Settings. Do not acknowledge a failed save.
  const update = actions.edgeAdminConfigUpdate
  actions.edgeAdminConfigUpdate = async () => ({ available: false, reason: 'ELOCKLOST' })
  const save = root => findAll(root, n => n.type === 'button' && textOf(n) === 'Save')[0]
  save(tree).props.onClick()
  tree = await flush(pageEl)
  assert.doesNotMatch(textOf(tree), /Public URL saved/)
  assert.match(textOf(tree), /write lease was lost/)
  assert.equal(save(tree).props.disabled, true)
  actions.edgeAdminConfigUpdate = update
  actions.edgeAdminStatus = async () => ({ available: true, writable: true, publicBaseUrl: 'https://mcp.example.com', accessPasscode: 'TEAM42' })
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Refresh')[0].props.onClick()
  tree = await flush(pageEl)
  assert.equal(save(tree).props.disabled, false)

  // Create one-time token -> plaintext shown in modal with warning + AI handoff actions, cleared after closing.
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Token label')[0].props.onChange({ target: { value: 'desk' } })
  tree = render(pageEl)
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Create token')[0].props.onClick()
  tree = await flush(pageEl)
  const modal = findAll(tree, n => n.props?.['data-token-modal'] !== undefined)[0]
  assert.ok(modal)
  assert.ok(textOf(modal).includes('dke_live_SECRET_ONCE_XYZ'))
  assert.ok(textOf(modal).includes('shown only once'))
  assert.ok(findAll(modal, n => n.props?.['data-token-handoff'] !== undefined).length === 1)

  // Click "Copy AI setup prompt" -> copies pre-filled prompt with current HTTPS URL and minted token.
  copiedTexts.length = 0
  findAll(modal, n => n.type === 'button' && textOf(n) === 'Copy AI setup prompt')[0].props.onClick()
  await flush(pageEl)
  assert.equal(copiedTexts.length, 1)
  assert.ok(copiedTexts[0].includes('https://mcp.example.com/mcp'))
  assert.ok(copiedTexts[0].includes('dke_live_SECRET_ONCE_XYZ'))

  // Click "Download SKILL.md" -> downloads token-free SKILL.md with current HTTPS URL.
  downloadedFiles.length = 0
  findAll(modal, n => n.type === 'button' && textOf(n) === 'Download SKILL.md')[0].props.onClick()
  await flush(pageEl)
  const downloadedAnchor = downloadedFiles.find(item => item.filename === 'SKILL.md')
  const downloadedBlob = downloadedFiles.find(item => typeof item.text === 'string')
  assert.ok(downloadedAnchor)
  assert.ok(downloadedBlob)
  assert.match(downloadedBlob.text, /^---\nname: dk-bots/m)
  assert.ok(downloadedBlob.text.includes('https://mcp.example.com/mcp'))
  assert.equal(downloadedBlob.text.includes('dke_live_'), false, 'SKILL.md must never contain credentials')

  findAll(modal, n => n.type === 'button' && textOf(n) === 'Done')[0].props.onClick()
  tree = await flush(pageEl)
  assert.equal(findAll(tree, n => n.props?.['data-token-modal'] !== undefined).length, 0)
  assert.equal(textOf(tree).includes('dke_live_SECRET_ONCE_XYZ'), false, 'plaintext token must not remain in page after modal closes')

  // Toggle Bot grant.
  const grantCheck = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Grant Researcher to alice')[0]
  grantCheck.props.onChange({ target: { checked: true } })
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k]) => k === 'grant-set'), ['grant-set', { userId: 'alice', botId: 'b_on', granted: true }])

  // Save member with 0 (unlimited) quotas preserved.
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Member ID')[0].props.onChange({ target: { value: 'bob' } })
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Display name')[0].props.onChange({ target: { value: 'Bob' } })
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Rate limit per minute')[0].props.onChange({ target: { value: '0' } })
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Daily quota')[0].props.onChange({ target: { value: '0' } })
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Max concurrent runs')[0].props.onChange({ target: { value: '0' } })
  tree = render(pageEl)
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Add member')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k]) => k === 'user-save'), ['user-save', {
    id: 'bob',
    name: 'Bob',
    rateLimitPerMin: 0,
    dailyQuota: 0,
    maxConcurrentRuns: 0,
  }])

  // Active thread status (from nested entry.activeRun) and Cancel button.
  assert.ok(textOf(tree).includes('Waiting approval'))
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Cancel')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k]) => k === 'run-cancel'), ['run-cancel', { runId: 'run_99', rootWorkId: 'w_ext_run_99' }])

  // Passcode row: Generate, Save, and Clear.
  const passBox = findAll(tree, n => n.props?.['data-access-passcode'] !== undefined)[0]
  assert.ok(passBox)
  assert.equal(findAll(passBox, n => n.type === 'input')[0].props.value, 'TEAM42')
  findAll(passBox, n => n.type === 'button' && textOf(n) === 'Generate')[0].props.onClick()
  tree = render(pageEl)
  const generatedCode = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Access passcode')[0].props.value
  assert.match(generatedCode, /^[A-Z0-9]{6}$/)
  findAll(findAll(tree, n => n.props?.['data-access-passcode'] !== undefined)[0], n => n.type === 'button' && textOf(n) === 'Save')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k, p]) => k === 'config' && 'accessPasscode' in p), ['config', { accessPasscode: generatedCode }])
  findAll(findAll(tree, n => n.props?.['data-access-passcode'] !== undefined)[0], n => n.type === 'button' && textOf(n) === 'Clear')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.filter(([k, p]) => k === 'config' && 'accessPasscode' in p).at(-1), ['config', { accessPasscode: null }])

  // Pending access requests: Approve and Deny.
  const req1 = findAll(tree, n => n.props?.['data-access-request'] === 'req_pending_1')[0]
  assert.ok(req1)
  assert.ok(textOf(req1).includes('Charlie'))
  assert.ok(textOf(req1).includes('Claude Code'))
  findAll(req1, n => n.type === 'button' && textOf(n) === 'Approve')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k]) => k === 'request-approve'), ['request-approve', { requestId: 'req_pending_1', botIds: ['b_on'] }])

  const req2 = findAll(tree, n => n.props?.['data-access-request'] === 'req_pending_2')[0]
  assert.ok(req2)
  findAll(req2, n => n.type === 'button' && textOf(n) === 'Deny')[0].props.onClick()
  tree = await flush(pageEl)
  assert.deepEqual(calls.find(([k]) => k === 'request-deny'), ['request-deny', { requestId: 'req_pending_2' }])
  assert.equal(findAll(tree, n => n.props?.['data-access-request'] !== undefined).length, 0)

  // Read-only mode disables Approve/Deny.
  unmount()
  accessRequests = [{ requestId: 'req_ro', applicantName: 'RO', clientName: 'Codex', status: 'pending' }]
  const roTree = await flush(React.createElement(mod.ExternalAccessPage, { roster: { ...roster, readOnly: true }, actions, run: p => p }))
  const roReq = findAll(roTree, n => n.props?.['data-access-request'] === 'req_ro')[0]
  assert.equal(findAll(roReq, n => n.type === 'button' && textOf(n) === 'Approve')[0].props.disabled, true)
  assert.equal(findAll(roReq, n => n.type === 'button' && textOf(n) === 'Deny')[0].props.disabled, true)

  // Auto-select existing member when applicantName matches an enabled member, and show PIN badges.
  unmount()
  users = [{ id: 'alice', name: 'Alice', enabled: true, hasPin: true, rateLimitPerMin: 30, dailyQuota: 200, maxConcurrentRuns: 4 }]
  accessRequests = [{ requestId: 'req_match', applicantName: 'Alice', clientName: 'Shortcut (iPhone)', status: 'pending', hasPendingPin: true }]
  calls.length = 0
  const matchEl = React.createElement(mod.ExternalAccessPage, { roster, actions, run: p => p })
  const matchTree = await flush(matchEl)
  assert.ok(textOf(matchTree).includes('PIN set'))
  const matchReq = findAll(matchTree, n => n.props?.['data-access-request'] === 'req_match')[0]
  assert.ok(textOf(matchReq).includes('PIN included'))
  findAll(matchReq, n => n.type === 'button' && textOf(n) === 'Approve')[0].props.onClick()
  await flush(matchEl)
  assert.deepEqual(calls.find(([k]) => k === 'request-approve'), ['request-approve', { requestId: 'req_match', botIds: ['b_on'], userId: 'alice' }])

  // Download iOS Shortcut button calls connect-info with buildShortcut: true and downloads 导入DKBot.shortcut.
  downloadedFiles.length = 0
  const shortcutBtn = findAll(matchTree, n => n.type === 'button' && n.props?.['data-download-shortcut'] !== undefined)[0]
  assert.ok(shortcutBtn)
  shortcutBtn.props.onClick()
  await flush(matchEl)
  assert.equal(calls.some(([k, p]) => k === 'connect-info' && p?.buildShortcut === true), true)
  assert.equal(downloadedFiles.some(item => item.filename === '导入DKBot.shortcut'), true)

  // Verify exact RPC endpoint names wired in teamActions.
  const rpcCalls = []
  const dummyStore = { getSnapshot: () => ({ bots: [], rooms: [], byId: {}, roomsById: {} }), set: () => {} }
  const ta = mod.teamActions({
    call: (ep, payload) => { rpcCalls.push([ep, payload]); return Promise.resolve({}) },
    after: p => p,
    partFor: id => id,
    roster: dummyStore,
    ui: dummyStore,
    live: dummyStore,
    cards: dummyStore,
    heldCards: dummyStore,
    turnClock: dummyStore,
  })
  await ta.edgeAdminStatus()
  await ta.edgeAdminConfigUpdate({ publicBaseUrl: 'https://bot.example.com' })
  await ta.edgeAdminUsersList()
  await ta.edgeAdminUserSave({ id: 'u1', name: 'U1' })
  await ta.edgeAdminUserToggle({ id: 'u1', enabled: false })
  await ta.edgeAdminTokensList({ userId: 'u1' })
  await ta.edgeAdminTokenCreate({ userId: 'u1', label: 'cli' })
  await ta.edgeAdminTokenRevoke({ tokenId: 't1' })
  await ta.edgeAdminGrantsList({ userId: 'u1', botId: 'b1' })
  await ta.edgeAdminGrantSet({ userId: 'u1', botId: 'b1', granted: true })
  await ta.edgeAdminConnectInfo({ userId: 'u1', publicBaseUrl: 'https://bot.example.com' })
  await ta.edgeAdminThreadsList({ userId: 'u1' })
  await ta.edgeAdminRunCancel({ runId: 'r1', rootWorkId: 'w1' })
  await ta.edgeAdminAccessRequestsList()
  await ta.edgeAdminAccessRequestApprove({ requestId: 'req_1', botIds: ['b1'] })
  await ta.edgeAdminAccessRequestDeny({ requestId: 'req_2', reason: 'no' })
  await ta.listExternalThreads({ botId: 'b1' })
  await ta.readExternalThreadMessages({ botId: 'b1', threadId: 'thr_1', limit: 50 })
  assert.deepEqual(rpcCalls.map(([ep]) => ep), [
    'edge-admin-status',
    'edge-admin-config-update',
    'edge-admin-users-list',
    'edge-admin-user-save',
    'edge-admin-user-toggle',
    'edge-admin-tokens-list',
    'edge-admin-token-create',
    'edge-admin-token-revoke',
    'edge-admin-grants-list',
    'edge-admin-grant-set',
    'edge-admin-connect-info',
    'edge-admin-threads-list',
    'edge-admin-run-cancel',
    'edge-admin-access-requests-list',
    'edge-admin-access-request-approve',
    'edge-admin-access-request-deny',
    'external-threads-list',
    'external-thread-messages',
  ])
})

test('ExternalThreadDialog and BotExternalThreadsSection view isolated external conversations read-only', async (t) => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.document = {
    activeElement: null,
    body: { nodeType: 1 },
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  })

  const code = await loadBundle(`
    export { ExternalAccessPage } from './src/client/external-access-page.js'
    export { BotExternalThreadsSection } from './src/client/external-threads-viewer.js'
  `)
  const { React, flush, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)

  const readCalls = []
  const roster = {
    mainBotId: 'm1',
    mainBotIds: ['m1'],
    bots: [
      { id: 'm1', name: 'Chief', externalAccess: false },
      { id: 'b_off', name: 'Internal', externalAccess: false },
      { id: 'b_ext', name: '资产入口', externalAccess: true, role: '资产导入' },
    ],
    byId: {
      m1: { id: 'm1', name: 'Chief' },
      b_off: { id: 'b_off', name: 'Internal' },
      b_ext: { id: 'b_ext', name: '资产入口' },
    },
  }
  const sampleThreads = [
    {
      threadId: 'thr_ext_1',
      threadKey: 'import-batch',
      userId: 'alice',
      userName: 'Alice',
      botId: 'b_ext',
      botName: '资产入口',
      updatedAt: 1_700_000_005_000,
      activeRun: { runId: 'run_1', rootWorkId: 'w_1', status: 'completed' },
    },
  ]
  const actions = {
    edgeAdminStatus: async () => ({ available: true, writable: true, writeLease: { access: 'locked' }, publicBaseUrl: 'https://bot.example.com' }),
    edgeAdminUsersList: async () => [],
    edgeAdminTokensList: async () => [],
    edgeAdminGrantsList: async () => [],
    edgeAdminThreadsList: async () => ({ threads: sampleThreads }),
    edgeAdminAccessRequestsList: async () => ({ requests: [] }),
    listExternalThreads: async ({ botId }) => ({ threads: botId === 'b_ext' ? sampleThreads : [] }),
    readExternalThreadMessages: async (params) => {
      readCalls.push(params)
      if (params.before) {
        return {
          thread: sampleThreads[0],
          items: [
            { id: 'm_0', sessionId: 's1', kind: 'user', seq: 1, text: 'Old import request', time: 1_700_000_001_000 },
          ],
          cursor: 'c_latest',
          olderCursor: null,
          hasOlder: false,
          running: false,
        }
      }
      if (params.cursor) {
        return {
          thread: sampleThreads[0],
          items: [
            { id: 'm_3', sessionId: 's1', kind: 'bot', seq: 4, text: 'Receipt rec_99', time: 1_700_000_009_000 },
          ],
          cursor: 'c_after',
          olderCursor: null,
          hasOlder: false,
          running: false,
        }
      }
      return {
        thread: sampleThreads[0],
        items: [
          { id: 'm_1', sessionId: 's1', kind: 'question', seq: 2, text: 'Which library?', detail: 'Pick target', options: [{ label: 'Engineering' }], time: 1_700_000_003_000 },
          { id: 'm_2', sessionId: 's1', kind: 'bot', seq: 3, text: 'Imported asset A', time: 1_700_000_005_000 },
        ],
        cursor: 'c_latest',
        olderCursor: 'b_prev',
        hasOlder: true,
        running: false,
      }
    },
  }

  // 1. ExternalAccessPage opens ExternalThreadDialog via "View chat", loads earlier, refreshes, and closes.
  const pageEl = React.createElement(mod.ExternalAccessPage, { roster, actions, run: p => p })
  let tree = await flush(pageEl)
  const viewBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-view-thread'] === 'thr_ext_1')[0]
  assert.ok(viewBtn)
  viewBtn.props.onClick()
  tree = await flush(pageEl)

  let dialog = findAll(tree, n => n.props?.['data-ext-thread-dialog'] === 'thr_ext_1')[0]
  assert.ok(dialog)
  assert.ok(textOf(dialog).includes('Which library?'))
  assert.ok(findAll(dialog, n => n.type === 'MarkdownText').some(n => n.props?.text === 'Imported asset A'))
  assert.ok(textOf(dialog).includes('Engineering'))

  findAll(dialog, n => n.type === 'button' && n.props?.['data-ext-load-earlier'] !== undefined)[0].props.onClick()
  tree = await flush(pageEl)
  dialog = findAll(tree, n => n.props?.['data-ext-thread-dialog'] === 'thr_ext_1')[0]
  assert.ok(textOf(dialog).includes('Old import request'))
  assert.equal(readCalls.some(c => c.before === 'b_prev'), true)

  findAll(dialog, n => n.type === 'button' && textOf(n).includes('Refresh'))[0].props.onClick()
  tree = await flush(pageEl)
  dialog = findAll(tree, n => n.props?.['data-ext-thread-dialog'] === 'thr_ext_1')[0]
  assert.ok(findAll(dialog, n => n.type === 'MarkdownText').some(n => n.props?.text === 'Receipt rec_99'))
  assert.equal(readCalls.some(c => c.cursor === 'c_latest'), true)

  findAll(dialog, n => n.type === 'button' && textOf(n) === 'Close')[0].props.onClick()
  tree = await flush(pageEl)
  assert.equal(findAll(tree, n => n.props?.['data-ext-thread-dialog'] !== undefined).length, 0)

  // 2. BotExternalThreadsSection: hidden for Main Bots and non-external Bots with 0 threads; shows rows/dialog for external Bots.
  unmount()
  const mainTree = await flush(React.createElement(mod.BotExternalThreadsSection, { bot: roster.bots[0], actions, isMainBot: true }))
  assert.equal(findAll(mainTree, n => n.props?.['data-ext-threads-section'] !== undefined).length, 0)

  unmount()
  const internalTree = await flush(React.createElement(mod.BotExternalThreadsSection, { bot: roster.bots[1], actions, isMainBot: false }))
  assert.equal(findAll(internalTree, n => n.props?.['data-ext-threads-section'] !== undefined).length, 0)

  unmount()
  const emptyActions = { ...actions, listExternalThreads: async () => ({ threads: [] }) }
  const emptyTree = await flush(React.createElement(mod.BotExternalThreadsSection, { bot: roster.bots[2], actions: emptyActions, isMainBot: false }))
  assert.ok(textOf(emptyTree).includes('No external conversations yet.'))

  unmount()
  const extEl = React.createElement(mod.BotExternalThreadsSection, { bot: roster.bots[2], actions, isMainBot: false })
  let extTree = await flush(extEl)
  const rowBtn = findAll(extTree, n => n.type === 'button' && n.props?.['data-ext-thread-row'] === 'thr_ext_1')[0]
  assert.ok(rowBtn)
  rowBtn.props.onClick()
  extTree = await flush(extEl)
  assert.equal(findAll(extTree, n => n.props?.['data-ext-thread-dialog'] === 'thr_ext_1').length, 1)
})
