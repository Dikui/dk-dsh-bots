// Side Apps: the unified registry for the single right-hand sidebar (`BotPanel`).
// Built-in views (details, side chat, workspace) and future
// plugin-provided Side Apps all register through one contract here so the strip,
// width rules, layout minimums and view dispatch share a single source of truth.
// Everything here is pure.

// The window keeps this many chat columns' worth of room: the panel never takes it.
export const SIDE_MIN_CHAT = 420

// order: where the App's tabs sit on the strip. width: { min, initial, max } where max
// is a cap or null for "whatever the window leaves".
const builtin = (id, order, min, initial, max, extra) => [id, { id, order, width: { min, initial, max }, files: false, source: 'builtin', ...extra }]
const registry = new Map([
  builtin('details', 0, 320, 320, 520),
  builtin('side', 2, 320, 320, 520),
  builtin('workspace', 3, 360, 440, null),
])

const normWidth = (w) => {
  const min = Number.isFinite(w?.min) && w.min >= 240 ? Math.round(w.min) : 360
  const max = w?.max === null ? null : (Number.isFinite(w?.max) && w.max >= min ? Math.round(w.max) : null)
  const raw = Number.isFinite(w?.initial) ? Math.round(w.initial) : Math.max(min, 480)
  return { min, initial: max === null ? Math.max(min, raw) : Math.max(min, Math.min(max, raw)), max }
}

const listeners = new Set()
let version = 0

export const SIDE_APPS = {}
export const PANEL_MINIMUMS = {}

const sync = () => {
  for (const k of Object.keys(SIDE_APPS)) if (!registry.has(k)) { delete SIDE_APPS[k]; delete PANEL_MINIMUMS[k] }
  for (const [id, e] of registry) { SIDE_APPS[id] = e; PANEL_MINIMUMS[id] = e.width.min }
}
sync()

const notify = () => { version += 1; sync(); for (const fn of [...listeners]) fn() }

export const subscribeSideApps = (fn) => {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export const sideAppsVersion = () => version

export function registerSideApp(spec) {
  const id = typeof spec?.id === 'string' ? spec.id.trim() : ''
  if (!id) throw new Error('Side App id must be non-empty')
  if (registry.get(id)?.source === 'builtin') throw new Error(`Cannot overwrite built-in Side App "${id}"`)
  const entry = {
    id, order: Number.isFinite(spec.order) ? spec.order : 100, width: normWidth(spec.width), files: spec.files === true,
    source: spec.source === 'builtin' ? 'builtin' : 'plugin',
  }
  if (Array.isArray(spec.extensions)) entry.extensions = spec.extensions.map(e => String(e).toLowerCase())
  if (typeof spec.title === 'string' && spec.title) entry.title = spec.title
  if (spec.icon !== undefined) entry.icon = spec.icon
  if (spec.label !== undefined) entry.label = spec.label
  if (typeof spec.render === 'function') entry.render = spec.render
  if (typeof spec.onOpen === 'function') entry.onOpen = spec.onOpen
  if (typeof spec.pluginId === 'string' && spec.pluginId) entry.pluginId = spec.pluginId
  if (spec.teamOnly === true) entry.teamOnly = true
  registry.set(id, entry)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (registry.get(id) === entry) { registry.delete(id); notify() }
  }
}

export function attachSideAppView(id, bindings) {
  const cur = registry.get(id)
  if (!cur || !bindings || typeof bindings !== 'object') return undefined
  const next = { ...cur }
  if (bindings.icon !== undefined) next.icon = bindings.icon
  if (bindings.label !== undefined) next.label = bindings.label
  if (typeof bindings.render === 'function') next.render = bindings.render
  registry.set(id, next)
  notify()
  return next
}

export const getSideApp = id => (typeof id === 'string' ? registry.get(id) : undefined)
export const listSideApps = () => [...registry.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
export const isSideApp = id => typeof id === 'string' && registry.has(id)
export const isFileApp = id => getSideApp(id)?.files === true
export const isSideAppAvailable = (app, { hasSubjectDetails = true } = {}) => Boolean(app && (!app.teamOnly || hasSubjectDetails))
export const menuSideApps = (options) => listSideApps().filter(app => (app.source === 'plugin' || app.menu === true) && !app.files && typeof app.render === 'function' && isSideAppAvailable(app, options))
export const panelMinWidthOf = view => getSideApp(view)?.width.min ?? 320
export const defaultWidthOf = view => getSideApp(view)?.width.initial ?? 320

/**
 * The width range of an App in a window whose panel-and-chat room is `room`.
 * @returns {[number, number]} the low and high bound; high never drops below low
 */
export function widthRangeOf(view, room) {
  const { min, max } = (getSideApp(view) ?? registry.get('details')).width
  const fits = room - SIDE_MIN_CHAT
  return [min, Math.max(min, max === null ? fits : Math.min(max, fits))]
}
export const clampWidth = (width, [low, high]) => Math.round(Math.max(low, Math.min(width, high)))
