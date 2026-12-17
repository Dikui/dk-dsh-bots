import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/client/bot-dsh-access.js'",
      "export { BotSettingsForm } from './src/client/bot-settings.js'",
      "export { Choice, SettingCard, SettingRow, Switch } from './src/client/ui/controls.js'",
      "export { SETTINGS_PANEL_IDS } from './src/client/team-core/actions.js'",
    ].join('; '),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const reactState = {
  states: [],
  cursor: 0,
  effects: [],
}

const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const idx = reactState.cursor++
    if (!(idx in reactState.states)) {
      reactState.states[idx] = typeof initial === 'function' ? initial() : initial
    }
    return [reactState.states[idx], (next) => {
      reactState.states[idx] = typeof next === 'function' ? next(reactState.states[idx]) : next
    }]
  },
  useEffect(fn) { reactState.effects.push(fn) },
  useLayoutEffect() {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useRef: current => ({ current }),
  useId: () => 'id',
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  window: { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})

const {
  BotDshAccessCard,
  BotSettingsForm,
  Choice,
  Switch,
  SETTINGS_PANEL_IDS,
  normalizeClientDshAccess,
  isTargetAllowed,
  toggleTargetAccess,
  addAccessRule,
  removeAccessRule,
  deriveTargetEntries,
} = mod.exports

const plain = value => JSON.parse(JSON.stringify(value))
const OPAQUE = new Set([Choice, Switch])
function walk(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, found)
    return found
  }
  if (!node || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  if (typeof node.type === 'function' && !OPAQUE.has(node.type)) {
    walk(node.type(node.props), found)
  }
  return found
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') return textOf(node.props?.children)
  return ''
}

function render(component, props) {
  reactState.states = []
  reactState.cursor = 0
  reactState.effects = []
  return walk(component(props))
}

test('dshAccess pure helpers normalize, toggle, add, remove, and derive targets accurately', () => {
  assert.deepEqual(plain(normalizeClientDshAccess(undefined)), { mode: 'inherit', skills: true, deny: [], allow: [] })
  assert.deepEqual(plain(normalizeClientDshAccess({ mode: 'restrict', skills: false, deny: [' a ', 'a'], allow: ['mcp:x'] })), {
    mode: 'restrict',
    skills: false,
    deny: ['a'],
    allow: ['mcp:x'],
  })

  assert.equal(isTargetAllowed({ mode: 'inherit', deny: ['mcp:notion'] }, 'mcp:notion'), false)
  assert.equal(isTargetAllowed({ mode: 'inherit', deny: ['mcp__notion__*'] }, 'mcp:notion'), false)
  assert.equal(isTargetAllowed({ mode: 'restrict', allow: ['mcp:notion'] }, 'mcp:notion'), true)
  assert.equal(isTargetAllowed({ mode: 'restrict', allow: [] }, 'mcp:notion'), false)

  assert.deepEqual(plain(toggleTargetAccess({ mode: 'inherit', skills: true, deny: [], allow: [] }, 'mcp:notion', false)), {
    mode: 'inherit',
    skills: true,
    deny: ['mcp:notion'],
    allow: [],
  })
  assert.deepEqual(plain(toggleTargetAccess({ mode: 'restrict', skills: true, deny: [], allow: [] }, 'plugin:dk-dsh-ocr', true)), {
    mode: 'restrict',
    skills: true,
    deny: [],
    allow: ['plugin:dk-dsh-ocr'],
  })

  const added = addAccessRule({ mode: 'inherit', deny: ['web_search'], allow: ['web_search'] }, 'deny', ' web_search ')
  assert.deepEqual(plain(added), { mode: 'inherit', skills: true, deny: ['web_search'], allow: [] })
  assert.deepEqual(plain(removeAccessRule(added, 'deny', 'web_search')), { mode: 'inherit', skills: true, deny: [], allow: [] })

  const derived = deriveTargetEntries({
    dshMcpServers: ['notion', 'github'],
    pluginInventory: {
      available: true,
      optionalPlugins: { 'dk-dsh-ocr': true, 'dk-dsh-deep-view': false },
      entries: [
        { entryId: 'dk-dsh-ocr', label: 'Document Reader (OCR)', enabled: true },
        { entryId: 'custom-ext', label: 'Custom Ext', enabled: true },
        { entryId: 'off-ext', label: 'Off Ext', enabled: false },
      ],
    },
  })
  assert.deepEqual(plain(derived).map(d => [d.pattern, d.kind]), [
    ['mcp:notion', 'mcp'],
    ['mcp:github', 'mcp'],
    ['plugin:dk-dsh-ocr', 'plugin'],
    ['plugin:custom-ext', 'plugin'],
  ])
})

test('BotDshAccessCard renders mode, skills, per-Bot toggles, rule chips, read-only pluginInventory, and dispatches updates', async () => {
  const patches = []
  const actions = {
    updateBot: async (id, patch) => {
      patches.push([id, plain(patch)])
      return true
    },
  }
  const describeData = {
    botId: 'b1',
    botType: 'standard',
    profile: 'standard',
    isPrivate: false,
    dshMcpServers: ['notion'],
    pluginDenied: { prefixes: ['mcp__locked_'], exact: [], scopedDenied: [] },
    pluginInventory: {
      available: true,
      optionalPlugins: { 'dk-dsh-ocr': true },
      entries: [
        { entryId: 'dk-dsh-ocr', label: 'Document Reader (OCR)', enabled: true },
        { entryId: 'helper-disabled', label: 'Helper Plugin', enabled: false },
      ],
    },
  }
  const bot = {
    id: 'b1',
    name: 'Researcher',
    dshAccess: { mode: 'inherit', skills: true, deny: ['web_fetch'], allow: ['custom_tool'] },
  }

  const tree = render(BotDshAccessCard, {
    bot,
    roster: { revision: 3 },
    actions,
    run: p => p,
    describeData,
  })
  const fullText = textOf(tree)
  assert.ok(fullText.includes('DSH access & permissions'))
  assert.ok(fullText.includes('Document Reader (OCR)'))
  assert.ok(fullText.includes('Helper Plugin (Off)'))
  assert.ok(fullText.includes('Plugin restrictions: mcp__locked_'))
  assert.ok(fullText.includes('Configure global models, MCP servers, plugins, and web search in DSH Settings.'))
  // Read-only inventory display never exposes global install/uninstall controls.
  assert.equal(tree.some(n => n.type === 'button' && /install|uninstall|remove plugin/i.test(textOf(n))), false)

  const modeChoice = tree.find(n => n.type === Choice && n.props.label === 'Access mode')
  assert.equal(modeChoice.props.value, 'inherit')
  await modeChoice.props.pick('restrict')
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'restrict', skills: true, deny: ['web_fetch'], allow: ['custom_tool'] } }])

  const skillsSwitch = tree.find(n => n.type === Switch && n.props.label === 'DSH skills')
  assert.equal(skillsSwitch.props.on, true)
  await skillsSwitch.props.onChange(false)
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'inherit', skills: false, deny: ['web_fetch'], allow: ['custom_tool'] } }])

  const notionSwitch = tree.find(n => n.type === Switch && n.props.label === 'notion')
  assert.equal(notionSwitch.props.on, true)
  await notionSwitch.props.onChange(false)
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'inherit', skills: true, deny: ['web_fetch', 'mcp:notion'], allow: ['custom_tool'] } }])

  const ocrSwitch = tree.find(n => n.type === Switch && n.props.label === 'Document Reader (OCR)')
  assert.equal(ocrSwitch.props.on, true)
  await ocrSwitch.props.onChange(false)
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'inherit', skills: true, deny: ['web_fetch', 'plugin:dk-dsh-ocr'], allow: ['custom_tool'] } }])

  const removeFetch = tree.find(n => n.type === 'button' && n.props['aria-label'] === 'Remove rule web_fetch')
  await removeFetch.props.onClick()
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'inherit', skills: true, deny: [], allow: ['custom_tool'] } }])

  // Custom rule input + Add dispatches addAccessRule.
  const input = tree.find(n => n.type === 'input' && n.props['aria-label'] === 'Rule pattern')
  input.props.onChange({ target: { value: 'mcp:github' } })
  reactState.cursor = 0
  const updatedTree = walk(BotDshAccessCard({ bot, roster: { revision: 3 }, actions, run: p => p, describeData }))
  const addBtn = updatedTree.find(n => n.type === 'button' && textOf(n) === 'Add')
  assert.equal(addBtn.props.disabled, false)
  addBtn.props.onClick()
  await Promise.resolve()
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'inherit', skills: true, deny: ['mcp:github'], allow: ['custom_tool'] } }])
})

test('BotDshAccessCard respects read-only mode and explains private Bot isolation', () => {
  const tree = render(BotDshAccessCard, {
    bot: { id: 'priv', name: 'Private', private: true, dshAccess: { mode: 'inherit', skills: true, deny: ['x'], allow: [] } },
    roster: { revision: 1, readOnly: true },
    actions: { updateBot: () => true },
    disabled: true,
    describeData: { botId: 'priv', isPrivate: true, dshMcpServers: ['notion'], pluginInventory: { available: false, entries: [], optionalPlugins: {} } },
  })
  assert.ok(textOf(tree).includes('Private Bots stay isolated from DSH tools and plugins.'))
  assert.equal(tree.find(n => n.type === Choice && n.props.label === 'Access mode').props.disabled, true)
  assert.equal(tree.find(n => n.type === Switch && n.props.label === 'DSH skills').props.disabled, true)
  assert.equal(tree.find(n => n.type === 'button' && n.props['aria-label'] === 'Remove rule x').props.disabled, true)
  assert.equal(tree.find(n => n.type === 'input' && n.props['aria-label'] === 'Rule pattern').props.disabled, true)
})

test('BotSettingsForm mounts BotDshAccessCard, calls actions.describeBot on mount, and SETTINGS_PANEL_IDS drops removed pages', async () => {
  const describedIds = []
  const bot = { id: 'b1', name: 'Alpha', role: 'Helper', instructions: '', capabilities: [] }
  const roster = { mainBotId: 'b1', mainBotIds: ['b1'], rooms: [], models: [], memory: false }
  const actions = {
    describeBot: async (id) => {
      describedIds.push(id)
      return { ok: true, value: { botId: id, dshMcpServers: [], pluginInventory: { available: false, entries: [], optionalPlugins: {} } } }
    },
    updateBot: async () => true,
  }
  const tree = render(BotSettingsForm, { bot, roster, actions, run: p => p })
  assert.ok(textOf(tree).includes('DSH access & permissions'))
  const cleanups = reactState.effects.map(fn => fn()).filter(fn => typeof fn === 'function')
  for (const off of cleanups) off()
  assert.deepEqual(describedIds, ['b1'])

  for (const removed of ['account', 'web-search', 'about', 'privacy']) {
    assert.equal(SETTINGS_PANEL_IDS.has(removed), false, `${removed} should be pruned from SETTINGS_PANEL_IDS`)
  }
  for (const kept of ['bots', 'plugins', 'models', 'deepseek-services', 'capabilities', 'feedback']) {
    assert.equal(SETTINGS_PANEL_IDS.has(kept), true, `${kept} should stay in SETTINGS_PANEL_IDS`)
  }
})
