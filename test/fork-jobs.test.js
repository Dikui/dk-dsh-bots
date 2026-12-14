import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { install as schedules } from '../src/host/schedules.js'
import { install as plugins } from '../src/host/plugins/index.js'
import { install as localAgents } from '../src/host/local-agents/index.js'

function fixture(t, home = mkdtempSync(join(tmpdir(), 'fork-jobs-'))) {
  const ctx = new Context()
  const nativeCalls = []
  const warnings = []
  const chatOwners = new Map([['chat', 'chief'], ['other-chat', 'other']])
  const rt = {
    ctx, home, state: { rooms: {}, bots: {} }, config: { pluginFetch: async () => { throw Error('offline') } },
    teamTools: [], chatOwners, groupOwners: new Map(), pastOwners: new Map(), taskOwners: new Map(),
    teamWriteLease: () => ({}), assertTeamWriteLease() {}, readOnly() {},
    isBotSession: id => chatOwners.has(id), isTeamSession: id => chatOwners.has(id),
    load: async () => {}, loadSecrets: async () => {}, groupVaultMask() {}, roomOf() {},
    chatOf: id => id === 'chief' ? 'chat' : 'other-chat',
    botOf: id => ['chief', 'other'].includes(id) ? { id } : undefined,
    addTeamTool: def => rt.teamTools.push(def),
    removeTeamTool: name => { rt.teamTools = rt.teamTools.filter(def => def.name !== name) },
    warn: (...args) => warnings.push(args.join(' ')),
  }
  const native = name => () => nativeCalls.push(name)
  ctx.provide('schedule', { catalog: native('catalog'), edit: native('edit'), create: native('create') })
  ctx.provide('pluginManager', { listBundles: native('listBundles'), setPluginEnabled: native('enable') })
  ctx.provide('agents', { withoutInitiator: fn => fn(), get() {} })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('sessionPersistence', { stat: async () => ({ header: {} }) })
  ctx.provide('tools', { register: native('global tool') })
  ctx.provide('llm', { register: native('global model') })
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
    assert.deepEqual(nativeCalls, [])
  })
  return { rt, ctx, warnings }
}

test('private schedules survive restart, filter owners and leave native edits alone', async t => {
  const { rt, ctx, warnings } = fixture(t)
  schedules(rt)
  await rt.botScheduleReady
  assert.equal((await rt.scheduleEndpoint('schedules')).available, true, warnings.join('\n'))
  assert.equal(rt.teamTools.filter(d => ['schedule_create', 'schedule_edit', 'schedule_view', 'schedule_list'].includes(d.name)).length, 4)
  const view = await rt.scheduleEndpoint('schedule-create', {
    target: 'chief', title: 'Private', prompt: 'Draft', when: { kind: 'at', at: new Date(Date.now() + 3600000).toISOString() },
  })
  const id = view.tasks[0].id
  const exec = sid => ({ name: 'schedule_edit', agent: { id: 'chat', session: { id: sid } }, arguments: { id, action: 'update', title: 'Private' } })
  const canEdit = sid => ctx.waterfall('tools/pre-execute', exec(sid), () => ({ kind: 'allow' }))
  assert.equal((await canEdit('other-chat')).kind, 'deny')
  assert.equal((await canEdit('chat')).kind, 'allow')
  assert.equal((await canEdit('native')).kind, 'allow')
  assert.equal(await ctx.waterfall('tools/execute', exec('native'), () => 'native'), 'native')
  await ctx.fiber.dispose()
  const second = fixture(t, rt.home)
  schedules(second.rt)
  await second.rt.botScheduleReady
  assert.equal((await second.rt.scheduleEndpoint('schedules')).tasks[0].id, id)
})

test('a due private schedule activates only its Bot session', async t => {
  const { rt, warnings } = fixture(t)
  const delivered = Promise.withResolvers()
  rt.resolveAgent = async id => ({
    id, session: { id }, whenIdle: async () => {},
    followup: message => delivered.resolve({ id, message }),
  })
  schedules(rt)
  await rt.botScheduleReady
  await rt.scheduleEndpoint('schedule-create', {
    target: 'chief', title: 'Private', prompt: 'Draft', when: { kind: 'at', at: new Date(Date.now() + 1200).toISOString() },
  })
  const timer = setTimeout(() => delivered.reject(new Error(`No delivery: ${warnings.join('; ')}`)), 4500)
  t.after(() => clearTimeout(timer))
  const { id, message } = await delivered.promise
  assert.equal(id, 'chat')
  assert.equal(message.source.kind, 'schedule')
  assert.match(message.content[0].text, /Draft/)
})

test('only Bot sessions are denied the native plugin manager', async t => {
  const { rt, ctx } = fixture(t)
  plugins(rt)
  const request = id => ctx.waterfall('tools/pre-execute', { name: 'plugin_manager', agent: { session: { id } } }, () => ({ kind: 'allow' }))
  assert.equal((await request('chat')).kind, 'deny')
  assert.equal((await request('native')).kind, 'allow')
  await assert.rejects(rt.pluginEndpoint('install', { spec: 'example' }), { code: 'bot/refused' })
  assert.deepEqual(await rt.pluginEndpoint('versions', { packageName: 'example' }), { versions: [] })
})

test('only an explicitly injected manager can answer Bot bundle queries', async t => {
  const { rt } = fixture(t)
  plugins(rt, { privateManager: { listVersions: async name => ({ versions: [name] }) } })
  assert.deepEqual(await rt.pluginEndpoint('versions', { packageName: 'example' }), { versions: ['example'] })
})

test('local agents never install their approval tool globally', async t => {
  const { rt } = fixture(t)
  localAgents(rt, { refreshSearchDirs: async () => {}, findExecutable: () => undefined })
  assert.equal(rt.localAgentTools[0].name, 'approve_agent_action')
  assert.match(await rt.localAgentTools[0].execute({ action: 'test' }, { agent: { session: { id: 'native' } } }), /denied/)
})
