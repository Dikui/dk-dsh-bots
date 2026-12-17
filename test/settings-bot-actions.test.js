import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const bundled = (await build({
  stdin: {
    contents: [
      "export { TeamSidebar, AccountLauncher } from './src/client/sidebar.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

function loadComponents() {
  const Icon = props => h('svg', { 'data-icon': true, ...props })
  const primitives = {
    FishLogo: Icon,
    Button: ({ children, ...props }) => h('button', { type: 'button', ...props }, children),
    ConnectionIndicator: () => null,
    Modal: ({ open, children }) => (open === false ? null : h('div', { role: 'dialog' }, children)),
    Tooltip: ({ children }) => children ?? null,
    IconAgentPresetOutlineMedium: Icon,
    IconArchiveOutlineMedium: Icon,
    IconDownloadOutlineRegular: Icon,
    IconLoadingOutlineRegular: Icon,
    IconPersonalizationOutlineMedium: Icon,
    IconSettingsOutlineMedium: Icon,
    IconUserOutlineMedium: Icon,
  }
  const module = { exports: {} }
  runInNewContext(bundled, {
    module,
    exports: module.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    CSS: globalThis.CSS,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected module: ${id}`)
    },
  })
  return module.exports
}

function withDom(t, run) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.requestAnimationFrame = () => 0
  win.cancelAnimationFrame = () => {}

  const keys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame',
    'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const values = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  t.after(() => {
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })
  return run(dom)
}

test('useLandOnMainBot tolerates unready/partial actions without throwing and lands once landOn arrives', async (t) => {
  await withDom(t, async ({ window }) => {
    const { TeamSidebar } = loadComponents()
    const main = { id: 'bot-main', name: 'Chief', sessionId: 'bot-main', createdAt: 1 }
    const roster = {
      ready: true,
      mainBotId: 'bot-main',
      mainBotIds: ['bot-main'],
      bots: [main],
      byId: { 'bot-main': main },
      rooms: [],
      roomsById: {},
      agents: [],
      agentsById: {},
      agentOf: {},
      exchangeTurns: {},
      sections: [],
      prefs: {},
    }
    const ui = { unread: {}, leftDrawer: false, details: null, view: 'details', panelYield: false, bootFailed: false, renameSection: null, inbox: false, sectionFolds: {} }
    const sessions = { ids: [], byId: {} }
    const pick = value => selector => selector(value)
    const baseProps = {
      wide: true,
      useRoster: pick(roster),
      useUi: pick(ui),
      useSessions: pick(sessions),
      useSessionStatus: pick(new Map()),
      useSessionRetainInfo: (_part, selector) => selector({ retainedBy: { mainView: 0 } }),
      useRegistry: pick(0),
      useActivity: pick({}),
      useWork: pick({ rooms: {}, waiting: {}, bots: {}, approvals: [] }),
      useUpdate: pick({ phase: 'idle' }),
      useFrame: pick({ viewport: 1280, sidebarWidth: 260, collapsedWidth: 0, collapsed: false }),
      useSidebarPref: pick('open'),
      useBotCompletions: pick({}),
    }

    const container = window.document.getElementById('root')
    const errors = []
    const root = createRoot(container, {
      onCaughtError: err => errors.push(err),
      onUncaughtError: err => errors.push(err),
    })

    // 1. Mount with partial actions (missing `landOn`, `openSession`, `openSettings`): must not throw.
    act(() => {
      root.render(h(TeamSidebar, { ...baseProps, actions: { setSearch() {} } }))
    })
    await delay(460)
    assert.deepEqual(errors, [], 'partial actions must not throw TypeError in useLandOnMainBot')

    // 2. Re-render with complete actions: effect must re-arm and invoke `landOn` for mainBotId.
    const landed = []
    act(() => {
      root.render(h(TeamSidebar, {
        ...baseProps,
        actions: {
          landOn: (id, last, seq) => landed.push({ id, last, seq }),
          openSession: () => {},
          openSettings: () => {},
          navSeq: () => 1,
        },
      }))
    })
    await delay(460)
    assert.equal(landed.length, 1, 'landOn must fire once complete actions arrive')
    assert.equal(landed[0].id, 'bot-main')
    assert.deepEqual(errors, [])

    act(() => { root.unmount() })
  })
})

test('AccountLauncher falls back to seat openSettings when actions.openSettings is missing and guards seatAccount', async (t) => {
  await withDom(t, async ({ window }) => {
    const { AccountLauncher } = loadComponents()
    const opened = []
    const container = window.document.getElementById('root')
    const errors = []
    const root = createRoot(container, {
      onCaughtError: err => errors.push(err),
      onUncaughtError: err => errors.push(err),
    })

    act(() => {
      root.render(h(AccountLauncher, {
        seat: true,
        settingsOpen: false,
        openSettings: page => opened.push(page),
        actions: { unrelated() {} },
      }))
    })

    const btn = window.document.querySelector('button[aria-label="Account"]')
    assert.ok(btn, 'AccountLauncher button should render')
    act(() => {
      btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    const settingsItem = Array.from(window.document.querySelectorAll('[role="menuitem"]'))
      .find(el => el.textContent?.includes('Settings'))
    assert.ok(settingsItem, 'Settings menu item should render')
    act(() => {
      settingsItem.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    assert.deepEqual(opened, ['overview'], 'AccountLauncher must fall back to seat openSettings when actions.openSettings is missing')
    assert.deepEqual(errors, [])

    act(() => { root.unmount() })
  })
})
