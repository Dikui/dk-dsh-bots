import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const clientSource = readFileSync(join(rootDir, 'client.js'), 'utf8')

/** Minimal synchronous React stub for evaluating pure slot components without DOM/bundler deps. */
function makeReactStub() {
  const Fragment = Symbol('Fragment')
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
  })
  return {
    Fragment,
    createElement,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: fn => fn,
  }
}

/** Flatten virtual element trees for deterministic structural assertions. */
function collectNodes(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out)
    return out
  }
  if (typeof node === 'object') {
    out.push(node)
    if (node.props && 'children' in node.props) collectNodes(node.props.children, out)
  }
  return out
}

test('client.js obeys DSH UI plugin rules (no ui-primitives imports, registers official slots, cleans up)', () => {
  assert.equal(
    /(?:require\(|import\s+[^;]*from)\s*['"]@deepseek-ai\/dsh-client-ui-primitives/.test(clientSource),
    false,
    'client.js must not import @deepseek-ai/dsh-client-ui-primitives',
  )

  let loadedModule
  const headNodes = []
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document

  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        loadedModule = entry
      },
    },
  }
  globalThis.document = {
    head: {
      querySelectorAll: () => [],
      appendChild(node) {
        headNodes.push(node)
      },
    },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        attrs: {},
        textContent: '',
        setAttribute(k, v) { this.attrs[k] = v },
        remove() {
          const idx = headNodes.indexOf(this)
          if (idx >= 0) headNodes.splice(idx, 1)
        },
      }
    },
  }

  try {
    const reactStub = makeReactStub()
    // eslint-disable-next-line no-new-func
    new Function(clientSource)()
    assert.equal(loadedModule.id, 'dk-dsh-bots')
    const plugin = loadedModule.factory((id) => {
      assert.equal(id, 'react')
      return reactStub
    })

    const slotRegistrations = []
    const rightTabs = []
    const effectDisposers = []
    let localeRegistered = false

    const makeCtx = () => {
      const ctx = {
        locale: {
          register(ns, dict) {
            assert.equal(ns, 'dk-dsh-bots')
            assert.ok(dict.en && dict.zh)
            localeRegistered = true
            return () => { localeRegistered = false }
          },
          bind: () => key => key,
          getSnapshot: () => ({ active: 'zh' }),
        },
        slots: {
          inject(_name, factory) {
            return factory()
          },
          register(opts, Component) {
            const record = { opts, Component, disposed: false }
            slotRegistrations.push(record)
            return () => { record.disposed = true }
          },
        },
        layout: {
          selectPanel: () => {},
        },
        uiWorkspace: {
          openSession: () => {},
        },
        sidebarRightTabs: {
          register(def) {
            const rec = { def, disposed: false }
            rightTabs.push(rec)
            return () => { rec.disposed = true }
          },
        },
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') effectDisposers.push(cleanup)
          return cleanup
        },
        inject(deps, fn) {
          if (deps.every(d => d in ctx)) {
            const childCleanups = []
            const scoped = {
              ...ctx,
              effect(fn2) {
                const c = fn2()
                if (typeof c === 'function') childCleanups.push(c)
                return c
              },
            }
            fn(scoped)
            return {
              dispose() {
                while (childCleanups.length > 0) childCleanups.pop()()
              },
            }
          }
          return { dispose() {} }
        },
      }
      return ctx
    }

    plugin.apply(makeCtx())

    assert.equal(localeRegistered, true)
    assert.equal(headNodes.length, 1, 'injects stylesheet into document.head')

    const slotNames = slotRegistrations.map(r => `${r.opts.name}:${r.opts.key ?? r.opts.id ?? ''}`)
    assert.ok(slotNames.includes('sidebar.session.action:dk-dsh-bots-sidebar'))
    assert.ok(slotNames.includes('sidebar.panellist:dk-dsh-bots'))
    assert.ok(slotNames.includes('sidebar.panellist.trailing:dk-dsh-bots'))
    assert.ok(slotNames.includes('main:dk-dsh-bots'))
    assert.ok(slotNames.includes('sidebar.right.pane.tab:dk-dsh-bots:board'))
    assert.ok(slotNames.includes('sidebar.right.pane.tab.title:dk-dsh-bots:board'))
    assert.equal(rightTabs.length, 1)
    assert.equal(rightTabs[0].def.id, 'dk-dsh-bots:board')

    // Verify HOC slot behavior across collapsed rail (`wide: false`) vs expanded (`wide: true`).
    const hocEntry = slotRegistrations.find(r => r.opts.name === 'sidebar.session.action')
    const nativeButton = reactStub.createElement('button', { id: 'native-new-session' }, 'New')
    const collapsedTree = hocEntry.Component({ wide: false, children: nativeButton })
    assert.equal(collapsedTree, nativeButton, 'collapsed rail returns children untouched')

    const expandedTree = hocEntry.Component({ wide: true, children: nativeButton })
    const expandedNodes = collectNodes(expandedTree)
    assert.ok(expandedNodes.some(n => n.props?.id === 'native-new-session'))
    assert.ok(expandedNodes.some(n => 'data-dk-bots-sidebar' in (n.props ?? {})))

    // Verify clean disposal of all effects, slots, styles, and locale registrations.
    while (effectDisposers.length > 0) effectDisposers.pop()()
    assert.equal(headNodes.length, 0, 'removes stylesheet on dispose')
    assert.equal(localeRegistered, false, 'unregisters locale on dispose')
    assert.equal(slotRegistrations.every(r => r.disposed), true, 'disposes all slot registrations')
    assert.equal(rightTabs.every(r => r.disposed), true, 'disposes right sidebar tab type')
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
})
