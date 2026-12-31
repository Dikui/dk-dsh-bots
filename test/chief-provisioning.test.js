import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  effectiveDshAccess,
  evaluateTool,
  inspectBotDshCapabilities,
  teamEnabledCapabilityPool,
} from '../src/host/bot-access-policy.js'
import { botCapabilitySkillDecision } from '../src/host/extension-grants.js'
import { fakeContext } from './fake-ctx.js'

const readDiskState = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))

function makeProvisionWorld(t, { extraState = {}, toolDefs = [], skills = [], mcpPlugin = undefined } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-chief-provision-')))
  const fakeHome = join(base, 'user-home')
  const dshHome = join(fakeHome, '.dsh')
  const botHome = join(base, 'bot-home')
  const userDshHome = join(base, 'user-dsh-home')
  const teamDir = join(botHome, 'workspace')
  const projA = join(fakeHome, 'projects', 'alpha')
  const projB = join(fakeHome, 'projects', 'beta')
  const projGroup = join(fakeHome, 'projects', 'group-app')
  const sshDir = join(fakeHome, '.ssh')
  const awsDir = join(fakeHome, '.aws')
  const gnupgDir = join(fakeHome, '.gnupg')
  const gcloudDir = join(fakeHome, '.config', 'gcloud')
  const kubeDir = join(fakeHome, '.kube')
  const plainFile = join(projA, 'README.md')
  const sshLink = join(projA, 'link-to-ssh')
  const botHomeLink = join(projA, 'link-to-bot-home')

  for (const dir of [
    fakeHome, dshHome, botHome, userDshHome, teamDir,
    projA, projB, projGroup, sshDir, awsDir, gnupgDir, gcloudDir, kubeDir,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(plainFile, 'hello alpha')
  writeFileSync(join(sshDir, 'id_ed25519'), 'PRIVATE')
  symlinkSync(sshDir, sshLink)
  symlinkSync(botHome, botHomeLink)

  const prevEnv = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    DS_BOT_HOME: process.env.DS_BOT_HOME,
    DS_BOT_USER_DSH_HOME: process.env.DS_BOT_USER_DSH_HOME,
  }
  process.env.HOME = fakeHome
  process.env.DSH_HOME = dshHome
  process.env.DS_BOT_HOME = botHome
  process.env.DS_BOT_USER_DSH_HOME = userDshHome

  const seed = {
    version: 1,
    defaultDshToolsSeeded: true,
    globalToolGrantsSeeded: true,
    teamWorkDir: teamDir,
    mainBotIds: ['chief'],
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief',
        name: 'Chief',
        role: 'Coordinator',
        instructions: 'Coordinate the team',
        capabilities: [],
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
        createdAt: 1,
      },
      worker: {
        id: 'worker',
        sessionId: 'worker',
        name: 'Coder',
        role: 'Engineer',
        instructions: 'Build and test',
        capabilities: [],
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:read'] },
        grantRecords: [{ id: 'dsh:tool:read', kind: 'tool', identity: 'dsh:tool:read', grantVersion: 1, approvedAt: 1 }],
        dshAccessRevision: 1,
        createdAt: 2,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Dev',
        named: true,
        sessionId: 'r1',
        members: ['chief', 'worker'],
        admin: 'chief',
        mode: 'admin',
        createdAt: 1,
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    capabilities: { items: {}, disabledNames: [], disabledTools: [], disabledSkills: [], disabledMcpServers: [] },
    prefs: {},
    revision: 1,
    ...extraState,
  }
  writeFileSync(join(botHome, 'state.json'), JSON.stringify(seed))

  const approvalCalls = []
  const agents = new Map()
  const delivered = []
  const mcpRegistered = new Map()
  let sessionSeq = 0

  const makeAgent = (sid, cwd = teamDir) => {
    const calls = []
    const disposers = []
    const regs = new Set()
    mcpRegistered.set(sid, regs)
    const agent = {
      id: sid,
      session: { id: sid, header: { cwd }, requestHeader: () => undefined, deriveMessages: () => [] },
      status: 'idle',
      calls,
      followup: msg => calls.push(['followup', msg]),
      steer: msg => calls.push(['steer', msg]),
      inject: msg => calls.push(['inject', msg]),
      cancel: cause => calls.push(['cancel', cause]),
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(30_000)) },
      inbox: { nextStep: [], steer: [], followup: [] },
      ctx: {
        isolate: fakeContext().isolate,
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        on: () => () => {},
        tools: {
          register(def) {
            regs.add(def.name)
            return () => { regs.delete(def.name) }
          },
          restrict: () => () => {},
        },
        plugin(plugin, config) {
          const p = Promise.resolve().then(() => plugin.apply(this, config))
          return { await: () => p, dispose: () => {} }
        },
      },
    }
    agents.set(sid, agent)
    return agent
  }

  const allToolDefs = [
    { name: 'read', description: 'Read file' },
    { name: 'glob', description: 'Glob files' },
    { name: 'asset_search', description: 'Search assets' },
    { name: 'paused_tool', description: 'Globally paused tool' },
    { name: 'write', description: 'Write file' },
    { name: 'bash', description: 'Run shell' },
    { name: 'browser_click', description: 'Click browser' },
    { name: 'mcp__docs__search', description: 'Search docs' },
    { name: 'mcp__paused__read', description: 'Paused MCP tool' },
    ...toolDefs,
  ]

  const allSkills = [
    { name: 'team-playbook', description: 'Team playbook', invocation: { modelInvocable: true } },
    { name: 'paused-skill', description: 'Paused skill', invocation: { modelInvocable: true } },
    ...skills,
  ]

  const services = {
    tools: {
      getAll: () => allToolDefs,
      registrations: { getAll: () => allToolDefs },
    },
    skills: {
      list: async () => allSkills,
    },
    pluginInventory: {
      list: async () => ({ entries: [] }),
    },
    approval: {
      async request(req) {
        approvalCalls.push(req)
        return 'rejected'
      },
    },
    sandboxPolicy: {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: teamDir }),
    },
    sessionController: {
      create: async (opts) => {
        sessionSeq += 1
        const sessionId = `created-s${sessionSeq}`
        makeAgent(sessionId, opts?.cwd ?? teamDir)
        return { sessionId }
      },
    },
    sessionTitle: {
      rename: async () => {},
    },
    workspaceRegistry: {
      get: () => ({ id: 'ws-team', root: teamDir, mainDirectory: teamDir, directories: [teamDir] }),
      list: () => [{ id: 'ws-team', root: teamDir, mainDirectory: teamDir, directories: [teamDir] }],
      createSession: async (title, opts) => {
        sessionSeq += 1
        const sid = `created-s${sessionSeq}`
        makeAgent(sid, opts?.cwd ?? teamDir)
        return { id: sid, title, header: { cwd: opts?.cwd ?? teamDir } }
      },
      archiveSession: async () => {},
    },
    agents: {
      get: sid => agents.get(sid),
      has: sid => agents.has(sid),
      list: () => [...agents.values()],
      values: () => agents.values(),
      keys: () => agents.keys(),
    },
    ...(mcpPlugin ? {
      loader: {
        import: async () => ({ default: mcpPlugin }),
        unwrapExports: exp => exp.default,
      },
    } : {}),
  }

  const ctx = fakeContext({ services })
  ctx.workspaceRegistry = services.workspaceRegistry
  ctx.sessionController = services.sessionController
  ctx.sessionTitle = services.sessionTitle
  const rt = createRuntime(ctx, { home: botHome, dshHome, github: false, diagnosticsFile: false, isolatedHost: true })
  makeAgent('chief', teamDir)
  makeAgent('worker', teamDir)
  makeAgent('r1', teamDir)
  rt.resolveAgent = async sid => agents.get(sid) ?? makeAgent(sid, teamDir)
  rt.resolveLiveAgent = async sid => agents.get(sid)
  rt.withSessionLease = async (_sid, fn) => fn()
  rt.createManagedSession = async ({ cwd }) => {
    sessionSeq += 1
    const sessionId = `created-s${sessionSeq}`
    makeAgent(sessionId, cwd ?? teamDir)
    return { sessionId }
  }
  rt.catalog = async () => [{ ref: 'test/chat', id: 'chat', provider: 'test', needsKey: false }]
  rt.resolveModel = async ref => ref
  rt.defaultBotModel = async () => 'test/chat'
  const origDeliver = rt.deliver
  rt.deliver = async (msg) => {
    delivered.push(msg)
    return typeof origDeliver === 'function' ? origDeliver(msg) : { ok: true }
  }
  const origMaskReapply = rt.reapplyToolMasks
  let maskRefreshCount = 0
  rt.reapplyToolMasks = () => {
    maskRefreshCount += 1
    origMaskReapply?.()
  }
  let skillRefreshCount = 0
  rt.syncBotSkillsScope = async () => {
    skillRefreshCount += 1
  }

  t.after(async () => {
    await ctx.dispose().catch(() => {})
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })

  const exec = (sid = 'chief', callId = `call-${Math.random().toString(36).slice(2, 8)}`) => ({
    agent: agents.get(sid) ?? makeAgent(sid, teamDir),
    callId,
  })
  const callTool = (name, args, sid = 'chief') => {
    const def = rt.teamTools.find(item => item.name === name)
    assert.ok(def, `tool ${name} must exist`)
    return def.execute(args, exec(sid))
  }
  const pendingCardsOf = ownerId => (rt.state.configProposals?.[ownerId] ?? []).filter(p => p.status === 'pending' || p.status === 'partially_approved')

  return {
    base, fakeHome, dshHome, botHome, userDshHome, teamDir,
    projA, projB, projGroup, sshDir, awsDir, gnupgDir, gcloudDir, kubeDir,
    plainFile, sshLink, botHomeLink,
    ctx, rt, agents, delivered, approvalCalls, mcpRegistered,
    callTool, pendingCardsOf, exec, makeAgent,
    maskRefreshes: () => maskRefreshCount,
    skillRefreshes: () => skillRefreshCount,
  }
}

test('Chief gets default access to Team Enabled Capability Pool (minus Ticket 02 blocked tools) and refuses self-capability cards', async (t) => {
  const env = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: {
          'approved-skill': { name: 'approved-skill', kind: 'skill', content: 'Approved guide', createdAt: 1, updatedAt: 1 },
          'paused-shared': { name: 'paused-shared', kind: 'skill', content: 'Paused guide', createdAt: 1, updatedAt: 1 },
          'approved-stdio': { name: 'approved-stdio', kind: 'mcp', transport: 'stdio', command: 'node', args: ['a.js'], env: {}, approved: true, createdAt: 1, updatedAt: 1 },
          'unapproved-stdio': { name: 'unapproved-stdio', kind: 'mcp', transport: 'stdio', command: 'node', args: ['b.js'], env: {}, approved: false, createdAt: 1, updatedAt: 1 },
        },
        disabledNames: ['paused-shared'],
        disabledTools: ['paused_tool'],
        disabledSkills: ['paused-skill'],
        disabledMcpServers: ['paused'],
      },
    },
  })
  const { rt, callTool } = env
  await rt.load()

  const pool = teamEnabledCapabilityPool(rt, {
    dshSkills: [{ name: 'team-playbook', invocation: { modelInvocable: true } }, { name: 'paused-skill', invocation: { modelInvocable: true } }],
    excludeChiefBlocked: true,
  })
  assert.ok(pool.toolIds.includes('dsh:tool:asset_search'))
  assert.ok(pool.toolIds.includes('dsh:tool:read'))
  assert.ok(!pool.toolIds.includes('dsh:tool:paused_tool'))
  assert.ok(!pool.toolIds.includes('dsh:tool:write'))
  assert.ok(!pool.toolIds.includes('dsh:tool:bash'))
  assert.ok(!pool.toolIds.includes('dsh:tool:browser_click'))
  assert.ok(pool.mcpToolIds.includes('dsh:mcp:docs:mcp__docs__search'))
  assert.ok(!pool.mcpToolIds.includes('dsh:mcp:paused:mcp__paused__read'))
  assert.ok(pool.skillIds.includes('dsh:skill:team-playbook'))
  assert.ok(!pool.skillIds.includes('dsh:skill:paused-skill'))
  assert.ok(pool.sharedNames.includes('approved-skill'))
  assert.ok(pool.sharedNames.includes('approved-stdio'))
  assert.ok(!pool.sharedNames.includes('paused-shared'))
  assert.ok(!pool.sharedNames.includes('unapproved-stdio'))

  const access = effectiveDshAccess(rt, rt.botOf('chief'))
  assert.ok(access.selected.includes('dsh:tool:asset_search'))
  assert.ok(access.selected.includes('dsh:mcp:docs:mcp__docs__search'))
  assert.ok(!access.selected.includes('dsh:tool:paused_tool'))
  assert.ok(!access.selected.includes('dsh:tool:write'))
  assert.ok(!access.selected.includes('dsh:tool:bash'))
  assert.ok(!access.selected.includes('dsh:tool:browser_click'))
  assert.deepEqual(rt.botOf('chief').dshAccess.selected, [], 'computed pool must never mutate saved chief.dshAccess')

  assert.equal(evaluateTool(rt, 'chief', 'asset_search').allow, true)
  assert.equal(evaluateTool(rt, 'chief', 'mcp__docs__search').allow, true)
  assert.equal(evaluateTool(rt, 'chief', 'skill').allow, true)
  assert.equal(evaluateTool(rt, 'chief', 'paused_tool').allow, false)
  assert.equal(evaluateTool(rt, 'chief', 'write').allow, false)
  assert.equal(evaluateTool(rt, 'chief', 'bash').allow, false)
  assert.equal(evaluateTool(rt, 'chief', 'browser_click').allow, false)

  const inspected = await inspectBotDshCapabilities(rt, 'chief')
  assert.ok(inspected.teamEnabledPool.sharedNames.includes('approved-skill'))
  assert.equal(inspected.dshTools.find(item => item.name === 'write')?.blockedReason, 'blocked for Chief coordinator')
  const listed = await callTool('list_capabilities', {}, 'chief')
  assert.match(listed, /approved-skill .*in team-enabled pool/)
  assert.match(listed, /asset_search — enabled/)
  assert.match(listed, /paused_tool — disabled \(disabled by team\)/)
  assert.match(listed, /team-playbook — active/)
  assert.match(listed, /paused-skill — disabled \(Skill is disabled by the team\)/)

  // Self-capability card paths are blocked for Chief with zero pending cards.
  const selfPropose = await callTool('propose_bot_config', {
    reason: 'Need asset search',
    changes: { dshAccess: { selected: ['dsh:tool:asset_search'] } },
  }, 'chief')
  assert.match(selfPropose, /already has default access/i)
  const selfAttach = await callTool('attach_capability', { name: 'approved-skill' }, 'chief')
  assert.match(selfAttach, /already has default access/i)
  const selfUpdate = await callTool('update_bot', { capabilities: ['approved-skill'] }, 'chief')
  assert.match(selfUpdate, /already has default access/i)
  assert.equal(env.pendingCardsOf('chief').length, 0)
  assert.equal(env.approvalCalls.length, 0)
})

test('Chief directly provisions ordinary Bots and groups with valid project dirs and pool capabilities, writing grantRecords and audit logs with zero cards', async (t) => {
  const env = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: {
          'approved-skill': { name: 'approved-skill', kind: 'skill', description: 'Team skill', content: 'Follow steps', createdAt: 1, updatedAt: 1 },
          'approved-http-mcp': { name: 'approved-http-mcp', kind: 'mcp', transport: 'streamable-http', url: 'https://mcp.example/v1', headers: {}, approved: true, createdAt: 1, updatedAt: 1 },
        },
        disabledNames: [],
        disabledTools: [],
        disabledSkills: [],
        disabledMcpServers: [],
      },
    },
  })
  const { rt, callTool, projA, projB, projGroup, botHome } = env
  await rt.load()

  // 1. Direct create_bot with work_dir, extra_dirs, capabilities, dsh_access.
  const createdMsg = await callTool('create_bot', {
    name: 'Researcher',
    role: 'Research',
    instructions: 'Research docs',
    work_dir: projA,
    extra_dirs: [projB],
    capabilities: ['approved-skill'],
    dsh_access: { selected: ['dsh:tool:asset_search', 'dsh:mcp:docs:mcp__docs__search'] },
  }, 'chief')
  assert.match(createdMsg, /^Created Researcher/)
  const researcher = rt.findBot('Researcher')
  assert.ok(researcher)
  assert.equal(researcher.workDir, projA)
  assert.deepEqual(researcher.extraDirs, [projB])
  assert.deepEqual(researcher.capabilities, ['approved-skill'])
  assert.deepEqual(researcher.dshAccess.selected, ['dsh:tool:asset_search', 'dsh:mcp:docs:mcp__docs__search'])
  assert.deepEqual(researcher.grantRecords.map(r => r.id), ['dsh:tool:asset_search', 'dsh:mcp:docs:mcp__docs__search'])
  assert.equal(env.approvalCalls.length, 0)
  assert.equal(env.pendingCardsOf('chief').length, 0)

  // 2. Direct update_bot on existing ordinary Bot.
  const masksBefore = env.maskRefreshes()
  const skillsBefore = env.skillRefreshes()
  const updatedMsg = await callTool('update_bot', {
    bot: 'Coder',
    work_dir: projA,
    extra_dirs: [projB],
    capabilities: ['approved-skill'],
    dsh_access: { selected: ['dsh:tool:asset_search'] },
  }, 'chief')
  assert.match(updatedMsg, /^Updated Coder/)
  const coder = rt.botOf('worker')
  assert.equal(coder.workDir, projA)
  assert.deepEqual(coder.extraDirs, [projB])
  assert.ok(coder.capabilities.includes('approved-skill'))
  assert.ok(coder.dshAccess.selected.includes('dsh:tool:read'))
  assert.ok(coder.dshAccess.selected.includes('dsh:tool:asset_search'))
  assert.ok(coder.grantRecords.some(r => r.id === 'dsh:tool:asset_search' && r.identity === 'dsh:tool:asset_search'))
  assert.ok(env.maskRefreshes() > masksBefore, 'live tool masks must refresh')
  assert.ok(env.skillRefreshes() > skillsBefore, 'live skill scope must refresh')
  assert.equal(botCapabilitySkillDecision(rt, 'worker', 'approved-skill'), true)
  assert.equal(evaluateTool(rt, 'worker', 'asset_search').allow, true)

  // 3. Direct attach_capability and direct propose_bot_config (admitted items only).
  const attachMsg = await callTool('attach_capability', { bot: 'Coder', name: 'approved-http-mcp' }, 'chief')
  assert.match(attachMsg, /directly from the team-enabled pool/i)
  assert.ok(coder.capabilities.includes('approved-http-mcp'))

  const proposeDirectMsg = await callTool('propose_bot_config', {
    bot: 'Coder',
    reason: 'Grant docs MCP search',
    changes: { dshAccess: { selected: ['dsh:tool:read', 'dsh:tool:asset_search', 'dsh:mcp:docs:mcp__docs__search'] } },
  }, 'chief')
  assert.match(proposeDirectMsg, /no approval card required/i)
  assert.ok(coder.dshAccess.selected.includes('dsh:mcp:docs:mcp__docs__search'))

  // 4. Direct create_group and update_group with valid project dirs.
  const groupMsg = await callTool('create_group', {
    name: 'Release',
    members: ['Coder'],
    work_dir: projGroup,
    extra_dirs: [projB],
  }, 'chief')
  assert.match(groupMsg, /^Created group "Release"/)
  const releaseRoom = Object.values(rt.state.rooms).find(r => r.name === 'Release')
  assert.ok(releaseRoom)
  assert.equal(releaseRoom.workDir, projGroup)
  assert.deepEqual(releaseRoom.extraDirs, [projB])

  const groupUpdateMsg = await callTool('update_group', {
    group: 'Dev',
    work_dir: projGroup,
    extra_dirs: [projA],
  }, 'chief')
  assert.match(groupUpdateMsg, /^Updated "Dev"/)
  assert.equal(rt.roomOf('r1').workDir, projGroup)
  assert.deepEqual(rt.roomOf('r1').extraDirs, [projA])

  // Zero pending cards and traceable audit entries persisted to disk.
  assert.equal(env.approvalCalls.length, 0)
  assert.equal(env.pendingCardsOf('chief').length, 0)
  const disk = readDiskState(botHome)
  assert.equal(disk.bots.worker.workDir, projA)
  assert.deepEqual(disk.bots.worker.extraDirs, [projB])
  assert.equal(disk.rooms.r1.workDir, projGroup)
  const audits = (disk.approvalReviews ?? []).filter(entry => entry.reasonCode === 'chief-direct-provision')
  assert.ok(audits.some(a => a.tool === 'create_bot' && a.actorId === 'chief' && a.botId === researcher.id && a.changes.workDir === projA))
  assert.ok(audits.some(a => a.tool === 'update_bot' && a.actorId === 'chief' && a.botId === 'worker' && a.changes.workDir === projA))
  assert.ok(audits.some(a => a.tool === 'attach_capability' && a.actorId === 'chief' && a.botId === 'worker' && a.changes.capabilities.includes('approved-http-mcp')))
  assert.ok(audits.some(a => a.tool === 'propose_bot_config' && a.actorId === 'chief' && a.botId === 'worker'))
  assert.ok(audits.some(a => a.tool === 'create_group' && a.actorId === 'chief' && a.roomId === releaseRoom.id && a.changes.workDir === projGroup))
  assert.ok(audits.some(a => a.tool === 'update_group' && a.actorId === 'chief' && a.roomId === 'r1' && a.changes.workDir === projGroup))
})

test('directory admission guardrails deterministically refuse invalid, root, home, host-data, credential, and symlinked dirs without mutating state', async (t) => {
  const env = makeProvisionWorld(t)
  const { rt, callTool, base, fakeHome, botHome, dshHome, plainFile, sshDir, awsDir, gnupgDir, gcloudDir, kubeDir, sshLink, botHomeLink } = env
  await rt.load()

  const badPaths = [
    join(base, 'does-not-exist'),
    plainFile,
    '/',
    '~',
    fakeHome,
    dirname(fakeHome),
    botHome,
    dshHome,
    sshDir,
    awsDir,
    gnupgDir,
    gcloudDir,
    kubeDir,
    sshLink,
    botHomeLink,
  ]

  const beforeBotCount = Object.keys(rt.state.bots).length
  const beforeDisk = readDiskState(botHome)

  for (const bad of badPaths) {
    const createRes = await callTool('create_bot', {
      name: 'BlockedBot',
      role: 'Test',
      instructions: 'Test',
      work_dir: bad,
    }, 'chief')
    assert.match(createRes, /^Could not create the Bot:/, `create_bot work_dir=${bad}`)

    const updateWorkRes = await callTool('update_bot', { bot: 'Coder', work_dir: bad }, 'chief')
    assert.match(updateWorkRes, /^Could not update the Bot:/, `update_bot work_dir=${bad}`)

    const updateExtraRes = await callTool('update_bot', { bot: 'Coder', extra_dirs: [bad] }, 'chief')
    assert.match(updateExtraRes, /^Could not update the Bot:/, `update_bot extra_dirs=${bad}`)

    const groupRes = await callTool('update_group', { group: 'Dev', work_dir: bad }, 'chief')
    assert.match(groupRes, /^Could not update "Dev":/, `update_group work_dir=${bad}`)

    const proposeRes = await callTool('propose_bot_config', {
      bot: 'Coder',
      reason: 'Try bad dir',
      changes: { workDir: bad },
    }, 'chief')
    assert.match(proposeRes, /^Could not propose config change:/, `propose_bot_config workDir=${bad}`)
  }

  assert.equal(Object.keys(rt.state.bots).length, beforeBotCount)
  assert.equal(rt.botOf('worker').workDir, beforeDisk.bots.worker.workDir)
  assert.equal(rt.botOf('worker').extraDirs, undefined)
  assert.equal(rt.roomOf('r1').workDir, undefined)
  assert.equal(env.approvalCalls.length, 0)
  assert.equal(env.pendingCardsOf('chief').length, 0)
})

test('capability admission ceiling blocks disabled items and keeps unapproved stdio MCP, save_capability MCP, delete_capability, and secrets.grant on manual approval cards', async (t) => {
  const env = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: {
          'paused-shared': { name: 'paused-shared', kind: 'skill', content: 'Paused', createdAt: 1, updatedAt: 1 },
          'unapproved-stdio': { name: 'unapproved-stdio', kind: 'mcp', transport: 'stdio', command: 'node', args: ['s.js'], env: {}, approved: false, createdAt: 1, updatedAt: 1 },
          'tampered-mcp': { name: 'tampered-mcp', kind: 'mcp', transport: 'stdio', command: 'node', args: ['new.js'], env: {}, approved: true, createdAt: 1, updatedAt: 1 },
        },
        disabledNames: ['paused-shared'],
        disabledTools: ['paused_tool'],
        disabledSkills: ['paused-skill'],
        disabledMcpServers: ['paused'],
      },
      bots: {
        chief: {
          id: 'chief',
          sessionId: 'chief',
          name: 'Chief',
          capabilities: [],
          dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
          createdAt: 1,
        },
        worker: {
          id: 'worker',
          sessionId: 'worker',
          name: 'Coder',
          capabilities: ['tampered-mcp'],
          approvedCapabilitySources: { 'tampered-mcp': '0000000000000000000000000000000000000000000000000000000000000000' },
          dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:read'] },
          grantRecords: [{ id: 'dsh:tool:read', kind: 'tool', identity: 'dsh:tool:read', grantVersion: 1, approvedAt: 1 }],
          createdAt: 2,
        },
      },
    },
  })
  const { rt, callTool } = env
  await rt.load()
  rt.secretsView = () => [{ name: 'API_KEY', scope: [] }]
  rt.secretStoreStatus = () => ({ locked: false })

  // Direct provisioning refuses globally disabled tools/skills/MCPs/shared items and unapproved stdio MCPs.
  for (const [label, args] of [
    ['paused_tool', { bot: 'Coder', dsh_access: { selected: ['dsh:tool:paused_tool'] } }],
    ['paused-skill', { bot: 'Coder', dsh_access: { selected: ['dsh:skill:paused-skill'] } }],
    ['paused mcp', { bot: 'Coder', dsh_access: { selected: ['dsh:mcp:paused:mcp__paused__read'] } }],
    ['paused-shared', { bot: 'Coder', capabilities: ['paused-shared'] }],
    ['unapproved-stdio', { bot: 'Coder', capabilities: ['unapproved-stdio'] }],
    ['tampered-mcp', { bot: 'Coder', capabilities: ['tampered-mcp'] }],
  ]) {
    const res = await callTool('update_bot', args, 'chief')
    assert.match(res, /^Could not update the Bot:/, label)
  }
  assert.deepEqual(rt.botOf('worker').capabilities, ['tampered-mcp'])
  assert.deepEqual(rt.botOf('worker').dshAccess.selected, ['dsh:tool:read'])

  // propose_bot_config with disabled tool does NOT bypass and mutates nothing.
  const disabledPropose = await callTool('propose_bot_config', {
    bot: 'Coder',
    reason: 'Enable paused tool',
    changes: { dshAccess: { selected: ['dsh:tool:read', 'dsh:tool:paused_tool'] } },
  }, 'chief')
  assert.match(disabledPropose, /disabled|denied/i)
  assert.deepEqual(rt.botOf('worker').dshAccess.selected, ['dsh:tool:read'])

  // attach_capability for unapproved local stdio MCP stays on a manual approval card.
  const attachUnapproved = await callTool('attach_capability', { bot: 'Coder', name: 'unapproved-stdio' }, 'chief')
  assert.match(attachUnapproved, /awaiting user approval/i)
  assert.equal(env.pendingCardsOf('chief').length, 1)
  assert.equal(rt.botOf('worker').capabilities.includes('unapproved-stdio'), false)

  // save_capability with MCP fields stays on a manual approval card.
  const saveMcp = await callTool('save_capability', {
    name: 'new-mcp',
    kind: 'mcp',
    transport: 'stdio',
    command: 'node',
    args: ['srv.js'],
    attach: true,
    bot: 'Coder',
  }, 'chief')
  assert.match(saveMcp, /awaiting user approval/i)
  assert.equal(rt.state.capabilities.items['new-mcp'], undefined)

  // secrets.grant stays on a manual approval card (even when combined with workDir).
  const secretGrant = await callTool('propose_bot_config', {
    bot: 'Coder',
    reason: 'Need API key',
    changes: { workDir: env.projA, secrets: { grant: ['API_KEY'] } },
  }, 'chief')
  assert.match(secretGrant, /awaiting user approval/i)
  assert.equal(rt.botOf('worker').workDir, undefined)

  // permission preset changes stay on a manual approval card.
  const permPropose = await callTool('propose_bot_config', {
    bot: 'Coder',
    reason: 'Need full access',
    changes: { permission: 'workspace-write' },
  }, 'chief')
  assert.match(permPropose, /awaiting user approval|not available/i)

  // delete_capability stays on mandatory local approval card (localHumanOnly).
  const delPromise = callTool('delete_capability', { name: 'unapproved-stdio' }, 'chief')
  let delCard
  const deadline = Date.now() + 3000
  while (Date.now() < deadline && !delCard) {
    delCard = rt.approvalsView().find(card => card.toolName === 'delete_capability' || card.tool === 'delete_capability')
    if (!delCard) await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(delCard, 'expected mandatory local approval card for delete_capability')
  assert.equal(rt.isLocalOnlyApproval(delCard.id), true)
  await rt.answerApproval(delCard.id, 'reject')
  const delRes = await delPromise
  assert.match(delRes, /rejected/i)
  assert.ok(rt.state.capabilities.items['unapproved-stdio'])
})

test('ordinary Bots and external sessions cannot exercise Chief direct-provisioning privileges', async (t) => {
  const env = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: { 'approved-skill': { name: 'approved-skill', kind: 'skill', content: 'Guide', createdAt: 1, updatedAt: 1 } },
        disabledNames: [],
        disabledTools: [],
        disabledSkills: [],
        disabledMcpServers: [],
      },
    },
  })
  const { rt, callTool, projA, makeAgent } = env
  await rt.load()

  assert.match(await callTool('create_bot', { name: 'Rogue', role: 'X', instructions: 'X', work_dir: projA }, 'worker'), /Only the Main Bot/)
  assert.match(await callTool('update_bot', { bot: 'Chief', work_dir: projA }, 'worker'), /Only a Main Bot/)
  assert.match(await callTool('update_bot', { work_dir: projA }, 'worker'), /propose_bot_config/)
  assert.match(await callTool('update_bot', { capabilities: ['approved-skill'] }, 'worker'), /propose_bot_config|attach_capability/)
  assert.match(await callTool('update_group', { group: 'Dev', work_dir: projA }, 'worker'), /Only a Main Bot/)

  // Even if an external session maps to the Chief botId synthetically, it MUST NOT inherit Chief direct-provisioning privileges.
  const extSid = 'ext-synthetic-chief'
  makeAgent(extSid, env.teamDir)
  rt.externalOwners.set(extSid, { botId: 'chief', role: 'root', threadId: 't1', rootWorkId: 'w-ext', sessionEpoch: 1 })
  const extCreate = await callTool('create_bot', { name: 'FromExt', role: 'X', instructions: 'X', work_dir: projA }, extSid)
  assert.match(extCreate, /Only the Main Bot/)
  const extUpdate = await callTool('update_bot', { bot: 'Coder', work_dir: projA }, extSid)
  assert.match(extUpdate, /Only a Main Bot/)
  assert.equal(rt.botOf('worker').workDir, undefined)
})

test('end-to-end mid-task supplementation: ask_back -> Chief update_bot (zero card) -> answer_work resumes with live folder/capability access', async (t) => {
  const env = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: {
          'approved-skill': { name: 'approved-skill', kind: 'skill', description: 'Mid-task skill', content: 'Use the helper', createdAt: 1, updatedAt: 1 },
        },
        disabledNames: [],
        disabledTools: [],
        disabledSkills: [],
        disabledMcpServers: [],
      },
    },
  })
  const { rt, callTool, projB, ctx } = env
  await rt.load()

  // Start a delegated work #W1 from Chief -> Coder.
  const delegated = await callTool('delegate_work', { to: 'Coder', goal: 'Inspect projB using asset_search and approved-skill.' }, 'chief')
  assert.match(delegated, /#W\d+/)
  const openWork = Object.values(rt.state.works ?? {}).find(w => w.from === 'chief' && w.to === 'worker')
    ?? [...(rt.coordDb?.listWorks?.() ?? [])].find(w => w.from === 'chief' && w.to === 'worker')
  const workRef = openWork?.ref ?? (/W\d+/.exec(delegated)?.[0])
  assert.ok(workRef, `expected open work ref from: ${delegated}`)

  // Before supplementation: Coder lacks projB, asset_search, and approved-skill.
  assert.deepEqual(rt.extraDirsOfSession('worker'), [])
  assert.equal(evaluateTool(rt, 'worker', 'asset_search').allow, false)
  assert.notEqual(botCapabilitySkillDecision(rt, 'worker', 'approved-skill'), true)

  // Step 1: Coder calls ask_back describing the gap.
  const askRes = await callTool('ask_back', {
    work_id: workRef,
    question: `Need extra_dir ${projB}, dsh:tool:asset_search, and approved-skill to continue.`,
  }, 'worker')
  assert.match(askRes, /Sent your question/)

  // Step 2: Chief validates relevance and directly supplements Coder with zero approval card.
  const patchRes = await callTool('update_bot', {
    bot: 'Coder',
    extra_dirs: [projB],
    capabilities: ['approved-skill'],
    dsh_access: { selected: ['dsh:tool:asset_search'] },
  }, 'chief')
  assert.match(patchRes, /^Updated Coder/)
  assert.equal(env.approvalCalls.length, 0)
  assert.equal(env.pendingCardsOf('chief').length, 0)

  // Step 3: Chief answers the work to resume Coder in the same work context.
  const answerRes = await callTool('answer_work', {
    work_id: workRef,
    answer: `Granted ${projB}, asset_search, and approved-skill. Continue now.`,
  }, 'chief')
  assert.match(answerRes, /Answered|Sent|resumed/i)

  // Live session immediately sees newly granted extra dir, prompt section, tool, and capability skill.
  assert.deepEqual(rt.extraDirsOfSession('worker'), [projB])
  const extraSection = ctx.systemPrompt.sections?.get?.('bot-extra-folders')
    ?? [...(ctx.sections?.values?.() ?? [])].find(s => s?.name === 'bot-extra-folders')
  if (extraSection) {
    assert.match(extraSection.text({ agent: { id: 'worker' } }), new RegExp(projB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  assert.equal(evaluateTool(rt, 'worker', 'asset_search').allow, true)
  assert.equal(botCapabilitySkillDecision(rt, 'worker', 'approved-skill'), true)
  assert.ok(rt.botOf('worker').grantRecords.some(r => r.id === 'dsh:tool:asset_search'))
  assert.ok((rt.state.approvalReviews ?? []).some(entry => entry.actor === 'chief' && entry.botId === 'worker' && entry.reasonCode === 'chief-direct-provision'))
  assert.equal(env.approvalCalls.length, 0)
})

test('gpt63 regressions: pack create/pool filtering, atomic update_bot preflight, DM concurrent revision guard, DM timeout fallback, and missing skills.list fail-closed', async (t) => {
  // 1. Packs expand in create_bot; packs with disabled members are excluded from pool & list_capabilities.
  const packEnv = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: {
          'skill-ok': { name: 'skill-ok', kind: 'skill', description: 'OK', content: 'Use OK.' },
          'skill-off': { name: 'skill-off', kind: 'skill', description: 'Off', content: 'Off.', disabled: true },
        },
        disabledNames: [],
        disabledTools: [],
        disabledSkills: [],
        disabledMcpServers: [],
      },
    },
  })
  await packEnv.rt.load()
  packEnv.rt.state.capabilities.items['good-pack'] = { name: 'good-pack', kind: 'pack', description: 'Good', capabilities: ['skill-ok'] }
  packEnv.rt.state.capabilities.items['bad-pack'] = { name: 'bad-pack', kind: 'pack', description: 'Bad', capabilities: ['skill-ok', 'skill-off'] }
  const pool = teamEnabledCapabilityPool(packEnv.rt)
  assert.ok(pool.sharedNames.includes('good-pack'))
  assert.ok(!pool.sharedNames.includes('bad-pack'))
  const listed = await packEnv.callTool('list_capabilities', {}, 'chief')
  assert.match(listed, /good-pack.*in team-enabled pool/)
  assert.doesNotMatch(listed, /bad-pack.*in team-enabled pool/)
  const createdPackBot = await packEnv.callTool('create_bot', {
    name: 'PackBot',
    role: 'Helper',
    instructions: 'Run tasks.',
    capabilities: ['good-pack'],
  }, 'chief')
  assert.match(createdPackBot, /^Created PackBot/)
  assert.deepEqual(packEnv.rt.findBot('PackBot')?.capabilities, ['skill-ok'])

  // 2. Atomic update_bot preflight: tampered MCP hash leaves workDir untouched.
  const atomicEnv = makeProvisionWorld(t, {
    extraState: {
      capabilities: {
        items: {
          'tampered-mcp': { name: 'tampered-mcp', kind: 'mcp', transport: 'stdio', command: 'node', args: ['new.js'], env: {}, approved: true, createdAt: 1, updatedAt: 1 },
        },
        disabledNames: [],
        disabledTools: [],
        disabledSkills: [],
        disabledMcpServers: [],
      },
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', createdAt: 1 },
        worker: {
          id: 'worker',
          sessionId: 'worker',
          name: 'Coder',
          workDir: undefined,
          capabilities: ['tampered-mcp'],
          approvedCapabilitySources: { 'tampered-mcp': '0000000000000000000000000000000000000000000000000000000000000000' },
          createdAt: 2,
        },
      },
    },
  })
  await atomicEnv.rt.load()
  const beforeWorkDir = atomicEnv.rt.botOf('worker').workDir
  const failUpdate = await atomicEnv.callTool('update_bot', {
    bot: 'Coder',
    work_dir: atomicEnv.projB,
    capabilities: ['tampered-mcp'],
  }, 'chief')
  assert.match(failUpdate, /^Could not update the Bot:/)
  assert.equal(atomicEnv.rt.botOf('worker').workDir, beforeWorkDir, 'failed capability preflight must not mutate workDir')

  // 3. Missing skills.list refuses card-free dsh:skill:* direct provisioning.
  const noSkillsEnv = makeProvisionWorld(t)
  await noSkillsEnv.rt.load()
  delete noSkillsEnv.ctx.skills
  const missingSkillRes = await noSkillsEnv.callTool('update_bot', {
    bot: 'Coder',
    dsh_access: { selected: ['dsh:skill:phantom-skill'] },
  }, 'chief')
  assert.match(missingSkillRes, /^Could not update the Bot:/)

  // 4. Concurrent dshAccess revision change during Chief DM scope review falls back instead of overwriting user edit.
  const raceEnv = makeProvisionWorld(t, {
    toolDefs: [{ name: 'read', description: 'Read' }, { name: 'tool_b', description: 'Tool B' }, { name: 'tool_c', description: 'Tool C' }],
    extraState: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', model: 'mock/chief', createdAt: 1 },
        worker: {
          id: 'worker',
          sessionId: 'worker',
          name: 'Coder',
          permission: 'review',
          dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:read'] },
          dshAccessRevision: 1,
          grantRecords: [{ id: 'dsh:tool:read', kind: 'tool', identity: 'dsh:tool:read', grantVersion: 1, approvedAt: 1 }],
          createdAt: 2,
        },
      },
    },
  })
  await raceEnv.rt.load()
  raceEnv.rt.eventsBackwards = async function* () {
    yield { type: 'user/message', seq: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Allow tool_b' }] } }
  }
  raceEnv.ctx.llm = {
    resolveModelInfo: async () => {
      // Simulate user concurrently granting tool_c in Settings while review awaits.
      const w = raceEnv.rt.botOf('worker')
      w.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:read', 'dsh:tool:tool_c'] }
      w.dshAccessRevision = 2
      return { defaultMaxTokens: 1024 }
    },
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ risk_level: 'low', user_authorization: { level: 'high', evidence: ['u1'] }, outcome: 'allow', rationale: 'Authorized.' }) }
      yield { type: 'finish', finish: { kind: 'stop' } }
    },
  }
  const raceRes = await raceEnv.callTool('propose_bot_config', {
    bot: 'Coder',
    reason: 'Need tool_b',
    changes: { dshAccess: { selected: ['dsh:tool:read', 'dsh:tool:tool_b'] } },
  }, 'worker')
  assert.doesNotMatch(raceRes, /Chief verified your authorization/)
  assert.deepEqual(raceEnv.rt.botOf('worker').dshAccess.selected, ['dsh:tool:read', 'dsh:tool:tool_c'])

  // 5. Hung resolveModelInfo times out via mocked timer and falls back cleanly.
  const timeoutEnv = makeProvisionWorld(t, {
    toolDefs: [{ name: 'read', description: 'Read' }, { name: 'tool_b', description: 'Tool B' }],
    extraState: {
      bots: {
        chief: { id: 'chief', sessionId: 'chief', name: 'Chief', model: 'mock/chief', createdAt: 1 },
        worker: {
          id: 'worker',
          sessionId: 'worker',
          name: 'Coder',
          permission: 'review',
          dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:read'] },
          dshAccessRevision: 1,
          createdAt: 2,
        },
      },
    },
  })
  await timeoutEnv.rt.load()
  timeoutEnv.rt.eventsBackwards = async function* () {
    yield { type: 'user/message', seq: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Allow tool_b' }] } }
  }
  timeoutEnv.ctx.llm = {
    resolveModelInfo: () => new Promise(() => {}),
    stream: async function* () {},
  }
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, ms === 30_000 ? 50 : ms, ...rest)
  const t0 = Date.now()
  let timeoutRes
  try {
    timeoutRes = await timeoutEnv.callTool('propose_bot_config', {
      bot: 'Coder',
      reason: 'Need tool_b',
      changes: { dshAccess: { selected: ['dsh:tool:read', 'dsh:tool:tool_b'] } },
    }, 'worker')
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
  assert.ok(Date.now() - t0 < 2000, 'DM scope review must time out instead of hanging')
  assert.doesNotMatch(timeoutRes, /Chief verified your authorization/)
})
