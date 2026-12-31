import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { ROUTE, TEAM_TOOLS, INSTANT_WORK_TOOLS, USER_UI_TOOLS, TASK_HIDDEN_TEAM_TOOLS } from '../src/host/constants.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTools, buildConfigRiskNote, computeSecretScopeUpdates, publicConfigProposal, validateConfigProposalDshAccess, validateConfigProposalSecrets } from '../src/host/tools.js'
import { publicProposalsView } from '../src/host/grant-approvals.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installRoster } from '../src/host/roster.js'
import { install as installFolders } from '../src/host/folders.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installSecrets } from '../src/host/secrets.js'
import { install as installPermissions } from '../src/host/permissions.js'
import { install as installThreads } from '../src/host/threads.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { isContextOnlySource, isSilentBotSource } from '../src/host/context-messages.js'
import { evaluateTool } from '../src/host/bot-access-policy.js'
import { fakeContext } from './fake-ctx.js'

function makeHarness(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dk-config-proposal-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const teamDir = join(root, 'team')
  const altDir = join(root, 'alt')
  const extraDir = join(root, 'extra')
  for (const dir of [home, teamDir, altDir, extraDir]) mkdirSync(dir, { recursive: true })
  const realAlt = realpathSync(altDir)
  const realExtra = realpathSync(extraDir)

  const initialState = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 'm1',
        name: 'Chief',
        role: 'Chief of Staff',
        instructions: 'Run the team',
        permission: 'workspace-write',
        dshAccess: { mode: 'restrict', skills: false, deny: ['bash'], allow: [] },
        createdAt: 1,
      },
      b1: {
        id: 'b1',
        sessionId: 'b1',
        name: 'Worker',
        role: 'Engineer',
        instructions: 'Build things',
        permission: 'read-only',
        dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [] },
        createdAt: 2,
      },
    },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    works: {},
    closedWorks: {},
    pairLoops: {},
    workSeq: 0,
    requests: {},
    questions: {},
    views: {},
    resolvedViews: {},
    closedCards: {},
    closedCardSeqs: {},
    configProposals: opts.configProposals ?? {},
    prefs: {},
    switching: {},
    contextParts: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(initialState), 'utf8')

  const calls = {
    permissionPrepared: [],
    permissionApplied: [],
    reapplyToolMasks: 0,
    epochsBumped: [],
    followFolder: [],
    secretUpdates: [],
    deliveries: [],
    yields: [],
    routes: {},
  }

  const secrets = new Map([
    ['GITHUB_TOKEN', { name: 'GITHUB_TOKEN', purpose: 'CI', scope: ['m1'], createdAt: 1, updatedAt: 1 }],
    ['SHARED_KEY', { name: 'SHARED_KEY', purpose: 'Shared', scope: 'all', createdAt: 1, updatedAt: 1 }],
  ])

  const sessions = new Map([
    ['m1', { id: 'm1', header: { cwd: teamDir } }],
    ['b1', { id: 'b1', header: { cwd: teamDir } }],
  ])

  const presets = {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  }

  const ctx = fakeContext({
    services: {
      channel: {
        register: () => () => {},
      },
      permissionPresets: {
        catalog: () => ({
          options: Object.keys(presets).map(value => ({ value, name: value })),
          defaultPreset: 'workspace-write',
        }),
        resolve: name => {
          if (!presets[name]) throw new Error(`Unknown preset ${name}`)
          return presets[name]
        },
        set: (session, name) => {
          calls.permissionApplied.push({ sessionId: session.id, name })
        },
      },
    },
  })
  ctx.connection = {
    fetch: {
      register(def) {
        calls.routes[def.path] = def
        return () => {}
      },
    },
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.systemPrompt = { section: () => () => {} }

  const rt = {
    ctx,
    home,
    dshHome: join(root, 'dsh-home'),
    statePath: join(home, 'state.json'),
    teamTools: [],
    defaults: { mainName: 'Chief', mainRole: 'Chief of Staff' },
    warn: () => {},
    info: () => {},
    readOnly: () => opts.readOnly ?? undefined,
    teamFolder: () => teamDir,
    defaultTeamFolder: () => teamDir,
    resolveAgent: async id => ({ id, session: sessions.get(id) ?? { id, header: { cwd: teamDir } } }),
    contextRuntime: {
      bumpEpoch: (sessionId, reason) => calls.epochsBumped.push({ sessionId, reason }),
    },
    reapplyToolMasks: () => { calls.reapplyToolMasks += 1 },
    followFolder: payload => { calls.followFolder.push(payload) },
    prepareBotPermission: async (bot, wanted) => {
      if (!presets[wanted]) throw new Error(`Unknown preset ${wanted}`)
      calls.permissionPrepared.push({ botId: bot.id, wanted })
      return {
        refresh: async () => {},
        apply: () => {
          bot.permission = wanted
          calls.permissionApplied.push({ botId: bot.id, wanted })
          return Promise.resolve()
        },
        dispose: () => {},
      }
    },
    permissionCatalog: () => ({
      options: Object.keys(presets).map(value => ({ value, name: value })),
      defaultPreset: 'workspace-write',
    }),
    secretsView: () => [...secrets.values()].map(s => ({ ...s })),
    secretStoreStatus: () => ({ mode: 'plain', locked: opts.secretsLocked === true, source: 'file' }),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-update') {
        calls.secretUpdates.push(structuredClone(body))
        const existing = secrets.get(body.name)
        if (!existing) throw new Error('No such key')
        existing.scope = body.scope
        return { ...existing }
      }
      throw new Error(`Unexpected secret endpoint: ${endpoint}`)
    },
    applySecretScopeChanges: async (botId, { grant = [], revoke = [] } = {}) => {
      if (opts.onApplySecrets) await opts.onApplySecrets({ botId, grant, revoke, secrets })
      const allBotIds = Object.keys(rt.state.bots ?? {})
      const previousScopes = {}
      const appliedChanges = []
      const updates = []
      for (const name of [...grant, ...revoke]) {
        const existing = secrets.get(name)
        if (!existing) throw new Error(`Secret key ${name} is no longer available.`)
        const prevScope = existing.scope === 'all' ? 'all' : [...existing.scope]
        const isGrant = grant.includes(name)
        let nextScope
        if (isGrant) {
          if (existing.scope === 'all') continue
          if (existing.scope.includes(botId)) continue
          nextScope = [...new Set([...existing.scope, botId])]
        } else {
          if (existing.scope === 'all') nextScope = allBotIds.filter(id => id !== botId)
          else {
            if (!existing.scope.includes(botId)) continue
            nextScope = existing.scope.filter(id => id !== botId)
          }
        }
        previousScopes[name] = prevScope
        appliedChanges.push({ name, action: isGrant ? 'grant' : 'revoke' })
        updates.push({ name, scope: nextScope })
      }
      for (const { name, scope } of updates) {
        calls.secretUpdates.push({ name, scope: Array.isArray(scope) ? [...scope] : scope })
        secrets.get(name).scope = scope
      }
      return { previousScopes, appliedChanges, tombstoneAdditions: [] }
    },
    revertSecretScopeChanges: async (botId, appliedChanges = []) => {
      for (const { name, action } of appliedChanges) {
        const existing = secrets.get(name)
        if (!existing || existing.scope === 'all' || !Array.isArray(existing.scope)) continue
        if (action === 'grant') {
          existing.scope = existing.scope.filter(id => id !== botId)
        } else if (action === 'revoke' && !existing.scope.includes(botId)) {
          existing.scope = [...existing.scope, botId]
        }
      }
      return true
    },
    restoreSecretScopes: async (previousScopes) => {
      for (const [name, prevScope] of Object.entries(previousScopes ?? {})) {
        const existing = secrets.get(name)
        if (!existing) continue
        existing.scope = prevScope === 'all' ? 'all' : [...prevScope]
      }
      return true
    },
    deliver: async payload => { calls.deliveries.push(payload) },
    yieldToolTurn: (exec, reason) => { calls.yields.push({ callId: exec.callId, reason }) },
    cachedCatalog: () => [],
    cachedDefault: () => null,
    defaultRef: () => null,
    capabilityLibraryView: () => [],
    capabilityStatusesView: () => ({}),
    activityView: () => ({}),
    workView: () => ({}),
    roomWorkView: () => ({}),
    approvalsView: () => [],
    hiddenBuiltinTools: () => new Set(),
    hiddenSessionTools: undefined,
    isBotSession: id => id === 'm1' || id === 'b1',
    isFolder: async () => true,
    real: async p => realpathSync(p),
    realBeyond: async p => p,
    guarded: async () => false,
    inData: async () => false,
    resolveModel: async ref => ref,
    resolveEffort: async (_m, e) => e,
    applyModel: async () => {},
    followEngine: async () => {},
    sessionModelScope: async (_s, scope) => scope,
    hasBotCapabilityTool: () => false,
    chatOwners: new Map([['m1', 'm1'], ['b1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    memoryEnabled: false,
    isolatedHost: true,
    config: {},
  }
  mkdirSync(rt.dshHome, { recursive: true })

  installStore(rt)
  installFolders(rt)
  installExtraFolders(rt)
  installRoster(rt)
  installTools(rt)
  const origReapplyToolMasks = rt.reapplyToolMasks
  rt.reapplyToolMasks = (...args) => {
    calls.reapplyToolMasks += 1
    return origReapplyToolMasks?.(...args)
  }
  installChannel(rt)

  const proposeTool = rt.teamTools.find(tool => tool.name === 'propose_bot_config')
  assert.ok(proposeTool, 'propose_bot_config must be registered on rt.teamTools')

  const execTool = async (args, { sessionId = 'b1', callId = 'call-1' } = {}) => {
    const res = await proposeTool.execute(args, { agent: { id: sessionId }, callId })
    return String(res)
  }

  const callChannel = async (endpoint, payload = {}) => {
    const route = calls.routes[ROUTE]
    assert.ok(route, `channel route ${ROUTE} must be registered`)
    const req = {
      method: 'POST',
      url: `http://127.0.0.1${ROUTE}`,
      headers: new Map([['origin', 'http://127.0.0.1']]),
      text: async () => JSON.stringify({ endpoint, payload }),
      json: async () => ({ endpoint, payload }),
    }
    const res = await route.fetch(req)
    return typeof res?.json === 'function' ? res.json() : res
  }

  return { rt, root, home, teamDir, altDir: realAlt, extraDir: realExtra, secrets, calls, execTool, callChannel }
}

test('propose_bot_config is exposed to both Normal and Main Bots and hidden only in tasks/scripts', async (t) => {
  const { rt } = makeHarness(t)
  await rt.load()
  assert.ok(TEAM_TOOLS.includes('propose_bot_config'))
  assert.ok(INSTANT_WORK_TOOLS.has('propose_bot_config'))
  assert.ok(USER_UI_TOOLS.has('propose_bot_config'))
  assert.equal(TASK_HIDDEN_TEAM_TOOLS.includes('propose_bot_config'), false)
  assert.equal(rt.hiddenTeamToolsFor('b1').has('propose_bot_config'), false)
  assert.equal(rt.hiddenTeamToolsFor('m1').has('propose_bot_config'), false)
})

test('both Normal and Main Bots create pending proposals with structured diffs and NEVER mutate config silently', async (t) => {
  const { rt, altDir, extraDir, secrets, calls, execTool } = makeHarness(t)
  await rt.load()

  // Normal Bot proposes self config change (without legacy dshAccess inheritance).
  const normalReply = await execTool({
    reason: 'Need workspace write and GitHub token for CI fixes',
    changes: {
      permission: 'workspace-write',
      workDir: altDir,
      extraDirs: [extraDir],
      secrets: { grant: ['GITHUB_TOKEN'], revoke: ['SHARED_KEY'] },
    },
  }, { sessionId: 'b1', callId: 'c-normal' })
  assert.match(normalReply, /awaiting user approval/i)
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(rt.botOf('b1').workDir, undefined)
  assert.equal(rt.botOf('b1').extraDirs, undefined)
  assert.deepEqual(rt.botOf('b1').dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.deepEqual(secrets.get('GITHUB_TOKEN').scope, ['m1'])
  assert.equal(secrets.get('SHARED_KEY').scope, 'all')

  const normalProposal = rt.state.configProposals.b1[0]
  assert.equal(normalProposal.status, 'pending')
  assert.equal(normalProposal.botId, 'b1')
  assert.equal(normalProposal.requestedBy, 'b1')
  assert.equal(normalProposal.sessionId, 'b1')
  assert.equal(normalProposal.callId, 'c-normal')
  assert.ok(normalProposal.createdAt > 0)
  assert.ok(normalProposal.riskNote.length > 0)
  assert.deepEqual(normalProposal.changes.map(c => c.key), ['permission', 'workDir', 'extraDirs', 'secrets'])
  assert.equal(normalProposal.changes[0].before, 'read-only')
  assert.equal(normalProposal.changes[0].after, 'workspace-write')
  assert.equal(normalProposal.changes[1].before, null)
  assert.equal(normalProposal.changes[1].after, altDir)
  assert.deepEqual(normalProposal.changes[2].before, [])
  assert.deepEqual(normalProposal.changes[2].after, [extraDir])
  assert.deepEqual(normalProposal.changes[3].before, { GITHUB_TOKEN: 'denied', SHARED_KEY: 'allowed' })
  assert.deepEqual(normalProposal.changes[3].after, { GITHUB_TOKEN: 'allowed', SHARED_KEY: 'denied' })
  assert.equal(calls.yields.at(-1)?.reason, 'waiting_config_approval')

  // Legacy inherit dshAccess proposals are rejected cleanly.
  const rejectedInherit = await execTool({
    reason: 'Request legacy inherit mode',
    changes: { dshAccess: { mode: 'inherit', skills: true, deny: ['bash'], allow: ['mcp:github'] } },
  }, { sessionId: 'b1', callId: 'c-inherit' })
  assert.match(rejectedInherit, /explicit permissions/i)

  // Main Bot ALSO cannot bypass confirmation — even for itself or another Bot.
  const mainReply = await execTool({
    bot: 'b1',
    reason: 'Upgrade worker to full access',
    changes: { permission: 'danger-full-access' },
  }, { sessionId: 'm1', callId: 'c-main' })
  assert.match(mainReply, /awaiting user approval/i)
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(rt.state.configProposals.m1[0].status, 'pending')
  assert.equal(rt.state.configProposals.m1[0].botId, 'b1')
  assert.equal(rt.state.configProposals.m1[0].requestedBy, 'm1')
  assert.match(rt.state.configProposals.m1[0].riskNote, /broader sandbox|automatic approval/i)

  const mainSelfReply = await execTool({
    reason: 'Enable skills on Main Bot',
    changes: { dshAccess: { mode: 'inherit', skills: true } },
  }, { sessionId: 'm1', callId: 'c-main-self' })
  assert.match(mainSelfReply, /already has default access|self-capability/i)
  assert.deepEqual(rt.botOf('m1').dshAccess, { mode: 'restrict', skills: true, deny: ['bash'], allow: [], selected: [] })

  // Normal Bot cannot propose changes for another Bot.
  const crossBot = await execTool({
    bot: 'm1',
    reason: 'Try to edit Main Bot',
    changes: { permission: 'read-only' },
  }, { sessionId: 'b1', callId: 'c-cross' })
  assert.match(crossBot, /Only a Main Bot/)
  assert.equal(rt.state.configProposals.b1.length, 1)
})

test('invalid keys, empty changes, bad values, and unknown secrets are rejected cleanly', async (t) => {
  const { rt, execTool } = makeHarness(t)
  await rt.load()

  for (const [args, pattern] of [
    [{ reason: 'x', approved: true, changes: { permission: 'workspace-write' } }, /unexpected arguments|not a declared property/i],
    [{ reason: 'x', autoApprove: true, changes: { permission: 'workspace-write' } }, /unexpected arguments|not a declared property/i],
    [{ reason: 'x', changes: { main: true } }, /not a declared property|unsupported config keys/i],
    [{ reason: 'x', changes: { isMain: true, name: 'Hacked' } }, /not a declared property|unsupported config keys/i],
    [{ reason: 'x', changes: { autoApprove: true } }, /not a declared property|unsupported config keys/i],
    [{ reason: 'x', changes: {} }, /at least one/i],
    [{ reason: '   ', changes: { permission: 'workspace-write' } }, /reason/i],
    [{ reason: 'x', changes: { permission: 'auto' } }, /Auto review/i],
    [{ reason: 'x', changes: { permission: 'bogus-preset' } }, /Unknown permission preset/i],
    [{ reason: 'x', changes: { extraDirs: '/not/an/array' } }, /array|expected.*array/i],
    [{ reason: 'x', changes: { dshAccess: { mode: 'yolo' } } }, /inherit|restrict|enum/i],
    [{ reason: 'x', changes: { dshAccess: { mode: 'inherit', extra: 1 } } }, /not a declared property|Unsupported dshAccess keys/i],
    [{ reason: 'x', changes: { dshAccess: { skills: 'false' } } }, /boolean/i],
    [{ reason: 'x', changes: { dshAccess: { deny: 'bash' } } }, /array/i],
    [{ reason: 'x', changes: { dshAccess: { deny: [123] } } }, /string/i],
    [{ reason: 'x', changes: { dshAccess: { allow: [null] } } }, /string/i],
    [{ reason: 'x', changes: { secrets: { grant: ['DOES_NOT_EXIST'] } } }, /Unknown secret key/i],
    [{ reason: 'x', changes: { secrets: { grant: ['GITHUB_TOKEN'], revoke: ['GITHUB_TOKEN'] } } }, /both grant and revoke/i],
  ]) {
    let out
    try {
      out = await execTool(args, { sessionId: 'b1', callId: 'bad' })
    } catch (error) {
      out = String(error?.message ?? error)
    }
    assert.match(out, pattern, `expected ${JSON.stringify(args)} to match ${pattern}, got: ${out}`)
  }
  assert.deepEqual(rt.state.configProposals, {})
  assert.equal(rt.botOf('b1').permission, 'read-only')
})

test('approving persists changes, refreshes masks/epochs/folder/secrets, and repeated answers are idempotent', async (t) => {
  const { rt, home, altDir, extraDir, secrets, calls, execTool, callChannel } = makeHarness(t)
  await rt.load()

  // Mixed dshAccess + config field calls are refused so propose_bot_config never mints
  // an unapprovable legacy dshAccess card.
  const mixedReply = await execTool({
    reason: 'Grant workspace and secrets',
    changes: {
      permission: 'workspace-write',
      workDir: altDir,
      extraDirs: [extraDir],
      dshAccess: { mode: 'inherit', skills: true, deny: [], allow: ['mcp:docs'] },
      secrets: { grant: ['GITHUB_TOKEN'], revoke: ['SHARED_KEY'] },
    },
  }, { sessionId: 'b1', callId: 'c-approve-mixed' })
  assert.match(mixedReply, /separate propose_bot_config call/i)
  assert.match(mixedReply, /do not combine dshAccess/i)
  assert.deepEqual(rt.state.configProposals, {})

  // Permission v1: a historical persisted legacy full-config card that includes dshAccess
  // can never be approved (it would grant DSH access). Rejecting it still settles the card without changes.
  const proposal = {
    id: 'legacy-dsh-1',
    botId: 'b1',
    requestedBy: 'b1',
    sessionId: 'b1',
    callId: 'c-approve',
    changes: [
      { key: 'permission', before: 'read-only', after: 'workspace-write' },
      { key: 'workDir', before: null, after: altDir },
      { key: 'extraDirs', before: [], after: [extraDir] },
      { key: 'dshAccess', before: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }, after: { mode: 'inherit', skills: true, deny: [], allow: ['mcp:docs'] } },
      { key: 'secrets', before: { GITHUB_TOKEN: 'denied', SHARED_KEY: 'allowed' }, after: { GITHUB_TOKEN: 'allowed', SHARED_KEY: 'denied' } },
    ],
    riskKeys: [],
    riskNote: '',
    reason: 'Grant workspace and secrets',
    status: 'pending',
    createdAt: 1,
  }
  rt.state.configProposals.b1 = [proposal]
  await rt.save()
  const refused = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: true })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'bot/legacy-card')
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.deepEqual(rt.botOf('b1').dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.equal(proposal.status, 'pending')
  const rejectedLegacy = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: false })
  assert.equal(rejectedLegacy.ok, true)
  assert.equal(rejectedLegacy.value.proposal.status, 'rejected')
  assert.equal(rt.botOf('b1').permission, 'read-only')

  // A config-only proposal keeps the normal confirmation flow.
  await execTool({
    reason: 'Grant workspace and secrets',
    changes: {
      permission: 'workspace-write',
      workDir: altDir,
      extraDirs: [extraDir],
      secrets: { grant: ['GITHUB_TOKEN'], revoke: ['SHARED_KEY'] },
    },
  }, { sessionId: 'b1', callId: 'c-approve-config' })
  const proposal2 = rt.state.configProposals.b1.find(entry => entry.status === 'pending')
  const res1 = await callChannel('bot-config-proposal-answer', { id: proposal2.id, approve: true })
  assert.equal(res1.ok, true)
  assert.equal(res1.value.alreadySettled, false)
  assert.equal(res1.value.applied, true)
  assert.equal(res1.value.proposal.status, 'approved')

  // Bot state mutated and persisted to disk.
  const b1 = rt.botOf('b1')
  assert.equal(b1.permission, 'workspace-write')
  assert.equal(b1.workDir, altDir)
  assert.deepEqual(b1.extraDirs, [extraDir])
  assert.deepEqual(b1.dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.deepEqual(secrets.get('GITHUB_TOKEN').scope, ['m1', 'b1'])
  assert.deepEqual(secrets.get('SHARED_KEY').scope, ['m1'])

  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.bots.b1.permission, 'workspace-write')
  assert.equal(persisted.bots.b1.workDir, altDir)
  assert.equal(persisted.configProposals.b1.find(entry => entry.id === proposal2.id).status, 'approved')

  // Masks, prompt epochs, folder follow, and secret updates fired (no dshAccess change -> 0 mask reapplies or dsh-access epoch bumps).
  assert.equal(calls.reapplyToolMasks, 0)
  assert.deepEqual(calls.epochsBumped, [])
  assert.deepEqual(calls.followFolder, [{ botId: 'b1' }])
  assert.equal(calls.secretUpdates.length, 2)
  assert.equal(calls.permissionApplied.some(e => e.botId === 'b1' && e.wanted === 'workspace-write'), true)

  // Repeated approve or reject is a safe idempotent no-op.
  const res2 = await callChannel('bot-config-proposal-answer', { id: proposal2.id, approve: true })
  assert.equal(res2.ok, true)
  assert.equal(res2.value.alreadySettled, true)
  assert.equal(res2.value.applied, false)
  assert.equal(res2.value.proposal.status, 'approved')
  assert.equal(calls.reapplyToolMasks, 0)
  assert.equal(calls.secretUpdates.length, 2)

  const res3 = await callChannel('bot-config-proposal-answer', { id: proposal2.id, approve: false })
  assert.equal(res3.ok, true)
  assert.equal(res3.value.alreadySettled, true)
  assert.equal(res3.value.applied, false)
  assert.equal(res3.value.proposal.status, 'approved')
})

test('rejecting settles proposal as rejected and leaves config/secrets untouched', async (t) => {
  const { rt, altDir, secrets, calls, execTool, callChannel } = makeHarness(t)
  await rt.load()

  await execTool({
    reason: 'Ask for broader access',
    changes: {
      permission: 'danger-full-access',
      workDir: altDir,
      secrets: { grant: ['GITHUB_TOKEN'] },
    },
  }, { sessionId: 'b1', callId: 'c-reject' })

  const proposal = rt.state.configProposals.b1[0]
  const res = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: false })
  assert.equal(res.ok, true)
  assert.equal(res.value.alreadySettled, false)
  assert.equal(res.value.applied, false)
  assert.equal(res.value.proposal.status, 'rejected')

  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(rt.botOf('b1').workDir, undefined)
  assert.deepEqual(secrets.get('GITHUB_TOKEN').scope, ['m1'])
  assert.equal(calls.reapplyToolMasks, 0)
  assert.equal(calls.followFolder.length, 0)
  assert.equal(calls.secretUpdates.length, 0)

  // Repeat approve after reject is also an idempotent no-op.
  const repeat = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: true })
  assert.equal(repeat.ok, true)
  assert.equal(repeat.value.alreadySettled, true)
  assert.equal(repeat.value.applied, false)
  assert.equal(repeat.value.proposal.status, 'rejected')
  assert.equal(rt.botOf('b1').permission, 'read-only')
})

test('pure helpers validate dshAccess, secrets, scopes, and risk notes accurately', () => {
  assert.equal(validateConfigProposalDshAccess(null), null)
  assert.deepEqual(validateConfigProposalDshAccess({ mode: 'restrict', skills: false, deny: ['bash', 'bash'] }), {
    mode: 'restrict',
    skills: true,
    deny: ['bash'],
    allow: [],
    selected: [],
  })
  assert.throws(() => validateConfigProposalDshAccess([]), /object or null/)
  assert.throws(() => validateConfigProposalDshAccess(new Date()), /object or null/)
  assert.throws(() => validateConfigProposalDshAccess({ skills: 'false' }), /boolean/)
  assert.throws(() => validateConfigProposalDshAccess({ deny: 'bash' }), /array of strings/)
  assert.throws(() => validateConfigProposalDshAccess({ deny: [1] }), /array of strings/)
  assert.throws(() => validateConfigProposalDshAccess({ allow: [false] }), /array of strings/)
  assert.throws(() => validateConfigProposalDshAccess({ extra: true }), /Unsupported dshAccess keys/)
  const secretsView = [
    { name: 'A_KEY', scope: ['b1'] },
    { name: 'B_KEY', scope: 'all' },
  ]
  const validated = validateConfigProposalSecrets({ grant: ['A_KEY'], revoke: ['B_KEY'] }, secretsView, 'b2')
  assert.deepEqual(validated.before, { A_KEY: 'denied', B_KEY: 'allowed' })
  assert.deepEqual(validated.after, { A_KEY: 'allowed', B_KEY: 'denied' })
  assert.deepEqual(computeSecretScopeUpdates({ after: validated.after }, secretsView, 'b2', ['b1', 'b2', 'b3']), [
    { name: 'A_KEY', scope: ['b1', 'b2'] },
    { name: 'B_KEY', scope: ['b1', 'b3'] },
  ])
  assert.match(buildConfigRiskNote([{ key: 'permission', after: 'danger-full-access' }]), /broader sandbox/i)
})

test('client ConfigProposalCard renders diff, risk note, Approve & Apply / Reject, settled state, and isBotTool registration', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export * from './src/client/config-proposal-card.js'",
        "export { isBotTool } from './src/client/cells.js'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    createContext: value => ({ Provider: ({ children }) => children, Consumer: () => null, _currentValue: value }),
    forwardRef: fn => fn,
    memo: fn => fn,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), useId: () => 'id', useContext: ctx => ctx?._currentValue,
    useSyncExternalStore: (_s, get) => get(),
    Fragment: Symbol('Fragment'),
  }
  react.default = react
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, setTimeout, clearTimeout,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ConfigProposalCard, formatConfigValue, isBotTool } = mod.exports
  assert.equal(isBotTool('propose_bot_config'), true)
  assert.equal(isBotTool('attach_capability'), true)
  assert.equal(isBotTool('save_capability'), true)
  assert.equal(formatConfigValue('workDir', null), 'Team workspace')
  assert.equal(formatConfigValue('secrets', { GITHUB_TOKEN: 'allowed' }), 'GITHUB_TOKEN: Allowed')
  assert.equal(formatConfigValue('dshAccess', { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }), 'restrict · selected: none')
  assert.equal(formatConfigValue('dshAccess', { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:asset_catalog'] }), 'restrict · selected: dsh:tool:asset_catalog')

  const calls = []
  const bot = { id: 'b1', name: 'Worker', color: 'blue' }
  const roster = { byId: { b1: bot }, readOnly: false }
  const actions = { configProposalAnswer: (id, approve) => { calls.push([id, approve]); return Promise.resolve({}) } }
  const proposal = {
    id: 'p1',
    botId: 'b1',
    sessionId: 'b1',
    callId: 'c1',
    status: 'pending',
    reason: 'Need write access',
    riskNote: 'Changes approval and sandbox restrictions for this Bot.',
    changes: [{ key: 'permission', before: 'read-only', after: 'workspace-write' }],
    createdAt: 1,
  }
  const walk = (node, out = []) => {
    if (Array.isArray(node)) { for (const c of node) walk(c, out); return out }
    if (!node || typeof node !== 'object') return out
    if (typeof node.type === 'function') return walk(node.type(node.props), out)
    out.push(node)
    walk(node.props?.children, out)
    if (node.props?.footer) walk(node.props.footer, out)
    if (node.props?.badge) walk(node.props.badge, out)
    return out
  }
  const pendingTree = walk(ConfigProposalCard({ sessionId: 'b1', bot, proposal, roster, actions, inline: true }))
  const pendingJson = JSON.stringify(pendingTree)
  assert.match(pendingJson, /Approve & Apply/)
  assert.match(pendingJson, /Reject/)
  assert.match(pendingJson, /read-only/)
  assert.match(pendingJson, /workspace-write/)
  assert.match(pendingJson, /Changes approval and sandbox restrictions/)

  const approveBtn = pendingTree.find(n => n.type === 'button' && JSON.stringify(n.props?.children).includes('Approve & Apply'))
  assert.ok(approveBtn, 'Approve & Apply button must render')
  approveBtn.props.onClick()
  assert.deepEqual(calls, [['p1', true]])
  await Promise.resolve()
  const rejectTree = walk(ConfigProposalCard({ sessionId: 'b1', bot, proposal, roster, actions, inline: true }))
  const rejectBtn = rejectTree.find(n => n.type === 'button' && JSON.stringify(n.props?.children).includes('Reject'))
  assert.ok(rejectBtn, 'Reject button must render')
  rejectBtn.props.onClick()
  assert.deepEqual(calls, [['p1', true], ['p1', false]])

  const settledTree = walk(ConfigProposalCard({
    sessionId: 'b1',
    bot,
    proposal: { ...proposal, status: 'approved', settledAt: 2 },
    roster,
    actions,
    inline: true,
  }))
  assert.match(JSON.stringify(settledTree), /Approved/)
  assert.match(JSON.stringify(settledTree), /Config change approved/)

  const selectedTree = walk(ConfigProposalCard({
    sessionId: 'b1',
    bot,
    proposal: {
      ...proposal,
      changes: [{
        key: 'dshAccess',
        before: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
        after: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:asset_catalog'] },
      }],
    },
    roster,
    actions,
    inline: true,
  }))
  assert.match(JSON.stringify(selectedTree), /selected: none/)
  assert.match(JSON.stringify(selectedTree), /selected: dsh:tool:asset_catalog/)
})

test('P0: update_bot and working_directory cannot silently change or clear persistent Bot folders', async (t) => {
  const { rt, altDir, extraDir } = makeHarness(t)
  await rt.load()
  await rt.updateBot('b1', { workDir: altDir, extraDirs: [extraDir] })
  const updateTool = rt.teamTools.find(tool => tool.name === 'update_bot')
  assert.ok(updateTool, 'update_bot must be registered')
  assert.match(updateTool.description, /propose_bot_config/)
  assert.match(updateTool.parameters.properties.work_dir.description, /propose_bot_config/)
  assert.match(updateTool.parameters.properties.extra_dirs.description, /propose_bot_config/)

  const expectedMsg = 'Persistent working folder and extra folder changes require user confirmation. Call propose_bot_config with workDir or extraDirs instead.'
  assert.equal(await updateTool.execute({ work_dir: '' }, { agent: { id: 'b1' }, callId: 'u1' }), expectedMsg)
  assert.equal(await updateTool.execute({ extra_dirs: [] }, { agent: { id: 'b1' }, callId: 'u2' }), expectedMsg)
  assert.equal(await updateTool.execute({ bot: 'Worker', work_dir: '' }, { agent: { id: 'm1' }, callId: 'u3' }), 'Updated Worker (workDir reset to team workspace).')
  assert.equal(rt.botOf('b1').workDir, undefined)
  assert.equal(await updateTool.execute({ bot: 'Worker', extra_dirs: [] }, { agent: { id: 'm1' }, callId: 'u4' }), 'Updated Worker (extraDirs=[]).')
  assert.equal(rt.botOf('b1').extraDirs, undefined)
  assert.ok((rt.state.approvalReviews ?? []).some(entry => entry.actor === 'chief' && entry.botId === 'b1' && entry.reasonCode === 'chief-direct-provision'))
  await rt.updateBot('b1', { workDir: altDir, extraDirs: [extraDir] })

  const cdListeners = rt.ctx.listeners.get('tools/execute') ?? []
  let nextCalled = false
  const runCd = cdListeners.reduceRight(
    (next, listener) => exec => listener(exec, () => next(exec)),
    async () => { nextCalled = true; return { isError: false, value: { cwd: extraDir } } },
  )
  await rt.updateBot('b1', { extraDirs: [] })
  await assert.rejects(
    () => runCd({ name: 'working_directory', arguments: { cd: extraDir }, agent: { id: 'b1', session: { id: 'b1', header: { cwd: altDir } } }, callId: 'cd1' }),
    /propose_bot_config with workDir/,
  )
  assert.equal(nextCalled, false)
  assert.equal(rt.botOf('b1').workDir, altDir)
})

test('P1: concurrent secret-grant proposals serialize via mutate() and preserve all Bots in scope', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dk-config-secrets-race-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const teamDir = join(root, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker1', role: 'Eng', instructions: '', createdAt: 2 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Worker2', role: 'Eng', instructions: '', createdAt: 3 },
    },
    rooms: {}, agents: {}, sections: [], capabilities: { items: {} },
    exchanges: [], exchangeTurns: {}, works: {}, closedWorks: {}, pairLoops: {}, workSeq: 0,
    requests: {}, questions: {}, views: {}, resolvedViews: {}, closedCards: {}, closedCardSeqs: {},
    configProposals: {}, prefs: {}, switching: {}, contextParts: {},
  }), 'utf8')
  const routes = {}
  const ctx = fakeContext({ services: { channel: { register: () => () => {} } } })
  ctx.connection = { fetch: { register(def) { routes[def.path] = def; return () => {} } } }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.systemPrompt = { section: () => () => {} }
  const rt = {
    ctx, home, dshHome: join(root, 'dsh'), statePath: join(home, 'state.json'),
    teamTools: [], defaults: { mainName: 'Chief', mainRole: 'Lead' },
    warn: () => {}, info: () => {}, readOnly: () => undefined,
    teamFolder: () => teamDir, defaultTeamFolder: () => teamDir,
    resolveAgent: async id => ({ id, session: { id, header: { cwd: teamDir } } }),
    deliver: async () => {}, yieldToolTurn: () => {},
    cachedCatalog: () => [], cachedDefault: () => null, defaultRef: () => null,
    capabilityLibraryView: () => [], capabilityStatusesView: () => ({}),
    activityView: () => ({}), workView: () => ({}), roomWorkView: () => ({}), approvalsView: () => [],
    hiddenBuiltinTools: () => new Set(), isBotSession: id => ['m1', 'b1', 'b2'].includes(id),
    isFolder: async () => true, real: async p => realpathSync(p), realBeyond: async p => p,
    guarded: async () => false, inData: async () => false,
    resolveModel: async ref => ref, resolveEffort: async (_m, e) => e,
    applyModel: async () => {}, followEngine: async () => {},
    sessionModelScope: async (_s, scope) => scope, hasBotCapabilityTool: () => false,
    chatOwners: new Map([['m1', 'm1'], ['b1', 'b1'], ['b2', 'b2']]),
    groupOwners: new Map(), pastOwners: new Map(), taskOwners: new Map(),
    memoryEnabled: false, isolatedHost: true, config: {},
  }
  mkdirSync(rt.dshHome, { recursive: true })
  installStore(rt)
  installFolders(rt)
  installExtraFolders(rt)
  installRoster(rt)
  installSecrets(rt)
  installTools(rt)
  installChannel(rt)
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'super-secret-value-1234', scope: ['m1'] })

  const proposeTool = rt.teamTools.find(tool => tool.name === 'propose_bot_config')
  await proposeTool.execute({ reason: 'Grant b1', changes: { secrets: { grant: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c1' })
  await proposeTool.execute({ reason: 'Grant b2', changes: { secrets: { grant: ['DEPLOY_KEY'] } } }, { agent: { id: 'b2' }, callId: 'c2' })
  const p1 = rt.state.configProposals.b1[0]
  const p2 = rt.state.configProposals.b2[0]
  const callAnswer = async id => {
    const res = await routes[ROUTE].fetch({
      method: 'POST', url: `http://127.0.0.1${ROUTE}`,
      headers: new Map([['origin', 'http://127.0.0.1']]),
      text: async () => JSON.stringify({ endpoint: 'bot-config-proposal-answer', payload: { id, approve: true } }),
      json: async () => ({ endpoint: 'bot-config-proposal-answer', payload: { id, approve: true } }),
    })
    return typeof res?.json === 'function' ? res.json() : res
  }
  const [r1, r2] = await Promise.all([callAnswer(p1.id), callAnswer(p2.id)])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  const deployKey = rt.secretsView().find(s => s.name === 'DEPLOY_KEY')
  assert.deepEqual(deployKey.scope.sort(), ['b1', 'b2', 'm1'])
  assert.equal('value' in deployKey, false)
})

test('P1: secret failure and save failure roll back prior Bot config and keep proposal pending', async (t) => {
  let secretCalls = 0
  let failSecret = true
  const { rt, altDir, extraDir, secrets, execTool, callChannel } = makeHarness(t, {
    onApplySecrets: async () => {
      secretCalls += 1
      if (failSecret) throw new Error('Secrets disk write failed')
    },
  })
  await rt.load()
  await execTool({
    reason: 'Change multiple fields plus secret',
    changes: {
      permission: 'workspace-write',
      workDir: altDir,
      extraDirs: [extraDir],
      secrets: { grant: ['GITHUB_TOKEN'] },
    },
  }, { sessionId: 'b1', callId: 'c-rollback-secret' })
  const proposal = rt.state.configProposals.b1[0]
  const failed = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: true })
  assert.equal(failed.ok, false)
  assert.equal(secretCalls, 1)
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(rt.botOf('b1').workDir, undefined)
  assert.equal(rt.botOf('b1').extraDirs, undefined)
  assert.deepEqual(rt.botOf('b1').dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.deepEqual(secrets.get('GITHUB_TOKEN').scope, ['m1'])
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')

  // Now let secret update succeed, but fail the final rt.save() that settles the proposal.
  failSecret = false
  const origSave = rt.save
  let saveCalls = 0
  rt.save = async (...args) => {
    saveCalls += 1
    // First save is inside rt.updateBot forward apply; second save is proposal settlement.
    if (saveCalls === 2) throw new Error('Proposal state save failed')
    return origSave(...args)
  }
  const failedSave = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: true })
  rt.save = origSave
  assert.equal(failedSave.ok, false)
  assert.ok(saveCalls >= 2)
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(rt.botOf('b1').workDir, undefined)
  assert.equal(rt.botOf('b1').extraDirs, undefined)
  assert.deepEqual(rt.botOf('b1').dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.deepEqual(secrets.get('GITHUB_TOKEN').scope, ['m1'])
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
})

test('P2: ConfigProposalCard localizes riskNote (via riskKeys and legacy strings) and dshAccess labels across all 6 locales', async () => {
  const expectedKeys = [
    'restrict',
    'inherit',
    'skills: off',
    'deny',
    'allow',
    'Grants broader sandbox or automatic approval access. Review carefully before approving.',
    'Changes approval and sandbox restrictions for this Bot.',
    'Changes the Bot\'s primary working folder and filesystem scope.',
    'Changes additional folders this Bot is allowed to edit without escalation prompts.',
    'Updates DSH tool, skill, and plugin access (inherits non-conflicting DSH tools).',
    'Updates DSH tool, skill, and plugin access restrictions.',
    'Grants or updates access to saved secrets (values are never shown to the Bot).',
    'Revokes access to saved secrets for this Bot.',
  ]
  for (const loc of ['zh', 'ja', 'ko', 'es', 'fr', 'de']) {
    const mod = await import(`../src/client/locales/${loc}.js`)
    const dict = mod.default ?? Object.values(mod).find(v => v && typeof v === 'object' && 'Permission' in v)
    assert.ok(dict, `locale ${loc} must export dictionary`)
    for (const key of expectedKeys) {
      assert.ok(Object.hasOwn(dict, key) && dict[key] !== '', `locale ${loc} missing key: ${key}`)
    }
  }
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "import { loadAllLocales, installLocale } from './src/client/i18n.js'",
        "export { loadAllLocales, installLocale }",
        "export * from './src/client/config-proposal-card.js'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    createContext: value => ({ Provider: ({ children }) => children, Consumer: () => null, _currentValue: value }),
    forwardRef: fn => fn, memo: fn => fn, useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), useId: () => 'id', useContext: ctx => ctx?._currentValue,
    useSyncExternalStore: (_s, get) => get(), Fragment: Symbol('Fragment'),
  }
  react.default = react
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, setTimeout, clearTimeout,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { loadAllLocales, installLocale, formatConfigValue, formatRiskNote } = mod.exports
  await loadAllLocales()
  const dicts = new Map()
  const off = installLocale({
    register: (ns, loc, dict) => { dicts.set(`${ns}:${loc}`, dict); return () => dicts.delete(`${ns}:${loc}`) },
    bind: ns => key => dicts.get(`${ns}:zh`)?.[key] ?? key,
    getLocale: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }] }),
    subscribe: () => () => {},
    addLanguage: () => () => {},
  })
  try {
    assert.equal(
      formatConfigValue('dshAccess', { mode: 'restrict', skills: false, deny: ['bash'], allow: ['mcp:docs'] }),
      '限制 · 技能：关闭 · 禁用: bash · 允许: mcp:docs',
    )
    assert.equal(
      formatRiskNote({ riskKeys: ['Changes approval and sandbox restrictions for this Bot.'] }),
      '更改此 Bot 的审批和沙盒限制。',
    )
    assert.equal(
      formatRiskNote({ riskNote: 'Changes approval and sandbox restrictions for this Bot. Revokes access to saved secrets for this Bot.' }),
      '更改此 Bot 的审批和沙盒限制。 撤销此 Bot 对已保存密钥的访问权限。',
    )
  } finally {
    off()
  }
})

function makeRealStackHarness(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dk-config-fault-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const teamDir = join(root, 'team')
  const initialDir = join(root, 'initial')
  const altDir = join(root, 'alt')
  for (const dir of [home, teamDir, initialDir, altDir]) mkdirSync(dir, { recursive: true })
  const realInitialDir = realpathSync(initialDir)
  const realAltDir = realpathSync(altDir)
  const deliveries = []
  const presetModes = new Map([
    ['m1', opts.m1Permission ?? 'workspace-write'],
    ['b1', opts.b1Permission ?? 'read-only'],
    ['b2', 'read-only'],
  ])
  const presetHistory = []
  const closedLocalSessions = []
  const permissionPresets = {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  }
  const permissionService = {
    catalog: () => ({
      options: Object.keys(permissionPresets).map(value => ({ value, name: value })),
      defaultPreset: 'workspace-write',
    }),
    resolve: name => {
      if (!permissionPresets[name]) throw new Error(`Unknown preset ${name}`)
      return permissionPresets[name]
    },
    set: (session, name) => {
      if (opts.onPresetSet) opts.onPresetSet(session.id, name)
      presetModes.set(session.id, name)
      presetHistory.push({ sessionId: session.id, name })
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', ...(opts.withPermissions ? { permission: presetModes.get('m1') } : {}), createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker1', role: 'Eng', instructions: '', ...(opts.b1WorkDir ? { workDir: realInitialDir } : {}), ...(opts.withPermissions ? { permission: presetModes.get('b1') } : {}), createdAt: 2 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Worker2', role: 'Eng', instructions: '', ...(opts.withPermissions ? { permission: presetModes.get('b2') } : {}), createdAt: 3 },
    },
    rooms: opts.rooms ?? {},
    agents: {}, sections: [], capabilities: { items: {} },
    exchanges: [], exchangeTurns: {}, works: {}, closedWorks: {}, pairLoops: {}, workSeq: 0,
    requests: {}, questions: {}, views: {}, resolvedViews: {}, closedCards: {}, closedCardSeqs: {},
    configProposals: {}, prefs: {}, switching: {}, contextParts: {},
    ...(opts.approvalPolicies ? { approvalPolicies: opts.approvalPolicies } : {}),
  }), 'utf8')
  const routes = {}
  const ctx = fakeContext({
    services: {
      channel: { register: () => () => {} },
      ...(opts.withPermissions ? { permissionPresets: permissionService } : {}),
    },
  })
  ctx.connection = { fetch: { register(def) { routes[def.path] = def; return () => {} } } }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.systemPrompt = { section: () => () => {} }
  const rt = {
    ctx, home, dshHome: join(root, 'dsh'), statePath: join(home, 'state.json'),
    teamTools: [], defaults: { mainName: 'Chief', mainRole: 'Lead' },
    warn: () => {}, info: () => {}, readOnly: () => undefined,
    teamFolder: () => teamDir, defaultTeamFolder: () => teamDir,
    resolveAgent: async id => ({ id, session: { id, header: { cwd: teamDir } } }),
    deliver: async payload => { deliveries.push(payload) },
    yieldToolTurn: () => {},
    cachedCatalog: () => [], cachedDefault: () => null, defaultRef: () => null,
    capabilityLibraryView: () => [], capabilityStatusesView: () => ({}),
    activityView: () => ({}), workView: () => ({}), roomWorkView: () => ({}), approvalsView: () => [],
    hiddenBuiltinTools: () => new Set(), isBotSession: id => ['m1', 'b1', 'b2'].includes(id),
    isFolder: async () => true, real: async p => realpathSync(p), realBeyond: async p => p,
    guarded: async () => false, inData: async () => false,
    resolveModel: async ref => ref, resolveEffort: async (_m, e) => e,
    applyModel: async () => {}, followEngine: async () => {},
    sessionModelScope: async (_s, scope) => scope, hasBotCapabilityTool: () => false,
    closeLocalAgentSession: async (sessionId, reason) => { closedLocalSessions.push({ sessionId, reason }) },
    chatOwners: new Map([['m1', 'm1'], ['b1', 'b1'], ['b2', 'b2']]),
    groupOwners: new Map(), pastOwners: new Map(), taskOwners: new Map(),
    memoryEnabled: false, isolatedHost: true, config: {},
  }
  mkdirSync(rt.dshHome, { recursive: true })
  installStore(rt)
  if (opts.hasGroupVaultHistory) rt.hasGroupVaultHistory = opts.hasGroupVaultHistory
  installFolders(rt)
  installExtraFolders(rt)
  installRoster(rt)
  if (opts.withPermissions) installPermissions(rt)
  installSecrets(rt)
  installTools(rt)
  installChannel(rt)
  const proposeTool = rt.teamTools.find(tool => tool.name === 'propose_bot_config')
  const callAnswer = async (id, approve) => {
    const res = await routes[ROUTE].fetch({
      method: 'POST', url: `http://127.0.0.1${ROUTE}`,
      headers: new Map([['origin', 'http://127.0.0.1']]),
      text: async () => JSON.stringify({ endpoint: 'bot-config-proposal-answer', payload: { id, approve } }),
      json: async () => ({ endpoint: 'bot-config-proposal-answer', payload: { id, approve } }),
    })
    return typeof res?.json === 'function' ? res.json() : res
  }
  return { rt, home, initialDir: realInitialDir, altDir: realAltDir, deliveries, proposeTool, callAnswer, presetModes, presetHistory, closedLocalSessions }
}

test('P0 fault probe 1: conflict-safe secret rollback does not resurrect concurrently revoked Bot and proposal answers serialize end-to-end', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t)
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'super-secret-value-1234', scope: ['m1', 'b2'] })
  await proposeTool.execute({ reason: 'Grant b1', changes: { secrets: { grant: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-p1-a' })
  await proposeTool.execute({ reason: 'Grant b2 later', changes: { secrets: { grant: ['DEPLOY_KEY'] } } }, { agent: { id: 'b2' }, callId: 'c-p1-b' })
  const proposalA = rt.state.configProposals.b1[0]
  const proposalB = rt.state.configProposals.b2[0]

  const origSave = rt.save
  const origApplySecrets = rt.applySecretScopeChanges
  let pauseEntered
  const reachedSave = new Promise(resolve => { pauseEntered = resolve })
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  const events = []
  let failProposalA = true
  let pausedProposalA = false

  rt.applySecretScopeChanges = async (...args) => {
    events.push(`apply:${args[0]}`)
    return origApplySecrets(...args)
  }
  rt.save = async (...args) => {
    if (failProposalA && !pausedProposalA && proposalA.status === 'approved') {
      pausedProposalA = true
      events.push('save:b1:paused')
      pauseEntered()
      await saveGate
      failProposalA = false
      throw new Error('Injected proposal A settlement save failure')
    }
    if (proposalB.status === 'approved') events.push('save:b2')
    return origSave(...args)
  }

  const answerAPromise = callAnswer(proposalA.id, true)
  const answerBPromise = callAnswer(proposalB.id, true)
  await reachedSave
  // While Proposal A is paused right before settlement rt.save(), Proposal B must NOT have entered.
  assert.deepEqual(events, ['apply:b1', 'save:b1:paused'])

  // Concurrently revoke b2 via external secret-update (scope moves ['m1', 'b2', 'b1'] -> ['m1', 'b1']).
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1', 'b1'] })
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])

  releaseSave()
  const [resA, resB] = await Promise.all([answerAPromise, answerBPromise])
  rt.save = origSave
  rt.applySecretScopeChanges = origApplySecrets

  assert.equal(resA.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.equal(resB.ok, true)
  // After A rolls back only b1, scope became ['m1'] (b2 stayed revoked); then serialized B grants b2 -> ['b2', 'm1'].
  assert.deepEqual(events, ['apply:b1', 'save:b1:paused', 'apply:b2', 'save:b2'])
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b2', 'm1'])

  // Repeat Probe 1 in isolation (single proposal A, no proposal B) to assert exact ['m1'] result on disk too.
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1', 'b2'] })
  let paused2
  const reached2 = new Promise(resolve => { paused2 = resolve })
  let release2
  const gate2 = new Promise(resolve => { release2 = resolve })
  let paused2Once = false
  rt.save = async (...args) => {
    if (!paused2Once && proposalA.status === 'approved') {
      paused2Once = true
      paused2()
      await gate2
      throw new Error('Injected proposal A settlement save failure 2')
    }
    return origSave(...args)
  }
  const isolatedA = callAnswer(proposalA.id, true)
  await reached2
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1', 'b1'] })
  release2()
  const isolatedRes = await isolatedA
  rt.save = origSave

  assert.equal(isolatedRes.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope, ['m1'])
  const persistedSecrets = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.deepEqual(persistedSecrets.secrets.find(s => s.name === 'DEPLOY_KEY').scope, ['m1'])
})

test('P1 fault probe 2: first save failure inside rt.updateBot restores in-memory Bot and room fields without leaking', async (t) => {
  const { rt, initialDir, altDir, proposeTool, callAnswer } = makeRealStackHarness(t, {
    b1WorkDir: true,
    rooms: {
      r1: { id: 'r1', name: 'You, Chief, Worker1', named: false, members: ['m1', 'b1'], createdAt: 1 },
    },
  })
  await rt.load()
  await proposeTool.execute({ reason: 'Move workspace', changes: { workDir: altDir } }, { agent: { id: 'b1' }, callId: 'c-p2' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let saveAttempts = 0
  rt.save = async () => {
    saveAttempts += 1
    throw new Error('Injected first save failure in updateBot')
  }
  const res = await callAnswer(proposal.id, true)
  assert.equal(res.ok, false)
  assert.equal(saveAttempts, 1)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.equal(rt.botOf('b1').workDir, initialDir)

  // Direct updateBot failure also restores name and unnamed room member names in memory.
  await assert.rejects(
    () => rt.updateBot('b1', { name: 'RenamedWorker', workDir: altDir }),
    /Injected first save failure/,
  )
  rt.save = origSave
  assert.equal(rt.botOf('b1').name, 'Worker1')
  assert.equal(rt.botOf('b1').workDir, initialDir)
  assert.equal(rt.state.rooms.r1.name, 'You, Chief, Worker1')
})

test('P1 fault probe 3: failed rejection save keeps proposal pending so retry rejects and wakes caller', async (t) => {
  const { rt, altDir, deliveries, proposeTool, callAnswer } = makeRealStackHarness(t)
  await rt.load()
  await proposeTool.execute({ reason: 'Request alt dir', changes: { workDir: altDir } }, { agent: { id: 'b1' }, callId: 'c-p3' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  rt.save = async () => { throw new Error('Injected rejection save failure') }
  const failed = await callAnswer(proposal.id, false)
  rt.save = origSave

  assert.equal(failed.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.equal(deliveries.length, 0)

  const retried = await callAnswer(proposal.id, false)
  assert.equal(retried.ok, true)
  assert.equal(retried.value.alreadySettled, false)
  assert.equal(retried.value.applied, false)
  assert.equal(retried.value.proposal.status, 'rejected')
  assert.equal(rt.state.configProposals.b1[0].status, 'rejected')
  assert.equal(typeof rt.state.configProposals.b1[0].settledAt, 'number')
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].toId, 'b1')
  assert.equal(deliveries[0].wake, true)
  assert.match(deliveries[0].text, /rejected/i)
})

test('P2: rolling back a secret revoke removes only the tombstone added by that revoke', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t, {
    hasGroupVaultHistory: botId => botId === 'b1',
  })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'OLD_KEY', value: 'old-secret-value-9999', scope: ['m1', 'b1'] })
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'super-secret-value-1234', scope: ['m1', 'b1'] })
  // Pre-existing tombstone for OLD_KEY must survive rollback of DEPLOY_KEY.
  await rt.secretEndpoint('secret-update', { name: 'OLD_KEY', scope: ['m1'] })
  const beforeRollback = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.equal(beforeRollback.groupTombstones.length, 1)
  assert.equal(beforeRollback.groupTombstones[0].name, 'OLD_KEY')

  await proposeTool.execute({ reason: 'Revoke DEPLOY_KEY', changes: { secrets: { revoke: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-tombstone' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let failedOnce = false
  rt.save = async (...args) => {
    if (!failedOnce && proposal.status === 'approved') {
      failedOnce = true
      throw new Error('Injected settlement failure after revoke')
    }
    return origSave(...args)
  }
  const failed = await callAnswer(proposal.id, true)
  rt.save = origSave

  assert.equal(failed.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])
  const persisted = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.deepEqual(persisted.secrets.find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])
  assert.equal(persisted.groupTombstones.length, 1)
  assert.equal(persisted.groupTombstones[0].name, 'OLD_KEY')
})

test('P0 Astra probe A: failed revoke rollback does not grant a replacement key set via secret-set', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t, {
    hasGroupVaultHistory: botId => botId === 'b1',
  })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'v1-secret-value', scope: ['m1', 'b1'] })
  await proposeTool.execute({ reason: 'Revoke DEPLOY_KEY', changes: { secrets: { revoke: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-astra-a' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let pauseEntered
  const reachedSave = new Promise(resolve => { pauseEntered = resolve })
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  let pausedOnce = false
  rt.save = async (...args) => {
    if (!pausedOnce && proposal.status === 'approved') {
      pausedOnce = true
      pauseEntered()
      await saveGate
      throw new Error('Injected settlement save failure after key replacement')
    }
    return origSave(...args)
  }

  const answerPromise = callAnswer(proposal.id, true)
  await reachedSave
  const duringPause = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.equal((duringPause.groupTombstones ?? []).some(tomb => tomb.name === 'DEPLOY_KEY' && tomb.value === 'v1-secret-value'), true)
  // Replace the same key name with a new secret value and scope excluding b1.
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'v2-replacement', scope: ['m1'] })
  releaseSave()
  const res = await answerPromise
  rt.save = origSave

  assert.equal(res.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope, ['m1'])
  const persisted = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  const entry = persisted.secrets.find(s => s.name === 'DEPLOY_KEY')
  assert.equal(entry.value, 'v2-replacement')
  assert.deepEqual(entry.scope, ['m1'])
  assert.equal((persisted.groupTombstones ?? []).some(tomb => tomb.name === 'DEPLOY_KEY' && tomb.value === 'v1-secret-value'), false)
})

test('P0 Astra probe B: failed first save restores real installPermissions live session preset, approvalPolicies, and request.applied', async (t) => {
  let failTaskPreset = false
  const { rt, proposeTool, callAnswer, presetModes, presetHistory, closedLocalSessions } = makeRealStackHarness(t, {
    withPermissions: true,
    b1Permission: 'read-only',
    approvalPolicies: { b1: 'ask' },
    onPresetSet: (sessionId, name) => {
      if (failTaskPreset && sessionId === 'b1-task' && name === 'workspace-write') {
        throw new Error('permission: task rejected')
      }
    },
  })
  await rt.load()
  await proposeTool.execute({ reason: 'Allow workspace writes', changes: { permission: 'workspace-write' } }, { agent: { id: 'b1' }, callId: 'c-astra-b' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  rt.save = async () => { throw new Error('Injected first save failure on permission update') }
  const res = await callAnswer(proposal.id, true)
  rt.save = origSave

  assert.equal(res.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(presetModes.get('b1'), 'read-only')
  assert.equal(rt.state.approvalPolicies.b1, 'ask')
  assert.deepEqual(closedLocalSessions, [])
  assert.deepEqual(presetHistory.map(e => `${e.sessionId}=${e.name}`), [
    'b1=workspace-write',
    'b1=read-only',
  ])

  // A subsequent permission edit that fails on an active task must roll back to request.applied === 'read-only'.
  rt.botOf('b1').tasks = [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }]
  failTaskPreset = true
  await assert.rejects(rt.setPermission(rt.botOf('b1'), 'workspace-write'), /task rejected/)
  failTaskPreset = false
  assert.equal(rt.botOf('b1').permission, 'read-only')
  assert.equal(presetModes.get('b1'), 'read-only')
})

test('P1 Astra probe C: failed revoke rollback restores exact all scope when record is untouched', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t)
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'SHARED_DEPLOY_KEY', value: 'shared-secret-value-1', scope: 'all' })
  await proposeTool.execute({ reason: 'Revoke SHARED_DEPLOY_KEY', changes: { secrets: { revoke: ['SHARED_DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-astra-c' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let failedOnce = false
  rt.save = async (...args) => {
    if (!failedOnce && proposal.status === 'approved') {
      failedOnce = true
      throw new Error('Injected settlement save failure on all-scope revoke')
    }
    return origSave(...args)
  }
  const res = await callAnswer(proposal.id, true)
  rt.save = origSave

  assert.equal(res.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.equal(rt.secretsView().find(s => s.name === 'SHARED_DEPLOY_KEY').scope, 'all')
  const persisted = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.equal(persisted.secrets.find(s => s.name === 'SHARED_DEPLOY_KEY').scope, 'all')
})

test('P0 Astra probe D: failed revoke rollback does not resurrect b1 after A->B->A revoke-ABA writes', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t, {
    hasGroupVaultHistory: botId => botId === 'b1',
  })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'stable-secret-value-1234', scope: ['m1', 'b1'] })
  await proposeTool.execute({ reason: 'Revoke DEPLOY_KEY', changes: { secrets: { revoke: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-astra-d' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let pauseEntered
  const reachedSave = new Promise(resolve => { pauseEntered = resolve })
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  let pausedOnce = false
  rt.save = async (...args) => {
    if (!pausedOnce && proposal.status === 'approved') {
      pausedOnce = true
      pauseEntered()
      await saveGate
      throw new Error('Injected settlement save failure after revoke-ABA')
    }
    return origSave(...args)
  }

  const answerPromise = callAnswer(proposal.id, true)
  await reachedSave
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1', 'b1'] })
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1'] })
  const beforeFail = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.equal((beforeFail.groupTombstones ?? []).filter(tomb => tomb.name === 'DEPLOY_KEY').length, 2)
  releaseSave()
  const res = await answerPromise
  rt.save = origSave

  assert.equal(res.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope, ['m1'])
  const persisted = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.deepEqual(persisted.secrets.find(s => s.name === 'DEPLOY_KEY').scope, ['m1'])
  // Rollback removes only the tombstone added by our revoke, keeping the newer external revoke's tombstone.
  assert.equal((persisted.groupTombstones ?? []).filter(tomb => tomb.name === 'DEPLOY_KEY').length, 1)
})

test('P0 grant-ABA: failed grant rollback preserves newer explicit re-grant of b1', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t)
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'stable-secret-value-5678', scope: ['m1'] })
  await proposeTool.execute({ reason: 'Grant DEPLOY_KEY', changes: { secrets: { grant: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-grant-aba' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let pauseEntered
  const reachedSave = new Promise(resolve => { pauseEntered = resolve })
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  let pausedOnce = false
  rt.save = async (...args) => {
    if (!pausedOnce && proposal.status === 'approved') {
      pausedOnce = true
      pauseEntered()
      await saveGate
      throw new Error('Injected settlement save failure after grant-ABA')
    }
    return origSave(...args)
  }

  const answerPromise = callAnswer(proposal.id, true)
  await reachedSave
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1'] })
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1', 'b1'] })
  releaseSave()
  const res = await answerPromise
  rt.save = origSave

  assert.equal(res.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])
  const persisted = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.deepEqual(persisted.secrets.find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])
})

test('P1 failed revoke rollback restores b1 while keeping concurrent unrelated Bot b2 revoked', async (t) => {
  const { rt, home, proposeTool, callAnswer } = makeRealStackHarness(t)
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'stable-secret-value-9012', scope: ['m1', 'b1', 'b2'] })
  await proposeTool.execute({ reason: 'Revoke DEPLOY_KEY', changes: { secrets: { revoke: ['DEPLOY_KEY'] } } }, { agent: { id: 'b1' }, callId: 'c-revoke-unrelated' })
  const proposal = rt.state.configProposals.b1[0]

  const origSave = rt.save
  let pauseEntered
  const reachedSave = new Promise(resolve => { pauseEntered = resolve })
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  let pausedOnce = false
  rt.save = async (...args) => {
    if (!pausedOnce && proposal.status === 'approved') {
      pausedOnce = true
      pauseEntered()
      await saveGate
      throw new Error('Injected settlement save failure after unrelated revoke')
    }
    return origSave(...args)
  }

  const answerPromise = callAnswer(proposal.id, true)
  await reachedSave
  await rt.secretEndpoint('secret-update', { name: 'DEPLOY_KEY', scope: ['m1'] })
  releaseSave()
  const res = await answerPromise
  rt.save = origSave

  assert.equal(res.ok, false)
  assert.equal(rt.state.configProposals.b1[0].status, 'pending')
  assert.equal(rt.state.configProposals.b1[0].settledAt, undefined)
  assert.deepEqual(rt.secretsView().find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])
  const persisted = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  assert.deepEqual(persisted.secrets.find(s => s.name === 'DEPLOY_KEY').scope.sort(), ['b1', 'm1'])
})

test('validateConfigProposalDshAccess supports selected, blocks legacy downgrade, rejects conflicts and unknown MCPs', () => {
  const rt = { ctx: { tools: { getAll: () => [{ name: 'mcp__docs__search' }, { name: 'mcp__docs__fetch' }] } } }
  assert.deepEqual(
    validateConfigProposalDshAccess({ selected: ['dsh:tool:asset_catalog', 'dsh:mcp:docs'] }, { rt }),
    {
      mode: 'restrict',
      skills: true,
      deny: [],
      allow: [],
      selected: ['dsh:tool:asset_catalog', 'dsh:mcp:docs:mcp__docs__search', 'dsh:mcp:docs:mcp__docs__fetch'],
    },
  )
  assert.throws(
    () => validateConfigProposalDshAccess({ selected: ['dsh:mcp:missing'] }, { rt }),
    /Unknown or unavailable DSH MCP server/,
  )
  assert.throws(
    () => validateConfigProposalDshAccess({ selected: ['dsh:tool:subagent'] }, { rt }),
    /Cannot select hard-conflict tool/,
  )
  assert.throws(
    () => validateConfigProposalDshAccess({ selected: ['dsh:tool:job_list'] }, { rt }),
    /Cannot select hard-conflict tool/,
  )
  const explicitCurrent = { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] }
  assert.throws(
    () => validateConfigProposalDshAccess({ mode: 'restrict', allow: ['asset_catalog'] }, { rt, current: explicitCurrent }),
    /explicit DSH selection/,
  )
  assert.deepEqual(
    validateConfigProposalDshAccess({ mode: 'inherit', skills: true }, { rt, current: explicitCurrent }),
    { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
  )
  const legacyCurrent = { mode: 'restrict', skills: true, deny: [], allow: [] }
  assert.deepEqual(
    validateConfigProposalDshAccess({ mode: 'restrict', allow: ['asset_catalog'] }, { rt, current: legacyCurrent }),
    { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
  )
  const note = buildConfigRiskNote([{
    key: 'dshAccess',
    after: { mode: 'inherit', skills: true, deny: [], allow: [], selected: ['dsh:tool:asset_catalog'] },
  }])
  assert.match(note, /restrictions/)
  assert.doesNotMatch(note, /inherits non-conflicting/)
})

test('explicit selected proposal preserves selected mode, awaits live skill scope sync, and immediately enables tools', async (t) => {
  const { rt, calls, execTool, callChannel } = makeHarness(t)
  await rt.load()
  rt.ctx.tools = {
    getAll: () => [
      { name: 'asset_catalog', description: 'Catalog' },
      { name: 'asset_search', description: 'Search' },
      { name: 'mcp__docs__search', description: 'Docs search' },
    ],
  }
  rt.toolSources = name => (['asset_catalog', 'asset_search'].includes(name)
    ? [{ pluginId: 'test-assets', version: '1.0.0', tool: name }]
    : undefined)
  rt.skillSources = name => (name === 'office' ? [{ pluginId: 'test-skills', version: '1.0.0', path: '/skills/office' }] : undefined)
  rt.mcpSources = server => (server === 'docs' ? [{ server: 'docs', version: '1.0.0', fingerprint: 'docs-fp' }] : undefined)
  let skillSyncFinished = false
  let skillSyncFinishedAtDeliver = null
  const skillSyncCalls = []
  rt.resolveLiveAgent = async id => (id === 'b1' ? { id, session: { id } } : undefined)
  rt.syncBotSkillsScope = async (agent, opts) => {
    skillSyncCalls.push({ id: agent.id, opts })
    await new Promise(resolve => setTimeout(resolve, 15))
    skillSyncFinished = true
  }
  const origDeliver = rt.deliver
  rt.deliver = async (payload) => {
    skillSyncFinishedAtDeliver = skillSyncFinished
    return origDeliver(payload)
  }

  await rt.updateBot('b1', { dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } })
  calls.reapplyToolMasks = 0
  calls.epochsBumped.length = 0
  skillSyncCalls.length = 0
  skillSyncFinished = false
  skillSyncFinishedAtDeliver = null

  assert.equal(evaluateTool(rt, 'b1', 'asset_catalog').allow, false)

  const downgraded = await execTool({
    reason: 'Try legacy allow fallback',
    changes: { dshAccess: { mode: 'restrict', allow: ['asset_catalog'] } },
  }, { sessionId: 'b1', callId: 'c-downgrade' })
  assert.match(downgraded, /explicit permissions|explicit DSH selection/i)
  assert.equal(rt.state.configProposals.b1, undefined)

  const proposed = await execTool({
    reason: 'Enable local assets tools, office skill, and docs MCP',
    changes: {
      dshAccess: {
        mode: 'restrict',
        selected: ['dsh:tool:asset_catalog', 'dsh:tool:asset_search', 'dsh:skill:office', 'dsh:mcp:docs'],
      },
    },
  }, { sessionId: 'b1', callId: 'c-selected' })
  assert.match(proposed, /awaiting user approval/i)
  const proposal = rt.state.configProposals.b1[0]
  assert.deepEqual(proposal.changes[0].before, [])
  assert.deepEqual(proposal.changes[0].after, [])
  assert.deepEqual(proposal.accessItems.map(i => i.capability), [
    'dsh:tool:asset_catalog',
    'dsh:tool:asset_search',
    'dsh:skill:office',
    'dsh:mcp:docs:mcp__docs__search',
  ])
  assert.equal(evaluateTool(rt, 'b1', 'asset_catalog').allow, false)

  const res = await callChannel('bot-config-proposal-answer', { id: proposal.id, approve: true })
  assert.equal(res.ok, true)
  assert.equal(res.value.applied, true)
  assert.deepEqual(rt.botOf('b1').dshAccess, {
    mode: 'restrict',
    skills: true,
    deny: [],
    allow: [],
    selected: [
      'dsh:tool:asset_catalog',
      'dsh:tool:asset_search',
      'dsh:skill:office',
      'dsh:mcp:docs:mcp__docs__search',
    ],
  })
  assert.equal(calls.reapplyToolMasks, 1)
  assert.deepEqual(calls.epochsBumped, [{ sessionId: 'b1', reason: 'dsh-access-changed' }])
  assert.deepEqual(skillSyncCalls, [{ id: 'b1', opts: { awaitReady: true } }])
  assert.equal(skillSyncFinishedAtDeliver, true)
  assert.equal(evaluateTool(rt, 'b1', 'asset_catalog').allow, true)
  assert.equal(evaluateTool(rt, 'b1', 'asset_search').allow, true)
  assert.equal(evaluateTool(rt, 'b1', 'mcp__docs__search').allow, true)
})

test('PTC root keeps workspace tools with empty selected list and admits approved dsh:tool immediately', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dk-ptc-proposal-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    defaultDshToolsSeeded: true,
    globalToolGrantsSeeded: true,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief-s',
        name: 'Chief',
        role: 'Chief',
        instructions: 'Coordinate',
        createdAt: 0,
      },
      b1: {
        id: 'b1',
        sessionId: 'b1-s',
        name: 'Asset Manager',
        role: 'Asset manager',
        instructions: 'Manage assets',
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
        createdAt: 1,
      },
    },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    works: {},
    closedWorks: {},
    pairLoops: {},
    workSeq: 0,
    requests: {},
    questions: {},
    views: {},
    resolvedViews: {},
    closedCards: {},
    closedCardSeqs: {},
    configProposals: {},
    prefs: {},
    switching: {},
    contextParts: {},
  }))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  root.provide('ptcRuntime', {
    language: 'typescript',
    programFormat: 'function-body',
    retainsState: false,
    run: async () => ({ value: null, output: [] }),
  })
  await mountAgentLoopTestDependencies(root, { tools: { mode: 'ptc' } })
  for (const name of ['read', 'bash', 'asset_catalog', 'asset_search']) {
    root.tools.register({
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'ok',
    })
  }
  await mountAgentLoopTestHarness(root)

  const routes = {}
  const hostCtx = fakeContext({
    services: {
      tools: root.tools,
      llm: root.llm,
      pluginInventory: { list: async () => ({ entries: [] }) },
    },
  })
  hostCtx.tools = root.tools
  hostCtx.connection = {
    fetch: {
      register(def) {
        routes[def.path] = def
        return () => {}
      },
    },
  }
  hostCtx.plugin = function (plugin, config) {
    if (this && this !== hostCtx && this.tools && this.tools !== hostCtx.tools) {
      let dispose
      const ready = Promise.resolve().then(() => (typeof plugin?.apply === 'function' ? plugin.apply(this, config) : undefined)).then((res) => {
        dispose = typeof res === 'function' ? res : res?.dispose
      })
      return {
        await: () => ready,
        dispose: async () => { await ready.catch(() => {}); await dispose?.() },
      }
    }
    return root.plugin(plugin, config)
  }
  t.after(() => hostCtx.dispose())

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  rt.toolSources = name => (['asset_catalog', 'asset_search'].includes(name)
    ? [{ pluginId: 'test-assets', version: '1.0.0', tool: name }]
    : undefined)
  await rt.load()
  const agent = await createTestAgent(root, SessionId('b1-s'), { provider: 'test', model: 'test' })
  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent })
  }

  // Confirm we are genuinely running under a PTC root registry.
  assert.deepEqual(root.tools.getAll(agent).map(def => def.name), ['run_code'])
  const namesOf = () => root.tools.registrations.getAll(agent).map(def => def.name)
  const beforeNames = namesOf()
  assert.equal(beforeNames.includes('read'), false, 'workspace read requires an explicit grant under PTC')
  assert.equal(beforeNames.includes('bash'), false, 'workspace bash requires an explicit grant under PTC')
  assert.equal(beforeNames.includes('asset_catalog'), false)
  assert.equal(beforeNames.includes('asset_search'), false)

  const proposeTool = rt.teamTools.find(def => def.name === 'propose_bot_config')
  const msg = await proposeTool.execute({
    reason: 'Enable asset catalog tool',
    changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } },
  }, { agent, callId: 'ptc-propose-1' })
  assert.match(String(msg), /awaiting user approval/i)
  const proposal = rt.state.configProposals.b1[0]

  const followups = []
  const origSessions = hostCtx.sessions
  const origResolveAgent = rt.resolveAgent
  hostCtx.sessions = { flush: async () => true }
  rt.resolveAgent = async id => ({
    id,
    session: { id },
    followup: (msg, opts) => { followups.push({ id, msg, opts }) },
    steer: () => {},
    appendNote: () => {},
  })
  try {
    const res = await routes[ROUTE].fetch(new Request(`http://127.0.0.1${ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'bot-config-proposal-answer', payload: { id: proposal.id, approve: true } }),
    }))
    const json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.value.applied, true)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(followups.length, 1, 'approved access proposal must deliver a wake-up followup')
    assert.equal(followups[0].id, 'b1-s')
    assert.equal(followups[0].msg.source.role, 'update')
    assert.notEqual(followups[0].msg.source.silent, true)
  } finally {
    hostCtx.sessions = origSessions
    rt.resolveAgent = origResolveAgent
  }

  const afterNames = namesOf()
  assert.equal(afterNames.includes('read'), false)
  assert.equal(afterNames.includes('bash'), false)
  assert.ok(afterNames.includes('asset_catalog'), 'approved dsh:tool must become visible immediately under PTC')
  assert.equal(afterNames.includes('asset_search'), false)
})

test('access proposal answer wakes the Bot via real delivery + foreground logical address (including across part rollover)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dk-cfg-real-delivery-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(root, 'home')
  const teamDir = join(root, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1', sessionId: 'm1-s', name: 'Chief', role: 'Chief of Staff', instructions: 'Run the team',
        permission: 'workspace-write', dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] }, createdAt: 1,
      },
      b1: {
        id: 'b1', sessionId: 'b1-s', name: 'Bug Bot', role: 'Engineer', instructions: 'Investigate bugs',
        permission: 'read-only', dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] }, createdAt: 2,
      },
    },
    rooms: {}, agents: {}, sections: [], capabilities: { items: {} },
    exchanges: [], exchangeTurns: {}, works: {}, closedWorks: {}, pairLoops: {}, workSeq: 0,
    requests: {}, questions: {}, views: {}, resolvedViews: {}, closedCards: {}, closedCardSeqs: {},
    configProposals: {}, prefs: {}, switching: {}, contextParts: {},
  }), 'utf8')

  const makeAgent = (id) => {
    const rec = { id, session: { id, header: { cwd: teamDir } }, followups: [], steers: [], injects: [], notes: [] }
    rec.followup = (msg, opts) => { rec.followups.push({ msg, opts }) }
    rec.steer = (msg, opts) => { rec.steers.push({ msg, opts }) }
    rec.inject = (msg, opts) => { rec.injects.push({ msg, opts }) }
    rec.appendNote = (msg, opts) => { rec.notes.push({ msg, opts }) }
    return rec
  }
  const agents = new Map([['m1-s', makeAgent('m1-s')], ['b1-s', makeAgent('b1-s')], ['b1-s2', makeAgent('b1-s2')]])
  const warnings = []
  const routes = {}
  const ctx = fakeContext({
    services: {
      channel: { register: () => () => {} },
      permissionPresets: {
        catalog: () => ({ options: [{ value: 'read-only', name: 'read-only' }, { value: 'workspace-write', name: 'workspace-write' }], defaultPreset: 'workspace-write' }),
        resolve: () => ({ sandbox: 'read-only', approval: 'ask' }),
        set: () => {},
      },
    },
  })
  ctx.sessions = { flush: async () => true }
  ctx.connection = { fetch: { register(def) { routes[def.path] = def; return () => {} } } }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.systemPrompt = { section: () => () => {} }
  ctx.skills = { list: async () => [{ name: 'office' }] }
  ctx.tools = { getAll: () => [], guard: () => () => {}, register: () => () => {} }

  const toolSources = new Map([
    ['asset_catalog', { pluginId: 'host', version: '0.0.86' }],
    ['asset_search', { pluginId: 'host', version: '0.0.86' }],
  ])
  const skillSources = new Map([['office', { pluginId: 'bot-plugin:office', version: '1.0.0' }]])
  const rt = {
    ctx,
    home,
    dshHome: join(root, 'dsh-home'),
    statePath: join(home, 'state.json'),
    teamTools: [],
    defaults: { mainName: 'Chief', mainRole: 'Chief of Staff' },
    warn: (tpl, ...args) => { warnings.push([tpl, ...args].map(String).join(' ')) },
    info: () => {},
    readOnly: () => undefined,
    teamFolder: () => teamDir,
    defaultTeamFolder: () => teamDir,
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) throw new Error(`Unknown session ${id}`)
      return agent
    },
    contextRuntime: { bumpEpoch: () => {} },
    reapplyToolMasks: () => {},
    followFolder: () => {},
    prepareBotPermission: async (bot, wanted) => ({ refresh: async () => {}, apply: () => { bot.permission = wanted; return Promise.resolve() }, dispose: () => {} }),
    permissionCatalog: () => ({ options: [{ value: 'read-only', name: 'read-only' }, { value: 'workspace-write', name: 'workspace-write' }], defaultPreset: 'workspace-write' }),
    secretsView: () => [],
    secretStoreStatus: () => ({ mode: 'plain', locked: false }),
    yieldToolTurn: () => {},
    cachedCatalog: () => [],
    cachedDefault: () => null,
    defaultRef: () => null,
    capabilityLibraryView: () => [],
    capabilityStatusesView: () => ({}),
    activityView: () => ({}),
    workView: () => ({}),
    roomWorkView: () => ({}),
    approvalsView: () => [],
    hiddenBuiltinTools: () => new Set(),
    isBotSession: id => ['m1-s', 'b1-s', 'b1-s2'].includes(id),
    isFolder: async () => true,
    real: async p => realpathSync(p),
    realBeyond: async p => p,
    guarded: async () => false,
    inData: async () => false,
    resolveModel: async ref => ref,
    resolveEffort: async (_m, e) => e,
    applyModel: async () => {},
    followEngine: async () => {},
    sessionModelScope: async (_s, scope) => scope,
    hasBotCapabilityTool: () => false,
    chatOwners: new Map([['m1-s', 'm1'], ['b1-s', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    externalOwners: new Map(),
    externalPastOwners: new Set(),
    toolSources: (name) => (toolSources.has(name) ? [structuredClone(toolSources.get(name))] : undefined),
    skillSources: (name) => (skillSources.has(name) ? structuredClone(skillSources.get(name)) : undefined),
    mcpSources: () => undefined,
    mcpServers: { list: () => [] },
    catalogSkills: () => [],
    loadSecrets: async () => {},
    syncModels: async () => {},
    bootstrap: async () => {},
    prepareStateCatalog: async () => {},
  }
  mkdirSync(rt.dshHome, { recursive: true })
  installStore(rt)
  installThreads(rt)
  installLedger(rt)
  installDelivery(rt)
  installFolders(rt)
  installExtraFolders(rt)
  installRoster(rt)
  installTools(rt)
  installChannel(rt)
  await rt.load()
  t.after(async () => { await rt.ledger?.flush?.() })

  const pendingDeliveries = []
  const origDeliver = rt.deliver
  rt.deliver = (...args) => {
    const p = origDeliver(...args)
    pendingDeliveries.push(p)
    return p
  }
  const flushDeliveries = async () => {
    while (pendingDeliveries.length > 0) await Promise.all(pendingDeliveries.splice(0))
  }

  const proposeTool = rt.teamTools.find(tool => tool.name === 'propose_bot_config')
  const callAnswer = async (id, approve) => {
    const res = await routes[ROUTE].fetch(new Request(`http://127.0.0.1${ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'bot-config-proposal-answer', payload: { id, approve } }),
    }))
    return res.json()
  }
  const textOfMsg = msg => msg.content.map(part => part.text ?? '').join('')

  // 1) Approve access proposal: wakes b1-s (not refusing delivery).
  await proposeTool.execute({
    reason: 'Read asset catalog',
    changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } },
  }, { agent: { id: 'b1-s' }, callId: 'c-real-1' })
  const p1 = rt.state.configProposals.b1.find(entry => entry.status === 'pending')
  assert.ok(p1)
  const r1 = await callAnswer(p1.id, true)
  assert.equal(r1.ok, true, JSON.stringify(r1))
  await flushDeliveries()
  assert.equal(warnings.some(w => w.includes('refusing delivery')), false, JSON.stringify(warnings))
  assert.equal(agents.get('b1-s').followups.length, 1)
  assert.equal(agents.get('b1-s').injects.length, 0)
  assert.equal(agents.get('b1-s').notes.length, 0)
  const m1 = agents.get('b1-s').followups[0].msg
  assert.equal(m1.source.kind, 'bot')
  assert.equal(m1.source.role, 'update')
  assert.notEqual(m1.source.silent, true)
  assert.equal(isSilentBotSource(m1.source), false)
  assert.equal(isContextOnlySource(m1.source), false)
  assert.match(textOfMsg(m1), /dsh:tool:asset_catalog/)
  assert.match(textOfMsg(m1), /Continue the pending task/i)

  // 2) Reject access proposal: still wakes b1-s with zero refusing-delivery warnings.
  await proposeTool.execute({
    reason: 'Search assets',
    changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog', 'dsh:tool:asset_search'] } },
  }, { agent: { id: 'b1-s' }, callId: 'c-real-2' })
  const p2 = rt.state.configProposals.b1.find(entry => entry.status === 'pending')
  assert.ok(p2)
  const r2 = await callAnswer(p2.id, false)
  assert.equal(r2.ok, true, JSON.stringify(r2))
  await flushDeliveries()
  assert.equal(warnings.some(w => w.includes('refusing delivery')), false, JSON.stringify(warnings))
  assert.equal(agents.get('b1-s').followups.length, 2)
  assert.equal(agents.get('b1-s').notes.length, 0)
  assert.match(textOfMsg(agents.get('b1-s').followups[1].msg), /rejected/i)

  // 3) Foreground part rollover between propose and approve: foreground:b1 routes to b1-s2.
  await proposeTool.execute({
    reason: 'Use office skill',
    changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog', 'dsh:skill:office'] } },
  }, { agent: { id: 'b1-s' }, callId: 'c-real-3' })
  const p3 = rt.state.configProposals.b1.find(entry => entry.status === 'pending')
  assert.ok(p3)
  rt.botOf('b1').sessionId = 'b1-s2'
  rt.chatOwners.delete('b1-s')
  rt.chatOwners.set('b1-s2', 'b1')
  const r3 = await callAnswer(p3.id, true)
  assert.equal(r3.ok, true, JSON.stringify(r3))
  await flushDeliveries()
  assert.equal(warnings.some(w => w.includes('refusing delivery')), false, JSON.stringify(warnings))
  assert.equal(agents.get('b1-s').followups.length, 2, 'old foreground part must not receive the wake-up')
  assert.equal(agents.get('b1-s2').followups.length, 1, 'new foreground part must receive the wake-up')
  assert.match(textOfMsg(agents.get('b1-s2').followups[0].msg), /dsh:skill:office/)

  // 4) Silent vs waking role:'update' classification.
  assert.equal(isSilentBotSource({ kind: 'bot', form: 'relay', role: 'update', silent: true }), true)
  assert.equal(isContextOnlySource({ kind: 'bot', form: 'relay', role: 'update', silent: true }), true)
  assert.equal(isSilentBotSource({ kind: 'bot', form: 'relay', role: 'update' }), false)
  assert.equal(isContextOnlySource({ kind: 'bot', form: 'relay', role: 'update' }), false)
})

test('mixed extraDirs + dshAccess/capabilities calls are refused without creating legacy cards; separate concurrent calls both approve cleanly', async (t) => {
  const { rt, extraDir, calls, execTool, callChannel } = makeHarness(t)
  await rt.load()
  rt.ctx.tools = {
    getAll: () => [{ name: 'asset_catalog', description: 'Catalog' }],
  }
  rt.toolSources = name => (name === 'asset_catalog'
    ? [{ pluginId: 'test-assets', version: '1.0.0', tool: name }]
    : undefined)
  calls.yields.length = 0

  for (const [label, sessionId, extraArgs] of [
    ['main-mixed-dsh', 'm1', { bot: 'b1', changes: { extraDirs: [extraDir], dshAccess: { selected: ['dsh:tool:asset_catalog'] } } }],
    ['main-mixed-cap', 'm1', { bot: 'b1', changes: { extraDirs: [extraDir], capabilities: ['shared:skill:guide'] } }],
    ['worker-mixed-dsh', 'b1', { changes: { extraDirs: [extraDir], dshAccess: { selected: ['dsh:tool:asset_catalog'] } } }],
    ['worker-mixed-cap', 'b1', { changes: { extraDirs: [extraDir], capabilities: ['shared:skill:guide'] } }],
  ]) {
    const reply = await execTool({ reason: 'Grant folder and tools', ...extraArgs }, { sessionId, callId: `c-${label}` })
    assert.match(reply, /do not combine/i, `${label}: ${reply}`)
    assert.match(reply, /separate/i, `${label}: ${reply}`)
  }
  assert.deepEqual(rt.state.configProposals, {})
  assert.equal(calls.yields.length, 0)
  assert.equal(rt.botOf('b1').extraDirs, undefined)
  assert.deepEqual(rt.botOf('b1').dshAccess.selected, [])

  const [dirReply, accessReply] = await Promise.all([
    execTool({ reason: 'Grant extra folder', changes: { extraDirs: [extraDir] } }, { sessionId: 'b1', callId: 'c-split-dir' }),
    execTool({ reason: 'Grant catalog tool', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } } }, { sessionId: 'b1', callId: 'c-split-access' }),
  ])
  assert.match(dirReply, /awaiting user approval/i)
  assert.match(accessReply, /awaiting user approval/i)

  const cards = publicProposalsView(rt.state, publicConfigProposal).b1 ?? []
  assert.equal(cards.length, 2)
  assert.equal(cards.some(card => card.kind === 'legacy'), false)
  const configCard = cards.find(card => card.kind === 'config')
  const accessCard = cards.find(card => card.kind === 'access')
  assert.ok(configCard, `expected config card in ${JSON.stringify(cards)}`)
  assert.ok(accessCard, `expected access card in ${JSON.stringify(cards)}`)

  const dirRes = await callChannel('bot-config-proposal-answer', { id: configCard.id, approve: true })
  assert.equal(dirRes.ok, true, JSON.stringify(dirRes))
  assert.equal(dirRes.value.applied, true)
  const accessRes = await callChannel('bot-config-proposal-answer', { id: accessCard.id, approve: true, version: accessCard.version })
  assert.equal(accessRes.ok, true, JSON.stringify(accessRes))
  assert.equal(accessRes.value.applied, true)

  assert.deepEqual(rt.botOf('b1').extraDirs, [extraDir])
  assert.deepEqual(rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])
})

test('main Bot concurrent split proposals, failed cross-Bot save rollback, and external wait failure rollback stay consistent', async (t) => {
  const { rt, home, extraDir, calls, execTool, callChannel } = makeHarness(t)
  await rt.load()
  rt.state.bots.b2 = {
    id: 'b2',
    sessionId: 'b2',
    name: 'Worker2',
    role: 'Engineer',
    instructions: 'Build more things',
    permission: 'read-only',
    dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
    createdAt: 3,
  }
  rt.chatOwners.set('b2', 'b2')
  rt.ctx.tools = {
    getAll: () => [{ name: 'asset_catalog', description: 'Catalog' }],
  }
  rt.toolSources = name => (name === 'asset_catalog'
    ? [{ pluginId: 'test-assets', version: '1.0.0', tool: name }]
    : undefined)
  await rt.save()

  // 1) Ordinary Bot issues two concurrent separate calls (extraDirs + dshAccess.selected) and approves both;
  // Chief's admitted folder/pool changes apply directly without approval cards.
  const [mDirReply, mAccessReply] = await Promise.all([
    execTool({ reason: 'Worker requests extra folder', changes: { extraDirs: [extraDir] } }, { sessionId: 'b1', callId: 'c-b1-dir' }),
    execTool({ reason: 'Worker requests catalog tool', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:tool:asset_catalog'] } } }, { sessionId: 'b1', callId: 'c-b1-access' }),
  ])
  assert.match(mDirReply, /awaiting user approval/i)
  assert.match(mAccessReply, /awaiting user approval/i)
  const b1Cards = publicProposalsView(rt.state, publicConfigProposal).b1 ?? []
  assert.equal(b1Cards.length, 2)
  assert.equal(b1Cards.some(card => card.kind === 'legacy'), false)
  const b1ConfigCard = b1Cards.find(card => card.kind === 'config')
  const b1AccessCard = b1Cards.find(card => card.kind === 'access')
  assert.ok(b1ConfigCard)
  assert.ok(b1AccessCard)
  assert.equal((await callChannel('bot-config-proposal-answer', { id: b1ConfigCard.id, approve: true })).ok, true)
  assert.equal((await callChannel('bot-config-proposal-answer', { id: b1AccessCard.id, approve: true, version: b1AccessCard.version })).ok, true)
  assert.deepEqual(rt.botOf('b1').extraDirs, [extraDir])
  assert.deepEqual(rt.botOf('b1').dshAccess.selected, ['dsh:tool:asset_catalog'])

  // 2) Main Bot issues concurrent config proposals for b1 and b2 starting with no prior m1 list;
  // b1's save pauses, b2's save succeeds, then b1's save throws -> b2's proposal must remain intact.
  delete rt.state.configProposals.m1
  await rt.save()
  const origSave = rt.save
  let markB1Saving
  const b1Saving = new Promise(resolve => { markB1Saving = resolve })
  let releaseB1Save
  const b1Gate = new Promise(resolve => { releaseB1Save = resolve })
  let interceptedB1 = false
  rt.save = async (...args) => {
    const list = rt.state.configProposals?.m1 ?? []
    if (!interceptedB1 && list.some(entry => entry.botId === 'b1' && entry.callId === 'c-race-b1')) {
      interceptedB1 = true
      markB1Saving()
      await b1Gate
      throw new Error('Injected save failure for b1')
    }
    return origSave(...args)
  }
  const b1RacePromise = execTool({ bot: 'b1', reason: 'Update b1 permission', changes: { permission: 'workspace-write' } }, { sessionId: 'm1', callId: 'c-race-b1' })
  await b1Saving
  const b2RaceReply = await execTool({ bot: 'b2', reason: 'Update b2 permission', changes: { permission: 'workspace-write' } }, { sessionId: 'm1', callId: 'c-race-b2' })
  releaseB1Save()
  const b1RaceReply = await b1RacePromise
  rt.save = origSave

  assert.match(b1RaceReply, /Injected save failure for b1/)
  assert.match(b2RaceReply, /awaiting user approval/i)
  const raceList = rt.state.configProposals.m1 ?? []
  assert.equal(raceList.some(entry => entry.callId === 'c-race-b1'), false)
  assert.equal(raceList.some(entry => entry.callId === 'c-race-b2'), true)

  // 3) External session wait failure after rt.save() rolls back the persisted proposal and never yields.
  rt.state.configProposals = {}
  await rt.save()
  calls.yields.length = 0
  rt.externalOwners = new Map([
    ['ext-s1', { role: 'root', botId: 'b1', rootWorkId: 'w_ext_1', workId: 'w_ext_1', threadId: 'thr_1', sessionEpoch: 1 }],
  ])
  rt.coordDb = {
    readonly: false,
    isClosed: () => false,
    getWork: () => ({ workId: 'w_ext_1', botId: 'b1', externalRunId: 'run_1' }),
    isExternalRootStoppingOrTerminal: () => false,
    getWait: () => undefined,
    addWait: () => { throw new Error('Injected addWait failure') },
  }
  const extReply = await execTool(
    { reason: 'Grant extra dir from external thread', changes: { extraDirs: [extraDir] } },
    { sessionId: 'ext-s1', callId: 'c-ext-fail' },
  )
  assert.match(extReply, /Injected addWait failure/)
  assert.equal(calls.yields.length, 0)
  assert.deepEqual(rt.state.configProposals, {})
  const persistedAfterWaitFail = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(persistedAfterWaitFail.configProposals, {})
})
