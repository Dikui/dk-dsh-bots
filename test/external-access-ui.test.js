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
        Provider: ({ children }) => React.createElement(React.Fragment, null, ...(Array.isArray(children) ? children : [children])),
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

test('display-vs-auth routing: external sub-Bot approvals stay on executing Bot and root thread approvals isolate to thread', async (t) => {
  const code = await loadBundle(`
    export { approvalDisplayBotId, foregroundApprovalsOf, matchCallApprovals, isRootExternalThreadApproval, externalThreadApprovalsOf } from './src/client/approval-match.js'
    export { probeApproval } from './src/client/request-registry.js'
    export { waitsOf, externalThreadWaitsOf } from './src/client/inbox-summary.js'
    export { useBotApprovals } from './src/client/mark.js'
    export { HeaderPill } from './src/client/header.js'
    export { InboxPane, itemDisplayBotId } from './src/client/inbox.js'
    export { ApprovalIslandPod } from './src/client/member-status.js'
    export { DelegatedApprovalTail } from './src/client/plugin-tail.js'
  `)
  const { React, render, flush, unmount } = makeStatefulReact()
  t.after(() => unmount())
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

  const rootThreadApproval = Object.freeze({
    id: 'apv_root_thr_1',
    botId: 'root_researcher',
    sessionId: 'ses_ext_root_1',
    callId: 'call_1',
    tool: 'bash',
    detail: { code: 'pwd' },
    answerable: true,
    at: 1200,
    externalContext: Object.freeze({
      runId: 'run_2',
      rootWorkId: 'w_ext_run_2',
      rootBotId: 'root_researcher',
      callerName: 'Alice',
      threadId: 'thr_1',
      threadKey: 'default',
      isSubDelegation: false,
    }),
  })

  // Strict executing-Bot attribution for sub-delegations.
  assert.equal(mod.approvalDisplayBotId(extApproval), 'sub_reviewer')
  assert.equal(mod.isRootExternalThreadApproval(extApproval), false)
  assert.equal(extApproval.botId, 'sub_reviewer')
  assert.equal(extApproval.id, 'apv_sub_42')

  const fgRoot = mod.foregroundApprovalsOf([extApproval], 'root_researcher')
  const fgSub = mod.foregroundApprovalsOf([extApproval], 'sub_reviewer')
  assert.equal(fgSub.length, 1)
  assert.equal(fgSub[0].botId, 'sub_reviewer')
  assert.equal(fgSub[0].id, 'apv_sub_42')
  assert.equal(fgRoot.length, 0)

  // Root external-thread approvals never leak into desktop main chat.
  assert.equal(mod.isRootExternalThreadApproval(rootThreadApproval), true)
  assert.equal(mod.foregroundApprovalsOf([rootThreadApproval], 'root_researcher').length, 0)
  assert.deepEqual(
    mod.externalThreadApprovalsOf([rootThreadApproval, extApproval], 'root_researcher', 'thr_1').map(a => a.id),
    ['apv_root_thr_1'],
  )

  // Inline tool-call matching stays strictly scoped to executing botId & sessionId.
  assert.equal(mod.matchCallApprovals([extApproval], { sessionId: 'ses_root_dm', botId: 'root_researcher', callId: 'call_0' }).length, 0)
  assert.equal(mod.matchCallApprovals([extApproval], { sessionId: 'ses_ext_sub_1', botId: 'sub_reviewer', callId: 'call_0' }).length, 1)

  // request-registry probeApproval routes to executing Bot.
  assert.equal(mod.probeApproval({ approvals: [extApproval] }, 'sub_reviewer', 'ses_sub_dm'), true)
  assert.equal(mod.probeApproval({ approvals: [extApproval] }, 'root_researcher', 'ses_root_dm'), false)

  // mark.js useBotApprovals routes to executing Bot.
  const useWork = selector => selector({ approvals: [extApproval] })
  const useComputer = selector => selector({ asks: {} })
  function MarkProbe({ id }) {
    const res = mod.useBotApprovals(id, useWork, useComputer)
    return React.createElement('div', { 'data-fg': String(res.fgApproval), 'data-bg': String(res.bgApproval) })
  }
  assert.equal(render(React.createElement(MarkProbe, { id: 'sub_reviewer' })).props['data-fg'], 'true')
  assert.equal(render(React.createElement(MarkProbe, { id: 'root_researcher' })).props['data-fg'], 'false')

  // inbox-summary waitsOf routes external sub-Bot items to sub_reviewer, and root thread items only to externalThreadWaitsOf.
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
        { id: 'i2', kind: 'approval', group: 'decide', botId: 'sub_reviewer', ref: 'apv_sub_42', at: 1000, externalContext: extApproval.externalContext },
      ],
    },
  }
  assert.equal(mod.waitsOf(roster, { botId: 'sub_reviewer' }).blocking?.ref, 'apv_sub_42')
  assert.equal(mod.waitsOf(roster, { botId: 'root_researcher' }).any, false)
  assert.equal(mod.itemDisplayBotId(roster.inbox.items[0], [extApproval]), 'sub_reviewer')

  const rosterWithRootThreadWait = {
    ...roster,
    inbox: {
      count: 1,
      items: [
        { id: 'i_root_thr', kind: 'approval', group: 'decide', botId: 'root_researcher', ref: rootThreadApproval.id, at: 1200, externalContext: rootThreadApproval.externalContext },
      ],
    },
  }
  assert.equal(mod.waitsOf(rosterWithRootThreadWait, { botId: 'root_researcher' }).any, false)
  assert.equal(mod.externalThreadWaitsOf(rosterWithRootThreadWait, 'root_researcher', 'thr_1').blocking?.ref, 'apv_root_thr_1')

  await withDom(async () => {
    // HeaderPill renders on executing sub-Bot DM, dedups duplicate entry.id, and keeps call_0 isolated.
    const headerProps = {
      sessionId: 'ses_sub_dm',
      roster,
      dockOwnsForegroundApprovals: true,
      useRoster: selector => selector(roster),
      useTurnClock: selector => selector({}),
      useLive: selector => selector({}),
      useCards: selector => selector({}),
      useConversationViews: selector => selector([]),
      useStore: selector => selector({}),
      useSessions: selector => selector({ byId: {}, projectionsBySession: {} }),
      useSessionStatus: selector => selector(new Map([['ses_sub_dm', { pendingInteraction: { kind: 'approval', id: 'apv_local_99', callId: 'call_0', tool: 'bash' } }]])),
      useActivity: selector => selector({}),
      useUi: selector => selector({ approvalOpen: 'sub_reviewer' }),
      useWork: selector => selector({ approvals: [extApproval, { ...extApproval }], rooms: {}, bots: {} }),
      useBrowserHolds: selector => selector({}),
      useComputer: selector => selector({ asks: {}, holds: {} }),
      actions: { beginVisit: () => {}, endVisit: () => {}, toggleApproval: () => {}, answerApproval: () => {}, clearLive: () => {}, noteLive: () => {} },
    }
    const headerTree = render(React.createElement(mod.HeaderPill, headerProps))
    const pods = findAll(headerTree, node => node.props?.['data-approval-card'] !== undefined)
    assert.equal(pods.length, 1, 'duplicate approval entry.id must render only once in header')
    assert.ok(textOf(pods[0]).includes('Code Reviewer'), 'header approval card must show subBotName')

    // DelegatedApprovalTail stays mounted (no self-suppression) and notes ONLY approval:id:<id>, hiding duplicate HeaderPill pod.
    const cardsState = {}
    const noteCards = (sid, keys, delta) => {
      cardsState[sid] ??= {}
      for (const k of keys) cardsState[sid][k] = (cardsState[sid][k] ?? 0) + delta
    }
    const tailEl = React.createElement(mod.DelegatedApprovalTail, {
      ctx: {
        botId: 'sub_reviewer',
        sessionId: 'ses_sub_dm',
        readOnly: false,
        actions: { answerApproval: () => {}, noteCards },
        use: {
          work: selector => selector({ approvals: [extApproval] }),
          roster: selector => selector(roster),
          sessionStatus: selector => selector(new Map()),
        },
      },
    })
    let tailTree = await flush(tailEl)
    tailTree = await flush(tailEl)
    assert.equal(findAll(tailTree, n => n.props?.['data-approval-card'] !== undefined).length, 1, 'DelegatedApprovalTail must not suppress itself')
    assert.equal(cardsState.ses_sub_dm['approval:id:apv_sub_42'] > 0, true)
    assert.equal(cardsState.ses_sub_dm['approval:call:call_0'] ?? 0, 0, 'DelegatedApprovalTail must not register callId key')
    const headerWithTail = render(React.createElement(mod.HeaderPill, {
      ...headerProps,
      useCards: selector => selector(cardsState),
    }))
    assert.equal(findAll(headerWithTail, n => n.props?.['data-approval-card'] !== undefined).length, 0, 'HeaderPill must hide duplicate pod already drawn by DelegatedApprovalTail')

    // Inbox dedups by item.ref and answers with exact original approval.id.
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

    // Inbox "Open in chat" on a root external-thread approval invokes openExternalThread.
    const openedThreads = []
    const rootInboxTree = render(React.createElement(mod.InboxPane, {
      paneLeft: 0,
      roster: rosterWithRootThreadWait,
      actions: {
        closeInbox: () => {},
        openSession: () => {},
        openExternalThread: (bid, tid) => openedThreads.push([bid, tid]),
        answerApproval: () => Promise.resolve(),
      },
      useWork: selector => selector({ approvals: [rootThreadApproval] }),
      useComputer: selector => selector({ asks: {}, holds: {} }),
      useSessionStatus: selector => selector(new Map()),
      useBrowserHolds: selector => selector({}),
    }))
    const openBtns = findAll(rootInboxTree, n => n.type === 'button' && textOf(n).includes('Open in chat'))
    assert.equal(openBtns.length, 1)
    openBtns[0].props.onClick()
    assert.deepEqual(openedThreads, [['root_researcher', 'thr_1']])
    unmount()
  })
})

test('external origin badge renders callerName, threadKey, and subBotName on ToolApprovalCard and ConfigProposalCard', async (t) => {
  const code = await loadBundle(`
    export { ToolApprovalCard, ExternalOriginBadge, externalOriginInfo } from './src/client/approval-card.js'
    export { ConfigProposalCard, ConfigProposalTail, isRootExternalThreadProposal, externalThreadConfigProposalsOf } from './src/client/config-proposal-card.js'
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

  // ConfigProposalTail keeps sub-Bot delegated proposals on executing sub-Bot and isolates root thread proposals.
  const rootThrProposal = {
    id: 'cfg_root_thr',
    botId: 'root_1',
    status: 'pending',
    changes: [],
    externalContext: { ...extCtx, isSubDelegation: false, threadId: 'thr_7' },
  }
  const rosterWithCfg = {
    ...roster,
    byId: {
      ...roster.byId,
      root_1: { id: 'root_1', name: 'Researcher', sessionId: 'ses_root' },
      ses_root: { id: 'root_1', name: 'Researcher', sessionId: 'ses_root' },
      sub_1: { id: 'sub_1', name: 'Security Auditor', sessionId: 'ses_sub' },
      ses_sub: { id: 'sub_1', name: 'Security Auditor', sessionId: 'ses_sub' },
    },
    configProposals: {
      root_1: [rootThrProposal],
      sub_1: [{ id: 'cfg_2', botId: 'sub_1', status: 'pending', changes: [], externalContext: extCtx }],
    },
  }
  const mkTail = sid => render(React.createElement(mod.ConfigProposalTail, {
    ctx: {
      sessionId: sid,
      actions: { configProposalAnswer: () => Promise.resolve() },
      use: {
        roster: sel => sel(rosterWithCfg),
        cards: sel => sel({}),
        heldCards: sel => sel({}),
      },
    },
  }))
  assert.equal(textOf(mkTail('ses_root')), '')
  assert.ok(textOf(mkTail('ses_sub')).includes('Security Auditor'))
  assert.equal(mod.isRootExternalThreadProposal(rootThrProposal), true)
  assert.deepEqual(mod.externalThreadConfigProposalsOf(rosterWithCfg, 'root_1', 'thr_7').map(p => p.id), ['cfg_root_thr'])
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
  assert.equal('main' in mod.createPayload({ name: 'A', look, model: 'cloud/m', main: true, externalAccess: true }), false)

  // CreateBot: omits Main Bot switch; externalAccess toggles independently.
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
    assert.equal(getSwitch(tree, 'Main Bot'), undefined)
    const extSw = getSwitch(tree, 'Allow external access (parallel sessions)')
    assert.ok(extSw)
    assert.equal(extSw.props['aria-checked'], false)
    assert.equal(extSw.props.disabled, false)
    extSw.props.onClick()
    tree = render(createEl)
    assert.equal(getSwitch(tree, 'Allow external access (parallel sessions)').props['aria-checked'], true)
    assert.equal(getSwitch(tree, 'Allow external access (parallel sessions)').props.disabled, false)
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

test('extension-requests: generic seam, strict attribution, room rollover, readOnly expand, and Inbox integration', async (t) => {
  const code = await loadBundle(`
    export {
      registerRequestSource,
      clearRequestSources,
      resolveExtensionRequestOwner,
      buildExtensionRequestIndex,
      ExtensionRequestCard,
      ExtensionRequestTail,
    } from './src/client/extension-requests.js'
    export { InboxEntry } from './src/client/inbox-summary.js'
    export { InboxPane } from './src/client/inbox.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  t.after(() => { mod.clearRequestSources(); unmount() })
  const mod = evalBundle(code, React)

  const roster = {
    bots: [
      { id: 'chief', name: 'Chief', sessionId: 'ses_chief' },
      { id: 'sub_mgr', name: 'Sub Manager', sessionId: 'ses_sub_dm' },
      { id: 'entry_bot', name: 'Import Bot', sessionId: 'ses_entry_dm', externalAccess: true },
    ],
    byId: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'ses_chief' },
      ses_chief: { id: 'chief', name: 'Chief', sessionId: 'ses_chief' },
      sub_mgr: { id: 'sub_mgr', name: 'Sub Manager', sessionId: 'ses_sub_dm' },
      ses_sub_dm: { id: 'sub_mgr', name: 'Sub Manager', sessionId: 'ses_sub_dm' },
      entry_bot: { id: 'entry_bot', name: 'Import Bot', sessionId: 'ses_entry_dm', externalAccess: true },
      ses_entry_dm: { id: 'entry_bot', name: 'Import Bot', sessionId: 'ses_entry_dm', externalAccess: true },
    },
    rooms: [{ id: 'room_1', name: 'Ops Room', sessionId: 'ses_room_p2', memberSessions: { sub_mgr: 'ses_room_member_live' }, parts: ['ses_room_member_old'], members: ['sub_mgr'] }],
    roomsById: {
      room_1: { id: 'room_1', name: 'Ops Room', sessionId: 'ses_room_p2', memberSessions: { sub_mgr: 'ses_room_member_live' }, parts: ['ses_room_member_old'], members: ['sub_mgr'] },
      ses_room_p2: { id: 'room_1', name: 'Ops Room', sessionId: 'ses_room_p2', memberSessions: { sub_mgr: 'ses_room_member_live' }, parts: ['ses_room_member_old'], members: ['sub_mgr'] },
    },
    sessionOwners: {
      ses_ext_del: { kind: 'bot', botId: 'sub_mgr' },
      ses_ext_cur: { kind: 'external-thread', botId: 'entry_bot', threadId: 'thr_ext_1' },
    },
    externalThreads: [
      { threadId: 'thr_ext_1', botId: 'entry_bot', sessionId: 'ses_ext_cur', segmentSessionIds: ['ses_ext_old'], status: 'running' },
    ],
    configProposals: {
      sub_mgr: [{ id: 'cfg_sub_1', botId: 'sub_mgr', status: 'pending', version: 1, reason: 'Need tool', changes: [] }],
    },
    inbox: {
      count: 1,
      items: [{ id: 'config:cfg_sub_1', kind: 'config', group: 'decide', botId: 'sub_mgr', ref: 'cfg_sub_1', at: 100, text: 'Need tool' }],
    },
  }

  const calls = []
  let detailsResult = true
  const rawItems = [
    { id: 'r_dm', sessionId: 'ses_chief', title: 'Plugin A', detail: 'Direct DM' },
    { id: 'r_pa', sessionId: 'ses_child', parentSessionId: 'ses_sub_dm', title: 'Plugin A', detail: 'Subagent' },
    { id: 'r_dl', sessionId: 'ses_ext_del', title: 'Plugin A', detail: 'Delegated', badge: 'Tag1', rows: [{ label: 'Op', value: 'Create' }], extraRows: [{ label: 'Summary', value: 'Extra detail' }], actions: [
      { key: 'reject', label: 'Discard', variant: 'secondary', onAction: () => { calls.push(['reject', 'r_dl']) } },
      { key: 'details', label: 'View details', variant: 'secondary', readOnlySafe: true, isDetails: true, onAction: () => { calls.push(['details', 'r_dl']); return detailsResult } },
      { key: 'confirm', label: 'Confirm', variant: 'primary', onAction: () => { calls.push(['confirm', 'r_dl']) } },
    ] },
    { id: 'r_ec', sessionId: 'ses_ext_cur', title: 'Plugin A', detail: 'Ext Cur' },
    { id: 'r_eo', sessionId: 'ses_ext_old', title: 'Plugin A', detail: 'Ext Old' },
    { id: 'r_rm', sessionId: 'ses_room_p2', title: 'Plugin A', detail: 'Room Item' },
    { id: 'r_rm_mem', sessionId: 'ses_room_member_live', title: 'Plugin A', detail: 'Room Member Live' },
    { id: 'r_rm_old', sessionId: 'ses_room_member_old', title: 'Plugin A', detail: 'Room Member Old' },
    { id: 'r_no', sessionId: '', title: 'Plugin A', detail: 'Unscoped' },
  ]
  const off = mod.registerRequestSource({ id: 'plug-a', getItems: () => rawItems })
  assert.equal(typeof off, 'function')

  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[0], roster), { kind: 'bot', botId: 'chief' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[1], roster), { kind: 'bot', botId: 'sub_mgr' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[2], roster), { kind: 'bot', botId: 'sub_mgr' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[3], roster), { kind: 'external-thread', botId: 'entry_bot', threadId: 'thr_ext_1' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[4], roster), { kind: 'external-thread', botId: 'entry_bot', threadId: 'thr_ext_1' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[5], roster), { kind: 'room', roomId: 'room_1' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[6], roster), { kind: 'room', roomId: 'room_1' })
  assert.deepEqual(mod.resolveExtensionRequestOwner(rawItems[7], roster), { kind: 'room', roomId: 'room_1' })
  assert.equal(mod.resolveExtensionRequestOwner(rawItems[8], roster), null)

  // Rolled-over room (`ses_room_p2 !== room_1`) and cold-start member sessions still match `ExtensionRequestTail`.
  const roomTail = render(React.createElement(mod.ExtensionRequestTail, {
    ctx: { isRoom: true, sessionId: 'ses_room_p2', readOnly: false, use: { roster: sel => sel(roster) } },
  }))
  assert.ok(textOf(roomTail).includes('Room Item'))
  assert.ok(textOf(roomTail).includes('Room Member Live'))
  assert.ok(textOf(roomTail).includes('Room Member Old'))

  // Card action handling: readOnly expands inline without invoking writable external dialog; returning false falls back inline.
  const idx = mod.buildExtensionRequestIndex({ entries: rawItems.map(x => ({ ...x, sourceId: 'plug-a', uid: `plug-a:${x.id}` })) }, roster)
  const dlItem = idx.byRef['plug-a:r_dl']
  const roCard = render(React.createElement(mod.ExtensionRequestCard, { item: dlItem, readOnly: true }))
  const roButtons = findAll(roCard, n => n.type === 'button')
  assert.equal(roButtons.find(b => textOf(b).includes('Confirm')).props.disabled, true)
  assert.equal(roButtons.find(b => textOf(b).includes('View details')).props.disabled, false)
  roButtons.find(b => textOf(b).includes('View details')).props.onClick()
  assert.deepEqual(calls, [], 'readOnly details expands inline without opening external dialog')
  const roCardExpanded = render(React.createElement(mod.ExtensionRequestCard, { item: dlItem, readOnly: true }))
  assert.ok(textOf(roCardExpanded).includes('Extra detail'))

  const rwCard = render(React.createElement(mod.ExtensionRequestCard, { item: dlItem, readOnly: false }))
  const rwButtons = findAll(rwCard, n => n.type === 'button')
  detailsResult = false
  rwButtons.find(b => textOf(b).includes('View details')).props.onClick()
  rwButtons.find(b => textOf(b).includes('Confirm')).props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  rwButtons.find(b => textOf(b).includes('Discard')).props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['details', 'r_dl'], ['confirm', 'r_dl'], ['reject', 'r_dl']])

  // InboxEntry count and InboxPane include both `config` proposals and attributed `extension` requests (excluding unscoped).
  const entryTree = render(React.createElement(mod.InboxEntry, { roster, open: false, rail: false, actions: {} }))
  assert.equal(textOf(entryTree), '9') // 1 config + 8 attributed extension items (r_no excluded)
  await withDom(() => {
    const inboxTree = render(React.createElement(mod.InboxPane, {
      paneLeft: 0,
      roster,
      actions: { closeInbox: () => {}, openSession: () => {}, configProposalAnswer: () => Promise.resolve() },
      useWork: sel => sel({ approvals: [] }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useSessionStatus: sel => sel(new Map()),
      useBrowserHolds: sel => sel({}),
    }))
    assert.equal(findAll(inboxTree, n => n.props?.className?.split?.(/\s+/).includes('bt-cfgp')).length, 1)
    assert.equal(findAll(inboxTree, n => n.props?.['data-extension-request-card'] !== undefined).length, 8)
  })
})

test('ExternalThreadPane renders paused_verification card with Continue and Stop actions', async (t) => {
  const code = await loadBundle(`
    export { ExternalThreadPane } from './src/client/external-threads-viewer.js'
  `)
  const { React, flush, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => unmount())

  const bot = { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true }
  const roster = {
    bots: [bot],
    byId: { entry_1: bot, ses_entry_1: bot },
    roomsById: {},
    externalThreads: [
      {
        threadId: 'thr_paused',
        botId: 'entry_1',
        callerName: 'Alice',
        threadKey: 'paused-a',
        sessionId: 'ses_ext_p1',
        rootWorkId: 'w_paused_1',
        status: 'paused_verification',
        updatedAt: 500,
      },
    ],
    sessionOwners: {
      ses_ext_p1: { kind: 'external-thread', botId: 'entry_1', threadId: 'thr_paused' },
    },
    configProposals: {},
    secretRequests: {},
    externalQuestions: {},
    inbox: { count: 0, items: [] },
  }

  const calls = []
  await withDom(async () => {
    const actions = {
      readExternalThreadMessages: async () => ({ items: [], cursor: 'c0', olderCursor: null, hasOlder: false, running: false }),
      resumeWork: async (id) => { calls.push(['resumeWork', id]); return true },
      cancelWork: async (id) => { calls.push(['cancelWork', id]); return true },
    }
    const el = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_paused',
      roster,
      actions,
      useWork: sel => sel({ approvals: [] }),
      readOnly: false,
    })
    let tree = await flush(el)
    const card = findAll(tree, n => n.props?.['data-ext-paused-card'] === 'w_paused_1')[0]
    assert.ok(card, 'paused_verification card should render in ExternalThreadPane')
    const continueBtn = findAll(card, n => n.type === 'button' && textOf(n).includes('Continue'))[0]
    const stopBtn = findAll(card, n => n.type === 'button' && textOf(n).includes('Stop'))[0]
    assert.ok(continueBtn && stopBtn)
    continueBtn.props.onClick()
    tree = await flush(el)
    stopBtn.props.onClick()
    await flush(el)
    assert.deepEqual(calls, [['resumeWork', 'w_paused_1'], ['cancelWork', 'w_paused_1']])

    // P3: switching threadId while resumeWork is in-flight must not leak error or busy state to the new thread.
    let rejectStale
    const raceRoster = {
      ...roster,
      externalThreads: [
        ...roster.externalThreads,
        {
          threadId: 'thr_paused_2',
          botId: 'entry_1',
          callerName: 'Bob',
          threadKey: 'paused-b',
          sessionId: 'ses_ext_p2',
          rootWorkId: 'w_paused_2',
          status: 'paused_verification',
          updatedAt: 600,
        },
      ],
    }
    const raceActions = {
      readExternalThreadMessages: async () => ({ items: [], cursor: 'c0', olderCursor: null, hasOlder: false, running: false }),
      resumeWork: () => new Promise((_resolve, reject) => { rejectStale = reject }),
      cancelWork: async () => true,
    }
    const el1 = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_paused',
      roster: raceRoster,
      actions: raceActions,
      useWork: sel => sel({ approvals: [] }),
      readOnly: false,
    })
    tree = await flush(el1)
    const card1 = findAll(tree, n => n.props?.['data-ext-paused-card'] === 'w_paused_1')[0]
    findAll(card1, n => n.type === 'button' && textOf(n).includes('Continue'))[0].props.onClick()
    const el2 = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_paused_2',
      roster: raceRoster,
      actions: raceActions,
      useWork: sel => sel({ approvals: [] }),
      readOnly: false,
    })
    tree = await flush(el2)
    rejectStale(new Error('stale-thread-failure'))
    tree = await flush(el2)
    const card2 = findAll(tree, n => n.props?.['data-ext-paused-card'] === 'w_paused_2')[0]
    assert.ok(card2)
    assert.ok(!textOf(card2).includes('stale-thread-failure'), 'error from previous thread must not leak')
    const continue2 = findAll(card2, n => n.type === 'button' && textOf(n).includes('Continue'))[0]
    assert.equal(continue2.props.disabled, false)
  })
})

function installSidebarDomStubs() {
  globalThis.window.innerWidth = 1280
  globalThis.document.getElementById = () => null
  globalThis.document.head = { appendChild: () => {} }
  const mkRuleStyle = () => ({ cssText: '', marginLeft: '', marginRight: '', getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} })
  globalThis.document.createElement = () => {
    const node = { id: '', dataset: {}, textContent: '', isConnected: true, setAttribute: () => {}, remove: () => {}, style: mkRuleStyle() }
    const sheet = { ownerNode: node, cssRules: [{ parentStyleSheet: null, style: mkRuleStyle() }, { parentStyleSheet: null, style: mkRuleStyle() }], insertRule: () => 0, deleteRule: () => {} }
    sheet.cssRules[0].parentStyleSheet = sheet
    sheet.cssRules[1].parentStyleSheet = sheet
    node.sheet = sheet
    return node
  }
}

test('TeamSidebar hides external sub-rows, shows aggregated running line and generic request wait line, and fixes aria-current', async (t) => {
  const code = await loadBundle(`
    export { registerRequestSource, clearRequestSources } from './src/client/extension-requests.js'
    export { TeamSidebar } from './src/client/sidebar.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => { mod.clearRequestSources(); unmount() })

  const roster = {
    revision: 1,
    mainBotId: 'm1',
    mainBotIds: ['m1'],
    bots: [
      { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
      { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true },
      { id: 'sub_mgr', name: 'Sub Manager', sessionId: 'ses_sub_mgr' },
    ],
    byId: {
      m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
      ses_m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
      entry_1: { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true },
      ses_entry_1: { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true },
      sub_mgr: { id: 'sub_mgr', name: 'Sub Manager', sessionId: 'ses_sub_mgr' },
      ses_sub_mgr: { id: 'sub_mgr', name: 'Sub Manager', sessionId: 'ses_sub_mgr' },
    },
    rooms: [],
    roomsById: {},
    sections: [],
    exchangeTurns: {},
    botTails: {},
    secretRequests: {},
    externalThreads: [
      { threadId: 'thr_active', botId: 'entry_1', callerName: 'Alice', threadKey: 'import-a', status: 'running', updatedAt: 200 },
      { threadId: 'thr_idle', botId: 'entry_1', callerName: 'Bob', threadKey: 'import-b', status: 'completed', updatedAt: 100 },
    ],
    sessionOwners: {},
    inbox: { count: 0, items: [] },
  }

  await withDom(() => {
    installSidebarDomStubs()
    mod.registerRequestSource({
      id: 'plug-a',
      getItems: () => [{ id: 'g1', sessionId: 'ses_sub_mgr', title: 'Plug A', detail: 'Item 1', formatWaitLabel: n => `${n} plugin request waiting` }],
    })
    const tree = render(React.createElement(mod.TeamSidebar, {
      actions: {
        openSession: () => {},
        openExternalThread: () => {},
        clearUnread: () => {},
      },
      useSidebarPref: () => 'open',
      useRoster: sel => sel(roster),
      useUi: sel => sel({ unread: {}, sectionFolds: {}, externalThread: { botId: 'entry_1', threadId: 'thr_active' } }),
      useRegistry: sel => sel({}),
      useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {} }),
      useBotCompletions: sel => sel({}),
      useUpdate: () => ({}),
      useSessionStatus: sel => sel(new Map()),
      useSessionRetainInfo: (id, sel) => sel(id === 'ses_m1' ? { retainedBy: { mainView: 1 } } : {}),
      useActivity: sel => sel({}),
      useWork: sel => sel({ rooms: {}, bots: {}, approvals: [], waiting: {} }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useBrowserHolds: sel => sel({}),
    }))
    assert.equal(findAll(tree, n => n.props?.['data-ext-sublist'] !== undefined || n.props?.['data-ext-subrow'] !== undefined || n.props?.['data-ext-submore'] !== undefined).length, 0)
    const entryRow = findAll(tree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(entryRow)
    assert.ok(textOf(entryRow).includes('1 external thread running…'))
    assert.equal(findAll(entryRow, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-unread-wait')).length, 0)
    const mgrRow = findAll(tree, n => n.props?.['data-bot-id'] === 'sub_mgr')[0]
    assert.ok(mgrRow)
    assert.ok(textOf(mgrRow).includes('1 plugin request waiting'))
    // While an external thread pane is open, underlying mainView Chief tile does not stay aria-current="page"
    // and the owning Bot row carries aria-current="page" instead.
    const chiefTile = findAll(tree, n => n.props?.['data-bot-id'] === 'm1')[0]
    assert.equal(chiefTile.props['aria-current'], undefined)
    assert.equal(entryRow.props['aria-current'], 'page')
  })
})

test('TeamSidebar aggregates waiting/running external threads onto parent BotRow and ExternalThreadsPicker highlights externalQuestions', async (t) => {
  const code = await loadBundle(`
    export { TeamSidebar } from './src/client/sidebar.js'
    export { ExternalThreadsPicker } from './src/client/external-threads-viewer.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => unmount())

  const makeRoster = (externalThreads, externalQuestions = {}) => ({
    revision: 1,
    mainBotId: 'm1',
    mainBotIds: ['m1'],
    bots: [
      { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
      { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true },
    ],
    byId: {
      m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
      ses_m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
      entry_1: { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true },
      ses_entry_1: { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true },
    },
    rooms: [],
    roomsById: {},
    sections: [],
    exchangeTurns: {},
    botTails: { entry_1: { preview: 'Idle DM preview' } },
    secretRequests: {},
    externalThreads,
    externalQuestions,
    sessionOwners: {},
    inbox: { count: 0, items: [] },
  })
  const hasClass = (node, cls) => String(node?.props?.className ?? '').split(/\s+/).includes(cls)

  await withDom(() => {
    installSidebarDomStubs()
    const renderBar = ({ roster, wide = true, activeSession = 'ses_m1', externalThread = null, entryRunning = false, approvals = [] }) => render(React.createElement(mod.TeamSidebar, {
      actions: { openSession: () => {}, openExternalThread: () => {}, clearUnread: () => {} },
      useSidebarPref: () => (wide ? 'open' : 'rail'),
      useRoster: sel => sel(roster),
      useUi: sel => sel({ unread: {}, sectionFolds: {}, externalThread }),
      useRegistry: sel => sel({}),
      useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {} }),
      useBotCompletions: sel => sel({}),
      useUpdate: () => ({}),
      useSessionStatus: sel => sel(entryRunning ? new Map([['ses_entry_1', { running: true }]]) : new Map()),
      useSessionRetainInfo: (id, sel) => sel(id === activeSession ? { retainedBy: { mainView: 1 } } : {}),
      useActivity: sel => sel({}),
      useWork: sel => sel({ rooms: {}, bots: {}, approvals, waiting: {} }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useBrowserHolds: sel => sel({}),
    }))

    // 1. Two waiting threads (one waiting_approval, one running with open externalQuestions)
    const waitingRoster = makeRoster(
      [
        { threadId: 'thr_w1', botId: 'entry_1', callerName: 'Alice', threadKey: 'k1', status: 'waiting_approval', updatedAt: 300 },
        { threadId: 'thr_q1', botId: 'entry_1', callerName: 'Bob', threadKey: 'k2', status: 'running', updatedAt: 200 },
        { threadId: 'thr_done', botId: 'entry_1', callerName: 'Eve', threadKey: 'k3', status: 'completed', updatedAt: 100 },
      ],
      { thr_q1: { waitId: 'wt_1', version: 1, question: 'Proceed?' } },
    )
    const wideTree = renderBar({ roster: waitingRoster })
    const wideRow = findAll(wideTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.equal(findAll(wideTree, n => n.props?.['data-ext-sublist'] !== undefined).length, 0)
    assert.ok(textOf(findAll(wideRow, n => hasClass(n, 'bt-row-preview-wait'))[0]).includes('2 external threads waiting'))
    assert.equal(findAll(wideRow, n => hasClass(n, 'bt-unread-wait')).length, 1)

    const railTree = renderBar({ roster: waitingRoster, wide: false })
    const railRow = findAll(railTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.equal(findAll(railRow, n => hasClass(n, 'bt-dot-wait')).length, 1)

    const selectedExtTree = renderBar({ roster: waitingRoster, externalThread: { botId: 'entry_1', threadId: 'thr_w1' } })
    const selectedExtRow = findAll(selectedExtTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.equal(selectedExtRow.props['aria-current'], 'page')
    assert.ok(textOf(selectedExtRow).includes('2 external threads waiting'))
    assert.equal(findAll(selectedExtRow, n => hasClass(n, 'bt-unread-wait')).length, 0)

    const selectedMainTree = renderBar({ roster: waitingRoster, activeSession: 'ses_entry_1' })
    const selectedMainRow = findAll(selectedMainTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(textOf(selectedMainRow).includes('2 external threads waiting'))
    assert.equal(findAll(selectedMainRow, n => hasClass(n, 'bt-unread-wait')).length, 0)

    // 2. DM running takes preview precedence while unselected amber waiting dot stays visible.
    const dmRunTree = renderBar({ roster: waitingRoster, entryRunning: true })
    const dmRunRow = findAll(dmRunTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(!textOf(dmRunRow).includes('external threads waiting'))
    assert.equal(findAll(dmRunRow, n => hasClass(n, 'bt-unread-wait')).length, 1)

    // 3. Completed external threads restore the DM preview with no amber dot.
    const idleRoster = makeRoster([
      { threadId: 'thr_done', botId: 'entry_1', callerName: 'Eve', threadKey: 'k3', status: 'completed', updatedAt: 100 },
    ])
    const idleTree = renderBar({ roster: idleRoster })
    const idleRow = findAll(idleTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(textOf(idleRow).includes('Idle DM preview'))
    assert.ok(idleRow.props.title.includes('Idle DM preview'))
    assert.ok(!textOf(idleRow).includes('external thread'))
    assert.equal(findAll(idleRow, n => hasClass(n, 'bt-unread-wait')).length, 0)

    // 4. ExternalThreadsPicker renders amber warn dot for open externalQuestions even when status is 'running'.
    const pickerTree = render(React.createElement(mod.ExternalThreadsPicker, {
      bot: waitingRoster.byId.entry_1,
      roster: waitingRoster,
      actions: {},
    }))
    const qChip = findAll(pickerTree, n => n.props?.['data-ext-topic'] === 'thr_q1')[0]
    assert.ok(qChip)
    assert.equal(findAll(qChip, n => hasClass(n, 'bt-ext-topic-dot-warn')).length, 1)
  })
})

test('TeamSidebar handles hidden Bot external threads, live work.approvals fallback, collapsed SectionBlock/pileFaces, and archived ExternalThreadPane', async (t) => {
  const code = await loadBundle(`
    export { rootExternalApprovalThreadIdsOf } from './src/client/approval-match.js'
    export { TeamSidebar } from './src/client/sidebar.js'
    export { ExternalThreadPane } from './src/client/external-threads-viewer.js'
  `)
  const { React, render, flush, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => unmount())

  const hasClass = (node, cls) => String(node?.props?.className ?? '').split(/\s+/).includes(cls)
  const makeExtCtx = threadId => ({
    threadId,
    threadKey: `k-${threadId}`,
    callerId: 'alice',
    callerName: 'Alice',
    rootBotId: 'entry_1',
    rootWorkId: `w-${threadId}`,
    runId: `r-${threadId}`,
    isSubDelegation: false,
  })

  // Deterministic sorted, deduplicated root external approval thread IDs.
  const sortedIdsA = mod.rootExternalApprovalThreadIdsOf([
    { id: 'a2', botId: 'entry_1', answerable: true, externalContext: makeExtCtx(' thr_z ') },
    { id: 'a1', botId: 'entry_1', answerable: true, externalContext: makeExtCtx('thr_a') },
    { id: 'a3', botId: 'entry_1', answerable: true, externalContext: makeExtCtx('thr_a') },
    { id: 'a4', botId: 'entry_1', answerable: false, externalContext: makeExtCtx('thr_skip') },
  ], 'entry_1')
  const sortedIdsB = mod.rootExternalApprovalThreadIdsOf([
    { id: 'a1', botId: 'entry_1', answerable: true, externalContext: makeExtCtx('thr_a') },
    { id: 'a2', botId: 'entry_1', answerable: true, externalContext: makeExtCtx('thr_z') },
  ], 'entry_1')
  assert.deepEqual(sortedIdsA, ['thr_a', 'thr_z'])
  assert.deepEqual(sortedIdsB, ['thr_a', 'thr_z'])

  await withDom(async () => {
    installSidebarDomStubs()
    const renderSidebar = ({ roster, activeSession = 'ses_m1', externalThread = null, approvals = [] }) => render(React.createElement(mod.TeamSidebar, {
      actions: { openSession: () => {}, openExternalThread: () => {}, clearUnread: () => {} },
      useSidebarPref: () => 'open',
      useRoster: sel => sel(roster),
      useUi: sel => sel({ unread: {}, sectionFolds: {}, externalThread }),
      useRegistry: sel => sel({}),
      useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {} }),
      useBotCompletions: sel => sel({}),
      useUpdate: () => ({}),
      useSessionStatus: sel => sel(new Map()),
      useSessionRetainInfo: (id, sel) => sel(id === activeSession ? { retainedBy: { mainView: 1 } } : {}),
      useActivity: sel => sel({}),
      useWork: sel => sel({ rooms: {}, bots: {}, approvals, waiting: {} }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useBrowserHolds: sel => sel({}),
    }))

    // 1. Hidden Bot stays visible with aria-current="page" when its external thread is open;
    //    a hidden Bot sitting in underlying mainView is hidden when another Bot's external thread is open.
    const hiddenBotsRoster = {
      revision: 1,
      mainBotId: 'm1',
      mainBotIds: ['m1'],
      bots: [
        { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
        { id: 'hid_a', name: 'Hidden A', sessionId: 'ses_hid_a', hidden: true, externalAccess: true },
        { id: 'hid_b', name: 'Hidden B', sessionId: 'ses_hid_b', hidden: true, externalAccess: true },
      ],
      byId: {
        m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
        ses_m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
        hid_a: { id: 'hid_a', name: 'Hidden A', sessionId: 'ses_hid_a', hidden: true, externalAccess: true },
        ses_hid_a: { id: 'hid_a', name: 'Hidden A', sessionId: 'ses_hid_a', hidden: true, externalAccess: true },
        hid_b: { id: 'hid_b', name: 'Hidden B', sessionId: 'ses_hid_b', hidden: true, externalAccess: true },
        ses_hid_b: { id: 'hid_b', name: 'Hidden B', sessionId: 'ses_hid_b', hidden: true, externalAccess: true },
      },
      rooms: [],
      roomsById: {},
      sections: [],
      exchangeTurns: {},
      botTails: {},
      secretRequests: {},
      externalThreads: [
        { threadId: 'thr_hb', botId: 'hid_b', callerName: 'Alice', threadKey: 'hb', status: 'running', updatedAt: 10 },
      ],
      externalQuestions: {},
      sessionOwners: {},
      inbox: { count: 0, items: [] },
    }
    const hidTree = renderSidebar({ roster: hiddenBotsRoster, activeSession: 'ses_hid_a', externalThread: { botId: 'hid_b', threadId: 'thr_hb' } })
    assert.equal(findAll(hidTree, n => n.props?.['data-bot-id'] === 'hid_a').length, 0)
    const hidBRow = findAll(hidTree, n => n.props?.['data-bot-id'] === 'hid_b')[0]
    assert.ok(hidBRow)
    assert.equal(hidBRow.props['aria-current'], 'page')

    // 2. Live work.approvals waiting on 'stopping' thread, missing-from-externalThreads fallback, and plural running count.
    const makeBaseRoster = (externalThreads, { sections = [], mainBotIds = ['m1'] } = {}) => ({
      revision: 1,
      mainBotId: 'm1',
      mainBotIds,
      bots: [
        { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
        { id: 'b1', name: 'Bot 1', sessionId: 'ses_b1', sectionId: sections[0]?.id },
        { id: 'b2', name: 'Bot 2', sessionId: 'ses_b2', sectionId: sections[0]?.id },
        { id: 'b3', name: 'Bot 3', sessionId: 'ses_b3', sectionId: sections[0]?.id },
        { id: 'entry_1', name: 'Entry Bot', sessionId: 'ses_entry_1', externalAccess: true, sectionId: sections[0]?.id },
      ],
      byId: {
        m1: { id: 'm1', name: 'Chief', sessionId: 'ses_m1' },
        b1: { id: 'b1', name: 'Bot 1', sessionId: 'ses_b1', sectionId: sections[0]?.id },
        b2: { id: 'b2', name: 'Bot 2', sessionId: 'ses_b2', sectionId: sections[0]?.id },
        b3: { id: 'b3', name: 'Bot 3', sessionId: 'ses_b3', sectionId: sections[0]?.id },
        entry_1: { id: 'entry_1', name: 'Entry Bot', sessionId: 'ses_entry_1', externalAccess: true, sectionId: sections[0]?.id },
      },
      rooms: [],
      roomsById: {},
      sections,
      exchangeTurns: {},
      botTails: {},
      secretRequests: {},
      externalThreads,
      externalQuestions: {},
      sessionOwners: {},
      inbox: { count: 0, items: [] },
    })

    const stoppingApv = [{ id: 'apv_stop', botId: 'entry_1', answerable: true, externalContext: makeExtCtx('thr_stop') }]
    const stoppingTree = renderSidebar({
      roster: makeBaseRoster([{ threadId: 'thr_stop', botId: 'entry_1', callerName: 'Alice', threadKey: 's1', status: 'stopping', updatedAt: 1 }]),
      approvals: stoppingApv,
    })
    const stopRow = findAll(stoppingTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(textOf(stopRow).includes('1 external thread waiting'))
    assert.equal(findAll(stopRow, n => hasClass(n, 'bt-unread-wait')).length, 1)

    const fallbackApv = [{ id: 'apv_new', botId: 'entry_1', answerable: true, externalContext: makeExtCtx('thr_new') }]
    const fallbackTree = renderSidebar({ roster: makeBaseRoster([]), approvals: fallbackApv })
    const fallbackRow = findAll(fallbackTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(textOf(fallbackRow).includes('1 external thread waiting'))
    assert.equal(findAll(fallbackRow, n => hasClass(n, 'bt-unread-wait')).length, 1)

    const pluralRunTree = renderSidebar({
      roster: makeBaseRoster([
        { threadId: 'thr_r1', botId: 'entry_1', callerName: 'Alice', threadKey: 'r1', status: 'running', updatedAt: 1 },
        { threadId: 'thr_r2', botId: 'entry_1', callerName: 'Bob', threadKey: 'r2', status: 'delegating', updatedAt: 2 },
      ]),
    })
    const pluralRunRow = findAll(pluralRunTree, n => n.props?.['data-bot-id'] === 'entry_1')[0]
    assert.ok(textOf(pluralRunRow).includes('2 external threads running…'))

    // 3. Collapsed SectionBlock & pileFaces promote 4th bot for waiting (via work.approvals) and running,
    //    while secondary Main Bot does not trigger external thread alert/working.
    const collapsedSec = [{ id: 'sec_1', name: 'Ops', collapsed: true, members: ['b1', 'b2', 'b3', 'entry_1'] }]
    const secWaitTree = renderSidebar({
      roster: makeBaseRoster(
        [{ threadId: 'thr_stop', botId: 'entry_1', callerName: 'Alice', threadKey: 's1', status: 'stopping', updatedAt: 1 }],
        { sections: collapsedSec },
      ),
      approvals: stoppingApv,
    })
    assert.equal(findAll(secWaitTree, n => hasClass(n, 'bt-sec-status'))[0]?.props['data-kind'], 'alert')
    const waitPile = findAll(secWaitTree, n => hasClass(n, 'bt-sec-pile-item'))
    assert.equal(waitPile.length, 3)
    assert.ok(waitPile[0].props.title.includes('Entry Bot'))
    assert.ok(waitPile[0].props.title.includes('1 external thread waiting'))

    const secRunTree = renderSidebar({
      roster: makeBaseRoster(
        [
          { threadId: 'thr_r1', botId: 'entry_1', callerName: 'Alice', threadKey: 'r1', status: 'running', updatedAt: 1 },
          { threadId: 'thr_r2', botId: 'entry_1', callerName: 'Bob', threadKey: 'r2', status: 'running', updatedAt: 2 },
        ],
        { sections: collapsedSec },
      ),
    })
    assert.equal(findAll(secRunTree, n => hasClass(n, 'bt-sec-status'))[0]?.props['data-kind'], 'working')
    const runPile = findAll(secRunTree, n => hasClass(n, 'bt-sec-pile-item'))
    assert.equal(runPile.length, 3)
    assert.ok(runPile[0].props.title.includes('Entry Bot'))
    assert.ok(runPile[0].props.title.includes('2 external threads running…'))

    const secMainTree = renderSidebar({
      roster: makeBaseRoster(
        [{ threadId: 'thr_stop', botId: 'entry_1', callerName: 'Alice', threadKey: 's1', status: 'waiting_approval', updatedAt: 1 }],
        { sections: collapsedSec, mainBotIds: ['m1', 'entry_1'] },
      ),
      approvals: stoppingApv,
    })
    assert.equal(findAll(secMainTree, n => hasClass(n, 'bt-sec-status')).length, 0)

    // 4. Opening an archived thread keeps Archived expanded with active chip pressed, and toggle still collapses it.
    const archBot = { id: 'entry_1', name: 'Entry Bot', sessionId: 'ses_entry_1', externalAccess: true }
    const archRoster = {
      bots: [archBot],
      byId: { entry_1: archBot, ses_entry_1: archBot },
      roomsById: {},
      externalThreads: [
        { threadId: 'thr_live', botId: 'entry_1', callerName: 'Alice', threadKey: 'live', status: 'completed', updatedAt: 200 },
        { threadId: 'thr_arch', botId: 'entry_1', callerName: 'Bob', threadKey: 'old', status: 'completed', archivedAt: 150, updatedAt: 150 },
      ],
      externalQuestions: {},
      sessionOwners: {},
      inbox: { count: 0, items: [] },
    }
    const paneEl = React.createElement(mod.ExternalThreadPane, {
      bot: archBot,
      threadId: 'thr_arch',
      paneLeft: 0,
      roster: archRoster,
      actions: {
        readExternalThreadMessages: async () => ({ items: [], cursor: null, olderCursor: null, hasOlder: false, running: false }),
      },
      useWork: sel => sel({ approvals: [] }),
    })
    let archTree = await flush(paneEl)
    assert.equal(findAll(archTree, n => hasClass(n, 'bt-ext-topics')).length, 0)
    const archTrigger = findAll(archTree, n => n.props?.['data-ext-threads-trigger'] !== undefined)[0]
    assert.ok(archTrigger)
    archTrigger.props.ref.current = { getBoundingClientRect: () => ({ left: 120, right: 320, top: 12, bottom: 44, width: 200, height: 32 }) }
    globalThis.window.innerWidth = 1280
    globalThis.window.innerHeight = 800
    archTrigger.props.onClick()
    archTree = await flush(paneEl)
    const archFilter = findAll(archTree, n => n.props?.['data-ext-filter'] === 'archived')[0]
    assert.ok(archFilter)
    assert.equal(archFilter.props['aria-pressed'], true)
    const archChip = findAll(archTree, n => n.props?.['data-ext-topic'] === 'thr_arch')[0]
    assert.ok(archChip)
    assert.equal(archChip.props['aria-pressed'], true)
    const allFilter = findAll(archTree, n => n.props?.['data-ext-filter'] === 'all')[0]
    assert.ok(allFilter)
    allFilter.props.onClick()
    archTree = await flush(paneEl)
    assert.ok(findAll(archTree, n => n.props?.['data-ext-topic'] === 'thr_live')[0])
  })
})

test('ExternalTopicBar, ExternalThreadPane (Dialog/mergeItems), and Overlays deleted-Bot auto-close', async (t) => {
  const code = await loadBundle(`
    export { registerRequestSource, clearRequestSources } from './src/client/extension-requests.js'
    export { ExternalTopicBar, ExternalThreadPane } from './src/client/external-threads-viewer.js'
    export { coversConversation, Overlays } from './src/client/overlays.js'
  `)
  const { React, render, flush, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => { mod.clearRequestSources(); unmount() })

  const bot = { id: 'entry_1', name: 'Import Entry', sessionId: 'ses_entry_1', externalAccess: true }
  const extCtx = { runId: 'r1', rootWorkId: 'w1', rootBotId: 'entry_1', callerName: 'Alice', threadId: 'thr_ext_1', threadKey: 'import-a', isSubDelegation: false }
  const roster = {
    bots: [bot],
    byId: { entry_1: bot, ses_entry_1: bot },
    roomsById: {},
    externalThreads: [
      { threadId: 'thr_ext_1', botId: 'entry_1', callerName: 'Alice', threadKey: 'import-a', sessionId: 'ses_ext_1', status: 'waiting_approval', updatedAt: 200 },
    ],
    sessionOwners: {
      ses_ext_1: { kind: 'external-thread', botId: 'entry_1', threadId: 'thr_ext_1' },
    },
    configProposals: {
      entry_1: [{ id: 'cfg_thr_1', botId: 'entry_1', status: 'pending', version: 1, changes: [], externalContext: extCtx }],
    },
    inbox: { count: 0, items: [] },
  }

  // Deleted Bot does not keep coversConversation true and Overlays auto-closes ui.externalThread.
  assert.equal(mod.coversConversation({ externalThread: { botId: 'gone', threadId: 't1' } }, roster), false)
  let autoClosed = 0
  render(React.createElement(mod.Overlays, {
    useRoster: sel => sel(roster),
    useUi: sel => sel({ externalThread: { botId: 'gone', threadId: 't1' } }),
    useSessions: sel => sel({ byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useActivity: sel => sel({}),
    useWork: sel => sel({ approvals: [], rooms: {}, bots: {} }),
    useComputer: sel => sel({ asks: {}, holds: {} }),
    useRegistry: sel => sel({}),
    useBrowserPages: sel => sel({}),
    useBrowserTabs: sel => sel({}),
    useBrowserHolds: sel => sel({}),
    useBotCompletions: sel => sel({}),
    actions: { closeExternalThread: () => { autoClosed += 1 } },
  }))
  assert.equal(autoClosed, 1)

  const readCalls = []
  const navCalls = []
  let pollStep = 0
  await withDom(async () => {
    mod.registerRequestSource({
      id: 'plug-ext',
      getItems: () => [{ id: 'e1', sessionId: 'ses_ext_1', title: 'Plug Ext', detail: 'Spec Note', badge: 'Tag' }],
    })
    const actions = {
      readExternalThreadMessages: async (args) => {
        readCalls.push(args)
        pollStep += 1
        if (pollStep === 1) {
          return {
            items: [
              { id: 'u1', sessionId: 'ses_ext_1', kind: 'user', seq: 1, text: 'Import this spec', time: 1_700_000_001_000 },
              { id: 't1', sessionId: 'ses_ext_1', kind: 'tool', seq: 2, toolName: 'asset_plan', summary: 'Spec Note', status: 'running', time: 1_700_000_002_000 },
              { id: 'q1', sessionId: 'ses_ext_1', kind: 'question', seq: 3, text: 'Which library?', time: 1_700_000_003_000 },
              { id: 'b1', sessionId: 'ses_ext_1', kind: 'bot', seq: 4, text: 'Prepared proposal', time: 1_700_000_004_000 },
            ],
            cursor: 'c1',
            olderCursor: null,
            hasOlder: false,
            running: false,
          }
        }
        return {
          items: [
            { id: 't1', sessionId: 'ses_ext_1', kind: 'tool', seq: 2, toolName: 'asset_plan', summary: 'Spec Note', status: 'done', time: 1_700_000_002_000 },
          ],
          cursor: 'c2',
          olderCursor: null,
          hasOlder: false,
          running: false,
        }
      },
      answerApproval: () => Promise.resolve(),
      configProposalAnswer: () => Promise.resolve(),
      openExternalThread: (bid, tid) => navCalls.push(['ext', bid, tid]),
      closeExternalThread: () => navCalls.push(['close']),
      openSession: id => navCalls.push(['main', id]),
    }
    const paneEl = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_ext_1',
      paneLeft: 260,
      roster,
      actions,
      useWork: sel => sel({
        approvals: [{ id: 'apv_thr_1', botId: 'entry_1', sessionId: 'ses_ext_1', tool: 'bash', detail: { code: 'ls' }, answerable: true, externalContext: extCtx }],
      }),
    })
    let paneTree = await flush(paneEl)
    assert.equal(readCalls[0]?.includeTools, true)
    assert.equal(findAll(paneTree, n => n.props?.role === 'dialog').length, 1, 'ExternalThreadPane renders inside Dialog')
    const toolRow1 = findAll(paneTree, n => n.props?.className?.split?.(/\s+/).includes('bt-ext-tool'))[0]
    assert.equal(toolRow1.props['data-phase'], 'start')
    // Refresh triggers full reload without cursor and updates tool row running -> done in-place.
    findAll(paneTree, n => n.type === 'button' && textOf(n).includes('Refresh'))[0].props.onClick()
    paneTree = await flush(paneEl)
    assert.equal(readCalls[1]?.cursor, undefined, 'manual Refresh performs full reload')
    const toolRow2 = findAll(paneTree, n => n.props?.className?.split?.(/\s+/).includes('bt-ext-tool'))[0]
    assert.equal(toolRow2.props['data-phase'], undefined)
    const paneText = textOf(paneTree)
    assert.ok(paneText.includes('asset_plan'))
    assert.ok(paneText.includes('Spec Note'))
    assert.ok(paneText.includes('Read-only external session'))
    assert.equal(findAll(paneTree, n => n.props?.['data-approval-card'] !== undefined).length, 1)
    assert.equal(findAll(paneTree, n => n.props?.['data-extension-request-card'] === 'plug-ext:e1').length, 1)
    assert.equal(findAll(paneTree, n => n.props?.className?.split?.(/\s+/).includes('bt-cfgp')).length, 1)
    const mainBtn = findAll(paneTree, n => n.type === 'button' && n.props?.['data-ext-topic'] === 'main')[0]
    assert.ok(mainBtn)
    mainBtn.props.onClick()
    assert.deepEqual(navCalls, [['close'], ['main', 'entry_1']])
  })
})

test('HeaderPill uses compact DynamicIsland chip + searchable ExternalThreadsPicker with status/caller filters and keyboard navigation', async (t) => {
  const code = await loadBundle(`
    export { HeaderPill } from './src/client/header.js'
  `)
  const { React, flush, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => unmount())

  const bot = { id: 'entry_1', name: 'Asset Entry', sessionId: 'ses_entry_1', externalAccess: true }
  const roster = {
    bots: [bot],
    byId: { entry_1: bot, ses_entry_1: bot },
    roomsById: {},
    exchangeTurns: {},
    questions: {},
    externalThreads: [
      { threadId: 'thr_wait', botId: 'entry_1', callerId: 'alice', callerName: 'alice', threadKey: 'ios-20260101000001', status: 'waiting_approval', preview: 'Import batch 12 assets', updatedAt: 400 },
      { threadId: 'thr_run', botId: 'entry_1', callerId: 'bob', callerName: 'bob', threadKey: 'mac-aaaa1111-bbbb-2222', status: 'running', preview: 'Verify Figma manifest dimensions', updatedAt: 300 },
      { threadId: 'thr_done', botId: 'entry_1', callerId: 'alice', callerName: 'alice', threadKey: 'asset-import-demo-20260101', status: 'completed', preview: 'NFT bundle verified', updatedAt: 200 },
      { threadId: 'thr_arch', botId: 'entry_1', callerId: 'carol', callerName: 'carol', threadKey: 'web-20260101000002', status: 'completed', preview: 'Legacy banner dimensions archived', archivedAt: 150, updatedAt: 100 },
    ],
    externalQuestions: {},
    inbox: { count: 0, items: [] },
  }
  const hasClass = (node, cls) => String(node?.props?.className ?? '').split(/\s+/).includes(cls)

  await withDom(async () => {
    const calls = []
    const el = React.createElement(mod.HeaderPill, {
      sessionId: 'ses_entry_1',
      useRoster: sel => sel(roster),
      useSessions: sel => sel({ byId: {}, projectionsBySession: {} }),
      useSessionStatus: sel => sel(new Map()),
      useSession: sel => sel({}),
      useActivity: sel => sel({}),
      useMemoryNews: sel => sel({}),
      useTurnClock: sel => sel({}),
      useUi: sel => sel({}),
      useLive: sel => sel({}),
      useWork: sel => sel({ rooms: {}, bots: {}, approvals: [] }),
      useComputer: sel => sel({ asks: {} }),
      actions: {
        beginVisit() {},
        endVisit() {},
        clearLive() {},
        openExternalThread: (bid, tid) => calls.push(['openExternalThread', bid, tid]),
      },
    })

    // 1. Collapsed idle state: compact DynamicIsland with single chip, no floating horizontal bar, no btGoal transcript shift.
    let tree = await flush(el)
    assert.equal(findAll(tree, n => hasClass(n, 'bt-head-stack')).length, 0)
    assert.equal(findAll(tree, n => hasClass(n, 'bt-ext-topics-float')).length, 0)
    assert.equal(globalThis.document.body.dataset.btGoal, undefined)
    const island = findAll(tree, n => hasClass(n, 'bt-island'))[0]
    assert.ok(island)
    assert.equal(island.props['data-compact'], true)
    const trigger = findAll(tree, n => n.props?.['data-ext-threads-trigger'] !== undefined)[0]
    assert.ok(trigger)
    assert.equal(trigger.props['data-tone'], 'warn')
    assert.ok(textOf(trigger).includes('1 waiting · 3'))

    // 2. Click chip to open searchable picker inside DynamicIsland; archived is hidden by default when query is empty.
    trigger.props.onClick()
    tree = await flush(el)
    assert.equal(findAll(tree, n => n.props?.['data-ext-picker'] !== undefined).length, 1)
    assert.equal(findAll(tree, n => n.props?.['data-ext-topic'] === 'thr_arch').length, 0)
    assert.equal(findAll(tree, n => n.props?.['data-ext-topic'] === 'thr_wait').length, 1)

    // 3. Search matches caller, threadKey, status, and preview — and includes archived threads when query is non-empty.
    const getInput = t => findAll(t, n => n.type === 'input' && hasClass(n, 'bt-ui-search-input'))[0]
    getInput(tree).props.onChange({ target: { value: 'bob' } })
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_run'])

    getInput(tree).props.onChange({ target: { value: 'asset-import' } })
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_done'])

    getInput(tree).props.onChange({ target: { value: 'banner' } })
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_arch'])

    getInput(tree).props.onChange({ target: { value: 'running' } })
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_run'])

    // Clear search and test status & caller filter pills.
    getInput(tree).props.onChange({ target: { value: '' } })
    tree = await flush(el)
    findAll(tree, n => n.props?.['data-ext-filter'] === 'waiting')[0].props.onClick()
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_wait'])

    findAll(tree, n => n.props?.['data-ext-filter'] === 'running')[0].props.onClick()
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_run'])

    findAll(tree, n => n.props?.['data-ext-filter'] === 'archived')[0].props.onClick()
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_arch'])

    findAll(tree, n => n.props?.['data-ext-filter'] === 'all')[0].props.onClick()
    tree = await flush(el)
    findAll(tree, n => n.props?.['data-ext-caller'] === 'alice')[0].props.onClick()
    tree = await flush(el)
    assert.deepEqual(findAll(tree, n => n.props?.['data-ext-topic'] !== undefined).map(n => n.props['data-ext-topic']), ['thr_wait', 'thr_done'])

    // 4. ArrowDown + Enter opens the highlighted thread and closes the island picker.
    let prevented = 0
    getInput(tree).props.onKeyDown({ key: 'ArrowDown', preventDefault: () => { prevented += 1 } })
    tree = await flush(el)
    assert.equal(prevented, 1)
    assert.equal(findAll(tree, n => n.props?.['data-ext-topic'] === 'thr_done')[0].props['data-cursor'], true)
    getInput(tree).props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1 } })
    tree = await flush(el)
    assert.equal(prevented, 2)
    assert.deepEqual(calls, [['openExternalThread', 'entry_1', 'thr_done']])
    assert.equal(findAll(tree, n => n.props?.['data-ext-picker'] !== undefined).length, 0)
  })
})

test('InboxPane and ExternalThreadPane render ExternalQuestionCard, dedup open static question, label desktop answers as You, and enforce readOnly', async (t) => {
  const code = await loadBundle(`
    export { InboxPane } from './src/client/inbox.js'
    export { ExternalThreadPane } from './src/client/external-threads-viewer.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)
  const flush = async (el) => {
    let tree = render(el)
    await new Promise(resolve => setImmediate(resolve))
    tree = render(el)
    return tree
  }

  const extCtx = {
    threadId: 'thr_q_ui',
    threadKey: 'ios-20261225',
    callerId: 'alice',
    callerName: 'alice',
    rootBotId: 'entry_1',
    rootWorkId: 'w_ext_q_ui',
    runId: 'run_q_ui',
    isSubDelegation: false,
  }
  const bot = { id: 'entry_1', name: 'Asset Entry', sessionId: 'ses_entry_1', externalAccess: true }
  const extQuestion = {
    id: 'q_ui_1',
    waitId: 'wt_q_ui_1',
    version: 3,
    runId: 'run_q_ui',
    rootWorkId: 'w_ext_q_ui',
    threadId: 'thr_q_ui',
    botId: 'entry_1',
    sessionId: 'ses_ext_q_ui',
    callId: 'call_shared',
    question: 'Save this post?',
    options: [{ label: 'Save link' }, { label: 'Skip' }],
    multiSelect: false,
    allowCustom: true,
    askedAt: 1000,
    externalContext: extCtx,
  }
  const roster = {
    bots: [bot],
    byId: { entry_1: bot, ses_entry_1: bot },
    rooms: [],
    roomsById: {},
    externalThreads: [
      { threadId: 'thr_q_ui', botId: 'entry_1', callerName: 'alice', threadKey: 'ios-20261225', sessionId: 'ses_ext_q_ui', status: 'needs_input', updatedAt: 2000 },
    ],
    externalQuestions: { thr_q_ui: extQuestion },
    questions: {},
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [
        { id: 'question:wt_q_ui_1', kind: 'question', group: 'decide', ref: 'wt_q_ui_1', botId: 'entry_1', sessionId: 'ses_ext_q_ui', text: 'Save this post?', at: 1000, externalContext: extCtx },
      ],
    },
    prefs: {},
  }

  await withDom(async () => {
    const answered = []
    const opened = []
    const inboxTree = await flush(React.createElement(mod.InboxPane, {
      paneLeft: 0,
      roster,
      actions: {
        closeInbox: () => {},
        openSession: () => {},
        openExternalThread: (bid, tid) => opened.push([bid, tid]),
        answerExternalQuestion: args => { answered.push(args); return Promise.resolve() },
      },
      useWork: sel => sel({ approvals: [] }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useSessionStatus: sel => sel(new Map()),
      useBrowserHolds: sel => sel({}),
    }))
    const card = findAll(inboxTree, n => n.props?.['data-external-question-card'] === 'wt_q_ui_1')[0]
    assert.ok(card, 'InboxPane must render ExternalQuestionCard')
    assert.ok(findAll(card, n => n.props?.['data-external-origin'] !== undefined).length >= 1, 'Inbox card shows ExternalOriginBadge')
    const openBtn = findAll(inboxTree, n => n.type === 'button' && textOf(n).includes('Open in chat'))[0]
    assert.ok(openBtn)
    openBtn.props.onClick()
    assert.deepEqual(opened, [['entry_1', 'thr_q_ui']])
    const saveBtn = findAll(card, n => n.type === 'button' && textOf(n).includes('Save link'))[0]
    assert.ok(saveBtn)
    saveBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(answered.length, 1)
    assert.deepEqual(answered[0], { threadId: 'thr_q_ui', waitId: 'wt_q_ui_1', version: 3, answer: { selected: ['Save link'] } })

    // ExternalThreadPane: renders ExternalQuestionCard in .bt-tail, suppresses duplicate latest static question
    // matching callId (keeping earlier answered question with reused short callId), labels desktop answer as You.
    const paneTree = await flush(React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_q_ui',
      paneLeft: 0,
      roster,
      actions: {
        readExternalThreadMessages: async () => ({
          items: [
            { id: 'q_old', sessionId: 'ses_ext_q_ui', kind: 'question', seq: 1, callId: 'call_shared', text: 'Earlier question?', time: 1_700_000_001_000 },
            { id: 'a_desk', sessionId: 'ses_ext_q_ui', kind: 'user', seq: 2, text: 'Yes earlier', answeredBy: 'desktop', time: 1_700_000_002_000 },
            { id: 'q_open', sessionId: 'ses_ext_q_ui', kind: 'question', seq: 3, callId: 'call_shared', text: 'Save this post?', time: 1_700_000_003_000 },
          ],
          cursor: 'c1',
          olderCursor: null,
          hasOlder: false,
          running: false,
        }),
        answerExternalQuestion: () => Promise.resolve(),
      },
      useWork: sel => sel({ approvals: [] }),
    }))
    const staticQs = findAll(paneTree, n => n.props?.['data-ext-msg'] === 'question')
    assert.equal(staticQs.length, 1, 'Only the earlier answered question remains static')
    assert.ok(textOf(staticQs[0]).includes('Earlier question?'))
    const userBubbles = findAll(paneTree, n => n.props?.['data-ext-msg'] === 'user')
    assert.equal(userBubbles.length, 1)
    assert.ok(textOf(userBubbles[0]).includes('You'))
    assert.equal(findAll(paneTree, n => n.props?.['data-external-question-card'] === 'wt_q_ui_1').length, 1)

    // Read-only ExternalThreadPane disables option buttons and custom textarea
    const roTree = await flush(React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_q_ui',
      paneLeft: 0,
      roster,
      readOnly: true,
      actions: {
        readExternalThreadMessages: async () => ({ items: [], cursor: null, olderCursor: null, hasOlder: false, running: false }),
        answerExternalQuestion: () => Promise.resolve(),
      },
      useWork: sel => sel({ approvals: [] }),
    }))
    const roCard = findAll(roTree, n => n.props?.['data-external-question-card'] === 'wt_q_ui_1')[0]
    assert.ok(roCard)
    const roSaveBtn = findAll(roCard, n => n.type === 'button' && textOf(n).includes('Save link'))[0]
    assert.equal(roSaveBtn.props.disabled, true)
    const roTextarea = findAll(roCard, n => n.type === 'textarea')[0]
    assert.equal(roTextarea.props.disabled, true)
  })
})

test('review regressions: ExternalThreadDialog labels desktop answer as You, callId dedup stops at user/bot, and stale errors refresh state', async (t) => {
  const code = await loadBundle(`
    export { ExternalThreadDialog, ExternalThreadPane } from './src/client/external-threads-viewer.js'
    export { ExternalQuestionCard } from './src/client/questions.js'
    export { teamActions } from './src/client/team-core/actions.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)
  const flush = async (el) => {
    let tree = render(el)
    await new Promise(resolve => setImmediate(resolve))
    tree = render(el)
    return tree
  }

  const bot = { id: 'entry_1', name: 'Asset Entry', sessionId: 'ses_entry_1', externalAccess: true }
  const extQuestionReused = {
    id: 'q_new',
    waitId: 'wt_q_new',
    version: 2,
    threadId: 'thr_reused',
    botId: 'entry_1',
    callId: 'call_0',
    question: 'New Q2 not yet in messages?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multiSelect: false,
    allowCustom: true,
    askedAt: 2000,
  }
  const roster = {
    bots: [bot],
    byId: { entry_1: bot, ses_entry_1: bot },
    rooms: [],
    roomsById: {},
    externalThreads: [
      { threadId: 'thr_reused', botId: 'entry_1', callerName: 'Alice', threadKey: 'k1', sessionId: 'ses_r', status: 'needs_input', updatedAt: 2000 },
    ],
    externalQuestions: { thr_reused: extQuestionReused },
    inbox: { count: 0, items: [] },
    prefs: {},
  }

  await withDom(async () => {
    // 1. ExternalThreadDialog renders desktop answer as You, not caller name Alice
    const dialogTree = await flush(React.createElement(mod.ExternalThreadDialog, {
      thread: { threadId: 'thr_reused', botId: 'entry_1', callerName: 'Alice', userName: 'Alice', threadKey: 'k1' },
      botName: 'Asset Entry',
      onClose: () => {},
      actions: {
        readExternalThreadMessages: async () => ({
          items: [
            { id: 'u_ext', sessionId: 'ses_r', kind: 'user', seq: 1, text: 'Caller msg', time: 1_700_000_001_000 },
            { id: 'a_desk', sessionId: 'ses_r', kind: 'user', seq: 2, text: 'Desktop reply', answeredBy: 'desktop', time: 1_700_000_002_000 },
          ],
          cursor: 'c1',
          olderCursor: null,
          hasOlder: false,
          running: false,
        }),
      },
    }))
    const dialogUsers = findAll(dialogTree, n => n.props?.['data-ext-msg'] === 'user')
    assert.equal(dialogUsers.length, 2)
    assert.ok(textOf(dialogUsers[0]).includes('Alice'))
    assert.ok(textOf(dialogUsers[1]).includes('You'))
    assert.equal(textOf(dialogUsers[1]).includes('Alice'), false)

    // 2. Reused call_0 does NOT hide earlier answered Q1 when subsequent user/bot sit between Q1 and tip
    const paneTree = await flush(React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_reused',
      paneLeft: 0,
      roster,
      actions: {
        readExternalThreadMessages: async () => ({
          items: [
            { id: 'q_old', sessionId: 'ses_r', kind: 'question', seq: 1, callId: 'call_0', text: 'Earlier Q1?', time: 1_700_000_001_000 },
            { id: 'u_ans', sessionId: 'ses_r', kind: 'user', seq: 2, text: 'Ans1', answeredBy: 'desktop', time: 1_700_000_002_000 },
            { id: 'b_rep', sessionId: 'ses_r', kind: 'bot', seq: 3, text: 'Working on next step', time: 1_700_000_003_000 },
          ],
          cursor: 'c1',
          olderCursor: null,
          hasOlder: false,
          running: false,
        }),
        answerExternalQuestion: () => Promise.resolve(),
      },
      useWork: sel => sel({ approvals: [] }),
    }))
    const staticQs = findAll(paneTree, n => n.props?.['data-ext-msg'] === 'question')
    assert.equal(staticQs.length, 1, 'Earlier answered Q1 must stay visible when call_0 is reused')
    assert.ok(textOf(staticQs[0]).includes('Earlier Q1?'))

    // 3. ExternalQuestionCard invokes onStale when action rejects with bot/stale
    let staleCalled = 0
    const cardTree = await flush(React.createElement(mod.ExternalQuestionCard, {
      question: extQuestionReused,
      bot,
      roster,
      onStale: () => { staleCalled += 1 },
      actions: {
        answerExternalQuestion: () => Promise.reject(Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })),
      },
    }))
    const yesBtn = findAll(cardTree, n => n.type === 'button' && textOf(n).includes('Yes'))[0]
    yesBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(staleCalled, 1)

    // 4. teamActions.answerExternalQuestion triggers after() pull even when host rejects with bot/stale
    let afterCalls = 0
    const dummyStore = { getSnapshot: () => ({ bots: [], rooms: [], byId: {}, roomsById: {} }), set: () => {} }
    const ta = mod.teamActions({
      call: () => Promise.reject(Object.assign(new Error('stale'), { code: 'bot/stale' })),
      after: p => { afterCalls += 1; return p },
      partFor: id => id,
      roster: dummyStore,
      ui: dummyStore,
      live: dummyStore,
      cards: dummyStore,
      heldCards: dummyStore,
      turnClock: dummyStore,
    })
    await assert.rejects(() => ta.answerExternalQuestion({ threadId: 'thr_reused', waitId: 'wt_q_new', version: 2, answer: { selected: ['Yes'] } }), err => err.code === 'bot/stale')
    assert.equal(afterCalls, 1)
  })
})

test('ExternalThreadPane follow-up composer supports text + image/file uploads, hides during open question, and falls back to read-only bar', async (t) => {
  const code = await loadBundle(`
    export { ExternalThreadPane } from './src/client/external-threads-viewer.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  t.after(() => unmount())
  const mod = evalBundle(code, React)
  const flush = async (el) => {
    let tree = render(el)
    await new Promise(resolve => setImmediate(resolve))
    tree = render(el)
    return tree
  }
  await withDom(async () => {
    const bot = { id: 'entry_1', name: '资产入口', color: 'green', sessionId: 'ses_entry_1', externalAccess: true }
    const baseRoster = {
      bots: [bot],
      rooms: [],
      byId: { entry_1: bot, ses_entry_1: bot },
      roomsById: {},
      externalThreads: [
        { threadId: 'thr_comp', botId: 'entry_1', callerName: 'Alice', threadKey: 'ios-1', status: 'completed', updatedAt: 200 },
        { threadId: 'thr_arch', botId: 'entry_1', callerName: 'Alice', threadKey: 'old', status: 'completed', archivedAt: 150, updatedAt: 150 },
      ],
      externalQuestions: {},
      sessionOwners: {},
      inbox: { count: 0, items: [] },
      prefs: {},
    }
    const sent = []
    const uploaded = []
    const baseActions = {
      readExternalThreadMessages: async () => ({
        items: [{ id: 'b1', sessionId: 'ses_c', kind: 'bot', seq: 1, text: 'Please send screenshot', time: 1_700_000_001_000 }],
        cursor: 'c1',
        olderCursor: null,
        hasOlder: false,
        running: false,
      }),
      uploadExternalAttachment: async (file) => {
        uploaded.push(file.name)
        return { id: `up_${uploaded.length}`, kind: file.type.startsWith('image/') ? 'image' : 'file' }
      },
      sendExternalThreadMessage: async (payload) => {
        sent.push(payload)
        return { ok: true, runId: 'run_1', rootWorkId: 'w_ext_1', status: 'queued' }
      },
    }

    const paneEl = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_comp',
      paneLeft: 0,
      roster: baseRoster,
      actions: baseActions,
      useWork: sel => sel({ approvals: [] }),
    })
    let tree = await flush(paneEl)
    assert.equal(findAll(tree, n => n.props?.['data-ext-composer'] !== undefined).length, 1)
    assert.equal(findAll(tree, n => n.props?.className?.split?.(/\s+/).includes('bt-tag') && textOf(n).includes('Read-only')).length, 0)

    // Attach image + file, type draft, remove image? No, send both!
    const fileInput = findAll(tree, n => n.props?.['data-ext-file-input'] !== undefined)[0]
    assert.ok(fileInput)
    fileInput.props.onChange({
      target: {
        files: [
          { name: 'shot.png', size: 1200, type: 'image/png' },
          { name: 'doc.pdf', size: 2400, type: 'application/pdf' },
        ],
        value: 'x',
      },
    })
    tree = await flush(paneEl)
    assert.deepEqual(uploaded, ['shot.png', 'doc.pdf'])
    assert.equal(findAll(tree, n => n.props?.className?.split?.(/\s+/).includes('bt-ext-attach-chip')).length, 2)

    // Type text and send
    const ta = findAll(tree, n => n.props?.['data-ext-composer-input'] !== undefined)[0]
    ta.props.onChange({ target: { value: 'Here is the content', style: {}, scrollHeight: 36 } })
    tree = await flush(paneEl)
    const sendBtn = findAll(tree, n => n.props?.['data-ext-send-btn'] !== undefined)[0]
    assert.equal(sendBtn.props.disabled, false)
    sendBtn.props.onClick()
    tree = await flush(paneEl)
    assert.deepEqual(sent, [{
      botId: 'entry_1',
      threadId: 'thr_comp',
      text: 'Here is the content',
      images: ['up_1'],
      files: ['up_2'],
    }])
    assert.equal(findAll(tree, n => n.props?.className?.split?.(/\s+/).includes('bt-ext-attach-chip')).length, 0)

    // Open question replaces composer with guidance bar
    const qTree = await flush(React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_comp',
      paneLeft: 0,
      roster: {
        ...baseRoster,
        externalQuestions: {
          thr_comp: { waitId: 'wt_q1', version: 1, question: 'Confirm?', options: [{ label: 'Yes' }] },
        },
      },
      actions: baseActions,
      useWork: sel => sel({ approvals: [] }),
    }))
    assert.equal(findAll(qTree, n => n.props?.['data-ext-composer'] !== undefined).length, 0)
    assert.ok(textOf(qTree).includes('Answer the open question above to continue.'))

    // Read-only, archived, and externalAccess=false fall back to read-only bar
    for (const [label, props] of [
      ['readOnly', { bot, threadId: 'thr_comp', readOnly: true, roster: baseRoster, actions: baseActions }],
      ['archived', { bot, threadId: 'thr_arch', roster: baseRoster, actions: baseActions }],
      ['disabled', { bot: { ...bot, externalAccess: false }, threadId: 'thr_comp', roster: { ...baseRoster, byId: { entry_1: { ...bot, externalAccess: false } } }, actions: baseActions }],
    ]) {
      const roTree = await flush(React.createElement(mod.ExternalThreadPane, { ...props, paneLeft: 0, useWork: sel => sel({ approvals: [] }) }))
      assert.equal(findAll(roTree, n => n.props?.['data-ext-composer'] !== undefined).length, 0, `${label} must hide composer`)
      assert.ok(textOf(roTree).includes('Read-only external session'), `${label} must show read-only bar`)
    }

    // bot/refused upload and send errors display the concrete message instead of owner sign-in copy.
    const refusedUploads = []
    let resolveSend
    const refusedActions = {
      ...baseActions,
      uploadExternalAttachment: async (file) => {
        refusedUploads.push(file.name)
        throw Object.assign(new Error('This file is too large to send (max 5 MB)'), { code: 'bot/refused' })
      },
      sendExternalThreadMessage: () => new Promise((resolve) => {
        resolveSend = resolve
      }),
    }
    const errEl = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_comp',
      paneLeft: 0,
      roster: baseRoster,
      actions: refusedActions,
      useWork: sel => sel({ approvals: [] }),
    })
    let errTree = await flush(errEl)
    const errInput = findAll(errTree, n => n.props?.['data-ext-file-input'] !== undefined)[0]
    errInput.props.onChange({ target: { files: [{ name: 'huge.png', size: 6_000_000, type: 'image/png' }], value: 'x' } })
    errTree = await flush(errEl)
    assert.ok(textOf(errTree).includes('This file is too large to send (max 5 MB)'))
    assert.equal(textOf(errTree).includes('Sign in as the DSH owner'), false)

    // Remove errored chip, start sending, and confirm drop/paste are blocked while sending.
    const rmBtn = findAll(errTree, n => n.props?.className?.split?.(/\s+/).includes('bt-ext-attach-rm'))[0]
    rmBtn.props.onClick()
    errTree = await flush(errEl)
    const errTa = findAll(errTree, n => n.props?.['data-ext-composer-input'] !== undefined)[0]
    errTa.props.onChange({ target: { value: 'Sending now', style: {}, scrollHeight: 36 } })
    errTree = await flush(errEl)
    const errSendBtn = findAll(errTree, n => n.props?.['data-ext-send-btn'] !== undefined)[0]
    errSendBtn.props.onClick()
    errTree = await flush(errEl)
    const uploadsBeforeBlocked = refusedUploads.length
    const composerNode = findAll(errTree, n => n.props?.['data-ext-composer'] !== undefined)[0]
    composerNode.props.onDrop({ dataTransfer: { files: [{ name: 'late.pdf', size: 100, type: 'application/pdf' }] }, preventDefault: () => {} })
    const taWhileSending = findAll(errTree, n => n.props?.['data-ext-composer-input'] !== undefined)[0]
    taWhileSending.props.onPaste({ clipboardData: { items: [], files: [{ name: 'paste.pdf', size: 100, type: 'application/pdf' }] }, preventDefault: () => {} })
    errTree = await flush(errEl)
    assert.equal(refusedUploads.length, uploadsBeforeBlocked)
    resolveSend?.({ ok: true, runId: 'run_2', rootWorkId: 'w_ext_2', status: 'queued' })
    errTree = await flush(errEl)

    // bot/refused send error also shows the concrete message instead of owner sign-in copy.
    const sendErrEl = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_comp',
      paneLeft: 0,
      roster: baseRoster,
      actions: {
        ...baseActions,
        sendExternalThreadMessage: async () => {
          throw Object.assign(new Error('External access is disabled for this Bot'), { code: 'bot/refused' })
        },
      },
      useWork: sel => sel({ approvals: [] }),
    })
    let sendErrTree = await flush(sendErrEl)
    const sendErrTa = findAll(sendErrTree, n => n.props?.['data-ext-composer-input'] !== undefined)[0]
    sendErrTa.props.onChange({ target: { value: 'Hi', style: {}, scrollHeight: 36 } })
    sendErrTree = await flush(sendErrEl)
    findAll(sendErrTree, n => n.props?.['data-ext-send-btn'] !== undefined)[0].props.onClick()
    sendErrTree = await flush(sendErrEl)
    assert.ok(textOf(sendErrTree).includes('External access is disabled for this Bot'))
    assert.equal(textOf(sendErrTree).includes('Sign in as the DSH owner'), false)
  })
})

test('ExternalQuestionCard dismiss and ExternalThreadPane header Stop call cancelWork(rootWorkId)', async (t) => {
  const code = await loadBundle(`
    export { InboxPane } from './src/client/inbox.js'
    export { ExternalThreadPane } from './src/client/external-threads-viewer.js'
    export { ExternalQuestionCard } from './src/client/questions.js'
  `)
  const { React, flush, unmount } = makeStatefulReact()
  const mod = evalBundle(code, React)
  t.after(() => unmount())

  const extCtx = {
    threadId: 'thr_stop_q',
    threadKey: 'k-stop',
    callerId: 'alice',
    callerName: 'Alice',
    rootBotId: 'entry_1',
    rootWorkId: 'w_ext_stop_q',
    runId: 'run_stop_q',
    isSubDelegation: false,
  }
  const bot = { id: 'entry_1', name: '项目入口', sessionId: 'ses_entry_1', externalAccess: true }
  const extQuestion = {
    id: 'q_stop_1',
    waitId: 'wt_stop_1',
    version: 1,
    runId: 'run_stop_q',
    rootWorkId: 'w_ext_stop_q',
    threadId: 'thr_stop_q',
    botId: 'entry_1',
    sessionId: 'ses_ext_stop_q',
    question: 'Close this stale prompt?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multiSelect: false,
    allowCustom: true,
    askedAt: 1000,
    externalContext: extCtx,
  }
  const roster = {
    bots: [bot],
    byId: { entry_1: bot, ses_entry_1: bot },
    rooms: [],
    roomsById: {},
    externalThreads: [
      { threadId: 'thr_stop_q', botId: 'entry_1', callerName: 'Alice', threadKey: 'k-stop', sessionId: 'ses_ext_stop_q', rootWorkId: 'w_ext_stop_q', status: 'needs_input', updatedAt: 2000 },
    ],
    externalQuestions: { thr_stop_q: extQuestion },
    questions: {},
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [
        { id: 'question:wt_stop_1', kind: 'question', group: 'decide', ref: 'wt_stop_1', botId: 'entry_1', sessionId: 'ses_ext_stop_q', text: 'Close this stale prompt?', at: 1000, externalContext: extCtx },
      ],
    },
    prefs: {},
  }

  await withDom(async () => {
    // Without dismissExternalQuestion (even when cancelWork is passed), ExternalQuestionCard keeps Dismiss hidden.
    const noDismissTree = await flush(React.createElement(mod.ExternalQuestionCard, {
      question: extQuestion,
      bot,
      roster,
      actions: { answerExternalQuestion: async () => {}, cancelWork: async () => true },
    }))
    assert.equal(findAll(noDismissTree, n => n.type === 'button' && (n.props?.['aria-label'] === 'Stop' || n.props?.['aria-label'] === 'Dismiss question')).length, 0)

    // Multi-select ExternalQuestionCard never renders a destructive Skip button.
    const multiTree = await flush(React.createElement(mod.ExternalQuestionCard, {
      question: { ...extQuestion, multiSelect: true },
      bot,
      roster,
      actions: { answerExternalQuestion: async () => {}, dismissExternalQuestion: async () => ({ ok: true }) },
    }))
    assert.equal(findAll(multiTree, n => n.type === 'button' && textOf(n).trim() === 'Skip').length, 0)
    assert.equal(findAll(multiTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Stop').length, 1)

    // In InboxPane with dismissExternalQuestion, dismissing calls dismissExternalQuestion({ threadId, waitId, version }).
    const inboxCalls = []
    const inboxTree = await flush(React.createElement(mod.InboxPane, {
      paneLeft: 0,
      roster,
      actions: {
        closeInbox: () => {},
        openSession: () => {},
        answerExternalQuestion: async () => {},
        dismissExternalQuestion: async (payload) => { inboxCalls.push(payload); return { ok: true } },
      },
      useWork: sel => sel({ approvals: [] }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useSessionStatus: sel => sel(new Map()),
      useBrowserHolds: sel => sel({}),
    }))
    const dismissBtn = findAll(inboxTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Stop')[0]
    assert.ok(dismissBtn, 'InboxPane ExternalQuestionCard should render Stop button when dismissExternalQuestion is provided')
    dismissBtn.props.onClick()
    await flush(React.createElement(mod.InboxPane, {
      paneLeft: 0,
      roster,
      actions: {
        closeInbox: () => {},
        openSession: () => {},
        answerExternalQuestion: async () => {},
        dismissExternalQuestion: async (payload) => { inboxCalls.push(payload); return { ok: true } },
      },
      useWork: sel => sel({ approvals: [] }),
      useComputer: sel => sel({ asks: {}, holds: {} }),
      useSessionStatus: sel => sel(new Map()),
      useBrowserHolds: sel => sel({}),
    }))
    assert.deepEqual(inboxCalls, [{ threadId: 'thr_stop_q', waitId: 'wt_stop_1', version: 1 }])

    // ExternalThreadPane renders header Stop button for active needs_input thread, and hides it when readOnly.
    const paneCalls = []
    const paneEl = React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_stop_q',
      paneLeft: 0,
      roster,
      actions: {
        readExternalThreadMessages: async () => ({ items: [], cursor: 'c0', olderCursor: null, hasOlder: false, running: false }),
        answerExternalQuestion: async () => {},
        cancelWork: async (id) => { paneCalls.push(id); return true },
      },
      useWork: sel => sel({ approvals: [] }),
    })
    const paneTree = await flush(paneEl)
    const stopBtn = findAll(paneTree, n => n.type === 'button' && n.props?.['data-ext-stop-run'] === 'w_ext_stop_q')[0]
    assert.ok(stopBtn, 'ExternalThreadPane should render header Stop button for active thread')
    stopBtn.props.onClick()
    await flush(paneEl)
    assert.deepEqual(paneCalls, ['w_ext_stop_q'])

    const roPaneTree = await flush(React.createElement(mod.ExternalThreadPane, {
      bot,
      threadId: 'thr_stop_q',
      paneLeft: 0,
      roster,
      readOnly: true,
      actions: {
        readExternalThreadMessages: async () => ({ items: [], cursor: 'c0', olderCursor: null, hasOlder: false, running: false }),
        answerExternalQuestion: async () => {},
        cancelWork: async () => true,
      },
      useWork: sel => sel({ approvals: [] }),
    }))
    assert.equal(findAll(roPaneTree, n => n.props?.['data-ext-stop-run'] !== undefined).length, 0)
  })
})
