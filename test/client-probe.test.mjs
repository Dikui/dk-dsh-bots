import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = readFileSync(path.join(rootDir, 'client.js'), 'utf8')

function loadClientModule() {
  let loaded = null
  const windowStub = {
    __ModuleLoader__: {
      load(entry) { loaded = entry },
    },
    addEventListener() {},
    removeEventListener() {},
  }
  const styleNodes = []
  const documentStub = {
    visibilityState: 'visible',
    head: {
      querySelector(sel) {
        return styleNodes.find((n) => n.attrs['data-dk-dsh-bots-style'] && sel.includes(n.attrs['data-dk-dsh-bots-style'])) || null
      },
      appendChild(node) {
        node.parentNode = this
        styleNodes.push(node)
      },
      removeChild(node) {
        const idx = styleNodes.indexOf(node)
        if (idx !== -1) styleNodes.splice(idx, 1)
        node.parentNode = null
      },
    },
    createElement(tag) {
      return {
        tagName: tag,
        attrs: {},
        textContent: '',
        setAttribute(k, v) { this.attrs[k] = v },
        removeAttribute(k) { delete this.attrs[k] },
      }
    },
    addEventListener() {},
    removeEventListener() {},
    _styleNodes: styleNodes,
  }
  const fn = new Function('window', 'document', 'localStorage', clientSource)
  const storeMem = new Map()
  const ls = {
    getItem: (k) => (storeMem.has(k) ? storeMem.get(k) : null),
    setItem: (k, v) => { storeMem.set(k, String(v)) },
  }
  fn(windowStub, documentStub, ls)
  return { loaded, documentStub }
}

function makeReactStub() {
  const states = new Map()
  let hookCursor = 0
  let currentKey = 'root'
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) },
  })
  const React = {
    createElement,
    Fragment: Symbol('Fragment'),
    useState(init) {
      const k = `${currentKey}:${hookCursor++}`
      if (!states.has(k)) states.set(k, typeof init === 'function' ? init() : init)
      return [states.get(k), (v) => states.set(k, typeof v === 'function' ? v(states.get(k)) : v)]
    },
    useRef(init) { return { current: init } },
    useMemo(fn) { return fn() },
    useEffect() {},
    useSyncExternalStore(_sub, getSnap) { return getSnap() },
    renderNode(Comp, props = {}, key = 'node') {
      currentKey = key
      hookCursor = 0
      const el = typeof Comp === 'function' ? Comp(props) : Comp
      return expandTree(el)
    },
  }
  function expandTree(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) return node
    if (Array.isArray(node)) return node.map((c) => expandTree(c, depth + 1))
    if (typeof node.type === 'function') {
      return expandTree(node.type(node.props || {}), depth + 1)
    }
    if (node.props?.children) {
      return {
        ...node,
        props: {
          ...node.props,
          children: node.props.children.map((c) => expandTree(c, depth + 1)),
        },
      }
    }
    return node
  }
  return React
}

function collectNodes(tree, pred) {
  const hits = []
  const visit = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (pred(n)) hits.push(n)
    if (n.props?.children) visit(n.props.children)
  }
  visit(tree)
  return hits
}

function makeMockCtx({ sessionId = 'std-session-1' } = {}) {
  const slotEntries = new Map()
  // Simulate built-in DSH sidebar & conversation.session.header occupants at priority 0
  slotEntries.set('sidebar', [{ options: { name: 'sidebar', priority: 0 }, registrant: 'ui-sidebar' }])
  slotEntries.set('conversation.session.header', [{ options: { name: 'conversation.session.header', priority: 0 }, registrant: 'ui-conversation' }])

  const effectDisposers = []
  const rightTabRegistrations = []
  const layoutCalls = []
  const rightOpenCalls = []
  let activeSessionId = sessionId
  const ids = [sessionId]
  const sessions = {
    list: { getSnapshot: () => ({ ids, byId: Object.fromEntries(ids.map(id => [id, {
      retainedBy: id === activeSessionId ? { mainView: 1 } : {}, cwd: '/test',
    }])) }) },
    async create({ workspaceId, agentPreset }) {
      assert.equal(workspaceId, 'test-workspace')
      assert.equal(agentPreset, 'dk-bot')
      const id = `native-${ids.length}`
      ids.push(id)
      return id
    },
    async using(id, options, fn) {
      assert.ok(ids.includes(id))
      return fn({ sessionId: id })
    },
  }

  const ctx = {
    // Cordis rejects direct reads of services outside the client inject list.
    get locale() { throw new Error('cannot get property "locale" without inject') },
    slots: {
      entries(name) { return slotEntries.get(name) || [] },
      register(options, component) {
        const list = slotEntries.get(options.name) || []
        const entry = { options, component, registrant: 'dk-dsh-bots' }
        list.push(entry)
        slotEntries.set(options.name, list)
        return () => {
          const cur = slotEntries.get(options.name) || []
          const idx = cur.indexOf(entry)
          if (idx !== -1) cur.splice(idx, 1)
        }
      },
      inject(slotName, fn) {
        const dispose = fn()
        return () => { if (typeof dispose === 'function') dispose() }
      },
    },
    inject(_deps, cb) {
      const injected = {
        sidebarRight: {
          openTab(kind, opts) { rightOpenCalls.push({ kind, opts }) },
        },
        sidebarRightTabs: {
          register(spec) {
            rightTabRegistrations.push(spec)
            return () => {
              const i = rightTabRegistrations.indexOf(spec)
              if (i !== -1) rightTabRegistrations.splice(i, 1)
            }
          },
        },
        slots: ctx.slots,
        effect(fn) {
          const clean = fn()
          if (typeof clean === 'function') effectDisposers.push(clean)
        },
      }
      cb(injected)
    },
    get(svc) {
      if (svc === 'locale') return {
        register(ns, dictionaries) {
          this[ns] = dictionaries.zh
          return () => { delete this[ns] }
        },
        subscribe: () => () => {},
        bind(ns) {
          return (key, params = {}) => this[ns][key].replace(/\{(\w+)\}/g, (_, name) => params[name])
        },
      }
      if (svc === 'layout') return {
        selectPanel(id) {
          if (id === 'conversation') throw new Error('unregistered panel')
          layoutCalls.push(['selectPanel', id])
        },
        toggleSidebar() { layoutCalls.push(['toggleSidebar']) },
      }
      if (svc === 'sessions') return sessions
      if (svc === 'workspaces') return { list: { getSnapshot: () => ({ items: [{ workspaceId: 'test-workspace', sessionIds: ids }] }) } }
      if (svc === 'uiWorkspace') return {
        selection: { getSnapshot: () => ({ sessionId: activeSessionId }) },
        openSession(id) { activeSessionId = id },
      }
      if (svc === 'sidebarRight') return {
        openTab(kind, opts) { rightOpenCalls.push({ kind, opts }) },
      }
      return undefined
    },
    effect(fn) {
      const clean = fn()
      if (typeof clean === 'function') effectDisposers.push(clean)
    },
    _setSessionId(sid) { activeSessionId = sid },
    _slotEntries: slotEntries,
    _rightTabRegistrations: rightTabRegistrations,
    _layoutCalls: layoutCalls,
    _rightOpenCalls: rightOpenCalls,
    _dispose() {
      while (effectDisposers.length) effectDisposers.pop()()
    },
  }
  return ctx
}

test('client.js complies with DS-Bot dual-surface architecture, zero ui-primitives, and full disposal', async () => {
  assert.equal(/require\(['"]@deepseek-ai\/dsh-client-ui-primitives/.test(clientSource), false, 'must NOT import ui-primitives')
  assert.equal(clientSource.includes('@deepseek-ai/dsh-client-ui-primitives'), false, 'zero references to ui-primitives')

  const { loaded, documentStub } = loadClientModule()
  assert.equal(loaded.id, 'dk-dsh-bots')

  const React = makeReactStub()
  const plugin = loaded.factory((id) => {
    if (id === 'react') return React
    throw new Error(`Unexpected require: ${id}`)
  })

  assert.equal(plugin.PLUGIN_ID, 'dk-dsh-bots')
  assert.ok(plugin.__test)

  const ctx = makeMockCtx({ sessionId: 'ordinary-standard-session' })
  plugin.apply(ctx)

  // Never touches removed probe slots
  assert.equal(ctx._slotEntries.has('sidebar.session.action'), false)
  assert.equal(ctx._slotEntries.has('sidebar.panellist'), false)

  // Default Agent mode: FooterModeTrigger is mounted; sidebar & conversation.session.header are NOT shadowed
  const footerEntry = ctx._slotEntries.get('sidebar.footer.action')?.find((e) => e.options.id === 'dk-dsh-bots:footer-trigger')
  assert.ok(footerEntry, 'footer trigger mounted in sidebar.footer.action')
  assert.equal(ctx._slotEntries.get('sidebar').length, 1, 'sidebar not shadowed in agent mode')
  assert.equal(ctx._slotEntries.get('conversation.session.header').length, 1, 'header not shadowed in agent mode')
  assert.equal(documentStub._styleNodes.some((s) => s.attrs['data-dk-dsh-bots-style'] === 'shell'), true)
  assert.equal(documentStub._styleNodes.some((s) => s.attrs['data-dk-dsh-bots-style'] === 'conversation'), false)

  // Footer button renders in agent mode
  const footerTree = React.renderNode(footerEntry.component, { wide: true }, 'footer')
  const footerBtns = collectNodes(footerTree, (n) => n.props?.['data-dk-bots-entry'] === 'footer')
  assert.equal(footerBtns.length, 1)
  for (const button of [footerBtns[0], React.renderNode(footerEntry.component, { wide: false }, 'footer-rail')]) {
    assert.equal(button.props['aria-label'], '助手 · 待处理：3')
    assert.equal(collectNodes(button, (n) => n.props?.children?.includes('助手')).length, 0)
    const badge = collectNodes(button, (n) => n.props?.className === 'bt-footer-badge')[0]
    assert.equal(badge.props.children[0], '3', 'two unfinished requests and one pending approval')
  }

  // SessionHeaderPill returns null on ordinary standard session!
  const headerPillEntry = ctx._slotEntries.get('conversation.session.header.actions')?.find((e) => e.options.id === 'dk-dsh-bots:session-header-pill')
  assert.ok(headerPillEntry)
  const pillOnStd = React.renderNode(headerPillEntry.component, { sessionId: 'ordinary-standard-session' }, 'pill-std')
  assert.equal(pillOnStd, null, 'SessionHeaderPill returns null for non-bot standard sessions')

  // Simulate opening DetailsDrawer '新对话' so a bot session exists locally, then verify SessionHeaderPill renders ONLY for it
  const drawerPre = React.renderNode(ctx._slotEntries.get('sidebar.right.pane.tab')?.[0].component, {}, 'drawer-pre')
  const newSessBtn = collectNodes(drawerPre, (n) => n.type === 'button' && n.props?.className === 'bt-round bt-round-solid')[0]
  await newSessBtn.props.onClick()
  const activeBotSid = ctx.get('uiWorkspace').selection.getSnapshot().sessionId
  assert.equal(activeBotSid, 'native-1')
  const pillOnBot = React.renderNode(headerPillEntry.component, { sessionId: activeBotSid }, 'pill-bot')
  assert.equal(collectNodes(pillOnBot, (n) => n.props?.['data-dk-bots-session-pill']).length, 1, 'SessionHeaderPill renders for dk-bot sessions')
  assert.equal(React.renderNode(headerPillEntry.component, { sessionId: 'another-standard-session' }, 'pill-std-2'), null)

  // Switching to Bot mode mounts sidebar & header shadow at strictly lower priority + CONVERSATION_CSS
  footerBtns[0].props.onClick()
  assert.equal(ctx._slotEntries.get('sidebar').length, 2)
  const shadowSidebar = ctx._slotEntries.get('sidebar').find((e) => e.options.id === 'dk-dsh-bots:sidebar-shadow')
  assert.ok(shadowSidebar.options.priority < 0, 'sidebar shadow priority < 0')
  const shadowHeader = ctx._slotEntries.get('conversation.session.header').find((e) => e.options.id === 'dk-dsh-bots:header-shadow')
  assert.ok(shadowHeader.options.priority < 0, 'header shadow priority < 0')
  assert.equal(documentStub._styleNodes.some((s) => s.attrs['data-dk-dsh-bots-style'] === 'conversation'), true)

  // Footer returns null in bot mode
  assert.equal(React.renderNode(footerEntry.component, { wide: true }, 'footer-bot'), null)

  // Botswana/Main tile & Bot sidebar rows render with SVG 3D SDF avatars
  const sidebarTree = React.renderNode(shadowSidebar.component, { collapsed: false, drawer: false }, 'sidebar-tree')
  const svgs = collectNodes(sidebarTree, (n) => n.type === 'svg')
  assert.ok(svgs.length >= 4, 'renders SVG 3D SDF avatars in Bot sidebar')

  // Right sidebar tab & DetailsDrawer 4-tab Segmented control
  assert.equal(ctx._rightTabRegistrations.length, 1)
  const drawerEntry = ctx._slotEntries.get('sidebar.right.pane.tab')?.[0]
  const drawerTree = React.renderNode(drawerEntry.component, {}, 'drawer-tree')
  const tabs = collectNodes(drawerTree, (n) => n.props?.role === 'tab')
  assert.equal(tabs.length, 4, 'DetailsDrawer renders 4 Segmented tabs')
  tabs[1].props.onClick() // Switch to Memory tab
  const drawerAfterTab = React.renderNode(drawerEntry.component, {}, 'drawer-tree')
  const memSearch = collectNodes(drawerAfterTab, (n) => n.type === 'input' && n.props?.type === 'search')
  assert.equal(memSearch.length, 1, 'Memory tab renders live search bar')

  // Main inbox & dialog overlay present
  assert.equal(ctx._slotEntries.get('main')?.[0]?.options?.key, 'dk-dsh-bots-inbox')
  assert.equal(ctx._slotEntries.get('shell.overlay')?.[0]?.options?.id, 'dk-dsh-bots:dialog-overlay')

  // Exit back to Agent mode cleanly removes sidebar/header shadow and CONVERSATION_CSS
  const exitBtn = collectNodes(sidebarTree, (n) => n.props?.['data-dk-bots-exit'] === 'agent')[0]
  exitBtn.props.onClick()
  assert.equal(ctx._slotEntries.get('sidebar').length, 1, 'sidebar restored on exit to agent mode')
  assert.equal(ctx._slotEntries.get('conversation.session.header').length, 1, 'header restored on exit to agent mode')
  assert.equal(documentStub._styleNodes.some((s) => s.attrs['data-dk-dsh-bots-style'] === 'conversation'), false)

  // Full plugin disposal removes remaining slots, rightbar tabs, styles, and RAF clock
  ctx._dispose()
  assert.equal(ctx._slotEntries.get('sidebar.footer.action')?.length ?? 0, 0)
  assert.equal(ctx._slotEntries.get('conversation.session.header.actions')?.length ?? 0, 0)
  assert.equal(ctx._slotEntries.get('main')?.length ?? 0, 0)
  assert.equal(ctx._slotEntries.get('shell.overlay')?.length ?? 0, 0)
  assert.equal(ctx._rightTabRegistrations.length, 0)
  assert.equal(documentStub._styleNodes.length, 0)
  assert.equal(plugin.__test.getActiveClockCount(), 0)
})

test('Bots dock native content only on bound sessions and release the shell on exit', async () => {
  const { loaded } = loadClientModule()
  const React = makeReactStub()
  const ctx = makeMockCtx()
  loaded.factory(() => React).apply(ctx)
  const entries = name => ctx._slotEntries.get(name) || []
  try {
    assert.equal(entries('main.conversation').length, 0)
    const pending = React.renderNode(entries('sidebar.footer.action')[0].component).props.onClick()
    const [shell] = entries('main.conversation')
    assert.equal(shell.options.children, undefined, 'the host already owns conversation.header')
    const [hint] = entries('conversation.input.placeholder')
    const calls = []
    const render = (sessionId, extra = {}) => React.renderNode(shell.component, {
      sessionId, useSession: select => select({ blank: true, openState: 'open', ...extra }),
      useConversation: select => select({ activeTargets: new Set() }),
      renderFactorySlot(name, props) { calls.push({ name, ...props }); return name },
    }, 'chat')
    const hasWelcome = tree => collectNodes(tree, n => n.props?.className === 'bt-welcome').length
    assert.equal(collectNodes(render('std-session-1'), n => n.props?.inert).length, 1)
    await pending
    const sessionId = ctx.get('uiWorkspace').selection.getSnapshot().sessionId
    assert.equal(sessionId, 'native-1')
    assert.equal(hasWelcome(render('std-session-1')), 1)
    assert.equal(calls.length, 0)
    assert.equal(hint.options.select({ sessionId: 'std-session-1' }), null)
    const matched = hint.options.select({ sessionId })
    assert.equal(matched.id, 'main-bot')
    assert.equal(hint.component({ matched }), '发送消息给 主助手')
    assert.equal(hasWelcome(render(sessionId)), 1)
    assert.equal(hasWelcome(render(sessionId, { running: true })), 0)
    assert.equal(hasWelcome(render(sessionId, { pendingInteraction: {} })), 0)
    assert.equal(hasWelcome(render(sessionId, { blank: false })), 0)
    assert.equal(calls.length, 4)
    assert.ok(calls.every(c => c.name === 'conversation.content' && c.hero === false && c.phase === 'active' && c.variant === 'main'))
    const sidebar = React.renderNode(entries('sidebar').at(-1).component, {})
    collectNodes(sidebar, n => n.props?.['data-dk-bots-exit'])[0].props.onClick()
    assert.equal(entries('main.conversation').length, 0)
    assert.equal(entries('conversation.input.placeholder').length, 0)
  } finally { ctx._dispose() }
})

test('Bot navigation confirms the main view, isolates blanks and ignores late completions', async () => {
  const { loaded } = loadClientModule()
  const React = makeReactStub()
  const ctx = makeMockCtx()
  const plugin = loaded.factory(() => React)
  plugin.apply(ctx)
  try {
    const entry = (slot, id) => ctx._slotEntries.get(slot).find(e => e.options.id === `dk-dsh-bots:${id}`).component
    React.renderNode(entry('sidebar.footer.action', 'footer-trigger'), { wide: true }, 'enter').props.onClick()
    const sidebar = entry('sidebar', 'sidebar-shadow')
    const header = entry('conversation.session.header', 'header-shadow')
    const rows = () => collectNodes(React.renderNode(sidebar, {}, 'bots'), n => n.props?.className === 'bt-row')
    const active = () => ctx.get('uiWorkspace').selection.getSnapshot().sessionId
    const island = () => React.renderNode(header, { sessionId: active() }, 'header')
    const sessions = ctx.get('sessions')
    const create = sessions.create
    sessions.create = async () => { throw new Error('creation failed') }
    await rows()[2].props.onClick()
    assert.equal(active(), 'std-session-1')
    assert.equal(island().props['data-dk-bots-island'], undefined)
    assert.match(island().props.children[0], /^无法打开助手会话：/)
    assert.doesNotMatch(island().props.children[0], /creation failed/)
    sessions.create = create
    const get = ctx.get.bind(ctx)
    ctx.get = key => key === 'uiWorkspace' ? { ...get(key), openSession() {} } : get(key)
    await rows()[2].props.onClick()
    assert.match(island().props.children[0], /主窗口未切换/)
    ctx.get = get
    const slow = Promise.withResolvers()
    sessions.create = async opts => { await slow.promise; return create(opts) }
    const first = rows()[0].props.onClick()
    sessions.create = create
    await rows()[2].props.onClick()
    const repo = active()
    slow.resolve()
    await first
    assert.equal(active(), repo)
    assert.equal(island().props['data-dk-bots-island'], 'repo-watcher')
    await rows()[1].props.onClick()
    assert.notEqual(active(), repo)
    assert.equal(island().props['data-dk-bots-island'], 'writer-bot')
    await rows()[2].props.onClick()
    assert.equal(active(), repo)
    assert.equal(rows()[2].props['aria-current'], 'page')
  } finally { ctx._dispose() }
})
