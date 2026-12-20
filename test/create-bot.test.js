import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { createPayload, freshBotName, startModel } from '../src/client/bot-draft.js'

const models = [
  { ref: 'ollama/ds-flash', name: 'DS Flash', providerName: 'Ollama' },
  { ref: 'cloud/qwen-max', name: 'Qwen Max', providerName: 'Cloud' },
]

test('the form starts on the team default model, then the DSH default, else the first served one', () => {
  assert.equal(startModel({ models, defaultModel: 'cloud/qwen-max' }), 'cloud/qwen-max')
  assert.equal(startModel({ models, defaultModel: 'gone/model' }), 'ollama/ds-flash')
  assert.equal(startModel({ models, defaultModel: null }), 'ollama/ds-flash')
  assert.equal(startModel({ models: [], defaultModel: 'cloud/qwen-max' }), '')
  // The team's pick from settings comes first; one that is not served falls through.
  assert.equal(startModel({ models, defaultModel: 'cloud/qwen-max', prefs: { defaultBotModel: 'ollama/ds-flash' } }), 'ollama/ds-flash')
  assert.equal(startModel({ models, defaultModel: 'cloud/qwen-max', prefs: { defaultBotModel: 'gone/model' } }), 'cloud/qwen-max')
})

test('the form never starts on a model whose provider has no key, and starts on none when no model is usable', () => {
  const keyless = [{ ...models[0], needsKey: true }, models[1]]
  assert.equal(startModel({ models: keyless, defaultModel: 'ollama/ds-flash' }), 'cloud/qwen-max')
  assert.equal(startModel({ models: keyless, defaultModel: null }), 'cloud/qwen-max')
  const none = models.map(model => ({ ...model, needsKey: true }))
  assert.equal(startModel({ models: none, defaultModel: null }), '')
  assert.equal(startModel({ models: none, defaultModel: 'cloud/qwen-max' }), '')
  // With no model the payload leaves it out, and the host lets the new Bot wait for a pick.
  assert.equal('model' in createPayload({ name: 'A', look: { shape: 'star', color: 'blue' }, model: startModel({ models: none, defaultModel: null }) }), false)
})

test('the payload carries the look, the chosen model, and the brief', () => {
  const look = { shape: 'star', color: 'blue' }
  assert.deepEqual(createPayload({ name: 'A', look, model: 'cloud/qwen-max' }), { name: 'A', color: 'blue', avatar: { shape: 'star' }, model: 'cloud/qwen-max' })
  assert.deepEqual(createPayload({ name: 'A', look, model: '', brief: 'hi', image: 'data:image/png;base64,AA' }),
    { name: 'A', color: 'blue', avatar: { shape: 'star', image: 'data:image/png;base64,AA' }, brief: 'hi' })
})

test('the suggested name skips taken names', () => {
  const roster = { bots: [{ name: 'New Bot' }, { name: 'Kimi' }] }
  assert.equal(freshBotName(roster), 'New Bot 2')
  assert.equal(freshBotName(roster, 'Kimi'), 'Kimi 2')
  assert.equal(freshBotName(roster, 'Writer'), 'Writer')
})

test('the payload carries a trimmed label and instructions, and leaves blank ones out', () => {
  const look = { shape: 'star', color: 'blue' }
  assert.deepEqual(createPayload({ name: 'A', look, model: 'cloud/qwen-max', role: '  Research ', instructions: '\n Find sources.  ' }),
    { name: 'A', color: 'blue', avatar: { shape: 'star' }, model: 'cloud/qwen-max', role: 'Research', instructions: 'Find sources.' })
  const blank = createPayload({ name: 'A', look, model: 'cloud/qwen-max', role: '   ', instructions: '' })
  assert.equal('role' in blank, false)
  assert.equal('instructions' in blank, false)
})

test('the payload carries trimmed working folders and deduplicated extra folders, leaving blanks out', () => {
  const look = { shape: 'star', color: 'blue' }
  assert.deepEqual(
    createPayload({
      name: 'A',
      look,
      model: 'cloud/qwen-max',
      workDir: '  /repo/main ',
      extraDirs: [' /repo/shared ', '/repo/main', '', '  ', '/repo/shared', '/repo/docs'],
    }),
    {
      name: 'A',
      color: 'blue',
      avatar: { shape: 'star' },
      model: 'cloud/qwen-max',
      workDir: '/repo/main',
      extraDirs: ['/repo/shared', '/repo/docs'],
    },
  )
  const teamOnly = createPayload({ name: 'A', look, model: 'cloud/qwen-max', workDir: '   ', extraDirs: [''] })
  assert.equal('workDir' in teamOnly, false)
  assert.equal('extraDirs' in teamOnly, false)
  const extraOnly = createPayload({ name: 'A', look, model: 'cloud/qwen-max', workDir: '', extraDirs: ['/repo/docs'] })
  assert.equal('workDir' in extraOnly, false)
  assert.deepEqual(extraOnly.extraDirs, ['/repo/docs'])
})

test('createPayload forwards initial main, permission, dshAccess, capabilities, and packs, omitting defaults and blueprint refs', () => {
  const look = { shape: 'star', color: 'blue' }
  const full = createPayload({
    name: 'Reviewer',
    look,
    model: 'cloud/qwen-max',
    main: true,
    permission: ' read-only ',
    dshAccess: { mode: 'restrict', skills: false, deny: ['mcp:secret', ' mcp:secret '], allow: ['web_search'] },
    capabilities: [' custom-lint ', 'custom-lint'],
    packs: ['blast-radius', 'custom-lint', ' blast-radius '],
    blueprint: 'reviewer',
    blueprintId: 'reviewer',
    template: 'reviewer',
  })
  assert.deepEqual(full, {
    name: 'Reviewer',
    color: 'blue',
    avatar: { shape: 'star' },
    model: 'cloud/qwen-max',
    main: true,
    permission: 'read-only',
    dshAccess: { mode: 'restrict', skills: false, deny: ['mcp:secret'], allow: ['web_search'] },
    capabilities: ['custom-lint'],
    packs: ['blast-radius'],
  })
  assert.equal('blueprint' in full, false)
  assert.equal('blueprintId' in full, false)
  assert.equal('template' in full, false)

  const defaults = createPayload({
    name: 'Plain',
    look,
    model: 'cloud/qwen-max',
    main: false,
    permission: '  ',
    dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
    capabilities: [],
    packs: [],
  })
  assert.equal('main' in defaults, false)
  assert.equal('permission' in defaults, false)
  assert.equal('dshAccess' in defaults, false)
  assert.equal('capabilities' in defaults, false)
  assert.equal('packs' in defaults, false)
})

function startCreateHost(team) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-create-'))
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const events = []
  const sessionPresets = new Map()
  const workspaces = new Map()
  let sessionCount = 0
  let route
  const presetOptions = [
    { value: 'read-only', name: 'Read only', description: 'Read files only.' },
    { value: 'workspace-write', name: 'Workspace', description: 'Edit inside workspace.' },
    { value: 'danger-full-access', name: 'Full access', description: 'No approval required.' },
  ]
  const presetSpecs = {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  }
  const services = {
    permissionPresets: {
      catalog: () => ({ options: presetOptions, defaultPreset: 'workspace-write' }),
      resolve: (name) => {
        if (!Object.hasOwn(presetSpecs, name)) throw new Error(`Unknown permission preset: ${name}`)
        return presetSpecs[name]
      },
      current: session => sessionPresets.get(session.id) ?? 'workspace-write',
      set: (session, name) => {
        sessionPresets.set(session.id, name)
        const bot = rt.state.bots[session.id]
        events.push({ type: 'permission:set', sessionId: session.id, name, botPermission: bot?.permission, dshMode: bot?.dshAccess?.mode })
      },
    },
  }
  const ctx = fakeContext({ services })
  const agents = new Map()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
      create: async (path) => {
        const ws = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async (sessionId) => { events.push({ type: 'session:archive', sessionId }) },
    },
    sessionController: {
      create: async () => {
        const sessionId = `s${++sessionCount}`
        events.push({ type: 'session:create', sessionId })
        return { sessionId }
      },
      resolveAgent: async (sessionId) => {
        let agent = agents.get(sessionId)
        if (!agent) {
          agent = {
            model: { current: () => undefined, select: () => {} },
            session: { id: sessionId },
            inbox: { nextStep: [], nextTurn: [] },
            followup: (message) => {
              const bot = rt.state.bots[sessionId]
              events.push({
                type: 'kickoff',
                sessionId,
                preset: sessionPresets.get(sessionId),
                botPermission: bot?.permission,
                dshMode: bot?.dshAccess?.mode,
                capabilities: [...(bot?.capabilities ?? [])],
                packs: [...(bot?.packs ?? [])],
                text: typeof message === 'string' ? message : JSON.stringify(message),
              })
            },
            inject: () => {},
          }
          agents.set(sessionId, agent)
        }
        return { agent }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  Object.assign(rt.botModelServices.llm, ctx.llm, { resolveCallConfig: async sel => sel })
  const origHide = rt.hideBotUnusedTools
  rt.hideBotUnusedTools = (agent) => {
    const bot = rt.state.bots[agent.session?.id]
    events.push({ type: 'hideBotUnusedTools', sessionId: agent.session?.id, preset: sessionPresets.get(agent.session?.id), dshMode: bot?.dshAccess?.mode })
    return origHide?.(agent)
  }
  const origReapply = rt.reapplyToolMasks
  rt.reapplyToolMasks = () => {
    events.push({ type: 'reapplyToolMasks' })
    return origReapply?.()
  }
  const origEnsure = rt.ensureCapabilities
  rt.ensureCapabilities = async (sessionId, options) => {
    events.push({ type: 'ensureCapabilities', sessionId, capabilities: [...(rt.state.bots[sessionId]?.capabilities ?? [])] })
    return origEnsure?.(sessionId, options)
  }
  const call = async (endpoint, payload) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return res.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, call, stop, events, sessionPresets, sessionCount: () => sessionCount }
}

const waitFor = async (check, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error('Timed out waiting for condition')
}

test('create-bot applies read-only permission, restrict dshAccess, capabilities, and packs before first kickoff and detaches blueprint', async (t) => {
  const env = startCreateHost({
    version: 1,
    mainBotIds: ['m1'],
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', model: 'deepseek/v4', createdAt: 1, capabilities: [], packs: [] },
    },
    capabilities: {
      items: {
        'custom-guide': { name: 'custom-guide', kind: 'skill', description: 'Guide', content: 'Follow guide.', createdBy: null, createdAt: 1, updatedAt: 1 },
      },
    },
  })
  t.after(env.stop)

  const res = await env.call('create-bot', {
    name: 'Reviewer',
    role: 'Code reviewer',
    instructions: 'Review diffs only.',
    model: 'deepseek/v4',
    permission: 'read-only',
    dshAccess: { mode: 'restrict', skills: false, deny: ['mcp:secret'], allow: ['web_search'] },
    capabilities: ['custom-guide'],
    packs: ['blast-radius', 'custom-guide'],
    blueprint: 'reviewer',
    template: 'reviewer',
  })
  assert.equal(res.ok, true, res.error?.message)
  const bot = res.value
  assert.equal(bot.permission, 'read-only')
  assert.deepEqual(bot.dshAccess, { mode: 'restrict', skills: false, deny: ['mcp:secret'], allow: ['web_search'] })
  assert.deepEqual(bot.capabilities, ['custom-guide'])
  assert.deepEqual(bot.packs, ['blast-radius'])
  assert.equal(Object.hasOwn(bot, 'blueprint'), false)
  assert.equal(Object.hasOwn(bot, 'blueprintId'), false)
  assert.equal(Object.hasOwn(bot, 'template'), false)
  assert.equal(Object.hasOwn(env.rt.state.bots[bot.id], 'blueprint'), false)

  await waitFor(() => env.events.some(e => e.type === 'kickoff' && e.sessionId === bot.id))

  const permIdx = env.events.findIndex(e => e.type === 'permission:set' && e.sessionId === bot.id)
  const hideIdx = env.events.findIndex(e => e.type === 'hideBotUnusedTools' && e.sessionId === bot.id)
  const ensureIdx = env.events.findIndex(e => e.type === 'ensureCapabilities' && e.sessionId === bot.id)
  const maskIdx = env.events.findIndex(e => e.type === 'reapplyToolMasks')
  const kickIdx = env.events.findIndex(e => e.type === 'kickoff' && e.sessionId === bot.id)

  assert.ok(permIdx >= 0, 'permission must be applied')
  assert.ok(hideIdx >= 0, 'hideBotUnusedTools must run')
  assert.ok(ensureIdx >= 0, 'ensureCapabilities must run for always-on capability')
  assert.ok(maskIdx >= 0, 'reapplyToolMasks must run for dshAccess')
  assert.ok(permIdx < kickIdx, 'permission must be set before kickoff')
  assert.ok(hideIdx < kickIdx, 'tool masking must run before kickoff')
  assert.ok(ensureIdx < kickIdx, 'capabilities must be ensured before kickoff')
  assert.ok(maskIdx < kickIdx, 'reapplyToolMasks must run before kickoff')

  const kickoff = env.events[kickIdx]
  assert.equal(kickoff.preset, 'read-only')
  assert.equal(kickoff.botPermission, 'read-only')
  assert.equal(kickoff.dshMode, 'restrict')
  assert.deepEqual(kickoff.capabilities, ['custom-guide'])
  assert.deepEqual(kickoff.packs, ['blast-radius'])
  assert.equal(env.sessionPresets.get(bot.id), 'read-only')
})

test('create-bot supports multi-Main creation via main and isMain', async (t) => {
  const env = startCreateHost({
    version: 1,
    mainBotIds: ['m1'],
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', model: 'deepseek/v4', createdAt: 1, capabilities: [], packs: [] },
    },
  })
  t.after(env.stop)

  const second = await env.call('create-bot', { name: 'Deputy', model: 'deepseek/v4', main: true })
  assert.equal(second.ok, true, second.error?.message)
  const third = await env.call('create-bot', { name: 'OpsLead', model: 'deepseek/v4', isMain: true })
  assert.equal(third.ok, true, third.error?.message)
  assert.deepEqual(env.rt.state.mainBotIds, ['m1', second.value.id, third.value.id])

  await waitFor(() =>
    env.events.some(e => e.type === 'kickoff' && e.sessionId === second.value.id)
    && env.events.some(e => e.type === 'kickoff' && e.sessionId === third.value.id),
  )
  assert.match(env.events.find(e => e.type === 'kickoff' && e.sessionId === second.value.id).text, /Main Bot/)
  assert.match(env.events.find(e => e.type === 'kickoff' && e.sessionId === third.value.id).text, /Main Bot/)
})

test('create-bot rejects invalid initial fields before creating a Session', async (t) => {
  const env = startCreateHost({
    version: 1,
    mainBotIds: ['m1'],
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', model: 'deepseek/v4', createdAt: 1, capabilities: [], packs: [] },
    },
  })
  t.after(env.stop)

  const cases = [
    { name: 'BadMain1', main: 'yes' },
    { name: 'BadMain2', isMain: 1 },
    { name: 'BadMain3', main: true, isMain: false },
    { name: 'BadPerm1', permission: 'auto' },
    { name: 'BadPerm2', permission: 'nonexistent' },
    { name: 'BadPerm3', permission: 42 },
    { name: 'BadAccess1', dshAccess: 'restrict' },
    { name: 'BadAccess2', dshAccess: [] },
    { name: 'BadAccess3', dshAccess: { mode: 'bogus' } },
    { name: 'BadAccess4', dshAccess: { skills: 'false' } },
    { name: 'BadAccess5', dshAccess: { deny: 'bash' } },
    { name: 'BadAccess6', dshAccess: { deny: [123] } },
    { name: 'BadAccess7', dshAccess: { allow: [null] } },
    { name: 'BadAccess8', dshAccess: { extra: true } },
    { name: 'BadCap1', capabilities: 'blast-radius' },
    { name: 'BadCap2', capabilities: [''] },
    { name: 'BadCap3', capabilities: ['no-such-cap'] },
    { name: 'BadCap4', capabilities: ['blast-radius'] },
    { name: 'BadPack1', packs: ['no-such-pack'] },
  ]
  for (const payload of cases) {
    const res = await env.call('create-bot', { model: 'deepseek/v4', ...payload })
    assert.equal(res.ok, false, `expected ${payload.name} to fail`)
    assert.equal(env.sessionCount(), 0, `${payload.name} must fail before creating a Session`)
  }
})
