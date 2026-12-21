import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: "export * from './src/client/model-menu.js'\nexport { stepMenuFocus } from './src/client/motion.js'\nexport { makeTailContext } from './src/client/request-registry.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const sandbox = {
  document: { activeElement: null },
  module, exports: module.exports,
  require: name => {
    const platform = {
      react: { Fragment: 'fragment', createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx }, useContext: ctx => ctx.value, useMemo: make => make(), useCallback: fn => fn, useId: () => 'dv-id', useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(), 
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: initial => [initial, () => {}],
        useEffect: () => {},
        useRef: initial => ({ current: initial }),
      },
      'react-dom': {},
      '@deepseek-ai/dsh-client-ui-primitives': {},
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
}
runInNewContext(bundle.outputFiles[0].text, sandbox)
const { groupModels, ModelChoiceTail, effortStops, EffortBar, stepMenuFocus, ModelRows, ModelGroupList, makeTailContext } = module.exports

const EXPAND_NAMES = new Set(['DeepView', 'PendingFrame', 'SettledFrame', 'DeepViewOptions', 'DeepViewFields', 'DeepViewActions'])
function nodes(tree, match) {
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, match))
  if (!tree || typeof tree !== 'object') return []
  if (typeof tree.type === 'function' && EXPAND_NAMES.has(tree.type.name)) {
    return nodes(tree.type({ ...tree.props, children: tree.children }), match)
  }
  return [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))]
}

// `harness`: the window has Settings and DSH's onboarding editors to send the user to.
function dock(models, { model, ready = true, harness = true } = {}) {
  const picked = []
  const bot = { id: 'chief', name: 'Chief', model }
  const roster = { ready, byId: { chief: bot }, models, defaultModel: models[0]?.ref }
  const tree = ModelChoiceTail({
    ctx: makeTailContext({
      sessionId: bot.id,
      hooks: { useRoster: select => select(roster) },
      actions: {
        updateBot: (id, patch) => { picked.push([id, patch.model]); return Promise.resolve() },
        ...(harness ? { openSettings: () => {}, openHarnessOnboarding: () => {} } : {}),
      },
    }),
  })
  return { tree, picked }
}

const textOf = node => (Array.isArray(node)
  ? node.map(textOf).join('')
  : typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : node && typeof node === 'object'
      ? (node.children ?? []).map(textOf).join('')
      : '')

const models = [
  { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Flash' },
  { ref: 'local/flash', provider: 'local', providerName: 'Ollama', name: 'DeepSeek Flash' },
  { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Pro' },
]

test('the first model choice shows provider groups and keeps each model route', () => {
  const { tree, picked } = dock(models)
  const groups = nodes(tree, node => node.props.className === 'bt-q-group')
  assert.deepEqual(groups.map(group => group.props['aria-label']), ['DeepSeek', 'Ollama'])
  assert.deepEqual(groups.map(group => textOf(nodes(group, node => node.props.className === 'bt-q-group-label')[0])), ['DeepSeek', 'Ollama'])
  const buttons = groups.map(group => nodes(group, node => node.type === 'button'))
  assert.deepEqual(buttons.map(list => list.map(button => textOf(nodes(button, n => n.props.className === 'bt-q-label')[0]))), [['DeepSeek Flash', 'DeepSeek Pro'], ['DeepSeek Flash']])
  assert.match(buttons[0][0].props.title, /official\/flash.*Harness default/)
  buttons[1][0].props.onClick()
  buttons[0][0].props.onClick()
  assert.deepEqual(picked, [['chief', 'local/flash'], ['chief', 'official/flash']])
  assert.equal(nodes(tree, node => node.type === 'button' && textOf(node).includes('Manage models')).length, 1)
})

test('providers with the same display name stay distinct, and unnamed providers use their id', () => {
  const entries = [
    { ...models[0], providerName: 'Cloud' },
    { ...models[1], providerName: 'Cloud' },
    { ref: 'custom/flash', provider: 'custom', name: 'Flash' },
  ]
  const groups = groupModels(entries)
  assert.deepEqual(Array.from(groups, ([label, list]) => [label, Array.from(list, model => model.ref)]), [
    ['Cloud (official)', ['official/flash']],
    ['Cloud (local)', ['local/flash']],
    ['custom', ['custom/flash']],
  ])
})

test('an unavailable model offers the same provider groups', () => {
  const { tree } = dock(models, { model: 'gone/flash' })
  assert.deepEqual(nodes(tree, node => node.props.className === 'bt-q-group').map(group => group.props['aria-label']), ['DeepSeek', 'Ollama'])
  assert.ok(textOf(nodes(tree, node => node.props.className === 'bt-q-title')[0]).includes('not available anymore'))
})

test('an empty catalog offers setup choices, and a ready model needs no choice dock', () => {
  const { tree } = dock([])
  assert.deepEqual(nodes(tree, node => node.type === 'button').map(button => textOf(nodes(button, n => n.props.className === 'bt-q-label')[0] ?? button)), [
    'Enter a DeepSeek API key', 'Open settings to set up a custom model',
  ])
  assert.equal(dock(models, { model: models[0].ref }).tree, null)
  assert.equal(dock(models, { ready: false }).tree, null)
})

test('without DSH\'s own settings, the choice offers no way into them', () => {
  const buttons = tree => nodes(tree, node => node.type === 'button').map(button => textOf(nodes(button, n => n.props.className === 'bt-q-label')[0] ?? button))
  assert.deepEqual(buttons(dock(models, { harness: false }).tree), ['DeepSeek Flash', 'DeepSeek Pro', 'DeepSeek Flash'])
  assert.deepEqual(buttons(dock([], { harness: false }).tree), [])
})

test('the Thinking section always offers Default, so a picked level can be cleared', () => {
  const efforts = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]
  // Selector stops use the model's levels when defaultEffort is known (reset clears to Default),
  // and include a leading Default stop when the provider did not name one.
  // Array.from: the stops come from the bundle's realm, whose arrays are not this one's.
  assert.equal(effortStops({ efforts: [] }).length, 0)
  assert.deepEqual(Array.from(effortStops({ efforts, defaultEffort: 'high' }), row => row.effort), ['low', 'high'])
  assert.deepEqual(Array.from(effortStops({ efforts }), row => row.effort), [undefined, 'low', 'high'])
  const picked = []
  const bar = EffortBar({ reasoning: { efforts, defaultEffort: 'high' }, current: 'low', onPick: value => picked.push(value) })
  const levels = nodes(bar, node => node.props.role === 'radio')
  assert.deepEqual(levels.map(level => level.props['aria-checked']), [true, false])
  assert.equal(levels[0].children[0], 'Low')
  levels[1].props.onClick()
  const reset = nodes(bar, node => node.props.className === 'bt-effort-reset')[0]
  reset.props.onClick()
  assert.deepEqual(picked, ['high', undefined])
})

test('the selector normalizes the levels a CLI reports in reverse order, weakest first', () => {
  // Grok reports its thought levels strongest first (xhigh → high → medium → low);
  // the selector reads array order as left-to-right strength, so they must be re-sorted.
  const reversed = ['xhigh', 'high', 'medium', 'low'].map(id => ({ id, name: id }))
  assert.deepEqual(Array.from(effortStops({ efforts: reversed }), row => row.effort), [undefined, 'low', 'medium', 'high', 'xhigh'])
  // A named default drops the leading Default stop, but the order still normalizes.
  assert.deepEqual(Array.from(effortStops({ efforts: reversed, defaultEffort: 'high' }), row => row.effort), ['low', 'medium', 'high', 'xhigh'])
  // The full standard ladder orders by meaning, not by position or alphabet.
  const ladder = ['max', 'low', 'off', 'xhigh', 'none', 'medium', 'minimal', 'high'].map(id => ({ id, name: id }))
  assert.deepEqual(Array.from(effortStops({ efforts: ladder }), row => row.effort), [undefined, 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  // Unknown levels keep their relative order and sit behind every known one.
  const mixed = ['fast', 'high', 'slow', 'low'].map(id => ({ id, name: id }))
  assert.deepEqual(Array.from(effortStops({ efforts: mixed }), row => row.effort), [undefined, 'low', 'high', 'fast', 'slow'])
  // A purely custom ladder keeps the CLI's own order untouched.
  const custom = ['fast', 'slow'].map(id => ({ id, name: id }))
  assert.deepEqual(Array.from(effortStops({ efforts: custom }), row => row.effort), [undefined, 'fast', 'slow'])
  // The input array is not mutated in place.
  const source = [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }]
  effortStops({ efforts: source })
  assert.deepEqual(source.map(effort => effort.id), ['high', 'low'])
})

test('a reversed level list keeps the right level under the selected segment', () => {
  const reversed = ['xhigh', 'high', 'medium', 'low'].map(id => ({ id, name: id }))
  // After normalization, High sits left of xhigh: moving right still means stronger.
  const bar = EffortBar({ reasoning: { efforts: reversed }, current: 'high', onPick: () => {} })
  const levels = nodes(bar, node => node.props.role === 'radio')
  assert.equal(levels.length, 5)
  assert.equal(levels.findIndex(level => level.props['aria-checked']), 3)
  assert.equal(levels[3].children[0], 'high')
})

test('nothing in the open model menu raises a native hover tooltip', () => {
  const tree = menuRows('official/flash')
  const rows = modelRows(tree)
  assert.ok(rows.length > 0)
  // A native `title` tooltip shows and hides as the pointer sweeps the rows, fighting the
  // dropdown's own hover. The full route stays as the row's description instead.
  assert.deepEqual(rows.filter(row => 'title' in row.props), [])
  assert.ok(rows.every(row => typeof row.props['aria-description'] === 'string'))
  const bar = EffortBar({
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
    current: 'low', onPick: () => {},
  })
  assert.deepEqual(nodes(bar, node => node.props !== undefined && 'title' in node.props), [])
})

test('menu focus stepping starts from menu items or the trigger, not other controls', () => {
  const focused = []
  const item = name => ({ name, focus: () => focused.push(name) })
  const first = item('first')
  const second = item('second')
  const slider = item('slider')
  const source = item('source')
  const menu = {
    querySelectorAll: () => [first, second],
    contains: target => [first, second, slider].includes(target),
  }
  const trigger = source
  const event = key => {
    const out = { key, prevented: false, stopped: false }
    out.preventDefault = () => { out.prevented = true }
    out.stopPropagation = () => { out.stopped = true }
    return out
  }

  sandbox.document.activeElement = slider
  const arrow = event('ArrowDown')
  assert.equal(stepMenuFocus(menu, arrow, trigger), false)
  assert.equal(arrow.prevented, false)
  assert.equal(arrow.stopped, false)

  sandbox.document.activeElement = source
  assert.equal(stepMenuFocus(menu, event('ArrowDown'), trigger), true)
  sandbox.document.activeElement = first
  assert.equal(stepMenuFocus(menu, event('ArrowDown'), trigger), true)
  sandbox.document.activeElement = item('unrelated')
  assert.equal(stepMenuFocus(menu, event('ArrowDown'), trigger), false)
  assert.deepEqual(focused, ['first', 'second'])
})

const keyless = [
  { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Flash', needsKey: true },
  { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Pro', needsKey: true },
]

test('models that need an API key are no choice', () => {
  const buttons = tree => nodes(tree, node => node.type === 'button').map(button => textOf(nodes(button, n => n.props.className === 'bt-q-label')[0] ?? button))
  assert.deepEqual(buttons(dock([...keyless, models[1]], { harness: false }).tree), ['DeepSeek Flash'])
  // Without the host's key endpoint, DSH's own settings take the key.
  assert.deepEqual(buttons(dock(keyless).tree), ['Enter a DeepSeek API key', 'Open settings to set up a custom model'])
})

test('setting up a custom model opens the Models page of Settings', () => {
  const opened = []
  const choices = actions => nodes(ModelChoiceTail({
    ctx: makeTailContext({
      sessionId: 'chief',
      hooks: { useRoster: select => select({ ready: true, byId: { chief: { id: 'chief', name: 'Chief' } }, models: [] }) },
      actions,
    }),
  }), node => node.type === 'button')
  const custom = list => list.find(button => textOf(button).includes('Open settings to set up a custom model'))
  custom(choices({ openModels: () => opened.push('models'), openSettings: page => opened.push(`settings:${page}`) })).props.onClick()
  custom(choices({ openSettings: page => opened.push(`settings:${page}`) })).props.onClick()
  assert.deepEqual(opened, ['models', 'settings:models'])
})

// The provider groups of the Bot model menu: one provider fills the model column, and
// only the current model's provider is open when the menu opens.
const menuModels = [
  { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Flash' },
  { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Pro' },
  { ref: 'local/flash', provider: 'local', providerName: 'Ollama', name: 'Ollama Flash' },
  { ref: 'relay/k3', provider: 'relay', providerName: 'Relay', name: 'Relay K3' },
]
const menuRoster = (models = menuModels) => ({ models, defaultModel: models[0]?.ref })
// Function components render here by running them: the fake createElement keeps the
// element, and the menu rows are one.
const rendered = element => (Array.isArray(element)
  ? element.flatMap(rendered)
  : element !== null && typeof element === 'object' && typeof element.type === 'function'
    ? rendered(element.type(element.props))
    : element)
const inside = (element, match) => [rendered(element)].flat().flatMap(node => nodes(node, match))
const menuRows = (current, extra = {}) => ModelRows({ roster: menuRoster(), current, onPick: () => {}, ...extra })
const headingOf = (tree, label) => inside(tree, node => node.props?.role === 'menuitemradio' && !node.props['aria-description']
  && node.children.some(child => child?.props?.className === 'bt-menu-label' && child.children?.[0] === label))[0]
const modelNames = tree => Array.from(inside(tree, node => node.props?.role === 'menuitemradio' && node.props['aria-description']), node => node.children[0].children[0])
const modelRows = tree => Array.from(inside(tree, node => node.props?.role === 'menuitemradio' && node.props['aria-description']))

test('only the provider of the current model is open when the menu opens', () => {
  const tree = menuRows('relay/k3')
  assert.deepEqual(['DeepSeek', 'Ollama', 'Relay'].map(label => headingOf(tree, label).props['aria-checked']), [false, false, true])
  assert.deepEqual(modelNames(tree), ['Relay K3'])
})

test('without a current model, or with one no longer served, the first provider is open', () => {
  for (const current of [undefined, 'gone/flash']) {
    const tree = menuRows(current)
    assert.equal(headingOf(tree, 'DeepSeek').props['aria-checked'], true)
    assert.equal(headingOf(tree, 'Ollama').props['aria-checked'], false)
    assert.deepEqual(modelNames(tree), ['DeepSeek Flash', 'DeepSeek Pro'])
  }
})

test('two providers with the same display name open independently, by provider id', () => {
  const twins = menuModels.map(model => ({ ...model, providerName: 'Cloud' }))
  const tree = ModelRows({ roster: menuRoster(twins), current: 'local/flash', onPick: () => {} })
  assert.equal(headingOf(tree, 'Cloud (official)').props['aria-checked'], false)
  assert.equal(headingOf(tree, 'Cloud (local)').props['aria-checked'], true)
  assert.deepEqual(modelNames(tree), ['Ollama Flash'])
})

test('provider selection replaces the previous column, and falls back if the provider disappears', () => {
  const selected = []
  const list = providerId => ModelGroupList({
    groups: groupModels(menuModels), current: 'relay/k3', onPick: () => {}, providerId,
    onProvider: id => selected.push(id),
  })
  headingOf(list(), 'Ollama').props.onClick()
  assert.deepEqual(selected, ['local'])
  assert.deepEqual(modelNames(list(selected[0])), ['Ollama Flash'])
  assert.deepEqual(modelNames(list('removed')), ['Relay K3'])
  assert.equal(headingOf(list('local'), 'Relay').props['aria-checked'], false)
  assert.equal(headingOf(list('local'), 'Relay').props['aria-current'], true)
})

test('a heading is a menu item button a keyboard can reach and press', () => {
  const heading = headingOf(menuRows('relay/k3'), 'DeepSeek')
  // `stepMenuFocus` walks button[role^="menuitem"], and a native button takes Enter and
  // Space as a click; a collapsed group renders no rows, so its models leave that walk.
  assert.equal(heading.type, 'button')
  assert.equal(heading.props.type, 'button')
  assert.equal(heading.props.role, 'menuitemradio')
  assert.equal(heading.props.tabIndex, undefined)
  assert.equal(typeof heading.props.onClick, 'function')
  assert.equal(modelRows(menuRows('relay/k3')).length, 1)
})

test('a search opens every matched group and the manual state returns when it clears', () => {
  const matched = menuModels.filter(model => /flash|k3/i.test(`${model.name} ${model.ref}`))
  const groups = groupModels(matched)
  const list = filtering => ModelGroupList({ groups, providerId: 'relay', filtering })
  const searching = list(true)
  assert.equal(headingOf(searching, 'Relay'), undefined)
  assert.equal(inside(searching, node => node.props?.className === 'bt-model-group').length, 3)
  assert.deepEqual(modelNames(searching), ['DeepSeek Flash', 'Ollama Flash', 'Relay K3'])
  assert.deepEqual(modelNames(list(false)), ['Relay K3'])
})

test('the Default mark, the tick and the pick stay on the open group\'s rows', () => {
  const picked = []
  const tree = ModelRows({ roster: menuRoster(), current: 'official/flash', onPick: ref => picked.push(ref) })
  const rows = modelRows(tree)
  assert.deepEqual(Array.from(rows, row => row.children[0].children[0]), ['DeepSeek Flash', 'DeepSeek Pro'])
  assert.equal(nodes(rows[0], node => node.props?.className === 'bt-menu-hint')[0].children[0], 'Default')
  assert.equal(nodes(rows[0], node => node.props?.className === 'bt-model-tick')[0].children.length, 1)
  assert.equal(nodes(rows[1], node => node.props?.className === 'bt-model-tick')[0].children[0], null)
  rows[1].props.onClick()
  assert.deepEqual(picked, ['official/pro'])
})
