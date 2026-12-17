import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import plugin, {
  name,
  inject,
  apply,
  CONNECTOR_CATALOG,
  createOAuthFlow,
  createBearerGateway,
  createMailConnector,
  createXConnector,
  createConnectorMcpConfig,
} from '../index.js'

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeFakeCordisContext() {
  const services = new Map()
  const effects = []
  const registeredTools = new Map()
  const injectWatchers = []

  const tools = {
    register(def) {
      registeredTools.set(def.name, def)
      return () => registeredTools.delete(def.name)
    },
    unregister(toolName) {
      registeredTools.delete(toolName)
    },
  }

  const ctx = {
    get tools() {
      throw new Error('cannot get property "tools" without inject')
    },
    get mcpClientHost() {
      throw new Error('cannot get property "mcpClientHost" without inject')
    },
    get(svcName) {
      return services.get(svcName)
    },
    provide(svcName, value) {
      services.set(svcName, value)
      if (svcName === 'tools') {
        for (const w of injectWatchers) w(ctx)
      }
      return () => services.delete(svcName)
    },
    inject(deps, cb) {
      const hasAll = deps.every((d) => services.has(d))
      if (hasAll) {
        cb(ctx)
      } else {
        injectWatchers.push(cb)
      }
      return { dispose() {} }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
      return disposer
    },
    async dispose() {
      for (const fn of effects.splice(0).reverse()) {
        await fn()
      }
    },
    _services: services,
    _toolsImpl: tools,
    _registeredTools: registeredTools,
  }

  return ctx
}

test('package exports ., ./oauth, ./gateway, ./catalog, ./mail, ./x, and ./callback-page load standalone', async () => {
  assert.equal(name, 'dk-dsh-connectors-oauth')
  assert.deepEqual(inject, [])
  assert.equal(plugin.name, name)
  assert.equal(typeof apply, 'function')
  assert.equal(typeof createOAuthFlow, 'function')
  assert.equal(typeof createBearerGateway, 'function')
  assert.equal(typeof createMailConnector, 'function')
  assert.equal(typeof createXConnector, 'function')
  assert.ok(CONNECTOR_CATALOG.length > 0)

  const subpaths = [
    'dk-dsh-connectors-oauth',
    'dk-dsh-connectors-oauth/oauth',
    'dk-dsh-connectors-oauth/gateway',
    'dk-dsh-connectors-oauth/catalog',
    'dk-dsh-connectors-oauth/mail',
    'dk-dsh-connectors-oauth/mail/presets',
    'dk-dsh-connectors-oauth/mail/transport',
    'dk-dsh-connectors-oauth/x',
    'dk-dsh-connectors-oauth/x/api',
    'dk-dsh-connectors-oauth/x/installer',
    'dk-dsh-connectors-oauth/x/runner',
    'dk-dsh-connectors-oauth/callback-page',
  ]
  for (const spec of subpaths) {
    const mod = await import(spec)
    assert.ok(mod && typeof mod === 'object', `expected module object for ${spec}`)
  }
})

test('Cordis DSH plugin apply() registers service, waits lazily for tools, builds safe MCP config, and cleans up on dispose', async () => {
  const ctx = makeFakeCordisContext()
  const svc = apply(ctx, {
    gateway: {
      credential: () => ({ url: 'https://mcp.example.com/mcp', token: 'top-secret-upstream-token' }),
    },
    mail: {
      state: {
        connectors: {
          mail: {
            accounts: {
              a1: {
                id: 'a1',
                address: 'u@example.com',
                imap: { host: 'imap.example.com', port: 993, secure: true },
                smtp: { host: 'smtp.example.com', port: 465, secure: true },
              },
            },
          },
        },
      },
      secretValues: { MAIL_U_EXAMPLE_COM_PASSWORD: 'pass' },
    },
    x: {
      state: { connectors: { x: { enabled: true, mode: 'api' } } },
      secretValues: { CONNECTOR_X_BEARER_TOKEN: 'x-bearer' },
    },
  })

  await svc.x.ready
  assert.equal(ctx.get('connectorsOAuth'), svc)
  assert.equal(ctx._registeredTools.size, 0)

  ctx.provide('tools', ctx._toolsImpl)
  assert.ok(ctx._registeredTools.has('mail_search'))
  assert.ok(ctx._registeredTools.has('mail_read'))
  assert.ok(ctx._registeredTools.has('x_search_posts'))
  assert.ok(ctx._registeredTools.has('x_get_user'))

  await svc.gateway.listen()
  const mcpCfg = createConnectorMcpConfig('slack', svc.gateway)
  assert.equal(mcpCfg.transport, 'streamable-http')
  assert.equal(mcpCfg.serverName, 'slack')
  assert.match(mcpCfg.url, /^http:\/\/127\.0\.0\.1:\d+\/c\/slack$/)
  assert.equal(mcpCfg.headers.Authorization, `Bearer ${svc.gateway.nonce}`)
  assert.ok(!JSON.stringify(mcpCfg).includes('top-secret-upstream-token'))

  await ctx.dispose()
  assert.equal(ctx._registeredTools.size, 0)
})

test('zero reverse dependency or relative import against dk-dsh-bots anywhere in package', async () => {
  const pkgJson = JSON.parse(await fs.readFile(path.join(PKG_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkgJson.dependencies?.['dk-dsh-bots'], undefined)
  assert.equal(pkgJson.devDependencies?.['dk-dsh-bots'], undefined)
  assert.equal(pkgJson.peerDependencies?.['dk-dsh-bots'], undefined)

  async function walkJs(dir) {
    const out = []
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...await walkJs(full))
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full)
    }
    return out
  }

  const files = await walkJs(PKG_ROOT)
  assert.ok(files.length >= 15)
  for (const file of files) {
    if (file.endsWith(`${path.sep}plugin.test.js`)) continue
    const code = await fs.readFile(file, 'utf8')
    assert.ok(!code.includes('dk-dsh-bots'), `${file} must not reference dk-dsh-bots`)
    assert.ok(!/\.\.\/\.\.\/src\//.test(code), `${file} must not import root ../../src/`)
  }
})
