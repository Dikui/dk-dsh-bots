import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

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
const { CapabilityForm, blankCapability } = module.exports
const walk = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
  ? node.flatMap(walk) : [node, ...walk(node.props?.children)]
const textOf = node => typeof node === 'string' ? node : Array.isArray(node)
  ? node.map(textOf).join('') : textOf(node?.props?.children ?? '')

test('simplified module exports only CapabilityForm and blankCapability (no BotCapabilitiesCard/CapabilitiesPage)', () => {
  assert.equal(typeof CapabilityForm, 'function')
  assert.equal(typeof blankCapability, 'function')
  assert.equal('BotCapabilitiesCard' in module.exports, false)
  assert.equal('CapabilitiesPage' in module.exports, false)
})

test('CapabilityForm offers only MCP and Skill kinds and omits pack/mode', () => {
  const draft = blankCapability({ name: 'demo', kind: 'skill', content: 'Run check' })
  const tree = CapabilityForm({ draft, setDraft: () => {}, items: [], actions: { saveCapability: async () => true }, onClose: () => {} })
  const buttons = walk(tree).filter(node => node.type === 'button').map(textOf)
  assert.equal(buttons.includes('Pack'), false)
  const text = textOf(tree)
  assert.doesNotMatch(text, /Always on|In catalog/)
})

test('CapabilityForm omits attachToBotId for library saves and includes attachToBotId (without mode) when preset for a Bot', async () => {
  const saved = []
  const savedHooks = []
  let closed = 0
  const actions = { saveCapability: async (payload) => { saved.push(payload); return true } }

  const plain = value => JSON.parse(JSON.stringify(value))
  // Library-only save (no attachToBotId)
  const libDraft = blankCapability({ name: 'plain-skill', kind: 'skill', content: 'Do stuff' })
  const libTree = CapabilityForm({ draft: libDraft, setDraft: () => {}, items: [], actions, onClose: () => { closed += 1 } })
  await walk(libTree).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(saved.at(-1)), { name: 'plain-skill', kind: 'skill', description: '', content: 'Do stuff' })
  assert.equal(closed, 1)

  // Bot save-and-attach (with attachToBotId, no mode)
  const botDraft = blankCapability({ name: 'bot-skill', kind: 'skill', content: 'Help bot', attachToBotId: 'b1' })
  const botTree = CapabilityForm({
    draft: botDraft,
    setDraft: () => {},
    items: [],
    actions,
    attachToBotId: 'b1',
    onSaved: payload => savedHooks.push(payload),
    onClose: () => { closed += 1 },
  })
  await walk(botTree).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(saved.at(-1)), { name: 'bot-skill', kind: 'skill', description: '', content: 'Help bot', attachToBotId: 'b1' })
  assert.equal('mode' in saved.at(-1), false)
  assert.equal(savedHooks.length, 1)
  assert.equal(closed, 2)
})
