import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export { BotSettingsForm, InlineText } from './src/client/bot-settings.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  Fragment: Symbol('Fragment'),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {},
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
  window: {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})

const { BotSettingsForm, InlineText } = mod.exports
const plain = value => JSON.parse(JSON.stringify(value))

function expandTree(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) expandTree(child, found)
    return found
  }
  if (!node || typeof node !== 'object') return found
  found.push(node)
  expandTree(node.props?.children, found)
  return found
}

function renderForm(bot, rosterOverrides = {}) {
  const writes = []
  const roster = {
    mainBotId: 'main',
    mainBotIds: ['main'],
    bots: [
      { id: 'main', name: 'Chief' },
      { id: 'front', name: 'Front Door', externalAccess: true },
      { id: 'assets', name: 'Assets' },
      { id: 'research', name: 'Research' },
    ],
    rooms: [],
    models: [],
    memory: false,
    ...rosterOverrides,
  }
  const actions = {
    updateBot: (id, patch) => writes.push([id, patch]),
  }
  const tree = expandTree(BotSettingsForm({ bot, roster, actions, run: value => value }))
  return { tree, writes }
}

function findInline(nodes, label) {
  return nodes.find(node => node.type === InlineText && node.props.label === label)
}

test('BotSettingsForm omits RoutingCard, Handles, Excludes, and delegation allow/deny controls', () => {
  const { tree, writes } = renderForm({ id: 'assets', name: 'Assets', role: 'Assets', instructions: 'Manage assets.' })
  assert.equal(tree.some(node => typeof node.type === 'function' && node.type.name === 'RoutingCard'), false)
  assert.equal(findInline(tree, 'Handles'), undefined)
  assert.equal(findInline(tree, 'Excludes'), undefined)
  assert.equal(tree.some(n => n.props && 'data-delegation-list' in n.props), false)
  assert.equal(tree.some(n => n.props && 'data-delegation-targets' in n.props), false)

  const role = findInline(tree, 'Label')
  const instructions = findInline(tree, 'Instructions')
  assert.ok(role, 'Label InlineText must render')
  assert.ok(instructions, 'Instructions InlineText must render')
  role.props.onSave('Asset Curator')
  assert.deepEqual(plain(writes.at(-1)), ['assets', { role: 'Asset Curator' }])
  instructions.props.onSave('Catalog and retrieve durable assets.')
  assert.deepEqual(plain(writes.at(-1)), ['assets', { instructions: 'Catalog and retrieve durable assets.' }])
})

test('BotSettingsForm disables Profile Label and Instructions edits in readOnly mode without RoutingCard', () => {
  const ro = renderForm(
    { id: 'assets', name: 'Assets', role: 'Assets', instructions: 'Manage assets.' },
    { readOnly: true },
  )
  assert.equal(ro.tree.some(node => typeof node.type === 'function' && node.type.name === 'RoutingCard'), false)
  assert.equal(findInline(ro.tree, 'Handles'), undefined)
  assert.equal(findInline(ro.tree, 'Excludes'), undefined)
  const role = findInline(ro.tree, 'Label')
  const instructions = findInline(ro.tree, 'Instructions')
  assert.equal(role.props.disabled, true)
  assert.equal(instructions.props.disabled, true)
})
