import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEEP_VIEW_FENCE_LANGUAGES,
  DEEP_VIEW_HTML_FENCE_LANGUAGES,
  isDeepViewFenceLanguage,
  isDeepViewHtmlFenceLanguage,
} from '../src/fence-languages.js'
import { compileDeepUi, parseDeepUi } from '../src/parser.js'
import { readLegacyFence } from '../src/legacy.js'

test('fence language matchers recognize canonical and case/whitespace variants cleanly', () => {
  for (const lang of DEEP_VIEW_FENCE_LANGUAGES) {
    assert.equal(isDeepViewFenceLanguage(lang), true, `expected ${lang} to match`)
    assert.equal(isDeepViewFenceLanguage(`  ${lang.toUpperCase()}  `), true, `expected uppercase ${lang} to match`)
  }
  assert.equal(isDeepViewFenceLanguage('deepui title="Summary"'), true)
  assert.equal(isDeepViewFenceLanguage('deepui-html'), false)
  assert.equal(isDeepViewFenceLanguage('javascript'), false)
  assert.equal(isDeepViewFenceLanguage(''), false)
  assert.equal(isDeepViewFenceLanguage(undefined), false)

  for (const lang of DEEP_VIEW_HTML_FENCE_LANGUAGES) {
    assert.equal(isDeepViewHtmlFenceLanguage(lang), true)
    assert.equal(isDeepViewHtmlFenceLanguage(` ${lang.toUpperCase()} `), true)
  }
  assert.equal(isDeepViewHtmlFenceLanguage('html'), false)
  assert.equal(isDeepViewHtmlFenceLanguage('deepui'), false)
  assert.equal(isDeepViewHtmlFenceLanguage(null), false)
})

test('parseDeepUi extracts multiple deepui/deep-view fences and ignores nested/plain code fences', () => {
  const md = [
    '# Report',
    '',
    '```js',
    'const sample = "```deepui\\nroot = Text(\\"ignored\\")\\n```"',
    '```',
    '',
    '```deepui',
    'title = "KPI"',
    'root = Metric("Revenue", 42, "$")',
    '```',
    '',
    'Middle prose.',
    '',
    '~~~deep-view',
    '{"title":"Alert","view":{"type":"callout","text":"All clear","tone":"good"}}',
    '~~~',
    '',
    'End.',
  ].join('\n')

  const parts = parseDeepUi(md)
  assert.equal(parts.length, 5)
  assert.equal(parts[0].kind, 'markdown')
  assert.match(parts[0].text, /const sample/)
  assert.equal(parts[1].kind, 'view')
  assert.equal(parts[1].shown.title, 'KPI')
  assert.equal(parts[1].shown.view.type, 'metric')
  assert.equal(parts[2].kind, 'markdown')
  assert.match(parts[2].text, /Middle prose/)
  assert.equal(parts[3].kind, 'view')
  assert.equal(parts[3].shown.title, 'Alert')
  assert.equal(parts[3].shown.view.type, 'callout')
  assert.equal(parts[4].kind, 'markdown')

  const adjacent = '```js\nconst a = 1\n```\n```deepui\nroot = Text("adjacent")\n```'
  const adjacentParts = parseDeepUi(adjacent)
  assert.equal(adjacentParts.length, 2)
  assert.equal(adjacentParts[0].kind, 'markdown')
  assert.equal(adjacentParts[1].kind, 'view')
  assert.equal(adjacentParts[1].shown.view.text, 'adjacent')
})

test('parseDeepUi degrades unclosed or invalid fences back to markdown safely', () => {
  const unclosed = 'Before\n```deepui\ntitle = "Open"\nroot = Text("hi")'
  const partsUnclosed = parseDeepUi(unclosed)
  assert.equal(partsUnclosed.length, 2)
  assert.equal(partsUnclosed[1].kind, 'markdown')

  const invalid = '```deepui\n{"title":"Bad","view":{"type":"nonexistent_widget"}}\n```'
  const partsInvalid = parseDeepUi(invalid)
  assert.equal(partsInvalid.length, 1)
  assert.equal(partsInvalid[0].kind, 'markdown')
})

test('compileDeepUi handles comments, repaired JSON, concurrent owners, and legacy retirement', () => {
  const jsonWithComments = '// leading comment\n{"title":"Budget","view":{"type":"metric","label":"Total","value":42,}}'
  const repaired = compileDeepUi(jsonWithComments, true)
  assert.equal(repaired.state, 'complete')
  assert.equal(repaired.shown.title, 'Budget')
  assert.equal(repaired.shown.view.value, 42)

  const langWithHashComment = '# hash comment\ntitle = "Hash"\nroot = Metric("Score", 99)\n'
  const langCompiled = compileDeepUi(langWithHashComment, true)
  assert.equal(langCompiled.state, 'complete')
  assert.equal(langCompiled.shown.title, 'Hash')

  const ownerA = {}
  const ownerB = {}
  const a1 = 'title = "Card A"\nroot = Stack([Metric("A", 1), nextA])\n'
  const b1 = 'title = "Card B"\nroot = Stack([Metric("B", 2), nextB])\n'
  const resA1 = compileDeepUi(a1, false, ownerA)
  const resB1 = compileDeepUi(b1, false, ownerB)
  assert.equal(resA1.state, 'partial')
  assert.equal(resB1.state, 'partial')
  assert.equal(resA1.shown.title, 'Card A')
  assert.equal(resB1.shown.title, 'Card B')

  const resA2 = compileDeepUi(`${a1}nextA = Badge("OK", "good")\n`, false, ownerA)
  const resB2 = compileDeepUi(`${b1}nextB = Badge("Live", "accent")\n`, false, ownerB)
  assert.equal(resA2.state, 'complete')
  assert.equal(resB2.state, 'complete')

  const legacyJson = readLegacyFence('{"title":"Old","view":{"type":"kanban","columns":[]}}')
  assert.ok(legacyJson !== null)
  assert.ok(legacyJson.types.includes('kanban'))

  const legacyLang = readLegacyFence('title = "Board"\nroot = Kanban([])')
  assert.ok(legacyLang !== null)
  assert.ok(legacyLang.types.includes('Kanban'))
})
