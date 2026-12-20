// Shared center-column layout rule for both desktop and plugin modes.
// Desktop renders `data-bt-center` directly on `<main class="dsb-main">`;
// plugin mode stamps `data-bt-center` onto DSH's center column via `adapter-dsh.js`.
import { installStyles } from './style-install.js'

let hostCollapsedReader = null
let hostNodeSync = null

export function registerHostCollapsed(reader) {
  hostCollapsedReader = typeof reader === 'function' ? reader : null
  return () => {
    if (hostCollapsedReader === reader) hostCollapsedReader = null
  }
}

export function dshCollapsed() {
  return hostCollapsedReader ? hostCollapsedReader() : null
}

// Synchronous DOM-bridge hook for plugin mode: when shared components run
// `useLayoutEffect` on newly mounted DSH nodes before MutationObserver fires,
// plugin mode stamps DSH ancestors on demand; desktop leaves this unregistered.
export function registerHostNodeSync(sync) {
  hostNodeSync = typeof sync === 'function' ? sync : null
  return () => {
    if (hostNodeSync === sync) hostNodeSync = null
  }
}

export function syncHostAncestors(node) {
  if (hostNodeSync && node) hostNodeSync(node)
}

const room = { rule: null, insetRule: null }
const ensureSheet = () => {
  const live = room.rule?.parentStyleSheet?.ownerNode?.isConnected
  if (live) return room
  const declarations = room.rule?.style.cssText ?? ''
  const insetDeclarations = room.insetRule?.style.cssText ?? ''
  room.rule?.parentStyleSheet?.ownerNode?.remove()
  const style = installStyles(`[data-bt-center]{${declarations}}\n[data-shell-bottom]{${insetDeclarations}}`, 'chat-room')
  room.rule = style.sheet.cssRules[0]
  room.insetRule = style.sheet.cssRules[1] ?? null
  return room
}
const roomRule = () => ensureSheet().rule
const insetRule = () => ensureSheet().insetRule

const writeMargin = (side, width, style, mirrorLeftVar = true) => {
  if (width === null) style.removeProperty(`margin-${side}`)
  else style.setProperty(`margin-${side}`, `${width}px`, 'important')
  if (side === 'left') {
    if (width === null) style.removeProperty('--bt-chat-left')
    else if (mirrorLeftVar) style.setProperty('--bt-chat-left', `${width}px`)
    else if (style.getPropertyValue?.('--bt-chat-left')) style.removeProperty('--bt-chat-left')
  }
}

const margin = (side, width, style) => {
  writeMargin(side, width, style)
  // A host skin can give the grid item width:100%. That width plus our margins
  // exceeds its track. Own the width until both margin overrides are released,
  // including an explicit zero used while our column is hidden.
  if (style.marginLeft || style.marginRight) style.setProperty('width', 'auto', 'important')
  else style.removeProperty('width')
}

let roomHold = 0
export const chatRoom = {
  /** The margin the Bot panel takes on the right, in px, or null for the shell's own. */
  setRight(width) { margin('right', width, roomRule().style) },
  /** The margin our own left column takes while the shell sidebar is collapsed. */
  setLeft(width) { margin('left', width, roomRule().style) },
  /** The width full-width host rows must leave clear for our docked left column. */
  setLeftInset(width) {
    if (typeof document === 'undefined' || !document.head) return
    const rule = insetRule()
    if (!rule?.style) return
    const value = `${Math.max(0, Math.round(width))}px`
    if (rule.style.getPropertyValue?.('--bt-left-inset') !== value) {
      rule.style.setProperty('--bt-left-inset', value)
    }
  },
  setColumnLeft(column, width, { mirrorVar = true } = {}) { writeMargin('left', width, column.style, mirrorVar) },
  /** While on, a margin change lands at once instead of gliding. */
  hold(on) {
    cancelAnimationFrame(roomHold)
    if (on) { roomRule().style.setProperty('transition', 'none', 'important'); return }
    // Two frames, so the last held write is on screen before the glide comes back.
    roomHold = requestAnimationFrame(() => { roomHold = requestAnimationFrame(() => roomRule().style.removeProperty('transition')) })
  },
  /** The columns themselves, for a drag's per-frame writes. */
  columns() {
    roomRule()
    return [...document.querySelectorAll('[data-bt-center]')]
  },
}
