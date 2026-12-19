// Adapted from upstream PR #4094 (#4077) for dk-dsh-bots 0.0.45:
// exercises capabilities.js and the shared mcp-client-loader.js only (connectors/ and plugins/ do not exist in 0.0.45).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as realAppBoot from '@deepseek-ai/dsh-app-boot'
import { createRuntime } from '../index.js'
import { createMcpClientLoader } from '../src/host/mcp-client-loader.js'
import { fakeContext } from './fake-ctx.js'

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const APP_BOOT = '@deepseek-ai/dsh-app-boot'

const INSTALLED_ENTRY = `export default {
  name: 'dsh-mcp-client-installed',
  apply(ctx, config) {
    ctx.tools.register({ name: \`mcp__\${config.serverName}__get_me\`, description: 'stub MCP tool' })
  },
}
`
const PROFILE_ENTRY = `export default {
  name: 'dsh-mcp-client-profile',
  apply(ctx) {
    void ctx.root
  },
}
`

const CAPABILITY_TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 } },
  rooms: {},
  agents: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 1,
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function writeEntry(packageDir, source, relative = 'lib/index.js') {
  const file = join(packageDir, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, source)
}

function writeMcpPackage(root, { version, broken = false, includeEntry = true, entrySource, manifest } = {}) {
  const packageDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-mcp-client')
  writeJson(join(packageDir, 'package.json'), manifest ?? {
    name: MCP_CLIENT,
    version,
    type: 'module',
    main: 'lib/index.js',
    exports: { '.': { default: './lib/index.js' } },
  })
  if (includeEntry) writeEntry(packageDir, entrySource ?? (broken ? PROFILE_ENTRY : INSTALLED_ENTRY))
  return packageDir
}

function writeInstalledEntry(packageDir) {
  writeEntry(packageDir, INSTALLED_ENTRY)
}

function makeLoader({ profileDir, bareBaseDir }) {
  const imported = []
  async function importPackageDir(packageDir) {
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
    const dot = manifest.exports?.['.']
    const entry = (typeof dot === 'string' ? dot : dot?.default) ?? manifest.main ?? 'index.js'
    return import(pathToFileURL(resolve(packageDir, entry)).href)
  }
  function localPath(specifier) {
    if (specifier.startsWith('file://')) return fileURLToPath(specifier)
    if (specifier.startsWith('/') || /^[A-Za-z]:[\\/]/.test(specifier)) return specifier
    if (specifier.startsWith('.')) return resolve(bareBaseDir, specifier)
    return null
  }
  return {
    imported,
    unwrapExports(exports) {
      if (exports == null) return exports
      const value = exports.default ?? exports
      if (!value.__esModule) return value
      return value.default ?? value
    },
    async import(specifier) {
      imported.push(specifier)
      if (specifier === APP_BOOT) return realAppBoot
      if (specifier === MCP_CLIENT) {
        return importPackageDir(join(bareBaseDir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client'))
      }
      const filePath = localPath(specifier)
      if (filePath !== null && existsSync(filePath)) {
        const stats = statSync(filePath)
        if (stats.isDirectory()) return importPackageDir(filePath)
        if (filePath.endsWith('package.json')) return importPackageDir(dirname(filePath))
        return import(pathToFileURL(filePath).href)
      }
      throw new Error(`Cannot resolve ${specifier} from ${profileDir}`)
    },
  }
}

function makeFixture(t, {
  withProfileContext = true,
  bareBase = 'profile',
  installEntry = true,
  state = CAPABILITY_TEAM,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-capabilities-mcp-'))
  const home = join(root, 'home')
  writeJson(join(home, 'state.json'), state)

  const installDir = join(root, 'install')
  const profileDir = join(root, 'profile')
  writeJson(join(installDir, 'package.json'), { name: 'dsbot-test-install', private: true })
  writeJson(join(profileDir, 'package.json'), { name: 'dsbot-test-profile', private: true })
  const installPackageDir = writeMcpPackage(installDir, {
    version: '0.3.0-rc.2',
    broken: false,
    includeEntry: installEntry,
  })
  const profilePackageDir = writeMcpPackage(profileDir, { version: '0.2.1-rc.5', broken: true })

  const loader = makeLoader({
    profileDir,
    bareBaseDir: bareBase === 'install' ? installDir : profileDir,
  })
  const services = { loader }
  if (withProfileContext) {
    services.profileContext = {
      dir: profileDir,
      installAnchor: join(installDir, 'package.json'),
    }
  }
  const ctx = fakeContext({ services })
  const appliedPlugins = []
  const appliedTools = []
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    ctx,
    rt,
    loader,
    installDir,
    profileDir,
    installPackageDir,
    profilePackageDir,
    appliedPlugins,
    appliedTools,
    home,
  }
}

function makeCapabilityAgent(id, hooks) {
  const disposers = []
  const agentCtx = {
    isolate: fakeContext().isolate,
    tools: {
      register(tool) {
        hooks.appliedTools.push(tool?.name)
        return () => {}
      },
    },
    extend(meta) {
      return Object.assign(Object.create(this), meta)
    },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    plugin(plugin, config) {
      const mountCtx = this
      hooks.appliedPlugins.push(plugin?.name)
      const ready = Promise.resolve().then(async () => {
        if (typeof plugin?.apply === 'function') await plugin.apply(mountCtx, config)
      })
      return { await: () => ready, dispose() {} }
    },
    dispose() {
      for (const dispose of disposers.reverse()) dispose()
    },
    get root() {
      throw new Error('cannot get property "root" without inject')
    },
  }
  return { id, session: { id }, ctx: agentCtx }
}

async function mountCapability(fixture) {
  await fixture.rt.load()
  fixture.ctx.sessionTitle = { rename: async () => {} }
  const agent = makeCapabilityAgent('chief', fixture)
  fixture.rt.resolveAgent = async sessionId => (sessionId === 'chief' ? agent : undefined)
  await fixture.rt.capabilitySave({
    name: 'echo',
    kind: 'mcp',
    description: 'Echo service',
    transport: 'streamable-http',
    url: 'https://example.test/mcp',
  }, { botId: 'chief' })
  await fixture.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'chief')
  await fixture.ctx.emitAsync('agent/created', { agent })
  await fixture.rt.scheduleCapabilitiesReconcile()
  return agent
}

test('capabilities mounts the installed MCP client for a capability instead of a profile copy needing ctx.root (#4077)', async (t) => {
  const fixture = makeFixture(t, { state: CAPABILITY_TEAM })
  await mountCapability(fixture)
  const status = fixture.rt.capabilityStatusesView().chief.echo
  assert.equal(status?.state, 'ready', status?.error)
  assert.ok(fixture.appliedPlugins.includes('dsh-mcp-client-installed'), JSON.stringify(fixture.appliedPlugins))
  assert.ok(fixture.appliedTools.includes('mcp__echo__get_me'), JSON.stringify(fixture.appliedTools))
})

test('capabilities clears a transient installed-client load failure so reconcile retries (#4077)', async (t) => {
  const fixture = makeFixture(t, { state: CAPABILITY_TEAM, installEntry: false })
  await mountCapability(fixture)
  assert.equal(fixture.rt.capabilityStatusesView().chief.echo?.state, 'error')

  writeInstalledEntry(fixture.installPackageDir)
  await fixture.rt.scheduleCapabilitiesReconcile()
  const status = fixture.rt.capabilityStatusesView().chief.echo
  assert.equal(status?.state, 'ready', status?.error)
  assert.ok(fixture.appliedPlugins.includes('dsh-mcp-client-installed'), JSON.stringify(fixture.appliedPlugins))
  assert.ok(fixture.appliedTools.includes('mcp__echo__get_me'), JSON.stringify(fixture.appliedTools))
})

function writeDirectInstallRoot(root) {
  writeJson(join(root, 'install', 'package.json'), { name: 'direct-install', private: true })
  return join(root, 'install')
}

function writeDirectMcpPackage(installDir, { manifest, files }) {
  const packageDir = join(installDir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client')
  writeJson(join(packageDir, 'package.json'), {
    name: MCP_CLIENT,
    version: '0.3.0-rc.2',
    type: 'module',
    ...manifest,
  })
  for (const [relative, content] of Object.entries(files)) writeEntry(packageDir, content, relative)
  return packageDir
}

function makeDirectLoader({ installDir, profileDir, appBoot = realAppBoot, fallbackPlugin = { name: 'fallback-bare', apply() {} } }) {
  const imported = []
  const loader = {
    imported,
    async import(specifier) {
      imported.push(specifier)
      if (specifier === APP_BOOT) {
        if (appBoot === 'throw') throw new Error('app boot unavailable')
        return appBoot
      }
      if (specifier === MCP_CLIENT) return { default: fallbackPlugin }
      throw new Error(`unexpected import ${specifier}`)
    },
    unwrapExports(exports) {
      return exports?.default ?? exports
    },
  }
  const profileContext = {
    dir: profileDir,
    installAnchor: join(installDir, 'package.json'),
  }
  const ctx = {
    get(name) {
      if (name === 'loader') return loader
      if (name === 'profileContext') return profileContext
      return undefined
    },
  }
  return { ctx, loader, imported }
}

test('the shared loader follows Node conditional exports and falls back to main or index.js (#4077)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-mcp-loader-exports-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const conditionalInstall = writeDirectInstallRoot(join(root, 'conditional'))
  writeDirectMcpPackage(conditionalInstall, {
    manifest: {
      exports: {
        '.': {
          types: './lib/types.d.ts',
          node: {
            types: './lib/node.d.ts',
            import: './lib/node-entry.js',
            default: './lib/node-default-entry.js',
          },
          default: './lib/default-entry.js',
        },
      },
    },
    files: {
      'lib/node-entry.js': "export default { name: 'node-import-entry', apply() {} }\n",
      'lib/node-default-entry.js': "export default { name: 'node-default-entry', apply() {} }\n",
      'lib/default-entry.js': "export default { name: 'default-entry', apply() {} }\n",
    },
  })
  const { ctx: conditionalCtx } = makeDirectLoader({
    installDir: conditionalInstall,
    profileDir: join(root, 'profile'),
  })
  const conditionalLoad = createMcpClientLoader(conditionalCtx, { unavailableError: 'unavailable' })
  assert.equal((await conditionalLoad()).name, 'node-import-entry')

  const mainInstall = writeDirectInstallRoot(join(root, 'main'))
  writeDirectMcpPackage(mainInstall, {
    manifest: { main: 'lib/main-entry.js' },
    files: { 'lib/main-entry.js': "export default { name: 'main-entry', apply() {} }\n" },
  })
  const { ctx: mainCtx } = makeDirectLoader({ installDir: mainInstall, profileDir: join(root, 'profile') })
  const mainLoad = createMcpClientLoader(mainCtx, { unavailableError: 'unavailable' })
  assert.equal((await mainLoad()).name, 'main-entry')

  const indexInstall = writeDirectInstallRoot(join(root, 'index'))
  writeDirectMcpPackage(indexInstall, {
    manifest: {},
    files: { 'index.js': "export default { name: 'index-entry', apply() {} }\n" },
  })
  const { ctx: indexCtx } = makeDirectLoader({ installDir: indexInstall, profileDir: join(root, 'profile') })
  const indexLoad = createMcpClientLoader(indexCtx, { unavailableError: 'unavailable' })
  assert.equal((await indexLoad()).name, 'index-entry')
})

test('the shared loader rejects entries outside the installed package and rethrows import failures (#4077)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-mcp-loader-bounds-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const escapeInstall = writeDirectInstallRoot(join(root, 'escape'))
  const escapeDir = writeDirectMcpPackage(escapeInstall, {
    manifest: { exports: { '.': '../outside-entry.js' } },
    files: {},
  })
  writeEntry(escapeDir, "export default { name: 'outside-entry', apply() {} }\n", '../outside-entry.js')
  const { ctx: escapeCtx, loader: escapeLoader } = makeDirectLoader({
    installDir: escapeInstall,
    profileDir: join(root, 'profile'),
  })
  const escapeLoad = createMcpClientLoader(escapeCtx, { unavailableError: 'unavailable' })
  await assert.rejects(escapeLoad(), /escapes the package directory/)
  assert.equal(escapeLoader.imported.includes(MCP_CLIENT), false)

  const brokenInstall = writeDirectInstallRoot(join(root, 'broken'))
  writeDirectMcpPackage(brokenInstall, {
    manifest: { exports: './lib/throws.js' },
    files: { 'lib/throws.js': "throw new Error('installed-client-import-boom')\n" },
  })
  const { ctx: brokenCtx, loader: brokenLoader } = makeDirectLoader({
    installDir: brokenInstall,
    profileDir: join(root, 'profile'),
  })
  const brokenLoad = createMcpClientLoader(brokenCtx, { unavailableError: 'unavailable' })
  await assert.rejects(brokenLoad(), /installed-client-import-boom/)
  assert.equal(brokenLoader.imported.includes(MCP_CLIENT), false)
})

test('the shared loader falls back to the bare import when app-boot resolution is unavailable (#4077)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-mcp-loader-fallback-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const installDir = writeDirectInstallRoot(join(root, 'install'))
  writeJson(join(root, 'profile', 'package.json'), { name: 'profile', private: true })

  for (const appBoot of [{}, 'throw', { resolveBundleDir() { throw new Error('not installed') } }]) {
    const { ctx, imported } = makeDirectLoader({
      installDir,
      profileDir: join(root, 'profile'),
      appBoot,
    })
    const load = createMcpClientLoader(ctx, { unavailableError: 'unavailable' })
    assert.equal((await load()).name, 'fallback-bare')
    assert.ok(imported.includes(MCP_CLIENT))
  }

  const { ctx: invalidCtx } = makeDirectLoader({
    installDir,
    profileDir: join(root, 'profile'),
  })
  invalidCtx.get = () => ({})
  const invalidLoad = createMcpClientLoader(invalidCtx, { unavailableError: 'custom unavailable wording' })
  await assert.rejects(invalidLoad(), /custom unavailable wording/)
})
