import assert from 'node:assert/strict'
import test from 'node:test'
import { install } from '../src/host/branding.js'
import { installTitle } from '../src/client/branding.js'

test('the browser title stays DS Bot after the host script updates it', () => {
  let callback
  let disconnected = false
  class Observer {
    constructor(fn) { callback = fn }
    observe() {}
    disconnect() { disconnected = true }
  }
  const document = { title: 'DeepSeek Harness', head: { querySelector: () => ({}) } }
  const dispose = installTitle(document, Observer)
  assert.equal(document.title, 'DS Bot')
  document.title = 'DeepSeek Harness'
  callback()
  assert.equal(document.title, 'DS Bot')
  dispose()
  assert.equal(disconnected, true)
})

test('a document without a title element still gets the DS Bot title', () => {
  class Observer {
    observe() { assert.fail('nothing to observe') }
    disconnect() {}
  }
  const document = { title: 'DeepSeek Harness', head: { querySelector: () => null } }
  const dispose = installTitle(document, Observer)
  assert.equal(document.title, 'DS Bot')
  assert.doesNotThrow(dispose)
})

test('a title element created by setting document.title is observed', () => {
  let observed = null
  let callback
  class Observer {
    constructor(fn) { callback = fn }
    observe(target) { observed = target }
    disconnect() {}
  }
  let currentTitle = ''
  let titleElement = null
  const document = {
    get title() { return currentTitle },
    set title(value) {
      currentTitle = value
      titleElement ??= { tagName: 'TITLE' }
    },
    head: { querySelector: () => titleElement },
  }
  const dispose = installTitle(document, Observer)
  assert.equal(document.title, 'DS Bot')
  assert.equal(observed, titleElement)
  document.title = 'DeepSeek Harness'
  callback()
  assert.equal(document.title, 'DS Bot')
  dispose()
})

test('the PWA routes serve a scoped manifest and original DS Bot icons', () => {
  const routes = new Map()
  const web = {
    tapIndex() { assert.fail('Bots must not override the host title, icons or PWA metadata') },
    register(route) { routes.set(route.path, route); return () => {} },
  }
  const ctx = { get: name => name === 'webServer' ? web : undefined, effect: fn => fn() }
  install({ ctx })
  for (const path of [
    '/ds-bot/apple-touch-icon.png',
    '/ds-bot/icon.svg',
    '/ds-bot/icon-192.png',
    '/ds-bot/icon-512.png',
    '/ds-bot/icon-maskable-512.png',
    '/ds-bot/manifest.webmanifest',
  ]) assert.ok(routes.has(path), path)
  assert.equal(routes.size, 6)

  let body
  let headers
  routes.get('/ds-bot/manifest.webmanifest').handler({}, {
    writeHead(status, value) { assert.equal(status, 200); headers = value },
    end(value) { body = value },
  })
  assert.equal(headers['Content-Type'], 'application/manifest+json; charset=utf-8')
  const manifest = JSON.parse(body)
  assert.equal(manifest.name, 'DS Bot')
  assert.equal(manifest.short_name, 'DS Bot')
  assert.equal(manifest.start_url, '../')
  assert.equal(manifest.scope, '../')
  assert.deepEqual(manifest.icons.map(icon => icon.sizes), ['192x192', '512x512', '512x512'])

  for (const path of routes.keys()) {
    if (path.endsWith('.png')) assert.ok(routes.get(path).handler)
  }
  install({ ctx: { get: () => undefined } })
})

test('install attaches through ctx.inject when webServer arrives late', () => {
  const routes = new Map()
  let injectedDeps
  let attachFn
  const web = {
    tapIndex() { assert.fail('Bots must not override the host title, icons or PWA metadata') },
    register(route) { routes.set(route.path, route); return () => {} },
  }
  const ctx = {
    inject(deps, fn) { injectedDeps = deps; attachFn = fn },
    get: () => undefined,
  }
  install({ ctx })
  assert.deepEqual(injectedDeps, ['webServer'])
  assert.equal(routes.size, 0)
  attachFn({ webServer: web, effect: fn => fn() })
  assert.equal(routes.size, 6)
})
