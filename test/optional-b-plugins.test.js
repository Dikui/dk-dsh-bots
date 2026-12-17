import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import {
  DSH_IM_TOOLS,
  HARD_CONFLICT_TOOLS,
  evaluateTool,
  probeOptionalBPlugins,
  readPluginInventory,
} from '../src/host/bot-access-policy.js'
import { DEEP_VIEW_HTML_FRAME_ROUTE, DEEP_VIEW_RICH_ROUTE } from '../src/host/deep-view-assets.js'
import { adapters } from '../src/host/im/platforms/index.js'
import * as deepViewPlugin from '../packages/dk-dsh-deep-view/index.js'
import * as ocrPlugin from '../packages/dk-dsh-ocr/index.js'
import * as connectorsOAuthPlugin from '../packages/dk-dsh-connectors-oauth/index.js'
import * as imAdaptersPlugin from '../packages/dk-dsh-im-adapters/index.js'
import { fakeContext } from './fake-ctx.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const B_PACKAGES = [
  'dk-dsh-deep-view',
  'dk-dsh-ocr',
  'dk-dsh-connectors-oauth',
  'dk-dsh-im-adapters',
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

function makeTool(name) {
  return {
    name,
    description: `Tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => `ran:${name}`,
  }
}

function makeSeedTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    bots: {
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Standard',
        role: 'Lead',
        model: 'opt-test/chat',
        createdAt: 1,
      },
      priv: {
        id: 'priv',
        sessionId: 'priv-s',
        name: 'Private',
        role: 'Vault',
        private: true,
        model: 'opt-test/chat',
        createdAt: 2,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'TeamRoom',
        sessionId: 'r1-relay',
        members: ['std'],
        sessions: { std: 'r1-std' },
        createdAt: 3,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    ...extra,
  }
}

class MockAdapter extends LlmAdapter {
  async resolveModel(provider, id) {
    return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
  }
  async *stream() {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeCordisBridgeHost(root) {
  const hostCtx = fakeContext()
  hostCtx.tools = root.tools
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
  hostCtx.plugin = function (plugin, config) {
    if (this && this !== hostCtx && this.tools && this.tools !== hostCtx.tools) {
      let dispose
      const ready = Promise.resolve()
        .then(() => (typeof plugin?.apply === 'function' ? plugin.apply(this, config) : undefined))
        .then((res) => {
          dispose = typeof res === 'function' ? res : res?.dispose
        })
      return {
        await: () => ready,
        dispose: async () => {
          await ready.catch(() => {})
          await dispose?.()
        },
      }
    }
    return root.plugin(plugin, config)
  }
  return hostCtx
}

test('static boundary: root package.json has zero dependencies on packages/* and packages/* have ZERO reverse deps on dk-dsh-bots', () => {
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  for (const section of ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']) {
    for (const pkgName of B_PACKAGES) {
      assert.equal(rootPkg[section]?.[pkgName], undefined, `root ${section} must not depend on ${pkgName}`)
    }
  }

  for (const file of walkFiles(join(REPO_ROOT, 'src'))) {
    if (!/\.(?:js|jsx|mjs)$/.test(file)) continue
    const code = readFileSync(file, 'utf8')
    assert.doesNotMatch(code, /packages\/dk-dsh-/, `${file} must not import from packages/dk-dsh-*`)
    for (const pkgName of B_PACKAGES) {
      assert.doesNotMatch(code, new RegExp(`from\\s+['"]${pkgName}(?:/|['"])`), `${file} must not hard-import ${pkgName}`)
    }
  }

  for (const pkgName of B_PACKAGES) {
    const pkgDir = join(REPO_ROOT, 'packages', pkgName)
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    for (const section of ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']) {
      assert.equal(pkg[section]?.['dk-dsh-bots'], undefined, `${pkgName} ${section} must not depend on dk-dsh-bots`)
    }
    for (const file of walkFiles(pkgDir)) {
      if (file.includes(`${join(pkgDir, 'test')}`) || file.includes(`${join(pkgDir, 'assets')}`)) continue
      if (!/\.(?:js|jsx|mjs|yml|json)$/.test(file)) continue
      const content = readFileSync(file, 'utf8')
      assert.doesNotMatch(content, /dk-dsh-bots/, `${file} must have zero references to dk-dsh-bots`)
      assert.doesNotMatch(content, /\.\.\/\.\.\/src\//, `${file} must not import root src/`)
      assert.doesNotMatch(content, /\.\.\/\.\.\/\.\.\/src\//, `${file} must not import root src/`)
    }
  }
})

test('dk-dsh-bots boots and runs core Bot flows cleanly with ZERO B-class plugins mounted', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-zero-b-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeedTeam()))

  const routes = new Map()
  const ctx = fakeContext()
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    routes.set(route.path, route)
    return origRegister(route)
  }
  t.after(() => ctx.dispose())

  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()

  assert.deepEqual(probeOptionalBPlugins(rt), {
    deepView: false,
    ocr: false,
    connectorsOAuth: false,
    imAdapters: false,
    hasPluginInventory: false,
  })

  // Deep View asset routes work standalone without dk-dsh-deep-view.
  const richRoute = routes.get(`/${DEEP_VIEW_RICH_ROUTE}`)
  const htmlRoute = routes.get(`/${DEEP_VIEW_HTML_FRAME_ROUTE}`)
  assert.ok(richRoute && htmlRoute)
  const htmlRes = await htmlRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_HTML_FRAME_ROUTE}`))
  assert.equal(htmlRes.status, 200)
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  const richRes = await richRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`))
  assert.equal(richRes.status, 200)

  // show_view works standalone.
  const showView = rt.teamTools.find(tool => tool.name === 'show_view')
  assert.ok(showView)
  const viewOut = await showView.execute({
    title: 'Status',
    view: { type: 'confirm', id: 'ok', confirmLabel: 'Go', cancelLabel: 'Stop' },
  }, { agent: { id: 'std-s' }, callId: 'c-zero-1', concludeTurn: () => {} })
  assert.match(viewOut, /view is on screen/)
  assert.ok(rt.state.views['std-s'])

  // Connectors & IM views operate cleanly without B-class plugins.
  assert.ok(Array.isArray(rt.connectorsView().connectors))
  assert.ok(Array.isArray(rt.imView().platforms))
  assert.equal(rt.imView().platforms.includes('telegram'), true)
  assert.equal(rt.teamTools.some(tool => tool.name === 'read_document'), false)
})

test('dk-dsh-deep-view interop: reuses routes, prevents duplicate route/tool collision, and preserves Bot card persistence', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-b-deepview-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeedTeam()))

  // 1. When dk-dsh-deep-view claims the exact /api/bot/deep-view-* routes, dk-dsh-bots skips duplicate registration.
  const routesExact = new Map()
  const dupPaths = []
  const ctxExact = fakeContext({
    services: {
      deepView: {
        config: { registerRoutes: true },
        routes: { rich: `/${DEEP_VIEW_RICH_ROUTE}`, htmlFrame: `/${DEEP_VIEW_HTML_FRAME_ROUTE}` },
      },
    },
  })
  ctxExact.connection.fetch.register = (route) => {
    if (routesExact.has(route.path)) dupPaths.push(route.path)
    routesExact.set(route.path, route)
    return () => routesExact.delete(route.path)
  }
  t.after(() => ctxExact.dispose())
  const rtExact = createRuntime(ctxExact, { home, github: false, diagnosticsFile: false })
  await rtExact.load()
  assert.deepEqual(dupPaths, [])
  assert.equal(routesExact.has(`/${DEEP_VIEW_RICH_ROUTE}`), false)
  assert.equal(routesExact.has(`/${DEEP_VIEW_HTML_FRAME_ROUTE}`), false)

  // 2. Real Cordis + ToolsService + real dk-dsh-deep-view plugin mounted on /api/deep-view/* + global show_view.
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  root.llm.registerAdapter(['opt-test'], new MockAdapter())
  await mountAgentLoopTestHarness(root)

  const registeredRoutes = new Map()
  root.provide('connection', {
    fetch: {
      register(route) {
        assert.equal(registeredRoutes.has(route.path), false, `duplicate route ${route.path}`)
        registeredRoutes.set(route.path, route)
        return () => registeredRoutes.delete(route.path)
      },
    },
  })

  await root.plugin(deepViewPlugin)
  const dvService = root.get('deepView')
  assert.ok(dvService)
  let resolveDelegations = 0
  const origResolveViewInput = dvService.resolveViewInput
  dvService.resolveViewInput = (...args) => {
    resolveDelegations += 1
    return origResolveViewInput(...args)
  }

  const hostCtx = makeCordisBridgeHost(root)
  t.after(() => hostCtx.dispose())
  const origFetchRegister = hostCtx.connection.fetch.register
  hostCtx.connection.fetch.register = (route) => {
    assert.equal(registeredRoutes.has(route.path), false, `host must not collide with ${route.path}`)
    registeredRoutes.set(route.path, route)
    const off = origFetchRegister(route)
    return () => {
      registeredRoutes.delete(route.path)
      off()
    }
  }

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  assert.equal(probeOptionalBPlugins(rt).deepView, true)
  assert.ok(registeredRoutes.has('/api/deep-view/deep-view-rich.js'))
  assert.ok(registeredRoutes.has(`/${DEEP_VIEW_RICH_ROUTE}`))
  assert.ok(registeredRoutes.has(`/${DEEP_VIEW_HTML_FRAME_ROUTE}`))

  const richBotRes = await registeredRoutes.get(`/${DEEP_VIEW_RICH_ROUTE}`).fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`))
  assert.equal(richBotRes.status, 200)
  const htmlBotRes = await registeredRoutes.get(`/${DEEP_VIEW_HTML_FRAME_ROUTE}`).fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_HTML_FRAME_ROUTE}`))
  assert.equal(htmlBotRes.status, 200)

  const stdAgent = await root.agentLoop.create(SessionId('std-s'), { provider: 'opt-test', model: 'test' })
  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: stdAgent })
  }

  const visible = root.tools.getAll(stdAgent).filter(d => d.name === 'show_view')
  assert.equal(visible.length, 1, 'Bot show_view must shadow global dk-dsh-deep-view show_view without collision')

  const execRes = await stdAgent.ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'call-dv-1',
      name: 'show_view',
      arguments: JSON.stringify({
        title: 'Approval',
        view: { type: 'confirm', id: 'ok', confirmLabel: 'Confirm', cancelLabel: 'Cancel' },
      }),
    }],
    agent: stdAgent,
    signal: new AbortController().signal,
  })
  assert.equal(execRes.results[0].result.isError, false)
  assert.equal(resolveDelegations, 1, 'Bot show_view must delegate view resolution to mounted deepView service')
  assert.ok(rt.state.views['std-s'], 'Bot card persistence in state.views must stay intact')
})

test('dk-dsh-ocr interop: delegates read_document execution while preserving Bot key isolation and private spill containment', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-b-ocr-'))
  const privWork = mkdtempSync(join(tmpdir(), 'dsb-b-ocr-priv-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    rmSync(privWork, { recursive: true, force: true, maxRetries: 5 })
  })
  const team = makeSeedTeam({ prefs: { deepseekServices: { ocr: true } } })
  team.bots.priv.workDir = privWork
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  root.llm.registerAdapter(['opt-test'], new MockAdapter())
  await mountAgentLoopTestHarness(root)

  // Host credentials hold a different key than Bot auxiliary credentials.
  const hostCreds = {
    describe: async () => ({ configured: true }),
    describeRecord: async () => ({ kind: 'api-key', configured: true }),
    resolve: async () => ({ value: 'sk-host-should-never-leak' }),
    readRecord: async (recordKey) => {
      if (recordKey.startsWith('dk-dsh-bots/key-')) return { kind: 'api-key', key: 'sk-bot-isolated-ocr' }
      return undefined
    },
  }
  root.provide('credentials', hostCreds)
  root.provide('fs', {
    resolve: async (path, { cwd }) => ({ targetKey: `${cwd}/${path}`, displayPath: `${cwd}/${path}` }),
    stat: async () => ({ type: 'file', size: 4 }),
    processPath: target => target.displayPath,
    readBytes: async () => new Uint8Array([37, 80, 68, 70]),
  })
  root.provide('workingDirectory', { ensure: async () => privWork })

  await root.plugin(ocrPlugin)
  const ocrSvc = root.get('ocr')
  assert.ok(ocrSvc, 'dk-dsh-ocr must provide ocr service on Cordis')

  let delegatedCalls = 0
  const origCreateOcrTool = ocrSvc.createOcrTool
  ocrSvc.createOcrTool = (opts) => {
    delegatedCalls += 1
    return origCreateOcrTool(opts)
  }

  const origFetch = globalThis.fetch
  const fetchCalls = []
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), auth: init?.headers?.authorization })
    return new Response(JSON.stringify({
      id: 'ocr-b-1',
      page_count: 1,
      pages: [{ index: 0, text: 'Secret diary '.repeat(800), finish_reason: 'stop' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = origFetch })

  const hostCtx = makeCordisBridgeHost(root)
  t.after(() => hostCtx.dispose())
  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  assert.equal(probeOptionalBPlugins(rt).ocr, true)

  const privAgent = await root.agentLoop.create(SessionId('priv-s'), { provider: 'opt-test', model: 'test' })
  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: privAgent })
  }

  const readDocs = root.tools.getAll(privAgent).filter(d => d.name === 'read_document')
  assert.equal(readDocs.length, 1, 'Bot read_document shadows global dk-dsh-ocr tool without collision')

  const execRes = await privAgent.ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'call-ocr-1', name: 'read_document', arguments: JSON.stringify({ path: 'note.pdf' }) }],
    agent: privAgent,
    signal: new AbortController().signal,
  })
  assert.equal(execRes.results[0].result.isError, false)
  assert.equal(delegatedCalls, 1, 'must delegate OCR tool execution to mounted dk-dsh-ocr')
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].auth, 'Bearer sk-bot-isolated-ocr', 'must preserve Bot auxiliary key isolation')
  const renderedText = execRes.results[0].result.content.map(c => c.text ?? '').join('')
  assert.ok(renderedText.includes('.ocr/priv/priv-s/'), 'private Bot spill containment must remain under .ocr/<botId>/<sessionId>/')
})

test('dk-dsh-connectors-oauth interop: probes connectorsOAuth gateway/URL/catalog cleanly without breaking standalone MCP', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-b-conn-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeedTeam()))

  const mountedMcp = []
  const fakeMcpPlugin = { name: 'mcp-client', apply() {} }
  const ctx = fakeContext({
    services: {
      loader: {
        import: async () => ({ default: fakeMcpPlugin }),
        unwrapExports: mod => mod.default,
      },
    },
  })
  const servicesMap = new Map()
  const baseGet = ctx.get
  ctx.get = name => servicesMap.get(name) ?? baseGet(name)
  ctx.provide = (name, svc) => {
    servicesMap.set(name, svc)
    return () => servicesMap.delete(name)
  }
  ctx.inject = (deps, cb) => {
    if (deps.every(d => ctx.get(d) !== undefined)) cb(ctx)
    return () => {}
  }
  ctx.plugin = (_plugin, config) => {
    mountedMcp.push(config)
    return { await: async () => {}, dispose: () => {} }
  }
  t.after(() => ctx.dispose())
  let urlChecks = 0
  let gatewayBuilds = 0

  const svc = connectorsOAuthPlugin.apply(ctx, { provideService: true })
  const origCreateGateway = svc.createGateway
  svc.createGateway = (opts) => {
    gatewayBuilds += 1
    return origCreateGateway(opts)
  }
  const origUrlCheck = svc.isAllowedConnectorUrl
  svc.isAllowedConnectorUrl = (url) => {
    urlChecks += 1
    return origUrlCheck(url)
  }

  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  assert.equal(probeOptionalBPlugins(rt).connectorsOAuth, true)

  // Adding a custom HTTPS connector exercises isAllowedConnectorUrl via connectorsOAuth,
  // and connecting a keyless connector builds the non-extracting gateway via connectorsOAuth.createGateway.
  await rt.connectorEndpoint('connector-add', { name: 'CustomOAuth', url: 'https://mcp.example.com/mcp', oauth: true })
  assert.ok(urlChecks >= 1, 'connector-add probes connectorsOAuth.isAllowedConnectorUrl')
  assert.ok(rt.connectorsView().connectors.some(c => c.name === 'CustomOAuth'))

  await rt.connectorEndpoint('connector-add', { name: 'Keyless', url: 'https://mcp.example.com/open' })
  assert.equal(gatewayBuilds, 1, 'connector mount delegates gateway creation to connectorsOAuth.createGateway')
  assert.equal(mountedMcp.length, 1)
  assert.equal(mountedMcp[0].transport, 'streamable-http')
  assert.match(mountedMcp[0].headers.Authorization, /^Bearer /)
})

test('dk-dsh-im-adapters interop: probes imAdapters alongside dsh-im-bridge and suppresses duplicate legacy runners', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-b-im-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...makeSeedTeam(),
    im: {
      connections: {
        im_tg1: {
          id: 'im_tg1',
          platform: 'telegram',
          botId: 'std',
          account: { id: 'tg_99', name: '@tg99' },
          settings: { appId: 'tg_99' },
          secrets: {},
          enabled: true,
          paired: [{ id: 'u1', name: 'User', at: 1 }],
          requests: [],
          chats: { u1: { kind: 'direct', title: 'User', at: 1 } },
          createdAt: 1,
        },
      },
    },
  }))

  let legacyTelegramStarts = 0
  const origTg = adapters.telegram
  adapters.telegram = {
    ...origTg,
    connect: () => {
      legacyTelegramStarts += 1
      return { send: async () => ({ messageId: 'legacy' }), stop: () => {} }
    },
  }
  t.after(() => { adapters.telegram = origTg })

  const registeredPlatforms = new Map()
  const providedSources = new Map()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      const promptEvents = []
      agents.set(id, {
        id,
        session: {
          id,
          requestHeader: () => undefined,
          promptEvents,
          snapshotEvents: () => [...promptEvents],
        },
        followup() {},
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  const sessionController = {
    prompt: async (request) => {
      prompts.push(request)
      const session = agentOf(request.sessionId).session
      session.promptEvents.push({
        type: 'user/message',
        data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
      })
      return { ok: true }
    },
    resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
    selectModel: async () => {},
  }
  const sessionsSvc = { flush: async () => true }
  const workspaceRegistry = { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} }
  const ctx = fakeContext({
    services: {
      agents,
      workspaceRegistry,
      sessions: sessionsSvc,
      sessionController,
      imConnector: {
        registerPlatform(descriptor) {
          registeredPlatforms.set(descriptor.id, descriptor)
          return () => registeredPlatforms.delete(descriptor.id)
        },
      },
      im: {
        sources: {
          provide(rule) {
            providedSources.set(rule.id, rule)
            return () => providedSources.delete(rule.id)
          },
        },
        sessions: {
          ensure: async () => { throw new Error('ctx.im.sessions.ensure must NEVER be called') },
        },
        send: async (_chatKey, _content, options = {}) => {
          assert.equal(Object.hasOwn(options, 'session'), false)
          return { status: 'confirmed', handle: { id: 'm1' } }
        },
        status: () => ({
          bots: [{ id: 'telegram:tg_99', platform: 'telegram', selfId: 'tg_99', status: 1 }],
          sources: [...providedSources.values()],
        }),
      },
    },
  })
  Object.assign(ctx, { sessionController, sessions: sessionsSvc, workspaceRegistry })
  const servicesMap = new Map()
  const baseGet = ctx.get
  ctx.get = name => servicesMap.get(name) ?? baseGet(name)
  ctx.provide = (name, svc) => {
    servicesMap.set(name, svc)
    return () => servicesMap.delete(name)
  }
  ctx.inject = (deps, cb) => {
    const hasAll = deps.every(d => ctx.get(d) !== undefined)
    if (hasAll) cb(ctx)
    return () => {}
  }
  t.after(() => ctx.dispose())

  imAdaptersPlugin.apply(ctx, {})
  assert.equal(registeredPlatforms.size, 6)
  assert.ok(ctx.get('imAdapters'))

  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  await rt.imWhenIdle()

  assert.equal(probeOptionalBPlugins(rt).imAdapters, true)
  assert.equal(legacyTelegramStarts, 0, 'dsh-im + imAdapters must suppress duplicate legacy runner')
  assert.equal(providedSources.get('dk-dsh-bots:im_tg1')?.bot, 'telegram:tg_99')

  // Inbound im/message event routes cleanly to the Bot without calling ctx.im.sessions.
  const imMessageHandlers = ctx.listeners.get('im/message') ?? []
  assert.ok(imMessageHandlers.length >= 1)
  const outcome = await imMessageHandlers[0]({
    bot: { id: 'telegram:tg_99', selfId: 'tg_99' },
    source: { id: 'dk-dsh-bots:im_tg1', bot: 'telegram:tg_99' },
    message: {
      id: 'm-in-1',
      key: 'telegram:tg_99|u1|m-in-1',
      chat: { key: 'telegram:tg_99|u1', bot: 'telegram:tg_99', ref: { id: 'u1', type: 'direct', name: 'User' } },
      sender: { id: 'u1', name: 'User', self: false },
      content: { children: [{ type: 'text', attrs: { content: 'hello from imAdapters' }, children: [] }] },
    },
  }, async () => ({ kind: 'ignored' }))
  assert.equal(outcome?.kind, 'handled')
  assert.equal(outcome?.by, 'dk-dsh-bots')
  assert.equal(prompts.length, 1)
  assert.match(JSON.stringify(prompts[0].content), /hello from imAdapters/)
})

test('bot-access-policy treats optional B-plugin tools cleanly, enforces plugin:* deny + pluginInventory, and keeps hard conflicts blocked', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-b-policy-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeedTeam()))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  root.llm.registerAdapter(['opt-test'], new MockAdapter())
  await mountAgentLoopTestHarness(root)

  const inventorySnapshot = {
    entries: [
      { entryId: 'dk-dsh-deep-view', moduleName: 'dk-dsh-deep-view', enabled: true, fiberPhase: 'active' },
      { entryId: 'dk-dsh-ocr', moduleName: 'dk-dsh-ocr', enabled: true, fiberPhase: 'active' },
      { entryId: 'dk-dsh-connectors-oauth', moduleName: 'dk-dsh-connectors-oauth', enabled: true, fiberPhase: 'active' },
      { entryId: 'dk-dsh-im-adapters', moduleName: 'dk-dsh-im-adapters', enabled: true, fiberPhase: 'active' },
    ],
  }
  root.provide('pluginInventory', {
    list: async () => inventorySnapshot,
    snapshot: () => inventorySnapshot,
    mutate: () => { throw new Error('must stay read-only') },
  })
  root.tools.register(makeTool('read_document'))
  root.tools.register(makeTool('mail_list'))
  root.tools.register(makeTool('x_search_posts'))
  for (const imTool of DSH_IM_TOOLS) root.tools.register(makeTool(imTool))

  const hostCtx = makeCordisBridgeHost(root)
  t.after(() => hostCtx.dispose())
  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()

  const probed = probeOptionalBPlugins(rt)
  assert.equal(probed.hasPluginInventory, true)
  assert.equal(probed.deepView, true)
  assert.equal(probed.ocr, true)
  assert.equal(probed.connectorsOAuth, true)
  assert.equal(probed.imAdapters, true)

  const inv = await readPluginInventory(rt)
  assert.equal(inv.available, true)
  assert.equal(inv.entries.length, 4)
  assert.equal(inv.optionalPlugins['dk-dsh-ocr'], true)

  // Non-conflicting B-plugin tools inherit on standard Bots, while hard conflicts (all 8 im_*) remain blocked.
  const heldStd = { isolated: true, added: new Set(['show_view']) }
  for (const bTool of ['show_view', 'read_document', 'mail_list', 'x_search_posts']) {
    assert.equal(HARD_CONFLICT_TOOLS.has(bTool), false, `${bTool} must never be in HARD_CONFLICT_TOOLS`)
    assert.equal(evaluateTool(rt, 'std-s', bTool, { held: heldStd, requireScoped: true }).allow, true)
    assert.equal(evaluateTool(rt, 'priv-s', bTool, { held: { isolated: true, added: new Set() }, requireScoped: true }).allow, false)
  }
  for (const imTool of DSH_IM_TOOLS) {
    assert.equal(HARD_CONFLICT_TOOLS.has(imTool), true)
    assert.equal(evaluateTool(rt, 'std-s', imTool, { held: { isolated: true, added: new Set([imTool]) }, requireScoped: true }).allow, false)
  }

  // dshAccess.deny plugin:<id> blocks optional B-plugin tools cleanly.
  rt.state.bots.std.dshAccess = { mode: 'inherit', deny: ['plugin:dk-dsh-ocr', 'plugin:dk-dsh-connectors-oauth'] }
  assert.equal(evaluateTool(rt, 'std-s', 'read_document', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-s', 'mail_list', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-s', 'x_search_posts', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-s', 'show_view', { held: heldStd, requireScoped: true }).allow, true)
})
