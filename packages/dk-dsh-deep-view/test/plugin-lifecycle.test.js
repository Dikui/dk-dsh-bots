import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as plugin from '../index.js'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

function listPackageFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listPackageFiles(full, out)
    else if (/\.(?:js|jsx|mjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

function createMockContext({ withConnection = true, withTools = true } = {}) {
  const routes = new Map()
  const tools = new Map()
  const services = new Map()
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    provide(key, value) {
      services.set(key, value)
      return () => services.delete(key)
    },
    get(key) {
      if (services.has(key)) return services.get(key)
      return ctx[key]
    },
    async dispose() {
      await Promise.allSettled(disposers.splice(0).reverse().map(fn => fn()))
    },
  }
  if (withConnection) {
    ctx.connection = {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    }
  }
  if (withTools) {
    ctx.tools = {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    }
  }
  return { ctx, routes, tools, services }
}

test('package manifest and source files have zero reverse dependencies on dk-dsh-bots', () => {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dk-dsh-deep-view')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.js')
  assert.equal(pkg.scripts?.test, 'node --test test/*.test.js')
  for (const key of ['.', './core', './fence-languages', './react', './assets', './package.json']) {
    assert.ok(Object.hasOwn(pkg.exports, key), `missing export ${key}`)
  }
  for (const section of ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']) {
    assert.equal(pkg[section]?.['dk-dsh-bots'], undefined, `reverse dependency in ${section}`)
  }

  assert.ok(existsSync(join(PACKAGE_ROOT, 'cordis.patch.yml')))
  assert.ok(existsSync(join(PACKAGE_ROOT, 'README.md')))

  for (const file of listPackageFiles(PACKAGE_ROOT)) {
    if (file.includes('/assets/') || file.includes('/test/')) continue
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /\.\.\/\.\.\/src\//, `forbidden ../../src/ import in ${file}`)
    assert.doesNotMatch(source, /['"]dk-dsh-bots['"]/, `forbidden dk-dsh-bots import in ${file}`)
  }
})

test('package self-reference exports resolve cleanly in Node ESM', async () => {
  const [rootMod, coreMod, liteMod, fenceMod, assetsMod, stylesMod, parserMod, legacyMod, pkgMod] = await Promise.all([
    import('dk-dsh-deep-view'),
    import('dk-dsh-deep-view/core'),
    import('dk-dsh-deep-view/core-lite'),
    import('dk-dsh-deep-view/fence-languages'),
    import('dk-dsh-deep-view/assets'),
    import('dk-dsh-deep-view/styles'),
    import('dk-dsh-deep-view/parser'),
    import('dk-dsh-deep-view/legacy'),
    import('dk-dsh-deep-view/package.json', { with: { type: 'json' } }),
  ])
  assert.equal(rootMod.name, 'dk-dsh-deep-view')
  assert.equal(typeof rootMod.apply, 'function')
  assert.equal(typeof coreMod.checkShownView, 'function')
  assert.equal(typeof liteMod.checkShownView, 'function')
  assert.equal(typeof fenceMod.isDeepViewFenceLanguage, 'function')
  assert.equal(typeof assetsMod.createDeepViewRichRoute, 'function')
  assert.equal(typeof stylesMod.DEEP_VIEW_CSS, 'string')
  assert.equal(typeof parserMod.parseDeepUi, 'function')
  assert.equal(typeof legacyMod.readLegacyFence, 'function')
  assert.equal(pkgMod.default.name, 'dk-dsh-deep-view')
})

test('Cordis plugin lifecycle registers routes, deepView service, and show_view tool and cleans up on dispose', async () => {
  assert.equal(plugin.name, 'dk-dsh-deep-view')
  assert.deepEqual(plugin.inject, [])
  assert.deepEqual(plugin.provide, ['deepView'])

  const { ctx, routes, tools, services } = createMockContext()
  const shownEvents = []
  const answeredEvents = []
  plugin.apply(ctx, {
    maxSnapshots: 2,
    onShow: ev => shownEvents.push(ev),
    onAnswer: ev => answeredEvents.push(ev),
  })

  const service = services.get('deepView')
  assert.ok(service)
  assert.equal(service.routes.rich, '/api/deep-view/deep-view-rich.js')
  assert.equal(service.routes.htmlFrame, '/api/deep-view/deep-view-html-frame.html')
  assert.equal(routes.size, 2)
  assert.ok(routes.has('/api/deep-view/deep-view-rich.js'))
  assert.ok(routes.has('/api/deep-view/deep-view-html-frame.html'))

  const showView = tools.get('show_view')
  assert.ok(showView)
  assert.equal(showView.host, 'independent')

  // Non-interactive view with view_id + incremental deepui-lang patch.
  const firstOut = await showView.execute({
    view_id: 'dash',
    view: 'title = "Metrics"\nroot = Stack([Metric("QPS", 100)])\n',
  }, { agent: { id: 's1' }, callId: 'c1' })
  assert.equal(firstOut, 'The view is on screen. (view_id: dash, revision: 1)')
  assert.equal(service.getSnapshot('s1', 'dash')?.revision, 1)

  const patchOut = await showView.execute({
    view_id: 'dash',
    base_revision: 1,
    view: 'root = Stack([Metric("QPS", 250)])\n',
  }, { agent: { id: 's1' }, callId: 'c2' })
  assert.equal(patchOut, 'The view is on screen. (view_id: dash, revision: 2)')
  assert.equal(service.getSnapshot('s1', 'dash')?.view.children[0].value, 250)

  // Stale base_revision and await_reply mismatches fail safely without mutating state.
  assert.match(
    await showView.execute({ view_id: 'dash', base_revision: 1, view: 'root = Text("x")' }, { agent: { id: 's1' } }),
    /at revision 2, not 1/,
  )
  assert.match(
    await showView.execute({ base_revision: 1, view: 'root = Text("x")' }, { agent: { id: 's1' } }),
    /base_revision requires view_id/,
  )
  assert.match(
    await showView.execute({ view: { type: 'text', text: 'hi' }, await_reply: true }, { agent: { id: 's1' } }),
    /nothing to submit/,
  )

  // Interactive view concludes turn and accepts answer via service.submitAnswer().
  let yielded = null
  const interactiveOut = await showView.execute({
    title: 'Approve',
    view: { type: 'confirm', id: 'ok', confirmLabel: 'Yes', cancelLabel: 'No' },
  }, {
    agent: { id: 's1' },
    callId: 'c3',
    yieldTurn: reason => { yielded = reason },
  })
  assert.equal(yielded, 'waiting_user_view')
  assert.match(interactiveOut, /The view is on screen/)
  const pending = service.getPending('s1')
  assert.ok(pending)

  const badAns = service.submitAnswer('s1', pending.id, 'ok', { confirmed: 'nope' })
  assert.equal(badAns.ok, false)
  assert.equal(badAns.code, 'invalid')

  const goodAns = service.submitAnswer('s1', pending.id, 'ok', { confirmed: true })
  assert.equal(goodAns.ok, true)
  assert.equal(service.getPending('s1'), undefined)
  assert.equal(answeredEvents.length, 1)
  assert.equal(service.submitAnswer('s1', pending.id, 'ok', { confirmed: true }).code, 'stale')

  // LRU maxSnapshots eviction (configured at 2).
  await showView.execute({ view_id: 'v2', view: { type: 'text', text: 'two' } }, { agent: { id: 's1' } })
  await showView.execute({ view_id: 'v3', view: { type: 'text', text: 'three' } }, { agent: { id: 's1' } })
  assert.equal(service.getSnapshot('s1', 'dash'), undefined)
  assert.equal(service.listSnapshots('s1').length, 2)
  assert.equal(shownEvents.length, 5)

  await ctx.dispose()
  assert.equal(routes.size, 0)
  assert.equal(tools.size, 0)
  assert.equal(services.size, 0)
  assert.equal(service.listSnapshots('s1').length, 0)
})

test('plugin honors registerRoutes: false and registerTool: false and works without connection or tools', async () => {
  const { ctx, routes, tools, services } = createMockContext({ withConnection: false, withTools: false })
  plugin.apply(ctx, { registerRoutes: false, registerTool: false })
  assert.ok(services.get('deepView'))
  assert.equal(routes.size, 0)
  assert.equal(tools.size, 0)
  await ctx.dispose()
})

const HARNESS_CORDIS = join(REPO_ROOT, 'dev', 'harness', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
const HARNESS_TOOLS = join(REPO_ROOT, 'dev', 'harness', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')
const HARNESS_NATIVE = join(REPO_ROOT, 'dev', 'harness', 'node_modules', '@deepseek-ai', 'dsh-tool-registry-native', 'lib', 'index.js')
const HARNESS_SCOPE = join(REPO_ROOT, 'dev', 'harness', 'node_modules', '@deepseek-ai', 'dsh-scope', 'lib', 'index.js')

test(
  'real Cordis 4.2 + @deepseek-ai/dsh-tools lifecycle: optional injection, dynamic mount, and disposal',
  { skip: !existsSync(HARNESS_CORDIS) || !existsSync(HARNESS_TOOLS) || !existsSync(HARNESS_NATIVE) },
  async (t) => {
    const { Context } = await import(pathToFileURL(HARNESS_CORDIS).href)
    const { default: ToolRuntime } = await import(pathToFileURL(HARNESS_TOOLS).href)
    const nativeRegistryPlugin = await import(pathToFileURL(HARNESS_NATIVE).href)
    const { createScope } = await import(pathToFileURL(HARNESS_SCOPE).href)

    const ctx = new Context()
    t.after(async () => ctx.fiber.dispose())

    // Load dk-dsh-deep-view before connection/tools exist — must still provide deepView without failing.
    const pluginFiber = await ctx.plugin(plugin)
    const deepView = ctx.get('deepView')
    assert.ok(deepView)
    assert.equal(ctx.get('tools'), undefined)

    // Now mount ToolRuntime + NativeToolRegistry and connection dynamically.
    await ctx.plugin({
      name: 'test-system-prompt',
      provide: ['systemPrompt'],
      apply(sub) {
        sub.provide('systemPrompt', {
          section: () => () => {},
          getSectionOrder: () => 500,
          tools: () => () => {},
        })
      },
    })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(nativeRegistryPlugin)

    const mountedRoutes = new Map()
    await ctx.plugin({
      name: 'test-connection',
      provide: ['connection'],
      apply(sub) {
        sub.provide('connection', {
          fetch: {
            register(route) {
              mountedRoutes.set(route.path, route)
              return () => mountedRoutes.delete(route.path)
            },
          },
        })
      },
    })

    // Wait a tick for async Cordis inject fibers to activate.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(mountedRoutes.has('/api/deep-view/deep-view-rich.js'))
    assert.ok(mountedRoutes.has('/api/deep-view/deep-view-html-frame.html'))
    const tool = ctx.tools.get('show_view')
    assert.ok(tool)
    assert.equal(tool.name, 'show_view')

    let concluded = false
    const out = await tool.execute({
      title: 'Confirm',
      view: { type: 'options', id: 'pick', options: [{ label: 'One' }, { label: 'Two' }] },
    }, {
      agent: { id: 'real-agent' },
      callId: 'rc1',
      concludeTurn: () => { concluded = true },
    })
    assert.equal(concluded, true)
    assert.match(out, /The view is on screen/)
    assert.ok(deepView.getPending('real-agent'))

    // Execute through the real dsh-tools batch pipeline as well (both display and interactive).
    const displayBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'rc2',
        name: 'show_view',
        arguments: JSON.stringify({ title: 'Metric', view: { type: 'metric', label: 'Uptime', value: '99.9%' }, await_reply: false }),
      }],
      signal: new AbortController().signal,
    })
    assert.equal(displayBatch.concluded, false)
    assert.equal(displayBatch.results[0].result.isError, false)
    assert.match(displayBatch.results[0].result.content?.[0]?.text ?? '', /The view is on screen/)

    const interactiveBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'rc3',
        name: 'show_view',
        arguments: JSON.stringify({ title: 'Confirm', view: { type: 'confirm', id: 'ok' } }),
      }],
      signal: new AbortController().signal,
    })
    assert.equal(interactiveBatch.concluded, true)
    assert.equal(interactiveBatch.results[0].result.isError, false)
    assert.match(interactiveBatch.results[0].result.content?.[0]?.text ?? '', /user's answer arrives/)

    // Scoped agent can shadow global show_view without affecting unscoped lookups.
    await ctx.plugin({
      name: 'test-scoped-shadow',
      inject: ['tools'],
      apply(inner) {
        const scopedAgent = {}
        const scope = createScope(inner, scopedAgent)
        inner.effect(() => () => scope.dispose())
        scope.ctx.tools.register({
          name: 'show_view',
          description: 'custom-bot-scoped',
          parameters: { type: 'object', additionalProperties: true },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
          execute: async () => 'scoped',
        })
        assert.equal(inner.tools.get('show_view', scopedAgent)?.description, 'custom-bot-scoped')
        assert.equal(inner.tools.get('show_view')?.name, 'show_view')
      },
    })

    await pluginFiber.dispose()
    assert.equal(ctx.get('deepView'), undefined)
    assert.equal(ctx.tools.get('show_view'), undefined)
    assert.equal(mountedRoutes.size, 0)
  },
)
