import test from 'node:test'
import assert from 'node:assert/strict'
import * as core from '../src/core.js'
import * as coreLite from '../src/core-lite.js'
import { fillComposerDraft } from '../src/draft.js'
import { answerText, legacyAnswer } from '../src/answer-text.js'
import { DEEP_VIEW_CSS } from '../src/styles.js'
import { validateShowViewArgs } from '../src/show-view-tool.js'
import { isWorkspaceImagePath } from '../src/workspace-image.js'
import { showViewDescription, showViewJsonSchema, showViewParameters } from '../src/tool-schema.js'

const {
  CHART_KINDS,
  VIEW_BYTE_LIMIT,
  checkShownView,
  compileDeepUiLang,
  compileFormula,
  createScope,
  evaluate,
  readViewReply,
  resolve,
  resolveViewInput,
  validateViewAnswer,
  viewAnswerText,
  viewBytes,
  viewCardText,
  viewInputs,
  viewReply,
  viewReplyText,
  viewScope,
} = core

test('formula engine evaluates aggregates, strings, math functions, powers, and constants safely', () => {
  const evalExpr = (expr, scopeObj = {}) => {
    const compiled = compileFormula(expr)
    assert.equal('error' in compiled, false, `${expr}: ${compiled.error}`)
    const out = evaluate(compiled.tree, createScope(new Map(Object.entries(scopeObj)), new Map()))
    assert.equal('error' in out, false, `${expr}: ${out.error}`)
    return out.value
  }
  assert.equal(evalExpr('sum(xs)', { xs: [10, 20, 30] }), 60)
  assert.equal(evalExpr('mean(xs)', { xs: [10, 20, 30] }), 20)
  assert.equal(evalExpr('avg(xs)', { xs: [2, 4, 6] }), 4)
  assert.equal(evalExpr('count(xs)', { xs: [1, 2, 3, 4] }), 4)
  assert.equal(evalExpr('length("deepview")'), 8)
  assert.equal(evalExpr('join(tags, ", ")', { tags: ['a', 'b', 'c'] }), 'a, b, c')
  assert.equal(evalExpr('contains("hello world", "world")'), true)
  assert.equal(evalExpr('2 ** 3'), 8)
  assert.equal(evalExpr('2 ^ 4'), 16)
  assert.equal(evalExpr('clamp(120, 0, 100)'), 100)
  assert.equal(evalExpr('fixed(3.14159, 2)'), '3.14')
  assert.equal(evalExpr('format(12345.6, 1)'), '12,345.6')
  assert.equal(evalExpr('percent(0.256, 1)'), '25.6%')
  assert.ok(Math.abs(evalExpr('sin(PI / 2)') - 1) < 1e-9)
  assert.ok(Math.abs(evalExpr('cos(0)') - 1) < 1e-9)
  assert.ok(Math.abs(evalExpr('ln(E)') - 1) < 1e-9)
  assert.equal(evalExpr('log2(8)'), 3)
  assert.equal(evalExpr('log(100)'), 2)
})

test('JSON strings follow object validation and remain distinct from language patches', () => {
  const view = { type: 'text', text: 'Hello' }
  const encoded = JSON.stringify(view)
  assert.deepEqual(resolveViewInput('Card', '  ' + encoded), resolveViewInput('Card', view))
  assert.equal(coreLite.viewCardText({ title: 'Card', view: encoded }), coreLite.viewCardText({ title: 'Card', view }))
  assert.match(resolveViewInput('', JSON.stringify({ title: 'Wrapped', view })).error, /Pass the show_view arguments separately/)
  assert.match(resolveViewInput('', JSON.stringify({ ...view, text: 'x'.repeat(9000) })).error, /8192/)
  assert.ok(resolveViewInput('', encoded.slice(0, -1)).error)
  assert.ok(resolveViewInput('', JSON.stringify(encoded)).error)
  const base = resolveViewInput('', 'root = Text("Original")')
  assert.ok(resolveViewInput('', encoded, base).error)
})

test('all 9 chart kinds, rich components, flow layout, and core-lite validate cleanly', () => {
  for (const kind of CHART_KINDS) {
    const chart = kind === 'scatter'
      ? { type: 'chart', kind: 'scatter', id: 'pts', xKey: 'x', yKey: 'y', data: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }
      : { type: 'chart', kind, categories: ['Q1', 'Q2'], series: [{ name: 'A', values: [10, 20] }] }
    const checked = checkShownView('Chart', chart)
    assert.equal(checked.error, undefined, `chart kind ${kind}: ${checked.error}`)
  }

  const rich = checkShownView('Rich Workspace', {
    type: 'tabs',
    label: 'Views',
    children: [
      {
        type: 'stack',
        label: 'Overview',
        children: [
          { type: 'badge', text: 'v0.4.0', tone: 'accent' },
          { type: 'image', src: 'https://example.com/chart.png', alt: 'Chart' },
          { type: 'input', id: 'note', label: 'Note', value: 'initial', multiline: true },
          { type: 'choice', id: 'tags', label: 'Tags', multi: true, allowCustom: true, options: ['API', 'UI'] },
          { type: 'submit', id: 'save', label: 'Save' },
        ],
      },
      {
        type: 'stack',
        label: 'Pipeline',
        children: [{
          type: 'flow',
          id: 'pipe',
          nodes: [{ id: 'a', label: 'Ingest' }, { id: 'b', label: 'Serve' }],
          edges: [{ from: 'a', to: 'b', label: 'sync' }],
        }],
      },
      {
        type: 'stack',
        label: 'Curve',
        children: [{
          type: 'math',
          id: 'plot',
          mathPoints: [{ id: 'p', x: 1, y: 0 }],
          curves: [{ expression: 'sin(x)', label: 'sine' }],
        }],
      },
      {
        type: 'stack',
        label: 'Region',
        children: [{
          type: 'map',
          id: 'geo',
          center: [121.47, 31.23],
          zoom: 10,
          locations: [{ id: 'sh', lat: 31.23, lng: 121.47, label: 'Shanghai' }],
        }],
      },
    ],
  })
  assert.equal(rich.error, undefined, rich.error)
  assert.equal(rich.interactive, true)
  const inputs = viewInputs(rich.view)
  assert.ok(inputs.some(n => n.id === 'note'))
  assert.ok(inputs.some(n => n.id === 'tags'))

  const ans = validateViewAnswer(rich.view, 'save', { inputs: { note: 'looks good', tags: ['API', 'CustomTag'] } })
  assert.equal(ans.error, undefined, ans.error)
  assert.deepEqual(ans.inputs.tags, ['API', 'CustomTag'])
  assert.match(viewAnswerText(rich.view, { action: 'save', values: ans }), /looks good/)

  const flowNode = rich.view.children[1].children[0]
  assert.ok(flowNode.nodes.every(n => typeof n.x === 'number' && typeof n.y === 'number'))

  const liteFlow = coreLite.checkShownView('Lite Flow', {
    type: 'flow',
    id: 'lf',
    nodes: [{ id: 'n1', label: 'A' }, { id: 'n2', label: 'B' }],
    edges: [{ from: 'n1', to: 'n2' }],
  })
  assert.equal(liteFlow.error, undefined, liteFlow.error)
})

test('deepui-lang compiles, streams skeletons, and merges patches cleanly', () => {
  const dsl = [
    'title = "Quarterly KPI"',
    'root = Stack([kpi, steps])',
    'kpi = Row([Metric("Revenue", 1200, "$"), Badge("On Track", "good")])',
    'steps = Steps([{ label: "Collect", status: "done" }, { label: "Verify", status: "active" }])',
  ].join('\n')

  const first = resolveViewInput(undefined, dsl)
  assert.equal(first.error, undefined, first.error)
  assert.equal(first.shown.title, 'Quarterly KPI')
  assert.equal(first.shown.interactive, false)

  const patch = 'kpi = Row([Metric("Revenue", 1500, "$"), Badge("Ahead", "good")])'
  const patched = resolveViewInput(undefined, patch, { ...first.shown, revision: 1, source: first.source })
  assert.equal(patched.error, undefined, patched.error)
  assert.equal(patched.shown.title, 'Quarterly KPI')
  assert.equal(patched.shown.view.children[0].children[0].value, 1500)
  assert.equal(patched.shown.view.children[1].type, 'steps')

  const partial = compileDeepUiLang('title = "Live"\nroot = Stack([Metric("Done", 3), pendingChart])\n', false)
  assert.equal(partial.state, 'partial')
  assert.equal(partial.shown.title, 'Live')
  assert.ok(Array.isArray(partial.skeletons) && partial.skeletons.length >= 1)

  const calc = checkShownView('Calc', {
    type: 'stack',
    let: { total: 'pow(a, 2) + 5' },
    children: [
      { type: 'slider', id: 'a', label: 'A', min: 0, max: 50, value: 5 },
      { type: 'metric', label: 'Total', value: { '=': 'total' } },
    ],
  })
  assert.equal(resolve(calc.view.children[1].value, viewScope(calc.view)), 30)
})

test('view contracts enforce byte cap and validate confirm, form, options, and reply serialization', () => {
  const huge = { type: 'text', text: 'x'.repeat(VIEW_BYTE_LIMIT + 100) }
  assert.ok(viewBytes('Big', huge) > VIEW_BYTE_LIMIT)
  const rejected = checkShownView('Big', huge)
  assert.match(rejected.error, /8 KB|limit|large/i)

  const card = checkShownView('Ship?', {
    type: 'stack',
    children: [
      { type: 'slider', id: 'pct', label: 'Rollout', min: 0, max: 100, value: 25, unit: '%' },
      { type: 'confirm', id: 'ship', confirmLabel: 'Deploy', cancelLabel: 'Abort' },
    ],
  })
  assert.equal(card.error, undefined, card.error)
  assert.equal(card.interactive, true)

  const reply = viewReply({ id: 'card-1', callId: 'call-9', title: card.title, view: card.view }, 'ship', {
    confirmed: true,
    inputs: { pct: 50 },
  })
  assert.ok(reply)
  const parsed = readViewReply(reply.text)
  assert.ok(parsed)
  assert.equal(parsed.answers[0].action, 'ship')
  assert.equal(parsed.answers[0].values.confirmed, true)
  assert.equal(parsed.answers[0].values.inputs.pct, 50)
  assert.match(viewReplyText(reply.text), /confirmed/)
  assert.match(viewCardText({ title: 'Ship?', view: card.view }), /\[View card\] Ship\?/)

  const optCard = checkShownView('Pick', { type: 'options', id: 'pick', options: [{ label: 'Alpha' }, { label: 'Beta' }] })
  const txt = answerText({ title: 'Pick', view: optCard.view }, 'pick', { selected: ['Alpha'] })
  assert.equal(txt, 'Pick\nAlpha')
  const decodedLegacy = legacyAnswer({ id: 'c2', title: 'Pick', view: optCard.view }, txt)
  assert.deepEqual(decodedLegacy, { id: 'c2', action: 'pick', values: { selected: ['Alpha'] } })
})

test('showViewJsonSchema and validateShowViewArgs enforce tool contract', () => {
  assert.equal(showViewJsonSchema.type, 'object')
  assert.deepEqual(showViewJsonSchema.required, ['view'])
  assert.ok(showViewParameters.view.required === true)
  assert.match(showViewDescription(), /deepui/)

  validateShowViewArgs({ title: 'KPI', view: { type: 'metric', label: 'RPS', value: 42 }, await_reply: false })
  validateShowViewArgs({ view: 'root = Metric("RPS", 42)', view_id: 'v1', base_revision: 1 })
  assert.throws(() => validateShowViewArgs(null), { code: 'INVALID_ARGS' })
  assert.throws(() => validateShowViewArgs({}), { code: 'INVALID_ARGS' })
  assert.throws(() => validateShowViewArgs({ view: 123 }), { code: 'INVALID_ARGS' })
  assert.throws(() => validateShowViewArgs({ view: {}, base_revision: 1.5 }), { code: 'INVALID_ARGS' })
  assert.throws(() => validateShowViewArgs({ view: {}, await_reply: 'yes' }), { code: 'INVALID_ARGS' })
})

test('DEEP_VIEW_CSS, fillComposerDraft, and workspace image path validation', () => {
  assert.match(DEEP_VIEW_CSS, /\.dv-view-frame\b/)
  const used = new Set([...DEEP_VIEW_CSS.matchAll(/var\((--dsw-[a-z0-9-]+)\)/g)].map(m => m[1]))
  const defined = new Set([...DEEP_VIEW_CSS.matchAll(/(--dsw-[a-z0-9-]+)\s*:/g)].map(m => m[1]))
  const missing = [...used].filter(token => !defined.has(token))
  assert.deepEqual(missing, [])

  assert.equal(isWorkspaceImagePath('charts/q1.png'), true)
  assert.equal(isWorkspaceImagePath('../secret.png'), false)
  assert.equal(isWorkspaceImagePath('/etc/passwd.png'), false)
  assert.equal(isWorkspaceImagePath('charts/a\\b.png'), false)
  assert.equal(isWorkspaceImagePath('charts/notes.txt'), false)

  const calls = []
  const actions = {
    setDraft: text => calls.push(['setDraft', text]),
    captureInsertion: () => ({ start: 0, end: 0 }),
    insertText: (text, span) => { calls.push(['insertText', text, span]); return true },
    persistDraft: () => calls.push(['persistDraft']),
  }
  assert.equal(fillComposerDraft({ draft: '', phase: 'plain' }, actions, 'hello', false), true)
  assert.equal(fillComposerDraft({ draft: 'hello', phase: 'plain' }, actions, 'world', false), true)
  assert.equal(fillComposerDraft({ draft: 'hello', phase: 'plain' }, actions, 'replaced', true), true)
  assert.deepEqual(calls, [
    ['setDraft', 'hello'],
    ['persistDraft'],
    ['insertText', '\n\nworld', { start: 5, end: 5 }],
    ['persistDraft'],
    ['setDraft', 'replaced'],
    ['persistDraft'],
  ])
})
