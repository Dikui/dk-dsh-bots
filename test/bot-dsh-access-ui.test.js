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
      "export { BotEquipmentPanel } from './src/client/details-drawer.js'",
      "export { CapabilityForm } from './src/client/capability-settings.js'",
      "export { ModelMenu } from './src/client/model-menu.js'",
      "export { WorkingFolders } from './src/client/folder-menu.js'",
      "export { PermissionPicker } from './src/client/permission-picker.js'",
      "export { Segmented } from './src/client/motion.js'",
      "export { SelectMenu } from './src/client/select-menu.js'",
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
  useSyncExternalStore: (_sub, get) => get(),
  createContext: defaultValue => ({ Provider: Symbol('Provider'), Consumer: Symbol('Consumer'), _currentValue: defaultValue }),
  useContext: ctx => ctx?._currentValue,
  forwardRef: fn => fn,
  memo: fn => fn,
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
  BotEquipmentPanel,
  BotSettingsForm,
  CapabilityForm,
  ModelMenu,
  WorkingFolders,
  PermissionPicker,
  Segmented,
  SelectMenu,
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
const OPAQUE = new Set([Choice, Switch, ModelMenu, WorkingFolders, PermissionPicker, Segmented, SelectMenu])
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

test('BotDshAccessCard carries dshAccessExpectedRevision when the describe snapshot has one', async () => {
  const patches = []
  const actions = { updateBot: async (id, patch) => { patches.push([id, plain(patch)]); return true } }
  const describeData = { botId: 'b1', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: ['a'], selected: ['dsh:tool:a'] }, dshAccessRevision: 12 }
  const bot = { id: 'b1', name: 'Worker', dshAccess: describeData.dshAccess }
  const tree = render(BotDshAccessCard, { bot, roster: { revision: 1 }, actions, run: p => p, describeData })
  const skillsSwitch = tree.find(n => n.type === Switch && n.props.label === 'DSH skills')
  await skillsSwitch.props.onChange(false)
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'restrict', skills: false, deny: [], allow: ['a'], selected: ['dsh:tool:a'] }, dshAccessExpectedRevision: 12 }])
})

test('BotDshAccessCard respects read-only mode even if legacy private flags are present', () => {
  const tree = render(BotDshAccessCard, {
    bot: { id: 'priv', name: 'Legacy', private: true, dshAccess: { mode: 'inherit', skills: true, deny: ['x'], allow: [] } },
    roster: { revision: 1, readOnly: true },
    actions: { updateBot: () => true },
    disabled: true,
    describeData: { botId: 'priv', isPrivate: true, dshMcpServers: ['notion'], pluginInventory: { available: false, entries: [], optionalPlugins: {} } },
  })
  assert.equal(textOf(tree).includes('Private Bots stay isolated from DSH tools and plugins.'), false)
  assert.ok(textOf(tree).includes('Inherits DSH tools, skills, and plugins unless blocked below.'))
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

  for (const removed of ['account', 'web-search', 'about', 'privacy', 'plugins']) {
    assert.equal(SETTINGS_PANEL_IDS.has(removed), false, `${removed} should be pruned from SETTINGS_PANEL_IDS`)
  }
  for (const kept of ['bots', 'models', 'capabilities']) {
    assert.equal(SETTINGS_PANEL_IDS.has(kept), true, `${kept} should stay in SETTINGS_PANEL_IDS`)
  }
})

test('BotEquipmentPanel renders unified skills badges, dims only DSH rows when inheritance is off, and differentiates Normal vs Main governance tools', async () => {
  const patches = []
  const capCalls = []
  const actions = {
    updateBot: async (id, patch) => { patches.push([id, plain(patch)]); return true },
    setBotCapability: async (...args) => { capCalls.push(args); return true },
    saveCapability: async () => true,
    approveCapability: async () => true,
  }
  const makeDescribe = ({ isMain, dshSkillsInherited }) => ({
    botId: isMain ? 'main' : 'norm',
    isMain,
    dshAccess: { mode: 'inherit', skills: dshSkillsInherited, deny: [], allow: [] },
    equipment: {
      governanceTools: isMain
        ? ['create_bot', 'stop_bot', 'update_bot (all)', 'create_group', 'delete_group', 'goals', 'team_memory (write)']
        : ['delegate_work', 'update_bot (self)', 'team_memory (read)'],
      hardConflictTools: ['dsh_global_only_tool'],
      dshSkillsInherited,
      skills: [
        { id: 'builtin-skill', name: 'builtin-skill', source: 'builtin', mode: 'catalog', effective: true },
        { id: 'custom-skill', name: 'custom-skill', source: 'custom', mode: 'always', effective: true },
        { id: 'global-skill', name: 'global-skill', source: 'dsh', mode: dshSkillsInherited ? 'always' : 'off', effective: dshSkillsInherited, ...(dshSkillsInherited ? {} : { blockedReason: 'dshAccess.skills is disabled' }) },
      ],
      tools: [
        { id: 'mcp:notion', name: 'notion', kind: 'mcp', source: 'dsh', enabled: true },
      ],
    },
  })

  const normTree = render(BotEquipmentPanel, {
    bot: { id: 'norm', name: 'Worker', dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] } },
    roster: { mainBotId: 'main', mainBotIds: ['main'], revision: 1, capabilities: [], secrets: [{ name: 'API_KEY', scope: ['norm'] }, { name: 'OTHER_KEY', scope: ['main'] }] },
    actions,
    run: p => p,
    describeData: makeDescribe({ isMain: false, dshSkillsInherited: true }),
  })
  const normText = textOf(normTree)
  assert.ok(normText.includes('DSH'))
  assert.ok(normText.includes('Built-in'))
  assert.ok(normText.includes('Custom'))
  assert.ok(normText.includes('Normal Bot'))
  assert.ok(normText.includes('delegate_work'))
  assert.ok(!normText.includes('create_bot'))
  assert.ok(normText.includes('dsh_global_only_tool'))

  // Toggle DSH skills off -> only DSH skill row is dimmed/disabled; Built-in and Custom remain active.
  const skillsSwitch = normTree.find(n => n.type === Switch && n.props.label === 'Inherit DSH skills')
  await skillsSwitch.props.onChange(false)
  assert.deepEqual(patches.at(-1), ['norm', { dshAccess: { mode: 'inherit', skills: false, deny: [], allow: [] } }])

  reactState.cursor = 0
  reactState.effects = []
  const offTree = walk(BotEquipmentPanel({
    bot: { id: 'norm', name: 'Worker', dshAccess: { mode: 'inherit', skills: false, deny: [], allow: [] } },
    roster: { mainBotId: 'main', mainBotIds: ['main'], revision: 2, capabilities: [] },
    actions,
    run: p => p,
    describeData: makeDescribe({ isMain: false, dshSkillsInherited: false }),
  }))
  const dshRow = offTree.find(n => n.props?.['data-skill-source'] === 'dsh')
  const builtinRow = offTree.find(n => n.props?.['data-skill-source'] === 'builtin')
  const customRow = offTree.find(n => n.props?.['data-skill-source'] === 'custom')
  assert.equal(dshRow.props['data-dimmed'], 'true')
  assert.equal(builtinRow.props['data-dimmed'], undefined)
  assert.equal(customRow.props['data-dimmed'], undefined)
  assert.ok(walk(dshRow.props.children).filter(n => n.type === 'button').every(b => b.props.disabled === true))
  assert.ok(walk(builtinRow.props.children).filter(n => n.type === 'button').every(b => b.props.disabled === false))
  assert.ok(walk(customRow.props.children).filter(n => n.type === 'button').every(b => b.props.disabled === false))
  const builtinSeg = walk(builtinRow.props.children).find(n => n.type === Segmented)
  assert.deepEqual(builtinSeg.props.children.map(textOf), ['In catalog', 'Off'])
  const customSeg = walk(customRow.props.children).find(n => n.type === Segmented)
  customSeg.props.children.find(b => textOf(b) === 'In catalog').props.onClick()
  await Promise.resolve()
  assert.deepEqual(capCalls.at(-1), ['norm', 'custom-skill', true, 'catalog'])

  // Main Bot renders Main governance tools instead of Normal governance tools.
  const mainTree = render(BotEquipmentPanel, {
    bot: { id: 'main', name: 'Chief', dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] } },
    roster: { mainBotId: 'main', mainBotIds: ['main'], revision: 1, capabilities: [] },
    actions,
    run: p => p,
    describeData: makeDescribe({ isMain: true, dshSkillsInherited: true }),
  })
  assert.ok(textOf(mainTree).includes('Main Bot'))
  assert.ok(textOf(mainTree).includes('create_bot'))
  assert.ok(textOf(mainTree).includes('team_memory (write)'))
  assert.ok(!textOf(mainTree).includes('delegate_work'))
})

test('BotEquipmentPanel supports + New Skill / + New MCP with attachToBotId, inline stdio Allow button, and collapsible security without <details>', async () => {
  const saved = []
  const approved = []
  const patches = []
  const actions = {
    updateBot: async (id, patch) => { patches.push([id, plain(patch)]); return true },
    setBotCapability: async () => true,
    saveCapability: async (payload) => { saved.push(plain(payload)); return true },
    approveCapability: async (name) => { approved.push(name); return true },
  }
  const describeData = {
    botId: 'b1',
    isMain: false,
    dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
    equipment: {
      governanceTools: ['delegate_work', 'update_bot (self)', 'team_memory (read)'],
      hardConflictTools: [],
      dshSkillsInherited: true,
      skills: [],
      tools: [
        { id: 'local-stdio', name: 'local-stdio', kind: 'mcp', source: 'custom', enabled: true, approved: false, transport: 'stdio' },
        { id: 'ok-stdio', name: 'ok-stdio', kind: 'mcp', source: 'custom', enabled: true, approved: true, transport: 'stdio' },
        { id: 'http-mcp', name: 'http-mcp', kind: 'mcp', source: 'custom', enabled: false, approved: true, transport: 'streamable-http' },
        { id: 'mcp:github', name: 'github', kind: 'mcp', source: 'dsh', enabled: true },
      ],
    },
  }
  const bot = { id: 'b1', name: 'Builder', dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] } }
  const roster = { mainBotId: 'm1', mainBotIds: ['m1'], revision: 1, capabilities: [], secrets: [{ name: 'TOK', scope: 'all' }] }

  const tree = render(BotEquipmentPanel, { bot, roster, actions, run: p => p, describeData })
  // Only unapproved stdio MCP surfaces inline Allow button.
  const allowButtons = tree.filter(n => n.type === 'button' && textOf(n) === 'Allow')
  assert.equal(allowButtons.length, 1)
  allowButtons[0].props.onClick()
  await Promise.resolve()
  assert.deepEqual(approved, ['local-stdio'])

  // DSH MCP switch toggles via dshAccess.
  const githubSwitch = tree.find(n => n.type === Switch && n.props.label === 'github')
  await githubSwitch.props.onChange(false)
  assert.deepEqual(patches.at(-1), ['b1', { dshAccess: { mode: 'inherit', skills: true, deny: ['mcp:github'], allow: [] } }])

  // Collapsible Security & External uses <button aria-expanded>, never <details>.
  assert.equal(tree.some(n => n.type === 'details'), false)
  const secToggle = tree.find(n => n.type === 'button' && typeof n.props?.['aria-expanded'] === 'boolean')
  assert.equal(secToggle.props['aria-expanded'], false)
  secToggle.props.onClick()
  reactState.cursor = 0
  reactState.effects = []
  const openSecTree = walk(BotEquipmentPanel({ bot, roster, actions, run: p => p, describeData }))
  assert.equal(openSecTree.find(n => n.type === 'button' && typeof n.props?.['aria-expanded'] === 'boolean').props['aria-expanded'], true)
  const secText = textOf(openSecTree.find(n => n.props?.['data-equip-block'] === 'security'))
  assert.ok(secText.includes('Normal Bot'))
  assert.ok(secText.includes('Host Self-Protection'))
  assert.ok(secText.includes('host-guard.js'))
  assert.ok(secText.includes('TOK'))
  assert.ok(secText.includes('No Edge grants configured.'))

  // + New Skill opens CapabilityForm preset to skill and submits attachToBotId + mode.
  const rerender = () => {
    reactState.cursor = 0
    reactState.effects = []
    return walk(BotEquipmentPanel({ bot, roster, actions, run: p => p, describeData }))
  }
  const newSkillBtn = rerender().find(n => n.type === 'button' && textOf(n).includes('New Skill'))
  newSkillBtn.props.onClick()
  const skillTree = rerender()
  const skillForm = skillTree.find(n => n.type === CapabilityForm)
  assert.equal(skillForm.props.attachToBotId, 'b1')
  assert.equal(skillForm.props.draft.kind, 'skill')
  const nameInput = skillTree.find(n => n.type === 'input' && n.props.placeholder === 'my-tool')
  nameInput.props.onChange({ target: { value: 'research-skill' } })
  const attachSel = skillTree.find(n => n.type === SelectMenu && n.props['aria-label'] === 'Attachment')
  attachSel.props.onChange('catalog')
  const skillFormSubmit = rerender().find(n => n.type === 'form')
  await skillFormSubmit.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(saved.at(-1), {
    name: 'research-skill',
    kind: 'skill',
    description: '',
    content: '',
    attachToBotId: 'b1',
    mode: 'catalog',
  })

  // + New MCP opens CapabilityForm preset to mcp and submits attachToBotId + mode.
  const newMcpBtn = rerender().find(n => n.type === 'button' && textOf(n).includes('New MCP'))
  newMcpBtn.props.onClick()
  const mcpTree = rerender()
  const mcpForm = mcpTree.find(n => n.type === CapabilityForm)
  assert.equal(mcpForm.props.attachToBotId, 'b1')
  assert.equal(mcpForm.props.draft.kind, 'mcp')
  mcpTree.find(n => n.type === 'input' && n.props.placeholder === 'my-tool').props.onChange({ target: { value: 'my-mcp' } })
  await rerender().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(saved.at(-1), {
    name: 'my-mcp',
    kind: 'mcp',
    description: '',
    transport: 'stdio',
    command: '',
    args: [],
    env: {},
    attachToBotId: 'b1',
    mode: 'always',
  })
})

test('BotEquipmentPanel folds skills > 4, tools > 4, hardConflictTools > 4 without <details>, and splits sections', () => {
  const actions = {
    updateBot: async () => true,
    setBotCapability: async () => true,
  }
  const describeData = {
    botId: 'b2',
    isMain: false,
    dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
    equipment: {
      governanceTools: ['delegate_work'],
      hardConflictTools: ['hc-1', 'hc-2', 'hc-3', 'hc-4', 'hc-5'],
      dshSkillsInherited: true,
      skills: Array.from({ length: 8 }, (_, i) => ({
        id: `skill-${i + 1}`,
        name: `skill-${i + 1}`,
        source: 'builtin',
        mode: 'catalog',
        effective: true,
      })),
      tools: Array.from({ length: 8 }, (_, i) => ({
        id: `mcp:tool-${i + 1}`,
        name: `tool-${i + 1}`,
        kind: 'mcp',
        source: 'dsh',
        enabled: true,
      })),
    },
  }
  const bot = { id: 'b2', name: 'Scout', dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] } }
  const roster = { mainBotId: 'm1', mainBotIds: ['m1'], revision: 1, capabilities: [], secrets: [] }

  const rerender = (extraProps = {}) => {
    reactState.cursor = 0
    reactState.effects = []
    return walk(BotEquipmentPanel({ bot, roster, actions, run: p => p, describeData, ...extraProps }))
  }

  // Capabilities-only view excludes runtime and folds long lists.
  const capTree = render(BotEquipmentPanel, { bot, roster, actions, run: p => p, describeData, sections: 'capabilities' })
  assert.ok(capTree.some(n => n.props?.['data-equip-section'] === 'skills'))
  assert.ok(capTree.some(n => n.props?.['data-equip-section'] === 'tools'))
  assert.equal(capTree.some(n => n.props?.['data-equip-section'] === 'runtime'), false)
  assert.equal(capTree.some(n => n.type === 'details'), false)

  assert.equal(capTree.filter(n => n.props?.['data-skill-source'] === 'builtin').length, 4)
  assert.equal(capTree.filter(n => n.props?.['data-tool-source'] === 'dsh').length, 4)
  assert.equal(textOf(capTree).includes('hc-1'), false)

  const expandBtns = capTree.filter(n => n.type === 'button' && textOf(n) === 'Show all (8)')
  assert.equal(expandBtns.length, 2)
  expandBtns[0].props.onClick()
  expandBtns[1].props.onClick()
  const conflictBtn = capTree.find(n => n.type === 'button' && textOf(n).includes('Blocked hard-conflict tools'))
  assert.equal(conflictBtn.props['aria-expanded'], false)
  conflictBtn.props.onClick()

  const expandedTree = rerender({ sections: 'capabilities' })
  assert.equal(expandedTree.filter(n => n.props?.['data-skill-source'] === 'builtin').length, 8)
  assert.equal(expandedTree.filter(n => n.props?.['data-tool-source'] === 'dsh').length, 8)
  assert.equal(expandedTree.filter(n => n.type === 'button' && textOf(n) === 'Show less').length, 2)
  assert.equal(expandedTree.filter(n => typeof n.props?.className === 'string' && n.props.className.includes('bt-equip-list-scroll')).length, 2)
  assert.ok(textOf(expandedTree).includes('hc-5'))

  // Runtime-only view excludes skills/tools and keeps runtime.
  const rtTree = render(BotEquipmentPanel, { bot, roster, actions, run: p => p, describeData, sections: 'runtime' })
  assert.equal(rtTree.some(n => n.props?.['data-equip-section'] === 'skills'), false)
  assert.equal(rtTree.some(n => n.props?.['data-equip-section'] === 'tools'), false)
  assert.ok(rtTree.some(n => n.props?.['data-equip-section'] === 'runtime'))
})

test('BotEquipmentPanel collapses bulk DSH inherited skills (> 3) into a chip drawer with search and enabled filter', () => {
  const actions = {
    updateBot: async () => true,
    setBotCapability: async () => true,
  }
  const describeData = {
    botId: 'b3',
    isMain: false,
    dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
    equipment: {
      governanceTools: ['delegate_work'],
      hardConflictTools: [],
      dshSkillsInherited: true,
      skills: [
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `builtin-${i + 1}`,
          name: `builtin-${i + 1}`,
          source: 'builtin',
          mode: i < 2 ? 'catalog' : 'off',
          effective: i < 2,
        })),
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `dsh-skill-${i + 1}`,
          name: `dsh-skill-${i + 1}`,
          source: 'dsh',
          mode: 'always',
          effective: true,
        })),
      ],
      tools: [],
    },
  }
  const bot = { id: 'b3', name: 'Helper', dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] } }
  const roster = { mainBotId: 'm1', mainBotIds: ['m1'], revision: 1, capabilities: [], secrets: [] }

  const rerender = () => {
    reactState.cursor = 0
    reactState.effects = []
    return walk(BotEquipmentPanel({ bot, roster, actions, run: p => p, describeData, sections: 'capabilities' }))
  }

  const initial = render(BotEquipmentPanel, { bot, roster, actions, run: p => p, describeData, sections: 'capabilities' })
  assert.equal(initial.some(n => n.type === 'details'), false)
  // Editable skills fold to 4; bulk DSH skills (> 3) collapse behind a toggle button instead of 8 rows.
  assert.equal(initial.filter(n => n.props?.['data-skill-source'] === 'builtin').length, 4)
  assert.equal(initial.filter(n => n.props?.['data-skill-source'] === 'dsh').length, 0)
  const dshToggle = initial.find(n => n.type === 'button' && textOf(n).includes('DSH inherited skills'))
  assert.ok(dshToggle)
  assert.equal(dshToggle.props['aria-expanded'], false)
  assert.ok(textOf(dshToggle).includes('8'))

  // Expanding the DSH toggle reveals compact chips.
  dshToggle.props.onClick()
  const dshOpen = rerender()
  assert.equal(dshOpen.filter(n => n.type === 'code' && n.props?.['data-skill-source'] === 'dsh').length, 8)

  // Search filters both editable skills and DSH skills.
  const searchInput = dshOpen.find(n => n.type === 'input' && n.props.type === 'search')
  assert.ok(searchInput)
  searchInput.props.onChange({ target: { value: 'dsh-skill-7' } })
  const searched = rerender()
  assert.equal(searched.filter(n => n.props?.['data-skill-source'] === 'builtin').length, 0)
  assert.deepEqual(
    searched.filter(n => n.type === 'code' && n.props?.['data-skill-source'] === 'dsh').map(textOf),
    ['dsh-skill-7'],
  )

  // Clear search, then enable the "Enabled (10)" filter (2 builtin + 8 DSH).
  searched.find(n => n.type === 'button' && n.props?.['aria-label'] === 'Clear search').props.onClick()
  const afterClear = rerender()
  const activeBtn = afterClear.find(n => n.type === 'button' && textOf(n) === 'Enabled (10)')
  assert.ok(activeBtn)
  assert.equal(activeBtn.props['aria-pressed'], false)
  activeBtn.props.onClick()
  const activeOnly = rerender()
  assert.deepEqual(
    activeOnly.filter(n => n.props?.['data-skill-source'] === 'builtin').map(n => walk(n).find(c => c.props?.className === 'bt-equip-name')?.props?.title),
    ['builtin-1', 'builtin-2'],
  )
})
