import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { apply } from '../index.js'
import { TEAM_TOOLS } from '../src/host/constants.js'
import {
  STARTER_BOT_TEMPLATES,
  TEMPLATE_MAX_COUNT,
  sanitizeBotTemplates,
  suggestTemplateName,
} from '../src/shared/bot-templates.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

function openRuntime(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') ctx.route = route
    return register(route)
  }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (
    await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json()
  )
  return { ctx, rt, call }
}

const LEGACY_TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('TEAM_TOOLS exposes no template tools', () => {
  assert.equal(TEAM_TOOLS.some(name => /template/i.test(name)), false)
})

test('sanitizeBotTemplates and suggestTemplateName handle edge cases cleanly', () => {
  assert.deepEqual(sanitizeBotTemplates(null), STARTER_BOT_TEMPLATES.map(entry => ({ ...entry })))
  assert.deepEqual(sanitizeBotTemplates([]), [])
  const cleaned = sanitizeBotTemplates([
    null,
    { id: 'blank', name: 'Blank', role: 'x', instructions: 'y' },
    { id: 't1', name: '  One   Two  ', role: 'r'.repeat(40), instructions: '  hello  ', seed: true },
    { id: 't1', name: 'Duplicate id', role: 'x', instructions: 'y' },
    { id: 't2', name: '   ', role: 'x', instructions: 'y' },
  ])
  assert.equal(cleaned.length, 1)
  assert.deepEqual(cleaned[0], {
    id: 't1',
    name: 'One Two',
    role: 'r'.repeat(24),
    instructions: 'hello',
    seed: true,
  })
  assert.equal(suggestTemplateName('Researcher', []), 'Researcher')
  assert.equal(suggestTemplateName('Researcher', ['researcher', 'Researcher 2']), 'Researcher 3')
  assert.equal(suggestTemplateName('   ', ['a']), '')
  const long = 'A'.repeat(40)
  assert.equal(suggestTemplateName(long, [long]).length <= 40, true)
  assert.equal(suggestTemplateName(long, [long]).endsWith(' 2'), true)
})

test('host store seeds starter templates, persists CRUD, preserves empty array, and enforces validation & read-only', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-templates-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(LEGACY_TEAM))
  const first = openRuntime(home)
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  try {
    const initial = await first.call('state', { since: -1 })
    assert.equal(initial.ok, true)
    assert.deepEqual(initial.value.templates.map(item => item.id), ['asset-manager', 'researcher', 'task-dispatcher'])
    assert.equal(initial.value.templates.every(item => item.seed === true), true)

    // Validation failures
    assert.equal((await first.call('template-save', { name: '  ', role: 'R', instructions: '' })).error.code, 'bot/invalid')
    assert.equal((await first.call('template-save', { name: 'Empty', role: '  ', instructions: '  ' })).error.code, 'bot/invalid')
    assert.equal((await first.call('template-save', { name: 'asset manager', role: 'X', instructions: '' })).error.code, 'bot/invalid')
    assert.equal((await first.call('template-save', { id: 'blank', name: 'X', role: 'X', instructions: '' })).error.code, 'bot/not-found')
    assert.equal((await first.call('template-save', { id: 'missing', name: 'X', role: 'X', instructions: '' })).error.code, 'bot/not-found')
    assert.equal((await first.call('template-delete', { id: 'missing' })).error.code, 'bot/not-found')

    // Create custom template
    const created = await first.call('template-save', {
      name: 'Docs Curator',
      role: 'Curator',
      instructions: 'Maintain docs index.',
    })
    assert.equal(created.ok, true)
    assert.match(created.value.id, /^tpl-/)
    assert.equal(created.value.seed, undefined)

    // Edit starter template clears `seed`
    const edited = await first.call('template-save', {
      id: 'asset-manager',
      name: '资产管理员',
      role: '资产管理员',
      instructions: '负责沉淀团队知识资产。',
    })
    assert.equal(edited.ok, true)
    assert.equal(edited.value.id, 'asset-manager')
    assert.equal('seed' in edited.value, false)

    // Delete all templates and verify empty array stays empty after restart
    for (const id of ['asset-manager', 'researcher', 'task-dispatcher', created.value.id]) {
      const del = await first.call('template-delete', { id })
      assert.equal(del.ok, true)
      assert.deepEqual(del.value, { id })
    }
    const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.deepEqual(persisted.templates, [])
  } finally {
    await first.ctx.dispose()
  }

  // Reload host and confirm deleted starters do NOT resurrect
  const second = openRuntime(home)
  try {
    const reloaded = await second.call('state', { since: -1 })
    assert.equal(reloaded.ok, true)
    assert.deepEqual(reloaded.value.templates, [])

    // Max count cap
    second.rt.state.templates = Array.from({ length: TEMPLATE_MAX_COUNT }, (_, i) => ({
      id: `t-${i}`,
      name: `Template ${i}`,
      role: 'Role',
      instructions: 'Do work',
    }))
    const over = await second.call('template-save', { name: 'One too many', role: 'R', instructions: '' })
    assert.equal(over.ok, false)
    assert.equal(over.error.code, 'bot/invalid')
    assert.match(over.error.message, new RegExp(`At most ${TEMPLATE_MAX_COUNT} templates`))

    // Read-only rejection
    second.rt.readOnly = () => 'Read-only team'
    const roSave = await second.call('template-save', { id: 't-0', name: 'Renamed', role: 'R', instructions: '' })
    assert.equal(roSave.error.code, 'bot/read-only')
    const roDel = await second.call('template-delete', { id: 't-0' })
    assert.equal(roDel.error.code, 'bot/read-only')
  } finally {
    await second.ctx.dispose()
  }
})

test('store sanitizes corrupt templates field on load', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-templates-corrupt-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...LEGACY_TEAM, templates: 'not-an-array' }))
  const env = openRuntime(home)
  t.after(async () => {
    await env.ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const state = await env.call('state', { since: -1 })
  assert.deepEqual(state.value.templates.map(item => item.id), ['asset-manager', 'researcher', 'task-dispatcher'])
})

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { TemplatesPage } from './src/client/template-settings.js'
      export { BotSettingsForm } from './src/client/bot-settings.js'
      export { DICTIONARY, installLocale, loadAllLocales } from './src/client/i18n.js'
    `,
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function makeRenderer() {
  const slotMap = new Map()
  let currentPath = 'root'
  let idx = 0
  let rootFn = null
  let tree = null
  const getSlots = () => {
    if (!slotMap.has(currentPath)) slotMap.set(currentPath, [])
    return slotMap.get(currentPath)
  }
  const expand = (node, path = 'root', seen = new Set()) => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`, seen))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const nextPath = `${path}:${node.type.name}:${node.props?.key ?? ''}`
      seen.add(nextPath)
      const prevPath = currentPath
      const prevIdx = idx
      currentPath = nextPath
      idx = 0
      const rendered = node.type(node.props)
      currentPath = prevPath
      idx = prevIdx
      return expand(rendered, nextPath, seen)
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children, path, seen) } }
  }
  const rerender = () => {
    const seen = new Set()
    currentPath = 'root'
    idx = 0
    tree = expand(rootFn(), 'root', seen)
    for (const key of [...slotMap.keys()]) {
      if (key !== 'root' && !seen.has(key)) slotMap.delete(key)
    }
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    Fragment: 'fragment',
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect() {},
    useLayoutEffect() {},
    useRef: (current) => {
      const slots = getSlots()
      const i = idx++
      if (!(i in slots)) slots[i] = { current }
      return slots[i]
    },
    useState: (init) => {
      const slots = getSlots()
      const i = idx++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], (val) => { slots[i] = typeof val === 'function' ? val(slots[i]) : val; rerender() }]
    },
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, setTimeout, clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: n => n } : {}),
  })
  const render = (fn) => { slotMap.clear(); rootFn = fn; rerender() }
  const collect = (pred, node = tree, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(item => collect(pred, item, out)); return out }
    if (pred(node)) out.push(node)
    collect(pred, node.props?.children, out)
    return out
  }
  const textOf = (node) => {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return textOf(node.props?.children)
  }
  return { mod: mod.exports, React, render, rerender, collect, textOf }
}

test('TemplatesPage supports list, create, localized starter edit, two-click delete, and read-only', async () => {
  const ui = makeRenderer()
  await ui.mod.loadAllLocales()
  const off = ui.mod.installLocale({
    getLocale: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }] }),
    subscribe: () => () => {},
    register: () => () => {},
    bind: () => (key, params) => {
      const text = ui.mod.DICTIONARY.zh?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? `{${k}}`) : text
    },
  })
  try {
    const saved = []
    const deleted = []
    const roster = {
      templates: STARTER_BOT_TEMPLATES.map(item => ({ ...item })),
    }
    const actions = {
      saveTemplate: async payload => { saved.push(payload); return { id: payload.id ?? 'tpl-new', ...payload } },
      deleteTemplate: async id => { deleted.push(id); return { id } },
    }
    ui.render(() => ui.mod.TemplatesPage({ roster, actions, run: p => p }))
    assert.deepEqual(ui.collect(n => n.props?.['data-template-row']).map(n => n.props['data-template-row']), ['asset-manager', 'researcher', 'task-dispatcher'])
    assert.equal(ui.collect(n => n.props?.className === 'bt-connector-name').map(ui.textOf)[0], '资产管理员')

    // Create template
    ui.collect(n => n.type === 'button' && ui.textOf(n).includes('新建模板'))[0].props.onClick()
    ui.collect(n => n.type === 'input' && n.props['aria-label'] === '模板名称')[0].props.onChange({ target: { value: 'Ops' } })
    ui.collect(n => n.type === 'input' && n.props['aria-label'] === '角色标签')[0].props.onChange({ target: { value: 'Ops' } })
    ui.collect(n => n.type === 'textarea' && n.props['aria-label'] === '职责指令')[0].props.onChange({ target: { value: 'Run ops.' } })
    await ui.collect(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.deepEqual(JSON.parse(JSON.stringify(saved[0])), { name: 'Ops', role: 'Ops', instructions: 'Run ops.' })

    // Edit localized starter sends localized name/role/instructions with its id
    const assetRow = ui.collect(n => n.props?.['data-template-row'] === 'asset-manager')[0]
    ui.collect(n => n.type === 'button' && ui.textOf(n) === '编辑', assetRow)[0].props.onClick()
    assert.equal(ui.collect(n => n.type === 'input' && n.props['aria-label'] === '模板名称')[0].props.value, '资产管理员')
    await ui.collect(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.equal(saved[1].id, 'asset-manager')
    assert.equal(saved[1].name, '资产管理员')

    // Two-click delete
    const delBtn = () => ui.collect(n => n.type === 'button' && (ui.textOf(n) === '删除' || ui.textOf(n) === '再点一次删除。'), ui.collect(n => n.props?.['data-template-row'] === 'researcher')[0])[0]
    delBtn().props.onClick()
    assert.equal(deleted.length, 0)
    assert.equal(ui.textOf(delBtn()), '再点一次删除。')
    delBtn().props.onClick()
    assert.deepEqual(deleted, ['researcher'])

    // Read-only disables buttons
    ui.render(() => ui.mod.TemplatesPage({ roster: { ...roster, readOnly: 'locked' }, actions, run: p => p }))
    assert.equal(ui.collect(n => n.type === 'button' && n.props?.['data-tour'] === 'template-add')[0].props.disabled, true)
    assert.equal(ui.collect(n => n.type === 'button' && ui.textOf(n) === '编辑')[0].props.disabled, true)
  } finally {
    off()
  }
})

test('BotSettingsForm supports inline Save as template with prefill, empty guard, and error display', async () => {
  const ui = makeRenderer()
  const saved = []
  let fail = false
  const actions = {
    updateBot: () => Promise.resolve(),
    saveTemplate: async (payload) => {
      if (fail) throw new Error('Duplicate template')
      saved.push(payload)
      return { id: 'tpl-x', ...payload }
    },
  }
  const roster = {
    mainBotIds: ['other'],
    mainBotId: 'other',
    rooms: [],
    models: [],
    memory: false,
    templates: [{ id: 't1', name: 'Curator', role: 'Curator', instructions: 'Old' }],
  }

  // Empty role & instructions disables row button
  ui.render(() => ui.mod.BotSettingsForm({
    bot: { id: 'b0', name: 'BlankBot', role: '', instructions: '', capabilities: [] },
    roster, actions, run: p => p,
  }))
  const emptyBtn = ui.collect(n => n.type === 'button' && ui.textOf(n).includes('Save as template'))[0]
  assert.equal(emptyBtn.props.disabled, true)

  // Bot with role & instructions prefills unique name and calls saveTemplate
  ui.render(() => ui.mod.BotSettingsForm({
    bot: { id: 'b1', name: 'Helper', role: 'Curator', instructions: 'Catalog team assets.', capabilities: [] },
    roster, actions, run: p => p,
  }))
  ui.collect(n => n.type === 'button' && ui.textOf(n).includes('Save as template'))[0].props.onClick()
  const input = ui.collect(n => n.type === 'input' && n.props['aria-label'] === 'Template name')[0]
  assert.equal(input.props.value, 'Curator 2')
  await ui.collect(n => n.type === 'button' && ui.textOf(n) === 'Save template')[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ name: 'Curator 2', role: 'Curator', instructions: 'Catalog team assets.' }])

  // Error path surfaces alert inside form
  fail = true
  ui.collect(n => n.type === 'button' && ui.textOf(n).includes('Save as template'))[0].props.onClick()
  await ui.collect(n => n.type === 'button' && ui.textOf(n) === 'Save template')[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const alert = ui.collect(n => n.props?.role === 'alert')[0]
  assert.ok(alert)
  assert.match(ui.textOf(alert), /Duplicate template/)
})
