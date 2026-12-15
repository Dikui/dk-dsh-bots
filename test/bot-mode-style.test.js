import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allThemes, botModeTheme, layoutOf, shellTokens, themeCss } from '../src/client/themes.js'

test('Bots follows DSH by default and preserves both host palettes', () => {
  const original = allThemes().deepseek
  const selected = botModeTheme(original)
  assert.equal(selected.botMode, 'system')
  assert.equal(layoutOf({}), 'bubble')
  assert.deepEqual(selected.light, {
    bg: '#ffffff', sidebar: '#f5f6f8', bubble: '#f0f1f4', card: '#ffffff',
    text: '#20242b', user: '#20242b', userText: '#ffffff', accent: '#3957bb',
  })
  assert.deepEqual(selected.dark, original.dark)
  assert.deepEqual(shellTokens(selected)['--dsw-alias-bg-base'], { light: original.light.bg, dark: original.dark.bg })
  assert.notEqual(original.light.bg, original.dark.bg)
})

test('fixed Bot modes use matching accent, surface, and ink in either host branch', () => {
  for (const original of Object.values(allThemes())) {
    for (const mode of ['light', 'dark']) {
      const selected = botModeTheme(original, mode, '#123456')
      assert.equal(selected.light.bg, original[mode].bg)
      assert.equal(selected.dark.accent, '#123456')
      const [base, dark] = themeCss(selected).split('\n')
      assert.equal(base.slice(base.indexOf('{')), dark.slice(dark.indexOf('{')))
      for (const pair of Object.values(shellTokens(selected))) assert.equal(pair.light, pair.dark)
    }
    const auto = botModeTheme(original, 'system')
    assert.deepEqual(auto.light, original.light)
    assert.deepEqual(auto.dark, original.dark)
  }
})
