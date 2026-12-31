import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function start(saved, { models = ['deepseek-v4-flash'], permissions = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-singleton-chief-'))
  if (saved !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  const sessionPresets = new Map()
  const services = permissions
    ? {
        approval: { setPolicy: () => {} },
        sandboxPolicy: {},
        permissionPresets: {
          catalog: () => ({
            defaultPreset: 'review',
            options: [
              { value: 'read-only', name: 'Read-only', description: 'Read files only.' },
              { value: 'workspace', name: 'Workspace', description: 'Edit inside workspace.' },
              { value: 'review', name: 'Review', description: 'Review risky actions.' },
            ],
          }),
          resolve: (name) => {
            if (!['read-only', 'workspace', 'review'].includes(name)) throw new Error(`Unknown preset: ${name}`)
            return { sandbox: name === 'read-only' ? 'read-only' : 'workspace-write', approval: 'ask' }
          },
          current: session => sessionPresets.get(session.id) ?? 'review',
          set: (session, name) => { sessionPresets.set(session.id, name) },
        },
      }
    : {}
  const ctx = fakeContext({ services })
  const workspaces = new Map()
  const createdSessions = []
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => (models.length > 0 ? [{ id: 'deepseek', name: 'DeepSeek' }] : []),
      listModels: async () => models.map(id => ({ id })),
      resolveModelInfo: async () => ({ defaultMaxTokens: 4096, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
      resolveCallConfig: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
      create: async (path) => {
        const ws = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => {
        const sessionId = `s${++sessions}`
        createdSessions.push(sessionId)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: { id: sessionId, append() {} },
          followup() {},
          model: { current: () => undefined, select() {} },
        },
      }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })

  let route
  const origRegister = ctx.connection.fetch.register.bind(ctx.connection.fetch)
  ctx.connection.fetch.register = (options) => {
    route = options
    return origRegister(options)
  }
  const rt = createRuntime(ctx, { home })

  const call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, call, stop, home, createdSessions }
}

test('cold-start empty team bootstraps a single locked built-in Chief', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const stateRes = await call('state', {})
  assert.equal(stateRes.ok, true, JSON.stringify(stateRes))
  const state = stateRes.value
  assert.equal(state.mainBotIds.length, 1)
  assert.equal(state.mainBotId, state.mainBotIds[0])
  assert.equal(state.bots.length, 1)
  assert.equal(state.bots[0].name, 'Chief')
  assert.equal(state.bots[0].id, state.mainBotId)
})

test('multi-Main-Bot archive converges to the first valid Main Bot and preserves demoted Bot state', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-chief-work-'))
  const extraDir = mkdtempSync(join(tmpdir(), 'ds-bot-chief-extra-'))
  mkdirSync(join(workDir, 'sub'), { recursive: true })
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(extraDir, { recursive: true, force: true })
  })

  const legacy = {
    version: 1,
    mainBotId: 'deleted-id',
    mainBotIds: ['deleted-id', 'chief', 'chief', 'extra1', 'extra2'],
    revision: 7,
    capabilities: { items: { 'team-guide': { name: 'team-guide', kind: 'skill', content: 'Guide' } } },
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief',
        name: 'Chief',
        role: 'Lead',
        instructions: '',
        createdAt: 1,
        kickoff: { text: 'Main greeting', from: null, main: true },
      },
      extra1: {
        id: 'extra1',
        sessionId: 'extra1-cur',
        segments: [{ sessionId: 'extra1-old', endedAt: 10 }],
        name: 'Builder',
        role: 'Engineer',
        instructions: 'Build things.',
        workDir,
        extraDirs: [extraDir],
        capabilities: ['team-guide'],
        dshAccess: { mode: 'restrict', skills: true, deny: ['bash'], allow: [], selected: [] },
        grantRecords: [{ id: 'dsh:tool:web_search', kind: 'tool', source: 'dsh' }],
        createdAt: 2,
        kickoff: { text: 'Old main greeting', from: null, main: true },
      },
      extra2: {
        id: 'extra2',
        sessionId: 'extra2',
        name: 'Writer',
        role: 'Docs',
        instructions: 'Write docs.',
        createdAt: 3,
        kickoff: { text: 'Ordinary greeting', from: null },
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'Core',
        named: true,
        members: ['chief', 'extra1', 'extra2'],
        admin: 'extra1',
        mode: 'admin',
        notice: '',
        createdAt: 4,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }

  const { call, stop, home } = start(legacy)
  t.after(stop)
  const stateRes = await call('state', {})
  assert.equal(stateRes.ok, true, JSON.stringify(stateRes))
  const state = stateRes.value
  assert.deepEqual(state.mainBotIds, ['chief'])
  assert.equal(state.mainBotId, 'chief')

  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal('mainBotId' in saved, false)
  assert.deepEqual(saved.mainBotIds, ['chief'])
  assert.equal(saved.bots.chief.kickoff?.main, true)
  assert.equal(saved.bots.extra1.kickoff, undefined, 'demoted extra main Bot clears main kickoff')
  assert.deepEqual(saved.bots.extra2.kickoff, { text: 'Ordinary greeting', from: null }, 'non-main kickoff is preserved')
  assert.deepEqual(saved.bots.extra1.segments, [{ sessionId: 'extra1-old', endedAt: 10 }])
  assert.equal(saved.bots.extra1.workDir, workDir)
  assert.deepEqual(saved.bots.extra1.extraDirs, [extraDir])
  assert.deepEqual(saved.bots.extra1.capabilities, ['team-guide'])
  assert.deepEqual(saved.bots.extra1.dshAccess, { mode: 'restrict', skills: true, deny: ['bash'], allow: [], selected: [] })
  assert.equal(saved.rooms.r1.admin, 'extra1', 'demoted Bot keeps its group-admin role')
  assert.deepEqual(saved.rooms.r1.members, ['chief', 'extra1', 'extra2'])
})

test('public createBot refuses main/isMain true, setMain refuses all changes, deleteBot refuses Chief, and duplicating Chief makes an ordinary Bot', async (t) => {
  const { rt, call, stop, createdSessions } = start()
  t.after(stop)
  const initRes = await call('state', {})
  assert.equal(initRes.ok, true, JSON.stringify(initRes))
  const initial = initRes.value
  const chiefId = initial.mainBotId
  const sessionsBeforeRefusals = createdSessions.length

  for (const payload of [
    { name: 'RogueA', main: true },
    { name: 'RogueB', isMain: true },
    { name: 'RogueC', main: true, externalAccess: true },
  ]) {
    const res = await call('create-bot', payload)
    assert.equal(res.ok, false, JSON.stringify(payload))
    assert.match(res.error.message, /Only the built-in Chief/)
    await assert.rejects(() => rt.createBot(payload), /Only the built-in Chief/)
  }
  assert.equal(createdSessions.length, sessionsBeforeRefusals, 'refused creates must not open Sessions')
  assert.equal((await call('state', {})).value.bots.length, 1)

  const ordinary = (await call('create-bot', { name: 'Helper', main: false })).value
  assert.equal(ordinary.id !== chiefId, true)

  for (const args of [
    [ordinary.id, true],
    [ordinary.id, false],
    [chiefId, true],
    [chiefId, true, { primary: true }],
    [chiefId, false],
    [ordinary.id, true, { replace: chiefId }],
  ]) {
    await assert.rejects(() => rt.setMain(...args), /single locked Chief/)
  }

  const delRes = await call('delete-bot', { id: chiefId })
  assert.equal(delRes.ok, false)
  assert.match(delRes.error.message, /built-in Chief cannot be deleted/)

  // Editing Chief profile, role, model, effort, instructions, and permission stays allowed.
  const editRes = await call('update-bot', {
    id: chiefId,
    name: 'Captain',
    role: 'Coordinator',
    instructions: 'Coordinate the team.',
    model: 'deepseek/deepseek-v4-flash',
    effort: 'high',
    permission: 'workspace',
  })
  assert.equal(editRes.ok, true, JSON.stringify(editRes))
  const edited = editRes.value
  assert.equal(edited.name, 'Captain')
  assert.equal(edited.role, 'Coordinator')
  assert.equal(edited.instructions, 'Coordinate the team.')
  assert.equal(edited.model, 'deepseek/deepseek-v4-flash')
  assert.equal(edited.effort, 'high')
  assert.equal(edited.permission, 'workspace')

  // Duplicating Chief creates an ordinary Bot with review permission and ordinary default tool scope.
  const copy = (await call('duplicate-bot', { id: chiefId })).value
  const after = (await call('state', {})).value
  assert.notEqual(copy.id, chiefId)
  assert.deepEqual(after.mainBotIds, [chiefId])
  assert.equal(after.mainBotId, chiefId)
  assert.equal(copy.permission, 'review')
  assert.equal(copy.externalAccess, false)
  assert.deepEqual(copy.capabilities, [])
  assert.equal(copy.dshAccess?.mode, 'restrict')
  assert.deepEqual(copy.dshAccess?.deny, [])
})

test('legacy 0-Main archive with an ordinary Bot named Chief bootstraps cleanly without renaming or deleting the ordinary Bot', async (t) => {
  const saved = {
    version: 1,
    mainBotIds: [],
    bots: {
      oldChief: {
        id: 'oldChief',
        sessionId: 'oldChief-s',
        name: 'Chief',
        role: 'Ops',
        instructions: 'Existing ordinary Bot.',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { call, stop } = start(saved)
  t.after(stop)
  const stateRes = await call('state', {})
  assert.equal(stateRes.ok, true, JSON.stringify(stateRes))
  const state = stateRes.value
  assert.equal(state.bots.length, 2)
  assert.ok(state.mainBotId && state.mainBotId !== 'oldChief')
  const existing = state.bots.find(b => b.id === 'oldChief')
  const bootstrapped = state.bots.find(b => b.id === state.mainBotId)
  assert.equal(existing?.name, 'Chief')
  assert.equal(bootstrapped?.name, 'Chief 2')
})
