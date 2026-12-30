import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { WORKER_SESSION_PREFIX, assertWorkerCanRun, evaluateWorkerTool, installWorkerGuard } from '../src/host/worker-guard.js'
import { resolveWorkerDirectory } from '../src/host/worker-directory.js'

const WRITE_TOOLS = ['write', 'edit', 'apply_patch']
const READ_TOOLS = ['read', 'read_image', 'glob', 'grep']
// run_code is reserved for the PTC program entry and cannot be registered as a
// plain tool; the guard's synchronous check covers that reservation directly.
const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS, 'shell', 'subagent', 'list_agents', 'bash']

function makeTool(name, ran) {
  return defineTool({
    name,
    description: `test ${name}`,
    parameters: {
      file_path: { type: 'string' },
      path: { type: 'string' },
      pattern: { type: 'string' },
      include: { type: 'string' },
      input: { type: 'string' },
      sandbox_permissions: { type: 'string' },
      justification: { type: 'string' },
      command: { type: 'string' },
      code: { type: 'string' },
      prompt: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async (args) => {
      ran.push({ name, args })
      return `${name}:ok`
    },
  })
}

async function setup(t, { mode = 'write', cwd, allowed = ALL_TOOLS } = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-worker-guard-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const workspace = join(temp, 'workspace')
  const botDir = join(workspace, 'bot')
  const outside = join(temp, 'outside')
  const data = join(temp, 'data')
  const dshHome = join(data, 'dsh')
  const home = join(data, 'home')
  for (const dir of [botDir, outside, dshHome, home, join(botDir, 'src'), join(botDir, '.git')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(botDir, 'inside.txt'), 'inside')
  writeFileSync(join(botDir, 'src', 'a.txt'), 'needle inside')
  writeFileSync(join(botDir, '.git', 'config'), 'git-secret')
  writeFileSync(join(outside, 'secret.txt'), 'outside-secret')
  writeFileSync(join(dshHome, 'secret.txt'), 'dsh-secret')
  writeFileSync(join(home, 'secret.txt'), 'home-secret')

  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  t.after(async () => ctx.fiber.dispose())
  let tools
  await ctx.plugin({ inject: ['tools'], apply(inner) { tools = inner.tools } })
  const ran = []
  for (const name of ALL_TOOLS) tools.register(makeTool(name, ran))

  const bot = { id: 'bot-a', sessionId: 'owner-session', name: 'A', workDir: botDir, extraDirs: [] }
  const bots = new Map([[bot.id, bot]])
  const allowedNames = new Set(allowed)
  const workers = new Map()
  const sessionHeaders = new Map()
  const query = { botId: bot.id }
  const rt = {
    ctx,
    dshHome,
    home,
    teamFolder: workspace,
    botOf: id => bots.get(id),
    chatOf: id => (id === bot.id ? bot.sessionId : undefined),
    selfOf: sid => (sid === bot.sessionId ? bot.id : undefined),
    botToolAllowed: (_sid, name) => allowedNames.has(name),
    botAccessPolicy: { evaluateTool: (_sid, name) => ({ allow: allowedNames.has(name) }) },
    extraDirsOf: () => [],
    workerOf: sid => workers.get(sid),
    workerDirectoryQuery: query,
    sessionFolder: session => session?.header?.cwd,
  }
  const guard = installWorkerGuard(rt)
  const workerId = sid => ({ id: 'worker-1', botId: bot.id, cwd: cwd ?? botDir, mode, sessionId: sid })
  const addWorker = (sid = WORKER_SESSION_PREFIX + 'w1', fields = {}) => {
    const worker = { ...workerId(sid), ...fields }
    workers.set(sid, worker)
    return worker
  }
  const agentOf = sid => ({
    id: sid,
    session: { id: sid, ...(sessionHeaders.has(sid) ? { header: { cwd: sessionHeaders.get(sid) } } : {}) },
  })
  let call = 0
  const run = async (sid, name, args = {}) => {
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: `call-${++call}`, name, arguments: JSON.stringify(args) }],
      agent: agentOf(sid),
      signal: new AbortController().signal,
    })
    return batch.results[0].result
  }
  const text = result => (result.content ?? []).map(block => block.text ?? '').join('\n')
  const allowedRun = async (sid, name, args = {}) => {
    const result = await run(sid, name, args)
    assert.equal(result.isError, false, `${name} should run: ${text(result)}`)
    assert.match(text(result), new RegExp(`${name}:ok`))
  }
  const deniedRun = async (sid, name, args = {}, pattern) => {
    const before = ran.length
    const result = await run(sid, name, args)
    assert.equal(result.isError, true, `${name} should be denied`)
    assert.match(text(result), /Private Worker access denied:/)
    if (pattern) assert.match(text(result), pattern)
    assert.equal(ran.length, before, `${name} must not reach its executor`)
  }
  const deniedRunCode = sid => {
    const denial = tools.checkGuards({ name: 'run_code', arguments: { code: 'x' }, agent: agentOf(sid) })
    assert.ok(denial, 'run_code should be denied by the synchronous guard')
    assert.match(denial.reason, /Private Worker access denied:/)
    assert.match(denial.reason, /not available to Workers/)
  }
  return { temp, ctx, rt, bot, bots, workers, sessionHeaders, ran, guard, botDir, workspace, outside, dshHome, home, allowedNames, addWorker, run, text, allowedRun, deniedRun, deniedRunCode, agentOf }
}

test('installWorkerGuard never throws on a legacy host; readiness gates Worker assertions', async () => {
  const legacy = {}
  const state = installWorkerGuard(legacy)
  assert.equal(state.ready, false)
  assert.equal(legacy.workerGuard.ready, false)
  assert.match(state.reason, /does not expose/)

  const half = { ctx: { tools: { guard: () => () => {} } } }
  const halfState = installWorkerGuard(half)
  assert.equal(halfState.ready, false)
  assert.equal(half.ctx.tools.guard, half.ctx.tools.guard)

  const noRuntime = installWorkerGuard(undefined)
  assert.equal(noRuntime.ready, false)
  assert.match(noRuntime.reason, /unavailable/)

  await assert.rejects(
    () => assertWorkerCanRun(legacy, WORKER_SESSION_PREFIX + 'w1', { id: 'w', botId: 'bot-a', cwd: '/tmp', mode: 'read' }),
    error => error.code === 'worker-guard/denied' && /backend guard is not ready/.test(error.message),
  )
})

test('real DSH tool hooks leave non-Worker Sessions untouched until readiness is false', async t => {
  const env = await setup(t)
  assert.equal(env.guard.ready, true)
  await env.allowedRun('plain-session', 'write', { file_path: join(env.botDir, 'inside.txt') })
  await env.allowedRun('plain-session', 'shell', { command: 'anything' })
  assert.equal(env.ran.length, 2)
})

test('read mode allows only read-only tools inside cwd and enforces current owner permission', async t => {
  const env = await setup(t, { mode: 'read' })
  const sid = WORKER_SESSION_PREFIX + 'r1'
  env.addWorker(sid, { mode: 'read' })
  await env.allowedRun(sid, 'read', { file_path: join(env.botDir, 'inside.txt') })
  await env.allowedRun(sid, 'read', { file_path: 'inside.txt' })
  await env.allowedRun(sid, 'read_image', { file_path: 'inside.txt' })
  await env.allowedRun(sid, 'glob', { pattern: '**/*.txt', path: 'src' })
  await env.allowedRun(sid, 'grep', { pattern: 'needle', path: 'src' })
  for (const name of WRITE_TOOLS) await env.deniedRun(sid, name, { file_path: 'new.txt', input: '*** Begin Patch\n*** Add File: new.txt\n+x\n*** End Patch\n' }, /not allowed in a read-only Worker/)
  for (const name of ['shell', 'subagent', 'list_agents', 'bash']) await env.deniedRun(sid, name, { command: 'x', prompt: 'x' }, /not available to Workers/)
  env.deniedRunCode(sid)

  env.allowedNames.delete('read')
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /owning Bot is not allowed/)
  env.allowedNames.add('read')
  env.rt.botAccessPolicy.evaluateTool = () => ({ allow: false })
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /owning Bot policy denies/)
  env.rt.botAccessPolicy.evaluateTool = () => ({ allow: true })
  env.bots.delete(env.bot.id)
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /owning Bot is not available/)
})

test('a Worker Session working folder that changes or cannot be resolved is denied', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'f1'
  env.addWorker(sid)
  env.sessionHeaders.set(sid, env.botDir)
  await env.allowedRun(sid, 'read', { file_path: 'inside.txt' })
  env.sessionHeaders.set(sid, env.outside)
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder differs/)
  await env.deniedRun(sid, 'write', { file_path: 'inside.txt' }, /Session working folder differs/)
  env.sessionHeaders.set(sid, join(env.botDir, 'src'))
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder differs/)
  env.sessionHeaders.set(sid, 'relative-path')
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder is invalid/)

  env.sessionHeaders.set(sid, env.botDir)
  const resolver = env.rt.sessionFolder
  delete env.rt.sessionFolder
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder cannot be verified/)
  env.rt.sessionFolder = () => { throw new Error('unavailable') }
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder cannot be verified/)
  env.rt.sessionFolder = () => join(env.botDir, 'missing-folder')
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder cannot be resolved/)
  env.rt.sessionFolder = () => undefined
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /Session working folder is invalid/)

  // An alias resolving to the same real working directory is the same folder.
  env.rt.sessionFolder = resolver
  symlinkSync(env.botDir, join(env.workspace, 'worker-folder-alias'))
  env.sessionHeaders.set(sid, join(env.workspace, 'worker-folder-alias'))
  await env.allowedRun(sid, 'read', { file_path: 'inside.txt' })
})

test('write mode allows workspace edits but never escalation, unknown tools or unbound Workers', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'w1'
  env.addWorker(sid)
  await env.allowedRun(sid, 'write', { file_path: 'inside.txt' })
  await env.allowedRun(sid, 'write', { file_path: join(env.botDir, 'src', 'new.txt') })
  await env.allowedRun(sid, 'edit', { file_path: 'inside.txt' })
  const escalated = await env.run(sid, 'write', { file_path: 'inside.txt', sandbox_permissions: 'require_escalated' })
  assert.equal(escalated.isError, true)
  assert.match(env.text(escalated), /sandbox escalation/)
  const justification = await env.run(sid, 'write', { file_path: 'inside.txt', justification: 'please' })
  assert.equal(justification.isError, true)
  assert.match(env.text(justification), /sandbox escalation/)
  await env.deniedRun(sid, 'shell', { command: 'echo hi' }, /not available to Workers/)
  env.deniedRunCode(sid)
  await env.deniedRun(sid, 'write', {}, /file path is missing/)
  await env.deniedRun(sid, 'write', { file_path: join(env.outside, 'escape.txt') }, /outside the Worker directory/)
  await env.deniedRun(sid, 'write', { file_path: '../outside/escape.txt' }, /outside the Worker directory|traverse parent/)
  await env.deniedRun(sid, 'read', { file_path: join(env.dshHome, 'secret.txt') }, /outside the Worker directory/)
  await env.deniedRun(WORKER_SESSION_PREFIX + 'missing', 'read', { file_path: 'inside.txt' }, /not active/)
  // evaluateWorkerTool is identity-only for non-prefixed sessions.
  assert.equal(evaluateWorkerTool(env.rt, { name: 'shell', args: {}, agent: env.agentOf('plain-other') }), undefined)
})

test('apply_patch targets (including move destinations) are confined to cwd', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'p1'
  env.addWorker(sid)
  const ok = '*** Begin Patch\n*** Add File: src/added.txt\n+hello\n*** End Patch\n'
  await env.allowedRun(sid, 'apply_patch', { input: ok })
  const outside = `*** Begin Patch\n*** Add File: ${join(env.outside, 'escaped.txt')}\n+hello\n*** End Patch\n`
  await env.deniedRun(sid, 'apply_patch', { input: outside }, /outside the Worker directory/)
  const move = '*** Begin Patch\n*** Update File: inside.txt\n*** Move to: ../outside/moved.txt\n@@\n-old\n+new\n*** End Patch\n'
  await env.deniedRun(sid, 'apply_patch', { input: move }, /outside the Worker directory|protected|cannot be verified|traverse parent/)
})

test('symlinks, dangling symlinks and hard links cannot escape cwd', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 's1'
  env.addWorker(sid)
  symlinkSync(join(env.outside, 'secret.txt'), join(env.botDir, 'file-link'))
  symlinkSync(env.outside, join(env.botDir, 'dir-link'))
  symlinkSync(join(env.outside, 'brand-new.txt'), join(env.botDir, 'dangling-link'))
  symlinkSync(join(env.botDir, '.git', 'config'), join(env.botDir, 'git-link'))
  symlinkSync(join(env.botDir, 'src'), join(env.botDir, 'loop-b'))
  linkSync(join(env.outside, 'secret.txt'), join(env.botDir, 'hard.txt'))

  for (const file of ['file-link', 'dangling-link', 'git-link', 'dir-link/secret.txt']) {
    await env.deniedRun(sid, 'read', { file_path: file }, /outside the Worker directory|protected path/)
  }
  await env.deniedRun(sid, 'read', { file_path: 'git-link/../config' }, /traverse parent/)
  await env.deniedRun(sid, 'write', { file_path: 'dangling-link' }, /outside the Worker directory/)
  assert.equal(existsSync(join(env.outside, 'brand-new.txt')), false)
  await env.deniedRun(sid, 'write', { file_path: 'dir-link/new.txt' }, /outside the Worker directory/)
  await env.deniedRun(sid, 'write', { file_path: 'dir-link/dangling.txt' }, /outside the Worker directory/)
  await env.deniedRun(sid, 'read', { file_path: 'hard.txt' }, /hard-linked files/)
  await env.deniedRun(sid, 'write', { file_path: 'hard.txt' }, /hard-linked files/)
  await env.deniedRun(sid, 'read_image', { file_path: 'hard.txt' }, /hard-linked files/)
  await env.deniedRun(sid, 'edit', { file_path: 'hard.txt' }, /hard-linked files/)
  assert.equal(readFileSync(join(env.outside, 'secret.txt'), 'utf8'), 'outside-secret')
  // A symlink whose target stays inside cwd is usable when no protected path is involved.
  symlinkSync(join(env.botDir, 'inside.txt'), join(env.botDir, 'local-link'))
  await env.allowedRun(sid, 'read', { file_path: 'local-link' })
})

test('Git metadata and the managed worktree control directory are closed to direct access', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'm1'
  env.addWorker(sid)
  const sibling = join(env.botDir, '.dsh-worktrees', 'other-worker')
  mkdirSync(sibling, { recursive: true })
  writeFileSync(join(sibling, 'secret.txt'), 'other-worker-secret')
  for (const file of ['.git/config', join('.git', 'config'), '.dsh-worktrees/other-worker/secret.txt']) {
    await env.deniedRun(sid, 'read', { file_path: file }, /protected path/)
    await env.deniedRun(sid, 'write', { file_path: file }, /protected path/)
    await env.deniedRun(sid, 'edit', { file_path: file }, /protected path/)
  }
  await env.deniedRun(sid, 'glob', { pattern: '**/*', path: '.dsh-worktrees/other-worker' }, /protected path/)
  await env.deniedRun(sid, 'grep', { pattern: 'secret', path: '.git' }, /protected path/)
  await env.deniedRun(sid, 'glob', { pattern: '.git/*' }, /protected Git/)
  await env.deniedRun(sid, 'glob', { pattern: '.dsh-worktrees/**/*' }, /protected Git|recursive searches/)
  await env.deniedRun(sid, 'apply_patch', { input: '*** Begin Patch\n*** Update File: .git/config\n@@\n-x\n+y\n*** End Patch\n' }, /protected path/)
})

test('recursive glob/grep searches cannot enter sibling managed worktrees, while own worktree and narrow paths work', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'g1'
  env.addWorker(sid)
  const own = join(env.botDir, '.dsh-worktrees', 'own-worker')
  const sibling = join(env.botDir, '.dsh-worktrees', 'other-worker')
  mkdirSync(own, { recursive: true })
  mkdirSync(sibling, { recursive: true })
  writeFileSync(join(own, 'mine.txt'), 'own content')
  writeFileSync(join(sibling, 'secret.txt'), 'other content')
  writeFileSync(join(own, '.git'), 'gitdir: /somewhere')

  for (const tool of ['glob', 'grep']) {
    await env.deniedRun(sid, tool, { pattern: tool === 'glob' ? '**/*' : 'content' }, /recursive searches at an authorized folder root/)
    await env.allowedRun(sid, tool, { pattern: tool === 'glob' ? '**/*.txt' : 'needle', path: 'src' })
  }
  await env.allowedRun(sid, 'glob', { pattern: '**/*.txt', path: 'src' })
  await env.deniedRun(sid, 'glob', { pattern: '../outside/**' }, /traverse parent/)
  await env.deniedRun(sid, 'glob', { pattern: '**/../outside/*' }, /traverse parent/)
  await env.deniedRun(sid, 'glob', { pattern: join(env.outside, '*.txt') }, /outside the Worker directory/)
  symlinkSync(env.outside, join(env.botDir, 'dir-link'))
  await env.deniedRun(sid, 'grep', { pattern: 'secret', path: 'dir-link' }, /outside the Worker directory/)

  // A Worker bound to its own managed worktree can search and edit that tree,
  // but sibling worktrees and the .git pointer remain forbidden.
  const ownSid = WORKER_SESSION_PREFIX + 'g2'
  env.addWorker(ownSid, { id: 'worker-own', cwd: own })
  await env.allowedRun(ownSid, 'read', { file_path: 'mine.txt' })
  await env.allowedRun(ownSid, 'write', { file_path: 'mine.txt' })
  await env.allowedRun(ownSid, 'glob', { pattern: '**/*.txt' })
  await env.allowedRun(ownSid, 'grep', { pattern: 'content' })
  await env.deniedRun(ownSid, 'read', { file_path: '.git' }, /protected path/)
  await env.deniedRun(ownSid, 'write', { file_path: '.git' }, /protected path/)
  await env.deniedRun(ownSid, 'read', { file_path: '../other-worker/secret.txt' }, /outside the Worker directory|traverse parent/)
  await env.deniedRun(ownSid, 'glob', { pattern: '../other-worker/**' }, /traverse parent/)
})

test('assertWorkerCanRun verifies the active record, owner permission and real directory', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'a1'
  const worker = env.addWorker(sid)
  const active = await assertWorkerCanRun(env.rt, sid, { ...worker, sessionId: sid })
  assert.equal(active.id, worker.id)
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, { ...worker, id: 'other' }), error => error.code === 'worker-guard/denied' && /identity changed/.test(error.message))
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, { ...worker, cwd: env.outside }), error => error.code === 'worker-guard/denied')
  await assert.rejects(() => assertWorkerCanRun(env.rt, WORKER_SESSION_PREFIX + 'none', worker), error => error.code === 'worker-guard/denied')

  env.allowedNames.delete('write')
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, worker), error => error.code === 'worker-guard/denied' && /owning Bot is not allowed/.test(error.message))
  env.allowedNames.add('write')
  env.rt.botAccessPolicy.evaluateTool = () => ({ allow: false })
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, worker), error => error.code === 'worker-guard/denied' && /policy denies/.test(error.message))
  env.rt.botAccessPolicy.evaluateTool = () => ({ allow: true })

  // Active record pointing at an unauthorized directory fails the async directory re-check.
  env.addWorker(sid, { cwd: env.outside })
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, { ...worker, cwd: env.outside }), error => error.code === 'worker-guard/denied')
  env.addWorker(sid, { cwd: join(env.botDir, '.git') })
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, { ...worker, cwd: join(env.botDir, '.git') }), error => error.code === 'worker-guard/denied')
  env.addWorker(sid, { cwd: join(env.botDir, '.dsh-worktrees') })
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, { ...worker, cwd: join(env.botDir, '.dsh-worktrees') }), error => error.code === 'worker-guard/denied')

  env.addWorker(sid, worker)
  env.rt.dshHome = env.botDir
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, worker), error => error.code === 'worker-guard/denied' && /sensitive/.test(error.message))
})

test('guard fails closed after disposal and for inconsistent Worker identities', async t => {
  const env = await setup(t)
  const sid = WORKER_SESSION_PREFIX + 'd1'
  env.addWorker(sid)
  await env.allowedRun(sid, 'read', { file_path: 'inside.txt' })
  env.guard.dispose()
  assert.equal(env.rt.workerGuard.ready, false)
  await assert.rejects(() => assertWorkerCanRun(env.rt, sid, env.workers.get(sid)), error => error.code === 'worker-guard/denied' && /not ready/.test(error.message))
  await env.deniedRun(sid, 'read', { file_path: 'inside.txt' }, /not active|not ready|not available/)
})

test('allows Worker reads of .bot-inbox and nested sub/.bot-inbox while denying writes (Finding 3)', async t => {
  const env = await setup(t, { mode: 'write' })
  const sid = WORKER_SESSION_PREFIX + 'inbox1'
  env.addWorker(sid)
  const rootInbox = join(env.botDir, '.bot-inbox', '0123456789abcdef')
  const nestedInbox = join(env.botDir, 'sub', '.bot-inbox', '0123456789abcdef')
  mkdirSync(rootInbox, { recursive: true })
  mkdirSync(nestedInbox, { recursive: true })
  writeFileSync(join(rootInbox, 'note.txt'), 'ro')
  writeFileSync(join(nestedInbox, 'nested.txt'), 'ro-nested')

  await env.allowedRun(sid, 'read', { file_path: '.bot-inbox/0123456789abcdef/note.txt' })
  await env.allowedRun(sid, 'read', { file_path: 'sub/.bot-inbox/0123456789abcdef/nested.txt' })
  await env.allowedRun(sid, 'write', { file_path: 'inside.txt' })

  await env.deniedRun(sid, 'write', { file_path: '.bot-inbox/0123456789abcdef/note.txt' }, /staged inbox files are read-only/)
  await env.deniedRun(sid, 'edit', { file_path: 'sub/.bot-inbox/0123456789abcdef/nested.txt' }, /staged inbox files are read-only/)
  await env.deniedRun(
    sid,
    'apply_patch',
    { input: '*** Begin Patch\n*** Update File: sub/.bot-inbox/0123456789abcdef/nested.txt\n@@\n-ro-nested\n+hacked\n*** End Patch' },
    /staged inbox files are read-only/,
  )

  // A write Worker whose cwd itself is inside .bot-inbox/bucket is denied at every layer.
  const inboxSid = WORKER_SESSION_PREFIX + 'inbox-root'
  env.addWorker(inboxSid, { id: 'w-inbox-root', cwd: rootInbox, mode: 'write' })
  assert.match(
    evaluateWorkerTool(env.rt, {
      name: 'write',
      arguments: { file_path: 'new.txt' },
      agent: { id: inboxSid, session: { id: inboxSid } },
    })?.reason ?? '',
    /staged inbox/,
  )
  await assert.rejects(
    () => assertWorkerCanRun(env.rt, inboxSid, env.workers.get(inboxSid)),
    error => error.code === 'worker-guard/denied' && /staged inbox/.test(error.message),
  )
  await assert.rejects(
    () => resolveWorkerDirectory(env.rt, env.rt.botOf('bot-a'), { cwd: rootInbox, mode: 'write' }, []),
    error => error.code === 'worker-directory/forbidden' && /staged inbox/.test(error.message),
  )
})
