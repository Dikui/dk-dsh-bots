import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { ZH } from '../src/client/locales/zh.js'
import { JA } from '../src/client/locales/ja.js'
import { KO } from '../src/client/locales/ko.js'
import { ES } from '../src/client/locales/es.js'
import { FR } from '../src/client/locales/fr.js'
import { DE } from '../src/client/locales/de.js'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/capability-settings.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [initial, () => {}], useEffect() {}, useLayoutEffect() {},
  useMemo: make => make(), useCallback: fn => fn, useRef: current => ({ current }), Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: () => react })
const { BotCapabilitiesCard, CapabilitiesPage, MemoryPackage } = module.exports
const Card = () => {}
const items = [{ name: 'echo', kind: 'mcp' }, { name: 'guide', kind: 'skill' }, { name: 'bundle', kind: 'pack' }]
const walk = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
  ? node.flatMap(walk) : [node, ...walk(node.props?.children)]
const textOf = node => typeof node === 'string' ? node : Array.isArray(node)
  ? node.map(textOf).join('') : textOf(node?.props?.children ?? '')
const render = (bot = {}, extra = {}) => BotCapabilitiesCard({
  bot: { id: 'writer', ...bot }, roster: { capabilities: items }, Card,
  actions: { setBotCapability() {} }, run: promise => promise, ...extra,
})
const groups = tree => walk(tree).filter(node => node.type?.name === 'Segmented')

const noPackage = { engines: [], active: null, failed: false, legacy: false }
const memA = { id: 'mem-a', version: '1.0.0', source: 'https://github.com/acme/mem-a', digest: 'a'.repeat(64), revision: '1'.repeat(40) }
const memB = { id: 'mem-b', version: '2.0.0', source: '/projects/mem-b', digest: 'b'.repeat(64), revision: null }
const reviewFor = (engine, reviewId = 'review-1') => ({ ...engine, reviewId })
const flush = async () => { await new Promise(resolve => setImmediate(resolve)) }

function mountMemory(initialEntry, options = {}) {
  const refs = []
  const states = []
  let entry = initialEntry
  let tree = null
  const render = (next = entry) => {
    entry = next
    let slot = 0
    const originalUseState = react.useState
    const originalUseRef = react.useRef
    react.useState = initial => {
      const index = slot++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], value => {
        states[index] = typeof value === 'function' ? value(states[index]) : value
      }]
    }
    react.useRef = initial => {
      const index = slot++
      return refs[index] ??= { current: initial }
    }
    try {
      tree = MemoryPackage({
        entry, actions: options.actions ?? { manageMemoryPackage: async () => ({}) },
        run: options.run ?? (promise => promise), readOnly: Boolean(options.readOnly),
      })
    } finally {
      react.useState = originalUseState
      react.useRef = originalUseRef
    }
    return tree
  }
  const nodes = () => walk(tree)
  const buttons = action => nodes().filter(node => node.type === 'button' && (action === undefined || node.props['data-action'] === action))
  const engineRow = id => nodes().find(node => node.props?.['data-engine'] === id)
  const engineButtons = id => walk(engineRow(id)).filter(node => node.type === 'button')
  const engineButton = (id, action) => engineButtons(id).find(node => node.props['data-action'] === action)
  const input = () => nodes().find(node => node.type === 'input')
  const clickHandler = async handler => { const result = await handler(); await flush(); render(); return result }
  return {
    render, tree: () => tree, nodes, buttons,
    button: action => buttons(action)[0],
    engineRow, engineButtons, engineButton, input,
    text: () => textOf(tree),
    alerts: () => nodes().filter(node => node.props?.role === 'alert').map(textOf),
    setSource: value => { input().props.onChange({ target: { value } }); render() },
    inspect: () => clickHandler(() => buttons('inspect')[0].props.onClick()),
    submitSource: () => clickHandler(() => nodes().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })),
    click: action => clickHandler(() => buttons(action)[0].props.onClick()),
    clickIn: (id, action) => clickHandler(() => engineButton(id, action).props.onClick()),
  }
}

test('memory engines list state, active restrictions and read-only mode', async () => {
  const entry = { engines: [memA, memB], active: 'mem-a', failed: false, legacy: false }
  const calls = []
  const m = mountMemory(entry, { actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }); return entry } } })
  m.render()
  assert.ok(!m.text().includes('Choose one memory engine for all Bots. Each Bot’s memories stay separate.'))
  const head = m.nodes().find(node => node.props?.className === 'bt-la-sec-head' && textOf(node).includes('Memory'))
  assert.ok(walk(head).some(node => node.props?.['data-action'] === 'toggle-install' && node.type === 'button'))
  const list = m.nodes().find(node => String(node.props?.className).includes('bt-memory-engines'))
  assert.equal(list.props.className, 'bt-set-card bt-connectors-card bt-memory-engines')
  assert.ok(walk(list).some(node => node.props?.['data-builtin']))
  assert.ok(walk(list).some(node => node.props?.['data-engine'] === 'mem-a'))
  assert.ok(walk(list).some(node => node.props?.['data-engine'] === 'mem-b'))
  assert.equal(m.nodes().filter(node => String(node.props?.className).split(' ').includes('bt-memory-engine')).length, 3)
  assert.ok(!m.nodes().some(node => String(node.props?.className).split(' ').includes('bt-engine-icon')))
  assert.deepEqual(m.engineButtons('mem-a').map(b => b.props['data-action']), ['more', 'disable'])
  assert.equal(m.engineRow('mem-a').props['data-active'], true)
  assert.equal(m.engineRow('mem-b').props['data-active'], false)
  assert.doesNotMatch(textOf(m.nodes().find(node => node.props?.['data-builtin'])), /Default/)
  for (const row of [m.nodes().find(node => node.props?.['data-builtin']), m.engineRow('mem-a'), m.engineRow('mem-b')]) {
    assert.equal(textOf(walk(row).find(node => node.props?.className === 'bt-tag')), 'Mem')
  }
  assert.ok(!textOf(m.engineRow('mem-a')).includes('v1.0.0'))
  assert.ok(!textOf(m.engineRow('mem-b')).includes('v2.0.0'))
  const builtinRow = m.nodes().find(node => node.props?.['data-builtin'])
  for (const row of [builtinRow, m.engineRow('mem-a'), m.engineRow('mem-b')]) {
    assert.ok(walk(row).some(node => node.props?.className === 'bt-connector-name'))
    assert.ok(walk(row).some(node => node.props?.className === 'bt-connector-status'))
    assert.ok(walk(row).some(node => node.props?.className === 'bt-connector-text'))
  }
  assert.ok(!walk(list).some(node => node.type === 'strong'))
  assert.equal(m.engineButton('mem-a', 'more').props['aria-expanded'], false)
  await m.clickIn('mem-a', 'more')
  assert.equal(m.engineButton('mem-a', 'more').props['aria-expanded'], true)
  assert.ok(textOf(m.engineRow('mem-a')).includes('Active'))
  assert.ok(m.text().includes('Active for all Bots. Disable it before updating or uninstalling; disabling switches back to built-in memory.'))
  assert.deepEqual(m.engineButtons('mem-b').map(b => b.props['data-action']), ['enable', 'more', 'update', 'uninstall'])
  assert.ok(m.text().includes('Uninstalling removes the engine package only; memories are kept.'))
  assert.equal(m.engineButton('mem-a', 'update'), undefined)
  assert.equal(m.engineButton('mem-a', 'uninstall'), undefined)

  const refused = []
  const ro = mountMemory(entry, { readOnly: true, actions: { manageMemoryPackage: async payload => { refused.push({ ...payload }) } } })
  ro.render()
  assert.ok(ro.text().includes('Bots is read-only. Memory engines cannot be changed.'))
  for (const node of [...ro.buttons(), ro.input()]) assert.equal(node.props.disabled, true)
  await ro.clickIn('mem-a', 'disable')
  await ro.clickIn('mem-b', 'enable')
  await ro.clickIn('mem-b', 'update')
  await ro.clickIn('mem-b', 'uninstall')
  await ro.inspect()
  assert.deepEqual(refused, [])
  assert.deepEqual(calls, [])
})

test('installing a memory engine inspects first, shows the native code warning, and installs only after explicit confirmation', async () => {
  const calls = []
  const preview = reviewFor({ id: 'mem-new', version: '1.2.3', source: 'https://github.com/acme/mem', digest: 'c'.repeat(64), revision: 'd'.repeat(40) }, 'review-xyz')
  const m = mountMemory(noPackage, { actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }); return payload.action === 'inspect' ? preview : { ...noPackage, engines: [preview] } } } })
  m.render()
  assert.ok(m.text().includes('Built-in Memory'))
  assert.equal(m.nodes().find(n => n.props['data-builtin']).props['data-active'], true)
  assert.equal(m.button('toggle-install').props['aria-expanded'], false)
  await m.click('toggle-install')
  assert.equal(m.button('toggle-install').props['aria-expanded'], true)
  m.setSource('  https://github.com/acme/mem  ')
  await m.inspect()
  assert.deepEqual(calls, [{ action: 'inspect', source: 'https://github.com/acme/mem' }])
  assert.ok(m.text().includes('Review installation: mem-new'))
  for (const value of ['1.2.3', 'https://github.com/acme/mem', preview.digest, preview.revision]) assert.ok(m.text().includes(value), value)
  assert.ok(m.text().includes("Memory engines are native code and can run arbitrary code with Bots' host permissions. Only install packages you trust."))
  assert.ok(m.text().includes('Inspection does not run the package'))
  assert.ok(m.text().includes('Install engine'))
  assert.equal(calls.length, 1)
  await m.click('confirm-install')
  assert.deepEqual(calls[1], { action: 'install', reviewId: 'review-xyz' })
  assert.ok(!m.text().includes('Review installation:'))
  assert.equal(m.input().props.value, '')
  assert.equal(m.button('toggle-install').props['aria-expanded'], false)
  assert.equal(calls.length, 2)
})

test('a local folder source is inspected and reviewed as a local folder without revision', async () => {
  const calls = []
  const preview = reviewFor({ id: 'local-mem', version: '0.1.0', source: '/projects/local-mem', digest: 'e'.repeat(64), revision: null }, 'review-local')
  const m = mountMemory(noPackage, { actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }); return payload.action === 'inspect' ? preview : noPackage } } })
  m.render()
  m.setSource(' /projects/local-mem ')
  await m.submitSource()
  assert.deepEqual(calls[0], { action: 'inspect', source: '/projects/local-mem' })
  assert.ok(m.text().includes('Local folder'))
  assert.ok(!m.text().includes('undefined'))
  assert.ok(m.text().includes('Review installation: local-mem'))
  await m.click('confirm-install')
  assert.deepEqual(calls[1], { action: 'install', reviewId: 'review-local' })
})

test('empty sources and inspections without a review ID never reach install', async () => {
  const calls = []
  const m = mountMemory(noPackage, { actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }) } } })
  m.render()
  await m.inspect()
  assert.deepEqual(calls, [])
  assert.ok(m.alerts().some(text => text.includes('Enter a GitHub repository URL or an absolute local folder.')))
  m.setSource('/projects/empty')
  await m.inspect()
  assert.deepEqual(calls, [{ action: 'inspect', source: '/projects/empty' }])
  assert.ok(m.alerts().some(text => text.includes('Inspection did not return an install review.')))
  assert.equal(m.button('confirm-install'), undefined)
})

test('cancelling a review keeps no install action', async () => {
  const calls = []
  const preview = reviewFor(memB, 'review-cancel')
  const m = mountMemory(noPackage, { actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }); return preview } } })
  m.render()
  m.setSource('/projects/mem-b')
  await m.inspect()
  const cancel = m.buttons().find(node => textOf(node) === 'Cancel')
  cancel.props.onClick()
  m.render()
  assert.equal(m.button('confirm-install'), undefined)
  assert.equal(calls.length, 1)
  assert.equal(m.input().props.value, '/projects/mem-b')
})

test('inactive engines update through inspect(id) and an explicit review, while the active engine cannot be updated or removed', async () => {
  const entry = { engines: [memA, memB], active: 'mem-a', failed: false, legacy: false }
  const updated = { ...memB, version: '2.1.0', revision: 'f'.repeat(40) }
  const calls = []
  const m = mountMemory(entry, { actions: { manageMemoryPackage: async payload => {
    calls.push({ ...payload })
    return payload.action === 'inspect' ? reviewFor(updated, 'review-update') : { ...entry, engines: [memA, updated] }
  } } })
  m.render()
  assert.equal(m.engineButton('mem-a', 'update'), undefined)
  assert.equal(m.engineButton('mem-a', 'uninstall'), undefined)
  await m.clickIn('mem-b', 'update')
  assert.deepEqual(calls, [{ action: 'inspect', id: 'mem-b' }])
  assert.ok(m.text().includes('Review update: mem-b'))
  assert.ok(m.text().includes('2.1.0'))
  assert.ok(m.text().includes("can run arbitrary code with Bots' host permissions"))
  assert.ok(m.text().includes('Install update'))
  assert.equal(calls.length, 1)
  await m.click('confirm-install')
  assert.deepEqual(calls[1], { action: 'install', reviewId: 'review-update' })
  assert.ok(!m.text().includes('Review update:'))

  m.render({ ...entry, engines: [memA, updated], active: null })
  assert.ok(m.engineButton('mem-a', 'update'))
  assert.ok(m.engineButton('mem-a', 'uninstall'))
  assert.equal(textOf(m.engineButton('mem-a', 'enable')), 'Enable')
  assert.equal(m.nodes().find(n => n.props['data-builtin']).props['data-active'], true)
  assert.equal(m.button('restore'), undefined)
})

test('built-in card switches back by disabling only the active package', async () => {
  const calls = []
  const m = mountMemory({ ...noPackage, engines: [memA, memB], active: memB.id }, {
    actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }) } },
  })
  m.render()
  const builtin = m.nodes().find(n => n.props['data-builtin'])
  assert.equal(builtin.props['data-active'], false)
  assert.deepEqual(walk(builtin).filter(n => n.type === 'button').map(textOf), ['Enable'])
  await m.click('restore')
  assert.deepEqual(calls, [{ action: 'disable', id: memB.id }])
})

test('enable/switch, disable and confirmed uninstall send only the selected engine action', async () => {
  const entry = { engines: [memA, memB], active: 'mem-a', failed: false, legacy: false }
  const calls = []
  const m = mountMemory(entry, { actions: { manageMemoryPackage: async payload => { calls.push({ ...payload }); return entry } } })
  m.render()
  await m.clickIn('mem-b', 'enable')
  assert.deepEqual(calls.at(-1), { action: 'enable', id: 'mem-b' })
  await m.clickIn('mem-a', 'disable')
  assert.deepEqual(calls.at(-1), { action: 'disable', id: 'mem-a' })
  await m.clickIn('mem-b', 'uninstall')
  assert.equal(calls.length, 2)
  assert.equal(textOf(m.engineButton('mem-b', 'uninstall')), 'Click again to uninstall.')
  await m.clickIn('mem-b', 'uninstall')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.at(-1), { action: 'uninstall', id: 'mem-b' })
  assert.equal(textOf(m.engineButton('mem-b', 'uninstall')), 'Uninstall')
})

test('busy operations disable every control and ignore duplicate clicks', async () => {
  const entry = { engines: [memB], active: null, failed: false, legacy: false }
  const calls = []
  const gate = Promise.withResolvers()
  const preview = reviewFor(memB, 'review-busy')
  const m = mountMemory(entry, { actions: { manageMemoryPackage: payload => { calls.push({ ...payload }); return payload.action === 'inspect' ? gate.promise : Promise.resolve(entry) } } })
  m.render()
  m.setSource('/projects/mem-b')
  const pending = m.button('inspect').props.onClick()
  await flush()
  m.render()
  assert.ok(m.text().includes('Inspecting…'))
  for (const node of [...m.buttons(), m.input()]) assert.equal(node.props.disabled, true, `${node.type}:${node.props['data-action']}`)
  await m.clickIn('mem-b', 'enable')
  await m.click('inspect')
  assert.equal(calls.length, 1)
  gate.resolve(preview)
  await pending
  await flush()
  m.render()
  assert.ok(m.text().includes('Review installation: mem-b'))
  assert.ok(m.buttons().every(node => !node.props.disabled))
})

test('errors are shown inline and clear the install review, including with a boolean run wrapper', async () => {
  const failures = []
  let failInstall = true
  const preview = reviewFor(memB, 'review-err')
  const actions = { manageMemoryPackage: async payload => {
    if (payload.action === 'inspect') return preview
    if (failInstall) throw new Error('Inspect this package again before installation')
    return { ...noPackage, engines: [memB] }
  } }
  const settingsRun = promise => promise.then(() => true, failure => { failures.push(failure); return false })
  const m = mountMemory(noPackage, { actions, run: settingsRun })
  m.render()
  m.setSource('/projects/mem-b')
  await m.inspect()
  assert.ok(m.text().includes('Review installation: mem-b'))
  await m.click('confirm-install')
  assert.equal(m.button('confirm-install'), undefined)
  assert.ok(m.alerts().some(text => text.includes('Inspect this package again before installation')))
  assert.equal(failures.length, 1)
  failInstall = false
  await m.inspect()
  assert.ok(m.text().includes('Review installation: mem-b'))
  assert.ok(!m.alerts().some(text => text.includes('Inspect this package again before installation')))
  await m.click('confirm-install')
  assert.ok(!m.text().includes('Review installation:'))
})

test('failed inspection shows the host error and keeps no review', async () => {
  const m = mountMemory(noPackage, { actions: { manageMemoryPackage: async () => { throw new Error('GitHub returned HTTP 404') } } })
  m.render()
  m.setSource('https://github.com/acme/missing')
  await m.inspect()
  assert.deepEqual(m.alerts(), ['GitHub returned HTTP 404'])
  assert.equal(m.button('confirm-install'), undefined)
})

test('legacy and failed engine notices are shown only when reported', () => {
  const m = mountMemory({ engines: [], active: null, failed: true, legacy: true })
  m.render()
  assert.ok(m.text().includes('Engine failed to load. Using built-in memory.'))
  assert.ok(m.text().includes('A previous Bots memory engine was found. Install an engine again to keep using it; your memories are kept.'))
  const clean = mountMemory(noPackage)
  clean.render()
  assert.ok(!clean.text().includes('failed to load'))
  assert.ok(!clean.text().includes('previous Bots memory engine'))
})

test('memory engine UI copy is translated in every supported locale, with Chinese labels', () => {
  const source = readFileSync(new URL('../src/client/capability-settings.js', import.meta.url), 'utf8')
  const keys = new Set()
  for (const match of source.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
    keys.add(match[2].replace(/\\'/g, "'"))
  }
  for (const [locale, dict] of Object.entries({ zh: ZH, ja: JA, ko: KO, es: ES, fr: FR, de: DE })) {
    for (const key of keys) assert.ok(Object.hasOwn(dict, key), `${locale} is missing: ${key}`)
  }
  for (const key of keys) assert.ok(typeof ZH[key] === 'string' && ZH[key].length > 0, `zh should translate: ${key}`)
  assert.equal(ZH['Bots memory engine'], 'Bots 记忆引擎')
  assert.equal(ZH['Install a memory engine'], '安装记忆引擎')
  assert.equal(ZH['Inspect package'], '检查安装包')
  assert.equal(ZH['Review installation: {id}'], '确认安装：{id}')
  assert.equal(ZH['Review update: {id}'], '确认更新：{id}')
  assert.equal(ZH['Bots is read-only. Memory engines cannot be changed.'], 'Bots 为只读状态，无法更改记忆引擎。')
  assert.equal(ZH['A previous Bots memory engine was found. Install an engine again to keep using it; your memories are kept.'], '检测到旧的 Bots 记忆引擎。请重新安装引擎以继续使用；已有记忆会保留。')
  assert.equal(ZH['Click again to uninstall.'], '再次点击以卸载。')
  assert.equal(ZH['Operation failed.'], '操作失败。')
})

test('each capability kind renders Always on, In catalog and Off from the saved Bot lists', () => {
  for (const item of items) {
    for (const [mode, fields] of [['always', { capabilities: [item.name] }], ['catalog', { packs: [item.name] }], ['off', {}]]) {
      const group = groups(render(fields)).find(node => node.props.label === item.name)
      assert.equal(group.props.value, mode)
      assert.deepEqual(Array.from(group.props.children, textOf), ['Always on', 'In catalog', 'Off'])
      assert.deepEqual(Array.from(group.props.children, node => node.props['aria-pressed']), ['always', 'catalog', 'off'].map(value => value === mode))
    }
  }
})

test('Shared capabilities hides Edit and Delete only for built-in rows', () => {
  const builtin = { name: 'built-in-guide', kind: 'skill', builtin: true }
  const builtinPack = { name: 'built-in-pack', kind: 'pack', items: [builtin.name], builtin: true }
  const savedPack = { name: 'saved-pack', kind: 'pack', items: [builtin.name] }
  const guide = items[1]
  const tree = CapabilitiesPage({ roster: { capabilities: [builtin, builtinPack, savedPack, guide] } })
  const rows = walk(tree).filter(node => node.props.item)
  for (const item of [builtin, builtinPack, savedPack, guide]) {
    const row = rows.find(node => node.props.item === item)
    const labels = walk(row.type(row.props)).filter(node => node.type === 'button').map(textOf)
    assert.deepEqual(labels, item.builtin ? [] : ['Edit', 'Delete'], item.name)
  }
})

test('the Bot picker omits Always on for built-ins and for packs with a built-in member', () => {
  const builtin = { name: 'built-in-guide', kind: 'skill', builtin: true }
  const builtinPack = { name: 'built-in-pack', kind: 'pack', items: [], builtin: true }
  const savedPack = { name: 'saved-pack', kind: 'pack', items: ['guide', builtin.name] }
  const roster = { capabilities: [...items, builtin, builtinPack, savedPack] }
  const options = (tree, name) => Array.from(groups(tree).find(node => node.props.label === name).props.children, textOf)
  const tree = render({}, { roster })
  for (const item of [builtin, builtinPack, savedPack]) {
    assert.deepEqual(options(tree, item.name), ['In catalog', 'Off'], item.name)
  }
  const shadowed = { capabilities: roster.capabilities.map(item => item === builtin ? { ...item, builtin: false } : item) }
  assert.deepEqual(options(render({}, { roster: shadowed }), savedPack.name), ['Always on', 'In catalog', 'Off'])
})

test('a capability choice changes only that Bot and item, and reselecting the current mode does nothing', async () => {
  const calls = []
  const pending = []
  const tree = render({ capabilities: ['echo'], packs: ['guide'] }, {
    actions: { setBotCapability: (...args) => calls.push(args) },
    run: promise => { pending.push(promise); return promise },
  })
  const group = groups(tree).find(node => node.props.label === 'echo')
  for (const button of group.props.children) button.props.onClick()
  await Promise.all(pending)
  assert.deepEqual(calls, [['writer', 'echo', true, 'catalog'], ['writer', 'echo', false, 'always']])
  const off = groups(render({}, { actions: { setBotCapability: (...args) => calls.push(args) } })).find(node => node.props.label === 'echo')
  off.props.children[0].props.onClick()
  assert.deepEqual(calls.at(-1), ['writer', 'echo', true, 'always'])
})

function deferredRow(initial = {}, library = items) {
  const refs = []
  const calls = []
  const saves = []
  const errors = []
  let bot = initial
  const tree = () => {
    const original = react.useRef
    let slot = 0
    react.useRef = value => { const index = slot++; return refs[index] ??= { current: value } }
    try {
      return render(bot, {
        roster: { capabilities: library },
        actions: { setBotCapability: (id, name, attached, mode) => {
          calls.push([id, name, attached, mode])
          const gate = Promise.withResolvers()
          saves.push(gate)
          return gate.promise.then(() => {
            bot = {
              ...bot,
              capabilities: [...(bot.capabilities ?? []).filter(value => value !== name), ...(attached && mode === 'always' ? [name] : [])],
              packs: [...(bot.packs ?? []).filter(value => value !== name), ...(attached && mode === 'catalog' ? [name] : [])],
            }
          })
        } },
        run: promise => promise.catch(error => errors.push(error)),
      })
    } finally { react.useRef = original }
  }
  const group = (name = 'echo') => groups(tree()).find(node => node.props.label === name)
  return {
    calls, errors,
    text: () => textOf(tree()),
    mode: name => group(name).props.value,
    click: (label, name) => group(name).props.children.find(button => textOf(button) === label).props.onClick(),
    settle: async (index, error) => {
      if (error) saves[index].reject(error)
      else saves[index].resolve()
      await new Promise(resolve => setImmediate(resolve))
    },
  }
}

test('Off → Always on → Off queues detachment while the first save and refresh are pending', async () => {
  const row = deferredRow()
  row.click('Always on')
  assert.equal(row.mode(), 'always')
  row.click('Off')
  assert.equal(row.mode(), 'off')
  assert.deepEqual(row.calls, [['writer', 'echo', true, 'always']])
  await row.settle(0)
  assert.deepEqual(row.calls, [['writer', 'echo', true, 'always'], ['writer', 'echo', false, 'always']])
  assert.equal(row.mode(), 'off')
  await row.settle(1)
  assert.equal(row.mode(), 'off')
})

test('Always on → In catalog → Off sends only the latest queued choice', async () => {
  const row = deferredRow({ capabilities: ['echo'] })
  row.click('In catalog')
  assert.equal(row.mode(), 'catalog')
  row.click('Always on')
  row.click('Off')
  assert.equal(row.mode(), 'off')
  assert.equal(row.calls.length, 1)
  await row.settle(0)
  assert.deepEqual(row.calls, [['writer', 'echo', true, 'catalog'], ['writer', 'echo', false, 'always']])
  await row.settle(1)
  assert.equal(row.mode(), 'off')
})

test('returning to the in-flight choice avoids a redundant queued save', async () => {
  const row = deferredRow()
  row.click('Always on')
  row.click('In catalog')
  row.click('Always on')
  await row.settle(0)
  assert.equal(row.mode(), 'always')
  assert.equal(row.calls.length, 1)
})

test('a queued save failure restores the latest roster state and reports the error', async () => {
  const row = deferredRow()
  row.click('Always on')
  row.click('Off')
  await row.settle(0)
  const failure = new Error('Read-only team')
  await row.settle(1, failure)
  assert.equal(row.mode(), 'always')
  assert.deepEqual(row.errors, [failure])
  assert.equal(row.calls.length, 2)
})

test('an initial save failure discards the queued choice and restores the roster', async () => {
  const row = deferredRow()
  row.click('Always on')
  row.click('In catalog')
  const failure = new Error('Read-only team')
  await row.settle(0, failure)
  assert.equal(row.mode(), 'off')
  assert.deepEqual(row.errors, [failure])
  assert.equal(row.calls.length, 1)
})

test('empty libraries omit the card, and old Bot data without packs still renders', () => {
  assert.equal(render({}, { roster: {} }), null)
  assert.ok(groups(render({ capabilities: ['echo'] })).some(node => node.props.label === 'echo' && node.props.value === 'always'))
  assert.ok(textOf(render()).includes('In catalog: the Bot loads this only when it needs it.'))
})

test('Off items show every active pack source without changing or disabling the direct choice', () => {
  const library = [
    ...items,
    { name: 'research-tools', kind: 'pack', items: ['echo', 'guide'] },
    { name: 'writing-tools', kind: 'pack', items: ['guide'] },
    { name: 'unused-tools', kind: 'pack', items: ['guide'] },
  ]
  const calls = []
  const tree = render({ capabilities: ['research-tools'], packs: ['writing-tools'] }, {
    roster: { capabilities: library }, actions: { setBotCapability: (...args) => calls.push(args) },
  })
  const rows = walk(tree).filter(node => node.props?.className === 'bt-set-row bt-bs-row bt-bs-stack')
  const guide = rows.find(node => textOf(node).startsWith('guide'))
  assert.ok(textOf(guide).includes('Off · Always on via research-tools'))
  assert.ok(textOf(guide).includes('Off · In catalog via writing-tools'))
  assert.ok(!textOf(guide).includes('unused-tools'))
  assert.ok(textOf(rows.find(node => textOf(node).startsWith('echo'))).includes('Always on via research-tools'))
  const group = groups(guide)[0]
  assert.equal(group.props.value, 'off')
  assert.ok(group.props.children.every(button => !button.props.disabled))
  group.props.children[1].props.onClick()
  assert.deepEqual(calls, [['writer', 'guide', true, 'catalog']])
})

test('inactive packs and direct attachments do not show inherited Off hints', () => {
  const library = [...items, { name: 'research-tools', kind: 'pack', items: ['echo'] }]
  const extra = { roster: { capabilities: library } }
  assert.ok(!textOf(render({}, extra)).includes('via research-tools'))
  assert.ok(!textOf(render({ capabilities: ['echo', 'research-tools'] }, extra)).includes('via research-tools'))
  const catalog = render({ capabilities: ['research-tools'], packs: ['echo'] }, extra)
  assert.ok(textOf(catalog).includes('Always on via research-tools'))
  assert.ok(!textOf(catalog).includes('Off · Always on via research-tools'))
  assert.equal(groups(catalog).find(node => node.props.label === 'echo').props.value, 'catalog')
  assert.ok(!textOf(render({ packs: ['research-tools', 'echo'] }, extra)).includes('via research-tools'))
})

test('Off → In catalog keeps an Always-on pack source before and after saving', async () => {
  const library = [
    { name: 'writing-guide', kind: 'skill' },
    { name: 'research-tools', kind: 'pack', items: ['writing-guide'] },
  ]
  const row = deferredRow({ capabilities: ['research-tools'] }, library)
  assert.ok(row.text().includes('Off · Always on via research-tools'))
  row.click('In catalog', 'writing-guide')
  assert.equal(row.mode('writing-guide'), 'catalog')
  assert.ok(row.text().includes('Always on via research-tools'))
  assert.ok(!row.text().includes('Off · Always on via research-tools'))
  await row.settle(0)
  assert.equal(row.mode('writing-guide'), 'catalog')
  assert.ok(row.text().includes('Always on via research-tools'))
  assert.deepEqual(row.calls, [['writer', 'writing-guide', true, 'catalog']])
})

test('inherited sources follow pending pack choices immediately and restore on failure', async () => {
  const row = deferredRow({}, [...items, { name: 'research-tools', kind: 'pack', items: ['echo'] }])
  row.click('Always on', 'research-tools')
  assert.ok(row.text().includes('Off · Always on via research-tools'))
  row.click('In catalog', 'research-tools')
  assert.ok(row.text().includes('Off · In catalog via research-tools'))
  assert.ok(!row.text().includes('Always on via research-tools'))
  await row.settle(0, new Error('Read-only team'))
  assert.ok(!row.text().includes('via research-tools'))
})

test('configured local MCPs show library approval guidance separately from connection status', () => {
  const local = { name: 'local-server', kind: 'mcp', transport: 'stdio', approved: false }
  const library = [local, { name: 'research-tools', kind: 'pack', items: [local.name] }]
  const extra = { roster: { capabilities: library, capabilityStatuses: { writer: { [local.name]: { state: 'ready' } } } } }
  for (const bot of [{ packs: [local.name] }, { capabilities: [local.name] }, { capabilities: ['research-tools'] }, { packs: ['research-tools'] }]) {
    const tree = render(bot, extra)
    assert.ok(textOf(tree).includes('Needs approval · Allow it in Shared capabilities.'))
    assert.ok(!textOf(tree).includes('Ready'))
  }
  assert.ok(!textOf(render({}, extra)).includes('Needs approval'))
  for (const item of [{ ...local, approved: true }, { ...local, transport: 'streamable-http' }]) {
    assert.ok(!textOf(render({ packs: [local.name] }, { roster: { capabilities: [item] } })).includes('Needs approval'))
  }
})

test('catalog helper uses plain copy and the standard secondary text color', () => {
  const helper = walk(render()).find(node => textOf(node) === 'In catalog: the Bot loads this only when it needs it.')
  const hint = walk(helper).find(node => node.type === 'span')
  assert.ok(hint.props.className.includes('bt-capability-hint'))
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(css, /\.bt-set-hint\.bt-capability-hint\{color:var\(--bt-ink-2\)\}/)
})

test('connection status belongs only to always-on items, not inactive catalog entries', () => {
  const tree = render({ capabilities: ['echo'], packs: ['guide'] }, {
    roster: { capabilities: items, capabilityStatuses: { writer: { echo: { state: 'error', error: 'Offline' }, guide: { state: 'ready' } } } },
  })
  assert.ok(textOf(tree).includes('Could not connect: Offline'))
  assert.ok(!textOf(tree).includes('Ready'))
})

test('private and ordinary Bots keep the same user-facing attachment controls', () => {
  for (const fields of [{ private: true }, {}]) {
    const buttons = groups(render(fields)).flatMap(node => node.props.children)
    assert.equal(buttons.length, 9)
    assert.ok(buttons.every(button => !button.props.disabled))
  }
})

test('a refused change goes through the existing error runner without changing the selected mode', async () => {
  const errors = []
  const pending = []
  const failure = new Error('Read-only team')
  const tree = render({ packs: ['echo'] }, {
    actions: { setBotCapability: () => Promise.reject(failure) },
    run: promise => { const result = promise.catch(error => errors.push(error)); pending.push(result); return result },
  })
  const group = groups(tree).find(node => node.props.label === 'echo')
  group.props.children[0].props.onClick()
  await Promise.all(pending)
  assert.deepEqual(errors, [failure])
  assert.equal(group.props.value, 'catalog')
})
