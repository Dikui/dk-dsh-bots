import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

async function load(entry) {
  const { outputFiles } = await build({
    stdin: { contents: `export * from './src/client/${entry}'`, resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const module = { exports: {} }
  const react = { createElement: () => null, useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useRef: current => ({ current }), useState: init => [init, () => {}], useSyncExternalStore: (sub, get) => get() }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, console, setTimeout, clearTimeout,
    window: { matchMedia: () => ({ matches: false }) }, document: { hidden: false }, localStorage: { getItem: () => null, setItem() {} },
    fetch: async () => { throw new Error('no network in tests') },
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  return module.exports
}

const plain = value => JSON.parse(JSON.stringify(value))
const apps = await load('side-apps.js')

test('built-in panel apps keep details, side, and workspace without canvas or reader', () => {
  assert.deepEqual(plain(apps.widthRangeOf('details', 1400)), [320, 520])
  assert.deepEqual(plain(apps.widthRangeOf('workspace', 1400)), [360, 980])
  assert.equal(apps.clampWidth(5000, [360, 980]), 980)
  assert.equal(apps.clampWidth(10, [360, 980]), 360)
  assert.deepEqual(plain(apps.PANEL_MINIMUMS), { details: 320, side: 320, workspace: 360 })
  assert.equal(apps.panelMinWidthOf('workspace'), 360)
  assert.equal(apps.isSideApp('details'), true)
  assert.equal(apps.isSideApp('side'), true)
  assert.equal(apps.isSideApp('workspace'), true)
  assert.equal(apps.isSideApp('canvas'), false)
  assert.equal(apps.isSideApp('reader'), false)
  assert.equal(apps.isSideApp('nope'), false)
  assert.equal(apps.isFileApp('details'), false)
})

test('plugin Side Apps register and unregister dynamically through the unified registry without overwriting built-ins', () => {
  assert.throws(() => apps.registerSideApp({ id: 'details' }), /built-in/)
  assert.throws(() => apps.registerSideApp({ id: '' }), /non-empty/)
  let changes = 0
  const unsub = apps.subscribeSideApps(() => { changes += 1 })
  const dispose = apps.registerSideApp({
    id: 'plugin:notes',
    pluginId: 'notes-plugin',
    width: { min: 380, initial: 500, max: 760 },
    label: 'Notes',
  })
  assert.equal(changes, 1)
  assert.equal(apps.isSideApp('plugin:notes'), true)
  assert.equal(apps.panelMinWidthOf('plugin:notes'), 380)
  assert.equal(apps.defaultWidthOf('plugin:notes'), 500)
  assert.deepEqual(plain(apps.widthRangeOf('plugin:notes', 1400)), [380, 760])
  assert.ok(apps.listSideApps().some(item => item.id === 'plugin:notes' && item.source === 'plugin'))
  dispose()
  dispose()
  assert.equal(changes, 2)
  assert.equal(apps.isSideApp('plugin:notes'), false)
  unsub()
})

test('menuSideApps lists renderable non-file plugin apps', () => {
  const disposeSlotBridge = apps.registerSideApp({ id: 'plugin:slot-only', label: 'Slot Only' })
  const disposePluginTool = apps.registerSideApp({
    id: 'plugin:scratchpad',
    title: 'Scratchpad',
    render: () => null,
  })
  const disposePluginFile = apps.registerSideApp({
    id: 'plugin:diagram',
    title: 'Diagram',
    files: true,
    extensions: ['.mmd'],
    render: () => null,
  })
  assert.deepEqual(plain(apps.menuSideApps().map(item => item.id)), ['plugin:scratchpad'])
  disposeSlotBridge()
  disposePluginTool()
  disposePluginFile()
  assert.deepEqual(plain(apps.menuSideApps()), [])
})
