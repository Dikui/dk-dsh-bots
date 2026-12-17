import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ADAPTER_CLASSES,
  apply,
  createPlatforms,
  PLATFORM_IDS,
  PLATFORM_METADATA,
  PLATFORMS,
} from '../index.js'
import { createStandaloneContext, h, PlatformError, Status } from '../src/core-bridge.js'

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function collectJsFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      files.push(...collectJsFiles(full))
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      files.push(full)
    }
  }
  return files
}

function sampleConfigFor(platformId, appId = 'app-123') {
  switch (platformId) {
    case 'weixin':
      return { appId, token: 'wx-secret', poll: false, fetch: async () => new Response('{}', { status: 200 }) }
    case 'dingtalk':
      return { appId, clientSecret: 'dt-secret', connect: false, fetch: async () => new Response('{}', { status: 200 }) }
    case 'wecom':
      return { appId, secret: 'wc-secret', connect: false, fetch: async () => new Response('{}', { status: 200 }) }
    case 'telegram':
      return { appId, token: '12345:tg-secret', poll: false, fetch: async () => new Response('{}', { status: 200 }) }
    case 'discord':
      return { appId, token: 'dc-secret', connectSocket: false, fetch: async () => new Response('{}', { status: 200 }) }
    case 'slack':
      return { appId, botToken: 'xoxb-secret', appToken: 'xapp-secret', connectSocket: false, fetch: async () => new Response('{}', { status: 200 }) }
    default:
      throw new Error(`Unexpected platform ${platformId}`)
  }
}

test('package has zero reverse dependency on dk-dsh-bots or root repo src/', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dk-dsh-im-adapters')
  assert.equal(pkg.dependencies['dk-dsh-bots'], undefined)
  assert.equal(pkg.peerDependencies['dk-dsh-bots'], undefined)
  assert.ok(pkg.exports['.'])
  assert.ok(pkg.exports['./package.json'])
  for (const id of PLATFORM_IDS) {
    assert.ok(pkg.exports[`./adapters/${id}`], `missing export ./adapters/${id}`)
  }

  for (const file of collectJsFiles(PKG_ROOT)) {
    const content = readFileSync(file, 'utf8')
    assert.doesNotMatch(content, /from\s+['"]dk-dsh-bots['"]/, `${file} imports dk-dsh-bots`)
    for (const match of content.matchAll(/(?:from|import)\s+['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), match[1])
      assert.ok(target.startsWith(PKG_ROOT + '/') || target === PKG_ROOT, `${file} imports outside package: ${match[1]}`)
    }
  }
})

test('all 6 platform descriptors and adapters satisfy DSH ImConnectorPlatform & Adapter contracts', async () => {
  assert.deepEqual([...PLATFORM_IDS], ['weixin', 'dingtalk', 'wecom', 'telegram', 'discord', 'slack'])
  const ctx = createStandaloneContext()

  for (const id of PLATFORM_IDS) {
    const descriptor = PLATFORMS[id]
    const AdapterClass = ADAPTER_CLASSES[id]
    const meta = PLATFORM_METADATA[id]

    assert.equal(descriptor.id, id)
    assert.equal(descriptor.adapter, AdapterClass)
    assert.equal(typeof descriptor.options, 'function')
    assert.equal(typeof descriptor.satoriId, 'function')
    assert.equal(descriptor.satoriId('demo-app'), `${id}:demo-app`)
    assert.equal(typeof descriptor.adapterConfig, 'function')
    assert.equal(typeof descriptor.check, 'function')
    if (id === 'weixin') assert.equal(typeof descriptor.provision, 'function')

    assert.equal(meta.id, id)
    assert.ok(Array.isArray(meta.modes) && meta.modes.length > 0)

    const resolvedOpts = descriptor.options({})
    const cfg = descriptor.adapterConfig({
      id: 'bot-1',
      platform: id,
      label: id,
      appId: 'demo-app',
      satoriId: descriptor.satoriId('demo-app'),
      options: resolvedOpts,
      enabled: true,
      access: { chats: [], users: [], writable: false },
      createdAt: Date.now(),
    }, resolvedOpts, 'demo-secret')
    assert.ok(cfg && typeof cfg === 'object')

    const adapter = new AdapterClass(ctx, sampleConfigFor(id))
    assert.equal(adapter.platform, id)
    assert.ok(Array.isArray(adapter.modeOrder) && adapter.modeOrder.length > 0)
    assert.ok(adapter.modes && typeof adapter.modes === 'object')
    for (const modeId of adapter.modeOrder) {
      const mode = adapter.modes[modeId]
      assert.ok(mode, `${id} missing mode ${modeId}`)
      assert.equal(mode.id, modeId)
      assert.ok(mode.elements)
      assert.equal(typeof mode.assemble, 'function')
      assert.equal(typeof mode.serialize, 'function')
    }

    assert.equal(typeof adapter.resourceScope, 'function')
    assert.equal(typeof adapter.upload, 'function')
    assert.equal(typeof adapter.sendPayload, 'function')
    assert.equal(typeof adapter.classify, 'function')
    assert.equal(typeof adapter.connect, 'function')
    assert.equal(typeof adapter.disconnect, 'function')

    const scope = adapter.resourceScope({ chat: { id: 'chat-1', type: 'direct' } }, 'image')
    assert.equal(typeof scope, 'string')
    assert.ok(scope.length > 0)

    await adapter.connect()
    assert.equal(adapter.status, Status.ONLINE)
    await adapter.disconnect()

    // Non-editable platforms must not expose editPayload.
    if (['weixin', 'dingtalk', 'wecom'].includes(id)) {
      assert.equal(adapter.editPayload, undefined)
    } else {
      assert.equal(typeof adapter.editPayload, 'function')
      assert.equal(typeof adapter.deletePart, 'function')
    }

    // Error taxonomy verification.
    const perm = adapter.classify(Object.assign(new Error('unauth'), { status: 401 }))
    assert.ok(PlatformError.is(perm))
    assert.equal(perm.kind, 'permission')

    const rl = adapter.classify(Object.assign(new Error('slow'), { status: 429, retryAfter: 3 }))
    assert.equal(rl.kind, 'rate-limit')
    assert.equal(rl.retryAfterMs, 3000)

    const nf = adapter.classify(Object.assign(new Error('gone'), { status: 404 }))
    assert.equal(nf.kind, 'not-found')

    const retryable = adapter.classify(Object.assign(new Error('boom'), { status: 503 }))
    assert.equal(retryable.kind, 'retryable')

    const invalid = adapter.classify(Object.assign(new Error('bad'), { status: 400 }))
    assert.equal(invalid.kind, 'invalid')

    const cancelled = adapter.classify(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    assert.equal(cancelled.kind, 'fatal')
  }
})

test('element fallback degradation and outbound formatting across rich and plain modes', async () => {
  const ctx = createStandaloneContext()
  const tree = [
    h('p', [h('b', 'Bold'), h.text(' and '), h('a', { href: 'https://example.com' }, 'Docs')]),
    h('ul', [h('li', 'Item 1'), h('li', 'Item 2')]),
    h('pre', { lang: 'js' }, 'const x = 1'),
    h('button-group', [
      h('button', { id: 'approve', data: 'go' }, 'Approve'),
      h('button', { type: 'link', href: 'https://example.com/help' }, 'Help'),
    ]),
  ]

  // WeChat plain text mode degrades formatting & buttons cleanly via core fallbacks while keeping all text.
  const wx = new ADAPTER_CLASSES.weixin(ctx, sampleConfigFor('weixin'))
  let wxSent
  wx.sendPayload = async (payload) => {
    wxSent = payload
    return { id: 'm1', kind: 'sendmessage', time: Date.now() }
  }
  const wxRes = await wx.send({ chat: { id: 'u1', type: 'direct' } }, tree)
  assert.ok(wxRes.report.degraded.length > 0)
  assert.match(wxSent.text, /Bold/)
  assert.match(wxSent.text, /Docs/)
  assert.match(wxSent.text, /Item 1/)
  assert.match(wxSent.text, /const x = 1/)
  assert.match(wxSent.text, /Approve/)

  // Telegram HTML mode preserves <b>, <a>, <pre> and builds inline_keyboard buttons without degrading supported tags.
  const tg = new ADAPTER_CLASSES.telegram(ctx, sampleConfigFor('telegram'))
  let tgSent
  tg.sendPayload = async (payload) => {
    tgSent = payload
    return { id: 'm2', kind: 'sendMessage', time: Date.now() }
  }
  const tgRes = await tg.send({ chat: { id: 'c1', type: 'group' } }, tree)
  assert.equal(tgRes.report.degraded.length, 0)
  assert.match(tgSent.params.text, /<b>Bold<\/b>/)
  assert.match(tgSent.params.text, /<a href="https:\/\/example\.com">Docs<\/a>/)
  assert.match(tgSent.params.text, /<pre><code class="language-js">const x = 1<\/code><\/pre>/)
  assert.equal(tgSent.params.reply_markup.inline_keyboard[0].length, 2)

  // Slack mrkdwn mode converts headings/bold/links to Slack mrkdwn syntax and emits Block Kit actions.
  const sl = new ADAPTER_CLASSES.slack(ctx, sampleConfigFor('slack'))
  let slSent
  sl.sendPayload = async (payload) => {
    slSent = payload
    return { id: 'm3', kind: 'message', time: Date.now() }
  }
  const slRes = await sl.send({ chat: { id: 'C1', type: 'group' } }, tree)
  assert.equal(slRes.report.degraded.length, 0)
  assert.match(slSent.text, /\*Bold\*/)
  assert.match(slSent.text, /<https:\/\/example\.com\|Docs>/)
  assert.ok(Array.isArray(slSent.blocks))
  assert.equal(slSent.blocks.at(-1).type, 'actions')
})

test('Cordis apply plugin registers platforms on imConnector / im cleanly and survives missing imConnector', async () => {
  // Without imConnector: no throw, no side effects.
  const bareCtx = createStandaloneContext()
  apply(bareCtx, {})

  // With imConnector: registers all 6 platforms and disposes cleanly.
  const registered = new Map()
  const disposed = []
  const ctx = createStandaloneContext()
  ctx.setService('imConnector', {
    registerPlatform(platform) {
      registered.set(platform.id, platform)
      return () => {
        disposed.push(platform.id)
        registered.delete(platform.id)
      }
    },
  })
  apply(ctx, { fetch: async () => new Response('{}', { status: 200 }) })
  assert.deepEqual([...registered.keys()], [...PLATFORM_IDS])
  await ctx.dispose()
  assert.equal(registered.size, 0)
  assert.equal(disposed.length, 6)

  // With subset platforms & im.registerPlatform.
  const imRegistered = []
  const imCtx = createStandaloneContext()
  imCtx.setService('im', {
    registerPlatform(platform) {
      imRegistered.push(platform.id)
      return () => {}
    },
  })
  apply(imCtx, { platforms: ['weixin', 'wecom'] })
  assert.deepEqual(imRegistered, ['weixin', 'wecom'])
  await imCtx.dispose()

  const map = createPlatforms()
  assert.equal(Object.keys(map).length, 6)
})
