// Lightweight, stateless DS-Bot-inspired mobile Web (PWA) client for the edge gateway.
// Zero third-party dependencies, zero inline scripts/styles, strict REST + forward cursor delta.
import { renderMarkdown } from '/markdown.js'

const TOKEN_KEY = 'dke_token_v1'
const THEME_KEY = 'dke_theme_v1'
const PUSH_DRAFT_KEY = 'dke_push_draft_v1'
const DEFAULT_WAIT_MS = 12_000
const POLL_INTERVAL_MS = 2_500
const MAX_FORWARD_DRAIN_PAGES = 10
const MAX_SILENT_OLDER_HOPS = 3
const MAX_IMAGE_EDGE = 1600
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024

const COLOR_CLASS_MAP = new Map([
  ['blue', 'av-0'],
  ['cobalt', 'av-0'],
  ['indigo', 'av-0'],
  ['sky', 'av-1'],
  ['cyan', 'av-1'],
  ['teal', 'av-2'],
  ['green', 'av-2'],
  ['emerald', 'av-2'],
  ['amber', 'av-3'],
  ['orange', 'av-3'],
  ['yellow', 'av-3'],
  ['red', 'av-4'],
  ['coral', 'av-4'],
  ['rose', 'av-4'],
  ['purple', 'av-5'],
  ['violet', 'av-5'],
  ['pink', 'av-6'],
  ['magenta', 'av-6'],
  ['slate', 'av-7'],
  ['gray', 'av-7'],
  ['grey', 'av-7'],
])

const SVG_NS = 'http://www.w3.org/2000/svg'
const ICONS = {
  back: [['path', { d: 'M15 18l-6-6 6-6', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
  refresh: [
    ['path', { d: 'M20 11a8 8 0 1 0 2.3 5.7', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', fill: 'none' }],
    ['path', { d: 'M20 4v7h-7', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4.2', stroke: 'currentColor', 'stroke-width': '2', fill: 'none' }],
    ['path', { d: 'M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', fill: 'none' }],
  ],
  moon: [['path', { d: 'M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linejoin': 'round', fill: 'none' }]],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3.2', stroke: 'currentColor', 'stroke-width': '2', fill: 'none' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z', stroke: 'currentColor', 'stroke-width': '1.6', fill: 'none' }],
  ],
  close: [['path', { d: 'M18 6L6 18M6 6l12 12', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', fill: 'none' }]],
  image: [
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '3', stroke: 'currentColor', 'stroke-width': '1.9', fill: 'none' }],
    ['circle', { cx: '8.5', cy: '10', r: '1.5', fill: 'currentColor' }],
    ['path', { d: 'M21 15l-4.5-4.5L9 18', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
  ],
  send: [['path', { d: 'M12 19V5M6 11l6-6 6 6', stroke: 'currentColor', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
  chevron: [['path', { d: 'M9 6l6 6-6 6', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }]],
}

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

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto?.getRandomValues?.(bytes)
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('') || `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function avatarClassFor(bot) {
  const colorKey = String(bot?.color ?? '').trim().toLowerCase()
  if (COLOR_CLASS_MAP.has(colorKey)) return COLOR_CLASS_MAP.get(colorKey)
  const str = String(bot?.id || bot?.name || '')
  let hash = 0
  for (let i = 0; i < str.length; i += 1) hash = (hash * 31 + str.charCodeAt(i)) >>> 0
  return `av-${hash % 8}`
}

function avatarGlyph(bot) {
  const name = String(bot?.name ?? 'B').trim()
  return name ? [...name][0].toUpperCase() : 'B'
}

function formatTime(ts) {
  if (!Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function setText(id, value) {
  const el = document.getElementById(id)
  if (el) el.textContent = value
}

// Application state
const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  user: null,
  writable: true,
  bots: [],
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
  pendingImage: null, // { base64, mime, dataUrl, size, width, height }
  sendMode: 'queue',
  sending: false,
  activeRun: null, // { runId, botId, status }
  pollTimer: null,
  toastTimer: null,
  syncingChat: false,
}

// Cache DOM elements
const els = {
  viewLogin: document.getElementById('view-login'),
  viewList: document.getElementById('view-list'),
  viewChat: document.getElementById('view-chat'),
  loginForm: document.getElementById('login-form'),
  tokenInput: document.getElementById('token-input'),
  loginError: document.getElementById('login-error'),
  loginSubmit: document.getElementById('login-submit'),
  listUserLabel: document.getElementById('list-user-label'),
  readonlyList: document.getElementById('readonly-banner-list'),
  readonlyChat: document.getElementById('readonly-banner-chat'),
  botList: document.getElementById('bot-list'),
  botListEmpty: document.getElementById('bot-list-empty'),
  chatAvatar: document.getElementById('chat-avatar'),
  chatBotName: document.getElementById('chat-bot-name'),
  chatBotStatus: document.getElementById('chat-bot-status'),
  chatRunningDot: document.getElementById('chat-running-dot'),
  chatScroll: document.getElementById('chat-scroll'),
  historyBar: document.getElementById('history-bar'),
  btnLoadOlder: document.getElementById('btn-load-older'),
  historyStatus: document.getElementById('history-status'),
  chatMessages: document.getElementById('chat-messages'),
  chatEmpty: document.getElementById('chat-empty'),
  chatEmptyAvatar: document.getElementById('chat-empty-avatar'),
  chatEmptyTitle: document.getElementById('chat-empty-title'),
  chatEmptyRole: document.getElementById('chat-empty-role'),
  runBar: document.getElementById('run-bar'),
  runBarText: document.getElementById('run-bar-text'),
  btnCancelRun: document.getElementById('btn-cancel-run'),
  composerImageStrip: document.getElementById('composer-image-strip'),
  composerImagePreview: document.getElementById('composer-image-preview'),
  composerImageMeta: document.getElementById('composer-image-meta'),
  btnRemoveImage: document.getElementById('btn-remove-image'),
  composerModeBar: document.getElementById('composer-mode-bar'),
  modeQueue: document.getElementById('mode-queue'),
  modeSteer: document.getElementById('mode-steer'),
  imageInput: document.getElementById('image-input'),
  btnPickImage: document.getElementById('btn-pick-image'),
  composerInput: document.getElementById('composer-input'),
  btnSend: document.getElementById('btn-send'),
  btnBack: document.getElementById('btn-back'),
  btnRefreshList: document.getElementById('btn-refresh-list'),
  btnSyncChat: document.getElementById('btn-sync-chat'),
  btnThemeList: document.getElementById('btn-theme-list'),
  btnThemeChat: document.getElementById('btn-theme-chat'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  sheetSettings: document.getElementById('sheet-settings'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  settingsUser: document.getElementById('settings-user'),
  settingsWritable: document.getElementById('settings-writable'),
  pushForm: document.getElementById('push-form'),
  pushUrl: document.getElementById('push-url'),
  pushPrivacy: document.getElementById('push-privacy'),
  pushTargetKind: document.getElementById('push-target-kind'),
  pushSecret: document.getElementById('push-secret'),
  btnSavePush: document.getElementById('btn-save-push'),
  btnSavePushOnly: document.getElementById('btn-save-push-only'),
  btnLogout: document.getElementById('btn-logout'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  btnCloseLightbox: document.getElementById('btn-close-lightbox'),
  toast: document.getElementById('toast'),
}

function hydrateIcons() {
  els.btnBack.replaceChildren(makeIcon('back'))
  els.btnRefreshList.replaceChildren(makeIcon('refresh'))
  els.btnSyncChat.replaceChildren(makeIcon('refresh'))
  els.btnOpenSettings.replaceChildren(makeIcon('settings'))
  els.btnCloseSettings.replaceChildren(makeIcon('close'))
  els.btnPickImage.replaceChildren(makeIcon('image'))
  els.btnSend.replaceChildren(makeIcon('send'))
  updateThemeIcons()
}

function effectiveTheme() {
  const explicit = document.documentElement.dataset.theme
  if (explicit === 'dark' || explicit === 'light') return explicit
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function updateThemeIcons() {
  const icon = effectiveTheme() === 'dark' ? 'sun' : 'moon'
  els.btnThemeList.replaceChildren(makeIcon(icon))
  els.btnThemeChat.replaceChildren(makeIcon(icon))
}

function applySavedTheme() {
  const saved = localStorage.getItem(THEME_KEY)
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved
  } else {
    delete document.documentElement.dataset.theme
  }
  updateThemeIcons()
}

function toggleTheme() {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = next
  localStorage.setItem(THEME_KEY, next)
  updateThemeIcons()
}

function showToast(text, durationMs = 2400) {
  els.toast.textContent = text
  els.toast.hidden = false
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true
  }, durationMs)
}

function showView(name) {
  els.viewLogin.hidden = name !== 'login'
  els.viewList.hidden = name !== 'list'
  els.viewChat.hidden = name !== 'chat'
}

function updateUrlParams(botId, runId) {
  const url = new URL(window.location.href)
  if (botId) url.searchParams.set('bot', botId)
  else url.searchParams.delete('bot')
  if (runId) url.searchParams.set('run', runId)
  else url.searchParams.delete('run')
  window.history.replaceState(null, '', url.pathname + url.search)
}

function handleUnauthorized(message = 'Token 已失效或被吊销，请重新登录。') {
  stopPolling()
  state.chatEpoch += 1
  state.token = ''
  state.user = null
  state.bots = []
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
  els.sheetSettings.hidden = true
  els.loginError.textContent = message
  els.loginError.hidden = false
  showView('login')
}

async function apiFetch(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const finalHeaders = {
    ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...headers,
  }
  const res = await fetch(path, {
    method,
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

function renderWritableState() {
  const readOnly = !state.writable
  els.readonlyList.hidden = !readOnly
  els.readonlyChat.hidden = !readOnly
  els.settingsWritable.textContent = readOnly ? '只读' : '正常可写'
}

function renderBotList() {
  setText('list-user-label', state.user ? `${state.user.name} · ${state.bots.length} 个 Bot` : '')
  els.settingsUser.textContent = state.user ? `${state.user.name} (${state.user.id})` : '—'
  renderWritableState()

  els.botList.replaceChildren()
  if (state.bots.length === 0) {
    els.botListEmpty.hidden = false
    return
  }
  els.botListEmpty.hidden = true

  for (const bot of state.bots) {
    const card = document.createElement('button')
    card.type = 'button'
    card.className = 'bot-card'
    card.setAttribute('role', 'listitem')

    const avatarWrap = document.createElement('span')
    avatarWrap.className = 'bot-card-avatar-wrap'
    const avatar = document.createElement('span')
    avatar.className = `avatar avatar-md ${avatarClassFor(bot)}`
    avatar.textContent = avatarGlyph(bot)
    avatarWrap.append(avatar)
    if (bot.running) {
      const badge = document.createElement('span')
      badge.className = 'bot-card-badge'
      badge.title = '运行中'
      avatarWrap.append(badge)
    }

    const body = document.createElement('span')
    body.className = 'bot-card-body'
    const top = document.createElement('span')
    top.className = 'bot-card-top'
    const nameEl = document.createElement('span')
    nameEl.className = 'bot-card-name'
    nameEl.textContent = bot.name
    top.append(nameEl)
    if (bot.role) {
      const roleEl = document.createElement('span')
      roleEl.className = 'bot-role-tag'
      roleEl.textContent = bot.role
      top.append(roleEl)
    }

    const previewEl = document.createElement('span')
    previewEl.className = `bot-card-preview${bot.running ? ' is-running' : ''}`
    previewEl.textContent = bot.running
      ? '正在执行任务…'
      : (bot.lastPreview || '点击开始对话')

    body.append(top, previewEl)

    const chev = document.createElement('span')
    chev.className = 'bot-card-chevron'
    chev.append(makeIcon('chevron'))

    card.append(avatarWrap, body, chev)
    card.addEventListener('click', () => { void openChat(bot.id) })
    els.botList.append(card)
  }
}

async function loadSync({ silent = false } = {}) {
  try {
    const data = await apiFetch('/v1/sync')
    state.user = data.user
    state.writable = data.writable !== false
    state.bots = Array.isArray(data.bots) ? data.bots : []
    renderBotList()
    if (state.activeBotId) updateChatHeader()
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

function activeBot() {
  return state.bots.find(b => b.id === state.activeBotId) ?? null
}

function updateChatHeader() {
  const bot = activeBot()
  if (!bot) return
  const cls = avatarClassFor(bot)
  els.chatAvatar.className = `avatar avatar-sm ${cls}`
  els.chatAvatar.textContent = avatarGlyph(bot)
  els.chatEmptyAvatar.className = `avatar avatar-lg ${cls}`
  els.chatEmptyAvatar.textContent = avatarGlyph(bot)
  els.chatBotName.textContent = bot.name
  els.chatEmptyTitle.textContent = bot.name
  els.chatEmptyRole.textContent = bot.role || '无状态短连接 · 切走后台不丢回复'

  const isRunning = Boolean(state.activeRun && state.activeRun.botId === bot.id) || bot.running
  els.chatRunningDot.hidden = !isRunning
  els.chatBotStatus.textContent = isRunning ? '执行中…' : (bot.role || '就绪')
  els.runBar.hidden = !(state.activeRun && state.activeRun.botId === bot.id)
  els.composerModeBar.hidden = !isRunning
  if (!isRunning) {
    state.sendMode = 'queue'
    syncModeButtons()
  }
  renderWritableState()
}

function syncModeButtons() {
  els.modeQueue.classList.toggle('is-active', state.sendMode === 'queue')
  els.modeSteer.classList.toggle('is-active', state.sendMode === 'steer')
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
      for (const item of incoming) {
        appendOrReplaceMessage(item)
      }

      state.cursor = data.cursor ?? null
      state.olderCursor = data.olderCursor ?? null
      state.hasOlder = Boolean(data.hasOlder && data.olderCursor)
      if (data.sessionId) state.activeSessionId = data.sessionId

      const bot = activeBot()
      if (bot) bot.running = Boolean(data.running)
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
          // Drop matching ephemeral assistant bubbles once canonical history arrives.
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
    if (bot && latestRunning !== null) bot.running = latestRunning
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
    if (
      lastIncomingMsg
      && firstExistingMsg
      && lastIncomingMsg.sessionId !== firstExistingMsg.sessionId
    ) {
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
      const delta = scroll.scrollHeight - prevScrollHeight
      scroll.scrollTop = prevScrollTop + delta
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
  stopPolling()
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
  updateUrlParams(bot.id, runId)
  updateChatHeader()
  renderChatMessages({ scrollToBottom: true })
  renderHistoryBar()
  showView('chat')
  updateSendButton()

  await syncChatMessages({ reset: true, scrollToBottom: true })
  if (runId) {
    await attachRunFromDeepLink(runId)
  }
  return true
}

function backToList() {
  stopPolling()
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
  updateUrlParams(null, null)
  showView('list')
  void loadSync({ silent: true })
}

async function attachRunFromDeepLink(runId) {
  try {
    const data = await apiFetch(`/v1/runs/${encodeURIComponent(runId)}`)
    if (!state.activeBotId || data.botId !== state.activeBotId) return
    if (data.status === 'running' || data.status === 'queued') {
      state.activeRun = { runId: data.runId, botId: data.botId, status: data.status }
      els.runBarText.textContent = '后台任务执行中，完成后会自动刷新'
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
  if (state.activeRun?.runId === data.runId) {
    state.activeRun = null
  }
  const bot = activeBot()
  if (bot) bot.running = false
  updateUrlParams(state.activeBotId, null)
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
    const base64 = dataUrl.split(',')[1]
    return { base64, mime: 'image/jpeg', dataUrl, size: approxBytes, width, height }
  } finally {
    URL.revokeObjectURL(bitmapUrl)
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
  els.btnSend.disabled = state.sending || !state.writable || !hasContent
}

async function sendCurrentMessage() {
  if (state.sending || !state.activeBotId) return
  const text = els.composerInput.value.trim()
  const img = state.pendingImage
  if (text === '' && !img) return

  const botId = state.activeBotId
  const mode = state.sendMode
  const idempotencyKey = `web-${randomId()}`
  const tempId = `opt:${idempotencyKey}`

  state.sending = true
  els.composerInput.value = ''
  autoSizeComposer()
  clearPendingImage()
  updateSendButton()

  if (img?.dataUrl) {
    state.localImagesByRequestId.set(tempId, img.dataUrl)
  }

  state.messages.push({
    id: tempId,
    requestId: tempId,
    kind: 'user',
    text,
    imageDataUrl: img?.dataUrl ?? null,
    statusLabel: mode === 'steer' ? '插话发送中' : '发送中',
    time: Date.now(),
    optimistic: true,
  })
  renderChatMessages({ scrollToBottom: true })

  try {
    const payload = {
      text,
      mode,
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
        statusLabel: res.status === 'running' ? '已转后台' : '',
      }
      renderChatMessages({ scrollToBottom: false })
    }

    if (res.status === 'completed' || res.status === 'failed' || res.status === 'stopped') {
      handleTerminalRunResult(res)
      await syncChatMessages({ scrollToBottom: true })
    } else {
      state.activeRun = { runId: res.runId, botId, status: res.status }
      els.runBarText.textContent = res.message || '后台执行中，完成后会自动推送提醒'
      updateUrlParams(botId, res.runId)
      const bot = activeBot()
      if (bot) bot.running = true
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

function loadPushDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(PUSH_DRAFT_KEY) || '{}')
    if (draft.url) els.pushUrl.value = draft.url
    if (draft.privacyMode === 'minimal' || draft.privacyMode === 'preview') els.pushPrivacy.value = draft.privacyMode
    if (draft.targetKind === 'shortcut' || draft.targetKind === 'web') els.pushTargetKind.value = draft.targetKind
  } catch { /* ignore malformed draft */ }
}

async function savePushConfig({ test }) {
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
      els.tokenInput.value = ''
      state.user = data.user
      state.writable = data.writable !== false
      state.bots = Array.isArray(data.bots) ? data.bots : []
      renderBotList()
      await routeAfterAuth()
    } catch (error) {
      state.token = ''
      els.loginError.textContent = error.status === 401 ? 'Token 无效或已失效，请检查后重试。' : (error.message || '连接失败')
      els.loginError.hidden = false
    } finally {
      els.loginSubmit.disabled = false
    }
  })

  els.btnBack.addEventListener('click', backToList)
  els.btnRefreshList.addEventListener('click', () => { void loadSync() })
  els.btnSyncChat.addEventListener('click', () => { void syncChatMessages({ scrollToBottom: false }) })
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
  els.btnThemeList.addEventListener('click', toggleTheme)
  els.btnThemeChat.addEventListener('click', toggleTheme)

  els.btnOpenSettings.addEventListener('click', () => {
    loadPushDraft()
    els.sheetSettings.hidden = false
  })
  els.btnCloseSettings.addEventListener('click', () => { els.sheetSettings.hidden = true })
  els.sheetSettings.addEventListener('click', (ev) => {
    if (ev.target === els.sheetSettings) els.sheetSettings.hidden = true
  })

  els.pushForm.addEventListener('submit', (ev) => {
    ev.preventDefault()
    void savePushConfig({ test: true })
  })
  els.btnSavePushOnly.addEventListener('click', () => { void savePushConfig({ test: false }) })
  els.btnLogout.addEventListener('click', () => { handleUnauthorized('已退出登录。') })

  els.btnPickImage.addEventListener('click', () => { els.imageInput.click() })
  els.imageInput.addEventListener('change', async () => {
    const file = els.imageInput.files?.[0]
    if (!file) return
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
  })
  els.btnRemoveImage.addEventListener('click', clearPendingImage)

  els.modeQueue.addEventListener('click', () => {
    state.sendMode = 'queue'
    syncModeButtons()
  })
  els.modeSteer.addEventListener('click', () => {
    state.sendMode = 'steer'
    syncModeButtons()
  })

  els.composerInput.addEventListener('input', () => {
    autoSizeComposer()
    updateSendButton()
  })
  els.composerInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault()
      void sendCurrentMessage()
    }
  })
  els.btnSend.addEventListener('click', () => { void sendCurrentMessage() })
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

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return
    if (!state.token || !state.user) return
    if (state.activeBotId) {
      if (state.activeRun) void pollRunOnce(state.activeRun.runId)
      void syncChatMessages({ scrollToBottom: false })
    } else {
      void loadSync({ silent: true })
    }
  })

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', updateThemeIcons)
}

async function routeAfterAuth() {
  const params = new URLSearchParams(window.location.search)
  const targetBot = params.get('bot')
  const targetRun = params.get('run')
  if (targetBot && state.bots.some(b => b.id === targetBot)) {
    await openChat(targetBot, { runId: targetRun })
  } else {
    showView('list')
  }
}

async function bootstrap() {
  applySavedTheme()
  hydrateIcons()
  bindEvents()

  if (!state.token) {
    showView('login')
    return
  }

  const data = await loadSync({ silent: true }).catch(() => null)
  if (!data) {
    if (!state.token) return
    showView('login')
    els.loginError.textContent = '无法连接中台，请稍后重试。'
    els.loginError.hidden = false
    return
  }
  await routeAfterAuth()
}

void bootstrap()
