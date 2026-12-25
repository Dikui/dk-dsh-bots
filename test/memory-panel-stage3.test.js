import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: "export { EntryRow, Entries, DreamBackups, DreamPreview, LegacyImportBanner, ClearConfirm } from './src/client/memory-panel.js'",
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let seeds = []
let setters = []
const react = {
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => {
      ctx.value = value
      return children
    }
    return ctx
  },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: (initial) => {
    const index = setters.length
    setters.push([])
    const value = index < seeds.length ? seeds[index] : initial
    return [value, next => setters[index].push(next)]
  },
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}

const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  document: dom.window.document,
  window: { matchMedia: () => ({ matches: false }) },
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: fn => setTimeout(fn, 0),
  cancelAnimationFrame: id => clearTimeout(id),
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { EntryRow, Entries, DreamBackups, DreamPreview, LegacyImportBanner, ClearConfirm } = module.exports

function* walk(node) {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const item of node) yield* walk(item)
    return
  }
  if (typeof node === 'object' && node.type !== undefined) {
    if (typeof node.type === 'function') {
      yield* walk(node.type(node.props))
      return
    }
    yield node
    yield* walk(node.props?.children)
    return
  }
  yield node
}

function render(component, props, stateSeeds = []) {
  seeds = stateSeeds
  setters = []
  return component(props)
}

const texts = tree => [...walk(tree)].filter(node => typeof node === 'string').join(' ')
const elements = (tree, pred) => [...walk(tree)].filter(node => typeof node === 'object' && pred(node))

const OWNER = { id: 'b2', name: 'Writer', group: false }
const NOW = new Date('2026-12-15T12:00:00Z').getTime()

test('EntryRow displays 4-type badges, optional title name, and staleness warning pill', () => {
  for (const [memoryType, expectedLabel] of [
    ['user', 'User'],
    ['feedback', 'Feedback'],
    ['project', 'Project'],
    ['reference', 'Reference'],
  ]) {
    const entry = {
      id: `own:${memoryType}.md`,
      scope: 'own',
      topic: `${memoryType}.md`,
      name: `Title ${memoryType}`,
      memoryType,
      text: `Body for ${memoryType}`,
      added: '2026-12-01',
      source: memoryType,
      pinned: false,
      stale: memoryType === 'project',
      ageDays: memoryType === 'project' ? 5 : 0,
    }
    const tree = render(EntryRow, {
      entry,
      remove: async () => true,
      pin: async () => {},
      layer: async () => {},
      openMove: () => {},
    })
    const badge = elements(tree, n => n.type === 'span' && n.props?.className === 'bt-mem-badge')[0]
    assert.ok(badge, `expected badge for ${memoryType}`)
    assert.equal(badge.props['data-kind'], memoryType)
    assert.equal(texts(badge), expectedLabel)
    assert.match(texts(tree), new RegExp(`Title ${memoryType}`))
    const stale = elements(tree, n => n.type === 'span' && n.props?.className === 'bt-mem-stale')[0]
    if (memoryType === 'project') {
      assert.ok(stale)
      assert.equal(texts(stale), '5d old')
      assert.equal(stale.props.title, 'Saved 5 days ago — verify before relying on it')
    } else {
      assert.equal(stale, undefined)
    }
  }
})

test('LegacyImportBanner shows count, non-destructive subtitle, and invokes onImport', async () => {
  let clicked = 0
  const tree = render(LegacyImportBanner, {
    legacy: { pendingCount: 4 },
    importing: false,
    onImport: () => { clicked += 1 },
  })
  const text = texts(tree)
  assert.match(text, /4 legacy memories found/)
  assert.match(text, /Original files stay untouched/)
  const btn = elements(tree, n => n.type === 'button')[0]
  assert.equal(texts(btn), 'Import legacy memories')
  btn.props.onClick()
  assert.equal(clicked, 1)

  const busyTree = render(LegacyImportBanner, { legacy: { pendingCount: 4 }, importing: true, onImport: () => {} })
  const busyBtn = elements(busyTree, n => n.type === 'button')[0]
  assert.equal(busyBtn.props.disabled, true)
  assert.equal(texts(busyBtn), 'Importing…')
})

test('Entries shows Dream toolbar & DreamBackups only when engineId is set, and Restore calls undoTidy(scope, backupId)', async () => {
  const dreamCalls = []
  const undoCalls = []
  const baseView = {
    entries: [
      { id: 'own:a.md', scope: 'own', topic: 'a.md', memoryType: 'feedback', text: 'Keep it brief', pinned: false },
    ],
    sizes: { own: 120, team: 0 },
    limits: { own: 25_000, team: 25_000 },
    tidy: null,
    backups: {
      own: [{ backupId: 'bk-1', createdAt: '2026-12-15T11:00:00Z', fileCount: 3 }],
      team: [],
    },
  }

  // Built-in mode (no engineId): hides Dream toolbar & snapshots.
  const builtinTree = render(Entries, {
    owner: OWNER,
    view: baseView,
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
    undoTidy: (...args) => undoCalls.push(args),
    runDream: () => dreamCalls.push('dream'),
    now: NOW,
  })
  assert.equal(elements(builtinTree, n => n.props?.className === 'bt-mem-toolbar').length, 0)
  assert.equal(elements(builtinTree, n => n.props?.className === 'bt-mem-backups').length, 0)

  // External engine mode: shows Dream now + Dream snapshots (1) + triggers callbacks.
  const engineTree = render(Entries, {
    owner: OWNER,
    view: { ...baseView, engineId: 'dk-dsh-mem' },
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
    undoTidy: (...args) => undoCalls.push(args),
    runDream: () => dreamCalls.push('dream'),
    now: NOW,
  })
  const engineText = texts(engineTree)
  assert.match(engineText, /Dream now/)
  assert.match(engineText, /Dream snapshots \(1\)/)
  assert.match(engineText, /3 files/)

  const dreamBtn = elements(engineTree, n => n.type === 'button' && texts(n) === 'Dream now')[0]
  assert.ok(dreamBtn)
  dreamBtn.props.onClick()
  assert.deepEqual(dreamCalls, ['dream'])

  const restoreBtn = elements(engineTree, n => n.type === 'button' && texts(n) === 'Restore snapshot')[0]
  assert.ok(restoreBtn)
  await restoreBtn.props.onClick()
  assert.deepEqual(undoCalls, [['own', 'bk-1']])

  // Standalone DreamBackups deduplicates & lists multi-scope backups cleanly.
  const standaloneUndo = []
  const backupsTree = render(DreamBackups, {
    backups: {
      own: [{ backupId: 'bk-own', createdAt: '2026-12-15T10:00:00Z', fileCount: 2 }],
      team: [{ backupId: 'bk-team', createdAt: '2026-12-15T09:00:00Z', fileCount: 1 }],
    },
    scopeOrder: ['own', 'team'],
    restore: (...args) => standaloneUndo.push(args),
    now: NOW,
  })
  assert.match(texts(backupsTree), /Dream snapshots \(2\)/)
  const restoreBtns = elements(backupsTree, n => n.type === 'button' && texts(n) === 'Restore snapshot')
  assert.equal(restoreBtns.length, 2)
  await restoreBtns[1].props.onClick()
  assert.deepEqual(standaloneUndo, [['team', 'bk-team']])
})

test('Entries hides legacy Tidied banner in external engine mode while keeping it in built-in mode', () => {
  const tidy = { scope: 'own', batch: 'bk-9', merged: 1, moved: 0, retired: 2, items: [{ text: 'Merged duplicates' }] }
  const shared = {
    owner: OWNER,
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
    undoTidy: async () => {},
    now: NOW,
  }
  const baseView = {
    entries: [{ id: 'own:a.md', scope: 'own', topic: 'a.md', memoryType: 'feedback', text: 'Rule one', pinned: false }],
    sizes: { own: 50, team: 0 },
    limits: { own: 25_000, team: 25_000 },
    tidy,
    backups: { own: [{ backupId: 'bk-9', createdAt: '2026-12-15T11:00:00Z', fileCount: 1 }], team: [] },
  }

  const builtinTree = render(Entries, { ...shared, view: baseView })
  assert.equal(elements(builtinTree, n => n.props?.className === 'bt-mem-tidy').length, 1)
  assert.match(texts(builtinTree), /Tidied: 1 merged, 0 moved, 2 archived/)

  const engineTree = render(Entries, { ...shared, view: { ...baseView, engineId: 'dk-dsh-mem' } })
  assert.equal(elements(engineTree, n => n.props?.className === 'bt-mem-tidy').length, 0)
  assert.doesNotMatch(texts(engineTree), /Tidied:/)
  assert.match(texts(engineTree), /Dream snapshots \(1\)/)
})

test('EntryRow formats multi-line Markdown headings and lists cleanly without raw # or - prefixes', () => {
  const tree = render(EntryRow, {
    entry: {
      id: 'own:style.md',
      scope: 'own',
      topic: 'style.md',
      name: 'Reply Style',
      memoryType: 'feedback',
      text: '# Reply Style\n\n## Details\n- Concise Chinese bullet points\n- Skip filler',
      pinned: false,
    },
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
  })

  assert.equal(elements(tree, n => n.props?.className === 'bt-mem-entry-text bt-mem-entry-md').length, 1)
  const headings = elements(tree, n => n.props?.className === 'bt-mem-md-h')
  assert.deepEqual(headings.map(h => texts(h)), ['Details'])
  const listItems = elements(tree, n => n.type === 'li' && n.props?.className !== 'bt-mem-entry')
  assert.deepEqual(listItems.map(li => texts(li)), ['Concise Chinese bullet points', 'Skip filler'])
  assert.doesNotMatch(texts(tree), /(?:^|\s)[#-]\s/)
})

test('Entries renders per-section Clear buttons only when non-empty and writable, and toggles inline ClearConfirm', async () => {
  const requested = []
  const confirmed = []
  let cancelled = 0
  const baseView = {
    entries: [
      { id: 'own:a.md', scope: 'own', topic: 'a.md', memoryType: 'feedback', text: 'Own rule', pinned: true },
    ],
    sizes: { own: 40, team: 0 },
    limits: { own: 25_000, team: 25_000 },
  }
  const shared = {
    owner: OWNER,
    view: baseView,
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
    undoTidy: async () => {},
    onRequestClear: scope => requested.push(scope),
    onConfirmClear: scope => confirmed.push(scope),
    onCancelClear: () => { cancelled += 1 },
    now: NOW,
  }

  // Only non-empty `own` section shows Clear button; empty `team` section does not.
  const tree = render(Entries, shared)
  const clearBtns = elements(tree, n => n.type === 'button' && n.props?.className === 'bt-mem-clear-btn')
  assert.equal(clearBtns.length, 1)
  assert.equal(clearBtns[0].props['aria-label'], "Clear Writer's memory")
  clearBtns[0].props.onClick()
  assert.deepEqual(requested, ['own'])

  // Read-only hides Clear buttons completely.
  const roTree = render(Entries, { ...shared, readOnly: true })
  assert.equal(elements(roTree, n => n.type === 'button' && n.props?.className === 'bt-mem-clear-btn').length, 0)

  // Inline ClearConfirm renders directly under targeted section and invokes cancel/confirm.
  const confirmTree = render(Entries, { ...shared, pendingClear: 'own' })
  const dialog = elements(confirmTree, n => n.props?.role === 'alertdialog')[0]
  assert.ok(dialog)
  assert.match(texts(dialog), /Permanently delete the 1 entry in Writer's memory\?/)
  const buttonsInDialog = elements(dialog, n => n.type === 'button')
  assert.equal(buttonsInDialog.length, 2)
  buttonsInDialog[0].props.onClick()
  buttonsInDialog[1].props.onClick()
  assert.equal(cancelled, 1)
  assert.deepEqual(confirmed, ['own'])
})

test('ClearConfirm formats singular and plural warnings and disables buttons while busy', () => {
  const single = render(ClearConfirm, { scopeLabel: 'Team memory', count: 1, busy: false, onCancel: () => {}, onConfirm: () => {} })
  assert.match(texts(single), /Permanently delete the 1 entry in Team memory\? Pinned memories and history will also be removed and cannot be undone\./)

  const multi = render(ClearConfirm, { scopeLabel: 'Group memory', count: 4, busy: true, onCancel: () => {}, onConfirm: () => {} })
  assert.match(texts(multi), /Permanently delete all 4 entries in Group memory\? Pinned memories and history will also be removed and cannot be undone\./)
  const btns = elements(multi, n => n.type === 'button')
  assert.equal(btns[0].props.disabled, true)
  assert.equal(btns[1].props.disabled, true)
  assert.equal(texts(btns[1]), 'Clearing…')
})

test('EntryRow renders workspace badge when entry.workspace is set', () => {
  const tree = render(EntryRow, {
    entry: {
      id: 'own:project_wt.md',
      scope: 'own',
      topic: 'project_wt.md',
      name: 'Release rule',
      memoryType: 'project',
      workspace: 'dk-dsh-mem',
      text: 'Check manifest hashes',
      added: '2026-12-20',
      pinned: false,
    },
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
  })
  const wsBadge = elements(tree, n => n.type === 'span' && n.props?.className === 'bt-mem-badge' && n.props['data-kind'] === 'workspace')[0]
  assert.ok(wsBadge)
  assert.equal(texts(wsBadge), 'dk-dsh-mem')
})

test('DreamPreview shows checklist, mass-delete alert above 50%, toggles items, and disables apply when empty', () => {
  const toggled = []
  let applied = 0
  let cancelled = 0
  const items = [
    { index: 0, kind: 'delete', file: 'a.md', name: 'Old A', description: 'Drop A' },
    { index: 1, kind: 'delete', file: 'b.md', name: 'Old B', description: 'Drop B' },
    { index: 2, kind: 'update', file: 'c.md', name: 'Merged C', description: 'Keep C' },
  ]
  const warnTree = render(DreamPreview, {
    preview: { summary: 'Tidy plan', items, existingCount: 3, selected: new Set([0, 1, 2]) },
    onToggle: idx => toggled.push(idx),
    onCancel: () => { cancelled += 1 },
    onApply: () => { applied += 1 },
  })
  const alert = elements(warnTree, n => n.props?.role === 'alert')[0]
  assert.ok(alert)
  assert.match(texts(alert), /remove 2 of 3 memories/)

  const checkboxes = elements(warnTree, n => n.type === 'input' && n.props?.type === 'checkbox')
  assert.equal(checkboxes.length, 3)
  checkboxes[1].props.onChange()
  assert.deepEqual(toggled, [1])

  const buttons = elements(warnTree, n => n.type === 'button')
  assert.equal(texts(buttons[1]), 'Apply (3)')
  assert.equal(buttons[1].props.disabled, false)
  buttons[0].props.onClick()
  buttons[1].props.onClick()
  assert.equal(cancelled, 1)
  assert.equal(applied, 1)

  const safeTree = render(DreamPreview, {
    preview: { summary: 'Tidy plan', items, existingCount: 3, selected: new Set([0]) },
    onToggle: () => {},
    onCancel: () => {},
    onApply: () => {},
  })
  assert.equal(elements(safeTree, n => n.props?.role === 'alert').length, 0)

  const emptyTree = render(DreamPreview, {
    preview: { summary: 'Tidy plan', items, existingCount: 3, selected: new Set() },
    onToggle: () => {},
    onCancel: () => {},
    onApply: () => {},
  })
  const emptyBtns = elements(emptyTree, n => n.type === 'button')
  assert.equal(emptyBtns[1].props.disabled, true)
  assert.equal(texts(emptyBtns[1]), 'Apply (0)')
})

test('Entries disables Dream now when readOnly or applyingDream, and targets team scope when own is empty', () => {
  const calls = []
  const shared = {
    owner: OWNER,
    remove: async () => true,
    pin: async () => {},
    layer: async () => {},
    openMove: () => {},
    undoTidy: async () => {},
    runDream: scope => calls.push(scope),
    now: NOW,
  }
  const teamOnlyView = {
    engineId: 'dk-dsh-mem',
    entries: [{ id: 'team:t.md', scope: 'team', topic: 't.md', memoryType: 'project', text: 'Shared rule', pinned: false }],
    sizes: { own: 0, team: 40 },
    limits: { own: 25_000, team: 25_000 },
  }

  const roTree = render(Entries, { ...shared, view: teamOnlyView, readOnly: true })
  assert.equal(elements(roTree, n => n.type === 'button' && texts(n) === 'Dream now')[0].props.disabled, true)

  const applyingTree = render(Entries, { ...shared, view: teamOnlyView, applyingDream: true })
  assert.equal(elements(applyingTree, n => n.type === 'button' && texts(n) === 'Dream now')[0].props.disabled, true)

  const teamOnlyTree = render(Entries, { ...shared, view: teamOnlyView })
  const teamOnlyBtn = elements(teamOnlyTree, n => n.type === 'button' && texts(n) === 'Dream now')[0]
  assert.equal(teamOnlyBtn.props.disabled, false)
  teamOnlyBtn.props.onClick()
  assert.deepEqual(calls, ['team'])

  const bothView = {
    engineId: 'dk-dsh-mem',
    entries: [
      { id: 'own:o.md', scope: 'own', topic: 'o.md', memoryType: 'project', text: 'Own rule', pinned: false },
      { id: 'team:t.md', scope: 'team', topic: 't.md', memoryType: 'project', text: 'Shared rule', pinned: false },
    ],
    sizes: { own: 30, team: 40 },
    limits: { own: 25_000, team: 25_000 },
  }
  const bothTree = render(Entries, { ...shared, view: bothView })
  const toolbarBtns = elements(bothTree, n => n.props?.className === 'bt-mem-toolbar')[0].props.children.filter(Boolean)
  assert.equal(toolbarBtns.length, 2)
  assert.equal(texts(toolbarBtns[0]), 'Dream now')
  assert.equal(texts(toolbarBtns[1]), 'Dream now (Team memory)')
  toolbarBtns[0].props.onClick()
  toolbarBtns[1].props.onClick()
  assert.deepEqual(calls, ['team', 'own', 'team'])
})
