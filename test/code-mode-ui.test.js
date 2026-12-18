import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const documentFixture = { body: { nodeName: 'BODY' }, hidden: false }

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { BotSettingsForm } from './src/client/bot-settings.js'",
      "export { ToolCell, isBotTool } from './src/client/cells.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const Fragment = Symbol('Fragment')
const h = (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } })
const react = {
  createElement: h,
  Fragment,
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
  useState: (initial) => {
    const value = (typeof initial === 'function' ? initial() : initial)
    return [value, () => {}]
  },
  useEffect() {},
  useLayoutEffect() {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useRef: current => ({ current }),
  useId: () => 'id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  document: documentFixture,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: ({ text }) => text }
    return {}
  },
})

const { BotSettingsForm, ToolCell, isBotTool } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}

function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return typeof node === 'object' ? textOf(node.props?.children) : String(node)
}

const bot = { id: 'coder', name: 'Coder', role: 'Engineer', instructions: '' }
const roster = { bots: [bot], byId: { coder: bot }, mainBotIds: [], mainBotId: null, rooms: [], roomsById: {}, exchangeTurns: {}, models: [], memory: false }

test('Role Mode changes only the job title, preserving instructions and technical settings', async () => {
  const writes = []
  const actions = { updateBot: (id, patch) => writes.push([id, patch]) }
  const form = walk(BotSettingsForm({ bot: { ...bot, instructions: 'Keep me', codeMode: 'script' }, roster, actions, run: value => value }))
  const role = form.find(node => node.props?.title === 'Role Mode')
  const choices = walk(role).find(node => node.props?.onPick)
  assert.equal(choices.props.value, 'Engineer')
  const useState = react.useState
  react.useState = initial => initial === null ? [{ left: 8, top: 40 }, () => {}] : useState(initial)
  let buttons
  try { buttons = walk(expand(choices)).filter(node => node.props?.role === 'menuitemradio') }
  finally { react.useState = useState }
  assert.equal(buttons.length, 5)
  await buttons.find(node => textOf(node) === 'Code reviewer').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['coder', { role: 'Code reviewer' }]])
  assert.ok(walk(role).some(node => node.props?.value === 'Keep me'))
})

test('Bot settings omit the script selector even with a saved mode', () => {
  for (const engine of [undefined, 'codex']) {
    const tree = BotSettingsForm({ bot: { ...bot, engine, codeMode: 'script' }, roster, actions: {}, run: value => value })
    assert.ok(walk(tree).some(node => node.props?.title === 'Role Mode'))
    assert.equal(walk(tree).some(node => node.props?.value === 'script'), false)
    assert.doesNotMatch(textOf(tree), /Tool calling|Code mode|Advanced settings/i)
    assert.equal(walk(tree).some(node => node.props?.title === 'Agent preset'), engine === undefined)
  }
})

test('cells.js marks wait_for_script as a Bot tool, leaves run_code native, and renders wait/status/kill states', () => {
  assert.equal(isBotTool('wait_for_script'), true)
  assert.equal(isBotTool('run_code'), false)

  const renderWait = (args, { running = false, isError = false } = {}) => {
    const root = running
      ? { phase: 'start', name: 'wait_for_script', callId: 'c1', argsRaw: JSON.stringify(args), subCalls: [], turn: 0 }
      : { kind: 'tool-result', name: 'wait_for_script', callId: 'c1', call: { name: 'wait_for_script', argsRaw: JSON.stringify(args) }, content: [{ type: 'text', text: '' }], isError, subCalls: [] }
    const out = expand(ToolCell({
      node: { key: 'n1', data: { root }, location: { turn: { turn: 0 } } },
      sessionId: 'coder',
      useRoster: select => select(roster),
      actions: {},
    }))
    return textOf(out)
  }

  // Default / wait
  assert.equal(renderWait({}, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }), 'Script finished')
  assert.equal(renderWait({ action: 'wait' }, { isError: true }), 'Script failed')

  // Status
  assert.equal(renderWait({ action: 'status' }, { running: true }), 'Checking script status…')
  assert.equal(renderWait({ action: 'status' }), 'Checked script status')
  assert.equal(renderWait({ action: 'status' }, { isError: true }), "Couldn't check script")

  // Kill
  assert.equal(renderWait({ action: 'kill' }, { running: true }), 'Stopping script…')
  assert.equal(renderWait({ action: 'kill' }), 'Stopped script')
  assert.equal(renderWait({ action: 'kill' }, { isError: true }), "Couldn't stop script")
})
