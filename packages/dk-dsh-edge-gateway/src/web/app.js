// DS-Bot-inspired responsive mobile PWA & Feishu desktop Web client for the edge gateway.
// Zero third-party dependencies, strict CSP safe (zero inline styles/scripts), REST + forward cursor delta.
import { renderMarkdown } from '/markdown.js?v=3'
import { renderAdminSettings } from '/admin.js'

const TOKEN_KEY = 'dke_token_v1'
const THEME_KEY = 'dke_theme_v1'
const PALETTE_KEY = 'dke_palette_v1'
const SEEN_CURSORS_KEY = 'dke_seen_cursors_v1'
const PUSH_DRAFT_KEY = 'dke_push_draft_v1'
const DEFAULT_WAIT_MS = 12_000
const POLL_INTERVAL_MS = 2_500
const MAX_FORWARD_DRAIN_PAGES = 10
const MAX_SILENT_OLDER_HOPS = 3
const MAX_IMAGE_EDGE = 1600
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024
const DESKTOP_BREAKPOINT = 820

const SVG_NS = 'http://www.w3.org/2000/svg'

const PALETTES = [
  { id: 'deepseek', label: 'DeepSeek', lightBg: '#ffffff', darkBg: '#141414' },
  { id: 'paper', label: 'Paper', lightBg: '#faf9f5', darkBg: '#1f1e1b' },
  { id: 'moonlight', label: 'Moonlight', lightBg: '#f7f9fc', darkBg: '#0b1020' },
  { id: 'fei', label: 'Fei', lightBg: '#faf6ee', darkBg: '#1d1c19' },
  { id: 'mono', label: 'Mono', lightBg: '#ffffff', darkBg: '#0f0f0f' },
]

const LEGACY_INKS = {
  kimi: 'charcoal',
  zai: 'graphite',
  minimax: 'rose',
  stepfun: 'sky',
  mimo: 'tangerine',
  qwen: 'cobalt',
}

const FALLBACK_KIT = {
  themes: {},
  inks: {
    deepseek: ['#4D6BFE', '#6A84FF'],
    black: ['#000000', '#FFFFFF'],
    gray: ['#8A8F98', '#6E737B'],
    blue: ['#2563EB', '#3B82F6'],
    green: ['#10B981', '#059669'],
    violet: ['#8B5CF6', '#7C3AED'],
    tangerine: ['#FF6900', '#FF8A2E'],
  },
  gradients: { aurora: [[0, '#A4FFB0'], [0.42, '#00F0E4'], [1, '#2E9EF7']] },
  shapes: {
    'dk-pebble': {
      label: 'DK Pebble',
      body: 'M12 56C12 29 29 12 50 12C71 12 88 29 88 54C88 79 71 92 48 92C25 92 12 79 12 56Z',
      paints: [],
      eyes: [[52, 54, 7.6, 18, -8], [74, 49, 6.2, 18, -12]],
      nonzero: true,
    },
  },
  aliases: {},
  defaults: {
    shapes: ['dk-pebble'],
    colors: ['deepseek', 'blue', 'green', 'violet', 'tangerine'],
    fallbackShape: 'dk-pebble',
  },
}

const ICONS = {
  back: [['path', { d: 'M15 18l-6-6 6-6', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
    ['path', { d: 'M21 3v5h-5', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4.2', stroke: 'currentColor', 'stroke-width': '2', fill: 'none' }],
    ['path', { d: 'M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', fill: 'none' }],
  ],
  moon: [['path', { d: 'M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linejoin': 'round', fill: 'none' }]],
  info: [
    ['circle', { cx: '12', cy: '12', r: '9', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['path', { d: 'M12 11v5', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' }],
    ['circle', { cx: '12', cy: '7.6', r: '1.1', fill: 'currentColor' }],
  ],
  close: [['path', { d: 'M18 6L6 18M6 6l12 12', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', fill: 'none' }]],
  image: [
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '3', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['circle', { cx: '8.5', cy: '10', r: '1.5', fill: 'currentColor' }],
    ['path', { d: 'M21 15l-4.5-4.5L9 18', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  send: [['path', { d: 'M12 19V5M6 11l6-6 6 6', stroke: 'currentColor', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
  bots: [
    ['path', { d: 'M4 12a8 8 0 0 1 16 0v3a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-3Z', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['circle', { cx: '9.5', cy: '12.5', r: '1.3', fill: 'currentColor' }],
    ['circle', { cx: '14.5', cy: '12.5', r: '1.3', fill: 'currentColor' }],
  ],
  inbox: [
    ['path', { d: 'M4 13h4.5l1.5 2.5h4l1.5-2.5H20', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linejoin': 'round', fill: 'none' }],
    ['rect', { x: '4', y: '5', width: '16', height: '14', rx: '3.2', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3.2', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z', stroke: 'currentColor', 'stroke-width': '1.6', fill: 'none' }],
  ],
  chevronRight: [['path', { d: 'M9 6l6 6-6 6', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
  chevronDown: [['path', { d: 'M6 9l6 6 6-6', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
  shield: [['path', { d: 'M12 3l7 3v5.5c0 4.5-3 7.8-7 9.5-4-1.7-7-5-7-9.5V6l7-3Z', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linejoin': 'round', fill: 'none' }]],
  lock: [
    ['rect', { x: '5', y: '11', width: '14', height: '9', rx: '2', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['path', { d: 'M8 11V8a4 4 0 0 1 8 0v3', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', fill: 'none' }],
  ],
  memory: [
    ['path', { d: 'M6 4h9a3 3 0 0 1 3 3v13l-6-3-6 3V7a3 3 0 0 1 3-3Z', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '9', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['path', { d: 'M12 7v5l3.5 2', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  pencil: [
    ['path', { d: 'M15.5 4.5l4 4L9 19H5v-4L15.5 4.5Z', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '6.5', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['path', { d: 'M20 20l-4.2-4.2', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', fill: 'none' }],
  ],
  more: [
    ['circle', { cx: '5', cy: '12', r: '1.7', fill: 'currentColor' }],
    ['circle', { cx: '12', cy: '12', r: '1.7', fill: 'currentColor' }],
    ['circle', { cx: '19', cy: '12', r: '1.7', fill: 'currentColor' }],
  ],
}

const FEISHU_AUTH_ERRORS = new Map([
  ['denied', '已取消飞书授权，点击下方按钮可重新登录。'],
  ['invalid_state', '登录请求已过期或校验失败，请重新点击飞书登录。'],
  ['oauth_failed', '飞书身份校验失败，请稍后重试。'],
  ['not_authorized', '当前飞书账号不在白名单中，请联系管理员绑定 open_id。'],
  ['user_disabled', '该飞书账号已被管理员停用，请联系管理员恢复。'],
  ['not_configured', '当前中台尚未配置飞书应用凭证。'],
])

const STARTER_PROMPTS = [
  '总结一下我们最近聊的重点',
  '帮我拆解今天的工作优先级',
  '分析我接下来发送的截图',
]

const ROLE_PRESETS = ['产品经理', '架构师', '开发工程师', '代码审查员', '测试工程师']
const PERMISSION_META = {
  'read-only': { name: '只读', desc: '只读文件；任何修改都需审批。' },
  'workspace-write': { name: '工作区', desc: '可修改工作区内文件；超出范围需你审批。' },
  review: { name: '替我审批', desc: '工作区内可修改，超出范围由模型先审；不确定时问你。' },
  'danger-full-access': { name: '完全访问', desc: '直接修改文件并运行命令，不再询问。' },
}
const DETAIL_VIEW_TITLES = {
  overview: 'Bot 详情',
  settings: '设置',
}
const SKILL_PREVIEW_LIMIT = 4
const TOOL_PREVIEW_LIMIT = 4
const DSH_GROUP_THRESHOLD = 3
const CONFLICT_COLLAPSE_THRESHOLD = 4
const DEFAULT_CHARACTER_COLORS = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray', 'aurora']

let markSerial = 0
let longPressSuppressUntil = 0
let botMenuTrigger = null
let activeBotDialog = null
let botDialogSerial = 0

function makeIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  for (const [tag, attrs] of ICONS[name] ?? []) {
    const el = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    svg.append(el)
  }
  return svg
}

function isHex(color) {
  return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)
}

function fnv1a(text) {
  let value = 2166136261
  const s = String(text ?? '')
  for (let i = 0; i < s.length; i += 1) {
    value = Math.imul(value ^ s.charCodeAt(i), 16777619)
  }
  return value >>> 0
}

function defaultColor(id, kit) {
  const palette = kit?.defaults?.colors?.length ? kit.defaults.colors : FALLBACK_KIT.defaults.colors
  const t = (fnv1a(id) + 1831565813) | 0
  let n = Math.imul(t ^ (t >>> 15), 1 | t)
  n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n
  return palette[Math.floor((((n ^ (n >>> 14)) >>> 0) / 4294967296) * palette.length)]
}

function defaultShape(id, kit) {
  const shapes = kit?.defaults?.shapes?.length ? kit.defaults.shapes : FALLBACK_KIT.defaults.shapes
  let value = fnv1a(id) | 0
  value = Math.imul(value ^ (value >>> 16), 73244475)
  value = Math.imul(value ^ (value >>> 13), 3266489909)
  return shapes[((value ^ (value >>> 16)) >>> 0) % shapes.length]
}

function resolveShapeKey(raw, kit) {
  const shapes = kit?.shapes ?? FALLBACK_KIT.shapes
  const aliases = kit?.aliases ?? {}
  if (typeof raw === 'string' && Object.hasOwn(shapes, raw)) return raw
  if (typeof raw === 'string' && Object.hasOwn(aliases, raw) && Object.hasOwn(shapes, aliases[raw])) return aliases[raw]
  return null
}

function resolveInkKey(raw, kit) {
  const inks = kit?.inks ?? FALLBACK_KIT.inks
  if (typeof raw === 'string' && Object.hasOwn(inks, raw)) return raw
  if (typeof raw === 'string' && Object.hasOwn(LEGACY_INKS, raw) && Object.hasOwn(inks, LEGACY_INKS[raw])) {
    return LEGACY_INKS[raw]
  }
  return 'gray'
}

function lookForBot(bot, kit) {
  const rawShape = bot?.avatarShape ?? bot?.avatar?.shape ?? null
  const resolved = resolveShapeKey(rawShape, kit)
  const fallback = kit?.defaults?.fallbackShape || 'dk-pebble'
  const shape = resolved ?? (bot?.id ? defaultShape(String(bot.id), kit) : fallback)
  const rawColor = bot?.color ?? null
  const color = isHex(rawColor)
    ? rawColor
    : (typeof rawColor === 'string' && (Object.hasOwn(kit?.inks ?? {}, rawColor) || Object.hasOwn(LEGACY_INKS, rawColor)))
      ? resolveInkKey(rawColor, kit)
      : (bot?.id ? defaultColor(String(bot.id), kit) : 'deepseek')
  return { shape: Object.hasOwn(kit?.shapes ?? {}, shape) ? shape : fallback, color }
}

function playPokeAnimation(node) {
  if (!node) return
  node.classList.remove('poking')
  void node.offsetWidth
  node.classList.add('poking')
  clearTimeout(node._pokeTimer)
  node._pokeTimer = setTimeout(() => {
    node.classList.remove('poking')
  }, 520)
}

function createBotMarkElement(bot, { sizeClass = 'sz-38', markState = 'idle', isMain = false, pokeable = false } = {}) {
  const kit = state.uiKit
  const look = lookForBot(bot, kit)
  const def = kit.shapes[look.shape] ?? FALLBACK_KIT.shapes['dk-pebble']
  markSerial += 1
  const maskId = `dke-m-${markSerial}`
  const gradId = `dke-g-${markSerial}`

  const wrap = document.createElement('span')
  wrap.className = `bt-mark-box ${sizeClass}`
  wrap.dataset.state = markState

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 100 100')
  svg.setAttribute('aria-hidden', 'true')

  const defs = document.createElementNS(SVG_NS, 'defs')
  const stops = kit.gradients?.[look.color]
  if (Array.isArray(stops) && stops.length > 0) {
    const grad = document.createElementNS(SVG_NS, 'linearGradient')
    grad.setAttribute('id', gradId)
    grad.setAttribute('gradientUnits', 'userSpaceOnUse')
    grad.setAttribute('x1', '18')
    grad.setAttribute('y1', '10')
    grad.setAttribute('x2', '78')
    grad.setAttribute('y2', '92')
    for (const [offset, value] of stops) {
      const stop = document.createElementNS(SVG_NS, 'stop')
      stop.setAttribute('offset', String(offset))
      stop.setAttribute('stop-color', String(value))
      grad.append(stop)
    }
    defs.append(grad)
  }

  const mask = document.createElementNS(SVG_NS, 'mask')
  mask.setAttribute('id', maskId)
  mask.setAttribute('maskUnits', 'userSpaceOnUse')
  mask.setAttribute('x', '-100')
  mask.setAttribute('y', '-100')
  mask.setAttribute('width', '300')
  mask.setAttribute('height', '300')

  const bgRect = document.createElementNS(SVG_NS, 'rect')
  bgRect.setAttribute('x', '-100')
  bgRect.setAttribute('y', '-100')
  bgRect.setAttribute('width', '300')
  bgRect.setAttribute('height', '300')
  bgRect.setAttribute('fill', '#fff')
  mask.append(bgRect)

  const eyeGroup = document.createElementNS(SVG_NS, 'g')
  eyeGroup.setAttribute('class', 'bt-eyes')
  eyeGroup.setAttribute('fill', '#000')
  for (const [cx, cy, w, h, tilt] of def.eyes ?? []) {
    const eg = document.createElementNS(SVG_NS, 'g')
    eg.setAttribute('transform', `translate(${cx} ${cy}) rotate(${tilt})`)
    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('class', 'bt-eye')
    rect.setAttribute('x', String(-w / 2))
    rect.setAttribute('y', String(-h / 2))
    rect.setAttribute('width', String(w))
    rect.setAttribute('height', String(h))
    rect.setAttribute('rx', String(w / 2))
    eg.append(rect)
    eyeGroup.append(eg)
  }
  mask.append(eyeGroup)
  defs.append(mask)
  svg.append(defs)

  const outer = document.createElementNS(SVG_NS, 'g')
  outer.setAttribute('class', 'bt-b')
  const masked = document.createElementNS(SVG_NS, 'g')
  masked.setAttribute('mask', `url(#${maskId})`)
  const bodyGroup = document.createElementNS(SVG_NS, 'g')
  bodyGroup.setAttribute('fill-rule', def.nonzero ? 'nonzero' : 'evenodd')

  const fill = Array.isArray(stops) && stops.length > 0
    ? `url(#${gradId})`
    : isHex(look.color)
      ? look.color
      : `var(--bt-ink-${resolveInkKey(look.color, kit)})`

  const bodyPath = document.createElementNS(SVG_NS, 'path')
  bodyPath.setAttribute('d', def.body)
  bodyPath.setAttribute('fill', fill)
  bodyGroup.append(bodyPath)

  for (const [d, paintFill, opacity] of def.paints ?? []) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    p.setAttribute('fill', paintFill)
    p.setAttribute('fill-opacity', String(opacity))
    bodyGroup.append(p)
  }
  masked.append(bodyGroup)
  outer.append(masked)
  svg.append(outer)
  wrap.append(svg)

  if (markState === 'working') {
    const badge = document.createElement('span')
    badge.className = 'bt-badge bt-badge-working'
    badge.setAttribute('aria-label', '运行中')
    wrap.append(badge)
  } else if (isMain) {
    const badge = document.createElement('span')
    badge.className = 'bt-badge bt-badge-main'
    badge.setAttribute('aria-label', '主 Bot')
    const star = document.createElementNS(SVG_NS, 'svg')
    star.setAttribute('viewBox', '0 0 20 20')
    star.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', 'M10 2.4l2.29 5.04 5.51.63-4.09 3.74 1.11 5.42L10 14.5l-4.82 2.73 1.11-5.42L2.2 8.07l5.51-.63z')
    star.append(path)
    badge.append(star)
    wrap.append(badge)
  }

  if (pokeable) {
    wrap.addEventListener('click', (ev) => {
      ev.stopPropagation()
      playPokeAnimation(wrap)
    })
  }
  return wrap
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto?.getRandomValues?.(bytes)
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('') || `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function formatTime(ts) {
  if (!Number.isFinite(ts)) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const mm = String(Math.floor(sec / 60)).padStart(2, '0')
  const ss = String(sec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function loadSeenCursors() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SEEN_CURSORS_KEY) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function saveSeenCursors() {
  try {
    localStorage.setItem(SEEN_CURSORS_KEY, JSON.stringify(state.seenCursors))
  } catch { /* ignore storage quota */ }
}

function isDesktopViewport() {
  return window.innerWidth >= DESKTOP_BREAKPOINT
}

// Application state
const state = {
  uiKit: FALLBACK_KIT,
  authMode: 'token',
  feishuEnabled: false,
  feishuAutoProvision: false,
  token: localStorage.getItem(TOKEN_KEY) || '',
  user: null,
  writable: true,
  revision: 0,
  bots: [],
  activeRuns: [],
  seenCursors: loadSeenCursors(),
  navTab: 'bots',
  botFilter: 'all',
  inboxFilter: 'all',
  themeChoice: localStorage.getItem(THEME_KEY) || 'system',
  palette: localStorage.getItem(PALETTE_KEY) || 'deepseek',
  pushStatus: null,
  canCreateBot: false,
  creatingBot: false,
  isAdmin: false,
  activeBotId: null,
  activeSessionId: null,
  cursor: null,
  olderCursor: null,
  hasOlder: false,
  loadingOlder: false,
  loadedOlderOnce: false,
  chatEpoch: 0,
  chatReadyForAutoOlder: false,
  messages: [],
  seenIds: new Set(),
  localImagesByRequestId: new Map(),
  pendingImage: null,
  sending: false,
  activeRun: null, // { runId, botId, status, startedAt }
  runTickTimer: null,
  pollTimer: null,
  toastTimer: null,
  syncingChat: false,
  detailView: 'overview',
  detailTab: 'details',
  detailAboutOpen: false,
  detailAboutEditing: false,
  skillQuery: '',
  skillsActiveOnly: false,
  dshSkillsOpen: false,
  skillsExpanded: false,
  toolsExpanded: false,
  conflictOpen: false,
  detailSecurityOpen: false,
  detailRenaming: false,
  cancellingRename: false,
  detailEpoch: 0,
  botSettings: null,
  botMemory: null,
  botSchedules: null,
  memoryLoadedFor: null,
  schedulesLoadedFor: null,
}

const els = {
  viewLogin: document.getElementById('view-login'),
  loginBrandMark: document.getElementById('login-brand-mark'),
  feishuLoginPanel: document.getElementById('feishu-login-panel'),
  feishuLoginError: document.getElementById('feishu-login-error'),
  feishuLoginHint: document.getElementById('feishu-login-hint'),
  btnFeishuLogin: document.getElementById('btn-feishu-login'),
  loginForm: document.getElementById('login-form'),
  tokenInput: document.getElementById('token-input'),
  loginError: document.getElementById('login-error'),
  loginSubmit: document.getElementById('login-submit'),

  workspace: document.getElementById('workspace'),
  brandMark: document.getElementById('brand-mark'),
  gwStatusPill: document.getElementById('gw-status-pill'),
  gwStatusText: document.getElementById('gw-status-text'),
  btnRefreshList: document.getElementById('btn-refresh-list'),
  btnThemeQuick: document.getElementById('btn-theme-quick'),
  readonlyList: document.getElementById('readonly-banner-list'),
  readonlyChat: document.getElementById('readonly-banner-chat'),

  panelBots: document.getElementById('panel-bots'),
  panelInbox: document.getElementById('panel-inbox'),
  panelSettings: document.getElementById('panel-settings'),
  mainBotSlot: document.getElementById('main-bot-slot'),
  botFilterPills: document.getElementById('bot-filter-pills'),
  botFilterHidden: document.getElementById('bot-filter-hidden'),
  botHiddenCount: document.getElementById('bot-hidden-count'),
  botSectionTitle: document.getElementById('bot-section-title'),
  createBotButton: document.getElementById('btn-create-bot'),
  createBotForm: document.getElementById('create-bot-form'),
  listUserLabel: document.getElementById('list-user-label'),
  botList: document.getElementById('bot-list'),
  botListEmpty: document.getElementById('bot-list-empty'),
  botListEmptyMark: document.getElementById('bot-list-empty-mark'),
  botListEmptyTitle: document.getElementById('bot-list-empty-title'),
  botListEmptyDesc: document.getElementById('bot-list-empty-desc'),

  inboxSeg: document.getElementById('inbox-seg'),
  inboxCountAll: document.getElementById('inbox-count-all'),
  inboxCountRunning: document.getElementById('inbox-count-running'),
  inboxCountUnread: document.getElementById('inbox-count-unread'),
  inboxList: document.getElementById('inbox-list'),
  inboxEmpty: document.getElementById('inbox-empty'),
  inboxEmptyMark: document.getElementById('inbox-empty-mark'),
  btnInboxRefresh: document.getElementById('btn-inbox-refresh'),

  deskBadgeBots: document.getElementById('desk-badge-bots'),
  deskBadgeInbox: document.getElementById('desk-badge-inbox'),
  mobBadgeBots: document.getElementById('mob-badge-bots'),
  mobBadgeInbox: document.getElementById('mob-badge-inbox'),
  tabIconBots: document.getElementById('tab-icon-bots'),
  tabIconInbox: document.getElementById('tab-icon-inbox'),
  tabIconSettings: document.getElementById('tab-icon-settings'),

  settingsUser: document.getElementById('settings-user'),
  settingsAuthMode: document.getElementById('settings-auth-mode'),
  settingsWritable: document.getElementById('settings-writable'),
  settingsRevision: document.getElementById('settings-revision'),
  themeModeSeg: document.getElementById('theme-mode-seg'),
  feishuPushCard: document.getElementById('feishu-push-card'),
  feishuPushTargetDesc: document.getElementById('feishu-push-target-desc'),
  feishuPushEnabled: document.getElementById('feishu-push-enabled'),
  feishuPrivacySeg: document.getElementById('feishu-privacy-seg'),
  feishuPreviewTitle: document.getElementById('feishu-preview-title'),
  feishuPreviewPill: document.getElementById('feishu-preview-pill'),
  feishuPreviewBody: document.getElementById('feishu-preview-body'),
  btnFeishuPushTest: document.getElementById('btn-feishu-push-test'),
  btnFeishuPushSave: document.getElementById('btn-feishu-push-save'),
  pushForm: document.getElementById('push-form'),
  pushUrl: document.getElementById('push-url'),
  pushPrivacy: document.getElementById('push-privacy'),
  pushTargetKind: document.getElementById('push-target-kind'),
  pushSecret: document.getElementById('push-secret'),
  btnSavePush: document.getElementById('btn-save-push'),
  btnSavePushOnly: document.getElementById('btn-save-push-only'),
  btnLogout: document.getElementById('btn-logout'),

  chatWelcome: document.getElementById('chat-welcome'),
  chatWelcomeMark: document.getElementById('chat-welcome-mark'),
  viewChat: document.getElementById('view-chat'),
  btnBack: document.getElementById('btn-back'),
  chatPill: document.getElementById('chat-pill'),
  chatAvatar: document.getElementById('chat-avatar'),
  chatBotName: document.getElementById('chat-bot-name'),
  chatBotStatus: document.getElementById('chat-bot-status'),
  chatRunningDot: document.getElementById('chat-running-dot'),
  btnSyncChat: document.getElementById('btn-sync-chat'),
  btnOpenDetail: document.getElementById('btn-open-detail'),

  chatScroll: document.getElementById('chat-scroll'),
  historyBar: document.getElementById('history-bar'),
  btnLoadOlder: document.getElementById('btn-load-older'),
  historyStatus: document.getElementById('history-status'),
  chatMessages: document.getElementById('chat-messages'),
  chatEmpty: document.getElementById('chat-empty'),
  chatEmptyPoke: document.getElementById('chat-empty-poke'),
  chatEmptyAvatar: document.getElementById('chat-empty-avatar'),
  chatEmptyTitle: document.getElementById('chat-empty-title'),
  chatEmptyRole: document.getElementById('chat-empty-role'),
  chatStarterChips: document.getElementById('chat-starter-chips'),

  runBarWrap: document.getElementById('run-bar-wrap'),
  runBarText: document.getElementById('run-bar-text'),
  btnCancelRun: document.getElementById('btn-cancel-run'),
  composerImageStrip: document.getElementById('composer-image-strip'),
  composerImagePreview: document.getElementById('composer-image-preview'),
  composerImageMeta: document.getElementById('composer-image-meta'),
  btnRemoveImage: document.getElementById('btn-remove-image'),
  imageInput: document.getElementById('image-input'),
  btnPickImage: document.getElementById('btn-pick-image'),
  composerInput: document.getElementById('composer-input'),
  btnSend: document.getElementById('btn-send'),
  btnSendQueue: document.getElementById('btn-send-queue'),
  btnSendSteer: document.getElementById('btn-send-steer'),

  drawerDetail: document.getElementById('drawer-detail'),
  drawerBody: document.getElementById('drawer-body'),
  btnDetailBack: document.getElementById('btn-detail-back'),
  detailHeadTitle: document.getElementById('detail-head-title'),
  btnDetailSettings: document.getElementById('btn-detail-settings'),
  btnCloseDetail: document.getElementById('btn-close-detail'),
  detailLoading: document.getElementById('detail-loading'),
  detailError: document.getElementById('detail-error'),

  detailViewOverview: document.getElementById('detail-view-overview'),
  detailViewSettings: document.getElementById('detail-view-settings'),
  detailTabs: document.getElementById('detail-tabs'),
  detailTabDetails: document.getElementById('detail-tab-details'),
  detailTabCapabilities: document.getElementById('detail-tab-capabilities'),
  detailTabMemory: document.getElementById('detail-tab-memory'),

  detailPokeBtn: document.getElementById('detail-poke-btn'),
  detailAvatar: document.getElementById('detail-avatar'),
  detailNameBtn: document.getElementById('detail-name-btn'),
  detailName: document.getElementById('detail-name'),
  detailNameInput: document.getElementById('detail-name-input'),
  detailMainChip: document.getElementById('detail-main-chip'),
  detailRoleInput: document.getElementById('detail-role-input'),
  detailMetaChips: document.getElementById('detail-meta-chips'),
  btnBotNewPart: document.getElementById('btn-bot-new-part'),

  detailAboutText: document.getElementById('detail-about-text'),
  btnDetailAboutMore: document.getElementById('btn-detail-about-more'),
  detailAboutEditor: document.getElementById('detail-about-editor'),
  detailAboutInput: document.getElementById('detail-about-input'),
  btnDetailAboutCancel: document.getElementById('btn-detail-about-cancel'),
  btnDetailAboutSave: document.getElementById('btn-detail-about-save'),

  equipInheritDshSkills: document.getElementById('equip-inherit-dsh-skills'),
  equipSkillsCount: document.getElementById('equip-skills-count'),
  equipSkillsToolbar: document.getElementById('equip-skills-toolbar'),
  equipSkillSearchIcon: document.getElementById('equip-skill-search-icon'),
  equipSkillSearch: document.getElementById('equip-skill-search'),
  btnEquipSkillClear: document.getElementById('btn-equip-skill-clear'),
  btnEquipSkillsActive: document.getElementById('btn-equip-skills-active'),
  equipSkillsList: document.getElementById('equip-skills-list'),
  btnEquipSkillsMore: document.getElementById('btn-equip-skills-more'),
  equipDshSkillsWrap: document.getElementById('equip-dsh-skills-wrap'),
  btnDshSkillsToggle: document.getElementById('btn-dsh-skills-toggle'),
  equipDshSkillsCount: document.getElementById('equip-dsh-skills-count'),
  equipDshSkillsStatus: document.getElementById('equip-dsh-skills-status'),
  equipDshSkillsChevron: document.getElementById('equip-dsh-skills-chevron'),
  equipDshSkillsBox: document.getElementById('equip-dsh-skills-box'),
  equipDshSkillsNote: document.getElementById('equip-dsh-skills-note'),
  equipDshSkillsChips: document.getElementById('equip-dsh-skills-chips'),
  equipAccessMode: document.getElementById('equip-access-mode'),
  equipRoleBadge: document.getElementById('equip-role-badge'),
  equipGovernanceChips: document.getElementById('equip-governance-chips'),
  equipToolsList: document.getElementById('equip-tools-list'),
  btnEquipToolsMore: document.getElementById('btn-equip-tools-more'),
  equipConflictWrap: document.getElementById('equip-conflict-wrap'),
  btnConflictToggle: document.getElementById('btn-conflict-toggle'),
  equipConflictCount: document.getElementById('equip-conflict-count'),
  equipConflictChevron: document.getElementById('equip-conflict-chevron'),
  equipConflictSubhead: document.getElementById('equip-conflict-subhead'),
  equipConflictBlock: document.getElementById('equip-conflict-block'),
  equipConflictChips: document.getElementById('equip-conflict-chips'),

  equipModelSelect: document.getElementById('equip-model-select'),
  equipEffortRow: document.getElementById('equip-effort-row'),
  equipEffortSelect: document.getElementById('equip-effort-select'),
  equipPermissionCard: document.getElementById('equip-permission-card'),
  equipWorkdirBox: document.getElementById('equip-workdir-box'),
  btnSecurityToggle: document.getElementById('btn-security-toggle'),
  equipSecurityIcon: document.getElementById('equip-security-icon'),
  equipSecurityChevron: document.getElementById('equip-security-chevron'),
  equipSecurityBody: document.getElementById('equip-security-body'),
  secRoleIdentity: document.getElementById('sec-role-identity'),
  secSecretsScope: document.getElementById('sec-secrets-scope'),
  secEdgeGrants: document.getElementById('sec-edge-grants'),

  btnToggleAvatarEditor: document.getElementById('btn-toggle-avatar-editor'),
  settingsAvatar: document.getElementById('settings-avatar'),
  settingsAvatarPencil: document.getElementById('settings-avatar-pencil'),
  settingsHeroName: document.getElementById('settings-hero-name'),
  settingsHeroSub: document.getElementById('settings-hero-sub'),
  avatarEditorPanel: document.getElementById('avatar-editor-panel'),
  btnAvatarReset: document.getElementById('btn-avatar-reset'),
  avatarShapeGrid: document.getElementById('avatar-shape-grid'),
  avatarColorGrid: document.getElementById('avatar-color-grid'),

  botSetName: document.getElementById('bot-set-name'),
  botSetRole: document.getElementById('bot-set-role'),
  botRolePresets: document.getElementById('bot-role-presets'),
  botSetInstructions: document.getElementById('bot-set-instructions'),
  botSetModel: document.getElementById('bot-set-model'),
  botSetEffortRow: document.getElementById('bot-set-effort-row'),
  botSetEffort: document.getElementById('bot-set-effort'),
  botSetWorkdir: document.getElementById('bot-set-workdir'),
  btnSaveBotGeneral: document.getElementById('btn-save-bot-general'),
  botCapLibrary: document.getElementById('bot-cap-library'),
  botDshAccessCard: document.getElementById('bot-dsh-access-card'),
  settingsMemoryCard: document.getElementById('settings-memory-card'),
  btnSettingsMemory: document.getElementById('btn-settings-memory'),
  settingsMemoryCount: document.getElementById('settings-memory-count'),
  settingsMemoryChevron: document.getElementById('settings-memory-chevron'),
  settingsSchedulesCard: document.getElementById('settings-schedules-card'),
  btnSettingsSchedules: document.getElementById('btn-settings-schedules'),
  settingsSchedulesCount: document.getElementById('settings-schedules-count'),
  settingsSchedulesChevron: document.getElementById('settings-schedules-chevron'),
  botToggleMain: document.getElementById('bot-toggle-main'),
  botMainHint: document.getElementById('bot-main-hint'),
  botTogglePinned: document.getElementById('bot-toggle-pinned'),
  btnSettingsNewPart: document.getElementById('btn-settings-new-part'),
  settingsNewPartChevron: document.getElementById('settings-newpart-chevron'),

  botMemorySection: document.getElementById('bot-memory-section'),
  botMemScope: document.getElementById('bot-mem-scope'),
  botMemInput: document.getElementById('bot-mem-input'),
  btnBotMemAdd: document.getElementById('btn-bot-mem-add'),
  botMemList: document.getElementById('bot-mem-list'),
  botScheduleSection: document.getElementById('bot-schedule-section'),
  btnToggleSchedForm: document.getElementById('btn-toggle-sched-form'),
  botSchedForm: document.getElementById('bot-sched-form'),
  schedTitle: document.getElementById('sched-title'),
  schedPrompt: document.getElementById('sched-prompt'),
  schedKind: document.getElementById('sched-kind'),
  schedValueLabel: document.getElementById('sched-value-label'),
  schedValue: document.getElementById('sched-value'),
  btnSchedCreate: document.getElementById('btn-sched-create'),
  botSchedList: document.getElementById('bot-sched-list'),

  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  btnCloseLightbox: document.getElementById('btn-close-lightbox'),
  contextMenu: document.getElementById('bot-context-menu'),
  dialogBackdrop: document.getElementById('bot-dialog-backdrop'),
  dialog: document.getElementById('bot-dialog'),
  dialogTitle: document.getElementById('bot-dialog-title'),
  dialogBody: document.getElementById('bot-dialog-body'),
  dialogActions: document.getElementById('bot-dialog-actions'),
  btnCloseBotDialog: document.getElementById('btn-close-bot-dialog'),
  toast: document.getElementById('toast'),
}

function hydrateIcons() {
  els.btnBack.replaceChildren(makeIcon('back'))
  els.btnDetailBack.replaceChildren(makeIcon('back'))
  els.btnDetailSettings.replaceChildren(makeIcon('settings'))
  els.btnRefreshList.replaceChildren(makeIcon('refresh'))
  els.btnSyncChat.replaceChildren(makeIcon('refresh'))
  els.btnOpenDetail.replaceChildren(makeIcon('info'))
  els.btnCloseDetail.replaceChildren(makeIcon('close'))
  els.btnCloseBotDialog.replaceChildren(makeIcon('close'))
  els.btnPickImage.replaceChildren(makeIcon('image'))
  els.btnSend.replaceChildren(makeIcon('send'))
  els.tabIconBots.replaceChildren(makeIcon('bots'))
  els.tabIconInbox.replaceChildren(makeIcon('inbox'))
  els.tabIconSettings.replaceChildren(makeIcon('settings'))
  els.equipSkillSearchIcon.replaceChildren(makeIcon('search'))
  els.btnEquipSkillClear.replaceChildren(makeIcon('close'))
  els.equipDshSkillsChevron.replaceChildren(makeIcon('chevronRight'))
  els.equipConflictChevron.replaceChildren(makeIcon('chevronRight'))
  els.equipSecurityIcon.replaceChildren(makeIcon('shield'))
  els.equipSecurityChevron.replaceChildren(makeIcon('chevronRight'))
  els.settingsAvatarPencil.replaceChildren(makeIcon('pencil'))
  els.settingsMemoryChevron.replaceChildren(makeIcon('chevronRight'))
  els.settingsSchedulesChevron.replaceChildren(makeIcon('chevronRight'))
  els.settingsNewPartChevron.replaceChildren(makeIcon('chevronRight'))
  updateThemeUI()
}

function hydrateStaticMarks() {
  const logo = document.querySelector('link[rel="icon"]').href
  for (const [host, size] of [[els.loginBrandMark, 60], [els.brandMark, 22], [els.chatWelcomeMark, 68]]) {
    const wrap = document.createElement('span')
    wrap.className = `bt-mark-box sz-${size}`
    wrap.dataset.state = 'idle'
    const image = document.createElement('img')
    image.src = logo
    image.alt = ''
    if (host !== els.brandMark) {
      wrap.addEventListener('click', (ev) => {
        ev.stopPropagation()
        playPokeAnimation(wrap)
      })
    }
    wrap.append(image)
    host.replaceChildren(wrap)
  }
  els.botListEmptyMark.replaceChildren(createBotMarkElement({ id: 'empty-b', avatarShape: 'dk-cloud', color: 'gray' }, { sizeClass: 'sz-44', markState: 'idle' }))
  els.inboxEmptyMark.replaceChildren(createBotMarkElement({ id: 'empty-i', avatarShape: 'dk-sprout', color: 'green' }, { sizeClass: 'sz-44', markState: 'idle' }))
}

function buildPaletteSwatches() {
  for (const container of document.querySelectorAll('[data-palette-picker]')) {
    container.replaceChildren()
    for (const p of PALETTES) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `swatch-btn${state.palette === p.id ? ' active' : ''}`
      btn.dataset.paletteId = p.id
      const dot = document.createElement('span')
      dot.className = `swatch-dot swatch-${p.id}`
      const label = document.createElement('span')
      label.textContent = p.label
      btn.append(dot, label)
      btn.addEventListener('click', () => {
        state.palette = p.id
        localStorage.setItem(PALETTE_KEY, p.id)
        applyAppearance()
      })
      container.append(btn)
    }
  }
}

function resolvedThemeMode() {
  if (state.themeChoice === 'dark' || state.themeChoice === 'light') return state.themeChoice
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function applyAppearance() {
  const validPalette = PALETTES.some(p => p.id === state.palette) ? state.palette : 'deepseek'
  state.palette = validPalette
  const mode = resolvedThemeMode()
  document.documentElement.dataset.palette = validPalette
  document.documentElement.dataset.theme = mode

  const palObj = PALETTES.find(p => p.id === validPalette) ?? PALETTES[0]
  const color = mode === 'dark' ? palObj.darkBg : palObj.lightBg
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.setAttribute('content', color)
  }
  updateThemeUI()
}

function updateThemeUI() {
  const mode = resolvedThemeMode()
  els.btnThemeQuick.replaceChildren(makeIcon(mode === 'dark' ? 'sun' : 'moon'))
  for (const btn of els.themeModeSeg.querySelectorAll('button[data-theme-choice]')) {
    btn.classList.toggle('active', btn.dataset.themeChoice === state.themeChoice)
  }
  for (const btn of document.querySelectorAll('.swatch-btn[data-palette-id]')) {
    btn.classList.toggle('active', btn.dataset.paletteId === state.palette)
  }
}

function setThemeChoice(choice) {
  state.themeChoice = choice === 'light' || choice === 'dark' ? choice : 'system'
  localStorage.setItem(THEME_KEY, state.themeChoice)
  applyAppearance()
}

function toggleLightDark() {
  const next = resolvedThemeMode() === 'dark' ? 'light' : 'dark'
  setThemeChoice(next)
}

function showToast(text, durationMs = 2400) {
  els.toast.textContent = text
  els.toast.hidden = false
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true
  }, durationMs)
}

function showScreen(kind) {
  els.viewLogin.hidden = kind !== 'login'
  els.workspace.hidden = kind !== 'app'
}

function setNavTab(tab) {
  state.navTab = tab
  els.panelBots.hidden = tab !== 'bots'
  els.panelInbox.hidden = tab !== 'inbox'
  els.panelSettings.hidden = tab !== 'settings'
  for (const btn of document.querySelectorAll('[data-nav-tab]')) {
    btn.classList.toggle('active', btn.dataset.navTab === tab)
  }
  if (tab === 'inbox') renderInbox()
  if (tab === 'settings') void loadPushTarget()
}

function syncWorkspaceLayout() {
  const hasChat = Boolean(state.activeBotId)
  els.workspace.classList.toggle('has-chat', hasChat)
  els.viewChat.hidden = !hasChat
  els.chatWelcome.hidden = hasChat
}

function updateUrlParams(botId, runId) {
  const url = new URL(window.location.href)
  if (botId) url.searchParams.set('bot', botId)
  else url.searchParams.delete('bot')
  if (runId) url.searchParams.set('run', runId)
  else url.searchParams.delete('run')
  window.history.replaceState(null, '', url.pathname + url.search)
}

function buildFeishuStartUrl() {
  const cur = new URLSearchParams(window.location.search)
  const next = new URLSearchParams()
  const bot = cur.get('bot')
  const run = cur.get('run')
  if (bot) next.set('bot', bot)
  if (run) next.set('run', run)
  const qs = next.toString()
  return qs ? `/v1/auth/feishu/start?${qs}` : '/v1/auth/feishu/start'
}

function handleUnauthorized(message = '登录已失效，请重新登录。') {
  stopPolling()
  stopRunTick()
  state.chatEpoch += 1
  state.token = ''
  state.user = null
  state.canCreateBot = false
  state.isAdmin = false
  closeBotMenu({ restoreFocus: false })
  closeBotDialog({ restoreFocus: false })
  els.createBotForm.reset()
  state.bots = []
  state.activeRuns = []
  state.activeBotId = null
  state.activeSessionId = null
  state.cursor = null
  state.olderCursor = null
  state.hasOlder = false
  state.loadingOlder = false
  state.loadedOlderOnce = false
  state.chatReadyForAutoOlder = false
  state.activeRun = null
  localStorage.removeItem(TOKEN_KEY)
  els.drawerDetail.hidden = true
  syncWorkspaceLayout()
  if (state.authMode === 'feishu') {
    els.loginForm.hidden = true
    els.feishuLoginPanel.hidden = false
    els.feishuLoginError.textContent = message
    els.feishuLoginError.hidden = !message
    showScreen('login')
    return
  }
  els.feishuLoginPanel.hidden = true
  els.loginForm.hidden = false
  els.loginError.textContent = message
  els.loginError.hidden = false
  showScreen('login')
}

async function apiFetch(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const finalHeaders = {
    'x-dke-csrf': '1',
    ...(state.authMode === 'token' && state.token ? { authorization: `Bearer ${state.token}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...headers,
  }
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: finalHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal,
  })
  const contentType = res.headers.get('content-type') || ''
  const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : await res.text()
  if (!res.ok) {
    const err = new Error(typeof data === 'object' && data?.error ? data.error : `请求失败 (${res.status})`)
    err.status = res.status
    err.code = typeof data === 'object' ? data?.errorCode : undefined
    throw err
  }
  return data
}

function isBotUnread(bot) {
  if (!bot?.cursor) return false
  const seen = state.seenCursors[bot.id]
  if (!seen) return false
  return seen !== bot.cursor && state.activeBotId !== bot.id
}

function markBotSeen(botId, cursor) {
  if (!botId || !cursor) return
  if (state.seenCursors[botId] !== cursor) {
    state.seenCursors[botId] = cursor
    saveSeenCursors()
  }
}

function seedBaselineCursors() {
  let dirty = false
  for (const bot of state.bots) {
    if (bot.cursor && !state.seenCursors[bot.id]) {
      state.seenCursors[bot.id] = bot.cursor
      dirty = true
    }
  }
  if (dirty) saveSeenCursors()
}

function activeBot() {
  return state.bots.find(b => b.id === state.activeBotId) ?? null
}

function isBotRunningNow(bot) {
  if (!bot) return false
  if (bot.running) return true
  if (state.activeRun?.botId === bot.id) return true
  return state.activeRuns.some(r => r.botId === bot.id)
}

function reportBotActionError(error, fallback) {
  if (error?.status === 401) {
    handleUnauthorized(error.message)
    return
  }
  showToast(error?.message || fallback)
}

function makeDialogButton(label, className = 'btn btn-ghost btn-sm') {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = className
  btn.textContent = label
  return btn
}

function setDialogError(el, message = '') {
  el.textContent = message
  el.hidden = !message
}

function closeBotMenu({ restoreFocus = true } = {}) {
  if (els.contextMenu.hidden && !botMenuTrigger) return
  const trigger = botMenuTrigger
  const activeInside = els.contextMenu.contains(document.activeElement)
  botMenuTrigger = null
  els.contextMenu.hidden = true
  els.contextMenu.replaceChildren()
  if (trigger?.getAttribute?.('aria-haspopup') === 'menu') trigger.setAttribute('aria-expanded', 'false')
  if (restoreFocus && activeInside && trigger?.isConnected) trigger.focus()
}

function positionBotMenu(x, y) {
  const menu = els.contextMenu
  const margin = 8
  const rect = menu.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  let left = Number.isFinite(x) ? x : margin
  let top = Number.isFinite(y) ? y : margin
  if (left + rect.width > vw - margin) left = Math.max(margin, vw - margin - rect.width)
  if (left < margin) left = margin
  if (top + rect.height > vh - margin) top = Math.max(margin, vh - margin - rect.height)
  if (top < margin) top = margin
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`
}

function buildBotMenuItems(bot) {
  const writable = state.writable
  const running = isBotRunningNow(bot)
  const items = [
    { label: '打开设置', run: () => { void openBotSettingsFromMenu(bot) } },
    {
      label: bot.pinned ? '取消置顶' : '置顶',
      disabled: !writable,
      run: () => { void setBotPinnedFromMenu(bot, bot.pinned !== true) },
    },
  ]
  if (bot.canManage) {
    if (bot.hidden) {
      items.push({ label: '恢复显示', disabled: !writable, run: () => { void setBotHiddenFromMenu(bot, false) } })
    } else if (!bot.isMain) {
      items.push({ label: '隐藏', disabled: !writable, run: () => { void setBotHiddenFromMenu(bot, true) } })
    }
  }
  if (bot.canCopy) {
    items.push({ label: '复制 Bot…', disabled: !writable, run: (opener) => openCopyBotDialog(bot, opener) })
  }
  if (bot.canShare) {
    items.push({ label: '共享…', run: (opener) => { void openShareBotDialog(bot, opener) } })
  }
  if (bot.canManage && !bot.isMain && !running) {
    items.push({ label: '删除 Bot…', danger: true, disabled: !writable, run: (opener) => openDeleteBotDialog(bot, opener) })
  }
  return items
}

function openBotMenu(bot, { anchor = null, x = null, y = null, trigger = null } = {}) {
  const items = buildBotMenuItems(bot)
  if (items.length === 0) return
  closeBotMenu({ restoreFocus: false })
  const menu = els.contextMenu
  menu.replaceChildren()
  for (const item of items) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `context-menu-item${item.danger ? ' danger' : ''}`
    btn.setAttribute('role', 'menuitem')
    btn.tabIndex = -1
    btn.textContent = item.label
    btn.disabled = Boolean(item.disabled)
    if (item.disabled) btn.setAttribute('aria-disabled', 'true')
    btn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      if (btn.disabled) return
      const opener = botMenuTrigger
      closeBotMenu({ restoreFocus: false })
      item.run(opener)
    })
    menu.append(btn)
  }
  menu.hidden = false
  botMenuTrigger = trigger
  if (trigger?.getAttribute?.('aria-haspopup') === 'menu') trigger.setAttribute('aria-expanded', 'true')
  if (anchor) {
    const rect = anchor.getBoundingClientRect()
    positionBotMenu(rect.right, rect.bottom + 4)
  } else {
    positionBotMenu(x, y)
  }
  const first = menu.querySelector('.context-menu-item:not(:disabled)')
  ;(first ?? menu).focus?.()
}

function consumeLongPressClick() {
  if (Date.now() < longPressSuppressUntil) {
    longPressSuppressUntil = 0
    return true
  }
  return false
}

function createBotMoreButton(bot, menuOptions = {}) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'bot-more-btn'
  btn.setAttribute('aria-label', `更多操作：${bot.name}`)
  btn.setAttribute('aria-haspopup', 'menu')
  btn.setAttribute('aria-expanded', 'false')
  btn.title = '更多操作'
  btn.append(makeIcon('more'))
  btn.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    openBotMenu(bot, { anchor: btn, trigger: btn, ...menuOptions })
  })
  return btn
}

function bindBotCardMenu(root, bot, { focusTrigger } = {}) {
  const resolveTrigger = (target) => target?.closest?.('.bot-more-btn') || focusTrigger
  root.addEventListener('contextmenu', (ev) => {
    ev.preventDefault()
    if (pressTimer) {
      cancelPress()
      longPressSuppressUntil = Date.now() + 900
      openBotMenu(bot, { x: ev.clientX, y: ev.clientY, trigger: resolveTrigger(ev.target) })
      return
    }
    if (Date.now() < longPressSuppressUntil) return
    openBotMenu(bot, { x: ev.clientX, y: ev.clientY, trigger: resolveTrigger(ev.target) })
  })
  let pressTimer = null
  let pressX = 0
  let pressY = 0
  const cancelPress = () => {
    if (pressTimer) {
      clearTimeout(pressTimer)
      pressTimer = null
    }
  }
  root.addEventListener('pointerdown', (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return
    if (ev.pointerType === 'mouse') return
    if (ev.target?.closest?.('.bot-more-btn')) return
    pressX = ev.clientX
    pressY = ev.clientY
    cancelPress()
    pressTimer = setTimeout(() => {
      pressTimer = null
      longPressSuppressUntil = Date.now() + 900
      openBotMenu(bot, { x: pressX, y: pressY, trigger: focusTrigger })
    }, 520)
  })
  root.addEventListener('pointermove', (ev) => {
    if (!pressTimer) return
    if (Math.hypot(ev.clientX - pressX, ev.clientY - pressY) > 10) cancelPress()
  })
  root.addEventListener('pointerup', cancelPress)
  root.addEventListener('pointercancel', cancelPress)
  root.addEventListener('pointerleave', cancelPress)
  root.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ContextMenu' && !(ev.shiftKey && ev.key === 'F10')) return
    ev.preventDefault()
    const trigger = resolveTrigger(ev.target)
    const rect = trigger?.getBoundingClientRect?.()
    openBotMenu(bot, {
      x: rect ? rect.left + 12 : null,
      y: rect ? rect.bottom + 4 : null,
      trigger,
    })
  })
}

async function openBotSettingsFromMenu(bot) {
  if (bot.hidden) {
    showToast('该 Bot 已隐藏，请先恢复显示。')
    return
  }
  const opened = await openChat(bot.id)
  if (!opened) return
  await openDetailDrawer()
  if (state.activeBotId === bot.id && state.botSettings?.bot?.id === bot.id && !els.drawerDetail.hidden) setDetailView('settings')
}

async function setBotPinnedFromMenu(bot, pinned) {
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/settings`, {
      method: 'PATCH',
      body: { pinned },
    })
    if (state.botSettings?.bot?.id === bot.id) state.botSettings = data
    await loadSync({ silent: true })
    if (state.activeBotId === bot.id && !els.drawerDetail.hidden) renderAllDetailPanels()
    showToast(pinned ? '已置顶 Bot' : '已取消置顶')
  } catch (error) {
    reportBotActionError(error, '保存置顶状态失败')
  }
}

async function setBotHiddenFromMenu(bot, hidden) {
  try {
    await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/settings`, {
      method: 'PATCH',
      body: { hidden },
    })
    if (hidden && state.activeBotId === bot.id) resetActiveChatState()
    if (hidden && state.botSettings?.bot?.id === bot.id) state.botSettings = null
    await loadSync({ silent: true })
    showToast(hidden ? '已隐藏 Bot' : '已恢复显示')
  } catch (error) {
    reportBotActionError(error, '保存隐藏状态失败')
  }
}

function openBotDialog(title, { opener = null, kind = '' } = {}) {
  closeBotMenu({ restoreFocus: false })
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  activeBotDialog = { opener: opener || prevFocus, kind, serial: ++botDialogSerial }
  els.dialogTitle.textContent = title
  els.dialogBody.replaceChildren()
  els.dialogActions.replaceChildren()
  els.dialogBackdrop.hidden = false
  return { body: els.dialogBody, actions: els.dialogActions, serial: activeBotDialog.serial }
}

function closeBotDialog({ restoreFocus = true } = {}) {
  if (!activeBotDialog && els.dialogBackdrop.hidden) return
  const opener = activeBotDialog?.opener ?? null
  activeBotDialog = null
  els.dialogBackdrop.hidden = true
  els.dialogTitle.textContent = ''
  els.dialogBody.replaceChildren()
  els.dialogActions.replaceChildren()
  if (restoreFocus && opener?.isConnected) opener.focus?.()
}

function focusBotDialog() {
  const target = els.dialogBody.querySelector('input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])')
    || els.dialogActions.querySelector('button:not([disabled])')
    || els.dialog.querySelector('button:not([disabled])')
  target?.focus()
}

async function openCopyBotDialog(bot, opener = null) {
  const { body, actions, serial } = openBotDialog(`复制「${bot.name}」`, { opener, kind: 'copy' })
  const form = document.createElement('form')
  form.className = 'dialog-form'
  const label = document.createElement('label')
  label.className = 'field-label'
  label.textContent = '新 Bot 名称'
  const input = document.createElement('input')
  input.className = 'text-input'
  input.type = 'text'
  input.name = 'name'
  input.maxLength = 40
  input.required = true
  input.placeholder = '如：研究助理 副本'
  input.value = `${bot.name || 'Bot'} 副本`.slice(0, 40)
  label.append(input)
  const hint = document.createElement('div')
  hint.className = 'set-row-desc'
  hint.textContent = '将基于这个 Bot 创建一份只属于你的新副本。'
  const errorEl = document.createElement('p')
  errorEl.className = 'form-error'
  errorEl.setAttribute('role', 'alert')
  errorEl.hidden = true
  form.append(label, hint, errorEl)
  body.append(form)
  const cancel = makeDialogButton('取消')
  const submit = makeDialogButton('复制', 'btn btn-primary btn-sm')
  actions.append(cancel, submit)
  let busy = false
  cancel.addEventListener('click', () => closeBotDialog())
  const runCopy = async () => {
    if (busy) return
    const name = input.value.trim()
    if (!name) {
      setDialogError(errorEl, '请填写新 Bot 名称')
      input.focus()
      return
    }
    busy = true
    submit.disabled = true
    cancel.disabled = true
    input.disabled = true
    setDialogError(errorEl, '')
    try {
      const res = await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/copy`, {
        method: 'POST',
        body: { name },
      })
      const newId = res?.id
      if (activeBotDialog?.serial === serial) closeBotDialog({ restoreFocus: false })
      state.botFilter = 'all'
      await loadSync({ silent: true })
      showToast('已复制 Bot')
      if (newId && state.bots.some(b => b.id === newId && b.hidden !== true)) await openChat(newId)
    } catch (error) {
      if (error.status === 401) {
        handleUnauthorized(error.message)
        return
      }
      busy = false
      submit.disabled = false
      cancel.disabled = false
      input.disabled = false
      setDialogError(errorEl, error.message || '复制失败')
      showToast(error.message || '复制失败')
    }
  }
  submit.addEventListener('click', () => { void runCopy() })
  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    void runCopy()
  })
  focusBotDialog()
}

async function openShareBotDialog(bot, opener = null) {
  const { body, actions, serial } = openBotDialog(`共享「${bot.name}」`, { opener, kind: 'share' })
  const warning = document.createElement('p')
  warning.className = 'dialog-warning'
  warning.textContent = '共享后，对方可查看该 Bot 的聊天记录和设置。'
  const list = document.createElement('div')
  list.className = 'share-list'
  const errorEl = document.createElement('p')
  errorEl.className = 'form-error'
  errorEl.setAttribute('role', 'alert')
  errorEl.hidden = true
  body.append(warning, list, errorEl)
  const done = makeDialogButton('完成')
  actions.append(done)
  done.addEventListener('click', () => closeBotDialog())
  const loading = document.createElement('div')
  loading.className = 'dialog-empty'
  loading.textContent = '正在读取成员…'
  list.append(loading)
  const isCurrent = () => activeBotDialog?.serial === serial

  const renderMembers = (members) => {
    list.replaceChildren()
    if (!Array.isArray(members) || members.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'dialog-empty'
      empty.textContent = '暂无可共享的成员'
      list.append(empty)
      return
    }
    for (const member of members) {
      const row = document.createElement('label')
      row.className = 'share-row'
      const who = document.createElement('span')
      who.className = 'share-who'
      const nameEl = document.createElement('span')
      nameEl.className = 'share-name'
      nameEl.textContent = member.name || member.id
      const idEl = document.createElement('span')
      idEl.className = 'share-id'
      idEl.textContent = String(member.id ?? '').slice(-6)
      who.append(nameEl, idEl)
      const toggle = document.createElement('span')
      toggle.className = 'share-toggle'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = member.granted === true
      checkbox.disabled = !state.writable || member.owner === true || member.self === true
      checkbox.setAttribute('aria-label', `授权 ${member.name || String(member.id ?? '').slice(-6)}`)
      const label = document.createElement('span')
      const applyLabel = () => {
        const status = member.owner ? '所有者' : (checkbox.checked ? '已授权' : '未授权')
        label.textContent = member.self ? `${status} · 本人` : status
      }
      applyLabel()
      checkbox.addEventListener('change', async () => {
        const desired = checkbox.checked
        applyLabel()
        if (member.owner || member.self) {
          checkbox.checked = member.granted === true
          applyLabel()
          return
        }
        checkbox.disabled = true
        setDialogError(errorEl, '')
        try {
          const res = await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/members`, {
            method: 'PUT',
            body: { userId: member.id, granted: desired },
          })
          if (!isCurrent()) return
          if (Array.isArray(res?.members)) renderMembers(res.members)
          else await loadMembers()
          showToast(desired ? '已授权访问' : '已撤销授权')
        } catch (error) {
          if (!isCurrent()) return
          checkbox.disabled = false
          checkbox.checked = !desired
          applyLabel()
          if (error.status === 401) handleUnauthorized(error.message)
          else {
            setDialogError(errorEl, error.message || '更新授权失败')
            showToast(error.message || '更新授权失败')
          }
        }
      })
      toggle.append(checkbox, label)
      row.append(who, toggle)
      list.append(row)
    }
  }

  const loadMembers = async () => {
    try {
      const res = await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/members`)
      if (!isCurrent()) return
      setDialogError(errorEl, '')
      renderMembers(res?.members)
    } catch (error) {
      if (!isCurrent()) return
      if (error.status === 401) {
        handleUnauthorized(error.message)
        return
      }
      list.replaceChildren()
      const fail = document.createElement('div')
      fail.className = 'dialog-empty'
      fail.textContent = error.message || '读取共享成员失败'
      list.append(fail)
      setDialogError(errorEl, error.message || '读取共享成员失败')
    }
  }
  focusBotDialog()
  await loadMembers()
}

function openDeleteBotDialog(bot, opener = null) {
  const { body, actions, serial } = openBotDialog(`删除「${bot.name}」？`, { opener, kind: 'delete' })
  const warning = document.createElement('p')
  warning.className = 'dialog-warning danger'
  warning.textContent = '删除后无法恢复，该 Bot 的聊天记录、设置与授权都将被移除。'
  const errorEl = document.createElement('p')
  errorEl.className = 'form-error'
  errorEl.setAttribute('role', 'alert')
  errorEl.hidden = true
  body.append(warning, errorEl)
  const cancel = makeDialogButton('取消')
  const confirm = makeDialogButton('删除 Bot', 'btn btn-danger btn-sm')
  actions.append(cancel, confirm)
  let busy = false
  cancel.addEventListener('click', () => closeBotDialog())
  confirm.addEventListener('click', async () => {
    if (busy) return
    busy = true
    confirm.disabled = true
    cancel.disabled = true
    setDialogError(errorEl, '')
    try {
      await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' })
      if (state.activeBotId === bot.id) resetActiveChatState()
      if (activeBotDialog?.serial === serial) closeBotDialog({ restoreFocus: false })
      await loadSync({ silent: true })
      showToast('已删除 Bot')
    } catch (error) {
      if (error.status === 401) {
        handleUnauthorized(error.message)
        return
      }
      busy = false
      confirm.disabled = false
      cancel.disabled = false
      setDialogError(errorEl, error.message || '删除失败')
      showToast(error.message || '删除失败')
    }
  })
  focusBotDialog()
}

function renderStatusMeta() {
  const readOnly = !state.writable
  els.readonlyList.hidden = !readOnly
  els.readonlyChat.hidden = !readOnly
  els.gwStatusPill.classList.toggle('is-readonly', readOnly)
  els.gwStatusText.textContent = readOnly ? '只读' : '在线'
  els.settingsWritable.textContent = readOnly ? '只读' : '正常可写'
  els.settingsUser.textContent = state.user ? `${state.user.name} (${state.user.id})` : '—'
  els.settingsAuthMode.textContent = state.authMode === 'feishu'
    ? (state.feishuAutoProvision ? '飞书企业应用免登' : '飞书企业白名单')
    : '个人访问 Token'
  els.settingsRevision.textContent = `r${state.revision}`
}

function updateBadges() {
  const visibleBots = state.bots.filter(b => b.hidden !== true)
  const unreadCount = visibleBots.filter(isBotUnread).length
  const runningIds = new Set(state.activeRuns.map(r => r.botId))
  for (const bot of visibleBots) {
    if (isBotRunningNow(bot)) runningIds.add(bot.id)
  }
  const inboxTotal = runningIds.size + unreadCount

  const applyBadge = (el, n) => {
    el.hidden = n <= 0
    el.textContent = n > 99 ? '99+' : String(n)
  }
  applyBadge(els.deskBadgeBots, unreadCount)
  applyBadge(els.mobBadgeBots, unreadCount)
  applyBadge(els.deskBadgeInbox, inboxTotal)
  applyBadge(els.mobBadgeInbox, inboxTotal)
}

function renderBotsPanel() {
  if (!els.contextMenu.hidden) closeBotMenu({ restoreFocus: false })
  renderStatusMeta()
  updateBadges()

  const hiddenCount = state.bots.filter(b => b.hidden === true).length
  if (state.botFilter === 'hidden' && hiddenCount === 0) state.botFilter = 'all'
  if (els.botFilterHidden) els.botFilterHidden.hidden = hiddenCount === 0
  if (els.botHiddenCount) els.botHiddenCount.textContent = String(hiddenCount)

  const visibleBots = state.bots.filter(b => b.hidden !== true)
  const mainBot = visibleBots.find(b => b.isMain) ?? null
  els.mainBotSlot.replaceChildren()
  if (mainBot && state.botFilter === 'all') {
    els.mainBotSlot.hidden = false
    const running = isBotRunningNow(mainBot)
    const unread = isBotUnread(mainBot)
    const item = document.createElement('div')
    item.className = 'main-bot-tile-item'
    const tile = document.createElement('button')
    tile.type = 'button'
    tile.className = `main-bot-tile${state.activeBotId === mainBot.id ? ' is-selected' : ''}`
    tile.append(createBotMarkElement(mainBot, {
      sizeClass: 'sz-44',
      markState: running ? 'working' : 'idle',
      isMain: true,
    }))

    const body = document.createElement('span')
    body.className = 'main-tile-body'
    const top = document.createElement('span')
    top.className = 'main-tile-top'
    const nameWrap = document.createElement('span')
    nameWrap.className = 'main-tile-name'
    const nameEl = document.createElement('span')
    nameEl.textContent = mainBot.name
    const chip = document.createElement('span')
    chip.className = 'bt-chip accent'
    chip.textContent = '主 Bot'
    nameWrap.append(nameEl, chip)
    top.append(nameWrap)
    if (unread) {
      const dot = document.createElement('span')
      dot.className = 'unread-dot'
      top.append(dot)
    }

    const preview = document.createElement('span')
    preview.className = `main-tile-preview${running ? ' run' : ''}`
    preview.textContent = running ? '正在执行任务…' : (mainBot.lastPreview || '点击开始对话')

    const meta = document.createElement('span')
    meta.className = 'main-tile-meta'
    if (mainBot.role) {
      const r = document.createElement('span')
      r.textContent = mainBot.role
      meta.append(r)
    }
    if (mainBot.model) {
      const m = document.createElement('span')
      m.className = 'bt-chip'
      m.textContent = mainBot.model
      meta.append(m)
    }
    if (running) {
      const st = document.createElement('span')
      st.className = 'bt-chip green'
      st.textContent = '运行中'
      meta.append(st)
    }
    body.append(top, preview, meta)
    tile.append(body)
    tile.addEventListener('click', () => {
      if (consumeLongPressClick()) return
      void openChat(mainBot.id)
    })
    const more = createBotMoreButton(mainBot)
    bindBotCardMenu(item, mainBot, { focusTrigger: tile })
    item.append(tile, more)
    els.mainBotSlot.append(item)
  } else {
    els.mainBotSlot.hidden = true
  }

  for (const pill of els.botFilterPills.querySelectorAll('.filter-pill')) {
    pill.classList.toggle('active', pill.dataset.botFilter === state.botFilter)
  }

  let list = []
  if (state.botFilter === 'hidden') {
    list = state.bots.filter(b => b.hidden === true)
    els.botSectionTitle.textContent = '已隐藏 Bots'
  } else if (state.botFilter === 'running') {
    list = visibleBots.filter(isBotRunningNow)
    els.botSectionTitle.textContent = '运行中 Bots'
  } else if (state.botFilter === 'unread') {
    list = visibleBots.filter(isBotUnread)
    els.botSectionTitle.textContent = '未读 Bots'
  } else {
    list = mainBot ? visibleBots.filter(b => b.id !== mainBot.id) : visibleBots.slice()
    els.botSectionTitle.textContent = mainBot ? '其他 Bots' : '全部 Bots'
  }
  els.listUserLabel.textContent = state.user ? `${state.user.name} · ${state.bots.length} 位` : ''
  els.createBotButton.hidden = !state.canCreateBot
  els.createBotButton.disabled = !state.writable
  els.createBotForm.querySelector('[type=submit]').disabled = !state.writable || Boolean(state.creatingBot)

  els.botList.replaceChildren()
  if (state.bots.length === 0) {
    els.botListEmptyTitle.textContent = '暂无已授权的 Bot'
    els.botListEmptyDesc.textContent = state.canCreateBot ? '点击「新建 Bot」创建你的第一个 Bot。' : '请联系管理员授权 Bot。'
    els.botListEmpty.hidden = false
    return
  }
  if (list.length === 0) {
    if (state.botFilter === 'all' && mainBot) {
      els.botListEmpty.hidden = true
      return
    }
    if (state.botFilter === 'all' && hiddenCount > 0 && visibleBots.length === 0) {
      els.botListEmptyTitle.textContent = '所有 Bot 已隐藏'
      els.botListEmptyDesc.textContent = '点击「已隐藏」查看并恢复 Bot。'
    } else if (state.botFilter === 'hidden') {
      els.botListEmptyTitle.textContent = '暂无已隐藏的 Bot'
      els.botListEmptyDesc.textContent = '在 Bot 菜单中可将不常用的 Bot 隐藏。'
    } else {
      els.botListEmptyTitle.textContent = state.botFilter === 'running' ? '当前没有运行中的 Bot' : '没有未读消息'
      els.botListEmptyDesc.textContent = '点击「全部」查看已授权的 Bot 列表。'
    }
    els.botListEmpty.hidden = false
    return
  }
  els.botListEmpty.hidden = true

  list.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
  for (const bot of list) {
    const running = isBotRunningNow(bot)
    const unread = isBotUnread(bot)
    const item = document.createElement('div')
    item.className = 'bot-row-item'
    item.setAttribute('role', 'listitem')
    const row = document.createElement('button')
    row.type = 'button'
    row.className = `bot-row${state.activeBotId === bot.id ? ' is-selected' : ''}${bot.hidden ? ' is-hidden' : ''}`
    row.append(createBotMarkElement(bot, {
      sizeClass: 'sz-38',
      markState: running ? 'working' : 'idle',
      isMain: Boolean(bot.isMain),
    }))

    const body = document.createElement('span')
    body.className = 'bot-row-body'
    const head = document.createElement('span')
    head.className = 'bot-row-head'
    const titleWrap = document.createElement('span')
    titleWrap.className = 'bot-row-title'
    const nameEl = document.createElement('span')
    nameEl.className = 'bot-row-name'
    nameEl.textContent = bot.name
    titleWrap.append(nameEl)
    if (bot.pinned || bot.isMain) {
      const badge = document.createElement('span')
      badge.className = 'bt-chip'
      badge.textContent = bot.isMain ? '主 Bot' : '置顶'
      titleWrap.append(badge)
    }
    if (bot.role) {
      const roleChip = document.createElement('span')
      roleChip.className = 'bt-chip'
      roleChip.textContent = bot.role
      titleWrap.append(roleChip)
    }
    if (bot.hidden) {
      const hiddenChip = document.createElement('span')
      hiddenChip.className = 'bt-chip'
      hiddenChip.textContent = '已隐藏'
      titleWrap.append(hiddenChip)
    }
    const timeEl = document.createElement('span')
    timeEl.className = 'bot-row-time'
    timeEl.textContent = bot.lastTime ? formatTime(bot.lastTime) : ''
    head.append(titleWrap, timeEl)

    const sub = document.createElement('span')
    sub.className = 'bot-row-sub'
    const preview = document.createElement('span')
    preview.className = `bot-row-preview${running ? ' run' : ''}`
    preview.textContent = running ? '正在执行任务…' : (bot.lastPreview || '点击开始对话')
    sub.append(preview)
    if (unread) {
      const dot = document.createElement('span')
      dot.className = 'unread-dot'
      sub.append(dot)
    }

    body.append(head, sub)
    row.append(body)
    row.addEventListener('click', () => {
      if (consumeLongPressClick()) return
      if (bot.hidden) {
        showToast('该 Bot 已隐藏，恢复显示后可打开')
        return
      }
      void openChat(bot.id)
    })
    const more = createBotMoreButton(bot)
    bindBotCardMenu(item, bot, { focusTrigger: row })
    item.append(row, more)
    els.botList.append(item)
  }
}

function buildInboxItems() {
  const items = []
  const seenRunBots = new Set()
  for (const run of state.activeRuns) {
    const bot = state.bots.find(b => b.id === run.botId)
    if (!bot || bot.hidden) continue
    seenRunBots.add(bot.id)
    items.push({ kind: 'running', id: `run:${run.runId}`, bot, run })
  }
  for (const bot of state.bots) {
    if (bot.hidden) continue
    if (isBotRunningNow(bot) && !seenRunBots.has(bot.id)) {
      items.push({ kind: 'running', id: `bot-run:${bot.id}`, bot, run: null })
    }
    if (isBotUnread(bot)) {
      items.push({ kind: 'unread', id: `unread:${bot.id}`, bot, run: null })
    }
  }
  return items
}

function renderInbox() {
  const all = buildInboxItems()
  const runningItems = all.filter(i => i.kind === 'running')
  const unreadItems = all.filter(i => i.kind === 'unread')

  els.inboxCountAll.textContent = String(all.length)
  els.inboxCountRunning.textContent = String(runningItems.length)
  els.inboxCountUnread.textContent = String(unreadItems.length)

  for (const btn of els.inboxSeg.querySelectorAll('button[data-inbox-filter]')) {
    btn.classList.toggle('active', btn.dataset.inboxFilter === state.inboxFilter)
  }

  const shown = state.inboxFilter === 'running'
    ? runningItems
    : state.inboxFilter === 'unread'
      ? unreadItems
      : all

  els.inboxList.replaceChildren()
  if (shown.length === 0) {
    els.inboxEmpty.hidden = false
    return
  }
  els.inboxEmpty.hidden = true

  for (const item of shown) {
    const card = document.createElement('div')
    card.className = 'ib-card'

    const bar = document.createElement('div')
    bar.className = 'ib-bar'
    const who = document.createElement('div')
    who.className = 'ib-who'
    who.append(createBotMarkElement(item.bot, { sizeClass: 'sz-22', markState: item.kind === 'running' ? 'working' : 'idle' }))
    const whoName = document.createElement('span')
    whoName.textContent = item.bot.name
    const kindEl = document.createElement('span')
    kindEl.className = 'ib-kind'
    kindEl.textContent = item.kind === 'running' ? '后台执行中' : '未读回复'
    who.append(whoName, kindEl)
    const tag = document.createElement('span')
    tag.className = `bt-chip ${item.kind === 'running' ? 'green' : 'accent'}`
    tag.textContent = item.kind === 'running' ? '进行中' : '新消息'
    bar.append(who, tag)

    const summary = document.createElement('div')
    summary.className = 'ib-summary'
    summary.textContent = item.kind === 'running'
      ? (item.run ? `任务 ${item.run.runId} 正在后台处理，完成后将推送提醒。` : '该 Bot 当前正在执行任务，可进入查看或停止。')
      : (item.bot.lastPreview || '收到新的回复，点击进入对话查看完整内容。')

    const actions = document.createElement('div')
    actions.className = 'ib-actions'
    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'ib-btn primary'
    openBtn.textContent = item.kind === 'running' ? '查看进度' : '打开查看'
    openBtn.addEventListener('click', () => {
      void openChat(item.bot.id, { runId: item.run?.runId ?? null })
    })
    actions.append(openBtn)

    if (item.kind === 'running' && item.run) {
      const stopBtn = document.createElement('button')
      stopBtn.type = 'button'
      stopBtn.className = 'ib-btn danger'
      stopBtn.textContent = '停止任务'
      stopBtn.addEventListener('click', async () => {
        stopBtn.disabled = true
        try {
          await apiFetch(`/v1/runs/${encodeURIComponent(item.run.runId)}/cancel`, { method: 'POST' })
          card.classList.add('settled')
          setTimeout(() => card.classList.add('exiting'), 260)
          setTimeout(() => { void loadSync({ silent: true }) }, 620)
          showToast('已发送停止请求')
        } catch (error) {
          stopBtn.disabled = false
          showToast(error.message || '停止失败')
        }
      })
      actions.append(stopBtn)
    } else if (item.kind === 'unread') {
      const dismissBtn = document.createElement('button')
      dismissBtn.type = 'button'
      dismissBtn.className = 'ib-btn'
      dismissBtn.textContent = '标为已读'
      dismissBtn.addEventListener('click', () => {
        dismissBtn.disabled = true
        card.classList.add('settled')
        setTimeout(() => card.classList.add('exiting'), 260)
        setTimeout(() => {
          markBotSeen(item.bot.id, item.bot.cursor)
          renderBotsPanel()
          renderInbox()
        }, 620)
      })
      actions.append(dismissBtn)
    }

    card.append(bar, summary, actions)
    els.inboxList.append(card)
  }
}

async function loadSync({ silent = false } = {}) {
  try {
    const data = await apiFetch('/v1/sync')
    const accessChanged = state.isAdmin !== (data.isAdmin === true) || state.writable !== (data.writable !== false)
    state.canCreateBot = data.canCreateBot === true
    state.isAdmin = data.isAdmin === true
    state.user = data.user
    state.writable = data.writable !== false
    state.revision = Number.isInteger(data.revision) ? data.revision : 0
    state.bots = Array.isArray(data.bots) ? data.bots : []
    state.activeRuns = Array.isArray(data.activeRuns) ? data.activeRuns : []
    const activeGone = Boolean(state.activeBotId)
      && !state.bots.some(b => b.id === state.activeBotId && b.hidden !== true)
    if (activeGone) resetActiveChatState()
    if (accessChanged && state.botSettings && !els.drawerDetail.hidden) renderAllDetailPanels()
    seedBaselineCursors()
    renderBotsPanel()
    if (state.navTab === 'inbox') renderInbox()
    if (state.activeBotId) {
      if (!state.activeRun) {
        const matched = state.activeRuns.find(r => r.botId === state.activeBotId)
        if (matched) {
          state.activeRun = {
            runId: matched.runId,
            botId: matched.botId,
            status: matched.status,
            startedAt: Number.isFinite(matched.createdAt) ? matched.createdAt : Date.now(),
          }
          startPolling(matched.runId)
        }
      }
      updateChatHeader()
    } else if (activeGone) {
      showToast('当前 Bot 已隐藏或被移除，已关闭对话')
    }
    return data
  } catch (error) {
    if (error.status === 401) {
      handleUnauthorized(error.message)
      return null
    }
    if (!silent) showToast(error.message || '刷新失败')
    throw error
  }
}

function updateFeishuPreviewUI(privacyMode, enabled) {
  const mode = privacyMode === 'preview' ? 'preview' : 'minimal'
  for (const btn of els.feishuPrivacySeg.querySelectorAll('button[data-privacy-choice]')) {
    btn.classList.toggle('active', btn.dataset.privacyChoice === mode)
  }
  els.feishuPushEnabled.checked = enabled !== false
  els.feishuPreviewPill.textContent = mode
  const botName = activeBot()?.name || state.bots[0]?.name || 'DK Bot'
  els.feishuPreviewTitle.textContent = `${botName} · 任务已完成`
  els.feishuPreviewBody.textContent = mode === 'minimal'
    ? '异步任务已完成，正文未写入飞书，点击「在 DK Bot 中查看」。'
    : '已整理好核心结论与对比表（此处展示回复前 80 字摘要），点击「在 DK Bot 中查看」。'
}

async function loadPushTarget() {
  try {
    const data = await apiFetch('/v1/push/target')
    state.pushStatus = data
    if (data.feishuConfigured || state.authMode === 'feishu') {
      els.feishuPushCard.hidden = false
      els.pushForm.hidden = true
      const desc = data.receiveId
        ? `推送目标：${data.receiveIdType || 'open_id'} (${data.receiveId.slice(0, 10)}…)`
        : (data.feishuOpenId ? '将使用当前已绑定的飞书成员账号接收提醒卡片' : '尚未绑定飞书接收 ID')
      els.feishuPushTargetDesc.textContent = desc
      updateFeishuPreviewUI(data.privacyMode, data.driver === 'feishu' ? data.enabled : true)
    } else {
      els.feishuPushCard.hidden = true
      els.pushForm.hidden = false
      loadBarkDraft()
    }
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
  }
}

async function saveFeishuPushConfig({ test }) {
  const activeChoice = els.feishuPrivacySeg.querySelector('button.active')?.dataset.privacyChoice
  const privacyMode = activeChoice === 'preview' ? 'preview' : 'minimal'
  const enabled = els.feishuPushEnabled.checked
  els.btnFeishuPushTest.disabled = true
  els.btnFeishuPushSave.disabled = true
  try {
    const res = await apiFetch('/v1/push/target', {
      method: 'PUT',
      body: {
        driver: 'feishu',
        privacyMode,
        enabled,
        webBaseUrl: window.location.origin,
        test,
      },
    })
    state.pushStatus = { ...(state.pushStatus || {}), ...res, driver: 'feishu', configured: true }
    updateFeishuPreviewUI(res.privacyMode, res.enabled)
    if (test) {
      showToast(res.testSent ? '已保存，飞书测试提醒卡片已发出' : '已保存，但测试发送未成功')
    } else {
      showToast('飞书通知设置已保存')
    }
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else showToast(error.message || '保存飞书推送设置失败')
  } finally {
    els.btnFeishuPushTest.disabled = false
    els.btnFeishuPushSave.disabled = false
  }
}

function loadBarkDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(PUSH_DRAFT_KEY) || '{}')
    if (draft.url) els.pushUrl.value = draft.url
    if (draft.privacyMode === 'minimal' || draft.privacyMode === 'preview') els.pushPrivacy.value = draft.privacyMode
    if (draft.targetKind === 'shortcut' || draft.targetKind === 'web') els.pushTargetKind.value = draft.targetKind
  } catch { /* ignore malformed draft */ }
}

async function saveBarkPushConfig({ test }) {
  const url = els.pushUrl.value.trim()
  if (!url) {
    showToast('请先填写 Bark 推送地址')
    return
  }
  const privacyMode = els.pushPrivacy.value === 'minimal' ? 'minimal' : 'preview'
  const targetKind = els.pushTargetKind.value === 'shortcut' ? 'shortcut' : 'web'
  const secret = els.pushSecret.value.trim()
  els.btnSavePush.disabled = true
  els.btnSavePushOnly.disabled = true
  try {
    const res = await apiFetch('/v1/push/target', {
      method: 'PUT',
      body: {
        driver: 'bark',
        url,
        privacyMode,
        ...(secret ? { secret } : {}),
        ...(targetKind === 'web'
          ? { webBaseUrl: window.location.origin }
          : { shortcutName: '看Bot结果' }),
        test,
      },
    })
    localStorage.setItem(PUSH_DRAFT_KEY, JSON.stringify({ url, privacyMode, targetKind }))
    els.pushSecret.value = ''
    if (test) {
      showToast(res.testSent ? '推送配置已保存，测试通知已发出' : '已保存，但测试推送失败')
    } else {
      showToast('推送配置已保存')
    }
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else showToast(error.message || '保存推送配置失败')
  } finally {
    els.btnSavePush.disabled = false
    els.btnSavePushOnly.disabled = false
  }
}

function startRunTick() {
  stopRunTick()
  const update = () => {
    if (!state.activeRun || state.activeRun.botId !== state.activeBotId) return
    const elapsed = formatElapsed(Date.now() - (state.activeRun.startedAt ?? Date.now()))
    const notifyLabel = state.authMode === 'feishu' ? '可切走等待飞书提醒' : '可切走等待推送提醒'
    els.runBarText.textContent = `思考中 · ${elapsed} · 后台安全运行，${notifyLabel}`
  }
  update()
  state.runTickTimer = setInterval(update, 1000)
}

function stopRunTick() {
  if (state.runTickTimer) {
    clearInterval(state.runTickTimer)
    state.runTickTimer = null
  }
}

function updateChatHeader() {
  const bot = activeBot()
  if (!bot) return
  const running = isBotRunningNow(bot)
  const markState = running ? 'working' : 'idle'

  els.chatAvatar.replaceChildren(createBotMarkElement(bot, { sizeClass: 'sz-28', markState }))
  els.chatEmptyAvatar.replaceChildren(createBotMarkElement(bot, { sizeClass: 'sz-60', markState }))
  els.chatBotName.textContent = bot.name
  els.chatEmptyTitle.textContent = bot.name
  els.chatEmptyRole.textContent = bot.role || '无状态短连接 · 切走后台不丢回复'
  els.chatRunningDot.hidden = !running
  els.chatBotStatus.textContent = running ? '正在思考中…' : `${bot.role || '就绪'} · 点此设置`

  const showRunBar = Boolean(state.activeRun && state.activeRun.botId === bot.id)
  els.runBarWrap.hidden = !showRunBar
  if (showRunBar) startRunTick()
  else stopRunTick()

  els.btnSend.hidden = running
  els.btnSendQueue.hidden = !running
  els.btnSendSteer.hidden = !running
  updateSendButton()
  renderStatusMeta()
  renderStarterChips()
}

function renderStarterChips() {
  if (els.chatStarterChips.childElementCount > 0) return
  for (const prompt of STARTER_PROMPTS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'qp-chip'
    btn.textContent = prompt
    btn.addEventListener('click', () => {
      els.composerInput.value = prompt
      autoSizeComposer()
      updateSendButton()
      els.composerInput.focus()
    })
    els.chatStarterChips.append(btn)
  }
}

function setDetailError(message = '') {
  els.detailError.textContent = message
  els.detailError.hidden = !message
}

function setDetailTab(tab) {
  const next = tab === 'capabilities' || tab === 'memory' ? tab : 'details'
  state.detailTab = next
  els.detailTabDetails.hidden = next !== 'details'
  els.detailTabCapabilities.hidden = next !== 'capabilities'
  els.detailTabMemory.hidden = next !== 'memory'
  for (const btn of els.detailTabs.querySelectorAll('button[data-detail-tab]')) {
    const active = btn.dataset.detailTab === next
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  if (els.drawerBody) els.drawerBody.scrollTop = 0

  const botId = state.activeBotId
  if (next === 'memory' && botId && (state.memoryLoadedFor !== botId || state.schedulesLoadedFor !== botId)) {
    void loadBotMemoryAndSchedules(botId)
  }
}

function setDetailView(view) {
  const next = Object.hasOwn(DETAIL_VIEW_TITLES, view) ? view : 'overview'
  state.detailView = next
  els.detailViewOverview.hidden = next !== 'overview'
  els.detailViewSettings.hidden = next !== 'settings'
  els.btnDetailBack.hidden = next === 'overview'
  els.btnDetailSettings.hidden = next !== 'overview'
  els.detailHeadTitle.textContent = DETAIL_VIEW_TITLES[next]
  if (els.drawerBody) els.drawerBody.scrollTop = 0
}

function normalizeClientDshAccess(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const cleanList = list => Array.isArray(list)
    ? [...new Set(list.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))]
    : []
  return {
    mode: src.mode === 'restrict' ? 'restrict' : 'inherit',
    skills: src.skills !== false,
    deny: cleanList(src.deny),
    allow: cleanList(src.allow),
  }
}

function resolveEquipment(settings) {
  if (settings?.equipment && typeof settings.equipment === 'object') {
    return settings.equipment
  }
  const b = settings?.bot ?? activeBot() ?? {}
  const lib = Array.isArray(settings?.capabilities) ? settings.capabilities : []
  const attached = new Set(Array.isArray(b.capabilities) ? b.capabilities : [])
  const catalog = new Set(Array.isArray(b.packs) ? b.packs : [])
  const access = normalizeClientDshAccess(b.dshAccess)
  const skills = lib
    .filter(item => item?.kind === 'skill')
    .sort((a, z) => String(a.name).localeCompare(String(z.name)))
    .map(item => ({
      id: item.name,
      name: item.name,
      source: item.builtin ? 'builtin' : 'custom',
      mode: attached.has(item.name) ? 'always' : catalog.has(item.name) ? 'catalog' : 'off',
      effective: attached.has(item.name) || catalog.has(item.name),
    }))
  const tools = lib
    .filter(item => item?.kind === 'mcp')
    .sort((a, z) => String(a.name).localeCompare(String(z.name)))
    .map(item => ({
      id: item.name,
      name: item.name,
      kind: 'mcp',
      source: 'custom',
      enabled: attached.has(item.name) || catalog.has(item.name),
      approved: item.transport === 'streamable-http' ? true : item.approved !== false,
      transport: item.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
    }))
  return {
    governanceTools: [],
    hardConflictTools: [],
    dshSkillsInherited: access.skills !== false,
    skills,
    tools,
  }
}

function localizePermission(value, catalog) {
  const known = value ? PERMISSION_META[value] : null
  const option = Array.isArray(catalog?.options)
    ? catalog.options.find(item => item?.value === value)
    : null
  return {
    name: known?.name || option?.name || value || '默认',
    desc: known?.desc || option?.description || '',
    danger: value === 'danger-full-access',
  }
}

function sourceBadgeLabel(source) {
  if (source === 'dsh') return 'DSH'
  if (source === 'builtin') return '内置'
  return '自定义'
}

function formatBlockedSkillReason(reason, dimmed) {
  if (dimmed || reason === 'dshAccess.skills is disabled') return '已由“继承 DSH 技能”开关停用。'
  if (reason === 'dshAccess.mode is restrict') return '当前为限制模式，已停用 DSH 技能。'
  if (reason === 'skill tool is denied by dshAccess.deny') return '已被 dshAccess.deny 规则禁用。'
  if (reason === 'Built-in catalog skills require catalog mode') return '内置技能仅支持清单模式。'
  return typeof reason === 'string' ? reason : ''
}

function appendCodeChips(container, items, { emptyText = '暂无', danger = false } = {}) {
  container.replaceChildren()
  if (!Array.isArray(items) || items.length === 0) {
    const empty = document.createElement('span')
    empty.className = 'set-row-desc'
    empty.textContent = emptyText
    container.append(empty)
    return
  }
  for (const item of items) {
    const code = document.createElement('code')
    code.className = danger ? 'equip-chip equip-chip-deny' : 'equip-chip'
    code.textContent = String(item)
    container.append(code)
  }
}

function populateModelSelect(selectEl, settings, currentModel) {
  selectEl.replaceChildren()
  const defOpt = document.createElement('option')
  defOpt.value = ''
  defOpt.textContent = settings?.defaultModel ? `跟随默认 (${settings.defaultModel})` : '跟随默认模型'
  selectEl.append(defOpt)

  const models = Array.isArray(settings?.models) ? settings.models : []
  const seenRefs = new Set()
  for (const m of models) {
    if (!m?.ref || seenRefs.has(m.ref)) continue
    seenRefs.add(m.ref)
    const opt = document.createElement('option')
    opt.value = m.ref
    const prov = m.providerName ? `${m.providerName} · ` : ''
    opt.textContent = `${prov}${m.name || m.id}${m.needsKey ? '（未配 Key）' : ''}`
    selectEl.append(opt)
  }
  if (currentModel && !seenRefs.has(currentModel)) {
    const customOpt = document.createElement('option')
    customOpt.value = currentModel
    customOpt.textContent = `${currentModel}（当前）`
    selectEl.append(customOpt)
  }
  selectEl.value = currentModel || ''
}

function populateEffortSelect(rowEl, selectEl, settings, modelRef, currentEffort) {
  const models = Array.isArray(settings?.models) ? settings.models : []
  const targetRef = modelRef || settings?.bot?.appliedModel || settings?.defaultModel || ''
  const entry = models.find(m => m.ref === targetRef)
  const efforts = Array.isArray(entry?.reasoning?.efforts) ? entry.reasoning.efforts : []
  if (efforts.length === 0) {
    rowEl.hidden = true
    selectEl.replaceChildren()
    return
  }
  rowEl.hidden = false
  selectEl.replaceChildren()
  const defOpt = document.createElement('option')
  defOpt.value = ''
  defOpt.textContent = '默认'
  selectEl.append(defOpt)
  for (const eff of efforts) {
    const id = typeof eff === 'string' ? eff : eff?.id
    const label = typeof eff === 'string' ? eff : (eff?.label || eff?.name || id)
    if (!id) continue
    const opt = document.createElement('option')
    opt.value = id
    opt.textContent = label
    selectEl.append(opt)
  }
  selectEl.value = currentEffort || ''
}

function syncBotSummaryFromSettings(settings) {
  const b = settings?.bot
  if (!b) return
  const idx = state.bots.findIndex(item => item.id === b.id)
  if (idx !== -1) {
    state.bots[idx] = {
      ...state.bots[idx],
      name: b.name,
      role: b.role,
      color: b.color,
      avatarShape: b.avatarShape,
      isMain: Boolean(b.isMain),
      pinned: b.pinned === true,
      hidden: b.hidden === true,
      capabilities: Array.isArray(b.capabilities) ? [...b.capabilities] : [],
      model: typeof b.model === 'string' && b.model ? b.model.split('/').pop() : '',
    }
  }
  renderBotsPanel()
  if (state.activeBotId === b.id) updateChatHeader()
}

function renderOverviewHero() {
  const bot = state.botSettings?.bot ?? activeBot()
  if (!bot) return
  const readOnly = !state.writable
  const running = isBotRunningNow(activeBot() ?? bot)
  els.detailAvatar.replaceChildren(createBotMarkElement(bot, {
    sizeClass: 'sz-68',
    markState: running ? 'working' : 'idle',
    isMain: Boolean(bot.isMain),
  }))

  els.detailName.textContent = bot.name
  els.detailNameBtn.disabled = readOnly
  els.detailNameBtn.hidden = state.detailRenaming
  els.detailNameInput.hidden = !state.detailRenaming
  if (!state.detailRenaming) els.detailNameInput.value = bot.name || ''
  els.detailMainChip.hidden = !bot.isMain

  if (document.activeElement !== els.detailRoleInput) {
    els.detailRoleInput.value = bot.role || ''
  }
  els.detailRoleInput.disabled = readOnly

  els.detailMetaChips.replaceChildren()
  const statusChip = document.createElement('span')
  statusChip.className = `bt-chip ${running ? 'green' : ''}`
  statusChip.textContent = running ? '执行中' : '就绪'
  els.detailMetaChips.append(statusChip)
  const modelLabel = typeof bot.model === 'string' && bot.model ? bot.model.split('/').pop() : ''
  if (modelLabel) {
    const modelChip = document.createElement('span')
    modelChip.className = 'bt-chip'
    modelChip.textContent = modelLabel
    els.detailMetaChips.append(modelChip)
  }
  els.btnBotNewPart.disabled = readOnly
}

function renderOverviewAbout() {
  if (!state.botSettings?.bot) {
    els.detailAboutEditor.hidden = true
    els.btnDetailAboutMore.hidden = true
    els.detailAboutText.hidden = false
    els.detailAboutText.dataset.open = 'false'
    els.detailAboutText.dataset.editable = 'false'
    els.detailAboutText.textContent = '正在读取…'
    return
  }
  const bot = state.botSettings.bot
  const readOnly = !state.writable
  const text = typeof bot.instructions === 'string' ? bot.instructions : ''
  const showEditor = !readOnly && (state.detailAboutEditing || text === '')
  els.detailAboutText.hidden = showEditor
  els.detailAboutEditor.hidden = !showEditor
  if (showEditor) {
    els.btnDetailAboutMore.hidden = true
    if (document.activeElement !== els.detailAboutInput) {
      els.detailAboutInput.value = text
    }
    els.detailAboutInput.disabled = readOnly
    els.btnDetailAboutSave.disabled = readOnly
    els.btnDetailAboutCancel.hidden = text === ''
    return
  }
  els.detailAboutText.textContent = text || '暂未填写职责说明。'
  els.detailAboutText.dataset.open = state.detailAboutOpen ? 'true' : 'false'
  els.detailAboutText.dataset.editable = readOnly ? 'false' : 'true'
  const isLong = text.split('\n').length > 5 || text.length > 240
  els.btnDetailAboutMore.hidden = !isLong
  els.btnDetailAboutMore.textContent = state.detailAboutOpen ? '收起' : '展开'
}

function renderOverviewEquipment() {
  const s = state.botSettings
  if (!s?.bot) return
  const b = s.bot
  const readOnly = !state.writable
  const isMain = Boolean(b.isMain)
  const access = normalizeClientDshAccess(b.dshAccess)
  const eq = resolveEquipment(s)
  const dshSkillsInherited = eq.dshSkillsInherited !== false && access.skills !== false

  // 2A. Unified Skills
  els.equipInheritDshSkills.checked = dshSkillsInherited
  els.equipInheritDshSkills.disabled = true
  els.equipSkillsList.replaceChildren()
  const skills = Array.isArray(eq.skills) ? eq.skills : []
  const describeSkill = (skill) => {
    const isDsh = skill.source === 'dsh'
    const dimmed = isDsh && !dshSkillsInherited
    const savedMode = skill.mode === 'always' || skill.mode === 'catalog' ? skill.mode : 'off'
    const currentMode = isDsh ? (dimmed ? 'off' : savedMode) : savedMode
    const blockedNote = formatBlockedSkillReason(skill.blockedReason, dimmed)
    return { isDsh, dimmed, savedMode, currentMode, blockedNote }
  }
  const activeSkillCount = skills.filter(s => describeSkill(s).currentMode !== 'off').length
  const dshSkills = skills.filter(s => s.source === 'dsh')
  const groupDshSeparately = dshSkills.length > DSH_GROUP_THRESHOLD
  const editableSkills = groupDshSeparately ? skills.filter(s => s.source !== 'dsh') : skills
  const normalizedSkillQuery = state.skillQuery.trim().toLowerCase()
  const matchesSkill = skill => (
    (!normalizedSkillQuery || String(skill.name || '').toLowerCase().includes(normalizedSkillQuery))
    && (!state.skillsActiveOnly || describeSkill(skill).currentMode !== 'off')
  )
  const filteredEditable = editableSkills.filter(matchesSkill)
  const filteredDsh = groupDshSeparately ? dshSkills.filter(matchesSkill) : []
  const filteringSkills = normalizedSkillQuery !== '' || state.skillsActiveOnly
  const visibleSkills = state.skillsExpanded || filteringSkills || filteredEditable.length <= SKILL_PREVIEW_LIMIT
    ? filteredEditable
    : filteredEditable.slice(0, SKILL_PREVIEW_LIMIT)
  const scrollSkills = (state.skillsExpanded || filteringSkills) && visibleSkills.length > SKILL_PREVIEW_LIMIT
  const dshExpanded = state.dshSkillsOpen || normalizedSkillQuery !== ''

  els.equipSkillsCount.hidden = skills.length === 0
  els.equipSkillsCount.textContent = `${activeSkillCount}/${skills.length}`
  els.equipSkillsToolbar.hidden = skills.length <= SKILL_PREVIEW_LIMIT
  els.btnEquipSkillClear.hidden = state.skillQuery === ''
  els.btnEquipSkillsActive.setAttribute('aria-pressed', String(state.skillsActiveOnly))
  els.btnEquipSkillsActive.textContent = `已启用（${activeSkillCount}）`

  els.equipSkillsList.className = scrollSkills ? 'equip-list equip-list-scroll' : 'equip-list'
  if (skills.length === 0) {
    els.equipSkillsList.hidden = false
    const empty = document.createElement('div')
    empty.className = 'set-row-desc'
    empty.textContent = '暂无技能。'
    els.equipSkillsList.append(empty)
  } else if (filteredEditable.length === 0 && filteredDsh.length === 0) {
    els.equipSkillsList.hidden = false
    const empty = document.createElement('div')
    empty.className = 'set-row-desc'
    empty.textContent = '没有匹配的技能。'
    els.equipSkillsList.append(empty)
  } else if (filteredEditable.length === 0) {
    els.equipSkillsList.hidden = true
  } else {
    els.equipSkillsList.hidden = false
    for (const skill of visibleSkills) {
      const { isDsh, dimmed, currentMode, blockedNote } = describeSkill(skill)
      const row = document.createElement('div')
      row.setAttribute('role', 'listitem')
      row.className = 'equip-row equip-skill-row'
      row.dataset.skillSource = skill.source
      if (dimmed) row.dataset.dimmed = 'true'

      const info = document.createElement('div')
      info.className = 'equip-skill-info'
      const top = document.createElement('div')
      top.className = 'equip-row-top'
      const nameEl = document.createElement('span')
      nameEl.className = 'equip-name'
      nameEl.title = skill.name
      nameEl.textContent = skill.name
      const badge = document.createElement('span')
      badge.className = 'bt-chip equip-badge'
      badge.dataset.source = skill.source
      badge.textContent = sourceBadgeLabel(skill.source)
      top.append(nameEl, badge)
      info.append(top)

      if (blockedNote) {
        const hint = document.createElement('span')
        hint.className = 'set-row-desc'
        hint.textContent = blockedNote
        info.append(hint)
      }
      row.append(info)

      const seg = document.createElement('div')
      seg.className = 'cap-mode-seg'
      const options = skill.source === 'builtin'
        ? [{ id: 'catalog', label: '清单' }, { id: 'off', label: '关' }]
        : [{ id: 'always', label: '常驻' }, { id: 'catalog', label: '清单' }, { id: 'off', label: '关' }]
      for (const opt of options) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = currentMode === opt.id ? 'active' : ''
        btn.setAttribute('aria-pressed', String(currentMode === opt.id))
        btn.textContent = opt.label
        btn.disabled = isDsh || readOnly
        if (isDsh) btn.title = '请由管理员在 Bot 设置中调整技能继承'
        btn.addEventListener('click', () => {
          if (isDsh || readOnly || currentMode === opt.id) return
          void updateBotCapability(skill.name, opt.id !== 'off', opt.id === 'catalog' ? 'catalog' : 'always')
        })
        seg.append(btn)
      }
      row.append(seg)
      els.equipSkillsList.append(row)
    }
  }
  const hasMoreSkills = !filteringSkills && filteredEditable.length > SKILL_PREVIEW_LIMIT
  els.btnEquipSkillsMore.hidden = !hasMoreSkills
  if (hasMoreSkills) {
    els.btnEquipSkillsMore.setAttribute('aria-expanded', String(state.skillsExpanded))
    els.btnEquipSkillsMore.textContent = state.skillsExpanded ? '收起' : `显示全部（${filteredEditable.length}）`
  }

  const showDshGroup = groupDshSeparately && (!filteringSkills || filteredDsh.length > 0)
  els.equipDshSkillsWrap.hidden = !showDshGroup
  if (showDshGroup) {
    els.btnDshSkillsToggle.setAttribute('aria-expanded', String(dshExpanded))
    els.equipDshSkillsCount.textContent = filteringSkills ? `${filteredDsh.length}/${dshSkills.length}` : String(dshSkills.length)
    els.equipDshSkillsStatus.textContent = dshSkillsInherited ? '已启用' : '已停用'
    els.equipDshSkillsStatus.dataset.source = dshSkillsInherited ? 'dsh' : 'builtin'
    els.equipDshSkillsChevron.replaceChildren(makeIcon(dshExpanded ? 'chevronDown' : 'chevronRight'))
    els.equipDshSkillsBox.hidden = !dshExpanded
    els.equipDshSkillsNote.hidden = dshSkillsInherited
    els.equipDshSkillsChips.replaceChildren()
    for (const skill of filteredDsh) {
      const chip = document.createElement('code')
      chip.setAttribute('role', 'listitem')
      chip.className = 'equip-chip'
      chip.dataset.skillSource = 'dsh'
      if (!dshSkillsInherited) chip.dataset.dimmed = 'true'
      chip.title = skill.name
      chip.textContent = skill.name
      els.equipDshSkillsChips.append(chip)
    }
  }

  // 2B. Unified Tools & MCP / Plugins
  els.equipAccessMode.textContent = access.mode === 'restrict' ? '限制' : '继承'
  els.equipRoleBadge.textContent = isMain ? '主 Bot' : '普通 Bot'
  const governanceTools = Array.isArray(eq.governanceTools) ? eq.governanceTools : []
  appendCodeChips(els.equipGovernanceChips, governanceTools, { emptyText: '暂无治理工具。' })

  els.equipToolsList.replaceChildren()
  const tools = Array.isArray(eq.tools) ? eq.tools : []
  const visibleTools = state.toolsExpanded || tools.length <= TOOL_PREVIEW_LIMIT
    ? tools
    : tools.slice(0, TOOL_PREVIEW_LIMIT)
  const scrollTools = state.toolsExpanded && visibleTools.length > TOOL_PREVIEW_LIMIT
  els.equipToolsList.className = scrollTools ? 'equip-list equip-list-scroll' : 'equip-list'
  if (tools.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'set-row-desc'
    empty.textContent = '暂无工具或 MCP 服务。'
    els.equipToolsList.append(empty)
  } else {
    for (const tool of visibleTools) {
      const isCustom = tool.source === 'custom'
      const isUnapprovedStdio = isCustom && tool.kind === 'mcp' && tool.transport === 'stdio' && tool.approved === false
      const row = document.createElement('div')
      row.setAttribute('role', 'listitem')
      row.className = 'equip-row equip-tool-row'
      row.dataset.toolSource = tool.source
      row.dataset.toolKind = tool.kind

      const info = document.createElement('div')
      info.className = 'equip-tool-info'
      const top = document.createElement('div')
      top.className = 'equip-row-top'
      const nameEl = document.createElement('span')
      nameEl.className = 'equip-name'
      nameEl.textContent = tool.name
      const kindBadge = document.createElement('span')
      kindBadge.className = 'bt-chip'
      kindBadge.textContent = tool.kind === 'mcp' ? 'MCP' : '插件'
      const srcBadge = document.createElement('span')
      srcBadge.className = 'bt-chip equip-badge'
      srcBadge.dataset.source = tool.source
      srcBadge.textContent = sourceBadgeLabel(tool.source)
      top.append(nameEl, kindBadge, srcBadge)
      info.append(top)
      if (isUnapprovedStdio) {
        const hint = document.createElement('span')
        hint.className = 'set-row-desc'
        hint.textContent = '需要批准（请前往桌面端允许）'
        info.append(hint)
      }

      const controls = document.createElement('div')
      controls.className = 'equip-tool-controls'
      const label = document.createElement('label')
      label.className = 'toggle-switch toggle-switch-sm'
      label.setAttribute('aria-label', tool.name)
      if (!isCustom || !state.isAdmin) label.title = '请由管理员在 Bot 设置中调整工具权限'
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.checked = tool.enabled === true
      input.disabled = !isCustom || readOnly || !state.isAdmin
      input.addEventListener('change', () => {
        if (!isCustom || readOnly) {
          input.checked = tool.enabled === true
          return
        }
        const nextChecked = input.checked
        void updateBotCapability(tool.id, nextChecked, nextChecked ? 'always' : undefined)
      })
      const track = document.createElement('span')
      track.className = 'toggle-track'
      label.append(input, track)
      controls.append(label)

      row.append(info, controls)
      els.equipToolsList.append(row)
    }
  }

  const hasMoreTools = tools.length > TOOL_PREVIEW_LIMIT
  els.btnEquipToolsMore.hidden = !hasMoreTools
  if (hasMoreTools) {
    els.btnEquipToolsMore.setAttribute('aria-expanded', String(state.toolsExpanded))
    els.btnEquipToolsMore.textContent = state.toolsExpanded ? '收起' : `显示全部（${tools.length}）`
  }

  const hardConflictTools = Array.isArray(eq.hardConflictTools) ? eq.hardConflictTools : []
  const collapseConflicts = hardConflictTools.length > CONFLICT_COLLAPSE_THRESHOLD
  els.equipConflictWrap.hidden = hardConflictTools.length === 0
  els.btnConflictToggle.hidden = !collapseConflicts
  els.equipConflictSubhead.hidden = collapseConflicts
  if (collapseConflicts) {
    els.btnConflictToggle.setAttribute('aria-expanded', String(state.conflictOpen))
    els.equipConflictCount.textContent = String(hardConflictTools.length)
    els.equipConflictChevron.replaceChildren(makeIcon(state.conflictOpen ? 'chevronDown' : 'chevronRight'))
    els.equipConflictBlock.hidden = !state.conflictOpen
  } else {
    els.equipConflictBlock.hidden = false
  }
  appendCodeChips(els.equipConflictChips, hardConflictTools, { danger: true })

  // 3. Runtime Summary & Collapsible Security
  populateModelSelect(els.equipModelSelect, s, b.model || '')
  els.equipModelSelect.disabled = readOnly
  populateEffortSelect(els.equipEffortRow, els.equipEffortSelect, s, b.model || '', b.effort || '')
  els.equipEffortSelect.disabled = readOnly

  const currentPerm = b.permission || s.permissions?.defaultPreset || ''
  const perm = localizePermission(currentPerm, s.permissions)
  els.equipPermissionCard.replaceChildren()
  const permIcon = document.createElement('span')
  permIcon.className = 'equip-inline-icon equip-perm-icon'
  permIcon.append(makeIcon(currentPerm === 'read-only' ? 'lock' : 'shield'))
  const permCopy = document.createElement('div')
  permCopy.className = 'equip-perm-copy'
  const permName = document.createElement('div')
  permName.className = perm.danger ? 'equip-perm-name is-danger' : 'equip-perm-name'
  permName.textContent = perm.name
  permCopy.append(permName)
  if (perm.desc) {
    const permDesc = document.createElement('div')
    permDesc.className = 'equip-perm-desc'
    permDesc.textContent = perm.desc
    permCopy.append(permDesc)
  }
  els.equipPermissionCard.append(permIcon, permCopy)

  els.equipWorkdirBox.replaceChildren()
  const workDir = typeof b.workDir === 'string' && b.workDir.trim() ? b.workDir.trim() : ''
  const mainDir = document.createElement('div')
  mainDir.className = workDir ? 'equip-workdir-path' : 'set-row-desc'
  mainDir.textContent = workDir || '默认团队工作区'
  els.equipWorkdirBox.append(mainDir)
  const extras = Array.isArray(b.extraDirs) ? b.extraDirs.filter(d => typeof d === 'string' && d.trim()) : []
  if (extras.length > 0) {
    const extraChips = document.createElement('div')
    extraChips.className = 'equip-chips'
    appendCodeChips(extraChips, extras)
    els.equipWorkdirBox.append(extraChips)
  }

  els.btnSecurityToggle.setAttribute('aria-expanded', String(state.detailSecurityOpen))
  els.equipSecurityBody.hidden = !state.detailSecurityOpen
  els.equipSecurityChevron.replaceChildren(makeIcon(state.detailSecurityOpen ? 'chevronDown' : 'chevronRight'))
  els.secRoleIdentity.textContent = isMain ? '主 Bot' : '普通 Bot'
  appendCodeChips(els.secSecretsScope, s.secretsInScope, { emptyText: '未授权密钥' })
  appendCodeChips(els.secEdgeGrants, s.edgeGrants, { emptyText: '未配置 Edge 授权。' })
}

function renderOverviewMemoryAndSchedules() {
  const s = state.botSettings
  const memHidden = s?.memoryEnabled === false
  els.botMemorySection.hidden = memHidden
  els.settingsMemoryCard.hidden = memHidden
  if (!memHidden) {
    let memText = '加载中…'
    if (state.botMemory) {
      if (!state.botMemory.enabled) memText = '未开启记忆功能'
      else {
        const count = Array.isArray(state.botMemory.entries) ? state.botMemory.entries.length : 0
        memText = count === 0 ? '尚未保存任何内容' : `${count} 条`
      }
    }
    els.settingsMemoryCount.textContent = memText
  }

  const sched = state.botSchedules
  const activeTasks = sched?.available && Array.isArray(sched.tasks)
    ? sched.tasks.filter(task => task.status === 'active' || task.status === 'enabled' || (!task.status && task.state !== 'paused' && task.state !== 'ended'))
    : []
  els.settingsSchedulesCount.textContent = !sched
    ? '加载中…'
    : !sched.available
      ? '调度器暂不可用'
      : activeTasks.length === 0
        ? '暂无活跃定时任务'
        : `${activeTasks.length} 个活跃任务`
}

function renderAvatarEditor() {
  const bot = state.botSettings?.bot ?? activeBot()
  if (!bot) return
  const look = lookForBot(bot, state.uiKit)
  const shapeKeys = Array.isArray(state.uiKit.pickerShapes) && state.uiKit.pickerShapes.length > 0
    ? state.uiKit.pickerShapes.filter(id => Object.hasOwn(state.uiKit.shapes, id))
    : Object.keys(state.uiKit.shapes)
  els.avatarShapeGrid.replaceChildren()
  for (const id of shapeKeys) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `shape-pick-btn${look.shape === id ? ' active' : ''}`
    btn.title = state.uiKit.shapes[id]?.label || id
    btn.setAttribute('aria-label', state.uiKit.shapes[id]?.label || id)
    btn.setAttribute('aria-pressed', String(look.shape === id))
    btn.append(createBotMarkElement({ id: `pick-${id}`, avatarShape: id, color: look.color }, { sizeClass: 'sz-32', markState: 'rest' }))
    btn.addEventListener('click', () => {
      void patchBotSettings({ avatar: { shape: id } })
    })
    els.avatarShapeGrid.append(btn)
  }

  const colors = Array.isArray(state.uiKit.characterColors) && state.uiKit.characterColors.length > 0
    ? state.uiKit.characterColors
    : DEFAULT_CHARACTER_COLORS
  els.avatarColorGrid.replaceChildren()
  for (const color of colors) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `color-pick-btn${look.color === color ? ' active' : ''}`
    btn.title = color
    btn.setAttribute('aria-label', color)
    btn.setAttribute('aria-pressed', String(look.color === color))
    const dot = document.createElement('span')
    dot.className = `color-pick-dot ink-swatch-${color}`
    btn.append(dot)
    btn.addEventListener('click', () => {
      void patchBotSettings({ color })
    })
    els.avatarColorGrid.append(btn)
  }
}

function renderRolePresets(currentRole) {
  els.botRolePresets.replaceChildren()
  for (const title of ROLE_PRESETS) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = `role-chip${currentRole === title ? ' active' : ''}`
    chip.textContent = title
    chip.disabled = !state.writable
    chip.addEventListener('click', () => {
      els.botSetRole.value = title
      renderRolePresets(title)
    })
    els.botRolePresets.append(chip)
  }
}

function renderDshAccessSummaryCard(settings) {
  els.botDshAccessCard.replaceChildren()
  const b = settings?.bot ?? {}
  const access = normalizeClientDshAccess(b.dshAccess)
  const eq = resolveEquipment(settings)

  const addRow = (label, valueEl) => {
    const row = document.createElement('div')
    row.className = 'dsh-access-row'
    const left = document.createElement('span')
    left.textContent = label
    row.append(left, valueEl)
    els.botDshAccessCard.append(row)
  }

  const modeChip = document.createElement('span')
  modeChip.className = 'bt-chip'
  modeChip.textContent = access.mode === 'restrict' ? '限制' : '继承'
  addRow('访问模式', modeChip)

  const skillsChip = document.createElement('span')
  skillsChip.className = `bt-chip ${access.skills ? 'green' : ''}`
  skillsChip.textContent = access.skills ? '已开启' : '已关闭'
  addRow('DSH 技能', skillsChip)

  const dshTools = (Array.isArray(eq.tools) ? eq.tools : []).filter(item => item.source === 'dsh')
  for (const tool of dshTools) {
    const labelWrap = document.createElement('span')
    labelWrap.textContent = `${tool.name} · ${tool.kind === 'mcp' ? 'MCP' : '插件'}`
    const stateChip = document.createElement('span')
    stateChip.className = `bt-chip ${tool.enabled ? 'green' : ''}`
    stateChip.textContent = tool.enabled ? '开' : '关'
    const row = document.createElement('div')
    row.className = 'dsh-access-row'
    row.append(labelWrap, stateChip)
    els.botDshAccessCard.append(row)
  }

  if (access.deny.length > 0 || access.allow.length > 0) {
    const rulesWrap = document.createElement('div')
    rulesWrap.className = 'dsh-access-rules'
    const chips = document.createElement('div')
    chips.className = 'equip-chips'
    for (const rule of access.deny) {
      const chip = document.createElement('span')
      chip.className = 'dsh-rule-chip'
      chip.dataset.kind = 'deny'
      const tag = document.createElement('span')
      tag.textContent = '禁用'
      const code = document.createElement('code')
      code.textContent = rule
      chip.append(tag, code)
      chips.append(chip)
    }
    for (const rule of access.allow) {
      const chip = document.createElement('span')
      chip.className = 'dsh-rule-chip'
      chip.dataset.kind = 'allow'
      const tag = document.createElement('span')
      tag.textContent = '允许'
      const code = document.createElement('code')
      code.textContent = rule
      chip.append(tag, code)
      chips.append(chip)
    }
    rulesWrap.append(chips)
    els.botDshAccessCard.append(rulesWrap)
  }

  const hint = document.createElement('div')
  hint.className = 'set-row-desc'
  hint.textContent = 'DSH 访问权限由管理员设置。'
  els.botDshAccessCard.append(hint)
}

function renderDetailSettings() {
  const s = state.botSettings
  if (!s?.bot) return
  const b = s.bot
  const readOnly = !state.writable

  els.settingsAvatar.replaceChildren(createBotMarkElement(b, {
    sizeClass: 'sz-60',
    markState: isBotRunningNow(activeBot() ?? b) ? 'working' : 'idle',
    isMain: Boolean(b.isMain),
  }))
  els.btnToggleAvatarEditor.disabled = readOnly
  els.settingsHeroName.textContent = b.name
  els.settingsHeroSub.textContent = [b.role, b.isMain ? '主 Bot' : ''].filter(Boolean).join(' · ') || 'Bot'

  els.botSetName.value = b.name || ''
  els.botSetName.disabled = readOnly
  els.botSetRole.value = b.role || ''
  els.botSetRole.disabled = readOnly
  renderRolePresets(b.role || '')
  els.botSetInstructions.value = b.instructions || ''
  els.botSetInstructions.disabled = readOnly
  els.btnSaveBotGeneral.disabled = readOnly

  populateModelSelect(els.botSetModel, s, b.model || '')
  els.botSetModel.disabled = readOnly
  populateEffortSelect(els.botSetEffortRow, els.botSetEffort, s, b.model || '', b.effort || '')
  els.botSetEffort.disabled = readOnly

  els.botSetWorkdir.value = b.workDir || ''
  els.botSetWorkdir.disabled = true

  els.botCapLibrary.replaceChildren()
  const lib = [...(Array.isArray(s.capabilities) ? s.capabilities : [])]
    .sort((a, z) => Number(z.kind === 'pack') - Number(a.kind === 'pack') || String(a.name).localeCompare(String(z.name)))
  const alwaysSet = new Set(Array.isArray(b.capabilities) ? b.capabilities : [])
  const packSet = new Set(Array.isArray(b.packs) ? b.packs : [])
  if (lib.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'detail-hint-line'
    empty.textContent = '能力库为空，请先在 DSH 添加技能或 MCP。'
    els.botCapLibrary.append(empty)
  } else {
    for (const cap of lib) {
      const mode = alwaysSet.has(cap.name) ? 'always' : packSet.has(cap.name) ? 'catalog' : 'off'
      const row = document.createElement('div')
      row.className = 'cap-config-row'
      const head = document.createElement('div')
      head.className = 'cap-config-head'
      const nameEl = document.createElement('span')
      nameEl.className = 'cap-config-name'
      nameEl.textContent = cap.name
      const kindChip = document.createElement('span')
      kindChip.className = 'bt-chip'
      kindChip.textContent = cap.builtin ? '内置' : (cap.kind || '能力')
      head.append(nameEl, kindChip)
      row.append(head)
      if (cap.description) {
        const descEl = document.createElement('div')
        descEl.className = 'cap-config-desc'
        descEl.textContent = cap.description
        row.append(descEl)
      }
      const seg = document.createElement('div')
      seg.className = 'cap-mode-seg'
      const choices = cap.builtin
        ? [{ id: 'catalog', label: '清单' }, { id: 'off', label: '关' }]
        : [{ id: 'always', label: '常驻' }, { id: 'catalog', label: '清单' }, { id: 'off', label: '关' }]
      for (const ch of choices) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = mode === ch.id ? 'active' : ''
        btn.textContent = ch.label
        btn.disabled = readOnly || (!state.isAdmin && cap.kind !== 'skill')
        btn.addEventListener('click', () => {
          if (mode === ch.id) return
          void updateBotCapability(cap.name, ch.id !== 'off', ch.id === 'catalog' ? 'catalog' : 'always')
        })
        seg.append(btn)
      }
      row.append(seg)
      els.botCapLibrary.append(row)
    }
  }

  renderDshAccessSummaryCard(s)
  els.botToggleMain.checked = Boolean(b.isMain)
  els.botToggleMain.disabled = true
  const admin = document.getElementById('bot-admin-settings')
  const editable = state.isAdmin && !readOnly
  admin.replaceChildren()
  admin.hidden = !editable
  for (const el of [els.botMainHint, els.botSetWorkdir, els.botDshAccessCard]) el.closest('.settings-group').hidden = editable
  if (editable) {
    const epoch = state.detailEpoch
    renderAdminSettings(admin, s, async patch => {
      if (epoch !== state.detailEpoch || b.id !== state.activeBotId || !state.isAdmin || !state.writable) throw new Error('请刷新后重试。')
      const data = await apiFetch(`/v1/bots/${encodeURIComponent(b.id)}/admin`, { method: 'PATCH', body: patch })
      if (epoch !== state.detailEpoch || b.id !== state.activeBotId) return
      state.botSettings = data
      syncBotSummaryFromSettings(data)
      renderAllDetailPanels()
      showToast('已保存管理设置')
    })
  }
  els.botTogglePinned.checked = b.pinned === true
  els.botTogglePinned.disabled = readOnly
  els.btnSettingsNewPart.disabled = readOnly
}

function renderDetailMemory() {
  const mem = state.botMemory
  const readOnly = !state.writable
  els.botMemScope.disabled = readOnly || mem?.enabled === false
  els.botMemInput.disabled = readOnly || mem?.enabled === false
  els.btnBotMemAdd.disabled = readOnly || mem?.enabled === false
  els.botMemList.replaceChildren()

  if (!mem) {
    const line = document.createElement('div')
    line.className = 'detail-hint-line'
    line.textContent = '正在读取记忆…'
    els.botMemList.append(line)
    return
  }
  if (!mem.enabled) {
    const line = document.createElement('div')
    line.className = 'detail-hint-line'
    line.textContent = '当前中台未开启长期记忆功能。'
    els.botMemList.append(line)
    return
  }
  const entries = Array.isArray(mem.entries) ? mem.entries : []
  if (entries.length === 0) {
    const line = document.createElement('div')
    line.className = 'detail-hint-line'
    line.textContent = '暂无记忆条目。'
    els.botMemList.append(line)
    return
  }
  for (const entry of entries) {
    const card = document.createElement('div')
    card.className = 'mem-card'
    const head = document.createElement('div')
    head.className = 'mem-head'
    const title = document.createElement('span')
    title.textContent = entry.name || entry.file || entry.topic || '记忆'
    const chips = document.createElement('span')
    chips.className = 'mem-actions'
    const scopeChip = document.createElement('span')
    scopeChip.className = 'bt-chip'
    scopeChip.textContent = entry.scope === 'team' ? '团队' : '专属'
    chips.append(scopeChip)
    if (entry.pinned) {
      const pinChip = document.createElement('span')
      pinChip.className = 'bt-chip accent'
      pinChip.textContent = '置顶'
      chips.append(pinChip)
    }
    head.append(title, chips)

    const text = document.createElement('div')
    text.className = 'mem-text'
    text.textContent = entry.text || entry.description || ''

    const acts = document.createElement('div')
    acts.className = 'mem-actions'
    const pinBtn = document.createElement('button')
    pinBtn.type = 'button'
    pinBtn.className = 'btn btn-ghost btn-xs'
    pinBtn.textContent = entry.pinned ? '取消置顶' : '置顶'
    pinBtn.disabled = readOnly
    pinBtn.addEventListener('click', () => {
      void mutateMemory({
        action: 'pin',
        scope: entry.scope === 'team' ? 'team' : 'own',
        file: entry.file,
        topic: entry.topic,
        pin: !entry.pinned,
      })
    })
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'btn btn-danger btn-xs'
    delBtn.textContent = '遗忘'
    delBtn.disabled = readOnly
    delBtn.addEventListener('click', () => {
      void mutateMemory({
        action: 'forget',
        scope: entry.scope === 'team' ? 'team' : 'own',
        file: entry.file,
        topic: entry.topic,
      })
    })
    acts.append(pinBtn, delBtn)
    card.append(head, text, acts)
    els.botMemList.append(card)
  }
}

function formatScheduleTiming(task) {
  if (task?.kind === 'every' && Number.isFinite(task.every_seconds)) {
    return `每 ${Math.round(task.every_seconds / 60)} 分钟`
  }
  if (task?.kind === 'daily' && task.daily?.time) return `每天 ${task.daily.time}`
  if (task?.kind === 'weekly' && task.weekly?.time) return `每周 ${task.weekly.time}`
  if (task?.scheduledAt) return `执行时间：${task.scheduledAt.replace('T', ' ').slice(0, 16)}`
  return task?.kind || '定时任务'
}

function renderDetailSchedules() {
  const sched = state.botSchedules
  const readOnly = !state.writable
  els.btnToggleSchedForm.disabled = readOnly || sched?.available === false
  els.botSchedList.replaceChildren()
  if (!sched) {
    const line = document.createElement('div')
    line.className = 'detail-hint-line'
    line.textContent = '正在读取定时任务…'
    els.botSchedList.append(line)
    return
  }
  if (!sched.available) {
    const line = document.createElement('div')
    line.className = 'detail-hint-line'
    line.textContent = '当前中台调度器暂不可用。'
    els.botSchedList.append(line)
    return
  }
  const tasks = Array.isArray(sched.tasks) ? sched.tasks : []
  if (tasks.length === 0) {
    const line = document.createElement('div')
    line.className = 'detail-hint-line'
    line.textContent = '该 Bot 暂无定时任务。'
    els.botSchedList.append(line)
    return
  }
  for (const task of tasks) {
    const card = document.createElement('div')
    card.className = 'sched-card'
    const head = document.createElement('div')
    head.className = 'sched-head'
    const title = document.createElement('span')
    title.textContent = task.title || '未命名任务'
    const statusChip = document.createElement('span')
    const paused = task.status === 'paused' || task.state === 'paused'
    statusChip.className = `bt-chip ${paused ? '' : 'green'}`
    statusChip.textContent = paused ? '已暂停' : (task.state || task.status || '启用中')
    head.append(title, statusChip)

    const desc = document.createElement('div')
    desc.className = 'sched-desc'
    desc.textContent = `${formatScheduleTiming(task)}${task.prompt ? `\n${task.prompt}` : ''}`

    const acts = document.createElement('div')
    acts.className = 'sched-actions'
    if (sched.canPause && task.status !== 'ended') {
      const pauseBtn = document.createElement('button')
      pauseBtn.type = 'button'
      pauseBtn.className = 'btn btn-ghost btn-xs'
      pauseBtn.textContent = paused ? '恢复' : '暂停'
      pauseBtn.disabled = readOnly
      pauseBtn.addEventListener('click', () => {
        void mutateSchedule({ action: 'pause', id: task.id, active: paused })
      })
      acts.append(pauseBtn)
    }
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'btn btn-danger btn-xs'
    delBtn.textContent = '删除任务'
    delBtn.disabled = readOnly
    delBtn.addEventListener('click', () => {
      void mutateSchedule({ action: 'delete', id: task.id })
    })
    acts.append(delBtn)
    card.append(head, desc, acts)
    els.botSchedList.append(card)
  }
}

function renderAllDetailPanels() {
  renderOverviewHero()
  renderOverviewAbout()
  renderOverviewEquipment()
  renderOverviewMemoryAndSchedules()
  renderDetailSettings()
  renderAvatarEditor()
}

async function openDetailDrawer() {
  const bot = activeBot()
  if (!bot) return
  state.detailEpoch += 1
  const epoch = state.detailEpoch
  document.getElementById('bot-admin-settings').replaceChildren()
  state.botSettings = null
  state.botMemory = null
  state.botSchedules = null
  state.memoryLoadedFor = null
  state.schedulesLoadedFor = null
  state.detailTab = 'details'
  state.detailAboutOpen = false
  state.detailAboutEditing = false
  state.skillQuery = ''
  state.skillsActiveOnly = false
  state.dshSkillsOpen = false
  state.skillsExpanded = false
  state.toolsExpanded = false
  if (els.equipSkillSearch) els.equipSkillSearch.value = ''
  state.conflictOpen = false
  state.detailSecurityOpen = false
  state.detailRenaming = false
  state.cancellingRename = false
  els.avatarEditorPanel.hidden = true
  els.btnToggleAvatarEditor.setAttribute('aria-expanded', 'false')
  els.botSchedForm.hidden = true
  setDetailError('')
  renderOverviewHero()
  renderOverviewAbout()
  renderOverviewMemoryAndSchedules()
  setDetailView('overview')
  setDetailTab('details')
  els.detailLoading.hidden = false
  els.drawerDetail.hidden = false

  const memSchedPromise = loadBotMemoryAndSchedules(bot.id)
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/settings`)
    if (state.detailEpoch !== epoch || state.activeBotId !== bot.id) return
    state.botSettings = data
    syncBotSummaryFromSettings(data)
    renderAllDetailPanels()
  } catch (error) {
    if (error.status === 401) {
      handleUnauthorized(error.message)
      return
    }
    if (state.detailEpoch === epoch) setDetailError(error.message || '读取 Bot 详情失败')
  } finally {
    if (state.detailEpoch === epoch) els.detailLoading.hidden = true
  }
  await memSchedPromise
}

async function patchBotSettings(patch, { rollback } = {}) {
  const botId = state.activeBotId
  if (!botId) return
  setDetailError('')
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/settings`, {
      method: 'PATCH',
      body: patch,
    })
    if (state.activeBotId !== botId) return
    state.botSettings = data
    if (data?.bot?.hidden === true) {
      resetActiveChatState()
      await loadSync({ silent: true })
      showToast('已隐藏 Bot')
      return
    }
    syncBotSummaryFromSettings(data)
    renderAllDetailPanels()
    showToast('已保存 Bot 设置')
  } catch (error) {
    if (error.status === 401) {
      handleUnauthorized(error.message)
      return
    }
    if (typeof error.message === 'string' && error.message.includes('needs a confirmation') && !patch.changeEngine) {
      if (window.confirm('切换该 Bot 的运行引擎会导致对话开启新段，确认继续切换吗？')) {
        await patchBotSettings({ ...patch, changeEngine: true }, { rollback })
        return
      }
    }
    rollback?.()
    setDetailError(error.message || '保存失败')
    showToast(error.message || '保存失败')
  }
}

async function saveBotGeneralSettings() {
  const b = state.botSettings?.bot
  if (!b) return
  const patch = {}
  const nextName = els.botSetName.value.trim()
  const nextRole = els.botSetRole.value.trim()
  const nextInstructions = els.botSetInstructions.value.trim()

  if (nextName && nextName !== (b.name || '')) patch.name = nextName
  if (nextRole !== (b.role || '')) patch.role = nextRole
  if (nextInstructions !== (b.instructions || '')) patch.instructions = nextInstructions

  if (Object.keys(patch).length === 0) {
    showToast('没有需要保存的改动')
    return
  }
  els.btnSaveBotGeneral.disabled = true
  try {
    await patchBotSettings(patch)
  } finally {
    els.btnSaveBotGeneral.disabled = !state.writable
  }
}

async function commitInlineRename() {
  if (state.cancellingRename) {
    state.cancellingRename = false
    return
  }
  const b = state.botSettings?.bot ?? activeBot()
  const next = els.detailNameInput.value.trim()
  state.detailRenaming = false
  renderOverviewHero()
  if (!b || !next || next === b.name) return
  await patchBotSettings({ name: next })
}

async function updateBotCapability(name, attached, mode) {
  const botId = state.activeBotId
  if (!botId) return
  setDetailError('')
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/capabilities`, {
      method: 'POST',
      body: { name, attached, ...(mode ? { mode } : {}) },
    })
    if (state.activeBotId !== botId) return
    state.botSettings = data
    syncBotSummaryFromSettings(data)
    renderAllDetailPanels()
    showToast('能力配置已更新')
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else {
      setDetailError(error.message || '更新能力失败')
      showToast(error.message || '更新能力失败')
    }
  }
}

async function loadBotMemoryAndSchedules(botId) {
  const epoch = state.detailEpoch
  const [memRes, schedRes] = await Promise.allSettled([
    apiFetch(`/v1/bots/${encodeURIComponent(botId)}/memory`),
    apiFetch(`/v1/bots/${encodeURIComponent(botId)}/schedules`),
  ])
  if (state.detailEpoch !== epoch || state.activeBotId !== botId) return
  if (memRes.status === 'fulfilled') {
    state.botMemory = memRes.value
    state.memoryLoadedFor = botId
  } else {
    state.botMemory = { enabled: false, entries: [] }
  }
  if (schedRes.status === 'fulfilled') {
    state.botSchedules = schedRes.value
    state.schedulesLoadedFor = botId
  } else {
    state.botSchedules = { available: false, canPause: false, tasks: [] }
  }
  renderDetailMemory()
  renderDetailSchedules()
  renderOverviewMemoryAndSchedules()
}

async function mutateMemory(payload) {
  const botId = state.activeBotId
  if (!botId) return
  setDetailError('')
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/memory`, {
      method: 'POST',
      body: payload,
    })
    if (state.activeBotId !== botId) return
    state.botMemory = data
    renderDetailMemory()
    renderOverviewMemoryAndSchedules()
    if (payload.action === 'add') els.botMemInput.value = ''
    showToast('记忆已更新')
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else {
      setDetailError(error.message || '操作记忆失败')
      showToast(error.message || '操作记忆失败')
    }
  }
}

function updateSchedValueLabel() {
  const kind = els.schedKind.value
  if (kind === 'every') {
    els.schedValueLabel.textContent = '间隔分钟数（1~10080）'
    els.schedValue.placeholder = '60'
  } else if (kind === 'at') {
    els.schedValueLabel.textContent = '日期时间（如 2026-12-21 09:00）'
    els.schedValue.placeholder = '2026-12-21 09:00'
  } else {
    els.schedValueLabel.textContent = '时间（HH:MM）'
    els.schedValue.placeholder = '09:00'
  }
}

async function mutateSchedule(payload) {
  const botId = state.activeBotId
  if (!botId) return
  setDetailError('')
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/schedules`, {
      method: 'POST',
      body: payload,
    })
    if (state.activeBotId !== botId) return
    state.botSchedules = data
    renderDetailSchedules()
    renderOverviewMemoryAndSchedules()
    if (payload.action === 'create') {
      els.schedTitle.value = ''
      els.schedPrompt.value = ''
      els.schedValue.value = ''
      els.botSchedForm.hidden = true
    }
    showToast('定时任务已更新')
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else {
      setDetailError(error.message || '操作定时任务失败')
      showToast(error.message || '操作定时任务失败')
    }
  }
}

async function createBotSchedule() {
  const title = els.schedTitle.value.trim()
  const prompt = els.schedPrompt.value.trim()
  const kind = els.schedKind.value
  const rawVal = els.schedValue.value.trim()
  if (!title || !prompt || !rawVal) {
    showToast('请填写任务名称、指令与触发时间')
    return
  }
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  let when
  if (kind === 'every') {
    when = { kind: 'every', minutes: Number(rawVal), timeZone }
  } else if (kind === 'at') {
    const parsed = new Date(rawVal.replace(' ', 'T'))
    if (Number.isNaN(parsed.getTime())) {
      showToast('日期时间格式不正确')
      return
    }
    when = { kind: 'at', at: parsed.toISOString(), timeZone }
  } else {
    when = { kind: 'daily', time: rawVal, timeZone }
  }
  els.btnSchedCreate.disabled = true
  try {
    await mutateSchedule({ action: 'create', title, prompt, when })
  } finally {
    els.btnSchedCreate.disabled = !state.writable
  }
}

async function startBotNewPart() {
  const bot = activeBot()
  if (!bot) return
  if (!window.confirm(`确定为「${bot.name}」开启新对话段（/new）吗？旧记录仍可上滑查看。`)) return
  els.btnBotNewPart.disabled = true
  try {
    await apiFetch(`/v1/bots/${encodeURIComponent(bot.id)}/new-part`, { method: 'POST' })
    els.drawerDetail.hidden = true
    await syncChatMessages({ reset: true, scrollToBottom: true })
    showToast('已开启新对话段')
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else showToast(error.message || '开启新对话段失败')
  } finally {
    els.btnBotNewPart.disabled = false
  }
}

function buildMessageKey(item) {
  if (item.kind === 'divider') return item.id
  if (item.id) return String(item.id)
  if (Number.isInteger(item.seq)) return `${item.sessionId || ''}:${item.kind}:${item.seq}`
  if (item.requestId) return `${item.kind}:req:${item.requestId}`
  return null
}

function renderHistoryBar() {
  if (state.messages.length === 0 && !state.loadingOlder) {
    els.historyBar.hidden = true
    return
  }
  if (state.loadingOlder) {
    els.historyBar.hidden = false
    els.btnLoadOlder.hidden = true
    els.historyStatus.textContent = '正在加载更早消息…'
    els.historyStatus.hidden = false
    return
  }
  if (state.hasOlder && state.olderCursor) {
    els.historyBar.hidden = false
    els.btnLoadOlder.hidden = false
    els.btnLoadOlder.textContent = '加载更早消息'
    els.historyStatus.hidden = true
    return
  }
  if (state.loadedOlderOnce) {
    els.historyBar.hidden = false
    els.btnLoadOlder.hidden = true
    els.historyStatus.textContent = '已加载全部历史消息'
    els.historyStatus.hidden = false
    return
  }
  els.historyBar.hidden = true
}

function renderMessageElement(item) {
  if (item.kind === 'divider') {
    const div = document.createElement('div')
    div.className = 'session-divider'
    div.textContent = item.text
    return div
  }

  const row = document.createElement('div')
  row.className = `msg-row ${item.kind === 'user' ? 'msg-row-user' : 'msg-row-bot'}`

  const bubble = document.createElement('div')
  if (item.kind === 'user') {
    bubble.className = 'bubble bubble-user'
    const localImg = item.imageDataUrl || (item.requestId ? state.localImagesByRequestId.get(item.requestId) : null)
    if (localImg) {
      const img = document.createElement('img')
      img.className = 'msg-image'
      img.src = localImg
      img.alt = '已发送图片'
      bubble.append(img)
    } else if (item.imageCount > 0) {
      const badge = document.createElement('div')
      badge.className = 'msg-image-badge'
      badge.textContent = `[图片 ×${item.imageCount}]`
      bubble.append(badge)
    }
    if (item.text) {
      const textNode = document.createElement('div')
      textNode.textContent = item.text
      bubble.append(textNode)
    }
  } else if (item.isError) {
    bubble.className = 'bubble bubble-bot bubble-error'
    bubble.textContent = item.text
  } else {
    bubble.className = 'bubble bubble-bot md-body'
    bubble.innerHTML = renderMarkdown(item.text || '')
  }
  row.append(bubble)

  const timeLabel = formatTime(item.time)
  if (timeLabel || item.statusLabel) {
    const meta = document.createElement('div')
    meta.className = 'msg-meta'
    meta.textContent = [item.statusLabel, timeLabel].filter(Boolean).join(' · ')
    row.append(meta)
  }
  return row
}

function renderChatMessages({ scrollToBottom = false } = {}) {
  const scroll = els.chatScroll
  const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120

  els.chatMessages.replaceChildren()
  if (state.messages.length === 0) {
    els.chatEmpty.hidden = false
  } else {
    els.chatEmpty.hidden = true
    const frag = document.createDocumentFragment()
    for (const item of state.messages) frag.append(renderMessageElement(item))
    els.chatMessages.append(frag)
  }

  if (scrollToBottom || nearBottom) {
    requestAnimationFrame(() => {
      scroll.scrollTop = scroll.scrollHeight
    })
  }
}

function appendOrReplaceMessage(item) {
  const key = buildMessageKey(item)
  if (key && state.seenIds.has(key)) {
    const idx = state.messages.findIndex(m => buildMessageKey(m) === key)
    if (idx !== -1) state.messages[idx] = { ...state.messages[idx], ...item }
    return false
  }
  if (item.kind === 'user') {
    const incomingText = (item.text || '').trim()
    const existingOpt = state.messages.findIndex((m) => {
      if (!m.optimistic || m.kind !== 'user') return false
      if (item.requestId && m.requestId === item.requestId) return true
      const optText = (m.text || '').trim()
      const textMatches = incomingText === optText || (optText !== '' && incomingText.endsWith(`] ${optText}`))
      const imgMatches = (item.imageCount > 0) === Boolean(m.imageDataUrl)
      const timeMatches = !Number.isFinite(item.time) || !Number.isFinite(m.time) || Math.abs(item.time - m.time) < 120_000
      return textMatches && imgMatches && timeMatches
    })
    if (existingOpt !== -1) {
      const prev = state.messages[existingOpt]
      const preservedImg = prev.imageDataUrl ?? item.imageDataUrl
      if (preservedImg && item.requestId) {
        state.localImagesByRequestId.set(item.requestId, preservedImg)
      }
      state.messages[existingOpt] = { ...item, ...(preservedImg ? { imageDataUrl: preservedImg } : {}) }
      if (key) state.seenIds.add(key)
      return true
    }
  }
  if (item.runId && item.kind === 'bot') {
    const existingRun = state.messages.findIndex(m => m.ephemeral && m.runId === item.runId)
    if (existingRun !== -1) {
      state.messages[existingRun] = item
      if (key) state.seenIds.add(key)
      return true
    }
  }
  if (key) state.seenIds.add(key)
  state.messages.push(item)
  return true
}

function removeEphemeralForRun(runId) {
  if (!runId) return
  state.messages = state.messages.filter(m => !(m.ephemeral && m.runId === runId))
}

async function syncChatMessages({ reset = false, scrollToBottom = false } = {}) {
  const botId = state.activeBotId
  if (!botId || state.syncingChat) return
  const epoch = state.chatEpoch
  state.syncingChat = true
  try {
    if (reset || !state.cursor) {
      const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/messages?limit=30`)
      if (state.activeBotId !== botId || state.chatEpoch !== epoch) return

      state.messages = []
      state.seenIds.clear()
      state.loadedOlderOnce = false
      const incoming = Array.isArray(data.items) ? data.items : []
      for (const item of incoming) appendOrReplaceMessage(item)

      state.cursor = data.cursor ?? null
      state.olderCursor = data.olderCursor ?? null
      state.hasOlder = Boolean(data.hasOlder && data.olderCursor)
      if (data.sessionId) state.activeSessionId = data.sessionId

      const bot = activeBot()
      if (bot) {
        bot.running = Boolean(data.running)
        if (data.cursor) {
          bot.cursor = data.cursor
          markBotSeen(bot.id, data.cursor)
        }
      }
      renderBotsPanel()
      updateChatHeader()
      renderChatMessages({ scrollToBottom: true })
      renderHistoryBar()
      requestAnimationFrame(() => {
        if (state.activeBotId === botId && state.chatEpoch === epoch) {
          els.chatScroll.scrollTop = els.chatScroll.scrollHeight
          state.chatReadyForAutoOlder = true
        }
      })
      return
    }

    let changed = false
    let latestRunning = null
    for (let page = 0; page < MAX_FORWARD_DRAIN_PAGES; page += 1) {
      const prevCursor = state.cursor
      if (!prevCursor) break
      const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/messages?after=${encodeURIComponent(prevCursor)}&limit=50`)
      if (state.activeBotId !== botId || state.chatEpoch !== epoch) return

      if (data.sessionChanged) {
        const dividerId = `divider:${data.sessionId || Date.now()}`
        if (!state.seenIds.has(dividerId)) {
          state.seenIds.add(dividerId)
          state.messages.push({
            id: dividerId,
            kind: 'divider',
            sessionId: data.sessionId ?? null,
            text: '已开启新对话段',
          })
          changed = true
        }
      }

      const incoming = Array.isArray(data.items) ? data.items : []
      for (const item of incoming) {
        if (item.kind === 'bot') {
          const dupIdx = state.messages.findIndex(m => m.ephemeral && m.kind === 'bot' && m.text === item.text)
          if (dupIdx !== -1) state.messages.splice(dupIdx, 1)
        }
        if (appendOrReplaceMessage(item)) changed = true
      }

      if (data.sessionId) state.activeSessionId = data.sessionId
      latestRunning = Boolean(data.running)
      if (data.cursor && data.cursor !== prevCursor) {
        state.cursor = data.cursor
      } else {
        break
      }
      if (!data.hasMore) break
    }

    const bot = activeBot()
    if (bot) {
      if (latestRunning !== null) bot.running = latestRunning
      if (state.cursor) {
        bot.cursor = state.cursor
        markBotSeen(bot.id, state.cursor)
      }
    }
    renderBotsPanel()
    updateChatHeader()
    if (changed) renderChatMessages({ scrollToBottom })
    renderHistoryBar()
  } catch (error) {
    if (error.status === 401) {
      handleUnauthorized(error.message)
    } else if (error.status === 404) {
      showToast('无权访问该 Bot')
      backToList()
    } else {
      showToast(error.message || '同步消息失败')
    }
  } finally {
    state.syncingChat = false
  }
}

async function loadOlderMessages(silentHops = 0) {
  const botId = state.activeBotId
  if (!botId || !state.hasOlder || !state.olderCursor || state.loadingOlder) return
  const epoch = state.chatEpoch
  const beforeCursor = state.olderCursor
  state.loadingOlder = true
  renderHistoryBar()
  let shouldHop = false
  try {
    const data = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/messages?before=${encodeURIComponent(beforeCursor)}&limit=30`)
    if (state.activeBotId !== botId || state.chatEpoch !== epoch) return

    const incoming = Array.isArray(data.items) ? data.items : []
    const toPrepend = []
    for (const item of incoming) {
      const key = buildMessageKey(item)
      if (key && state.seenIds.has(key)) continue
      if (key) state.seenIds.add(key)
      toPrepend.push(item)
    }

    const lastIncomingMsg = toPrepend.findLast(item => item.kind !== 'divider' && item.sessionId)
    const firstExistingMsg = state.messages.find(item => item.kind !== 'divider' && item.sessionId)
    if (lastIncomingMsg && firstExistingMsg && lastIncomingMsg.sessionId !== firstExistingMsg.sessionId) {
      const dividerId = `divider:${firstExistingMsg.sessionId}`
      if (!state.seenIds.has(dividerId)) {
        state.seenIds.add(dividerId)
        toPrepend.push({
          id: dividerId,
          kind: 'divider',
          sessionId: firstExistingMsg.sessionId,
          text: '已开启新对话段',
        })
      }
    }

    const nextOlder = data.olderCursor && data.olderCursor !== beforeCursor ? data.olderCursor : null
    state.olderCursor = nextOlder
    state.hasOlder = Boolean(data.hasOlder && nextOlder)
    state.loadedOlderOnce = true

    if (toPrepend.length > 0) {
      const scroll = els.chatScroll
      const prevScrollHeight = scroll.scrollHeight
      const prevScrollTop = scroll.scrollTop
      state.messages.unshift(...toPrepend)
      els.chatEmpty.hidden = true
      const frag = document.createDocumentFragment()
      for (const item of toPrepend) frag.append(renderMessageElement(item))
      els.chatMessages.prepend(frag)
      scroll.scrollTop = prevScrollTop + (scroll.scrollHeight - prevScrollHeight)
    } else if (state.hasOlder && silentHops < MAX_SILENT_OLDER_HOPS) {
      shouldHop = true
    }
  } catch (error) {
    if (error.status === 401) {
      handleUnauthorized(error.message)
      return
    }
    showToast(error.message || '加载历史消息失败')
  } finally {
    if (state.chatEpoch === epoch) {
      state.loadingOlder = false
      renderHistoryBar()
    }
  }
  if (shouldHop && state.activeBotId === botId && state.chatEpoch === epoch) {
    await loadOlderMessages(silentHops + 1)
  }
}

async function openChat(botId, { runId = null } = {}) {
  const bot = state.bots.find(b => b.id === botId)
  if (!bot) {
    showToast('未找到或无权访问该 Bot')
    return false
  }
  if (bot.hidden) {
    showToast('该 Bot 已隐藏，恢复显示后可打开')
    return false
  }
  stopPolling()
  stopRunTick()
  state.chatEpoch += 1
  state.activeBotId = bot.id
  state.activeSessionId = null
  state.cursor = null
  state.olderCursor = null
  state.hasOlder = false
  state.loadingOlder = false
  state.loadedOlderOnce = false
  state.chatReadyForAutoOlder = false
  state.messages = []
  state.seenIds.clear()
  state.activeRun = null
  clearPendingImage()
  if (bot.cursor) markBotSeen(bot.id, bot.cursor)

  updateUrlParams(bot.id, runId)
  syncWorkspaceLayout()
  renderBotsPanel()
  updateChatHeader()
  renderChatMessages({ scrollToBottom: true })
  renderHistoryBar()
  updateSendButton()

  await syncChatMessages({ reset: true, scrollToBottom: true })
  if (runId) {
    await attachRunFromDeepLink(runId)
  } else {
    const matched = state.activeRuns.find(r => r.botId === bot.id)
    if (matched) {
      state.activeRun = {
        runId: matched.runId,
        botId: matched.botId,
        status: matched.status,
        startedAt: Number.isFinite(matched.createdAt) ? matched.createdAt : Date.now(),
      }
      updateChatHeader()
      startPolling(matched.runId)
    }
  }
  return true
}

function resetActiveChatState() {
  stopPolling()
  stopRunTick()
  state.chatEpoch += 1
  state.activeBotId = null
  state.activeSessionId = null
  state.cursor = null
  state.olderCursor = null
  state.hasOlder = false
  state.loadingOlder = false
  state.loadedOlderOnce = false
  state.chatReadyForAutoOlder = false
  state.activeRun = null
  state.messages = []
  state.seenIds.clear()
  clearPendingImage()
  state.botSettings = null
  state.botMemory = null
  state.botSchedules = null
  state.detailEpoch += 1
  els.drawerDetail.hidden = true
  updateUrlParams(null, null)
  syncWorkspaceLayout()
}

function backToList() {
  resetActiveChatState()
  renderBotsPanel()
  void loadSync({ silent: true })
}

async function attachRunFromDeepLink(runId) {
  try {
    const data = await apiFetch(`/v1/runs/${encodeURIComponent(runId)}`)
    if (!state.activeBotId || data.botId !== state.activeBotId) return
    if (data.status === 'running' || data.status === 'queued') {
      state.activeRun = { runId: data.runId, botId: data.botId, status: data.status, startedAt: Date.now() }
      updateChatHeader()
      startPolling(data.runId)
    } else {
      handleTerminalRunResult(data)
      await syncChatMessages({ scrollToBottom: true })
      updateUrlParams(state.activeBotId, null)
    }
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else showToast(error.message || '未找到对应任务')
  }
}

function startPolling(runId) {
  stopPolling()
  state.pollTimer = setInterval(() => {
    if (document.hidden || !state.activeRun || state.activeRun.runId !== runId) return
    void pollRunOnce(runId)
  }, POLL_INTERVAL_MS)
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer)
    state.pollTimer = null
  }
}

function handleTerminalRunResult(data) {
  stopPolling()
  stopRunTick()
  if (state.activeRun?.runId === data.runId) state.activeRun = null
  state.activeRuns = state.activeRuns.filter(r => r.runId !== data.runId)
  const bot = activeBot()
  if (bot) bot.running = false
  updateUrlParams(state.activeBotId, null)
  renderBotsPanel()
  updateChatHeader()

  if (data.status === 'completed' && data.reply) {
    const alreadyExists = state.messages.some(m => m.kind === 'bot' && m.text === data.reply)
    if (!alreadyExists) {
      appendOrReplaceMessage({
        id: `run:${data.runId}`,
        runId: data.runId,
        kind: 'bot',
        text: data.reply,
        time: Date.now(),
        ephemeral: true,
      })
      renderChatMessages({ scrollToBottom: true })
    }
  } else if (data.status === 'failed') {
    appendOrReplaceMessage({
      id: `run:${data.runId}`,
      runId: data.runId,
      kind: 'bot',
      text: data.error || '任务执行失败',
      isError: true,
      time: Date.now(),
      ephemeral: true,
    })
    renderChatMessages({ scrollToBottom: true })
  } else if (data.status === 'stopped') {
    showToast('任务已停止')
  }
}

async function pollRunOnce(runId) {
  try {
    const data = await apiFetch(`/v1/runs/${encodeURIComponent(runId)}`)
    if (!state.activeRun || state.activeRun.runId !== runId) return
    if (data.status === 'completed' || data.status === 'failed' || data.status === 'stopped') {
      handleTerminalRunResult(data)
      await syncChatMessages({ scrollToBottom: true })
    }
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
  }
}

async function compressImageFile(file) {
  const bitmapUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('无法解析所选图片'))
      el.src = bitmapUrl
    })
    let width = img.naturalWidth || img.width
    let height = img.naturalHeight || img.height
    if (Math.max(width, height) > MAX_IMAGE_EDGE) {
      const scale = MAX_IMAGE_EDGE / Math.max(width, height)
      width = Math.max(1, Math.round(width * scale))
      height = Math.max(1, Math.round(height * scale))
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0, width, height)

    let quality = 0.86
    let dataUrl = canvas.toDataURL('image/jpeg', quality)
    let approxBytes = Math.ceil((dataUrl.split(',')[1]?.length ?? 0) * 0.75)
    while (approxBytes > MAX_IMAGE_BYTES && quality > 0.45) {
      quality -= 0.12
      dataUrl = canvas.toDataURL('image/jpeg', quality)
      approxBytes = Math.ceil((dataUrl.split(',')[1]?.length ?? 0) * 0.75)
    }
    if (approxBytes > MAX_IMAGE_BYTES) {
      throw new Error('图片压缩后仍超过 3.5 MB，请换一张更小的图片')
    }
    return { base64: dataUrl.split(',')[1], mime: 'image/jpeg', dataUrl, size: approxBytes, width, height }
  } finally {
    URL.revokeObjectURL(bitmapUrl)
  }
}

async function attachImageFile(file) {
  try {
    const compressed = await compressImageFile(file)
    state.pendingImage = compressed
    els.composerImagePreview.src = compressed.dataUrl
    els.composerImageMeta.textContent = `${compressed.width}×${compressed.height} · ${formatBytes(compressed.size)}`
    els.composerImageStrip.hidden = false
    updateSendButton()
  } catch (error) {
    clearPendingImage()
    showToast(error.message || '图片处理失败')
  }
}

function clearPendingImage() {
  state.pendingImage = null
  els.imageInput.value = ''
  els.composerImageStrip.hidden = true
  els.composerImagePreview.removeAttribute('src')
  els.composerImageMeta.textContent = ''
  updateSendButton()
}

function autoSizeComposer() {
  const ta = els.composerInput
  ta.style.height = 'auto'
  ta.style.height = `${Math.min(120, ta.scrollHeight)}px`
}

function updateSendButton() {
  const hasContent = els.composerInput.value.trim() !== '' || Boolean(state.pendingImage)
  const disabled = state.sending || !state.writable || !hasContent
  els.btnSend.disabled = disabled
  els.btnSendQueue.disabled = disabled
  els.btnSendSteer.disabled = disabled
}

async function sendCurrentMessage(mode = 'queue') {
  if (state.sending || !state.activeBotId) return
  const text = els.composerInput.value.trim()
  const img = state.pendingImage
  if (text === '' && !img) return

  const botId = state.activeBotId
  const sendMode = mode === 'steer' ? 'steer' : 'queue'
  const idempotencyKey = `web-${randomId()}`
  const tempId = `opt:${idempotencyKey}`

  state.sending = true
  els.composerInput.value = ''
  autoSizeComposer()
  clearPendingImage()
  updateSendButton()
  els.composerInput.focus()

  if (img?.dataUrl) state.localImagesByRequestId.set(tempId, img.dataUrl)

  state.messages.push({
    id: tempId,
    requestId: tempId,
    kind: 'user',
    text,
    imageDataUrl: img?.dataUrl ?? null,
    statusLabel: sendMode === 'steer' ? '插话发送中' : '发送中',
    time: Date.now(),
    optimistic: true,
  })
  renderChatMessages({ scrollToBottom: true })

  try {
    const payload = {
      text,
      mode: sendMode,
      waitMs: DEFAULT_WAIT_MS,
      ...(img ? { imageBase64: img.base64, imageMime: img.mime } : {}),
    }
    const res = await apiFetch(`/v1/bots/${encodeURIComponent(botId)}/turns`, {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
      body: payload,
    })

    const optIdx = state.messages.findIndex(m => m.id === tempId)
    if (optIdx !== -1) {
      state.messages[optIdx] = {
        ...state.messages[optIdx],
        statusLabel: res.status === 'running' ? (sendMode === 'steer' ? '已插话·后台运行' : '已转后台') : '',
      }
      renderChatMessages({ scrollToBottom: false })
    }

    if (res.status === 'completed' || res.status === 'failed' || res.status === 'stopped') {
      handleTerminalRunResult(res)
      await syncChatMessages({ scrollToBottom: true })
    } else {
      state.activeRun = { runId: res.runId, botId, status: res.status, startedAt: Date.now() }
      if (!state.activeRuns.some(r => r.runId === res.runId)) {
        state.activeRuns.push({ runId: res.runId, botId, botName: activeBot()?.name || '', status: res.status, createdAt: Date.now() })
      }
      updateUrlParams(botId, res.runId)
      const bot = activeBot()
      if (bot) bot.running = true
      renderBotsPanel()
      updateChatHeader()
      startPolling(res.runId)
    }
  } catch (error) {
    if (error.status === 401) {
      handleUnauthorized(error.message)
      return
    }
    const optIdx = state.messages.findIndex(m => m.id === tempId)
    if (optIdx !== -1) {
      state.messages[optIdx] = { ...state.messages[optIdx], statusLabel: '发送失败' }
      renderChatMessages({ scrollToBottom: false })
    }
    showToast(error.message || '发送失败')
  } finally {
    state.sending = false
    updateSendButton()
  }
}

async function cancelActiveRun() {
  const run = state.activeRun
  if (!run) return
  els.btnCancelRun.disabled = true
  try {
    const res = await apiFetch(`/v1/runs/${encodeURIComponent(run.runId)}/cancel`, { method: 'POST' })
    removeEphemeralForRun(run.runId)
    handleTerminalRunResult(res)
    await syncChatMessages({ scrollToBottom: false })
  } catch (error) {
    if (error.status === 401) handleUnauthorized(error.message)
    else showToast(error.message || '停止失败')
  } finally {
    els.btnCancelRun.disabled = false
  }
}

function bindEvents() {
  els.loginForm.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const raw = els.tokenInput.value.trim()
    if (!raw) return
    els.loginError.hidden = true
    els.loginSubmit.disabled = true
    state.token = raw
    try {
      const data = await apiFetch('/v1/sync')
      localStorage.setItem(TOKEN_KEY, raw)
      state.canCreateBot = data.canCreateBot === true
      state.isAdmin = data.isAdmin === true
      els.tokenInput.value = ''
      state.user = data.user
      state.writable = data.writable !== false
      state.revision = Number.isInteger(data.revision) ? data.revision : 0
      state.bots = Array.isArray(data.bots) ? data.bots : []
      state.activeRuns = Array.isArray(data.activeRuns) ? data.activeRuns : []
      seedBaselineCursors()
      renderBotsPanel()
      await routeAfterAuth()
    } catch (error) {
      state.token = ''
      els.loginError.textContent = error.status === 401 ? 'Token 无效或已失效，请检查后重试。' : (error.message || '连接失败')
      els.loginError.hidden = false
    } finally {
      els.loginSubmit.disabled = false
    }
  })

  const form = els.createBotForm
  form.addEventListener('reset', () => {
    form.hidden = true
    els.createBotButton.setAttribute('aria-expanded', 'false')
  })
  els.createBotButton.addEventListener('click', () => {
    if (state.creatingBot) return
    if (!form.hidden) return form.reset()
    form.hidden = false
    els.createBotButton.setAttribute('aria-expanded', 'true')
    form.elements.namedItem('name').focus()
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (state.creatingBot || !state.writable || !state.canCreateBot) return
    const body = Object.fromEntries(new FormData(form))
    if (!body.name.trim()) return showToast('请填写 Bot 名称')
    state.creatingBot = true
    for (const field of form.elements) field.disabled = true
    let created
    try {
      created = await apiFetch('/v1/bots', { method: 'POST', body })
      form.reset()
      state.botFilter = 'all'
      if (await loadSync({ silent: true })) await openChat(created.id)
    } catch (error) {
      if (error.status === 401) handleUnauthorized(error.message)
      else showToast(created ? 'Bot 已创建，请刷新列表查看。' : error.message || '创建失败')
    } finally {
      state.creatingBot = false
      for (const field of form.elements) field.disabled = false
      form.querySelector('[type=submit]').disabled = !state.writable
    }
  })

  els.btnFeishuLogin.addEventListener('click', () => {
    window.location.assign(buildFeishuStartUrl())
  })

  for (const btn of document.querySelectorAll('[data-nav-tab]')) {
    btn.addEventListener('click', () => {
      setNavTab(btn.dataset.navTab)
    })
  }

  for (const pill of els.botFilterPills.querySelectorAll('.filter-pill')) {
    pill.addEventListener('click', () => {
      state.botFilter = pill.dataset.botFilter || 'all'
      renderBotsPanel()
    })
  }

  els.btnCloseBotDialog.addEventListener('click', () => closeBotDialog())
  els.dialogBackdrop.addEventListener('click', (ev) => {
    if (ev.target === els.dialogBackdrop) closeBotDialog()
  })
  els.dialog.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return
    const focusables = Array.from(els.dialog.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )).filter(el => !el.hidden)
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (ev.shiftKey && (document.activeElement === first || !els.dialog.contains(document.activeElement))) {
      ev.preventDefault()
      last.focus()
    } else if (!ev.shiftKey && (document.activeElement === last || !els.dialog.contains(document.activeElement))) {
      ev.preventDefault()
      first.focus()
    }
  })
  els.contextMenu.addEventListener('contextmenu', (ev) => ev.preventDefault())
  els.contextMenu.addEventListener('keydown', (ev) => {
    const items = Array.from(els.contextMenu.querySelectorAll('.context-menu-item:not(:disabled)'))
    if (items.length === 0) return
    const index = items.indexOf(document.activeElement)
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      items[(index + 1 + items.length) % items.length].focus()
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      items[(index - 1 + items.length) % items.length].focus()
    } else if (ev.key === 'Home') {
      ev.preventDefault()
      items[0].focus()
    } else if (ev.key === 'End') {
      ev.preventDefault()
      items[items.length - 1].focus()
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      closeBotMenu()
    } else if (ev.key === 'Tab') {
      ev.preventDefault()
      closeBotMenu()
    }
  })
  document.addEventListener('pointerdown', (ev) => {
    if (els.contextMenu.hidden) return
    if (els.contextMenu.contains(ev.target)) return
    if (botMenuTrigger?.classList?.contains('bot-more-btn') && botMenuTrigger.contains(ev.target)) return
    closeBotMenu({ restoreFocus: false })
  }, true)
  window.addEventListener('resize', () => closeBotMenu({ restoreFocus: false }))
  window.addEventListener('scroll', () => closeBotMenu({ restoreFocus: false }), true)

  for (const btn of els.inboxSeg.querySelectorAll('button[data-inbox-filter]')) {
    btn.addEventListener('click', () => {
      state.inboxFilter = btn.dataset.inboxFilter || 'all'
      renderInbox()
    })
  }

  els.btnInboxRefresh.addEventListener('click', () => {
    void loadSync().then(() => renderInbox())
  })
  els.btnRefreshList.addEventListener('click', () => {
    void loadSync().then(() => {
      if (state.navTab === 'inbox') renderInbox()
      showToast('已同步最新状态')
    })
  })
  els.btnThemeQuick.addEventListener('click', toggleLightDark)

  els.btnDetailBack.addEventListener('click', () => {
    setDetailView('overview')
  })
  els.btnDetailSettings.addEventListener('click', () => {
    setDetailView('settings')
  })
  els.detailTabs.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('button[data-detail-tab]')
    if (!btn) return
    setDetailTab(btn.dataset.detailTab)
  })
  els.equipSkillSearch.addEventListener('input', () => {
    state.skillQuery = els.equipSkillSearch.value
    renderOverviewEquipment()
  })
  els.btnEquipSkillClear.addEventListener('click', () => {
    state.skillQuery = ''
    els.equipSkillSearch.value = ''
    renderOverviewEquipment()
    els.equipSkillSearch.focus()
  })
  els.btnEquipSkillsActive.addEventListener('click', () => {
    state.skillsActiveOnly = !state.skillsActiveOnly
    renderOverviewEquipment()
  })
  els.btnDshSkillsToggle.addEventListener('click', () => {
    state.dshSkillsOpen = !state.dshSkillsOpen
    renderOverviewEquipment()
  })
  els.btnEquipSkillsMore.addEventListener('click', () => {
    state.skillsExpanded = !state.skillsExpanded
    renderOverviewEquipment()
  })
  els.btnEquipToolsMore.addEventListener('click', () => {
    state.toolsExpanded = !state.toolsExpanded
    renderOverviewEquipment()
  })
  els.btnConflictToggle.addEventListener('click', () => {
    state.conflictOpen = !state.conflictOpen
    renderOverviewEquipment()
  })
  els.detailNameBtn.addEventListener('click', () => {
    if (!state.writable) return
    const b = state.botSettings?.bot ?? activeBot()
    if (!b) return
    state.cancellingRename = false
    state.detailRenaming = true
    els.detailNameInput.value = b.name || ''
    renderOverviewHero()
    els.detailNameInput.focus()
    els.detailNameInput.select()
  })
  els.detailNameInput.addEventListener('blur', () => { void commitInlineRename() })
  els.detailNameInput.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return
    if (ev.key === 'Enter') {
      ev.preventDefault()
      els.detailNameInput.blur()
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      state.cancellingRename = true
      state.detailRenaming = false
      renderOverviewHero()
    }
  })
  els.detailRoleInput.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return
    if (ev.key === 'Enter') {
      ev.preventDefault()
      els.detailRoleInput.blur()
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      els.detailRoleInput.value = state.botSettings?.bot?.role || ''
      els.detailRoleInput.blur()
    }
  })
  els.detailRoleInput.addEventListener('blur', () => {
    if (!state.writable) return
    const b = state.botSettings?.bot
    if (!b) return
    const nextRole = els.detailRoleInput.value.trim()
    if (nextRole !== (b.role || '')) void patchBotSettings({ role: nextRole })
  })

  const openAboutEditor = () => {
    if (!state.writable) return
    if (window.getSelection?.()?.toString()) return
    state.detailAboutEditing = true
    els.detailAboutInput.value = state.botSettings?.bot?.instructions || ''
    renderOverviewAbout()
    els.detailAboutInput.focus()
  }
  els.detailAboutText.addEventListener('click', openAboutEditor)
  els.detailAboutText.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      openAboutEditor()
    }
  })
  els.btnDetailAboutMore.addEventListener('click', () => {
    state.detailAboutOpen = !state.detailAboutOpen
    renderOverviewAbout()
  })
  els.btnDetailAboutCancel.addEventListener('click', () => {
    state.detailAboutEditing = false
    renderOverviewAbout()
  })
  els.btnDetailAboutSave.addEventListener('click', async () => {
    const b = state.botSettings?.bot
    if (!b || !state.writable) return
    const nextInstructions = els.detailAboutInput.value.trim()
    state.detailAboutEditing = false
    if (nextInstructions === (b.instructions || '')) {
      renderOverviewAbout()
      return
    }
    await patchBotSettings({ instructions: nextInstructions })
  })

  const handleModelChange = async (selectEl, effortRowEl, effortSelectEl) => {
    const b = state.botSettings?.bot
    if (!b || !state.writable) return
    const prevModel = b.model || ''
    const nextModel = selectEl.value || null
    populateEffortSelect(effortRowEl, effortSelectEl, state.botSettings, nextModel || '', '')
    if ((nextModel || null) === (b.model || null)) return
    await patchBotSettings(
      { model: nextModel, effort: null },
      { rollback: () => { selectEl.value = prevModel; renderAllDetailPanels() } },
    )
  }
  const handleEffortChange = async (selectEl) => {
    const b = state.botSettings?.bot
    if (!b || !state.writable) return
    const prevEffort = b.effort || ''
    const nextEffort = selectEl.value || null
    if ((nextEffort || null) === (b.effort || null)) return
    await patchBotSettings(
      { effort: nextEffort },
      { rollback: () => { selectEl.value = prevEffort } },
    )
  }
  els.equipModelSelect.addEventListener('change', () => {
    void handleModelChange(els.equipModelSelect, els.equipEffortRow, els.equipEffortSelect)
  })
  els.equipEffortSelect.addEventListener('change', () => {
    void handleEffortChange(els.equipEffortSelect)
  })
  els.btnSecurityToggle.addEventListener('click', () => {
    state.detailSecurityOpen = !state.detailSecurityOpen
    renderOverviewEquipment()
  })
  els.btnSettingsMemory.addEventListener('click', () => {
    setDetailView('overview')
    setDetailTab('memory')
  })
  els.btnSettingsSchedules.addEventListener('click', () => {
    setDetailView('overview')
    setDetailTab('memory')
  })
  els.btnSettingsNewPart.addEventListener('click', () => { void startBotNewPart() })

  els.btnToggleAvatarEditor.addEventListener('click', () => {
    const willOpen = els.avatarEditorPanel.hidden
    els.avatarEditorPanel.hidden = !willOpen
    els.btnToggleAvatarEditor.setAttribute('aria-expanded', String(willOpen))
    if (willOpen) renderAvatarEditor()
  })
  els.btnAvatarReset.addEventListener('click', () => {
    void patchBotSettings({ avatar: null, color: null })
  })
  els.btnBotNewPart.addEventListener('click', () => { void startBotNewPart() })
  els.botSetRole.addEventListener('input', () => {
    renderRolePresets(els.botSetRole.value.trim())
  })
  els.botSetModel.addEventListener('change', () => {
    void handleModelChange(els.botSetModel, els.botSetEffortRow, els.botSetEffort)
  })
  els.botSetEffort.addEventListener('change', () => {
    void handleEffortChange(els.botSetEffort)
  })
  els.btnSaveBotGeneral.addEventListener('click', () => { void saveBotGeneralSettings() })
  els.botTogglePinned.addEventListener('change', () => {
    const next = els.botTogglePinned.checked
    void patchBotSettings({ pinned: next }, { rollback: () => { els.botTogglePinned.checked = !next } })
  })
  els.btnBotMemAdd.addEventListener('click', () => {
    const text = els.botMemInput.value.trim()
    if (!text) {
      showToast('请输入记忆内容')
      return
    }
    void mutateMemory({ action: 'add', scope: els.botMemScope.value === 'team' ? 'team' : 'own', text })
  })
  els.btnToggleSchedForm.addEventListener('click', () => {
    els.botSchedForm.hidden = !els.botSchedForm.hidden
    updateSchedValueLabel()
  })
  els.schedKind.addEventListener('change', updateSchedValueLabel)
  els.btnSchedCreate.addEventListener('click', () => { void createBotSchedule() })

  for (const btn of els.themeModeSeg.querySelectorAll('button[data-theme-choice]')) {
    btn.addEventListener('click', () => {
      setThemeChoice(btn.dataset.themeChoice)
    })
  }

  for (const btn of els.feishuPrivacySeg.querySelectorAll('button[data-privacy-choice]')) {
    btn.addEventListener('click', () => {
      updateFeishuPreviewUI(btn.dataset.privacyChoice, els.feishuPushEnabled.checked)
    })
  }
  els.btnFeishuPushTest.addEventListener('click', () => { void saveFeishuPushConfig({ test: true }) })
  els.btnFeishuPushSave.addEventListener('click', () => { void saveFeishuPushConfig({ test: false }) })

  els.pushForm.addEventListener('submit', (ev) => {
    ev.preventDefault()
    void saveBarkPushConfig({ test: true })
  })
  els.btnSavePushOnly.addEventListener('click', () => { void saveBarkPushConfig({ test: false }) })

  els.btnLogout.addEventListener('click', async () => {
    if (state.authMode === 'feishu') {
      try {
        await apiFetch('/v1/auth/logout', { method: 'POST' })
      } catch { /* ignore logout error */ }
      window.history.replaceState(null, '', '/?logged_out=1')
      handleUnauthorized('已退出登录。')
      return
    }
    handleUnauthorized('已退出登录。')
  })

  els.btnBack.addEventListener('click', backToList)
  els.btnSyncChat.addEventListener('click', () => {
    void syncChatMessages({ scrollToBottom: false }).then(() => showToast('已同步最新消息'))
  })
  els.chatPill.addEventListener('click', openDetailDrawer)
  els.btnOpenDetail.addEventListener('click', openDetailDrawer)
  els.btnCloseDetail.addEventListener('click', () => { els.drawerDetail.hidden = true })
  els.drawerDetail.addEventListener('click', (ev) => {
    if (ev.target === els.drawerDetail) els.drawerDetail.hidden = true
  })
  els.detailPokeBtn.addEventListener('click', () => {
    const mark = els.detailAvatar.querySelector('.bt-mark-box')
    playPokeAnimation(mark)
  })
  els.chatEmptyPoke.addEventListener('click', () => {
    const mark = els.chatEmptyAvatar.querySelector('.bt-mark-box')
    playPokeAnimation(mark)
  })

  els.btnLoadOlder.addEventListener('click', () => { void loadOlderMessages() })
  els.chatScroll.addEventListener('scroll', () => {
    if (
      !els.viewChat.hidden
      && state.chatReadyForAutoOlder
      && state.hasOlder
      && !state.loadingOlder
      && !state.syncingChat
      && els.chatScroll.scrollHeight > els.chatScroll.clientHeight + 20
      && els.chatScroll.scrollTop <= 80
    ) {
      void loadOlderMessages()
    }
  }, { passive: true })

  els.btnPickImage.addEventListener('click', () => { els.imageInput.click() })
  els.imageInput.addEventListener('change', () => {
    const file = els.imageInput.files?.[0]
    if (file) void attachImageFile(file)
  })
  els.btnRemoveImage.addEventListener('click', clearPendingImage)

  els.composerInput.addEventListener('paste', (ev) => {
    const items = ev.clipboardData?.items
    if (!items) return
    for (const item of items) {
      if (item.type?.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) {
          ev.preventDefault()
          void attachImageFile(file)
          return
        }
      }
    }
  })

  els.composerInput.addEventListener('input', () => {
    autoSizeComposer()
    updateSendButton()
  })
  els.composerInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault()
      void sendCurrentMessage('queue')
    }
  })
  els.btnSend.addEventListener('click', () => { void sendCurrentMessage('queue') })
  els.btnSendQueue.addEventListener('click', () => { void sendCurrentMessage('queue') })
  els.btnSendSteer.addEventListener('click', () => { void sendCurrentMessage('steer') })
  els.btnCancelRun.addEventListener('click', () => { void cancelActiveRun() })

  els.chatMessages.addEventListener('click', async (ev) => {
    const copyBtn = ev.target.closest('.md-copy-btn')
    if (copyBtn) {
      const codeEl = copyBtn.closest('.md-code-wrap')?.querySelector('pre code')
      if (codeEl && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(codeEl.textContent || '')
          copyBtn.textContent = '已复制'
          setTimeout(() => { copyBtn.textContent = '复制' }, 1500)
        } catch {
          showToast('复制失败')
        }
      }
      return
    }
    const imgEl = ev.target.closest('.msg-image, .md-image')
    if (imgEl && imgEl.getAttribute('src')) {
      els.lightboxImg.src = imgEl.getAttribute('src')
      els.lightbox.hidden = false
    }
  })

  els.btnCloseLightbox.addEventListener('click', () => {
    els.lightbox.hidden = true
    els.lightboxImg.removeAttribute('src')
  })
  els.lightbox.addEventListener('click', (ev) => {
    if (ev.target === els.lightbox) {
      els.lightbox.hidden = true
      els.lightboxImg.removeAttribute('src')
    }
  })

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.isComposing) return
    if (!els.dialogBackdrop.hidden) {
      ev.preventDefault()
      closeBotDialog()
      return
    }
    if (!els.contextMenu.hidden) {
      ev.preventDefault()
      closeBotMenu()
      return
    }
    if (!els.lightbox.hidden) {
      els.lightbox.hidden = true
      els.lightboxImg.removeAttribute('src')
      return
    }
    if (els.drawerDetail.hidden) return
    if (state.detailRenaming) {
      state.cancellingRename = true
      state.detailRenaming = false
      renderOverviewHero()
      return
    }
    if (state.detailAboutEditing) {
      state.detailAboutEditing = false
      renderOverviewAbout()
      return
    }
    if (state.detailView !== 'overview') {
      setDetailView('overview')
      return
    }
    els.drawerDetail.hidden = true
  })

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.user) return
    if (state.activeBotId) {
      if (state.activeRun) void pollRunOnce(state.activeRun.runId)
      void syncChatMessages({ scrollToBottom: false })
    } else {
      void loadSync({ silent: true })
    }
  })

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (state.themeChoice === 'system') applyAppearance()
  })
}

async function routeAfterAuth() {
  showScreen('app')
  setNavTab('bots')
  if (state.authMode === 'feishu' || state.feishuEnabled) {
    void loadPushTarget()
  }
  const params = new URLSearchParams(window.location.search)
  const targetBot = params.get('bot')
  const targetRun = params.get('run')
  if (targetBot && state.bots.some(b => b.id === targetBot && b.hidden !== true)) {
    await openChat(targetBot, { runId: targetRun })
    return
  }
  const visibleBots = state.bots.filter(b => b.hidden !== true)
  if (isDesktopViewport() && visibleBots.length > 0) {
    const mainOrFirst = visibleBots.find(b => b.isMain) ?? visibleBots[0]
    await openChat(mainOrFirst.id)
    return
  }
  syncWorkspaceLayout()
}

async function bootstrap() {
  applyAppearance()
  buildPaletteSwatches()
  hydrateIcons()
  hydrateStaticMarks()
  bindEvents()

  const [authRes, kitRes] = await Promise.allSettled([
    apiFetch('/v1/auth/config'),
    apiFetch('/v1/ui-kit'),
  ])

  if (kitRes.status === 'fulfilled' && kitRes.value?.shapes) {
    state.uiKit = kitRes.value
    hydrateStaticMarks()
  }
  if (authRes.status === 'fulfilled' && authRes.value) {
    state.authMode = authRes.value.authMode === 'feishu' ? 'feishu' : 'token'
    state.feishuEnabled = Boolean(authRes.value.feishuEnabled)
    state.feishuAutoProvision = Boolean(authRes.value.feishuAutoProvision)
  }

  if (state.authMode === 'feishu') {
    state.token = ''
    localStorage.removeItem(TOKEN_KEY)
    els.loginForm.hidden = true
    els.feishuLoginPanel.hidden = false
    if (els.feishuLoginHint) {
      els.feishuLoginHint.textContent = state.feishuAutoProvision
        ? '飞书应用可见范围内成员可直接登录；点击后将跳转飞书完成身份校验。'
        : '仅限企业白名单飞书成员访问；点击后将跳转飞书完成身份校验。'
    }
    els.pushForm.hidden = true
    els.feishuPushCard.hidden = false

    const params = new URLSearchParams(window.location.search)
    const authError = params.get('auth_error')
    if (authError) {
      els.feishuLoginError.textContent = FEISHU_AUTH_ERRORS.get(authError) || '飞书登录失败，请重试。'
      els.feishuLoginError.hidden = false
      showScreen('login')
      return
    }
    if (params.get('logged_out') === '1') {
      els.feishuLoginError.textContent = ''
      els.feishuLoginError.hidden = true
      showScreen('login')
      return
    }
    const data = await loadSync({ silent: true }).catch(() => null)
    if (!data) {
      window.location.replace(buildFeishuStartUrl())
      return
    }
    await routeAfterAuth()
    return
  }

  els.feishuLoginPanel.hidden = true
  els.loginForm.hidden = false
  els.pushForm.hidden = false
  els.feishuPushCard.hidden = true

  if (!state.token) {
    showScreen('login')
    return
  }

  const data = await loadSync({ silent: true }).catch(() => null)
  if (!data) {
    if (!state.token) return
    showScreen('login')
    els.loginError.textContent = '无法连接中台，请稍后重试。'
    els.loginError.hidden = false
    return
  }
  await routeAfterAuth()
}

void bootstrap()
