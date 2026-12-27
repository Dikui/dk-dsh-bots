import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REMOVED_PACKAGES = [
  'dk-dsh-ocr',
  'dk-dsh-deep-view',
  'dk-dsh-im-adapters',
  'dk-dsh-connectors-oauth',
]

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

class MockAdapter extends LlmAdapter {
  async resolveModel(provider, id) {
    return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
  }
  async *stream() {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('package boundaries: root excludes Edge gateway and packages/, only dk-dsh-edge-gateway lives under packages/', () => {
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(rootPkg.files.includes('src/edge/'), false, 'root files must exclude src/edge/')
  assert.equal(rootPkg.files.some(entry => entry.startsWith('packages/')), false, 'root files must exclude packages/')
  for (const section of ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']) {
    assert.equal(rootPkg[section]?.['dk-dsh-edge-gateway'], undefined, `root ${section} must not depend on dk-dsh-edge-gateway`)
    for (const removed of REMOVED_PACKAGES) {
      assert.equal(rootPkg[section]?.[removed], undefined, `root ${section} must not depend on ${removed}`)
    }
  }

  assert.equal(existsSync(join(REPO_ROOT, 'src', 'edge')), false, 'src/edge must be removed from main package')
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'host', 'edge-gateway.js')), false, 'edge-gateway.js must be removed from main package')
  assert.equal(existsSync(join(REPO_ROOT, 'bin', 'edge-cli.mjs')), false, 'edge-cli.mjs must be removed from main bin/')
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'host', 'remote.js')), false, 'remote.js must be removed')
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'host', 'mobile.js')), false, 'mobile.js must be replaced by media.js')
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'shared', 'remote-endpoints.js')), false, 'remote-endpoints.js must be removed')

  const packageDirs = readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
  assert.deepEqual(packageDirs, ['dk-dsh-edge-gateway'])

  for (const file of walkFiles(join(REPO_ROOT, 'packages', 'dk-dsh-edge-gateway'))) {
    if (!/\.(?:js|mjs|jsx)$/.test(file)) continue
    const code = readFileSync(file, 'utf8')
    assert.doesNotMatch(code, /from\s+['"]\.\.\/\.\.\/src\//, `${file} must not import from main repo src/`)
    assert.doesNotMatch(code, /from\s+['"]dk-dsh-bots(?:\/|['"])/, `${file} must not import dk-dsh-bots`)
  }
  for (const file of walkFiles(join(REPO_ROOT, 'src'))) {
    if (!/\.(?:js|jsx|mjs)$/.test(file)) continue
    const code = readFileSync(file, 'utf8')
    assert.doesNotMatch(code, /packages\/dk-dsh-/, `${file} must not import from packages/dk-dsh-*`)
    assert.doesNotMatch(code, /from\s+['"]dk-dsh-edge-gateway(?:\/|['"])/, `${file} must not import dk-dsh-edge-gateway`)
  }
})

test('runtime isolation: dk-dsh-bots registers zero global tools on ctx.tools and scopes read_document & show_view to Bots only', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-boundaries-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await mountAgentLoopTestHarness(root)
  root.llm.registerAdapter(['bnd-test'], new MockAdapter())
  t.after(async () => {
    await root.stop?.()
    rmSync(dir, { recursive: true, force: true })
  })

  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', sessionId: 'b1-s', name: 'Chief', role: 'Lead', model: 'bnd-test/chat', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const globalRegistered = []
  const hostCtx = fakeContext()
  const origRegister = root.tools.register.bind(root.tools)
  hostCtx.tools = new Proxy(root.tools, {
    get(target, prop, receiver) {
      if (prop === 'register') {
        return (def) => {
          globalRegistered.push(def?.name)
          return origRegister(def)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  hostCtx.llm = root.llm
  hostCtx.provide = (key, value) => root.provide(key, value)
  const baseGet = hostCtx.get
  hostCtx.get = (name) => {
    try {
      const fromRoot = root.get(name)
      if (fromRoot !== undefined) return fromRoot
    } catch {}
    return baseGet(name)
  }
  hostCtx.inject = (deps, cb) => root.inject(deps, cb)
  hostCtx.plugin = (plugin, config) => root.plugin(plugin, config)

  const rt = createRuntime(hostCtx, { home: dir, memory: false })
  await rt.load()

  assert.deepEqual(globalRegistered, [], 'dk-dsh-bots must register zero tools on global ctx.tools')
  assert.ok(root.get('dkBots'), 'dk-dsh-bots must provide the thin dkBots service facade')
  assert.equal(root.get('ocr'), undefined)
  assert.equal(root.get('deepView'), undefined)

  const nativeAgent = await createTestAgent(root, SessionId('native-s'), { provider: 'bnd-test', model: 'chat' })
  const botAgent = await createTestAgent(root, SessionId('b1-s'), { provider: 'bnd-test', model: 'chat' })
  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: nativeAgent })
    await fn({ agent: botAgent })
  }
  const nativeTools = root.tools.getAll(nativeAgent).map(tool => tool?.name)
  assert.equal(nativeTools.includes('read_document'), false)
  assert.equal(nativeTools.includes('show_view'), false)

  const botTools = root.tools.getAll(botAgent).map(tool => tool?.name)
  assert.equal(botTools.includes('read_document'), true)
  assert.equal(botTools.includes('show_view'), true)

  await hostCtx.dispose()
})
