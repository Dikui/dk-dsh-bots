import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { DSH_CONVERSATION_CSS } from '../src/client/styles-dsh.js'

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

async function loadBundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: PLUGIN_DIR },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return result.outputFiles[0].text
}

function makeStatefulReact() {
  const slotsByPath = new Map()
  let active = null
  let pendingEffects = []
  const slot = () => {
    const idx = active.cursor++
    return { map: active.slots, idx }
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
      return { type, props: props ?? {}, children: flat }
    },
    useState(init) {
      const { map, idx } = slot()
      if (!map.has(idx)) map.set(idx, typeof init === 'function' ? init() : init)
      const set = (next) => { map.set(idx, typeof next === 'function' ? next(map.get(idx)) : next) }
      return [map.get(idx), set]
    },
    useRef(init) {
      const { map, idx } = slot()
      if (!map.has(idx)) map.set(idx, { current: init })
      return map.get(idx)
    },
    useMemo(fn, deps) {
      const { map, idx } = slot()
      const prev = map.get(idx)
      if (!prev || !deps || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))) {
        map.set(idx, { deps: deps ?? [], value: fn() })
      }
      return map.get(idx).value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const { map, idx } = slot()
      const prev = map.get(idx)
      const changed = !prev || !deps || !prev.deps || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))
      if (changed) {
        const record = { deps, cleanup: prev?.cleanup }
        map.set(idx, record)
        pendingEffects.push({ record, fn })
      }
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useId() { const { idx } = slot(); return `:r${idx}:` },
    useSyncExternalStore(_sub, snap) { return snap() },
  }
  const expand = (node, path = '0') => {
    if (Array.isArray(node)) return node.map((item, i) => expand(item, `${path}.${i}`))
    if (!node || typeof node !== 'object') return node
    if (node.type === React.Fragment) {
      return { ...node, children: expand(node.children, path) }
    }
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      if (!slotsByPath.has(key)) slotsByPath.set(key, new Map())
      const prev = active
      active = { slots: slotsByPath.get(key), cursor: 0 }
      let rendered
      try {
        rendered = node.type({ ...node.props, children: node.children })
      } finally {
        active = prev
      }
      return expand(rendered, key)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => expand(child, `${path}.${i}`)) }
  }
  const render = (root) => {
    pendingEffects = []
    const tree = expand(root)
    const effects = pendingEffects
    pendingEffects = []
    for (const { record, fn } of effects) {
      record.cleanup?.()
      record.cleanup = fn()
    }
    return tree
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  return { React, render, flush }
}

function findAll(node, match, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, match, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  if (node.children) findAll(node.children, match, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

const hasClass = (node, cls) => typeof node?.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)

function loadCjs(code, React) {
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected require: ${name}`)
    },
    setTimeout,
    clearTimeout,
    console,
    Date,
    Symbol,
    Promise,
  })
  return mod.exports
}

const proposalsBundle = await loadBundle(`
  export { lineDiff, agentEditRows, ProposalCard, LearningIslandPod } from './src/client/dream-proposals.js'
  export { SEARCH_ENTRIES } from './src/client/settings-palette.js'
`)

const skillProposal = {
  id: 'p-skill-1',
  kind: 'skill',
  action: 'create',
  name: 'deploy-checklist',
  description: 'Run pre-flight checks before deploying.',
  content: '# Deploy\nCheck tests\nCheck migrations\n',
  why: 'Prevents repeated deploy slips.',
}

const skillUpdateProposal = {
  id: 'p-skill-2',
  kind: 'skill',
  action: 'update',
  name: 'deploy-checklist',
  description: 'Run full pre-flight checks.',
  previous: {
    description: 'Run pre-flight checks.',
    content: '# Deploy\nCheck tests\n',
  },
  content: '# Deploy\nCheck tests\nCheck migrations\n',
  why: 'Include migration verification.',
}

const agentsProposal = {
  id: 'p-agents-1',
  kind: 'agents',
  folder: '/repo/app',
  exists: true,
  edits: [
    { op: 'replace', old: 'Old rule', text: 'New rule', why: 'Matches current lint config.' },
    { op: 'add', text: 'Run checks first', why: 'Catches regressions early.' },
  ],
}

test('lineDiff and agentEditRows compute accurate diffs', () => {
  const { React } = makeStatefulReact()
  const { lineDiff, agentEditRows } = loadCjs(proposalsBundle, React)

  const clone = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(clone(lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')), [
    { kind: 'same', line: 'a', number: 1 },
    { kind: 'removed', line: 'b' },
    { kind: 'added', line: 'B', number: 2 },
    { kind: 'same', line: 'c', number: 3 },
    { kind: 'added', line: 'd', number: 4 },
  ])
  assert.deepEqual(clone(agentEditRows({ op: 'add', text: 'line1\nline2' })), [
    { kind: 'added', line: 'line1' },
    { kind: 'added', line: 'line2' },
  ])
  assert.deepEqual(clone(agentEditRows({ op: 'remove', old: 'gone' })), [
    { kind: 'removed', line: 'gone' },
  ])
  assert.deepEqual(clone(agentEditRows({ op: 'replace', old: 'old', text: 'new' })), [
    { kind: 'removed', line: 'old' },
    { kind: 'added', line: 'new' },
  ])
})

test('ProposalCard renders skill creation, skill update, and AGENTS.md proposals with diff and rationale', () => {
  const { React, render } = makeStatefulReact()
  const { ProposalCard } = loadCjs(proposalsBundle, React)
  const actions = { learningAnswer: async () => {} }

  const created = render(React.createElement(ProposalCard, { proposal: skillProposal, actions }))
  const createdText = textOf(created)
  assert.match(createdText, /deploy-checklist/)
  assert.match(createdText, /New skill/)
  assert.match(createdText, /SKILL\.md/)
  assert.match(createdText, /skills\/deploy-checklist/)
  assert.match(createdText, /Added/)
  assert.match(createdText, /Prevents repeated deploy slips\./)
  assert.equal(findAll(created, n => hasClass(n, 'bt-learning-approve')).length, 1)
  assert.equal(findAll(created, n => hasClass(n, 'bt-learning-decline')).length, 1)

  const updated = render(React.createElement(ProposalCard, { proposal: skillUpdateProposal, actions }))
  const updatedText = textOf(updated)
  assert.match(updatedText, /Skill update/)
  assert.match(updatedText, /Updated/)
  assert.match(updatedText, /Run pre-flight checks\./)
  assert.match(updatedText, /Include migration verification\./)

  const agents = render(React.createElement(ProposalCard, { proposal: agentsProposal, actions }))
  const agentsText = textOf(agents)
  assert.match(agentsText, /AGENTS\.md update/)
  assert.match(agentsText, /\/repo\/app/)
  assert.match(agentsText, /Modified/)
  assert.match(agentsText, /Old rule/)
  assert.match(agentsText, /New rule/)
  assert.match(agentsText, /Matches current lint config\./)
  assert.match(agentsText, /Catches regressions early\./)
})

test('ProposalCard handles approve, decline, busy, error, readOnly, and inline states', async () => {
  const calls = []
  let rejectNext = null
  let resolvePending = null
  const { React, render, flush } = makeStatefulReact()
  const { ProposalCard } = loadCjs(proposalsBundle, React)
  const actions = {
    learningAnswer: (id, approve) => {
      calls.push([id, approve])
      if (rejectNext) {
        const err = rejectNext
        rejectNext = null
        return Promise.reject(err)
      }
      if (resolvePending === 'hold') {
        return new Promise((resolve) => { resolvePending = resolve })
      }
      return Promise.resolve({ ok: true })
    },
  }

  // Inline + readOnly disables both buttons and ignores clicks.
  const ro = render(React.createElement(ProposalCard, { proposal: skillProposal, actions, inline: true, readOnly: true }))
  assert.ok(hasClass(ro, 'bt-learning-inline'))
  const roApprove = findAll(ro, n => hasClass(n, 'bt-learning-approve'))[0]
  const roDecline = findAll(ro, n => hasClass(n, 'bt-learning-decline'))[0]
  assert.equal(roApprove.props.disabled, true)
  assert.equal(roDecline.props.disabled, true)
  roApprove.props.onClick()
  await flush()
  assert.deepEqual(calls, [])

  // Error surfaces inline in alert role and re-enables buttons.
  const errHarness = makeStatefulReact()
  const { ProposalCard: ErrCard } = loadCjs(proposalsBundle, errHarness.React)
  rejectNext = new Error('Proposal expired')
  let tree = errHarness.render(errHarness.React.createElement(ErrCard, { proposal: skillProposal, actions }))
  findAll(tree, n => hasClass(n, 'bt-learning-approve'))[0].props.onClick()
  await errHarness.flush()
  tree = errHarness.render(errHarness.React.createElement(ErrCard, { proposal: skillProposal, actions }))
  const alerts = findAll(tree, n => n.props?.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.match(textOf(alerts[0]), /Proposal expired/)
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-approve'))[0].props.disabled, false)
  assert.deepEqual(calls, [['p-skill-1', true]])

  // Busy disables both buttons while decline is in flight.
  resolvePending = 'hold'
  findAll(tree, n => hasClass(n, 'bt-learning-decline'))[0].props.onClick()
  tree = errHarness.render(errHarness.React.createElement(ErrCard, { proposal: skillProposal, actions }))
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-approve'))[0].props.disabled, true)
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-decline'))[0].props.disabled, true)
  resolvePending({ ok: true })
  await errHarness.flush()
  tree = errHarness.render(errHarness.React.createElement(ErrCard, { proposal: skillProposal, actions }))
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-approve'))[0].props.disabled, false)
  assert.deepEqual(calls, [['p-skill-1', true], ['p-skill-1', false]])
})

test('ProposalCard renders settled read-only card folded by default and expandable on toggle', () => {
  const { React, render } = makeStatefulReact()
  const { ProposalCard } = loadCjs(proposalsBundle, React)
  const actions = { learningAnswer: async () => {} }
  const settled = { ...skillProposal, outcome: 'approved' }

  let tree = render(React.createElement(ProposalCard, { proposal: settled, actions }))
  assert.equal(tree.props['data-outcome'], 'approved')
  assert.ok(hasClass(tree, 'bt-learning-settled'))
  assert.match(textOf(tree), /Approved · deploy-checklist/)
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-approve')).length, 0)
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-file')).length, 0)

  const fold = findAll(tree, n => n.props?.role === 'button' && hasClass(n, 'bt-q-fold'))[0]
  assert.equal(fold.props['aria-expanded'], false)
  fold.props.onClick()
  tree = render(React.createElement(ProposalCard, { proposal: settled, actions }))
  assert.equal(findAll(tree, n => hasClass(n, 'bt-learning-file')).length, 1)

  const declined = render(React.createElement(ProposalCard, { proposal: { ...agentsProposal, outcome: 'declined' }, actions }))
  assert.equal(declined.props['data-outcome'], 'declined')
  assert.match(textOf(declined), /Declined · \/repo\/app/)
})

test('LearningIslandPod hides when empty and toggles panel with ProposalCard entries', () => {
  const { React, render } = makeStatefulReact()
  const { LearningIslandPod } = loadCjs(proposalsBundle, React)
  const actions = { learningAnswer: async () => {} }

  assert.equal(render(React.createElement(LearningIslandPod, { proposals: [], open: false, onToggle: () => {}, actions })), null)

  let toggled = 0
  const closed = render(React.createElement(LearningIslandPod, {
    proposals: [skillProposal, agentsProposal],
    open: false,
    onToggle: () => { toggled += 1 },
    actions,
  }))
  const bar = findAll(closed, n => hasClass(n, 'bt-learning-island-bar'))[0]
  assert.ok(bar)
  assert.match(textOf(bar), /Awaiting approval/)
  assert.match(textOf(bar), /2/)
  assert.equal(findAll(closed, n => hasClass(n, 'bt-learning-island-panel')).length, 0)
  bar.props.onClick()
  assert.equal(toggled, 1)

  const opened = render(React.createElement(LearningIslandPod, {
    proposals: [skillProposal, agentsProposal],
    open: true,
    onToggle: () => {},
    actions,
  }))
  assert.equal(findAll(opened, n => hasClass(n, 'bt-learning-island-panel')).length, 1)
  assert.equal(findAll(opened, n => hasClass(n, 'bt-learning-card')).length, 2)
})

test('settings-palette indexes Automatic learning proposals directly under General > Memory', () => {
  const { React } = makeStatefulReact()
  const { SEARCH_ENTRIES } = loadCjs(proposalsBundle, React)
  const entry = SEARCH_ENTRIES.find(item => item.id === 'learning-proposals')
  assert.ok(entry)
  assert.equal(entry.label, 'Automatic learning proposals')
  assert.equal(entry.group, 'General')
  assert.equal(entry.section, 'Memory')
  assert.equal(entry.page, 'general')
  assert.equal(entry.settingId, 'learning-proposals')
  assert.equal(entry.expandAdvanced, undefined)
  for (const kw of ['learning', 'proposals', 'dream', '自动学习', '提案', '技能']) {
    assert.ok(entry.keywords.includes(kw), `missing keyword: ${kw}`)
  }
})

test('styles-dsh.js reveals DSH assistant-actions slot while hiding duplicate turn-tail siblings', () => {
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[data-turn-tail\]>:not\(\[data-slot="conversation\.chat\.turnTail"\]\):not\(:has\(\[data-slot="conversation\.chat\.assistant-actions"\]:not\(:empty\)\)\)/,
  )
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[data-turn-tail\]>\[data-clock="end"\]:has\(\[data-slot="conversation\.chat\.assistant-actions"\]:not\(:empty\)\)>:not\(\[data-slot="conversation\.chat\.assistant-actions"\]\)\{display:none!important\}/,
  )
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[class\*="_flowItem"\]\[data-chat-flow-kind="turn-tail"\]:not\(:has\(\[data-slot="conversation\.chat\.turnTail"\]:not\(:empty\)\)\):not\(:has\(\[data-slot="conversation\.chat\.assistant-actions"\]:not\(:empty\)\)\)\{display:none!important\}/,
  )
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[data-slot="conversation\.chat\.assistant-actions"\]\{display:inline-flex;align-items:center;gap:2px;margin-top:2px/,
  )
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[data-slot="conversation\.chat\.assistant-actions"\] button\{width:24px;height:24px;border-radius:6px;color:var\(--bt-ink-2\)\}/,
  )
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[data-slot="conversation\.chat\.assistant-actions"\] button:hover\{background:var\(--bt-hover\);color:var\(--bt-ink\)\}/,
  )
  assert.match(
    DSH_CONVERSATION_CSS,
    /\[data-slot="conversation\.chat\.assistant-actions"\] svg\{width:15px;height:15px\}/,
  )
  assert.match(DSH_CONVERSATION_CSS, /\[data-action-ongoing\]/)
})

test('ProposalCard renders team-memory proposals and teammate picker on skill proposals', async () => {
  const calls = []
  const { React, render, flush } = makeStatefulReact()
  const { ProposalCard } = loadCjs(proposalsBundle, React)
  const actions = {
    learningAnswer: (...args) => {
      calls.push(args)
      return Promise.resolve({ applied: true })
    },
  }

  const teamProposal = {
    id: 'p-team-1',
    kind: 'team-memory',
    action: 'create',
    botId: 'alpha',
    file: 'feedback_concise.md',
    name: 'Concise Chinese replies',
    description: 'Prefer brief Chinese answers.',
    content: 'Always answer concisely in Chinese.',
    evidenceBots: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }],
    why: 'Both Bots recorded this independently.',
  }
  const teamTree = render(React.createElement(ProposalCard, { proposal: teamProposal, actions }))
  const teamText = textOf(teamTree)
  assert.match(teamText, /Team memory/)
  assert.match(teamText, /team\/feedback_concise\.md/)
  assert.match(teamText, /Corroborated across Alpha, Beta/)
  assert.equal(findAll(teamTree, n => hasClass(n, 'bt-learning-share')).length, 0)

  const roster = {
    bots: [
      { id: 'alpha', name: 'Alpha', externalAccess: false },
      { id: 'beta', name: 'Beta', externalAccess: false },
      { id: 'ext', name: 'ExtBot', externalAccess: true },
    ],
  }
  const skillCard = { ...skillProposal, botId: 'alpha' }
  const h2 = makeStatefulReact()
  const { ProposalCard: SkillCard } = loadCjs(proposalsBundle, h2.React)
  let tree = h2.render(h2.React.createElement(SkillCard, { proposal: skillCard, roster, actions }))
  const checkboxes = findAll(tree, n => n.type === 'input' && n.props?.type === 'checkbox')
  assert.equal(checkboxes.length, 1, 'creator and externalAccess bots must be excluded')
  assert.match(textOf(findAll(tree, n => hasClass(n, 'bt-learning-share'))[0]), /Beta/)

  // Approving without selecting any teammate keeps the 2-arg call shape.
  findAll(tree, n => hasClass(n, 'bt-learning-approve'))[0].props.onClick()
  await h2.flush()
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), ['p-skill-1', true])

  // Selecting Beta passes `{ targetBotIds: ['beta'] }`.
  tree = h2.render(h2.React.createElement(SkillCard, { proposal: skillCard, roster, actions }))
  findAll(tree, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange()
  tree = h2.render(h2.React.createElement(SkillCard, { proposal: skillCard, roster, actions }))
  findAll(tree, n => hasClass(n, 'bt-learning-approve'))[0].props.onClick()
  await h2.flush()
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ['p-skill-1', true, { targetBotIds: ['beta'] }])
  await flush()
})
