// Bundled standalone memory engine: fresh-install default, safe legacy
// boundaries, project-scoped facade, worker denial and package switching.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const EMBEDDED_ID = 'dk-dsh-mem'
const PROJECT_ID = 'a'.repeat(64)
const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: {
      id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff',
      model: 'deepseek/v4', instructions: '', createdAt: 1,
    },
  },
  rooms: {},
  exchanges: [],
  questions: {},
}

function tempHome(t) {
  const root = mkdtempSync(join(tmpdir(), 'bots-embedded-'))
  const home = join(root, 'home')
  mkdirSync(home)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return { root, home }
}

async function openRuntime(t, home, config = {}) {
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, ...config })
  t.after(async () => { await ctx.dispose() })
  await rt.load?.()
  await rt.externalMemoryEngineActive.ready?.()
  return { ctx, rt }
}

function tool(rt, name, sessionId = 'm1') {
  const def = rt.teamTools.find(item => item.name === name)
  assert.ok(def, `expected tool ${name}`)
  return args => def.execute(args, { agent: { id: sessionId, session: { id: sessionId } } })
}

function setTeam(rt, team = TEAM) {
  rt.state.bots = structuredClone(team.bots)
  rt.state.mainBotIds = [...team.mainBotIds]
  for (const bot of Object.values(team.bots)) rt.chatOwners.set(bot.sessionId, bot.id)
}

async function externalFixture(t, root) {
  const source = join(root, 'external-memory')
  mkdirSync(join(source, 'src'), { recursive: true })
  const marker = join(root, 'external-marker')
  const files = {
    'bots.js': `import { writeFileSync } from 'node:fs'
      writeFileSync(${JSON.stringify(marker)}, 'started')
      export function createMemoryEngine() {
        return {
          protocol: 'dsh-memory-engine/v1', engineId: 'external-fixture', version: '1.0.0',
          createHost() {
            const tools = ['list', 'read', 'write', 'delete'].map(name => ({
              name: 'memory_' + name, description: 'External fixture', parameters: {},
              execute: async () => 'external-' + name,
            }))
            const noop = () => {}
            return new Proxy({
              getToolDefinitions: () => tools,
              list: () => ({ index: [], memories: [] }),
              read: () => null,
              write: async () => ({ path: 'external' }),
              dispose: noop,
            }, { get: (target, key) => target[key] ?? noop })
          },
        }
      }`,
    'src/version.js': "export const version = '1.0.0'",
  }
  const manifest = { protocol: 'dsh-memory-engine/v1', id: 'external-fixture', version: '1.0.0', entry: 'bots.js', files: {} }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(source, name), content)
    manifest.files[name] = sha(content)
  }
  writeFileSync(join(source, 'bots-memory.json'), JSON.stringify(manifest))
  return { source, marker }
}

test('fresh install activates the bundled engine, exposes persisted memory tools, and denies workers', async t => {
  const { home } = tempHome(t)
  const { rt } = await openRuntime(t, home)
  setTeam(rt)

  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID)
  assert.equal(rt.externalMemoryEngineActive(), true)
  assert.equal(rt.memoryPackageView().embedded, true)
  const names = rt.teamTools.map(item => item.name)
  for (const name of ['memory_list', 'memory_read', 'memory_write', 'memory_delete']) {
    assert.ok(names.includes(name), `expected ${name}`)
  }
  for (const name of ['bot_remember', 'bot_forget', 'bot_recall']) {
    assert.ok(names.includes(name), `expected adapted ${name}`)
  }
  assert.equal(typeof rt.workerProjectMemory, 'object')

  const write = tool(rt, 'memory_write')
  const written = await write({
    file: 'fresh_rule.md', name: 'Fresh rule', type: 'project',
    description: 'Default engine persistence', content: 'Remember this fresh-install rule.',
  })
  assert.match(written, /fresh_rule\.md/)
  const path = join(home, 'memory', 'bots', 'm1', 'engine', 'fresh_rule.md')
  assert.ok(existsSync(path))
  assert.match(readFileSync(path, 'utf8'), /fresh-install rule/)
  assert.equal(existsSync(join(home, 'plugins', 'memory', 'registry.json')), false)
  assert.equal(existsSync(join(home, 'memory', '.embedded-engine.json')), true)

  const list = tool(rt, 'memory_list')
  const listed = await list({})
  assert.ok(String(listed).includes('fresh_rule.md') || String(listed).includes('Fresh rule'))
  const read = tool(rt, 'memory_read')
  assert.match(String(await read({ file: 'fresh_rule.md' })), /fresh-install rule/)

  const workerExec = { agent: { id: 'session-dk-worker-demo', session: { id: 'session-dk-worker-demo' } } }
  const memoryList = rt.teamTools.find(item => item.name === 'memory_list')
  await assert.rejects(() => memoryList.execute({}, workerExec), error =>
    error.code === 'MEMORY_SCOPE_ERROR' && /Workers have no memory authorization/.test(error.message))
  const remember = tool(rt, 'bot_remember', 'm1')
  const recall = tool(rt, 'bot_recall', 'm1')
  const forget = tool(rt, 'bot_forget', 'm1')
  const rememberTool = rt.teamTools.find(item => item.name === 'bot_remember')
  await assert.rejects(() => rememberTool.execute({ text: 'A worker fact' }, workerExec), error => error.code === 'MEMORY_SCOPE_ERROR')
  assert.match(String(await remember({ text: 'Prefers concise notes.' })), /Saved/)
  assert.match(String(await recall({ query: 'concise' })), /Prefers concise notes/)
  assert.match(String(await remember({ text: 'Prefers shorter notes.', replace: 'Prefers concise' })), /Updated/)
  assert.doesNotMatch(String(await recall({ query: 'concise' })), /Prefers concise notes/)
  assert.match(String(await recall({ query: 'shorter' })), /Prefers shorter notes/)
  assert.match(String(await forget({ entry: 'shorter notes' })), /Removed/)
  assert.match(String(await recall({ query: 'shorter' })), /Nothing/)
  const workerId = 'session-dk-worker-demo'
  assert.equal(rt.externalMemoryBridge.systemPromptText({ agent: { id: workerId } }), '')
  assert.equal(rt.externalMemoryBridge.freshMemoryView(workerId), undefined)

  // A normal Bot's project memory is isolated from its own Bot memory.
  const project = rt.workerProjectMemory
  const emptyProject = await project.listProject('m1', PROJECT_ID)
  assert.deepEqual(emptyProject.memories, [])
  assert.equal(emptyProject.readonly, true)
  const source = { file: 'project_notes.md', name: 'Project notes', type: 'project', description: 'Approved context', content: 'Approved project fact.' }
  const saved = await project.writeProject('m1', PROJECT_ID, source)
  assert.equal(saved.file, 'project_notes.md')
  assert.equal(saved.type, 'project')
  assert.equal(existsSync(join(home, 'memory', 'projects', 'm1', PROJECT_ID, 'engine', 'project_notes.md')), true)
  assert.match(project.readProject('m1', PROJECT_ID, 'project_notes.md').content, /Approved project fact/)
  const projectList = await project.listProject('m1', PROJECT_ID)
  assert.equal(projectList.memories.length, 1)
  assert.equal(projectList.memories[0].file, 'project_notes.md')
  assert.throws(() => project.readProject('missing-bot', PROJECT_ID, 'project_notes.md'), /Unknown Bot/)
  await assert.rejects(() => project.listProject('m1', '../escape'), /Invalid project memory key/)
  await assert.rejects(() => project.writeProject('m1', 'A'.repeat(64), source), /Invalid project memory key/)
})

test('existing homes without the bundled marker stay builtin and keep their data', async t => {
  for (const variant of ['state-only', 'memory-content-without-registry', 'existing-registry']) {
    await t.test(variant, async t => {
      const { home } = tempHome(t)
      writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
      if (variant === 'memory-content-without-registry') {
        mkdirSync(join(home, 'memory', 'bots', 'm1', 'engine'), { recursive: true })
        writeFileSync(join(home, 'memory', 'bots', 'm1', 'engine', 'old.md'), 'old memory')
      }
      if (variant === 'existing-registry') {
        mkdirSync(join(home, 'plugins', 'memory'), { recursive: true })
        writeFileSync(join(home, 'plugins', 'memory', 'registry.json'), JSON.stringify({ engines: [], active: null }))
      }
      const { rt } = await openRuntime(t, home)
      assert.equal(rt.externalMemoryEngineActive(), false)
      assert.equal(rt.workerProjectMemory, undefined)
      assert.ok(!rt.teamTools.some(item => item.name === 'memory_write'))
      assert.ok(rt.teamTools.some(item => item.name === 'bot_remember'))
      assert.equal(rt.memoryPackageView().embedded, undefined)
      if (variant === 'memory-content-without-registry') {
        assert.equal(readFileSync(join(home, 'memory', 'bots', 'm1', 'engine', 'old.md'), 'utf8'), 'old memory')
      }
    })
  }

  // Memory data without the bundled engine's marker is older data, even when
  // state.json is absent. Never claim or hash-import it as a new install.
  const { home } = tempHome(t)
  mkdirSync(join(home, 'memory', 'engine'), { recursive: true })
  writeFileSync(join(home, 'memory', 'engine', 'legacy.md'), 'legacy body')
  const { rt } = await openRuntime(t, home)
  assert.equal(rt.externalMemoryEngineActive(), false)
  assert.equal(rt.workerProjectMemory, undefined)
  assert.equal(readFileSync(join(home, 'memory', 'engine', 'legacy.md'), 'utf8'), 'legacy body')
  assert.equal(existsSync(join(home, 'memory', '.embedded-engine.json')), false)
})

test('bundled selection survives ordinary state and memory writes on restart without overriding old homes', async t => {
  const { home } = tempHome(t)
  const ctx = fakeContext()
  const first = createRuntime(ctx, { home })
  await first.load()
  await first.externalMemoryEngineActive.ready?.()
  setTeam(first)
  await tool(first, 'memory_write')({
    file: 'restart_rule.md', name: 'Restart rule', type: 'project',
    description: 'Survives restart', content: 'The bundled engine remembers this.',
  })
  await ctx.dispose()
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const { rt } = await openRuntime(t, home)
  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID)
  assert.equal(rt.memoryPackageView().embedded, true)
  assert.equal(rt.botOf('m1')?.name, 'Chief')
  const read = tool(rt, 'memory_read')
  assert.match(String(await read({ file: 'restart_rule.md' })), /bundled engine remembers this/)
})

test('explicit builtin/disabled config never mounts embedded; external install can supersede it once and disable returns builtin', async t => {
  const builtinHome = tempHome(t)
  const builtin = await openRuntime(t, builtinHome.home, { memoryEngine: 'builtin' })
  assert.equal(builtin.rt.externalMemoryEngineActive(), false)
  assert.equal(builtin.rt.workerProjectMemory, undefined)

  const { root, home } = tempHome(t)
  const { source, marker } = await externalFixture(t, root)
  const { rt } = await openRuntime(t, home)
  assert.equal(rt.memoryPackageView().embedded, true)
  const inspected = await rt.manageMemoryPackage({ action: 'inspect', source })
  assert.ok(inspected.reviewId)
  assert.equal(inspected.id, 'external-fixture')
  assert.equal(inspected.embedded, undefined, 'inspection returns the review candidate unchanged')

  await rt.manageMemoryPackage({ action: 'install', reviewId: inspected.reviewId })
  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID, 'installing alone does not mount an external engine')
  assert.equal(existsSync(marker), false)

  const enabled = await rt.manageMemoryPackage({ action: 'enable', id: 'external-fixture' })
  assert.equal(enabled.active, 'external-fixture')
  assert.equal(enabled.embedded, undefined)
  assert.equal(rt.externalMemoryBridge?.engineId, 'external-fixture')
  assert.equal(rt.workerProjectMemory, undefined)
  assert.equal(readFileSync(marker, 'utf8'), 'started')
  assert.equal(rt.memoryPackageView().active, 'external-fixture')
  assert.ok(rt.memoryPackageView().engines.some(engine => engine.id === 'external-fixture'))

  const disabled = await rt.manageMemoryPackage({ action: 'disable', id: 'external-fixture' })
  assert.equal(disabled.active, null)
  assert.equal(disabled.embedded, undefined)
  assert.equal(rt.externalMemoryBridge, null)
  assert.equal(rt.workerProjectMemory, undefined)
  assert.ok(rt.teamTools.some(item => item.name === 'bot_remember'))
  assert.ok(!rt.teamTools.some(item => item.name === 'memory_write'))
  assert.equal(rt.memoryPackageView().embedded, undefined)
})
