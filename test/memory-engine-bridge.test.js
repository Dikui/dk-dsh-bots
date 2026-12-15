// Standalone Bots contract tests; the real two-repository suite is in
// memory-engine-bridge.integration.js and runs against an independent checkout.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { memoryPackages } from '../src/host/memory-packages.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const protocol = 'dsh-memory-engine/v1'
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bots-native-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(root, 'home')
  mkdirSync(home)
  const marker = join(root, 'executed')
  const dir = join(home, 'plugins', 'memory')
  const registry = () => JSON.parse(readFileSync(join(dir, 'registry.json')))
  const engine = (id = 'demo', version = '1.0.0', extra = '') => {
    const source = join(root, id)
    mkdirSync(join(source, 'src'), { recursive: true })
    const files = {
      'bots.js': `import { writeFileSync } from 'node:fs'
        import { version } from './src/version.js'
        writeFileSync(${JSON.stringify(marker)}, version)
        ${extra}
        export function createMemoryEngine() {
          return { protocol: '${protocol}', engineId: '${id}', version, createHost() {
            return new Proxy({ getToolDefinitions: () => ['list', 'read', 'write', 'delete'].map(name => ({
              name: 'memory_' + name, description: 'Fixture', parameters: {}, execute: async () => version,
            })) }, { get: (obj, key) => obj[key] ?? (() => {}) })
          } }
        }`,
      'src/version.js': `export const version = '${version}'`,
    }
    const manifest = { protocol, id, version, entry: 'bots.js', files: {} }
    for (const [name, bytes] of Object.entries(files)) {
      writeFileSync(join(source, name), bytes)
      manifest.files[name] = sha(bytes)
    }
    writeFileSync(join(source, 'bots-memory.json'), JSON.stringify(manifest))
    return source
  }
  const open = (options = {}) => memoryPackages({ home, mount: () => () => {}, readOnly: () => false, warn() {}, ...options })
  return { root, home, dir, marker, registry, engine, open }
}

async function install(manage, source) {
  const info = await manage({ action: 'inspect', source })
  await manage({ action: 'install', reviewId: info.reviewId })
  return info
}

test('review and installation execute nothing; approved snapshot stays pinned, persistent and removable', async t => {
  const { home, dir, marker, registry, engine, open } = fixture(t)
  const pkg = open()
  const source = engine()
  const review = await pkg.manage({ action: 'inspect', source })
  engine('demo', '1.0.1')
  await pkg.manage({ action: 'install', reviewId: review.reviewId })
  await assert.rejects(pkg.manage({ action: 'install', reviewId: review.reviewId }))
  assert.equal(existsSync(marker), false)
  const id = 'demo'
  const old = join(dir, registry().engines[0].slot)
  await pkg.manage({ action: 'enable', id })
  assert.equal(readFileSync(marker, 'utf8'), '1.0.0')
  await assert.rejects(pkg.manage({ action: 'uninstall', id }))
  await assert.rejects(pkg.manage({ action: 'inspect', id }))
  pkg.close()
  const next = open()
  assert.equal(next.view().active, id)
  await next.manage({ action: 'disable', id })
  const update = await next.manage({ action: 'inspect', id })
  await next.manage({ action: 'install', reviewId: update.reviewId })
  assert.equal(existsSync(old), false)
  await next.manage({ action: 'enable', id })
  assert.equal(readFileSync(marker, 'utf8'), '1.0.1')
  await next.manage({ action: 'disable', id })
  const data = join(home, 'memory')
  mkdirSync(data)
  writeFileSync(join(data, 'saved'), 'kept')
  await next.manage({ action: 'uninstall', id })
  assert.equal(next.view().engines.length, 0)
  assert.equal(readFileSync(join(data, 'saved'), 'utf8'), 'kept')
  assert.ok(existsSync(source))
})

test('memory inspection checks the original Host when DSH substitutes its internal URL', async t => {
  const { home, engine } = fixture(t)
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  const source = engine('one')
  const inspect = headers => route.fetch(new Request('http://dsh.internal/api/bot', {
    method: 'POST', headers,
    body: JSON.stringify({ endpoint: 'memory-package', payload: { action: 'inspect', source } }),
  }))
  const local = { host: 'bots.example:3080', origin: 'http://bots.example:3080' }
  const response = await inspect(local)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).value.id, 'one')
  assert.equal((await inspect({ host: 'bots.example:443', origin: 'https://bots.example' })).status, 200)
  for (const headers of [
    { ...local, origin: 'http://other.example:3080' },
    { ...local, origin: 'http://bots.example:3081' },
    { ...local, origin: 'http://dsh.internal' },
    { ...local, origin: 'null' },
    { ...local, 'sec-fetch-site': 'cross-site' },
    { origin: local.origin, 'x-forwarded-host': local.host },
  ]) assert.equal((await inspect(headers)).status, 403, JSON.stringify(headers))
})

test('real Bots runtime ignores host provider and old marker; switching and failure rollback never duplicate tools', async t => {
  const { home, engine } = fixture(t)
  mkdirSync(join(home, 'capabilities'))
  writeFileSync(join(home, 'capabilities', 'dk-dsh-mem.json'), '{"id":"dk-dsh-mem","enabled":true}')
  const ctx = fakeContext({ services: { memoryEngine: { createHost: () => assert.fail('unexpected DSH service') } } })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  assert.equal(rt.memoryPackageView().legacy, true)
  assert.equal(rt.externalMemoryEngineActive(), false)
  const request = origin => route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', headers: { origin },
    body: JSON.stringify({ endpoint: 'memory-package', payload: { action: 'inspect', source: engine('one') } }),
  }))
  assert.equal((await request('https://other.example')).status, 403)
  assert.equal((await (await request('http://localhost')).json()).value.id, 'one')
  const manage = rt.manageMemoryPackage
  for (const id of ['one', 'two', 'broken']) await install(manage, engine(id, '1.0.0', id === 'broken' ? 'throw new Error("broken")' : ''))
  for (const id of ['one', 'two']) {
    await manage({ action: 'enable', id })
    assert.equal(rt.externalMemoryBridge.engineId, id)
    assert.equal(rt.teamTools.filter(d => d.name === 'memory_write').length, 1)
    assert.ok(!rt.teamTools.some(d => d.name === 'bot_remember'))
  }
  await assert.rejects(manage({ action: 'enable', id: 'broken' }), /broken/)
  assert.equal(rt.externalMemoryBridge.engineId, 'two')
  await manage({ action: 'disable', id: 'two' })
  assert.equal(rt.teamTools.filter(d => d.name === 'bot_remember').length, 1)
  assert.ok(!rt.teamTools.some(d => d.name === 'memory_write'))
})

test('reject unsafe sources, symlinks, invalid protocol and changed bytes before execution', async t => {
  const { marker, engine, open, registry, dir } = fixture(t)
  const { manage } = open()
  const source = engine()
  for (const value of ['../relative', 'https://github.com.evil.test/x/y', 'https://github.com/x/..', 'https://github.com/user/repo?ref=x']) {
    await assert.rejects(manage({ action: 'inspect', source: value }))
  }
  await assert.rejects(open({ readOnly: () => true }).manage({ action: 'inspect', source }))
  const file = join(source, 'bots-memory.json')
  const manifest = JSON.parse(readFileSync(file))
  for (const diff of [{ protocol: 'future' }, { id: '..' }, { entry: '../outside.js' }, { version: 'latest' }, { files: { ...manifest.files, '../bad.js': sha('bad') } }]) {
    writeFileSync(file, JSON.stringify({ ...manifest, ...diff }))
    await assert.rejects(manage({ action: 'inspect', source }))
  }
  engine()
  writeFileSync(join(source, 'src/version.js'), 'changed')
  await assert.rejects(manage({ action: 'inspect', source }), /SHA/)
  engine()
  symlinkSync(join(source, 'bots.js'), join(source, 'link.js'), 'file')
  writeFileSync(file, JSON.stringify({ ...manifest, files: { ...manifest.files, 'link.js': manifest.files['bots.js'] } }))
  await assert.rejects(manage({ action: 'inspect', source }))
  await install(manage, engine())
  writeFileSync(join(dir, registry().engines[0].slot, 'bots.js'), 'throw Error()')
  await assert.rejects(manage({ action: 'enable', id: 'demo' }), /Modified/)
  assert.equal(existsSync(marker), false)
})

test('restart with a changed dependency fails closed and permits repair', async t => {
  const { dir, open, registry, engine } = fixture(t)
  const pkg = open()
  const { id } = await install(pkg.manage, engine())
  await pkg.manage({ action: 'enable', id })
  pkg.close()
  writeFileSync(join(dir, registry().engines[0].slot, 'src', 'version.js'), 'changed')
  const restarted = open()
  assert.equal(restarted.view().active, null)
  assert.equal(restarted.view().failed, true)
  await install(restarted.manage, engine())
  assert.equal((await restarted.manage({ action: 'enable', id })).active, id)
  restarted.close()
})

test('GitHub inspection resolves one immutable revision, disallows redirects and only requests listed files', async t => {
  const { engine, open, marker } = fixture(t)
  const source = engine()
  const revision = 'a'.repeat(40)
  const prefix = `https://raw.githubusercontent.com/example/memory/${revision}/`
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error')
    requests.push(url)
    if (url === 'https://api.github.com/repos/example/memory/commits?per_page=1') return Response.json([{ sha: revision }])
    assert.ok(url.startsWith(prefix))
    return new Response(readFileSync(join(source, url.slice(prefix.length))))
  })
  const info = await install(open().manage, 'https://github.com/example/memory.git')
  assert.equal(info.revision, revision)
  assert.equal(requests.length, 4)
  assert.equal(existsSync(marker), false)
})
