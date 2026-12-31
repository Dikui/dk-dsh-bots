import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// The legacy picker is Standard-only. Old inputs are ignored rather than rejected on
// user paths. The host-only pilot changes the session, not the stored Bot.

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  workspaceId: 'w1',
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const ROSTER = [{ id: 'standard', name: 'Standard', description: 'Everyday work' }, { id: 'research', name: 'Research' }]

let rt

function start({ presets = ROSTER, team = TEAM, home: reuse, compactBotIds } = {}) {
  const home = reuse ?? mkdtempSync(join(tmpdir(), 'ds-bot-bot-preset-'))
  if (reuse === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const services = {}
  const headers = new Map()
  const complete = new Set()
  const probes = []
  // `presets: null` is a profile that mounts no Agent preset roster at all.
  if (presets !== null) services.agentPresets = {
    __rows: () => presets,
    list: async () => presets,
    presetForSession: session => headers.get(session?.id) ?? null,
    acquireScope: async id => {
      probes.push(id)
      return { key: { id }, [Symbol.asyncDispose]: async () => {} }
    },
    defaultId: 'standard',
  }
  services.systemPrompt = {
    assemble: async ({ scope }) => ({
      sections: complete.has(scope?.id)
        ? [{ name: 'minimal-persona' }]
        : [{ name: 'harness:identity' }, { name: 'bot-identity' }],
    }),
  }
  const ctx = fakeContext({ services })
  const created = []
  const archived = []
  const agents = new Map()
  const teamPath = join(home, 'workspace')
  let sessions = reuse === undefined ? 0 : 100
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const agent = {
        id: sessionId,
        session: { id: sessionId, header: { cwd: teamPath }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {}, restrict: () => {} }, on: () => () => {}, effect: () => {} },
        status: 'idle',
        calls,
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        send(message, target = 'next-turn') {
          agent.inbox.append(target, message)
          calls.push(['send', message, target])
        },
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          prepend(target, message) { (target === 'next-turn' ? this.nextTurn : this.nextStep).unshift(message) },
          append(target, message) { (target === 'next-turn' ? this.nextTurn : this.nextStep).push(message) },
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) {
                list.splice(at, 1)
                return true
              }
            }
            return false
          },
        },
      }
      agents.set(sessionId, agent)
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id, path: teamPath, attachSession: async () => {} } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async (sessionId, options) => { archived.push({ sessionId, options }) },
      unarchiveSession: async () => {},
      attachSession: async () => {},
    },
    sessionController: {
      create: async (options) => {
        const sessionId = `s${++sessions}`
        created.push({ sessionId, ...options })
        headers.set(sessionId, options.agentPreset)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      events: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home, compactBotIds })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const idle = (sessionId) => {
    const agent = agentOf(sessionId)
    agent.status = 'idle'
    for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    ctx, rt, home, call, state, stop, created, archived, headers, agentOf, idle, probes, complete,
    presetService: services.agentPresets, teamPath,
  }
}

async function waitFor(predicate, message = 'condition was not met') {
  const until = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > until) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const completedTurnEvents = (start = 0) => [
  { type: 'turn/start', seq: start, time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: start + 1, time: 1, data: { turn: 1, reason: { kind: 'stop' } } },
]

// Enough owned-Agent infrastructure for session-pool's real cold-resume and fork
// branches. The projection replays the header then every selection event in order.
function installOwnedPresetHarness(host, entries) {
  const records = new Map(entries)
  const live = new Map()
  const mounts = []
  const presets = host.presetService
  const rows = () => presets.__rows()
  const presetOf = (record) => {
    if (record === undefined) return null
    let projected = record.header?.agentPreset ?? null
    for (const event of record.events ?? []) {
      if (event?.type === 'agent-preset/selected') projected = event.data?.agentPreset ?? null
    }
    return projected
  }
  presets.resolve = async (id) => {
    const wanted = id ?? presets.defaultId
    const row = rows().find(entry => entry.id === wanted)
    if (row === undefined) {
      throw Object.assign(new Error(`Unknown agent preset: ${wanted}`), { code: 'agent-preset/not-found' })
    }
    return { id: wanted, ...(row.broken === undefined ? {} : { broken: row.broken }) }
  }
  presets.mount = async (_agentCtx, id) => {
    const resolved = await presets.resolve(id)
    if (resolved.broken !== undefined) {
      throw Object.assign(new Error(resolved.broken), { code: 'agent-preset/invalid' })
    }
    mounts.push(id)
    return { id }
  }
  presets.presetForSession = session => presetOf(records.get(session?.id))

  const publish = async (sessionId, options, record) => {
    const agent = host.agentOf(sessionId)
    agent.session.header = { ...record.header }
    agent.session.seq = Math.max(0, (record.events ?? []).length)
    await options.setup?.(agent.ctx)
    live.set(sessionId, agent)
    records.set(sessionId, record)
    agent.session.append = (type, data) => {
      record.events = [...(record.events ?? []), { type, seq: (record.events ?? []).length, time: Date.now(), data }]
      agent.session.seq = record.events.length
      return record.events.length - 1
    }
    return {
      agent,
      dispose: async () => {
        if (live.get(sessionId) === agent) live.delete(sessionId)
      },
    }
  }
  Object.assign(host.ctx, {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'model' }) },
    sessionQuery: {
      observeSession: async (sessionId) => {
        const record = records.get(sessionId)
        if (record === undefined) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return {
          header: record.header,
          data: {
            fork: async (id, { at, meta }) => ({
              header: { ...record.header, id, ...meta },
              events: record.events.slice(0, at + 1),
            }),
          },
          events: record.events ?? [],
          cursor: Math.max(-1, (record.events ?? []).length - 1),
          projections: { values: { agentPreset: presetOf(record) } },
          [Symbol.dispose]() {},
        }
      },
    },
    agents: {
      get: sessionId => live.get(sessionId),
      list: () => [...live.values()],
      createFromData: async (record, options) => publish(record.header.id, options, record),
      create: async (options) => publish(options.sessionId, options, {
        header: {
          id: options.sessionId,
          cwd: options.meta?.cwd ?? host.teamPath,
          ...(options.meta?.agentPreset !== undefined ? { agentPreset: options.meta.agentPreset } : {}),
        },
        events: options.seed ?? [],
      }),
      resume: async ({ resumeSessionId, setup }) => {
        const record = records.get(resumeSessionId)
        if (record === undefined) throw Object.assign(new Error(`session "${resumeSessionId}" not found`), { code: 'session/not-found' })
        return publish(resumeSessionId, { setup }, record)
      },
    },
  })
  return { records, live, mounts, presetOf }
}

function ownedPresetTeam() {
  const team = JSON.parse(JSON.stringify(TEAM))
  team.bots.writer = { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Write', instructions: '', createdAt: 2 }
  team.rooms.room = {
    id: 'room', name: 'Desk', members: ['chief', 'writer'], admin: 'chief', mode: 'everyone',
    sessionId: 'room', sessions: { writer: 'group-writer' }, seq: 0, log: [],
  }
  return team
}

function dormantPresetRecords(host, agentPreset, events) {
  return ['writer', 'group-writer', 'room'].map(sessionId => [sessionId, {
    header: { id: sessionId, cwd: host.teamPath, agentPreset },
    events: events ?? completedTurnEvents(),
  }])
}

test('creation, copy and update ignore legacy preset inputs and store Standard', async (t) => {
  const host = start({
    presets: [
      { id: 'standard', name: 'Standard', description: 'Everyday work' },
      { id: 'research', name: 'Research', description: 'Old picker choice' },
      { id: 'retired', name: 'Retired', broken: 'no longer starts' },
    ],
  })
  t.after(host.stop)
  await host.call('state')

  const created = await host.call('create-bot', {
    name: 'Writer', agentPreset: 'research', defaultBotPreset: 'research', agentPresetDefault: 'research',
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  const writer = created.value
  assert.equal(writer.agentPreset, 'standard')
  assert.deepEqual(host.created.at(-1), { sessionId: writer.id, cwd: host.teamPath, agentPreset: 'standard' })
  assert.equal(host.state().bots[writer.id].agentPreset, 'standard')
  assert.equal(host.state().bots[writer.id].agentPresetDefault, undefined)
  assert.equal(host.state().bots[writer.id].agentPresetDefaultPending, undefined)
  assert.equal(host.state().prefs.defaultBotPreset, undefined)

  // The runtime also ignores legacy fields on a direct caller, not only the channel.
  const direct = await host.rt.createBot({
    name: 'Direct Writer', agentPreset: 'research', defaultBotPreset: 'research', agentPresetDefault: 'research',
  })
  assert.equal(direct.agentPreset, 'standard')
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.equal(host.state().bots[direct.id].agentPreset, 'standard')

  const copied = await host.call('duplicate-bot', { id: writer.id })
  assert.equal(copied.ok, true, JSON.stringify(copied))
  assert.equal(copied.value.agentPreset, 'standard')
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.equal(host.state().bots[copied.value.id].agentPreset, 'standard')

  const partsBefore = host.created.length
  for (const agentPreset of ['research', 'retired', null]) {
    const updated = await host.call('update-bot', { id: writer.id, agentPreset })
    assert.equal(updated.ok, true, JSON.stringify(updated))
    assert.equal(updated.value.agentPreset, 'standard')
  }
  assert.equal(host.created.length, partsBefore, 'ignored preset updates do not rotate a part')
  assert.equal(host.state().bots[writer.id].agentPreset, 'standard')
  assert.equal(host.headers.get(writer.id), 'standard')

  // The old picker's actor guard stays for tool calls; user updates never reach it.
  await assert.rejects(
    host.rt.updateBot(writer.id, { agentPreset: 'research' }, writer.id, writer.id),
    /Only the user can choose the agent preset of Writer/,
  )
  assert.equal(host.state().bots[writer.id].agentPreset, 'standard')
  const tool = host.rt.teamTools.find(entry => entry.name === 'update_bot')
  assert.equal(Object.hasOwn(tool.parameters, 'agentPreset'), false)
  const answer = await tool.execute({ agentPreset: 'research' }, {
    agent: { id: writer.id }, name: 'update_bot', callId: 'call-1',
  })
  assert.match(String(answer), /Updated/)
  assert.equal(host.state().bots[writer.id].agentPreset, 'standard')
})

test('legacy saved preset fields and defaultBotPreset are stripped on load', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-bot-preset-migrate-'))
  const legacy = JSON.parse(JSON.stringify(TEAM))
  legacy.bots.chief.agentPreset = 'research'
  legacy.bots.chief.agentPresetDefault = 'research'
  legacy.bots.chief.agentPresetDefaultPending = ['old-part']
  legacy.bots.writer = {
    id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Write', instructions: '', createdAt: 2,
    agentPreset: 'retired', agentPresetDefaultPending: ['writer'],
  }
  legacy.prefs = { theme: 'flat', defaultBotPreset: 'research' }
  writeFileSync(join(home, 'state.json'), JSON.stringify(legacy))
  const host = start({ home, presets: ROSTER })
  t.after(host.stop)
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  await host.call('state')

  const stored = host.state()
  for (const bot of Object.values(stored.bots)) {
    assert.equal(bot.agentPreset, 'standard')
    assert.equal(bot.agentPresetDefault, undefined)
    assert.equal(bot.agentPresetDefaultPending, undefined)
  }
  assert.equal(stored.prefs.theme, 'flat')
  assert.equal(Object.hasOwn(stored.prefs, 'defaultBotPreset'), false)
  const view = (await host.call('state')).value.bots
  assert.equal(view.find(bot => bot.id === 'chief').agentPreset, 'standard')

  const copy = await host.call('duplicate-bot', { id: 'writer' })
  assert.equal(copy.ok, true, JSON.stringify(copy))
  assert.equal(copy.value.agentPreset, 'standard')
  assert.equal(host.created.at(-1).agentPreset, 'standard')

  // Setting an obsolete picker preference succeeds, applies the rest, and is ignored.
  for (const defaultBotPreset of ['research', null, { id: 'research' }]) {
    const saved = await host.call('set-prefs', { theme: 'flat', defaultBotPreset })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(saved.value.theme, 'flat')
    assert.equal(Object.hasOwn(saved.value, 'defaultBotPreset'), false)
    assert.equal(Object.hasOwn(host.state().prefs, 'defaultBotPreset'), false)
  }
})

test('the catalog offers only Standard and never probes unrelated presets', async (t) => {
  const host = start({
    presets: [
      { id: 'standard', name: 'Standard', description: 'Everyday work', order: 1 },
      { id: 'research', name: 'Research', description: 'Should not be offered' },
      { id: 'ops', name: 'Ops', broken: 'missing service' },
    ],
  })
  t.after(host.stop)
  const answer = await host.call('presets')
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.deepEqual(answer.value, {
    presets: [{ id: 'standard', name: 'Standard', description: 'Everyday work' }],
    dsBotDefault: {
      id: 'standard', name: 'Standard',
      effective: { id: 'standard', name: 'Standard', description: 'Everyday work', usable: true },
    },
  })
  assert.deepEqual([...new Set(host.probes)], ['standard'])
  assert.deepEqual(Object.keys(host.state().prefs), [])
})

for (const scenario of [
  { name: 'missing', presets: [{ id: 'research', name: 'Research' }], error: /The agent preset "standard" is not available/ },
  {
    name: 'broken',
    presets: [{ id: 'standard', name: 'Standard', broken: 'failed to start' }, { id: 'research', name: 'Research' }],
    error: /The agent preset "standard" cannot run: failed to start/,
  },
  {
    name: 'incompatible',
    presets: [{ id: 'standard', name: 'Standard' }, { id: 'research', name: 'Research' }],
    incompatible: true,
    error: /The agent preset "standard" cannot run: DK Bots needs the Bot's own prompt, which this preset replaces/,
  },
]) test(`a ${scenario.name} Standard throws at creation with a registry and leaves no Bot or Session`, async (t) => {
  const host = start({ presets: scenario.presets })
  t.after(host.stop)
  if (scenario.incompatible) host.complete.add('standard')
  await host.call('state')

  const listed = await host.call('presets')
  assert.equal(listed.ok, true, JSON.stringify(listed))
  if (scenario.name === 'missing') {
    assert.deepEqual(listed.value.presets, [])
    assert.equal(listed.value.dsBotDefault.effective, null)
  } else {
    assert.equal(listed.value.presets.length, 1)
    assert.equal(listed.value.presets[0].id, 'standard')
    assert.match(listed.value.presets[0].broken, scenario.name === 'broken' ? /failed to start/ : /replaces/)
    assert.equal(listed.value.dsBotDefault.effective.usable, false)
  }
  if (scenario.name === 'incompatible') assert.deepEqual([...new Set(host.probes)], ['standard'])
  else assert.deepEqual(host.probes, [], 'missing or already-broken Standard is refused without a scope probe')

  const attempted = await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })
  assert.equal(attempted.ok, false, JSON.stringify(attempted))
  assert.match(attempted.error.message, scenario.error)
  assert.equal(host.created.length, 0, 'no Session is made for a missing or unusable Standard')
  assert.equal(Object.values(host.state().bots).some(bot => bot.name === 'Writer'), false)

  await assert.rejects(host.rt.createSession('Direct'), scenario.error)
  await assert.rejects(host.rt.createBot({ name: 'Direct', agentPreset: 'research' }), scenario.error)
  await assert.rejects(host.rt.duplicateBot('chief'), scenario.error)
  assert.equal(host.created.length, 0)
  assert.equal(Object.values(host.state().bots).some(bot => bot.name === 'Direct' || bot.name.startsWith('Chief copy')), false)
})

test('without a registry legacy creation stores Standard and sends no preset field', async (t) => {
  const host = start({ presets: null })
  t.after(host.stop)
  const listed = await host.call('presets')
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.deepEqual(listed.value.presets, [])
  assert.equal(listed.value.dsBotDefault.effective, null)

  const created = await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.value.agentPreset, 'standard')
  const request = host.created.at(-1)
  assert.equal(request.sessionId, created.value.id)
  assert.equal(request.cwd, host.teamPath)
  assert.equal(Object.hasOwn(request, 'agentPreset'), false)
  assert.equal(host.state().bots[created.value.id].agentPreset, 'standard')
  assert.deepEqual(host.rt.botPresetOf(host.rt.botOf(created.value.id)), { id: 'standard', usable: true })

  const copied = await host.call('duplicate-bot', { id: created.value.id })
  assert.equal(copied.ok, true, JSON.stringify(copied))
  assert.equal(copied.value.agentPreset, 'standard')
  assert.equal(Object.hasOwn(host.created.at(-1), 'agentPreset'), false)
  assert.equal(host.state().bots[copied.value.id].agentPreset, 'standard')

  const sessionId = await host.rt.createSession('Side work')
  assert.ok(sessionId)
  assert.equal(Object.hasOwn(host.created.at(-1), 'agentPreset'), false)
})

const withPilot = [...ROSTER, { id: 'bots', name: 'bots' }]

test('pilot IDs select only new parts of the matching Bot, not a picker input or room relay', async t => {
  const host = start({ team: ownedPresetTeam(), presets: withPilot, compactBotIds: ['writer'] })
  t.after(host.stop)
  await host.call('state')
  const writer = host.rt.botOf('writer')
  await host.rt.createSession('Writer', { bot: writer })
  assert.equal(host.created.at(-1).agentPreset, 'bots')
  assert.equal(host.rt.botPresetOf(writer, 'standard').id, 'standard')
  await host.rt.createSession('Room')
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  await host.rt.createSession('Chief', { bot: host.rt.botOf('chief') })
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  await host.rt.createBot({ name: 'Other', agentPreset: 'bots' })
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.deepEqual((await host.rt.agentPresetRows()).map(row => row.id), ['standard'])
})

test('joining the pilot preserves a recorded Standard session on cold resume and fork', async t => {
  const host = start({ team: ownedPresetTeam(), presets: withPilot, compactBotIds: ['writer'] })
  t.after(host.stop)
  const owned = installOwnedPresetHarness(host, dormantPresetRecords(host, 'standard'))
  await host.call('state')
  await host.rt.resolveAgent('writer')
  assert.equal(owned.mounts.at(-1), 'standard')
  const forked = await host.rt.forkManagedSession({ sessionId: 'writer' })
  assert.equal(owned.presetOf(owned.records.get(forked.sessionId)), 'standard')
  assert.equal(host.rt.botPresetOf(host.rt.botOf('writer')).id, 'bots')
})

test('pilot rollback affects the next part, not the recorded Bot session or its fork', async t => {
  const host = start({ team: ownedPresetTeam(), presets: withPilot })
  t.after(host.stop)
  const owned = installOwnedPresetHarness(host, dormantPresetRecords(host, 'bots'))
  await host.call('state')
  await host.rt.resolveAgent('writer')
  assert.equal(owned.mounts.at(-1), 'bots')
  const forked = await host.rt.forkManagedSession({ sessionId: 'writer' })
  assert.equal(owned.presetOf(owned.records.get(forked.sessionId)), 'bots')
  assert.equal(host.rt.botPresetOf(host.rt.botOf('writer')).id, 'standard')
  assert.equal(await host.rt.resolveOwnedPreset('room', 'bots'), 'standard')
})

for (const issue of ['no registry', 'missing', 'broken', 'no identity', 'unverifiable']) {
  test(`compact parts refuse fallback to Standard: ${issue}`, async t => {
    const presets = issue === 'no registry' ? null : issue === 'missing' ? ROSTER
      : issue === 'broken' ? [...ROSTER, { id: 'bots', broken: 'dependency missing' }] : withPilot
    const host = start({ team: ownedPresetTeam(), presets, compactBotIds: ['writer'] })
    t.after(host.stop)
    if (issue === 'no identity') host.complete.add('bots')
    if (issue === 'unverifiable') delete host.presetService.acquireScope
    await host.call('state')
    await assert.rejects(host.rt.createSession('Writer', { bot: host.rt.botOf('writer') }), /preset "bots"/)
    assert.equal(host.created.length, 0)
  })
}

test('cold resumes and forks of managed team Sessions force Standard over old valid picks', async (t) => {
  const host = start({ team: ownedPresetTeam(), presets: ROSTER })
  t.after(host.stop)
  host.presetService.defaultId = 'research'
  const owned = installOwnedPresetHarness(host, dormantPresetRecords(host, 'research'))
  await host.call('state')

  const before = owned.mounts.length
  for (const sessionId of ['writer', 'group-writer', 'room']) {
    const agent = await host.rt.resolveAgent(sessionId)
    assert.equal(agent.id, sessionId)
    const record = owned.records.get(sessionId)
    assert.equal(owned.presetOf(record), 'standard')
    assert.equal(record.header.agentPreset, 'research', 'the historical header is not rewritten')
    assert.ok(record.events.some(event => event.type === 'agent-preset/selected' && event.data?.agentPreset === 'standard'))
  }
  assert.ok(owned.mounts.every(id => id === 'standard'))
  assert.deepEqual(owned.mounts.slice(before), ['standard', 'standard'])

  // A forked prefix that logged research never controls the child: team forks mount
  // Standard and append their own selection for later cold reopens.
  const sourceEvents = [
    { type: 'agent-preset/selected', seq: 0, time: 1, data: { agentPreset: 'research' } },
    ...completedTurnEvents(1),
  ]
  const source = owned.records.get('writer')
  source.header.agentPreset = 'research'
  source.events = sourceEvents
  const mountsBeforeFork = owned.mounts.length
  const forked = await host.rt.forkManagedSession({ sessionId: 'writer' })
  assert.ok(forked.sessionId)
  assert.equal(owned.mounts.length, mountsBeforeFork + 1)
  assert.equal(owned.mounts.at(-1), 'standard')
  const child = owned.records.get(forked.sessionId)
  assert.equal(child.header.agentPreset, 'standard')
  assert.equal(owned.presetOf(child), 'standard')
  assert.equal(child.events.at(-1).type, 'agent-preset/selected')
  assert.deepEqual(child.events.at(-1).data, { agentPreset: 'standard' })
})

for (const scenario of [
  { name: 'missing', presets: [{ id: 'research', name: 'Research' }], error: /The agent preset "standard" is not available/ },
  {
    name: 'broken',
    presets: [{ id: 'standard', name: 'Standard', broken: 'failed to start' }, { id: 'research', name: 'Research' }],
    error: /The agent preset "standard" cannot run: failed to start/,
  },
]) test(`team cold resume and fork reject a ${scenario.name} Standard despite a valid old pick`, async (t) => {
  const host = start({ team: ownedPresetTeam(), presets: scenario.presets })
  t.after(host.stop)
  host.presetService.defaultId = 'research'
  const owned = installOwnedPresetHarness(host, dormantPresetRecords(host, 'research'))
  await host.call('state')

  await assert.rejects(host.rt.resolveAgent('writer'), scenario.error)
  await assert.rejects(host.rt.resolveAgent('group-writer'), scenario.error)
  await assert.rejects(host.rt.forkManagedSession({ sessionId: 'writer' }), scenario.error)
  assert.deepEqual(owned.mounts, [])
  assert.equal(owned.live.size, 0)
})

test('nonteam cold resumes and forks keep their recorded valid preset', async (t) => {
  const host = start({ presets: ROSTER })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  const events = completedTurnEvents()
  const owned = installOwnedPresetHarness(host, [
    ['solo', { header: { id: 'solo', cwd: host.teamPath, agentPreset: 'research' }, events }],
  ])
  await host.call('state')
  assert.equal(host.rt.isTeamSession('solo'), false)

  const resumed = await host.rt.resolveAgent('solo')
  assert.equal(resumed.id, 'solo')
  assert.equal(owned.mounts.at(-1), 'research')
  assert.equal(owned.presetOf(owned.records.get('solo')), 'research')
  assert.equal(owned.records.get('solo').events.some(event => event.type === 'agent-preset/selected'), false)

  const forked = await host.rt.forkManagedSession({ sessionId: 'solo' })
  assert.ok(forked.sessionId)
  assert.equal(owned.mounts.at(-1), 'research')
  const child = owned.records.get(forked.sessionId)
  assert.equal(child.header.agentPreset, 'research')
  assert.equal(owned.presetOf(child), 'research')
  assert.equal(child.events.some(event => event.type === 'agent-preset/selected'), false)
})

test('an idle own-chat part with a legacy nonstandard header moves to Standard', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const made = await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })
  assert.equal(made.ok, true, JSON.stringify(made))
  const botId = made.value.id
  const oldId = host.rt.chatOf(botId)
  host.headers.set(oldId, 'research')
  const oldAgent = host.agentOf(oldId)
  oldAgent.status = 'running'

  // A running part is left alone; its next idle moment is when it may hand off.
  assert.equal(await host.rt.applyBotPreset(host.rt.botOf(botId)), false)
  assert.equal(host.archived.length, 0)
  assert.equal(host.created.length, 1)

  host.idle(oldId)
  await waitFor(() => host.archived.length === 1, 'the legacy part was not archived')
  assert.equal(host.archived[0].sessionId, oldId)
  const freshId = host.rt.chatOf(botId)
  assert.notEqual(freshId, oldId)
  assert.equal(host.headers.get(freshId), 'standard')
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.equal(host.created.at(-1).sessionId, freshId)

  const creations = host.created.length
  host.idle(freshId)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(host.created.length, creations, 'a Standard part does not rotate again')
  assert.equal(host.archived.length, 1)
})

test('a failed turn keeps its legacy part until a later completed turn allows the move', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const made = await host.call('create-bot', { name: 'Writer' })
  assert.equal(made.ok, true, JSON.stringify(made))
  const botId = made.value.id
  const oldId = host.rt.chatOf(botId)
  host.headers.set(oldId, 'research')
  const agent = host.agentOf(oldId)
  let reason = { kind: 'error', failure: { code: 'AUTH' } }
  agent.session.seq = 1
  agent.session.eventAt = () => ({ type: 'turn/end', seq: 0, data: { turn: 1, reason } })
  const bot = host.rt.botOf(botId)
  bot.blocked = { code: 'AUTH', at: 1 }

  host.idle(oldId)
  assert.equal(await host.rt.applyBotPreset(bot), false)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(host.archived.length, 0, 'neither idle nor the preset sweep moves a failed turn')
  assert.equal(host.created.length, 1)
  assert.equal(host.rt.chatOf(botId), oldId)
  assert.equal(host.rt.botOf(botId).blocked.code, 'AUTH')

  delete bot.blocked
  reason = { kind: 'stop' }
  host.idle(oldId)
  await waitFor(() => host.archived.length === 1, 'the retried completed turn did not move')
  const freshId = host.rt.chatOf(botId)
  assert.notEqual(freshId, oldId)
  assert.equal(host.archived[0].sessionId, oldId)
  assert.equal(host.headers.get(freshId), 'standard')
  assert.equal(host.created.at(-1).agentPreset, 'standard')
})

test('idle migration follows own, group and active task parts but leaves settled tasks and the room Session', async (t) => {
  const team = ownedPresetTeam()
  team.bots.writer.tasks = [
    { id: 'task-active', title: 'Live work', status: 'running', sessionId: 'task-active', startedAt: 1, updatedAt: 1, segments: [] },
    { id: 'task-done', title: 'Old work', status: 'done', sessionId: 'task-done', startedAt: 1, updatedAt: 2, segments: [] },
  ]
  const host = start({ team })
  t.after(host.stop)
  await host.call('state')
  for (const id of ['writer', 'group-writer', 'task-active', 'task-done', 'room']) host.headers.set(id, 'research')

  for (const id of ['writer', 'group-writer', 'task-active', 'task-done', 'room']) host.idle(id)
  await waitFor(() => host.archived.length === 3, `only the three live Bot parts should move, archived ${host.archived.map(entry => entry.sessionId)}`)
  assert.deepEqual(host.archived.map(entry => entry.sessionId).sort(), ['group-writer', 'task-active', 'writer'])

  const bot = host.rt.botOf('writer')
  const freshOwn = host.rt.chatOf('writer')
  assert.notEqual(freshOwn, 'writer')
  assert.equal(host.headers.get(freshOwn), 'standard')
  const freshGroup = host.rt.groupSessionsOf('writer')[0]
  assert.notEqual(freshGroup, 'group-writer')
  assert.equal(host.headers.get(freshGroup), 'standard')

  const active = bot.tasks.find(task => task.id === 'task-active')
  assert.notEqual(active.sessionId, 'task-active')
  assert.equal(active.status, 'running')
  assert.equal(host.headers.get(active.sessionId), 'standard')
  const settled = bot.tasks.find(task => task.id === 'task-done')
  assert.equal(settled.sessionId, 'task-done')
  assert.equal(host.headers.get('task-done'), 'research', 'a settled task is still readable on its old composition')
  assert.equal(host.headers.get('room'), 'research', 'the group relay Session is not a Bot part')
  await new Promise(resolve => setTimeout(resolve, 20))
})
