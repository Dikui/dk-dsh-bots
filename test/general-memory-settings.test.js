import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: repoRoot },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

// A renderer that keeps hooks across renders, so a test can click a switch or slider
// and read what Settings saves, then hand the page the roster that results.
function makeStatefulReact() {
  const states = new Map()
  const effects = new Map()
  const prevDeps = new Map()
  const activeCleanups = new Map()
  let activePath = ''
  let hookIdx = 0

  const nextSlot = () => `${activePath}#${hookIdx++}`
  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  const React = {
    Fragment: Symbol('Fragment'),
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(patch) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    },
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) }
    },
    useState(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      const set = (next) => {
        const prev = states.get(key)
        states.set(key, typeof next === 'function' ? next(prev) : next)
      }
      return [states.get(key), set]
    },
    useRef(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn) { const key = nextSlot(); const val = fn(); states.set(key, val); return val },
    useCallback(fn) { return fn },
    useId() { return 'bt-id' },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useEffect(fn, deps) { effects.set(nextSlot(), { fn, deps }) },
    useLayoutEffect(fn, deps) { effects.set(nextSlot(), { fn, deps }) },
  }

  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`))
    if (!node || typeof node !== 'object') return node
    if (node.type === React.Fragment) return expand(node.children, `${path}.F`)
    if (typeof node.type === 'function') {
      const name = node.type.name || 'Fn'
      const compPath = `${path}/${name}:${node.props?.key ?? ''}`
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        return expand(new node.type({ ...node.props, children: node.children }).render(), compPath)
      }
      activePath = compPath
      hookIdx = 0
      return expand(node.type({ ...node.props, children: node.children }), compPath)
    }
    return { ...node, children: expand(node.children ?? [], `${path}.${node.type}`) }
  }

  const runEffects = () => {
    for (const [key, cleanup] of [...activeCleanups.entries()]) {
      if (!effects.has(key)) {
        cleanup()
        activeCleanups.delete(key)
        prevDeps.delete(key)
      }
    }
    for (const [key, { fn, deps }] of effects.entries()) {
      if (!depsChanged(prevDeps.get(key), deps)) continue
      activeCleanups.get(key)?.()
      prevDeps.set(key, deps)
      const cleanup = fn()
      if (typeof cleanup === 'function') activeCleanups.set(key, cleanup)
      else activeCleanups.delete(key)
    }
    effects.clear()
  }

  return {
    React,
    render(el) {
      effects.clear()
      const tree = expand(el)
      runEffects()
      return tree
    },
    unmount() {
      for (const c of activeCleanups.values()) c()
      activeCleanups.clear()
      prevDeps.clear()
      states.clear()
      effects.clear()
    },
  }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

const iconStub = () => null
const primitivesStub = {
  IconArchiveOutlineMedium: iconStub,
  IconPersonalizationOutlineMedium: iconStub,
  IconSettingsOutlineMedium: iconStub,
  IconUserOutlineMedium: iconStub,
  MarkdownText: () => null,
  FishLogo: () => null,
  writeClipboard: async () => true,
  UserMessageContent: () => null,
}

const modelA = {
  ref: 'deepseek/chat', name: 'DeepSeek Chat', provider: 'deepseek', providerName: 'DeepSeek',
  reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
}
const modelB = {
  ref: 'openrouter/pro', name: 'Pro', provider: 'openrouter', providerName: 'OpenRouter',
  reasoning: {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
    defaultEffort: 'high',
  },
}
const modelBasic = { ref: 'deepseek/basic', name: 'Basic', provider: 'deepseek', providerName: 'DeepSeek' }
const localModel = { ref: 'local-codex-cli/default', name: 'CLI default', provider: 'local-codex-cli' }

const baseRoster = {
  bots: [{ id: 'chief', name: 'Chief' }],
  rooms: [],
  byId: { chief: { id: 'chief', name: 'Chief' } },
  roomsById: {},
  mainBotIds: ['chief'],
  models: [localModel, modelA, modelB, modelBasic],
  defaultModel: modelB.ref,
  prefs: { theme: 'deepseek' },
  memoryReviewAvailable: true,
  autoDreamAvailable: true,
  learningAvailable: true,
  memoryReview: false,
}

const withGlobals = async (fn) => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  const listeners = new Map()
  globalThis.window = {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(listener)
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener) },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1280,
    innerHeight: 800,
  }
  globalThis.document = {
    body: { dataset: {}, hasAttribute: () => false },
    documentElement: { addEventListener() {}, removeEventListener() {} },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  try {
    return await fn()
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.requestAnimationFrame = saved.requestAnimationFrame
    globalThis.cancelAnimationFrame = saved.cancelAnimationFrame
  }
}

const bundleCode = await loadBundle(`
  export { GeneralPage } from './src/client/settings.js'
  export { SEARCH_ENTRIES, searchHits } from './src/client/settings-palette.js'
`)
function loadGeneral(harness) {
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', bundleCode)(mod, mod.exports, id => (
    id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub
      : id === 'react-dom' ? { createPortal: el => el }
        : harness.React
  ))
  return mod.exports
}

function startRender(roster, { actions = { folders: async () => null, setPrefs: async () => true }, openAdvanced = 0, run = result => result } = {}) {
  const harness = makeStatefulReact()
  const exports = loadGeneral(harness)
  const { GeneralPage } = exports
  const draw = (next = roster) => harness.render(harness.React.createElement(GeneralPage, { roster: next, actions, run, openAdvanced }))
  draw()
  return { harness, draw, actions, GeneralPage, ...exports }
}

const section = (tree, title) => findAll(tree, n => n.type === 'section').find(s => findAll(s, n => n.type === 'h3').some(h => textOf(h) === title))
const rowOf = (tree, settingId) => findAll(tree, n => n.props?.['data-setting'] === settingId)[0]
const switchOf = (tree, label) => findAll(tree, n => n.props?.role === 'switch' && n.props['aria-label'] === label)[0]
const triggerOf = (row) => findAll(row, n => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0]
const providerText = (tree, settingId) => {
  const row = rowOf(tree, settingId)
  const trigger = row && triggerOf(row)
  const provider = trigger && findAll(trigger, n => n.props?.className === 'bt-model-provider')[0]
  const badge = trigger && findAll(trigger, n => n.props?.className === 'bt-level-badge')[0]
  return [provider, badge].filter(Boolean).map(n => textOf(n)).join(' · ')
}

test('Memory settings are independent of Advanced, save every switch, and derive automatic consolidation', async () => {
  await withGlobals(async () => {
    const { CH, JA, KO, ES, FR, DE } = {
      CH: (await import('../src/client/locales/zh.js')).ZH,
      JA: (await import('../src/client/locales/ja.js')).JA,
      KO: (await import('../src/client/locales/ko.js')).KO,
      ES: (await import('../src/client/locales/es.js')).ES,
      FR: (await import('../src/client/locales/fr.js')).FR,
      DE: (await import('../src/client/locales/de.js')).DE,
    }
    assert.equal(CH['Automatic memory extraction'], '自动提取记忆')
    assert.equal(CH['Memory engine model'], '记忆引擎模型')
    assert.match(CH['Used only to review approval requests for tool use. It does not affect normal replies. Higher effort levels can make approvals slower and cost more tokens.'], /不影响普通回复.*审批更慢.*Token/)
    for (const dict of [JA, KO, ES, FR, DE]) {
      for (const key of [
        'Automatic memory extraction',
        'Memory engine model',
        'Automatically extracts useful memories from recent conversations.',
        'Automatic memory extraction sends conversation excerpts and relevant saved memory entries to the selected model provider.',
        'Used only to review approval requests for tool use. It does not affect normal replies. Higher effort levels can make approvals slower and cost more tokens.',
      ]) assert.ok(dict[key], key)
    }

    const saves = []
    const first = startRender(baseRoster, { actions: { folders: async () => null, setPrefs: patch => { saves.push(patch); return Promise.resolve(true) } } })
    let tree = first.harness.render(first.harness.React.createElement(first.GeneralPage, { roster: baseRoster, actions: first.actions, run: r => r, openAdvanced: 0 }))
    const memory = section(tree, 'Memory')
    assert.ok(memory, 'Memory is its own visible section')
    assert.equal(rowOf(tree, 'background-after'), undefined, 'Advanced stays collapsed')
    assert.ok(textOf(rowOf(tree, 'auto-dream')).includes('Consolidation also reads recent conversations.'))
    for (const label of ['Automatic memory extraction', 'Memory engine model', 'Bring up related memory', 'Automatic memory consolidation', 'Automatic learning proposals']) {
      assert.ok(textOf(memory).includes(label), label)
    }
    assert.equal(switchOf(memory, 'Automatic memory extraction').props['aria-checked'], false)
    assert.equal(switchOf(memory, 'Bring up related memory').props['aria-checked'], true)
    assert.equal(switchOf(memory, 'Automatic memory consolidation').props['aria-checked'], false)
    assert.equal(switchOf(memory, 'Automatic learning proposals').props['aria-checked'], true)
    assert.equal(triggerOf(rowOf(tree, 'memory-review-model')).props['aria-label'], 'Memory engine model: Use Bot model')

    for (const [label, patch] of [
      ['Automatic memory extraction', { memoryReview: true }],
      ['Bring up related memory', { memoryAutoRecall: false }],
      ['Automatic memory consolidation', { autoDreamEnabled: true }],
      ['Automatic learning proposals', { learning: false }],
    ]) {
      switchOf(memory, label).props.onClick()
      assert.deepEqual(saves.at(-1), patch)
    }
    assert.deepEqual(saves, [
      { memoryReview: true }, { memoryAutoRecall: false }, { autoDreamEnabled: true }, { learning: false },
    ])

    const approvals = section(tree, 'Approvals')
    const approvalText = textOf(approvals)
    assert.match(approvalText, /approval requests for tool use/)
    assert.match(approvalText, /does not affect normal replies/)
    assert.match(approvalText, /Higher effort levels can make approvals slower and cost more tokens/)
    assert.ok(!section(tree, 'Advanced'))

    // Automatic consolidation defaults to the extraction preference when it was never saved.
    for (const [memoryReview, pref, expected] of [
      [true, undefined, true],
      [false, undefined, false],
      [true, false, false],
      [false, true, true],
      [true, true, true],
      [false, false, false],
    ]) {
      const prefs = { ...baseRoster.prefs }
      if (pref !== undefined) prefs.autoDreamEnabled = pref
      const draw = first.harness.render(first.harness.React.createElement(first.GeneralPage, {
        roster: { ...baseRoster, memoryReview, prefs }, actions: first.actions, run: r => r, openAdvanced: 0,
      }))
      assert.equal(switchOf(draw, 'Automatic memory consolidation').props['aria-checked'], expected, `memoryReview=${memoryReview} pref=${pref}`)
    }

    tree = first.harness.render(first.harness.React.createElement(first.GeneralPage, {
      roster: { ...baseRoster, autoDreamAvailable: false }, actions: first.actions, run: r => r, openAdvanced: 0,
    }))
    assert.equal(rowOf(tree, 'auto-dream'), undefined)
    tree = first.harness.render(first.harness.React.createElement(first.GeneralPage, {
      roster: { ...baseRoster, autoDreamAvailable: undefined, learningAvailable: undefined }, actions: first.actions, run: r => r, openAdvanced: 0,
    }))
    assert.ok(rowOf(tree, 'auto-dream'), 'The option stays when the older roster omits the availability flag')
    assert.ok(rowOf(tree, 'learning-proposals'))

    for (const memoryReviewAvailable of [false, undefined]) {
      tree = first.harness.render(first.harness.React.createElement(first.GeneralPage, {
        roster: { ...baseRoster, memoryReviewAvailable, memoryReview: true }, actions: first.actions, run: r => r, openAdvanced: 0,
      }))
      assert.equal(rowOf(tree, 'memory-review'), undefined)
      assert.equal(rowOf(tree, 'memory-review-model'), undefined)
      assert.ok(rowOf(tree, 'memory-recall'))
      assert.ok(rowOf(tree, 'auto-dream'))
      assert.ok(rowOf(tree, 'learning-proposals'))
    }
    tree = first.harness.render(first.harness.React.createElement(first.GeneralPage, {
      roster: { ...baseRoster, learningAvailable: false }, actions: first.actions, run: r => r, openAdvanced: 0,
    }))
    assert.equal(rowOf(tree, 'learning-proposals'), undefined)

    const { searchHits } = first
    const hits = searchHits('automatic memory extraction', { roster: baseRoster })
    assert.ok(hits.some(hit => hit.id === 'memory-review' && hit.section === 'Memory' && hit.settingId === 'memory-review' && !hit.expandAdvanced))
    assert.ok(searchHits('记忆引擎模型', { roster: baseRoster }).some(hit => hit.id === 'memory-review-model' && hit.section === 'Memory' && !hit.expandAdvanced))
    assert.ok(searchHits('自动提取记忆', { roster: baseRoster }).some(hit => hit.id === 'memory-review'))
    assert.ok(searchHits('automatic memory consolidation', { roster: baseRoster }).some(hit => hit.id === 'auto-dream' && hit.section === 'Memory'))
    assert.ok(searchHits('approval purpose high effort slower tokens', { roster: baseRoster }).some(hit => hit.id === 'approval-model'))
    assert.ok(!searchHits('automatic memory extraction', { roster: { ...baseRoster, memoryReviewAvailable: false } }).some(hit => hit.id === 'memory-review'))
    assert.ok(!searchHits('automatic memory consolidation', { roster: { ...baseRoster, autoDreamAvailable: false } }).some(hit => hit.id === 'auto-dream'))
    assert.ok(!searchHits('automatic learning proposals', { roster: { ...baseRoster, learningAvailable: false } }).some(hit => hit.id === 'learning-proposals'))
    first.harness.unmount()
  })
})

test('Default, approval and memory pickers keep independent effort levels and follow the effective model', async () => {
  await withGlobals(async () => {
    const render = (overrides = {}) => {
      const roster = { ...baseRoster, ...overrides, prefs: { ...baseRoster.prefs, ...(overrides.prefs ?? {}) } }
      return startRender(roster).draw()
    }

    let tree = render()
    // The default picker inherits the roster default and its provider default (High), not Auto.
    assert.equal(providerText(tree, 'default-model'), 'OpenRouter · High')
    // Approval follows the default Bot's effective model, with an Automatic level for its own override.
    assert.equal(providerText(tree, 'approval-model'), 'OpenRouter · Auto')
    assert.equal(triggerOf(rowOf(tree, 'memory-review-model')).props['aria-label'], 'Memory engine model: Use Bot model')

    tree = render({ prefs: { defaultBotEffort: 'low' } })
    assert.equal(providerText(tree, 'default-model'), 'OpenRouter · Low')
    assert.equal(providerText(tree, 'approval-model'), 'OpenRouter · Auto', 'Bot effort does not leak into approvals')
    tree = render({ prefs: { defaultBotEffort: null } })
    assert.equal(providerText(tree, 'default-model'), 'OpenRouter · High')

    tree = render({ prefs: { approvalModel: modelA.ref } })
    assert.equal(triggerOf(rowOf(tree, 'approval-model')).props['aria-label'], 'Model: DeepSeek Chat')
    assert.equal(providerText(tree, 'approval-model'), 'DeepSeek · Auto')
    tree = render({ prefs: { approvalModel: modelA.ref, approvalEffort: 'high' } })
    assert.equal(providerText(tree, 'approval-model'), 'DeepSeek · High')
    assert.equal(providerText(tree, 'default-model'), 'OpenRouter · High')

    tree = render()
    tree = render({ prefs: { memoryReviewModel: modelB.ref } })
    assert.equal(triggerOf(rowOf(tree, 'memory-review-model')).props['aria-label'], 'Memory engine model: Pro')
    assert.equal(providerText(tree, 'memory-review-model'), 'OpenRouter · Auto')
    tree = render({ prefs: { memoryReviewModel: modelB.ref, memoryReviewEffort: 'low' } })
    assert.equal(providerText(tree, 'memory-review-model'), 'OpenRouter · Low')
    tree = render({ prefs: { memoryReviewModel: modelB.ref, memoryReviewEffort: null } })
    assert.equal(providerText(tree, 'memory-review-model'), 'OpenRouter · Auto')

    // A local or stale default preference falls back to the host's actual usable default, not the first catalog row.
    tree = render({ prefs: { defaultBotModel: localModel.ref, defaultBotEffort: 'high' } })
    assert.equal(triggerOf(rowOf(tree, 'default-model')).props['aria-label'], 'Model: Pro')
    assert.equal(providerText(tree, 'default-model'), 'OpenRouter · High')
    assert.equal(providerText(tree, 'approval-model'), 'OpenRouter · Auto')
    assert.equal(findAll(tree, n => n.props?.className === 'bt-model-default').length, 1)
    tree = render({ defaultModel: undefined, prefs: { approvalModel: null } })
    assert.equal(providerText(tree, 'approval-model'), 'DeepSeek · Auto', 'Skips local routes without reasoning and picks the first usable remote model')

    // A model without thinking levels shows no slider or Auto suffix anywhere.
    tree = render({ prefs: { defaultBotModel: modelBasic.ref, approvalModel: modelBasic.ref, memoryReviewModel: modelBasic.ref } })
    assert.equal(providerText(tree, 'default-model'), 'DeepSeek')
    assert.equal(providerText(tree, 'approval-model'), 'DeepSeek')
    assert.equal(providerText(tree, 'memory-review-model'), 'DeepSeek')
    assert.equal(findAll(tree, n => n.props?.role === 'radiogroup').length, 0)
  })
})

test('Effort buttons save each setting independently and clear to null', async () => {
  await withGlobals(async () => {
    const levels = menu => findAll(menu, n => n.props?.role === 'radio')
    const active = menu => textOf(levels(menu).find(n => n.props['aria-checked']))
    const choose = (menu, label) => levels(menu).find(n => textOf(n) === label).props.onClick()
    const settle = () => new Promise(done => setImmediate(done))

    const exercise = async (prefs, settingId, menuLabel, act) => {
      const { harness, GeneralPage } = startRender({ ...baseRoster, prefs: { ...baseRoster.prefs, ...prefs } })
      const saves = []
      const actions = { folders: async () => null, setPrefs: patch => { saves.push(patch); return Promise.resolve(true) } }
      const create = next => harness.React.createElement(GeneralPage, { roster: next, actions, run: result => result, openAdvanced: 0 })
      const roster = { ...baseRoster, prefs: { ...baseRoster.prefs, ...prefs } }
      harness.render(create(roster))
      const trigger = triggerOf(rowOf(harness.render(create(roster)), settingId))
      trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 320, right: 580, width: 260, top: 100, bottom: 132 }) }
      trigger.props.onClick()
      harness.render(create(roster))
      const menu = findAll(harness.render(create(roster)), n => n.props?.role === 'menu' && n.props['aria-label'] === menuLabel)[0]
      assert.ok(menu, `Opened ${menuLabel}`)
      await act(menu, saves)
      await settle()
      harness.unmount()
      return saves
    }

    let saves = await exercise({ defaultBotEffort: 'high' }, 'default-model', 'Model for New Bots', async (menu) => {
      assert.equal(active(menu), 'High')
      choose(menu, 'Low')
    })
    assert.deepEqual(saves, [{ defaultBotEffort: 'low' }])

    saves = await exercise({ defaultBotEffort: 'low' }, 'default-model', 'Model for New Bots', async (menu) => {
      const reset = findAll(menu, n => String(n.props?.className ?? '').includes('bt-effort-reset'))[0]
      assert.equal(reset.props.disabled, false)
      reset.props.onClick()
    })
    assert.deepEqual(saves, [{ defaultBotEffort: null }])

    saves = await exercise({ approvalModel: modelB.ref }, 'approval-model', 'Model for Approval model', async (menu) => {
      assert.equal(active(menu), 'Auto')
      choose(menu, 'Max')
    })
    assert.deepEqual(saves, [{ approvalEffort: 'max' }])

    saves = await exercise({ approvalModel: modelA.ref, approvalEffort: 'high' }, 'approval-model', 'Model for Approval model', async (menu) => {
      choose(menu, 'Auto')
    })
    assert.deepEqual(saves, [{ approvalEffort: null }])

    saves = await exercise({ memoryReviewModel: modelB.ref, memoryReviewEffort: 'low' }, 'memory-review-model', 'Model for Memory engine model', async (menu) => {
      choose(menu, 'Auto')
    })
    assert.deepEqual(saves, [{ memoryReviewEffort: null }])
  })
})

function activities(tree) {
  return findAll(tree, n => n.type === 'details' && n.props?.['data-model-activity']).map((node) => {
    const fields = Object.fromEntries(findAll(node, n => n.props?.className === 'bt-model-activity-item').map(item => {
      const [dt, dd] = item.children
      return [textOf(dt), textOf(dd)]
    }))
    const time = findAll(node, n => n.type === 'time')[0]
    return {
      role: node.props['data-model-activity'],
      summary: textOf(findAll(node, n => n.props?.className === 'bt-model-activity-summary')[0]),
      fields,
      time: time?.props.dateTime,
    }
  })
}

test('Model activity is a native details report under each picker, with honest zero and missing values', async () => {
  await withGlobals(async () => {
    const at1 = 1700000000000
    const at2 = 1700000005000
    const activity = {
      bot: {
        model: modelB.ref, effort: 'off', purpose: 'bot', at: at1,
        elapsedMs: 0, count: 0, tokens: 0, failures: 0, timeouts: 0, fallbacks: 0, status: 'ok',
      },
      approval: {
        model: modelA.ref, effort: null, purpose: 'approval', at: at2,
        elapsedMs: null, count: 2, tokens: null, failures: 1, timeouts: 1, fallbacks: 1, status: 'timeout',
      },
      memory: {
        model: modelB.ref, effort: 'max', purpose: 'dream', at: null,
        elapsedMs: 1250, count: 3, tokens: 1234, failures: 0, timeouts: 0, fallbacks: 2, status: 'failed',
      },
    }
    const { harness, draw } = startRender({ ...baseRoster, modelActivity: activity })
    const tree = draw()
    const report = activities(tree)
    assert.deepEqual(report.map(item => item.role), ['bot', 'approval', 'memory'])
    for (const item of report) assert.equal(item.summary, 'Model activityTotals since this run')

    const [bot, approval, memory] = report
    assert.equal(bot.fields.Model, modelB.ref)
    assert.equal(bot.fields['Thinking level'], 'off', 'off is a real level')
    assert.equal(bot.fields.Purpose, 'Bot replies')
    assert.equal(bot.fields['Last call duration'], '0 ms')
    assert.equal(bot.fields.Calls, '0')
    assert.equal(bot.fields.Tokens, '0')
    assert.equal(bot.fields.Failures, '0')
    assert.equal(bot.fields.Timeouts, '0')
    assert.equal(bot.fields.Fallbacks, '0')
    assert.equal(bot.fields.Status, 'OK')
    assert.equal(bot.time, new Date(at1).toISOString())

    assert.equal(approval.fields.Model, modelA.ref)
    assert.equal(approval.fields['Thinking level'], '—')
    assert.equal(approval.fields.Purpose, 'Approval review')
    assert.notEqual(approval.fields['Last call'], '—')
    assert.ok(approval.time === new Date(at2).toISOString())
    assert.equal(approval.fields['Last call duration'], '—')
    assert.equal(approval.fields.Tokens, '—')
    assert.equal(approval.fields.Status, 'Timed out')

    assert.equal(memory.fields['Thinking level'], 'max')
    assert.equal(memory.fields['Last call'], '—')
    assert.equal(memory.time, undefined)
    assert.equal(memory.fields['Last call duration'], '1250 ms')
    assert.equal(memory.fields.Tokens, '1234')
    assert.equal(memory.fields.Fallbacks, '2')
    assert.equal(memory.fields.Purpose, 'Memory consolidation')
    assert.equal(memory.fields.Status, 'Failed')

    // Each report belongs to its matching settings section.
    assert.equal(activities(section(tree, 'New Bots')).map(item => item.role).join(), 'bot')
    assert.equal(activities(section(tree, 'Approvals')).map(item => item.role).join(), 'approval')
    assert.equal(activities(section(tree, 'Memory')).map(item => item.role).join(), 'memory')

    for (const modelActivity of [undefined, {}, { bot: {} }, { bot: null, approval: undefined, memory: {} }]) {
      assert.deepEqual(activities(draw({ ...baseRoster, modelActivity })), [], JSON.stringify(modelActivity))
    }
    const partial = draw({ ...baseRoster, modelActivity: { bot: {}, approval: activity.approval, memory: activity.memory } })
    assert.deepEqual(activities(partial).map(item => item.role), ['approval', 'memory'])
    const cancelled = activities(draw({ ...baseRoster, modelActivity: { approval: { ...activity.approval, status: 'cancelled' } } }))[0]
    assert.equal(cancelled.fields.Status, 'Cancelled')
    const readOnly = draw({ ...baseRoster, readOnly: 'Profile is read-only', modelActivity: activity })
    assert.equal(activities(readOnly).length, 3, 'A read-only profile still shows its usage report')
    harness.unmount()
  })
})
