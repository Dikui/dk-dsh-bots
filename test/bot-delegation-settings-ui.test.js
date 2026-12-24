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
  if (typeof node.type === 'function' && node.type !== InlineText && node.type.name === 'RoutingCard') {
    expandTree(node.type(node.props), found)
  }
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
  const card = tree.find(node => typeof node.type === 'function' && node.type.name === 'RoutingCard')
  assert.ok(card, 'BotSettingsForm must render RoutingCard')
  const cardTree = expandTree(card.type(card.props))
  return { tree, cardTree, writes }
}

function findInline(nodes, label) {
  return nodes.find(node => node.type === InlineText && node.props.label === label)
}

test('RoutingCard renders Handles and Excludes InlineText controls with save/merge/clear payloads', () => {
  const { cardTree, writes } = renderForm({ id: 'assets', name: 'Assets' })
  const handles = findInline(cardTree, 'Handles')
  const excludes = findInline(cardTree, 'Excludes')
  assert.ok(handles, 'Handles InlineText must render')
  assert.ok(excludes, 'Excludes InlineText must render')
  assert.equal(handles.props.multiline, true)
  assert.equal(handles.props.maxLength, 300)
  assert.equal(handles.props.value, '')
  assert.equal(excludes.props.multiline, true)
  assert.equal(excludes.props.maxLength, 300)
  assert.equal(excludes.props.value, '')

  // No allow/deny delegation list controls exist.
  assert.equal(cardTree.some(n => n.props && 'data-delegation-list' in n.props), false)
  assert.equal(cardTree.some(n => n.props && 'data-delegation-targets' in n.props), false)

  // Saving Handles when routing is unset
  handles.props.onSave('asset ingest and lookup')
  assert.deepEqual(plain(writes.at(-1)), ['assets', { routing: { handles: 'asset ingest and lookup' } }])

  // Saving Excludes preserves existing Handles
  const withHandles = renderForm({ id: 'assets', name: 'Assets', routing: { handles: 'asset ingest' } })
  assert.equal(findInline(withHandles.cardTree, 'Handles').props.value, 'asset ingest')
  findInline(withHandles.cardTree, 'Excludes').props.onSave('web crawling')
  assert.deepEqual(plain(withHandles.writes.at(-1)), ['assets', { routing: { handles: 'asset ingest', excludes: 'web crawling' } }])

  // Clearing Handles while Excludes remains omits empty Handles
  const withBoth = renderForm({ id: 'assets', name: 'Assets', routing: { handles: 'asset ingest', excludes: 'web crawling' } })
  findInline(withBoth.cardTree, 'Handles').props.onSave('   ')
  assert.deepEqual(plain(withBoth.writes.at(-1)), ['assets', { routing: { excludes: 'web crawling' } }])

  // Clearing the only remaining routing field saves null
  findInline(withHandles.cardTree, 'Handles').props.onSave('')
  assert.deepEqual(plain(withHandles.writes.at(-1)), ['assets', { routing: null }])
})

test('RoutingCard disables all edits in readOnly mode', () => {
  const ro = renderForm(
    { id: 'assets', name: 'Assets', routing: { handles: 'files' } },
    { readOnly: true },
  )
  const handles = findInline(ro.cardTree, 'Handles')
  const excludes = findInline(ro.cardTree, 'Excludes')
  assert.equal(handles.props.disabled, true)
  assert.equal(excludes.props.disabled, true)
  handles.props.onSave('blocked')
  excludes.props.onSave('blocked')
  assert.deepEqual(ro.writes, [])
})
