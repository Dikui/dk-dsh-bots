import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// The Create Bot form, bundled once and rendered with the minimal React stand-in of
// connectors-page.test.js: drive the catalogue effect without mounting browser effects.
const { outputFiles } = await build({
  stdin: { contents: "export { CreateBot } from './src/client/create-bot.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const slots = []
let idx = 0
let concrete = null
let props = {}
const expand = (node) => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}
const rerender = () => { idx = 0; concrete = expand(module.exports.CreateBot(props)) }
// The props of the last ModelMenu element the form created, caught at element
// creation time: expand() inlines function components, so the elements
// themselves never survive into the tree a test can search. Their callbacks close
// over the render that made them, so a test must use the props of the latest render.
// The form has one model picker for Harness models and local agents alike, so a test
// picks the way its list rows do: through onPick with the model ref they carry.
let modelMenuProps = null
let folderMenuProps = null
let permissionPickerProps = null
let teamPickerProps = null
let catalogEffect
const settleCatalog = async () => {
  catalogEffect()
  await new Promise(resolve => setImmediate(resolve))
}
const react = {
  createElement: (type, p, ...children) => {
    if (typeof type === 'function' && type.name === 'ModelMenu') modelMenuProps = p
    if (typeof type === 'function' && type.name === 'FolderMenu') folderMenuProps = p
    if (typeof type === 'function' && type.name === 'PermissionPicker') permissionPickerProps = p
    if (typeof type === 'function' && type.name === 'TeamCapabilityDraftPicker') teamPickerProps = p
    return { type, props: { ...p, children } }
  },
  Fragment: 'fragment',
  useCallback: fn => fn,
  useId: () => 'test-id',
  useMemo: make => make(),
  useEffect(effect) { if (effect.name === 'loadTeamCatalog') catalogEffect = effect }, useLayoutEffect() {},
  useState: (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; rerender() }]
  },
  useRef: (current) => {
    const i = idx++
    if (!(i in slots)) slots[i] = { current }
    return slots[i]
  },
}
const confirmations = []
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, btoa, atob, setTimeout, clearTimeout,
  // Portals render into this synthetic tree; no browser DOM is mounted.
  document: { body: {} },
  window: { confirm: () => { assert.ok(confirmations.length, 'unexpected overwrite prompt'); return confirmations.shift() }, matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}
const collect = (match) => {
  const out = []
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(concrete)
  return out
}
const button = text => collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
const render = (roster, extra = {}) => {
  slots.length = 0
  props = { roster: { bots: [], rooms: [], prefs: {}, ...roster }, actions: {}, onBack() {}, onCreated() {}, ...extra }
  rerender()
}

const MODELS = [
  { ref: 'ds/flash', provider: 'ds', id: 'flash', name: 'Flash', providerName: 'DS' },
  { ref: 'local-codex-cli/default', provider: 'local-codex-cli', id: 'default', name: 'CLI default', providerName: 'Codex CLI' },
]

test('the form opens on one model picker and can create at once', () => {
  render({ models: MODELS })
  // No engine to choose first: the picker holds Harness models and local agents together.
  assert.equal(button('Built-in engine'), undefined)
  assert.equal(modelMenuProps.sources.localAgents, true)
  assert.equal(button('Local agent'), undefined)
  assert.equal(modelMenuProps.inline, undefined)
  assert.equal(modelMenuProps.wide, true)
  assert.equal(modelMenuProps.bot.model, MODELS[0].ref)
  assert.equal(button('Create').props.disabled, false)
})

test('the full-column form owns the model and folder picker portals but the inline form leaves them to Settings', () => {
  render({ models: MODELS })
  assert.equal(concrete.props['aria-modal'], true)
  assert.ok(concrete.props.ref)
  assert.equal(modelMenuProps.portalRef, concrete.props.ref)
  assert.equal(folderMenuProps.portalRef, concrete.props.ref)

  render({ models: MODELS }, { inline: true })
  assert.equal(modelMenuProps.portalRef, undefined)
  assert.equal(folderMenuProps.portalRef, undefined)
})

test('a name another Bot has blocks Create', () => {
  render({ models: MODELS, bots: [{ id: 'a', name: 'Ada' }] })
  collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')[0].props.onChange({ target: { value: 'Ada' } })
  assert.match(flatten(concrete).join(' '), /A Bot named Ada already exists/)
  assert.equal(button('Create').props.disabled, true)
})

test('the form never offers Agent presets, whether the model is a Harness model or a local agent', () => {
  render({ models: MODELS })
  const presetPickers = () => collect(n => String(n.props?.className ?? '').includes('bt-preset-trigger'))
  assert.equal(presetPickers().length, 0)
  assert.equal(flatten(concrete).join(' ').includes('Agent preset'), false)
  modelMenuProps.onPick('local-codex-cli/default')
  assert.equal(modelMenuProps.bot.model, 'local-codex-cli/default')
  assert.equal(presetPickers().length, 0)
  assert.equal(button('Create').props.disabled, false)
  // The thinking level of the Harness model does not carry over to the CLI.
  modelMenuProps.onPick(MODELS[0].ref)
  assert.equal(presetPickers().length, 0)
  assert.equal(flatten(concrete).join(' ').includes('Agent preset'), false)
})

test('Create sends no Agent preset, even when the team has a legacy default', async () => {
  const created = []
  const roster = { models: MODELS, prefs: { defaultBotPreset: 'legacy-expert' } }
  render(roster)
  props.actions = {
    createBot: async payload => { created.push(payload); return { id: 'new' } },
    presets: async () => { throw new Error('the Create form must not load presets') },
  }
  rerender()
  assert.equal(flatten(concrete).join(' ').includes('Agent preset'), false)
  assert.equal(collect(n => n.type === 'details').length, 0)
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal('agentPreset' in created[0], false)
})

test('a thinking level picked for a local agent reaches the creation payload', async () => {
  const created = []
  const reading = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } }, agentModels: route => reading.push(route) }
  rerender()
  modelMenuProps.onPick('local-grok-cli/grok-4.7')
  assert.deepEqual(reading, ['local-grok-cli'])
  modelMenuProps.onPickEffort('high')
  const [nameInput] = collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')
  nameInput.props.onChange({ target: { value: 'Grokky' } })
  assert.equal(button('Create').props.disabled, false)
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].model, 'local-grok-cli/grok-4.7')
  assert.equal(created[0].effort, 'high')
  assert.equal('agentPreset' in created[0], false)
})

test('picking the CLI default level on a local agent clears the effort to null', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  // The DS Bot model side keeps its own level and never leaks into the agent pick.
  modelMenuProps.onPickEffort('low')
  modelMenuProps.onPick('local-grok-cli/grok-4.7')
  assert.equal(modelMenuProps.bot.effort, undefined)
  modelMenuProps.onPickEffort('high')
  modelMenuProps.onPickEffort(null)
  const [nameInput] = collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')
  nameInput.props.onChange({ target: { value: 'Grokky' } })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].effort, null)
  assert.equal(created[0].model, 'local-grok-cli/grok-4.7')
})

test('a thinking level picked for a DS Bot model reaches the creation payload', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  modelMenuProps.onPickEffort('low')
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].effort, 'low')
  assert.equal(created[0].model, MODELS[0].ref)
})

test('re-picking the current model keeps the selected thinking level', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } }, agentModels() {} }
  rerender()

  // Harness model: re-picking the active ref preserves effort, another model clears it.
  modelMenuProps.onPickEffort('low')
  modelMenuProps.onPick(MODELS[0].ref)
  assert.equal(modelMenuProps.bot.effort, 'low')
  modelMenuProps.onPick(MODELS[1].ref)
  assert.equal(modelMenuProps.bot.effort, undefined)

  // Local agent: re-picking the same CLI route preserves effort, another model clears it.
  modelMenuProps.onPick('local-grok-cli/default')
  modelMenuProps.onPickEffort('high')
  modelMenuProps.onPick('local-grok-cli/default')
  assert.equal(modelMenuProps.bot.effort, 'high')
  modelMenuProps.onPick('local-grok-cli/grok-4.7')
  assert.equal(modelMenuProps.bot.effort, undefined)
})

test('inline Settings subpage does not autoFocus Name below the avatar picker', () => {
  render({ models: MODELS }, { inline: true })
  assert.equal(collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')[0].props.autoFocus, false)
  render({ models: MODELS }, { inline: false })
  assert.equal(collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')[0].props.autoFocus, true)
})

test('the Settings form sends a custom label and instructions on Create', async () => {
  const created = []
  render({ models: MODELS }, { inline: true })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  const field = label => collect(n => (n.type === 'input' || n.type === 'textarea') && n.props['aria-label'] === label)[0]
  assert.equal(button('What does it do?'), undefined)
  assert.equal(field('Label').props.maxLength, 60)
  assert.ok(field('Instructions'))
  assert.equal(folderMenuProps.multiple, true)
  assert.equal(folderMenuProps.wide, true)
  const notes = collect(n => n.type === 'span' && n.props.className === 'bt-note').map(n => (n.props.children ?? []).join(''))
  assert.equal(notes.includes('Optional. Shown under the name.'), false)
  assert.equal(notes.includes("Its job on the team. Part of the Bot's system prompt."), false)
  assert.equal(notes.includes('The Bot runs on this model. You can change it later in its details.'), false)
  assert.equal(notes.includes('The Bot runs on the default agent preset.'), false)
  field('Label').props.onChange({ target: { value: ' Research ' } })
  field('Instructions').props.onChange({ target: { value: 'Find sources.' } })
  folderMenuProps.onCommit({ workDir: '/repo/app', extraDirs: ['/repo/shared'] })
  // Enter in the instructions writes a new line; it does not create.
  assert.equal(field('Instructions').props.onKeyDown, undefined)
  field('Label').props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].role, 'Research')
  assert.equal(created[0].instructions, 'Find sources.')
  assert.equal(created[0].workDir, '/repo/app')
  assert.deepEqual([...created[0].extraDirs], ['/repo/shared'])
})

test('New chat offers Label and Working folder, and sends chosen folders on Create', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  const field = label => collect(n => (n.type === 'input' || n.type === 'textarea') && n.props['aria-label'] === label)[0]
  assert.equal(button('What does it do?'), undefined)
  assert.equal(field('Label').props.value, '')
  assert.equal(field('Instructions').props.value, '')
  assert.equal(folderMenuProps.multiple, true)
  folderMenuProps.onCommit({ workDir: '/repo/ui', extraDirs: ['/repo/design'] })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal('role' in created[0], false)
  assert.equal('instructions' in created[0], false)
  assert.equal(created[0].workDir, '/repo/ui')
  assert.deepEqual([...created[0].extraDirs], ['/repo/design'])
})

test('leaving Working folder empty omits workDir and extraDirs, and folder picker failures surface as an alert', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  const handled = await folderMenuProps.run(Promise.reject(new Error('Folder picker unavailable')))
  assert.equal(handled, false)
  const alert = collect(n => n.props?.role === 'alert')[0]
  assert.ok(alert)
  assert.match(flatten(alert).join(''), /Folder picker unavailable/)
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal('workDir' in created[0], false)
  assert.equal('extraDirs' in created[0], false)
})

const PERMISSIONS = {
  defaultPreset: 'workspace-write',
  options: [
    { value: 'read-only', name: 'Read only', description: 'Read files only.' },
    { value: 'workspace-write', name: 'Workspace', description: 'Edit inside workspace.' },
    { value: 'danger-full-access', name: 'Full access', description: 'No approval required.' },
  ],
}

const CAPABILITIES = [
  { name: 'blast-radius', kind: 'skill', builtin: true, description: 'Built-in impact analysis.' },
  { name: 'sharpen-ask', kind: 'skill', builtin: true, description: 'Built-in question sharpening.' },
  { name: 'custom-lint', kind: 'skill', builtin: false, description: 'Custom lint guide.' },
  { name: 'docs-mcp', kind: 'mcp', transport: 'streamable-http', builtin: false, description: 'Docs server.' },
]

const draftField = label => collect(n => ['input', 'textarea'].includes(n.type) && n.props['aria-label'] === label)[0]
const editField = (label, value) => draftField(label).props.onChange({ target: { value } })

test('one template group fills distinct roles and instructions without changing the name, model or folder', async () => {
  let payload
  render({ models: MODELS, permissions: PERMISSIONS, capabilities: CAPABILITIES }, {
    actions: { createBot: async data => { payload = data; return { id: 'new' } } },
  })
  assert.equal(collect(n => n.props.role === 'group' && n.props['aria-label'] === 'Template').length, 1)
  assert.equal(button('Blank').props['aria-pressed'], true)
  editField('Name', 'Bug Bot')
  folderMenuProps.onCommit({ workDir: '/repo' })
  modelMenuProps.onPick(MODELS[1].ref)
  const choices = ['Asset manager', 'Researcher', 'Task dispatcher']
  assert.equal(collect(n => n.props['data-template']).length, choices.length + 1)
  const instructions = new Set()
  for (const choice of choices) {
    button(choice).props.onClick()
    assert.equal(button(choice).props['aria-pressed'], true)
    assert.equal(draftField('Label').props.value, choice)
    const text = draftField('Instructions').props.value
    assert.ok(text.trim())
    instructions.add(text)
  }
  assert.equal(instructions.size, choices.length)
  button('Blank').props.onClick()
  assert.equal(draftField('Label').props.value, '')
  assert.equal(draftField('Instructions').props.value, '')
  button('Asset manager').props.onClick()
  await button('Create').props.onClick()
  assert.equal(payload.name, 'Bug Bot')
  assert.equal(payload.model, MODELS[1].ref)
  assert.equal(payload.workDir, '/repo')
  assert.equal(payload.role, 'Asset manager')
  assert.match(payload.instructions, /reusable assets/)
  for (const key of ['permission', 'dshAccess', 'packs', 'capabilities', 'blueprint', 'blueprintId', 'template', 'templateId']) {
    assert.equal(key in payload, false, key)
  }
})

test('custom roster templates, empty template list, Save as template, and Manage link', async () => {
  const opened = []
  const savedCalls = []
  render({
    models: MODELS,
    templates: [],
  }, {
    actions: {
      openSettings: (...args) => opened.push(args),
      saveTemplate: async data => {
        savedCalls.push(data)
        return { id: 'tpl-1', ...data }
      },
    },
  })
  assert.deepEqual(collect(n => n.props['data-template']).map(n => n.props['data-template']), ['blank'])
  assert.equal(button('Save as template').props.disabled, true)
  button('Manage').props.onClick()
  assert.deepEqual(opened, [['templates']])

  editField('Label', 'Curator')
  editField('Instructions', 'Keep docs indexed.')
  assert.equal(button('Save as template').props.disabled, false)
  button('Save as template').props.onClick()
  assert.equal(draftField('Template name').props.value, 'Curator')
  button('Save').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(savedCalls)), [{ name: 'Curator', role: 'Curator', instructions: 'Keep docs indexed.' }])
  assert.equal(collect(n => n.props.role === 'status').length, 1)

  // Now render with custom template list and verify failure path keeps inline error visible.
  render({
    models: MODELS,
    templates: [{ id: 'tpl-1', name: 'Curator', role: 'Curator', instructions: 'Keep docs indexed.' }],
  }, {
    actions: {
      saveTemplate: async () => { throw new Error('Another template is already called "Curator"') },
    },
  })
  assert.deepEqual(collect(n => n.props['data-template']).map(n => n.props['data-template']), ['blank', 'tpl-1'])
  button('Curator').props.onClick()
  assert.equal(draftField('Label').props.value, 'Curator')
  button('Save as template').props.onClick()
  assert.equal(draftField('Template name').props.value, 'Curator 2')
  button('Save').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const alert = collect(n => n.props?.role === 'alert')[0]
  assert.ok(alert)
  assert.match(flatten(alert).join(''), /Another template is already called "Curator"/)
})

test('switching templates protects edits to either field, including when switching to Blank', () => {
  render({ models: MODELS })
  editField('Label', 'Custom')
  confirmations.push(false, true, false, true)
  button('Researcher').props.onClick()
  assert.equal(button('Blank').props['aria-pressed'], true)
  assert.equal(draftField('Label').props.value, 'Custom')
  button('Researcher').props.onClick()
  assert.equal(draftField('Label').props.value, 'Researcher')
  editField('Instructions', 'My plan')
  button('Blank').props.onClick()
  assert.equal(button('Researcher').props['aria-pressed'], true)
  assert.equal(draftField('Instructions').props.value, 'My plan')
  button('Blank').props.onClick()
  assert.equal(draftField('Instructions').props.value, '')
  assert.equal(draftField('Label').props.value, '')
  assert.equal(confirmations.length, 0)
})

test('Main Bot switch and expandable Capabilities & Permissions section forward initial config without <details>', async () => {
  const created = []
  permissionPickerProps = null
  render({ models: MODELS, permissions: PERMISSIONS, capabilities: CAPABILITIES })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()

  const mainSwitch = collect(n => n.type === 'button' && n.props.role === 'switch' && n.props['aria-label'] === 'Main Bot')[0]
  assert.ok(mainSwitch)
  assert.equal(mainSwitch.props['aria-checked'], false)
  mainSwitch.props.onClick()

  const expandBtn = collect(n => n.type === 'button' && n.props.className === 'bt-create-expand')[0]
  assert.ok(expandBtn)
  assert.equal(expandBtn.props['aria-expanded'], false)
  expandBtn.props.onClick()
  assert.equal(collect(n => n.type === 'details').length, 0)
  assert.ok(permissionPickerProps)

  permissionPickerProps.onPick('read-only')
  const modeGroup = collect(n => n.props?.role === 'group' && n.props['aria-label'] === 'DSH tools & plugins')[0]
  assert.ok(modeGroup)
  collect(n => n.type === 'button' && flatten(n).join('') === 'Restrict')[0].props.onClick()

  const skillsSwitch = collect(n => n.type === 'button' && n.props.role === 'switch' && n.props['aria-label'] === 'Inherit DSH skills')[0]
  assert.ok(skillsSwitch)
  skillsSwitch.props.onClick()

  // Built-in skill offers only Off / In catalog; custom skill and MCP offer Off / In catalog / Always on.
  const capRow = name => collect(n => n.props?.['data-cap'] === name)[0]
  const capBtn = (name, label) => {
    const row = capRow(name)
    const found = []
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.type === 'button' && flatten(node).join('') === label) found.push(node)
      walk(node.props?.children)
    }
    walk(row)
    return found[0]
  }
  assert.equal(capBtn('blast-radius', 'Always on'), undefined)
  capBtn('blast-radius', 'In catalog').props.onClick()
  capBtn('custom-lint', 'Always on').props.onClick()
  capBtn('docs-mcp', 'Always on').props.onClick()
  button('Researcher').props.onClick()
  button('Blank').props.onClick()

  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].main, true)
  assert.equal(created[0].permission, 'read-only')
  assert.deepEqual({ ...created[0].dshAccess, deny: [...created[0].dshAccess.deny], allow: [...created[0].dshAccess.allow] }, { mode: 'restrict', skills: false, deny: [], allow: [] })
  assert.deepEqual([...created[0].capabilities], ['custom-lint', 'docs-mcp'])
  assert.deepEqual([...created[0].packs], ['blast-radius'])
})

test('team picker creates an explicit subset, including the empty selection', async () => {
  for (const selected of [[], ['builtin:blast-radius', 'custom:custom-lint', 'dsh:skill:guide', 'dsh:tool:web_search']]) {
    let payload
    teamPickerProps = null
    render({ models: MODELS, capabilities: CAPABILITIES }, { actions: {
      listTeamCapabilities: async () => ({ items: [] }),
      createBot: async data => { payload = data; return { id: 'new' } },
    } })
    assert.equal(button('Create').props.disabled, true)
    await settleCatalog()
    collect(n => n.props.className === 'bt-create-expand')[0].props.onClick()
    assert.deepEqual([...teamPickerProps.value], [])
    if (selected.length) teamPickerProps.onChange(selected)
    button('Asset manager').props.onClick()
    await button('Create').props.onClick()
    assert.equal(payload.dshAccess.mode, 'restrict')
    assert.deepEqual([...payload.dshAccess.selected], selected.slice(2))
    assert.deepEqual([...(payload.capabilities ?? [])], selected.length ? ['custom-lint'] : [])
    assert.deepEqual([...(payload.packs ?? [])], selected.length ? ['blast-radius'] : [])
  }
})

const legacyLabel = 'Use legacy rules instead of individual grants'
const unknownEndpoint = () => { throw Object.assign(new Error('Unknown endpoint list-team-capabilities'), { code: 'bot/not-found' }) }

test('unsupported catalogue requires consent even when collapsed and starts with restricted legacy rules', async () => {
  let payload
  render({ models: MODELS }, { actions: { listTeamCapabilities: unknownEndpoint, createBot: async data => { payload = data } } })
  await settleCatalog()
  button('Create').props.onClick()
  assert.equal(payload, undefined)
  button(legacyLabel).props.onClick()
  assert.equal(button('Create').props.disabled, false)
  button('Create').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(payload.dshAccess)), { mode: 'restrict', skills: false, allow: [], deny: [] })
})

test('network, malformed and unrelated failures never permit legacy creation', async () => {
  for (const listTeamCapabilities of [() => { throw new Error('offline') }, () => ({}),
    () => { throw Object.assign(new Error('Unknown endpoint list-team-capabilities'), { code: 'bot/forbidden' }) }]) {
    render({ models: MODELS }, { actions: { listTeamCapabilities } })
    await settleCatalog()
    assert.equal(button('Create').props.disabled, true)
    assert.equal(button(legacyLabel), undefined)
    assert.ok(button('Retry'))
  }
})

test('retry after a host upgrade restores explicit empty grants instead of submitting legacy rules', async () => {
  let upgraded = false
  let payload
  render({ models: MODELS }, { actions: {
    listTeamCapabilities: () => upgraded ? { items: [] } : unknownEndpoint(),
    createBot: async data => { payload = data },
  } })
  await settleCatalog()
  button(legacyLabel).props.onClick()
  upgraded = true
  button('Retry').props.onClick()
  assert.equal(button('Create').props.disabled, true)
  await settleCatalog()
  button('Create').props.onClick()
  assert.deepEqual([...payload.dshAccess.selected], [])
})

test('team picker pre-selects live default DSH tools only and respects user unchecking all', async () => {
  const catalogItems = [
    { id: 'dsh:tool:read', name: 'read', kind: 'tool', source: 'dsh', globalAllowed: true, meta: { assignable: true } },
    { id: 'dsh:tool:bash', name: 'bash', kind: 'tool', source: 'dsh', globalAllowed: true, meta: { assignable: true } },
    { id: 'dsh:tool:write', name: 'write', kind: 'tool', source: 'dsh', teamDisabled: true, meta: { assignable: true } },
    { id: 'dsh:tool:asset_catalog', name: 'asset_catalog', kind: 'tool', source: 'dsh', meta: { assignable: true } },
    { id: 'dsh:tool:subagent', name: 'subagent', kind: 'tool', source: 'dsh', meta: { assignable: false } },
  ]
  const createWith = async (change) => {
    let payload
    teamPickerProps = null
    render({ models: MODELS, capabilities: CAPABILITIES }, { actions: {
      listTeamCapabilities: async () => ({ items: catalogItems }),
      createBot: async data => { payload = data; return { id: 'new' } },
    } })
    await settleCatalog()
    collect(n => n.props.className === 'bt-create-expand')[0].props.onClick()
    assert.deepEqual([...teamPickerProps.value], ['dsh:tool:read', 'dsh:tool:bash'])
    if (change) change(teamPickerProps)
    await button('Create').props.onClick()
    return payload
  }

  // 1. Unmodified submit inherits global tools dynamically without copying them to selected.
  const unmodified = await createWith()
  assert.deepEqual([...unmodified.dshAccess.selected], [])
  assert.deepEqual([...unmodified.dshAccess.deny], [])

  // 2. Unchecking bash records an exact deny entry without touching selected.
  const deniedBash = await createWith(p => p.onChange(['dsh:tool:read']))
  assert.deepEqual([...teamPickerProps.value], ['dsh:tool:read'])
  assert.deepEqual([...deniedBash.dshAccess.selected], [])
  assert.deepEqual([...deniedBash.dshAccess.deny], ['bash'])

  // 3. Unchecking everything denies all global tools and keeps selected empty.
  const deniedAll = await createWith(p => p.onChange([]))
  assert.deepEqual([...teamPickerProps.value], [])
  assert.deepEqual([...deniedAll.dshAccess.selected], [])
  assert.deepEqual([...deniedAll.dshAccess.deny], ['read', 'bash'])

  // 4. Checking a non-global tool adds only that tool to selected.
  const extra = await createWith(p => p.onChange(['dsh:tool:read', 'dsh:tool:bash', 'dsh:tool:asset_catalog']))
  assert.deepEqual([...extra.dshAccess.selected], ['dsh:tool:asset_catalog'])
  assert.deepEqual([...extra.dshAccess.deny], [])
})
