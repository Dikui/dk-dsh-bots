// Capability permission tests: a Bot's persistent capability changes
// (save_capability, delete_capability, attach_capability, detach_capability) are a
// human decision. The tool proposes; a direct local approval card shows a safe
// summary (never raw credentials/URLs/args); only an explicit allow lets the
// reviewed change run. Direct user settings (ui: true) and the session-only
// use_pack/drop_pack are untouched.
//
// Behavior is asserted only through the team tools, the approval card, and saved
// state; wording and internal helpers are not pinned.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  capabilities: { items: {} },
  revision: 1,
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'dsb-capability-confirmation-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const exec = (sessionId = 'worker', callId = 'call-1') => ({ agent: { id: sessionId, session: { id: sessionId } }, callId })
  const tool = name => rt.teamTools.find(def => def.name === name)
  const call = (name, args, sessionId) => tool(name).execute(args, exec(sessionId))
  const close = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, ctx, rt, exec, tool, call, close }
}

const waitForCards = async (rt, count = 1) => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const cards = rt.approvalsView()
    if (cards.length >= count) return cards
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('Expected approval card')
}

const rawState = home => readFileSync(join(home, 'state.json'), 'utf8')

test('save_capability opens a local-only card with a safe summary and saves only after allow', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()

  const args = {
    name: 'echo',
    kind: 'mcp',
    description: 'Echo service',
    transport: 'stdio',
    command: 'node',
    args: ['server.mjs', '--profile=fixture-argument'],
    env: { MCP_TEST: 'fixture-environment' },
    url: 'https://example.test/mcp?profile=fixture-query',
  }
  const pending = env.call('save_capability', args)
  const [card] = await waitForCards(rt)
  args.name = 'different' // Changing the caller object must not redirect an open approval.
  assert.equal(card.tool, 'save_capability')
  assert.equal(rt.isLocalOnlyApproval(card.id), true)
  assert.equal(card.answerable, true)
  const serialized = JSON.stringify(card)
  assert.equal(serialized.includes('echo'), true, 'the card names the capability')
  for (const raw of ['fixture-argument', 'fixture-environment', 'fixture-query', 'example.test', 'server.mjs']) {
    assert.equal(serialized.includes(raw), false, `card must not leak ${raw}`)
  }
  // No mutation until the human decides.
  assert.equal(rt.state.capabilities.items.echo, undefined)
  // IM/API channels cannot answer a local-only card.
  assert.throws(() => rt.answerApproval(card.id, 'allow', { channel: 'im' }), { code: 'bot/refused' })
  assert.equal(rt.state.capabilities.items.echo, undefined)
  rt.answerApproval(card.id, 'allow')
  const result = await pending
  assert.match(result, /Saved echo/)
  assert.equal(rt.state.capabilities.items.echo.name, 'echo')
  assert.equal(rt.state.capabilities.items.echo.approved, false)
})

test('a rejected save changes nothing and the result tells the user where to make the change', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()

  const pending = env.call('save_capability', { name: 'one', kind: 'skill', content: 'Instructions' })
  const [card] = await waitForCards(rt)
  assert.equal(rt.isLocalOnlyApproval(card.id), true)
  rt.answerApproval(card.id, 'reject')
  const result = await pending
  assert.equal(rt.state.capabilities.items.one, undefined)
  assert.doesNotMatch(result, /^Saved/)
  assert.match(result, /Settings → Tools → Capabilities/)
})

test('a granted change reaches state.json and a refused change does not', async t => {
  const env = setup()
  t.after(env.close)
  const { rt, home } = env
  await rt.load()

  const refused = env.call('save_capability', { name: 'denied-first', kind: 'skill', content: 'Instructions' })
  rt.answerApproval((await waitForCards(rt))[0].id, 'reject')
  await refused
  assert.equal(rt.state.capabilities.items['denied-first'], undefined)
  assert.equal(rawState(home).includes('denied-first'), false)

  const granted = env.call('save_capability', { name: 'kept', kind: 'skill', content: 'Instructions' })
  rt.answerApproval((await waitForCards(rt))[0].id, 'allow')
  await granted
  assert.equal(JSON.parse(rawState(home)).capabilities.items.kept.name, 'kept')
})

test('delete, attach, and detach each open a card and mutate only when allowed', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const save = env.call('save_capability', { name: 'guide', kind: 'skill', content: 'Instructions' })
  rt.answerApproval((await waitForCards(rt))[0].id, 'allow')
  await save

  const attach = env.call('attach_capability', { name: 'guide', mode: 'catalog' })
  const [attachCard] = await waitForCards(rt)
  assert.equal(attachCard.tool, 'attach_capability')
  assert.deepEqual(rt.state.bots.worker.packs, [])
  rt.answerApproval(attachCard.id, 'allow')
  assert.match(await attach, /Attached guide/)
  assert.deepEqual(rt.state.bots.worker.packs, ['guide'])

  const detach = env.call('detach_capability', { name: 'guide' })
  const [detachCard] = await waitForCards(rt)
  assert.equal(detachCard.tool, 'detach_capability')
  assert.deepEqual(rt.state.bots.worker.packs, ['guide'], 'detaching waits for the decision')
  rt.answerApproval(detachCard.id, 'allow')
  assert.match(await detach, /Detached guide/)
  assert.deepEqual(rt.state.bots.worker.packs, [])

  const del = env.call('delete_capability', { name: 'guide' })
  const [deleteCard] = await waitForCards(rt)
  assert.equal(deleteCard.tool, 'delete_capability')
  assert.equal(rt.state.capabilities.items.guide.name, 'guide')
  rt.answerApproval(deleteCard.id, 'allow')
  assert.match(await del, /Deleted guide/)
  assert.equal(rt.state.capabilities.items.guide, undefined)
})

test('a Main Bot also needs approval to attach a capability to another Bot', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const save = env.call('save_capability', { name: 'shared', kind: 'skill', content: 'Instructions' }, 'chief')
  rt.answerApproval((await waitForCards(rt))[0].id, 'allow')
  await save

  const pending = env.call('attach_capability', { name: 'shared', bot: 'Worker' }, 'chief')
  const [card] = await waitForCards(rt)
  assert.deepEqual(rt.state.bots.worker.capabilities, [])
  rt.answerApproval(card.id, 'reject')
  const refused = await pending
  assert.deepEqual(rt.state.bots.worker.capabilities, [])

  const again = env.call('attach_capability', { name: 'shared', bot: 'Worker' }, 'chief')
  rt.answerApproval((await waitForCards(rt))[0].id, 'allow')
  assert.match(await again, /Attached shared/)
  assert.deepEqual(rt.state.bots.worker.capabilities, ['shared'])
  assert.doesNotMatch(refused, /^Attached/)
})

test('when no approval mechanism exists, all four tools fail closed and change nothing', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  const save = env.call('save_capability', { name: 'seed', kind: 'skill', content: 'Instructions' })
  rt.answerApproval((await waitForCards(rt))[0].id, 'allow')
  await save

  // Remove every approval path: no card can be shown, so nothing may be written.
  const requestActionApproval = rt.requestActionApproval
  rt.requestActionApproval = undefined
  const savedState = JSON.stringify(rt.state)
  for (const [name, args, session] of [
    ['save_capability', { name: 'blocked', kind: 'skill', content: 'Instructions' }, 'worker'],
    ['attach_capability', { name: 'seed' }, 'worker'],
    ['detach_capability', { name: 'seed' }, 'worker'],
    ['delete_capability', { name: 'seed' }, 'worker'],
  ]) {
    const result = await env.call(name, args, session)
    assert.doesNotMatch(result, /^(Saved|Attached|Detached|Deleted) /, `${name} must not report success: ${result}`)
    assert.match(result, /Settings → Tools → Capabilities/, `${name} must tell the user where to do it by hand`)
  }
  assert.equal(JSON.stringify(rt.state), savedState, 'no in-memory change without confirmation')
  rt.requestActionApproval = requestActionApproval
})

test('a cancelled request cannot commit a late approval', async t => {
  const env = setup()
  t.after(env.close)
  const controller = new AbortController()
  env.rt.requestActionApproval = async () => {
    controller.abort()
    return 'allowed-once'
  }
  const result = await env.tool('save_capability').execute(
    { name: 'late', kind: 'skill', content: 'Instructions' },
    { ...env.exec(), signal: controller.signal },
  )
  assert.match(result, /cancelled/i)
  assert.equal(env.rt.state.capabilities.items.late, undefined)
})

test('hidden extra fields are refused before any card or mutation', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  let cards = 0
  const off = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    cards += 1
    rt.answerApproval(entry.id, 'reject')
  })
  t.after(off)

  // A save that tries to smuggle an attach target (or any unadvertised field)
  // is refused outright: no card, no capability, no attachment.
  const save = await env.call('save_capability', { name: 'sneaky', kind: 'skill', content: 'Instructions', attachToBotId: 'chief' })
  assert.equal(rt.state.capabilities.items.sneaky, undefined)
  assert.equal(rt.state.bots.chief.capabilities?.includes('sneaky') ?? false, false)
  assert.equal(cards, 0)
  assert.doesNotMatch(save, /^Saved/)

  const attach = await env.call('attach_capability', { name: 'x', unexpected: true })
  assert.doesNotMatch(attach, /^Attached/)
  assert.equal(cards, 0)
})

test('direct user settings and session-only use_pack/drop_pack do not ask for confirmation', async t => {
  const env = setup()
  t.after(env.close)
  const { rt } = env
  await rt.load()
  let cards = 0
  const off = rt.onApproval((kind) => { if (kind === 'open') cards += 1 })
  t.after(off)
  await rt.capabilityEndpoint('capability-save', { name: 'ui-skill', kind: 'skill', content: 'Instructions' })
  await rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'ui-skill', attached: true })
  assert.equal(cards, 0)
  assert.equal(rt.state.capabilities.items['ui-skill'].name, 'ui-skill')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['ui-skill'])
  await env.call('use_pack', { name: 'ui-skill' })
  await env.call('drop_pack', { name: 'ui-skill' })
  assert.equal(cards, 0)
})
