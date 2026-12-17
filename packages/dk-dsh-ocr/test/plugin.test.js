import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, createOcrClient, createOcrTool, inject, name } from '../index.js'

const pkgDir = join(import.meta.dirname, '..')

const makeCordisMock = (services = {}) => {
  const registered = []
  const disposers = []
  const tools = {
    register(tool) {
      registered.push(tool)
      return () => {
        const idx = registered.indexOf(tool)
        if (idx !== -1) registered.splice(idx, 1)
      }
    },
    list: () => [...registered],
  }
  const map = { tools, ...services }
  const ctx = {
    tools,
    get: key => map[key],
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return cleanup
    },
    disposeAll() {
      while (disposers.length > 0) disposers.pop()()
    },
  }
  return { ctx, tools }
}

test('package exports, manifest, and cordis.patch.yml are standalone without dk-dsh-bots', async () => {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dk-dsh-ocr')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.js')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./ocr'], './src/ocr.js')
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.equal(pkg.dependencies?.['dk-dsh-bots'], undefined)
  assert.equal(pkg.peerDependencies?.['dk-dsh-bots'], undefined)
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')

  const patch = readFileSync(join(pkgDir, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*dk-dsh-ocr/)
  assert.match(patch, /name:\s*dk-dsh-ocr/)

  const ocrSubpath = await import('dk-dsh-ocr/ocr').catch(() => import('../src/ocr.js'))
  assert.equal(ocrSubpath.createOcrTool, createOcrTool)
  assert.equal(ocrSubpath.createOcrClient, createOcrClient)
})

test('Cordis plugin registers read_document on ctx.tools, uses ctx services, and cleans up on dispose', async (t) => {
  assert.equal(name, 'dk-dsh-ocr')
  assert.deepEqual(inject, ['tools'])

  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({
      id: 'ocr-plugin-1',
      page_count: 1,
      pages: [{ index: 0, text: 'Cordis OCR ok' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const { ctx, tools } = makeCordisMock({
    credentials: {
      describe: async ref => ({ configured: ref === 'DEEPSEEK_API_KEY' }),
      resolve: async ref => (ref === 'DEEPSEEK_API_KEY' ? { value: 'sk-ctx-1' } : undefined),
    },
    fs: {
      resolve: async (path, { cwd }) => ({ displayPath: `${cwd}/${path}` }),
      stat: async () => ({ type: 'file', size: 4 }),
      processPath: target => target.displayPath,
      readBytes: async () => new Uint8Array([37, 80, 68, 70]),
    },
    workingDirectory: {
      ensure: async () => '/workspace',
    },
  })

  const mounted = apply(ctx)
  assert.equal(mounted.enabled, true)
  assert.equal(tools.list().length, 1)
  const tool = tools.list()[0]
  assert.equal(tool.name, 'read_document')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['attachment_id', 'path', 'purpose'])
  assert.deepEqual(tool.output.render({}, 'hello'), [{ type: 'text', text: 'hello' }])

  const out = await tool.execute({ path: 'invoice.pdf' }, { agent: { id: 'agent-1', session: { id: 's-1' } } })
  assert.match(out, /Cordis OCR ok/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/ocr')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-ctx-1')

  // Disposing context effect unregisters the tool and aborts lifetime signal.
  ctx.disposeAll()
  assert.equal(tools.list().length, 0)
  await assert.rejects(() => mounted.client.recognize({ bytes: new Uint8Array([1]) }), /stopped/)
})

test('Cordis plugin supports enabled:false and fails cleanly when tools service is absent', () => {
  const { ctx, tools } = makeCordisMock()
  const disabled = apply(ctx, { enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal(tools.list().length, 0)

  assert.throws(() => apply({}), /requires ctx\.tools\.register/)
})
