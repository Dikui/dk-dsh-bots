import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const bundle = async (contents) => (await build({
  stdin: { contents, resolveDir: plugin },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

// A stand-in React that draws one tree with effects left out.
const react = {
  Component: class {}, createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useCallback: fn => fn, useRef: current => ({ current }), useMemo: make => make(), useId: () => 'id',
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value,
}
const load = (text) => {
  const module = { exports: {} }
  runInNewContext(text, {
    module, exports: module.exports,
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout, Promise,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : new Proxy({}, { get: (_, key) => key })),
  })
  return module.exports
}
const { SettingsDialog } = load(await bundle("export { SettingsDialog } from './src/client/settings.js'"))

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const textOf = node => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join('') : node?.props ? textOf(node.props.children) : '')
const roster = { byId: {}, roomsById: {}, bots: [], rooms: [], models: [], prefs: {} }
const harnessRequire = createRequire(`${plugin}/dev/harness/package.json`)
// The patch files are YAML; DSH's own parser reads them as a profile would.
const { parse } = harnessRequire('yaml')
const packageFile = (name, file) => harnessRequire.resolve(`${name}/package.json`).replace(/package\.json$/, file)

// defineStore as the engine implements it: state starts at init(), every action mutates a
// draft of it, and a mutation that changed the state swaps the snapshot and notifies.
// The mutation logic under test is DSH's own; only this plumbing is a stand-in.
function fakeDefineStore(spec) {
  return {
    create: () => {
      let snapshot = spec.init()
      const listeners = new Set()
      const instance = {
        getSnapshot: () => snapshot,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        actions: {},
      }
      for (const [name, mutate] of Object.entries(spec.actions)) {
        instance.actions[name] = (...args) => {
          const draft = { ...snapshot }
          mutate(draft, ...args)
          if (Object.keys(draft).some(key => draft[key] !== snapshot[key])) {
            snapshot = draft
            for (const listener of [...listeners]) listener()
          }
        }
      }
      return instance
    },
  }
}

// DSH's own settings shell, run as its browser module would: the child slots its
// `sidebar.settings` entry and its General section declare are the ones DS Bot never
// shadows in its place.
function dshShellDeclarations() {
  const source = readFileSync(packageFile('@deepseek-ai/dsh-client-ui-settings-general', 'lib/client.js'), 'utf8')
  let factory
  runInNewContext(source, { window: { __ModuleLoader__: { load: (row) => { factory = row.factory } } } })
  const stub = () => new Proxy(function () {}, { get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : stub()), apply: () => stub(), construct: () => stub() })
  const module = factory((name) => {
    if (name === 'react' || name === 'react/jsx-runtime') return react
    if (name === '@deepseek-ai/dsh-client-store') {
      return new Proxy({ defineStore: fakeDefineStore }, { get: (target, key) => (key in target ? target[key] : stub()) })
    }
    return stub()
  })
  const children = {}
  let seat
  const ctx = new Proxy({
    slots: {
      inject: (_, fn) => fn(),
      registerFactory: () => () => {},
      register: (options) => {
        Object.assign(children, options.children ?? {})
        if (options.name === 'sidebar.settings') seat = options
        return () => {}
      },
    },
    effect: fn => fn(),
    remote: { $host: { isLoopback: false } },
    remoteAccess: { whenAccess: (_, fn) => fn() },
    get: () => undefined,
  }, { get: (target, key) => (key in target ? target[key] : stub()) })
  module.apply(ctx)
  return { children, seat }
}

// Settings in Agent mode carries DS Bot's own rules only: the DSH page around it keeps its look.
const styles = load(await bundle("export { botOwnCss, SHELL_CSS } from './src/client/styles.js'\nexport { DSH_SHELL_CSS } from './src/client/styles-dsh.js'"))

test('the fork never takes over native settings child slots, including new DSH groups', () => {
  const { children, seat } = dshShellDeclarations()
  assert.ok(seat)
  assert.ok(Object.keys(children).some(name => name.startsWith('settings.general.')))
  const source = readFileSync(`${plugin}/src/client/index.js`, 'utf8')
  assert.doesNotMatch(source, /settings-shell\.js|installSettingsShell|SETTINGS_CHILDREN/)
  for (const name of Object.keys(children)) {
    assert.ok(!source.includes(`shadow('${name}'`), `must preserve native ${name}`)
  }
})

test('the fork leaves the DSH settings shell row owned by dsh-web-app', () => {
  // No overrides, removals or host registrations beyond Bots and its disabled preset.
  const ours = parse(readFileSync(`${plugin}/cordis.patch.yml`, 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ __jsExpr: value }) }],
  })
  const { plugins, description, order } = ours[0].insert[1].config
  assert.deepEqual(ours, [{ insert: [
    { id: 'dk-dsh-bots', name: 'dk-dsh-bots' },
    { id: 'preset-bots', name: '@deepseek-ai/dsh-agent-preset', disabled: true,
      config: { id: 'bots', name: 'bots', description, order, plugins } },
  ] }])
  assert.deepEqual(plugins.map(p => p.id), [
    'agent-instructions', 'time-context', 'tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search',
    'tool-jobs', 'tool-schedule', 'skill-filesystem', 'tool-skill', 'compaction', 'tool-web', 'present', 'tool-document',
  ])
  const compact = plugins.find(p => p.id === 'compaction')
  assert.deepEqual(compact.isolate, { compaction: true, toolResultPruner: true })
  assert.deepEqual(compact.config.map(p => p.name), ['@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-compaction-tool-result-pruner'])
  for (const row of plugins) {
    const expected = row.id === 'present' ? 'tool-present' : row.id
    assert.equal(row.name, row === compact ? 'cordis:group' : `@deepseek-ai/dsh-${expected}`)
  }
})

// The dialog with DSH's ledger: renderSlot answers with a marker naming what it drew.
function dialog({ page = 'general', id = null, sections, items = [], actions = {}, preferences } = {}) {
  const calls = []
  const drawn = []
  const dsh = {
    sections: sections ?? [{ id: 'general', order: 0, label: 'General' }, { id: 'models', order: 10, label: 'Models' }, { id: 'plugins', order: 15, label: 'Plugins' }],
    items,
    preferences,
    renderSlot: (name, owner, opts) => { drawn.push([name, opts?.only ?? null]); return { type: 'slot', props: { name, only: opts?.only ?? null } } },
  }
  const all = { closeSettings: () => calls.push('close'), openSettings: (...args) => calls.push(args), ...actions }
  const tree = SettingsDialog({ page, id, roster, actions: all, dsh })
  return { tree, calls, drawn }
}
const navLabels = tree => walk(walk(tree, node => node.type === 'nav')[0], node => node.type === 'button').map(textOf)

test('one Settings: DS Bot\'s grouped pages without Harness settings or removed desktop pages', () => {
  const labels = navLabels(dialog().tree)
  assert.ok(!labels.includes('Harness settings'))
  assert.ok(!labels.includes('Account'))
  assert.deepEqual(labels, ['Overview', 'General', 'Models', 'Team', 'Tools', 'External Access', 'Usage'])
  const usage = dialog({ page: 'usage', id: 'owner:b1' })
  const [page] = walk(usage.tree, node => node.type?.name === 'UsagePage')
  assert.equal(page.props.focusId, 'owner:b1')
})

test('legacy provider links land on the read-only DSH catalog', () => {
  for (const route of ['provider:relay', 'new:openrouter', 'custom', 'add', 'advanced']) {
    const page = dialog({ page: 'models', id: route })
    assert.ok(walk(page.tree, node => node.type?.name === 'DshModelsPage').length > 0)
    assert.equal(walk(page.tree, node => node.type?.name === 'ProviderPage').length, 0)
    assert.ok(!page.drawn.some(([name, only]) => name === 'settings.section' && only === 'models'))
  }
})

test('DSH\'s General rows join New Bots (permission), Basics (look + language), and Advanced (rest)', () => {
  const items = [{ id: 'permission', order: -20 }, { id: 'language', order: 0 }, { id: 'appearance', order: 10 }, { id: 'font-size', order: 11 }, { id: 'developer-tools', order: 15 }]
  const only = node => walk(node, item => item.type === 'slot').map(item => item.props.only)
  const [general] = walk(dialog({ page: 'general', items }).tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const generalSections = general.type({ ...general.props, openAdvanced: true }).filter(Boolean)
  assert.deepEqual(only(generalSections.find(node => node.props.key === 'new-bots')), ['permission'])
  assert.deepEqual(only(generalSections.find(node => node.props.key === 'basics')), ['language', 'appearance', 'font-size'])
  assert.deepEqual(only(generalSections.find(node => node.props.key === 'more')), ['developer-tools'])
})

test('DS Bot draws known General selectors, while unrelated DSH rows keep their public slots', () => {
  const ids = ['language', 'transcript-view', 'link-opening', 'composer-enter', 'performance-usage', 'permission']
  const { tree, drawn } = dialog({ items: [...ids, 'another-plugin'].map(id => ({ id })), preferences: {} })
  const [general] = walk(tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const sections = general.type({ ...general.props, openAdvanced: true })
  const drawnIds = walk(sections, node => typeof node.type === 'function' && node.type.name === 'SettingsPreferences').map(node => node.props.id)
  assert.deepEqual([...drawnIds].sort(), [...ids].sort())
  assert.ok(drawn.some(([name, only]) => name === 'settings.general.item' && only === 'another-plugin'))
  assert.ok(!drawn.some(([name, only]) => name === 'settings.general.item' && ids.includes(only)))
})

test('header actions from DSH and plugins sit beside the title', () => {
  assert.ok(dialog().drawn.some(([name]) => name === 'settings.action'))
})

test('General settings puts the Classic Agent mode switch at top level (outside Advanced)', () => {
  const calls = []
  const tree = SettingsDialog({
    page: 'general', id: null, roster,
    actions: { closeSettings() {}, openSettings() {}, setSurface: mode => calls.push(mode) },
  })
  const [general] = walk(tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const [row] = walk(general.type({ ...general.props, openAdvanced: false }), node => node.props?.label === 'Classic Agent mode')
  assert.ok(row !== undefined, 'Classic Agent mode must be visible without expanding Advanced')
  const [button] = walk(row, node => node.type === 'button' && textOf(node) === 'Switch')
  button.props.onClick()
  assert.deepEqual(calls, ['agent'])
})

test('settings slot icons take precedence over legacy plugin nav decorators', () => {
  assert.match(styles.SHELL_CSS, /\.bt-settings-item:has\(>\.bt-settings-icon\)::before\{content:none!important\}/)
  assert.match(styles.DSH_SHELL_CSS, /\.bt-settings-icon>\[data-slot="settings\.section\.icon"\]>svg\{display:block!important\}/)
})

test('the Agent-mode sheet keeps DS Bot\'s own rules and drops the shell overrides', () => {
  const css = `body{--bt-ink:#111;-webkit-tap-highlight-color:transparent}
[class*="_footArea"]{display:grid}
.bt-row,[class*="_trigger"] span{color:red}
@media (max-width:600px){.bt-a{gap:2px}[class*="_x"]{gap:0}}
@keyframes bt-spin{to{rotate:1turn}}
body[data-bt-motion=lively] .bt-mark{animation:none}`
  const own = styles.botOwnCss(css)
  assert.match(own, /^body\{--bt-ink:#111\}$/m)
  assert.doesNotMatch(own, /class\*=|tap-highlight/)
  assert.match(own, /^\.bt-row\{color:red\}$/m)
  assert.match(own, /@media \(max-width:600px\)\{\.bt-a\{gap:2px\}\n\}/)
  assert.match(own, /@keyframes bt-spin/)
  assert.match(own, /body\[data-bt-motion=lively\] \.bt-mark\{animation:none\}/)
  const shellOwn = styles.botOwnCss(styles.SHELL_CSS)
  assert.doesNotMatch(shellOwn, /class\*=/)
  assert.match(shellOwn, /\.bt-settings-nav\{/)
  assert.match(shellOwn, /body\[data-ds-dark-theme\]\{--bt-im-telegram:/)
})

test('in Agent mode, General offers the way back to Bot mode', () => {
  const calls = []
  const tree = SettingsDialog({
    page: 'general', id: null, roster,
    actions: { closeSettings() {}, openSettings() {}, surfaceMode: () => 'agent', setSurface: mode => calls.push(mode) },
  })
  const [general] = walk(tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const [row] = walk(general.type(general.props), node => node.props?.label === 'Bot mode')
  walk(row, node => node.type === 'button' && textOf(node) === 'Switch')[0].props.onClick()
  assert.deepEqual(calls, ['bot'])
})
