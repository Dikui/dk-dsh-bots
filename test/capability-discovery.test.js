import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'

function start() {
  const ctx = fakeContext()
  const bots = new Map([
    ['main', { name: 'Chief' }],
    ['worker', { name: 'Dev' }],
    ['empty', { name: 'Fresh', capabilities: [], packs: [] }],
  ])
  install({
    ctx,
    selfOf: id => id === 'group-worker' ? 'worker' : id,
    botOf: id => bots.get(id),
    roomOf: id => id === 'room' ? {} : undefined,
    isMain: id => id === 'main',
  })
  const team = id => ctx.sections.get('bot-team-rules').text({ agent: { id } })
  const full = id => [
    team(id),
    ctx.sections.get('bot-identity').text({ agent: { id } }),
  ].filter(Boolean).join('\n\n')
  return { ctx, full }
}

const discoveryLine = text => text.split('\n').filter(line => line.startsWith('- Capabilities:'))

test('every Bot, including one with an empty catalog, gets the shared capability discovery guidance', (t) => {
  const { ctx, full } = start()
  t.after(() => ctx.dispose())
  for (const id of ['main', 'worker', 'group-worker', 'empty']) {
    const lines = discoveryLine(full(id))
    assert.equal(lines.length, 1, `${id} should get exactly one capability guidance line`)
  }
  // Shared prefix: byte-identical across Bots regardless of their own catalog.
  assert.equal(discoveryLine(full('main'))[0], discoveryLine(full('empty'))[0])
  assert.equal(discoveryLine(full('worker'))[0], discoveryLine(full('empty'))[0])
  assert.equal(full('group-worker'), full('worker'))
})

test('capability guidance orders enabled/catalog inspection before queries and recommends unmounted allowed items', (t) => {
  const { ctx, full } = start()
  t.after(() => ctx.dispose())
  const line = discoveryLine(full('worker'))[0]
  assert.match(line, /enabled capabilities.*list_capabilities/)
  assert.match(line, /visible, allowed, unmounted capabilities.*required permissions/)
  assert.match(line, /propose_bot_config with changes\.dshAccess\.selected/)
  assert.match(line, /\[dsh:\.\.\.\] IDs/)
  assert.match(line, /attach_capability/)
  assert.match(line, /group chat or background task, recommend them in text/)
  assert.match(line, /suggest creating a reusable skill/)
  assert.match(line, /Do not repeat rejected suggestions/)
})

test('capability guidance requires explicit human approval for persistent changes', (t) => {
  const { ctx, full } = start()
  t.after(() => ctx.dispose())
  const line = discoveryLine(full('worker'))[0]
  assert.match(line, /Persistent capability changes require explicit user approval/)
  assert.match(line, /text recommendation alone is not authorization/)
})

test('update_bot rule routes persistent folder and access changes through propose_bot_config for ordinary Bots, not Chief self-capability cards', (t) => {
  const { ctx, full } = start()
  t.after(() => ctx.dispose())
  for (const id of ['main', 'worker']) {
    const updateLine = full(id).split('\n').find(line => line.startsWith('- update_bot changes your own settings'))
    assert.ok(updateLine, `${id} should include update_bot rule`)
    assert.match(updateLine, /For ordinary Bots.*propose_bot_config/)
    assert.match(updateLine, /workDir/)
    assert.match(updateLine, /extraDirs/)
    assert.match(updateLine, /dshAccess/)
  }
  assert.match(full('main'), /do not request self-capability confirmation cards via propose_bot_config or attach_capability/i)
})

test('non-Bot sessions do not get capability discovery guidance', (t) => {
  const { ctx, full } = start()
  t.after(() => ctx.dispose())
  assert.doesNotMatch(full('room'), /Capabilities:/)
  assert.equal(full('outside'), '')
})
