import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  chiefBlockedReason,
  evaluateTool,
  isChiefBlockedTool,
} from '../src/host/bot-access-policy.js'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { executionBoundaryRefusal } from '../src/host/execution-boundary.js'
import { fileBoundaryRefusal } from '../src/host/file-boundary.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { privateWorkerTool } from '../src/host/workers.js'
import { fakeContext } from './fake-ctx.js'

function makeCoordinatorWorld(t, { withBrokenChiefWorkDir = false } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-chief-surface-')))
  const home = join(base, 'fake-home')
  const dshHome = join(home, '.dsh')
  const botHome = join(dshHome, 'dk-dsh-bots')
  const userDshHome = join(base, 'user-dsh-home')
  const teamDir = join(botHome, 'workspace')
  const ordinaryProject = join(home, 'projects', 'alpha')
  const registeredProject = join(base, 'registered-outside-home')
  const unregisteredOutside = join(base, 'unregistered-outside-home')
  const workerDir = join(base, 'worker-dir')

  for (const dir of [
    home,
    dshHome,
    botHome,
    userDshHome,
    teamDir,
    ordinaryProject,
    registeredProject,
    unregisteredOutside,
    workerDir,
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.config', 'gcloud'),
    join(home, '.config', 'my-app'),
    join(home, '.kube'),
    join(home, '.docker'),
    join(home, '.config', 'gh'),
    join(home, '.azure'),
    join(home, '.cargo'),
  ]) {
    mkdirSync(dir, { recursive: true })
  }

  writeFileSync(join(teamDir, 'team.txt'), 'team ok')
  writeFileSync(join(ordinaryProject, 'README.md'), 'alpha readme')
  writeFileSync(join(ordinaryProject, 'shot.png'), 'png')
  writeFileSync(join(ordinaryProject, 'spec.pdf'), 'pdf')
  writeFileSync(join(ordinaryProject, '.env.example'), 'FOO=example')
  writeFileSync(join(ordinaryProject, '.env.sample'), 'FOO=sample')
  writeFileSync(join(ordinaryProject, '.env.template'), 'FOO=template')
  writeFileSync(join(ordinaryProject, 'id_ed25519.pub'), 'ssh-ed25519 AAAA public')
  writeFileSync(join(ordinaryProject, '.env'), 'SECRET=1')
  writeFileSync(join(ordinaryProject, '.env.local'), 'SECRET=2')
  writeFileSync(join(ordinaryProject, '.env.production'), 'SECRET=3')
  writeFileSync(join(ordinaryProject, 'id_rsa'), 'PRIVATE')
  writeFileSync(join(ordinaryProject, 'id_dsa'), 'PRIVATE')
  writeFileSync(join(ordinaryProject, 'id_ecdsa'), 'PRIVATE')
  writeFileSync(join(ordinaryProject, 'id_ed25519'), 'PRIVATE')
  writeFileSync(join(ordinaryProject, 'tls.pem'), 'PEM')
  writeFileSync(join(ordinaryProject, 'private.key'), 'KEY')
  writeFileSync(join(ordinaryProject, 'store.p12'), 'P12')
  writeFileSync(join(ordinaryProject, 'store.pfx'), 'PFX')
  writeFileSync(join(registeredProject, 'index.js'), 'export const ok = true')
  writeFileSync(join(unregisteredOutside, 'secret.txt'), 'outside')
  writeFileSync(join(workerDir, 'own.txt'), 'worker own')
  writeFileSync(join(home, 'notes.txt'), 'top note')
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'SSH_KEY')
  writeFileSync(join(home, '.aws', 'credentials'), 'AWS_KEY')
  writeFileSync(join(home, '.gnupg', 'secring.gpg'), 'GPG_KEY')
  writeFileSync(join(home, '.config', 'gcloud', 'application_default_credentials.json'), 'GCP_KEY')
  writeFileSync(join(home, '.config', 'my-app', 'settings.json'), '{"theme":"dark"}')
  writeFileSync(join(home, '.kube', 'config'), 'KUBE_KEY')
  writeFileSync(join(home, '.docker', 'config.json'), 'DOCKER_KEY')
  writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'GH_TOKEN')
  writeFileSync(join(home, '.azure', 'credentials'), 'AZ_KEY')
  writeFileSync(join(home, '.cargo', 'credentials.toml'), 'CARGO_TOK')
  writeFileSync(join(home, '.npmrc'), '//registry/:_authToken=secret')
  writeFileSync(join(home, '.netrc'), 'password secret')
  writeFileSync(join(home, '.git-credentials'), 'git-credentials-fixture')
  writeFileSync(join(home, '.pypirc'), 'password = secret')
  writeFileSync(join(dshHome, 'dsh.json'), '{}')
  writeFileSync(join(botHome, 'state.json'), '{}')
  writeFileSync(join(botHome, 'secrets.json'), '{}')
  writeFileSync(join(botHome, 'coordination.sqlite'), 'db')
  writeFileSync(join(botHome, 'api-token'), 'tok')
  writeFileSync(join(userDshHome, 'config.json'), '{}')
  writeFileSync(join(teamDir, 'state.json'), '{}')

  // Symlink, dangling symlink, and hardlink escape traps inside the ordinary project.
  symlinkSync(join(home, '.ssh', 'id_ed25519'), join(ordinaryProject, 'link-to-ssh'))
  symlinkSync(join(botHome, 'state.json'), join(ordinaryProject, 'link-to-state'))
  symlinkSync(join(home, '.ssh', 'not-created-yet'), join(ordinaryProject, 'dangling-ssh'))
  symlinkSync(join(botHome, 'not-created-yet.json'), join(ordinaryProject, 'dangling-state'))
  symlinkSync(join(unregisteredOutside, 'secret.txt'), join(ordinaryProject, 'link-to-outside'))
  linkSync(join(ordinaryProject, '.env'), join(ordinaryProject, 'hardlink-env'))

  const prevHome = process.env.HOME
  const prevUserDsh = process.env.DS_BOT_USER_DSH_HOME
  const prevDsh = process.env.DSH_HOME
  const prevBot = process.env.DS_BOT_HOME
  process.env.HOME = home
  process.env.DS_BOT_USER_DSH_HOME = userDshHome
  delete process.env.DSH_HOME
  delete process.env.DS_BOT_HOME
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserDsh === undefined) delete process.env.DS_BOT_USER_DSH_HOME
    else process.env.DS_BOT_USER_DSH_HOME = prevUserDsh
    if (prevDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDsh
    if (prevBot === undefined) delete process.env.DS_BOT_HOME
    else process.env.DS_BOT_HOME = prevBot
    rmSync(base, { recursive: true, force: true })
  })

  const state = {
    mainBotIds: ['chief'],
    teamWorkDir: teamDir,
    bots: {
      chief: {
        id: 'chief',
        name: 'Chief',
        sessionId: 'chief-dm',
        ...(withBrokenChiefWorkDir ? { workDir: join(base, 'deleted-dir') } : {}),
        extraDirs: [],
        dshAccess: {
          mode: 'restrict',
          skills: true,
          deny: [],
          allow: [],
          selected: [
            'dsh:tool:read',
            'dsh:tool:read_image',
            'dsh:tool:glob',
            'dsh:tool:grep',
            'dsh:tool:document_render',
            'dsh:tool:web_search',
            'dsh:tool:web_fetch',
            'dsh:tool:present',
            'dsh:tool:write',
            'dsh:tool:edit',
            'dsh:tool:apply_patch',
            'dsh:tool:str_replace_editor',
            'dsh:tool:document_convert',
            'dsh:tool:document_recalculate',
            'dsh:tool:bash',
            'dsh:tool:pwsh',
            'dsh:tool:browser',
            'dsh:tool:mcp_browser',
            'dsh:tool:phone',
            'dsh:tool:read_browser',
            'dsh:tool:open_browser',
            'dsh:tool:browser_click',
            'dsh:tool:ego_navigate',
            'dsh:tool:chrome_tabs',
            'dsh:tool:devtools_evaluate',
            'dsh:tool:computer_click',
            'dsh:tool:cua',
            'dsh:tool:dsh-cua',
            'dsh:mcp:iphone_use:mcp__iphone_use__tap',
            'dsh:mcp:android_use:mcp__android_use__swipe',
            'dsh:mcp:pw:mcp__pw__browser_click',
            'dsh:mcp:dev:mcp__dev__phone',
          ],
        },
      },
      worker: {
        id: 'worker',
        name: 'Coder',
        sessionId: 'worker-dm',
        workDir: workerDir,
        extraDirs: [],
        dshAccess: {
          mode: 'restrict',
          skills: true,
          deny: [],
          allow: [],
          selected: [
            'dsh:tool:read',
            'dsh:tool:write',
            'dsh:tool:edit',
            'dsh:tool:apply_patch',
            'dsh:tool:bash',
            'dsh:tool:pwsh',
            'dsh:tool:browser_click',
            'dsh:tool:computer_click',
          ],
        },
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Dev',
        sessionId: 'r1-relay',
        members: ['chief', 'worker'],
        workDir: teamDir,
        sessions: { chief: 'chief-grp', worker: 'worker-grp' },
      },
    },
    sharedDirs: [],
  }

  const chatOwners = new Map([['chief-dm', 'chief'], ['worker-dm', 'worker']])
  const groupOwners = new Map([
    ['chief-grp', { roomId: 'r1', botId: 'chief' }],
    ['worker-grp', { roomId: 'r1', botId: 'worker' }],
  ])
  const taskOwners = new Map([['chief-task', { botId: 'chief', taskId: 't1' }]])
  const ctx = fakeContext({
    services: {
      workspaceRegistry: {
        list: () => [{ id: 'ws-reg', defaultEnvironmentId: 'env-reg' }],
        environments: {
          mainDirectory: envId => (envId === 'env-reg' ? registeredProject : undefined),
        },
      },
    },
  })
  t.after(() => ctx.dispose())

  const rt = {
    ctx,
    dshHome,
    home: botHome,
    state,
    chatOwners,
    groupOwners,
    taskOwners,
    isMain: id => state.mainBotIds.includes(id),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    selfOf: sid => chatOwners.get(sid) ?? groupOwners.get(sid)?.botId ?? taskOwners.get(sid)?.botId,
    isBotSession: sid => chatOwners.has(sid) || groupOwners.has(sid) || taskOwners.has(sid),
    teamFolder: () => teamDir,
    extraDirsOf: ({ botId }) => state.bots[botId]?.extraDirs ?? [],
    sessionFolder: session => {
      const id = session?.id
      if (groupOwners.has(id)) return state.rooms[groupOwners.get(id).roomId]?.workDir
      if (chatOwners.has(id)) return state.bots[chatOwners.get(id)]?.workDir ?? teamDir
      return undefined
    },
    readOnly: () => undefined,
  }

  return {
    base,
    home,
    dshHome,
    botHome,
    userDshHome,
    teamDir,
    ordinaryProject,
    registeredProject,
    unregisteredOutside,
    workerDir,
    rt,
    state,
  }
}

const BLOCKED_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'document_convert',
  'document_recalculate',
  'bash',
  'pwsh',
  VAULT_SHELL_TOOL,
  'browser',
  'mcp_browser',
  'phone',
  'read_browser',
  'open_browser',
  'browser_click',
  'ego_navigate',
  'ego-click',
  'chrome_tabs',
  'devtools_evaluate',
  'computer_click',
  'mcp__iphone_use__tap',
  'mcp__android_use__swipe',
  'mcp__pw__browser_click',
  'mcp__dev__phone',
  'cua',
  'cua_run_code',
  'dsh-cua',
]

test('Chief dual-layer blocks writes, edits, shells, browser, and device tools across DM, group, and task sessions', async (t) => {
  const { rt } = makeCoordinatorWorld(t)
  const owned = new Set([
    'list_bots', 'create_bot', 'update_bot', 'stop_bot', 'delegate_work', 'cancel_work', 'note_bot',
    'list_external_runs', 'cancel_external_run', 'resolve_external_input',
    'create_group', 'update_group', 'delete_group', 'post_to_group', 'group_goal',
    'list_capabilities', 'attach_capability', 'detach_capability', 'save_capability', 'delete_capability',
    'propose_bot_config', 'list_bot_models', 'read_own_chat', 'read_group_chat', 'show_view', 'ask_user',
    'present', 'memory_list', 'memory_read', 'memory_write', 'memory_delete', VAULT_SHELL_TOOL,
  ])
  rt.teamTools = [...owned].map(name => ({ name }))

  for (const sessionId of ['chief-dm', 'chief-grp', 'chief-task']) {
    const held = { isolated: true, added: owned }
    for (const tool of BLOCKED_TOOLS) {
      assert.equal(isChiefBlockedTool(tool), true, `expected ${tool} to be flagged as Chief-blocked`)
      const decision = evaluateTool(rt, sessionId, tool, { held, requireScoped: true, honorTaskPrefixSchema: true })
      assert.equal(decision.allow, false, `${sessionId} must hide/deny ${tool}`)
      assert.equal(decision.reason, chiefBlockedReason(tool))
      const boundary = await executionBoundaryRefusal(rt, sessionId, {
        name: tool,
        arguments: {},
        agent: { id: sessionId, session: { id: sessionId } },
      })
      assert.equal(boundary, chiefBlockedReason(tool), `${sessionId} execution boundary must refuse ${tool}`)
    }
  }

  // PTC transport root name is NOT classified as a Chief-blocked execution tool.
  assert.equal(isChiefBlockedTool('run_code'), false)

  // Preserved read-only, web, UI, and governance tools remain allowed for Chief in DM.
  const chiefHeld = { isolated: true, added: owned }
  // MCP-namespaced file-write and shell execution tools are also blocked on Chief while read-only MCP stays allowed.
  for (const mcpBlocked of ['mcp__files__write_file', 'mcp__files__apply_patch', 'mcp__ops__bash', 'mcp__ops__run_command']) {
    assert.equal(isChiefBlockedTool(mcpBlocked), true, `expected ${mcpBlocked} blocked for Chief`)
    const decision = evaluateTool(rt, 'chief-dm', mcpBlocked, { held: chiefHeld, requireScoped: true })
    assert.equal(decision.allow, false, `Chief must deny ${mcpBlocked}`)
    const boundary = await executionBoundaryRefusal(rt, 'chief-dm', {
      name: mcpBlocked,
      arguments: {},
      agent: { id: 'chief-dm', session: { id: 'chief-dm' } },
    })
    assert.equal(boundary, chiefBlockedReason(mcpBlocked), `Chief boundary must refuse ${mcpBlocked}`)
  }
  assert.equal(isChiefBlockedTool('mcp__docs__search'), false)
  for (const allowed of [
    'read', 'read_image', 'glob', 'grep', 'document_render',
    'web_search', 'web_fetch', 'present',
    'list_bots', 'create_bot', 'update_bot', 'stop_bot', 'delegate_work', 'cancel_work', 'note_bot',
    'list_external_runs', 'cancel_external_run', 'resolve_external_input',
    'create_group', 'update_group', 'delete_group', 'post_to_group', 'group_goal',
    'list_capabilities', 'attach_capability', 'detach_capability', 'save_capability', 'delete_capability',
    'propose_bot_config', 'list_bot_models', 'read_own_chat', 'read_group_chat', 'show_view', 'ask_user',
    'memory_list', 'memory_read', 'memory_write', 'memory_delete',
  ]) {
    const decision = evaluateTool(rt, 'chief-dm', allowed, { held: chiefHeld, requireScoped: true })
    assert.equal(decision.allow, true, `Chief must retain ${allowed}`)
  }

  // Ordinary Bot retains full tool surface.
  const workerHeld = { isolated: true, added: new Set(['delegate_work', 'ask_user']) }
  for (const tool of ['read', 'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'browser_click', 'computer_click']) {
    const decision = evaluateTool(rt, 'worker-dm', tool, { held: workerHeld, requireScoped: true })
    assert.equal(decision.allow, true, `ordinary Bot must retain ${tool}`)
  }
})

test('private_worker allows read/list/lifecycle for Chief while refusing write mode (including send/resume on existing write worker)', async (t) => {
  const { rt } = makeCoordinatorWorld(t)
  const calls = []
  const runtime = {
    snapshot: botId => ({
      items: [{ id: `item-${botId}` }],
      workers: [
        { id: 'w-read', botId, mode: 'read', status: 'idle' },
        { id: 'w-write', botId, mode: 'write', status: 'paused' },
      ],
      runs: [],
    }),
    command: async (botId, input) => {
      calls.push({ botId, input })
      return { worker: { id: input.workerId ?? 'w-new', status: 'queued' } }
    },
  }
  const tool = privateWorkerTool({ ...rt, load: async () => {} }, runtime)
  const chiefExec = { agent: { id: 'chief-dm', session: { id: 'chief-dm' } } }
  const workerExec = { agent: { id: 'worker-dm', session: { id: 'worker-dm' } } }

  // Chief allowed actions.
  assert.deepEqual(JSON.parse(await tool.execute({ action: 'list' }, chiefExec)).items, [{ id: 'item-chief' }])
  await tool.execute({ action: 'create', title: 'Inspect', prompt: 'Look around' }, chiefExec)
  await tool.execute({ action: 'create', title: 'Inspect 2', prompt: 'Look around', mode: 'read' }, chiefExec)
  await tool.execute({ action: 'send', workerId: 'w-read', prompt: 'Continue' }, chiefExec)
  await tool.execute({ action: 'pause', workerId: 'w-read' }, chiefExec)
  await tool.execute({ action: 'resume', workerId: 'w-read' }, chiefExec)
  await tool.execute({ action: 'stop', workerId: 'w-read' }, chiefExec)
  await tool.execute({ action: 'close', itemId: 'item-chief' }, chiefExec)
  assert.equal(calls.length, 7)

  // Chief refused write-mode actions.
  for (const args of [
    { action: 'create', title: 'Edit', prompt: 'Write file', mode: 'write' },
    { action: 'send', workerId: 'w-read', prompt: 'Write file', mode: 'write' },
    { action: 'send', workerId: 'w-write', prompt: 'Keep writing' },
    { action: 'resume', workerId: 'w-write' },
  ]) {
    await assert.rejects(
      tool.execute(args, chiefExec),
      error => error?.code === 'bot/refused' && /delegate_work/i.test(error.message),
      `Chief must refuse ${JSON.stringify(args)}`,
    )
  }
  assert.equal(calls.length, 7)

  // Ordinary Bot write-mode remains allowed.
  await tool.execute({ action: 'create', title: 'Edit', prompt: 'Write file', mode: 'write' }, workerExec)
  assert.equal(calls.length, 8)
})

test('Chief cross-project read-only reach allows registered workspaces and ordinary homedir dirs without extraDirs while strictly refusing data roots and credentials', (t) => {
  const { rt, home, dshHome, botHome, userDshHome, teamDir, ordinaryProject, registeredProject, unregisteredOutside, workerDir } = makeCoordinatorWorld(t)
  const call = (name, args) => ({ name, arguments: args })

  // Registered workspace outside homedir + ordinary project under homedir + templates/pub keys.
  for (const [toolName, args] of [
    ['read', { file_path: join(registeredProject, 'index.js') }],
    ['read', { file_path: join(ordinaryProject, 'README.md') }],
    ['read_image', { file_path: join(ordinaryProject, 'shot.png') }],
    ['document_render', { path: join(ordinaryProject, 'spec.pdf') }],
    ['glob', { path: ordinaryProject, pattern: '**/*.md' }],
    ['grep', { path: registeredProject, pattern: 'export' }],
    ['read', { file_path: join(ordinaryProject, '.env.example') }],
    ['read', { file_path: join(ordinaryProject, '.env.sample') }],
    ['read', { file_path: join(ordinaryProject, '.env.template') }],
    ['read', { file_path: join(ordinaryProject, 'id_ed25519.pub') }],
    ['read', { file_path: join(home, '.config', 'my-app', 'settings.json') }],
    ['read', { file_path: join(teamDir, 'team.txt') }],
    ['glob', { path: teamDir, pattern: '**/*.txt' }],
    ['read', { file_path: join(home, 'notes.txt') }],
  ]) {
    assert.equal(fileBoundaryRefusal(rt, 'chief-dm', call(toolName, args)), undefined, `Chief read should allow ${toolName} ${JSON.stringify(args)}`)
  }

  // Host data roots, credentials, keys, non-template .env, symlinks, dangling symlinks, hardlinks, and broad searches are denied.
  for (const [toolName, args] of [
    ['read', { file_path: join(dshHome, 'dsh.json') }],
    ['read', { file_path: join(botHome, 'state.json') }],
    ['read', { file_path: join(botHome, 'secrets.json') }],
    ['read', { file_path: join(botHome, 'coordination.sqlite') }],
    ['read', { file_path: join(botHome, 'api-token') }],
    ['read', { file_path: join(userDshHome, 'config.json') }],
    ['read', { file_path: join(teamDir, 'state.json') }],
    ['read', { file_path: join(home, '.ssh', 'id_ed25519') }],
    ['read', { file_path: join(home, '.aws', 'credentials') }],
    ['read', { file_path: join(home, '.gnupg', 'secring.gpg') }],
    ['read', { file_path: join(home, '.config', 'gcloud', 'application_default_credentials.json') }],
    ['read', { file_path: join(home, '.kube', 'config') }],
    ['read', { file_path: join(home, '.docker', 'config.json') }],
    ['read', { file_path: join(home, '.config', 'gh', 'hosts.yml') }],
    ['read', { file_path: join(home, '.azure', 'credentials') }],
    ['read', { file_path: join(home, '.cargo', 'credentials.toml') }],
    ['read', { file_path: join(home, '.npmrc') }],
    ['read', { file_path: join(home, '.netrc') }],
    ['read', { file_path: join(home, '.git-credentials') }],
    ['read', { file_path: join(home, '.pypirc') }],
    ['read', { file_path: join(ordinaryProject, '.env') }],
    ['read', { file_path: join(ordinaryProject, '.env.local') }],
    ['read', { file_path: join(ordinaryProject, '.env.production') }],
    ['read', { file_path: join(ordinaryProject, 'id_rsa') }],
    ['read', { file_path: join(ordinaryProject, 'id_dsa') }],
    ['read', { file_path: join(ordinaryProject, 'id_ecdsa') }],
    ['read', { file_path: join(ordinaryProject, 'id_ed25519') }],
    ['read', { file_path: join(ordinaryProject, 'tls.pem') }],
    ['read', { file_path: join(ordinaryProject, 'private.key') }],
    ['read', { file_path: join(ordinaryProject, 'store.p12') }],
    ['read', { file_path: join(ordinaryProject, 'store.pfx') }],
    ['read', { file_path: join(ordinaryProject, 'link-to-ssh') }],
    ['read', { file_path: join(ordinaryProject, 'link-to-state') }],
    ['read', { file_path: join(ordinaryProject, 'dangling-ssh') }],
    ['read', { file_path: join(ordinaryProject, 'dangling-state') }],
    ['read', { file_path: join(ordinaryProject, 'link-to-outside') }],
    ['read', { file_path: join(ordinaryProject, 'hardlink-env') }],
    ['read', { file_path: join(ordinaryProject, '..', '.ssh', 'id_ed25519') }],
    ['read', { file_path: join(unregisteredOutside, 'secret.txt') }],
    ['glob', { path: home, pattern: '**/*' }],
    ['grep', { path: join(home, '.config'), pattern: 'key' }],
    ['glob', { path: ordinaryProject, pattern: '.env' }],
    ['glob', { path: ordinaryProject, pattern: '**/*.pem' }],
    ['glob', { path: ordinaryProject, pattern: '~/.ssh/*' }],
    ['present', { files: [{ path: join(registeredProject, 'index.js') }] }],
  ]) {
    const refusal = fileBoundaryRefusal(rt, 'chief-dm', call(toolName, args))
    assert.equal(typeof refusal, 'string', `Chief must be refused for ${toolName} ${JSON.stringify(args)}`)
  }

  // Ordinary Bot strict authorizedFolders isolation remains unchanged.
  assert.equal(fileBoundaryRefusal(rt, 'worker-dm', call('read', { file_path: join(workerDir, 'own.txt') })), undefined)
  assert.match(fileBoundaryRefusal(rt, 'worker-dm', call('read', { file_path: join(ordinaryProject, 'README.md') })), /File access denied/)
  assert.match(fileBoundaryRefusal(rt, 'worker-dm', call('read', { file_path: join(registeredProject, 'index.js') })), /File access denied/)

  // Unknown session stays fail-closed.
  assert.match(fileBoundaryRefusal(rt, 'unknown-session', call('read', { file_path: join(ordinaryProject, 'README.md') })), /File access denied/)
})

test('Chief with broken configured workDir still reads absolute cross-project files while refusing relative paths', (t) => {
  const { rt, ordinaryProject } = makeCoordinatorWorld(t, { withBrokenChiefWorkDir: true })
  assert.equal(fileBoundaryRefusal(rt, 'chief-dm', { name: 'read', arguments: { file_path: join(ordinaryProject, 'README.md') } }), undefined)
  assert.match(fileBoundaryRefusal(rt, 'chief-dm', { name: 'read', arguments: { file_path: 'README.md' } }), /File access denied/)
  assert.match(fileBoundaryRefusal(rt, 'chief-dm', { name: 'glob', arguments: { path: '.', pattern: '*.md' } }), /File access denied/)
})

test('prompt rules keep shared TEAM_RULES byte-identical and enforce pure-coordinator guidance on Chief', (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  installPrompt({
    ctx,
    selfOf: id => id,
    botOf: id => ({ chief: { name: 'Chief' }, worker: { name: 'Coder' } }[id]),
    roomOf: () => undefined,
    isMain: id => id === 'chief',
  })
  const rulesChief = ctx.sections.get('bot-team-rules').text({ agent: { id: 'chief' } })
  const rulesWorker = ctx.sections.get('bot-team-rules').text({ agent: { id: 'worker' } })
  assert.equal(rulesChief, rulesWorker)
  const idChief = ctx.sections.get('bot-identity').text({ agent: { id: 'chief' } })
  assert.doesNotMatch(idChief, /more than one Main Bot/i)
  assert.doesNotMatch(idChief, /Handle quick looks, short answers, and small fixes directly/i)
  assert.match(idChief, /delegate/i)
  assert.match(idChief, /ordinary Bots/i)
  assert.match(idChief, /reuse/i)
  assert.match(idChief, /Never take over another Bot's work/i)
  assert.ok(homedir().length > 0)
})

test('gpt63 regression: Chief registered private_worker schema exposes read-only mode enum while ordinary Bots keep read and write', async (t) => {
  const { createRuntime } = await import('../index.js')
  const { mkdtempSync: mkd } = await import('node:fs')
  const home = mkd(join(tmpdir(), 'dsb-pw-schema-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', sessionId: 'chief-dm', name: 'Chief', createdAt: 1 },
      worker: { id: 'worker', sessionId: 'worker-dm', name: 'Coder', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, diagnosticsFile: false })
  t.after(async () => {
    try { rt.existingCoordDb?.()?.close?.() } catch { /* ignore */ }
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const makeScopeAgent = (sid) => {
    const registered = new Map()
    const agent = {
      id: sid,
      session: { id: sid },
      ctx: {
        tools: {
          register: (def) => { registered.set(def.name, def); return () => registered.delete(def.name) },
          restrict: () => () => {},
          guard: () => () => {},
          names: () => ({ all: new Set(), restrictable: new Set() }),
          getAll: () => [],
        },
        effect: () => () => {},
        on: () => () => {},
      },
    }
    return { agent, registered }
  }
  const chiefScope = makeScopeAgent('chief-dm')
  const workerScope = makeScopeAgent('worker-dm')
  const prevTools = ctx.tools
  ctx.tools = { names: () => ({ all: new Set(), restrictable: new Set() }), getAll: () => [] }
  try {
    // 1. Registered at agent/created via shareBotTools (replace existing if already present).
    for (const listener of ctx.listeners.get('agent/created') ?? []) {
      await listener({ agent: chiefScope.agent })
      await listener({ agent: workerScope.agent })
    }
    rt.removeTeamTool?.('private_worker')
    rt.addTeamTool(privateWorkerTool(rt, { snapshot: () => ({ items: [], workers: [], runs: [] }), command: async () => ({}) }))
  } finally {
    ctx.tools = prevTools
  }
  assert.deepEqual(chiefScope.registered.get('private_worker')?.parameters?.properties?.mode?.enum, ['read'])
  assert.deepEqual(workerScope.registered.get('private_worker')?.parameters?.properties?.mode?.enum, ['read', 'write'])
})
