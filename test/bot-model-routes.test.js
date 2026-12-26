import assert from 'node:assert/strict'
import { test } from 'node:test'
import { botHeader, decodeSelection, encodeSelection, encoded, isLocalProvider } from '../src/host/bot-model-routes.js'

test('encoded and isLocalProvider classify dk-bots: and local-* prefixes accurately', () => {
  assert.equal(encoded('dk-bots:local-codex-cli'), true)
  assert.equal(encoded('dk-bots:deepseek'), true)
  assert.equal(encoded('deepseek'), false)
  assert.equal(encoded('local-codex-cli'), false)
  assert.equal(encoded(''), false)
  assert.equal(encoded(undefined), false)

  assert.equal(isLocalProvider('local-codex-cli'), true)
  assert.equal(isLocalProvider('local-acp-custom'), true)
  assert.equal(isLocalProvider('local-codex-cli@work'), true)
  assert.equal(isLocalProvider('deepseek'), false)
  assert.equal(isLocalProvider('my-local-proxy'), false)
  assert.equal(isLocalProvider('dk-bots:local-codex-cli'), false)
  assert.equal(isLocalProvider(null), false)
})

test('encodeSelection prefixes only local-* routes and leaves plain DSH models unprefixed', () => {
  for (const provider of ['deepseek', 'openai', 'anthropic', 'stepfun', 'openrouter', 'my-local-proxy']) {
    const route = { provider, model: 'test-model', reasoningEffort: 'high' }
    const out = encodeSelection(route)
    assert.deepEqual(out, route)
    assert.notEqual(out, route, `plain route ${provider} returns shallow copy`)
    assert.equal(out.provider, provider)
  }

  for (const provider of ['local-codex-cli', 'local-claude-code', 'local-acp-a1', 'local-codex-cli@work']) {
    const route = { provider, model: 'default', reasoningEffort: 'medium' }
    const out = encodeSelection(route)
    assert.deepEqual(out, { provider: `dk-bots:${provider}`, model: 'default', reasoningEffort: 'medium' })
    assert.deepEqual(decodeSelection(out), route)
  }

  // Already prefixed local-* routes are idempotent (never double-prefixed),
  // while legacy dk-bots:<api> routes normalize back to unprefixed DSH routes.
  const alreadyLocal = { provider: 'dk-bots:local-codex-cli', model: 'default' }
  assert.deepEqual(encodeSelection(alreadyLocal), alreadyLocal)
  const alreadyLegacy = { provider: 'dk-bots:deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
  assert.deepEqual(encodeSelection(alreadyLegacy), { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })

  // Missing, empty, or prefix-only inputs pass through safely.
  assert.equal(encodeSelection(undefined), undefined)
  assert.equal(encodeSelection(null), null)
  const missing = { model: 'deepseek-chat' }
  assert.equal(encodeSelection(missing), missing)
  const empty = { provider: '', model: 'deepseek-chat' }
  assert.equal(encodeSelection(empty), empty)
  const prefixOnly = { provider: 'dk-bots:', model: 'deepseek-chat' }
  assert.equal(encodeSelection(prefixOnly), prefixOnly)
})

test('decodeSelection and botHeader decode legacy dk-bots:* records and preserve unprefixed ones', () => {
  for (const provider of ['deepseek', 'openai', 'anthropic', 'local-codex-cli', 'local-acp-a1']) {
    const legacy = { provider: `dk-bots:${provider}`, model: 'm1', reasoningEffort: 'low' }
    assert.deepEqual(decodeSelection(legacy), { provider, model: 'm1', reasoningEffort: 'low' })

    const plain = { provider, model: 'm1', reasoningEffort: 'low' }
    assert.deepEqual(decodeSelection(plain), plain)
  }

  assert.deepEqual(
    botHeader({
      config: { provider: 'dk-bots:deepseek', model: 'deepseek-chat', temperature: 0.2 },
      tools: [{ name: 'read' }],
    }),
    {
      config: { provider: 'deepseek', model: 'deepseek-chat', temperature: 0.2 },
      tools: [{ name: 'read' }],
    },
  )
  const plainHeader = { config: { provider: 'openai', model: 'gpt-5' }, tools: [] }
  assert.equal(botHeader(plainHeader), plainHeader)
  assert.equal(botHeader(undefined), undefined)
})
