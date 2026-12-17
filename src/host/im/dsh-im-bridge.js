// Routing bridge between dk-dsh-bots IM workflows and @deepseek-ai/dsh-im without hosted sessions.
// Loaded dynamically when `ctx.im` exists; leaves legacy `im/platforms/*` fallback intact otherwise.
import { isPrivateBot, resolveSession } from '../bot-identity.js'
import { threadCurrentOfPart } from '../threads.js'
import { imPlatform } from '../../shared/im-platforms.js'
import { imViewChoices } from './view-choices.js'
import { validateViewAnswer } from '../../deep-view/core.js'
import { serviceOf } from '../services.js'

export const BRIDGE_OWNER = 'dk-dsh-bots'
export const DSH_IM_TOOLS = Object.freeze([
  'im_read',
  'im_history',
  'im_members',
  'im_send',
  'im_reply',
  'im_send_file',
  'im_read_image',
  'im_read_file',
])

const SATORI_ONLINE = 1
const SATORI_CONNECT = 2
const SATORI_RECONNECT = 4

const ALLOWED_SEND_OPTION_KEYS = [
  'operationId',
  'quote',
  'thread',
  'referrer',
  'idempotencyKey',
  'silent',
  'strict',
  'signal',
  'mode',
  'throttleMs',
  'timeoutMs',
]

/** Strip `options.session` so `dsh-im` never checks hosted-session grants/attribution for Bot sends. */
export const withoutSessionOption = (options = {}) => {
  const clean = {}
  if (options === null || typeof options !== 'object') return clean
  for (const key of ALLOWED_SEND_OPTION_KEYS) {
    if (options[key] !== undefined) clean[key] = options[key]
  }
  return clean
}

const sourceIdOf = connId => `${BRIDGE_OWNER}:${connId}`

const connIdFromSourceId = (sourceId) => {
  if (typeof sourceId !== 'string') return undefined
  const prefix = `${BRIDGE_OWNER}:`
  return sourceId.startsWith(prefix) ? sourceId.slice(prefix.length) : undefined
}

const chatKindFromRef = ref => (ref?.type === 'direct' ? 'direct' : 'group')

const compatiblePlatform = (connPlatform, botPlatform) => {
  if (typeof connPlatform !== 'string' || typeof botPlatform !== 'string') return false
  if (connPlatform === botPlatform) return true
  if (connPlatform === 'feishu' && (botPlatform === 'lark' || botPlatform === 'feishu')) return true
  return false
}

/** Candidate Satori bot ids corresponding to a dk-dsh-bots connection configuration. */
export const resolveSatoriBotIds = (conn, imAdapters) => {
  if (conn === undefined || conn === null) return []
  const ids = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed !== '' && !ids.includes(trimmed)) ids.push(trimmed)
  }
  add(conn.satoriId)
  add(conn.dshBotId)
  add(conn.imBotId)
  const platform = conn.platform
  const appId = conn.settings?.appId ?? conn.account?.appId
  const accountId = conn.account?.id
  const descriptor = typeof platform === 'string' && platform !== ''
    ? (imAdapters?.getPlatformDescriptor?.(platform) ?? imAdapters?.descriptors?.[platform])
    : undefined
  if (typeof descriptor?.satoriId === 'function') {
    const rawKey = conn.settings?.clientId ?? conn.settings?.botId ?? appId ?? accountId
    if (typeof rawKey === 'string' && rawKey.trim() !== '') {
      const trimmed = rawKey.trim()
      add(trimmed.includes(':') ? trimmed : descriptor.satoriId(trimmed))
    }
  }
  if (platform === 'feishu') {
    if (typeof appId === 'string' && appId.trim() !== '') {
      add(`lark:${appId.trim()}`)
      add(`feishu:${appId.trim()}`)
    }
    if (typeof accountId === 'string' && accountId.trim() !== '') {
      add(accountId.includes(':') ? accountId : `lark:${accountId.trim()}`)
    }
  } else if (platform === 'qq') {
    if (typeof appId === 'string' && appId.trim() !== '') add(`qq:${appId.trim()}`)
    if (typeof accountId === 'string' && accountId.trim() !== '') {
      add(accountId.includes(':') ? accountId : `qq:${accountId.trim()}`)
    }
  } else if (typeof platform === 'string' && platform !== '') {
    const key = conn.settings?.clientId ?? conn.settings?.botId ?? appId ?? accountId
    if (typeof key === 'string' && key.trim() !== '') {
      add(key.includes(':') ? key : `${platform}:${key.trim()}`)
    }
  }
  return ids
}

const findMountedBot = (conn, mountedBots = [], imAdapters) => {
  if (conn === undefined || !Array.isArray(mountedBots) || mountedBots.length === 0) return undefined
  const candidates = resolveSatoriBotIds(conn, imAdapters)
  for (const id of candidates) {
    const byId = mountedBots.find(bot => bot?.id === id)
    if (byId !== undefined) return byId
  }
  const accountId = conn.account?.id
  const appId = conn.settings?.appId ?? conn.settings?.clientId ?? conn.settings?.botId
  return mountedBots.find((bot) => {
    if (!compatiblePlatform(conn.platform, bot?.platform)) return false
    if (typeof accountId === 'string' && accountId !== '' && bot.selfId === accountId) return true
    if (typeof appId === 'string' && appId !== '' && typeof bot.id === 'string' && bot.id.endsWith(`:${appId}`)) return true
    return false
  })
}

/** Pick the canonical Satori bot id for `sources.provide`, or `undefined` if not dsh-im backed yet. */
export const primarySatoriBotId = (conn, mountedBots = [], imAdapters) => {
  if (conn === undefined || conn === null) return undefined
  const mounted = findMountedBot(conn, mountedBots, imAdapters)
  if (mounted?.id) return mounted.id
  if (typeof conn.satoriId === 'string' && conn.satoriId.trim() !== '') return conn.satoriId.trim()
  if (typeof conn.dshBotId === 'string' && conn.dshBotId.trim() !== '') return conn.dshBotId.trim()
  if (typeof conn.imBotId === 'string' && conn.imBotId.trim() !== '') return conn.imBotId.trim()
  if (conn.platform === 'feishu' || conn.platform === 'qq' || conn.dshIm === true || conn.transport === 'dsh-im') {
    return resolveSatoriBotIds(conn, imAdapters)[0]
  }
  return undefined
}

/**
 * Resolve a Bot or group target to its current active part session using `threadCurrentOfPart`
 * and `resolveSession`, so part rollovers route cleanly without hosted `ctx.im.sessions`.
 */
export const resolveDshImTargetSession = (rt, target, priorSessionId) => {
  if (target === undefined || target === null) return undefined
  if (target.botId !== undefined) {
    const bot = rt.botOf?.(target.botId)
    if (bot === undefined) return undefined
    let activeSessionId
    if (typeof priorSessionId === 'string' && priorSessionId !== '') {
      activeSessionId = threadCurrentOfPart(bot, priorSessionId)
    }
    if (activeSessionId === undefined) {
      activeSessionId = rt.chatOf?.(target.botId) ?? threadCurrentOfPart(bot, bot.sessionId) ?? bot.sessionId
    }
    const sessionInfo = activeSessionId !== undefined ? resolveSession(rt, activeSessionId) : undefined
    return {
      kind: 'bot',
      sendTargetId: target.botId,
      activeSessionId,
      uploadSessionId: activeSessionId ?? target.botId,
      sessionInfo,
    }
  }
  if (target.roomId !== undefined) {
    const room = rt.roomOf?.(target.roomId)
    if (room === undefined) return undefined
    const activeSessionId = rt.sessionOfRoom?.(room) ?? room.sessionId ?? target.roomId
    const sessionInfo = resolveSession(rt, activeSessionId)
    return {
      kind: 'room',
      sendTargetId: target.roomId,
      activeSessionId,
      uploadSessionId: activeSessionId,
      sessionInfo,
    }
  }
  return undefined
}

/**
 * Enforce private Bot outbound blocking and privacy-approval suppression rules before
 * calling `ctx.im.send` or `ctx.im.stream`.
 */
export const isPrivateOutboundBlocked = (rt, check = {}) => {
  if (check === null || typeof check !== 'object') return { blocked: true, reason: 'invalid-check' }
  const entryId = check.entry?.id
  const privacy = check.privacy === true
    || check.entry?.privacy === true
    || (typeof entryId === 'string' && entryId !== '' && rt.isPrivacyApproval?.(entryId) === true)
    || (typeof check.cardKey === 'string' && check.cardKey.startsWith('p:'))
  if (privacy) {
    return { blocked: true, reason: 'privacy-approval', allowNoticeOnly: true }
  }
  const { sessionId } = check
  const origin = typeof check.getOrigin === 'function' ? check.getOrigin() : check.origin
  if (sessionId !== undefined && check.mixed?.has?.(sessionId)) {
    return { blocked: true, reason: 'mixed-turn' }
  }
  if (sessionId !== undefined && check.nonImTurn?.has?.(sessionId)) {
    return { blocked: true, reason: 'non-im-turn' }
  }
  if (origin === undefined) {
    return { blocked: true, reason: check.withheldReason ?? 'missing-im-origin' }
  }
  if (origin.conn?.enabled === false) {
    return { blocked: true, reason: 'connection-disabled' }
  }
  if (origin.senderId !== undefined && !(origin.conn?.paired ?? []).some(peer => peer.id === origin.senderId)) {
    return { blocked: true, reason: 'unpaired-sender' }
  }
  const sessionInfo = sessionId !== undefined ? resolveSession(rt, sessionId) : undefined
  const effectiveBotId = check.botId ?? sessionInfo?.botId
  const bot = effectiveBotId !== undefined ? rt.botOf?.(effectiveBotId) : undefined
  const isPrivate = Boolean(sessionInfo?.isPrivate || (bot !== undefined && isPrivateBot(bot)))
  if (typeof origin.binding !== 'string' || origin.binding === '') {
    return { blocked: true, reason: 'missing-binding' }
  }
  if (origin.binding.startsWith('bot:')) {
    const boundBotId = origin.binding.slice(4)
    if (effectiveBotId !== undefined && boundBotId !== effectiveBotId) {
      return { blocked: true, reason: isPrivate ? 'private-cross-bot-blocked' : 'binding-mismatch' }
    }
    if (isPrivate && sessionInfo?.kind === 'relay') {
      return { blocked: true, reason: 'private-cross-room-blocked' }
    }
  } else if (origin.binding.startsWith('room:')) {
    const boundRoomId = origin.binding.slice(5)
    const effectiveRoomId = check.roomId ?? sessionInfo?.roomId
    if (effectiveRoomId !== undefined && boundRoomId !== effectiveRoomId) {
      return { blocked: true, reason: isPrivate ? 'private-cross-room-blocked' : 'binding-mismatch' }
    }
  }
  if (isPrivate && sessionInfo?.kind === 'task' && check.taskApproved !== true) {
    return { blocked: true, reason: 'private-task-blocked' }
  }
  return { blocked: false }
}

const satoriText = content => ({ type: 'text', attrs: { content: String(content ?? '') }, children: [] })
const satoriMarkdown = content => ({ type: 'markdown', attrs: { content: String(content ?? '') }, children: [] })

const satoriDataUrl = (mediaType, data) => {
  if (typeof data === 'string') {
    return data.startsWith('data:') ? data : `data:${mediaType};base64,${data}`
  }
  return `data:${mediaType};base64,${Buffer.from(data).toString('base64')}`
}

const decodeDataUri = (rawUrl) => {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('data:')) return undefined
  const comma = rawUrl.indexOf(',')
  if (comma === -1) return undefined
  const header = rawUrl.slice(5, comma)
  const payload = rawUrl.slice(comma + 1)
  const isBase64 = header.toLowerCase().endsWith(';base64')
  const mediaType = (isBase64 ? header.slice(0, -7) : header) || 'application/octet-stream'
  const buffer = isBase64
    ? Buffer.from(payload, 'base64')
    : Buffer.from(decodeURIComponent(payload), 'utf8')
  return { mediaType, data: buffer }
}

/** Build structural Satori elements (`@deepseek-ai/satori-element` compatible) without importing the package. */
export const buildCardElements = ({ body, buttons, selects, checkboxes, useMarkdown = false } = {}) => {
  const elements = []
  if (typeof body === 'string' && body !== '') {
    elements.push(useMarkdown ? satoriMarkdown(body) : satoriText(body))
  }
  if (Array.isArray(selects)) {
    for (const sel of selects) {
      elements.push({
        type: 'select',
        attrs: {
          id: sel.id,
          ...(sel.name ? { name: sel.name } : {}),
          ...(sel.placeholder ? { placeholder: sel.placeholder } : {}),
          ...(sel.multiple ? { multiple: true } : {}),
          ...(sel.data !== undefined ? { data: sel.data } : {}),
        },
        children: (sel.options ?? []).map(opt => ({
          type: 'option',
          attrs: { value: String(opt.value) },
          children: [satoriText(opt.label)],
        })),
      })
    }
  }
  if (Array.isArray(checkboxes)) {
    for (const box of checkboxes) {
      elements.push({
        type: 'input',
        attrs: {
          type: 'checkbox',
          id: box.id,
          ...(box.name ? { name: box.name } : {}),
          ...(box.label ? { label: box.label } : {}),
          ...(box.checked !== undefined ? { value: String(Boolean(box.checked)) } : {}),
          ...(box.data !== undefined ? { data: box.data } : {}),
        },
        children: [],
      })
    }
  }
  if (Array.isArray(buttons) && buttons.length > 0) {
    elements.push({
      type: 'button-group',
      attrs: {},
      children: buttons.map(button => ({
        type: 'button',
        attrs: {
          type: 'action',
          id: String(button.id ?? button.data),
          data: button.data,
        },
        children: [satoriText(button.label)],
      })),
    })
  }
  return elements
}

const collectViewControls = (viewObj) => {
  const selects = []
  const checkboxes = []
  const actions = []
  if (viewObj?.view === undefined) return { selects, checkboxes, actions }
  const viewId = viewObj.id
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if ((node.type === 'stack' || node.type === 'row' || node.type === 'tabs') && Array.isArray(node.children)) {
      for (const child of node.children) visit(child)
      return
    }
    if (node.type === 'choice' || (node.type === 'options' && node.multi === true)) {
      selects.push({
        id: `vf:${viewId}:${node.id}`,
        name: node.id,
        multiple: node.multi === true,
        options: (node.options ?? []).map(opt => ({
          value: String(opt.value ?? opt.label),
          label: String(opt.label ?? opt.value),
        })),
      })
    } else if (node.type === 'toggle') {
      checkboxes.push({
        id: `vc:${viewId}:${node.id}`,
        name: node.id,
        label: node.label,
        checked: Boolean(node.value),
      })
    } else if (node.type === 'form') {
      actions.push({ id: node.id, label: node.submitLabel ?? 'Submit', cancelLabel: node.cancelLabel })
      for (const field of node.fields ?? []) visit(field)
    } else if (node.type === 'submit') {
      actions.push({ id: node.id, label: node.label ?? 'Submit' })
    } else if (node.type === 'confirm') {
      actions.push({ id: node.id, label: node.confirmLabel ?? 'Confirm', confirm: true, cancelLabel: node.cancelLabel ?? 'Cancel' })
    }
  }
  visit(viewObj.view)
  return { selects, checkboxes, actions }
}

const walkSatoriChildren = (children, visit) => {
  if (!Array.isArray(children)) return
  for (const child of children) {
    if (child === null || typeof child !== 'object') continue
    visit(child)
    if (Array.isArray(child.children)) walkSatoriChildren(child.children, visit)
  }
}

const stripSelfAt = (elements, selfId) => {
  if (!Array.isArray(elements)) return ''
  let out = ''
  for (const node of elements) {
    if (node === null || typeof node !== 'object') continue
    if (node.type === 'text' || node.type === 'markdown') {
      out += String(node.attrs?.content ?? '')
    } else if (node.type === 'at') {
      if (selfId !== undefined && node.attrs?.id === selfId) continue
      const label = node.attrs?.name ?? node.attrs?.id ?? ''
      if (label !== '') out += `@${label}`
    } else if (node.type === 'br') {
      out += '\n'
    } else if (node.type === 'p') {
      out += `${stripSelfAt(node.children, selfId)}\n`
    } else if (Array.isArray(node.children)) {
      out += stripSelfAt(node.children, selfId)
    }
  }
  return out
}

/** Convert an `ImMessage` from `dsh-im` into `dk-dsh-bots` inbound shape `{ text, images, files, quote }`. */
export const extractInboundContent = (message, botSelfId) => {
  const images = []
  const files = []
  const rootChildren = Array.isArray(message?.content?.children) ? message.content.children : undefined
  walkSatoriChildren(rootChildren, (node) => {
    if (node.type === 'img' || node.type === 'image') {
      const raw = decodeDataUri(node.attrs?.src ?? node.attrs?.url)
      if (raw !== undefined) images.push(raw)
    } else if (node.type === 'file') {
      const raw = decodeDataUri(node.attrs?.src ?? node.attrs?.url)
      if (raw !== undefined) {
        files.push({
          name: String(node.attrs?.title ?? node.attrs?.name ?? 'attachment.bin'),
          data: raw.data,
        })
      }
    }
  })

  let text
  if (message?.command !== undefined && typeof message.command.name === 'string' && message.command.name !== '') {
    text = `/${message.command.name}${message.command.rawInput ?? ''}`
  } else if (rootChildren !== undefined) {
    text = stripSelfAt(rootChildren, botSelfId)
  } else {
    text = String(message?.text ?? '')
  }

  const quote = message?.quote === undefined
    ? undefined
    : {
        ids: message.quote.key ? [message.quote.key] : [],
        text: message.quote.text,
        sender: message.quote.sender,
      }

  return { text: String(text ?? ''), images, files, quote }
}

const mapBotStatus = (bot, isReadOnly) => {
  if (isReadOnly) return { state: 'off' }
  const code = bot?.status
  if (code === SATORI_ONLINE) return { state: 'ready' }
  if (code === SATORI_CONNECT || code === SATORI_RECONNECT) return { state: 'connecting' }
  if (code !== undefined) return { state: 'off' }
  return { state: 'ready' }
}

const parseControlTarget = (rawId, rawData) => {
  const str = typeof rawData === 'string' && rawData !== ''
    ? rawData
    : (typeof rawId === 'string' ? rawId : '')
  if (str !== '') {
    for (const prefix of ['qc:', 'qs:', 'vf:', 'vc:', 'q:', 'v:', 'a:', 'p:']) {
      if (!str.startsWith(prefix)) continue
      const rest = str.slice(prefix.length)
      if (prefix === 'v:') {
        const submitAt = rest.indexOf(':submit:')
        if (submitAt > 0) {
          return { kind: 'v', id: rest.slice(0, submitAt), suffix: rest.slice(submitAt + 1), raw: str }
        }
      }
      const cut = rest.lastIndexOf(':')
      if (cut === -1) return { kind: prefix.slice(0, -1), id: rest, suffix: undefined, raw: str }
      return { kind: prefix.slice(0, -1), id: rest.slice(0, cut), suffix: rest.slice(cut + 1), raw: str }
    }
  }
  if (rawData !== null && typeof rawData === 'object' && typeof rawData.cardKey === 'string') {
    const ck = rawData.cardKey
    const colon = ck.indexOf(':')
    if (colon > 0) {
      return {
        kind: ck.slice(0, colon),
        id: ck.slice(colon + 1),
        suffix: rawData.choice !== undefined ? String(rawData.choice) : undefined,
        raw: ck,
        extra: rawData,
      }
    }
  }
  return undefined
}

const resolveViewNodeAction = (viewObj, actionOverride, inputUpdates = {}, canceled = false) => {
  if (viewObj?.view === undefined) return { error: 'Missing view payload' }
  const actions = []
  const standaloneFields = []
  const formFields = []
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if ((node.type === 'stack' || node.type === 'row' || node.type === 'tabs') && Array.isArray(node.children)) {
      for (const child of node.children) visit(child)
      return
    }
    if (['number', 'slider', 'toggle', 'choice', 'input'].includes(node.type)) standaloneFields.push(node)
    if (node.type === 'form') {
      actions.push({ id: node.id, type: 'form', label: node.submitLabel ?? 'Submit', node })
      for (const field of node.fields ?? []) formFields.push({ formId: node.id, field })
    } else if (node.type === 'submit') {
      actions.push({ id: node.id, type: 'submit', label: node.label ?? 'Submit', node })
    } else if (node.type === 'confirm') {
      actions.push({ id: node.id, type: 'confirm', label: node.confirmLabel ?? 'Confirm', node })
    } else if (node.type === 'options') {
      actions.push({ id: node.id, type: 'options', label: 'Select options', node })
    }
  }
  visit(viewObj.view)

  const target = actionOverride !== undefined
    ? actions.find(a => a.id === actionOverride)
    : actions[0]
  if (target === undefined) return { error: 'Unknown view action' }

  const values = {}
  if (canceled) {
    values.canceled = true
  } else if (target.type === 'confirm') {
    const confirmed = inputUpdates.confirmed !== undefined
      ? Boolean(inputUpdates.confirmed)
      : (inputUpdates[target.id] !== undefined ? Boolean(inputUpdates[target.id]) : true)
    values.confirmed = confirmed
  } else if (target.type === 'options') {
    const selected = Array.isArray(inputUpdates.selected)
      ? inputUpdates.selected
      : (Array.isArray(inputUpdates[target.id]) ? inputUpdates[target.id] : [])
    values.selected = selected
  } else {
    const inputs = {}
    for (const field of standaloneFields) {
      if (inputUpdates[field.id] !== undefined) inputs[field.id] = inputUpdates[field.id]
    }
    if (target.type === 'form') {
      const formMap = {}
      for (const { formId, field } of formFields) {
        if (formId !== target.id) continue
        formMap[field.id] = inputUpdates[field.id] ?? field.value ?? ''
      }
      values.fields = formMap
    } else {
      for (const [k, v] of Object.entries(inputUpdates)) {
        if (k !== 'confirmed' && k !== 'selected' && v !== undefined && !(k in inputs)) inputs[k] = v
      }
    }
    if (Object.keys(inputs).length > 0) values.inputs = inputs
  }

  const checked = validateViewAnswer(viewObj.view, target.id, values)
  if (checked?.error !== undefined) return { error: checked.error }
  return { action: target.id, values: checked, label: canceled ? (target.node.cancelLabel ?? 'Canceled') : target.label }
}

/**
 * Install the `@deepseek-ai/dsh-im` routing bridge onto `rt.ctx` when `im` service is available
 * (or injected dynamically). Never imports `./platforms/*` and never calls `ctx.im.sessions`.
 */
export function installDshImBridge(rt, host) {
  const ctx = rt.ctx
  if (ctx === undefined || ctx === null) return undefined

  let disposed = false
  let mountedIm
  let mountedCtx
  const providedSources = new Map() // connId -> { id, bot, withdraw }
  const dshActiveConns = new Set() // connIds seen or claimed by active dsh-im bots
  const chatMeta = new Map() // `${connId}:${localChatKey}` -> { dshChatKey, botId, lastMessageKey, thread, referrer }
  const dshChatToConn = new Map() // dshChatKey -> { connId, localChatKey }
  const threadSessions = new Map() // `${dshChatKey}:${threadId}` -> priorSessionId
  const sendQueues = new Map() // `${connId}:${chatKey}` -> { tail: Promise<void> }
  const activeStreams = new Map() // `${sessionId}:${turn}` -> { stream, connId, chatKey, text, closed }
  const questionDrafts = new Map() // `${connId}:${chatKey}:${questionId}` -> Set<number>
  const viewDrafts = new Map() // `${connId}:${chatKey}:${viewId}` -> Record<string, unknown>
  const recentMessageOutcomes = new Map() // `${dshChatKey}:${messageKey}` -> outcome
  const mountDisposers = []

  const getImAdapters = () => host.getImAdapters?.() ?? serviceOf(ctx, 'imAdapters')
  const isAdapterPlatformManaged = (platform, adaptersSvc) => {
    if (!adaptersSvc || typeof platform !== 'string' || platform === '') return false
    if (Array.isArray(adaptersSvc.platforms) && adaptersSvc.platforms.includes(platform)) return true
    return Boolean(adaptersSvc.getPlatformDescriptor?.(platform) ?? adaptersSvc.descriptors?.[platform])
  }

  const mountedBots = () => {
    const bots = []
    const seen = new Set()
    const pushBot = (b) => {
      if (b === undefined || b === null || typeof b.id !== 'string' || b.id === '') return
      if (seen.has(b.id)) return
      seen.add(b.id)
      bots.push(b)
    }
    const statusBots = mountedIm?.status?.()?.bots
    if (Array.isArray(statusBots)) for (const b of statusBots) pushBot(b)
    const ctxBots = mountedCtx?.bots ?? ctx.bots
    if (Array.isArray(ctxBots)) for (const b of ctxBots) pushBot(b)
    return bots
  }

  const canProvideSource = (conn) => (
    !disposed
    && !host.isStopped()
    && conn !== undefined
    && conn.enabled !== false
    && rt.readOnly() === undefined
    && !host.removingConnections.has(conn.id)
    && !host.swappingConnections.has(conn.id)
    && !host.fencedSwaps.has(conn.id)
    && !host.pendingDurableStateSwaps.has(conn.id)
    && conn.pendingAccountSwap === undefined
    && conn.pendingCursorReset !== true
  )

  const handlesConnection = (conn) => {
    if (disposed || mountedIm === undefined || conn === undefined) return false
    if (conn.dshIm === true || conn.transport === 'dsh-im') return true
    if (dshActiveConns.has(conn.id)) return true
    const imAdapters = getImAdapters()
    if (findMountedBot(conn, mountedBots(), imAdapters) !== undefined) return true
    if (host.adapters?.[conn.platform] === undefined && providedSources.has(conn.id)) return true
    if (isAdapterPlatformManaged(conn.platform, imAdapters) && providedSources.has(conn.id)) return true
    return false
  }

  const isConnectionLive = (conn) => {
    if (disposed || mountedIm === undefined || conn === undefined) return false
    if (!handlesConnection(conn)) return false
    if (host.isStopped() || conn.enabled === false || rt.readOnly() !== undefined) return false
    if (host.removingConnections.has(conn.id) || host.swappingConnections.has(conn.id)) return false
    if (host.fencedSwaps.has(conn.id) || host.pendingDurableStateSwaps.has(conn.id)) return false
    const mounted = findMountedBot(conn, mountedBots(), getImAdapters())
    if (mounted !== undefined) {
      return mapBotStatus(mounted, false).state === 'ready'
        || mapBotStatus(mounted, false).state === 'connecting'
    }
    return providedSources.has(conn.id)
  }

  const syncConnectionStatus = (conn) => {
    if (conn === undefined || !handlesConnection(conn)) return false
    const mounted = findMountedBot(conn, mountedBots(), getImAdapters())
    if (conn.enabled === false) {
      host.setStatus(conn.id, { state: 'off' })
      return true
    }
    const next = mounted !== undefined
      ? mapBotStatus(mounted, rt.readOnly() !== undefined)
      : (providedSources.has(conn.id) ? { state: 'ready' } : { state: 'off' })
    host.setStatus(conn.id, next)
    return true
  }

  const withdrawSource = (connId) => {
    const existing = providedSources.get(connId)
    if (existing === undefined) return
    providedSources.delete(connId)
    try {
      existing.withdraw?.()
    } catch (error) {
      rt.warn?.('ds-bot: withdraw dsh-im source %s failed: %s', connId, error?.message ?? String(error))
    }
  }

  const sync = () => {
    if (disposed || mountedIm === undefined) return
    const bots = mountedBots()
    const imAdapters = getImAdapters()
    const conns = host.connections()
    const desired = new Map()
    for (const conn of Object.values(conns)) {
      if (!canProvideSource(conn)) continue
      const bot = primarySatoriBotId(conn, bots, imAdapters)
      if (bot === undefined) continue
      desired.set(conn.id, { id: sourceIdOf(conn.id), bot })
    }
    for (const [connId, current] of providedSources.entries()) {
      const next = desired.get(connId)
      if (next === undefined || next.bot !== current.bot || next.id !== current.id) {
        withdrawSource(connId)
      }
    }
    for (const [connId, next] of desired.entries()) {
      if (providedSources.has(connId)) continue
      try {
        // NEVER include `dispatch` — dk-dsh-bots owns sessions and never uses ctx.im.sessions.
        const withdraw = mountedIm.sources.provide({
          id: next.id,
          bot: next.bot,
          writable: false,
          store: 'all',
        })
        providedSources.set(connId, { id: next.id, bot: next.bot, withdraw })
      } catch (error) {
        rt.warn?.('ds-bot: provide dsh-im source %s failed: %s', next.id, error?.message ?? String(error))
      }
    }
    for (const conn of Object.values(conns)) {
      if (handlesConnection(conn)) syncConnectionStatus(conn)
    }
  }

  const resolveLocalChatKey = (conn, dshChat) => {
    const fullKey = dshChat?.key
    const refId = dshChat?.ref?.id
    if (fullKey !== undefined && conn.chats?.[fullKey] !== undefined) return fullKey
    if (refId !== undefined && conn.chats?.[refId] !== undefined) return refId
    const mapped = fullKey !== undefined ? dshChatToConn.get(fullKey) : undefined
    if (mapped?.connId === conn.id) return mapped.localChatKey
    return refId ?? fullKey ?? ''
  }

  const rememberChatContext = (conn, localChatKey, dshChat, extra = {}) => {
    if (conn === undefined || localChatKey === '') return
    const metaKey = `${conn.id}:${localChatKey}`
    const prev = chatMeta.get(metaKey) ?? {}
    const dshChatKey = dshChat?.key ?? prev.dshChatKey
    const botId = extra.botId ?? dshChat?.bot ?? prev.botId ?? primarySatoriBotId(conn, mountedBots(), getImAdapters())
    const next = {
      dshChatKey: dshChatKey ?? (botId !== undefined ? `${botId}|${localChatKey}` : undefined),
      botId,
      lastMessageKey: extra.lastMessageKey ?? prev.lastMessageKey,
      thread: extra.thread ?? prev.thread,
      referrer: extra.referrer !== undefined ? extra.referrer : prev.referrer,
    }
    chatMeta.set(metaKey, next)
    if (next.dshChatKey !== undefined) {
      dshChatToConn.set(next.dshChatKey, { connId: conn.id, localChatKey })
    }
  }

  const resolveDshChatKey = (conn, localChatKey) => {
    const meta = chatMeta.get(`${conn.id}:${localChatKey}`)
    if (meta?.dshChatKey !== undefined) return meta.dshChatKey
    if (typeof localChatKey === 'string' && localChatKey.includes('|')) return localChatKey
    const botId = primarySatoriBotId(conn, mountedBots(), getImAdapters())
    return botId !== undefined ? `${botId}|${localChatKey}` : undefined
  }

  const findConnectionForEvent = (botId, chat, sourceId) => {
    const conns = host.connections()
    const imAdapters = getImAdapters()
    const bySourceId = connIdFromSourceId(sourceId)
    if (bySourceId !== undefined) {
      const matched = conns[bySourceId]
      if (matched !== undefined) return matched
    }
    if (typeof chat?.key === 'string') {
      const mapped = dshChatToConn.get(chat.key)
      if (mapped !== undefined && conns[mapped.connId] !== undefined) return conns[mapped.connId]
    }
    if (typeof botId === 'string' && botId !== '') {
      for (const conn of Object.values(conns)) {
        if (resolveSatoriBotIds(conn, imAdapters).includes(botId)) return conn
        if (primarySatoriBotId(conn, mountedBots(), imAdapters) === botId) return conn
      }
    }
    return undefined
  }

  const buildSendOptions = (conn, localChatKey, extra = {}) => {
    const meta = chatMeta.get(`${conn.id}:${localChatKey}`)
    const opts = withoutSessionOption(extra)
    if (extra.useReplyContext !== false && meta !== undefined) {
      if (opts.referrer === undefined && meta.referrer !== undefined) opts.referrer = meta.referrer
      if (opts.thread === undefined && meta.thread?.id !== undefined) opts.thread = meta.thread.id
      if (opts.quote === undefined && meta.lastMessageKey !== undefined) {
        const stored = mountedIm?.history?.get?.(meta.lastMessageKey)
        if (stored !== undefined && stored.chat?.key === resolveDshChatKey(conn, localChatKey)) {
          opts.quote = meta.lastMessageKey
        }
      }
    }
    return withoutSessionOption(opts)
  }

  const publishNow = async (conn, localChatKey, job) => {
    if (disposed || mountedIm === undefined || conn.enabled === false) {
      await Promise.resolve(job.onDrop?.()).catch(() => {})
      return
    }
    const dshChatKey = resolveDshChatKey(conn, localChatKey)
    if (dshChatKey === undefined) {
      await Promise.resolve(job.onDrop?.()).catch(() => {})
      return
    }
    if (job.guard !== undefined) {
      const blocked = isPrivateOutboundBlocked(rt, job.guard)
      if (blocked.blocked && !blocked.allowNoticeOnly) {
        await Promise.resolve(job.onDrop?.()).catch(() => {})
        return
      }
    }

    let elements
    const safeBody = job.guard?.allowNoticeOnly === true || job.cardKey?.startsWith('p:')
      ? job.text
      : job.text
    const allowInteractive = job.cardKey?.startsWith('p:') !== true
      && job.guard?.privacy !== true
      && imPlatform(conn.platform)?.buttons !== false

    if (job.image !== undefined) {
      elements = [{ type: 'img', attrs: { src: satoriDataUrl(job.image.mediaType, job.image.data) }, children: [] }]
    } else if (job.file !== undefined) {
      const src = job.file.data !== undefined ? satoriDataUrl(job.file.mimeType ?? 'application/octet-stream', job.file.data) : undefined
      elements = [{
        type: 'file',
        attrs: {
          ...(job.file.name ? { title: job.file.name } : {}),
          ...(src ? { src } : {}),
          ...(job.file.receiptId ? { id: job.file.receiptId } : {}),
        },
        children: [],
      }]
    } else {
      elements = buildCardElements({
        body: safeBody,
        buttons: allowInteractive ? job.buttons : undefined,
        selects: allowInteractive ? job.selects : undefined,
        checkboxes: allowInteractive ? job.checkboxes : undefined,
        useMarkdown: job.markdown === true,
      })
    }

    const sendOpts = buildSendOptions(conn, localChatKey, {
      operationId: job.operationId,
      useReplyContext: job.useReplyContext,
    })

    let result
    try {
      result = await mountedIm.send(dshChatKey, elements, sendOpts)
    } catch (error) {
      host.setSendStatus?.(conn.id, localChatKey, { state: 'error', error: rt.redactSecrets?.(error?.message ?? String(error)) ?? String(error) })
      await Promise.resolve(job.onDrop?.()).catch(() => {})
      return
    }
    if (result?.status === 'failed' || result?.dropped === true) {
      const reason = result?.error ?? 'Send failed'
      host.setSendStatus?.(conn.id, localChatKey, { state: 'error', error: rt.redactSecrets?.(reason) ?? reason })
      await Promise.resolve(job.onDrop?.()).catch(() => {})
      return
    }
    host.setSendStatus?.(conn.id, localChatKey, undefined)
    const messageId = result?.handle?.id ?? result?.message?.key
    await Promise.resolve(job.after?.({ messageId, result })).catch(() => {})
  }

  const enqueue = (conn, chatKey, job) => {
    if (disposed || mountedIm === undefined) {
      void Promise.resolve(job.onDrop?.()).catch(() => {})
      return Promise.resolve()
    }
    const queueKey = `${conn.id}:${chatKey}`
    let queue = sendQueues.get(queueKey)
    if (queue === undefined) {
      queue = { tail: Promise.resolve() }
      sendQueues.set(queueKey, queue)
    }
    const work = queue.tail.catch(() => {}).then(() => publishNow(conn, chatKey, job))
    queue.tail = work
    const cleanup = () => {
      if (sendQueues.get(queueKey)?.tail === work) sendQueues.delete(queueKey)
    }
    work.then(cleanup, cleanup)
    return host.trackOutbound(work)
  }

  const streamKey = (sessionId, turn) => `${sessionId}:${turn ?? 0}`

  const abortSessionStreams = async (sessionId) => {
    for (const [key, entry] of activeStreams.entries()) {
      if (!key.startsWith(`${sessionId}:`)) continue
      activeStreams.delete(key)
      if (!entry.closed) {
        entry.closed = true
        await Promise.resolve(entry.stream.abort?.()).catch(() => {})
      }
    }
  }

  const handleStreamAttempt = (sessionId, event, guardCheck) => {
    if (disposed || mountedIm === undefined || typeof mountedIm.stream !== 'function') return false
    const conn = guardCheck.origin?.conn
    if (conn === undefined || !handlesConnection(conn)) return false
    if (!(conn.settings?.stream === true || conn.settings?.cardStreaming === true || conn.stream === true)) return false
    const blocked = isPrivateOutboundBlocked(rt, guardCheck)
    if (blocked.blocked) {
      void abortSessionStreams(sessionId)
      return false
    }
    const blocks = Array.isArray(event.data?.stream) ? event.data.stream : []
    const text = blocks.filter(b => b?.kind === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    if (text === '') return false
    const key = streamKey(sessionId, event.data?.turn)
    const chatKey = guardCheck.origin.chatKey
    const dshChatKey = resolveDshChatKey(conn, chatKey)
    if (dshChatKey === undefined) return false

    let state = activeStreams.get(key)
    if (state === undefined) {
      const placeholder = {
        text,
        closed: false,
        connId: conn.id,
        chatKey,
        stream: undefined,
        chain: undefined,
      }
      const streamOpts = buildSendOptions(conn, chatKey, {})
      placeholder.chain = mountedIm.stream(dshChatKey, streamOpts).then(async (handle) => {
        placeholder.stream = handle
        if (placeholder.closed || disposed || isPrivateOutboundBlocked(rt, { ...guardCheck, origin: host.originOf(sessionId) }).blocked) {
          placeholder.closed = true
          await handle.abort?.().catch(() => {})
          return
        }
        await handle.update?.(satoriMarkdown(placeholder.text))
      }).catch((error) => {
        activeStreams.delete(key)
        rt.warn?.('ds-bot: dsh-im stream failed: %s', error?.message ?? String(error))
      })
      activeStreams.set(key, placeholder)
      host.trackOutbound(placeholder.chain)
      return true
    }

    state.text = text
    state.chain = state.chain.catch(() => {}).then(async () => {
      if (state.closed || disposed || state.stream === undefined) return
      if (isPrivateOutboundBlocked(rt, { ...guardCheck, origin: host.originOf(sessionId) }).blocked) {
        state.closed = true
        await state.stream.abort?.().catch(() => {})
        return
      }
      await state.stream.update?.(satoriMarkdown(state.text))
    })
    host.trackOutbound(state.chain)
    return true
  }

  const finishStreamTurn = (sessionId, turn, finalText, guardCheck) => {
    const key = streamKey(sessionId, turn)
    const state = activeStreams.get(key)
    if (state === undefined) return false
    activeStreams.delete(key)
    state.chain = state.chain.catch(() => {}).then(async () => {
      if (state.closed) return
      state.closed = true
      if (state.stream === undefined) return
      if (disposed || isPrivateOutboundBlocked(rt, { ...guardCheck, origin: host.originOf(sessionId) }).blocked) {
        await state.stream.abort?.().catch(() => {})
        return
      }
      const body = typeof finalText === 'string' && finalText !== '' ? finalText : state.text
      await state.stream.close?.(body !== '' ? satoriMarkdown(body) : undefined)
    })
    host.trackOutbound(state.chain)
    return true
  }

  const publishStream = async (origin, { operationId, chunks, finalText, guard } = {}) => {
    if (disposed || mountedIm === undefined || typeof mountedIm.stream !== 'function') return undefined
    if (origin?.conn === undefined || !handlesConnection(origin.conn)) return undefined
    const dshChatKey = resolveDshChatKey(origin.conn, origin.chatKey)
    if (dshChatKey === undefined) return undefined
    const blocked = isPrivateOutboundBlocked(rt, { ...guard, origin })
    if (blocked.blocked) return { status: 'blocked', reason: blocked.reason }

    const opts = buildSendOptions(origin.conn, origin.chatKey, { operationId })
    const stream = await mountedIm.stream(dshChatKey, opts)
    const run = (async () => {
      try {
        if (Array.isArray(chunks)) {
          for (const chunk of chunks) {
            const liveBlocked = isPrivateOutboundBlocked(rt, { ...guard, origin })
            if (liveBlocked.blocked || disposed) {
              await stream.abort?.().catch(() => {})
              return { status: 'aborted', reason: liveBlocked.reason ?? 'disposed' }
            }
            await stream.update?.(typeof chunk === 'string' ? satoriMarkdown(chunk) : chunk)
          }
        }
        const liveBlocked = isPrivateOutboundBlocked(rt, { ...guard, origin })
        if (liveBlocked.blocked || disposed) {
          await stream.abort?.().catch(() => {})
          return { status: 'aborted', reason: liveBlocked.reason ?? 'disposed' }
        }
        return await stream.close?.(finalText !== undefined
          ? (typeof finalText === 'string' ? satoriMarkdown(finalText) : finalText)
          : undefined)
      } catch (error) {
        await stream.abort?.().catch(() => {})
        throw error
      }
    })()
    host.trackOutbound(run)
    return run
  }

  const sendCard = (conn, cardKey, targets, body, buttons, tokenView) => {
    const viewControls = tokenView !== undefined && cardKey.startsWith('v:')
      ? collectViewControls({ id: cardKey.slice(2), view: tokenView })
      : { selects: [], checkboxes: [] }
    let selects = viewControls.selects
    let checkboxes = viewControls.checkboxes
    let cardButtons = buttons
    if (cardKey.startsWith('q:')) {
      const found = host.questionById(cardKey.slice(2))
      if (found?.question?.multiSelect === true && imPlatform(conn.platform)?.buttons === true) {
        const opts = found.question.options ?? []
        selects = [{
          id: `q:${found.question.id}`,
          name: 'answer',
          multiple: true,
          options: opts.map((opt, idx) => ({ value: String(idx), label: opt.label })),
        }]
        checkboxes = opts.map((opt, idx) => ({
          id: `qc:${found.question.id}:${idx}`,
          label: opt.label,
          checked: false,
        }))
        cardButtons = [{ id: `qs:${found.question.id}`, data: `qs:${found.question.id}`, label: host.text('submit') || 'Submit' }]
      }
    }
    if (cardKey.startsWith('p:')) {
      cardButtons = undefined
      selects = []
      checkboxes = []
    }
    return {
      cardKey,
      markdown: !cardKey.startsWith('p:'),
      buttons: cardButtons,
      selects,
      checkboxes,
      guard: cardKey.startsWith('p:') ? { privacy: true, cardKey } : undefined,
      useReplyContext: true,
      targets,
      body,
    }
  }

  const respondToast = (event, message) => {
    if (typeof event?.raw?.respond !== 'function' || typeof message !== 'string' || message === '') return
    try {
      const p = event.raw.respond({ toast: message })
      if (typeof p?.catch === 'function') p.catch(() => {})
    } catch {}
  }

  const submitQuestionLabels = async (conn, chat, questionId, labels, senderId, actionId, accountPin) => {
    const proofRef = {}
    const cardKey = `q:${questionId}`
    const answered = await host.answerQuestionCard(conn, chat, cardKey, labels, senderId, actionId, accountPin, proofRef)
    if (answered === false) {
      const consumed = await host.consumedCardAction(conn, chat, cardKey, actionId, accountPin)
      if (consumed !== 'answered') {
        await enqueue(conn, chat.key, { chat, text: host.text('stale') })
        return 'stale'
      }
      return 'answered'
    }
    return answered
  }

  const submitCustomView = async (conn, chat, viewId, actionOverride, inputUpdates, canceled, senderId, actionId, accountPin) => {
    const cardKey = `v:${viewId}`
    if (host.openCard(conn, chat.key, cardKey) === undefined) return false
    const found = host.viewById(viewId)
    if (found === undefined || found.view.issueDraft !== undefined) return false
    if (!host.canAnswerCard(found.sessionId, found.view, conn, chat)) return false
    const resolvedTarget = resolveDshImTargetSession(rt, host.resolveTarget(conn, conn.chats?.[chat.key]), found.sessionId)
    const targetSessionId = resolvedTarget?.activeSessionId ?? found.sessionId
    const parsed = resolveViewNodeAction(found.view, actionOverride, inputUpdates, canceled)
    if (parsed.error !== undefined) {
      await enqueue(conn, chat.key, { chat, text: parsed.error })
      return 'invalid'
    }
    const deterministic = typeof actionId === 'string' && actionId.trim() !== ''
    const requestId = host.cardAnswerRequestId(conn, actionId, accountPin)
    if (deterministic) {
      const prior = await host.confirmActionAdmission(found.sessionId, requestId)
      if (prior.status === 'confirmed') {
        await host.settleCard(conn.id, cardKey, parsed.label)
        host.assertDurableProof(prior.proof)
        return 'answered'
      }
      if (prior.status === 'unconfirmed') throw host.undurableActionError()
    }
    host.rememberRequest(requestId, conn, chat.key, senderId, found.view.imOrigin, targetSessionId)
    try {
      await rt.answerView(found.sessionId, found.view.id, parsed.action, parsed.values, requestId)
      if (deterministic) {
        const verdict = await host.confirmActionAdmission(found.sessionId, requestId)
        if (verdict.status !== 'confirmed') throw host.undurableActionError()
        host.assertDurableProof(verdict.proof)
      }
      await host.settleCard(conn.id, cardKey, parsed.label)
      viewDrafts.delete(`${conn.id}:${chat.key}:${viewId}`)
      return 'answered'
    } catch (error) {
      if (error?.durable !== false) host.requests.delete(requestId)
      if (error?.code === 'bot/stale') {
        await host.settleCard(conn.id, cardKey, host.text('answered'))
        await enqueue(conn, chat.key, { chat, text: host.text('stale') })
        return 'stale'
      }
      throw error
    }
  }

  const runDeduplicatedAction = async (conn, accountPin, actionId, fn) => {
    const cleanId = typeof actionId === 'string' && actionId.trim() !== '' ? actionId.trim() : ''
    if (cleanId === '') return fn('')
    const accountKey = host.accountKeyOf(conn, accountPin)
    const actionKey = `${conn.id}:${accountKey}:dsh:${cleanId}`
    if (host.seenActionIds.has(actionKey)) return 'deduped'
    const inFlight = host.actionInFlight.get(actionKey)
    if (inFlight !== undefined) return inFlight
    const work = (async () => {
      try {
        const out = await fn(cleanId)
        host.markActionSeen(actionKey)
        return out
      } finally {
        if (host.actionInFlight.get(actionKey) === work) host.actionInFlight.delete(actionKey)
      }
    })()
    host.actionInFlight.set(actionKey, work)
    return work
  }

  const prepareInteraction = (event) => {
    if (disposed || host.isStopped()) return undefined
    const botId = event?.bot?.id ?? event?.chat?.bot
    const conn = findConnectionForEvent(botId, event?.chat, event?.chat?.source)
    if (conn === undefined || conn.enabled === false) return undefined
    if (!handlesConnection(conn) && !providedSources.has(conn.id) && !resolveSatoriBotIds(conn).includes(botId)) {
      return undefined
    }
    dshActiveConns.add(conn.id)
    const userId = String(event?.user?.id ?? '')
    if (!host.paired(conn, userId)) return undefined
    const localChatKey = resolveLocalChatKey(conn, event.chat)
    rememberChatContext(conn, localChatKey, event.chat, {
      botId,
      referrer: event?.raw?.referrer,
    })
    const chat = {
      key: localChatKey,
      kind: chatKindFromRef(event.chat?.ref),
      title: event.chat?.ref?.name,
    }
    const accountPin = botId ?? conn.account?.id
    const actionId = typeof event?.raw?.id === 'string' ? event.raw.id : ''
    return { conn, userId, chat, accountPin, actionId }
  }

  const handleButton = async (event) => {
    const ctxInfo = prepareInteraction(event)
    if (ctxInfo === undefined) return
    const { conn, userId, chat, accountPin, actionId } = ctxInfo
    const parsed = parseControlTarget(event.id, event.data)
    if (parsed === undefined) return

    return runDeduplicatedAction(conn, accountPin, actionId, async (cleanActionId) => {
      // Enforce privacy approval refusal before any settlement lookup or mutation.
      if (parsed.kind === 'p' || (parsed.kind === 'a' && host.isPrivacyApprovalId(parsed.id))) {
        if (host.isPrivacyApprovalId(parsed.id)) {
          const msg = host.text('privacyApprovalRefused')
          respondToast(event, msg)
          await enqueue(conn, chat.key, { chat, text: msg })
        } else {
          await enqueue(conn, chat.key, { chat, text: host.text('stale') })
        }
        return 'refused'
      }

      if (parsed.kind === 'qs') {
        const draftKey = `${conn.id}:${chat.key}:${parsed.id}`
        const checkedSet = questionDrafts.get(draftKey)
        const found = host.questionById(parsed.id)
        if (found === undefined) {
          await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return 'stale'
        }
        const options = found.question.options ?? []
        const indices = checkedSet !== undefined && checkedSet.size > 0
          ? [...checkedSet].sort((a, b) => a - b)
          : (Array.isArray(event.values) ? event.values.map(Number).filter(Number.isInteger) : [])
        const labels = indices.map(idx => options[idx]?.label).filter(Boolean)
        if (labels.length === 0) return 'empty'
        questionDrafts.delete(draftKey)
        const res = await submitQuestionLabels(conn, chat, parsed.id, labels, userId, cleanActionId, accountPin)
        respondToast(event, host.text('answered'))
        return res
      }

      if (parsed.kind === 'v' && (parsed.suffix === 'submit' || parsed.suffix === 'cancel' || parsed.suffix?.startsWith('submit:'))) {
        const canceled = parsed.suffix === 'cancel'
        const actionOverride = parsed.suffix?.startsWith('submit:') ? parsed.suffix.slice('submit:'.length) : undefined
        const draftKey = `${conn.id}:${chat.key}:${parsed.id}`
        const merged = { ...viewDrafts.get(draftKey), ...event.values }
        const res = await submitCustomView(conn, chat, parsed.id, actionOverride, merged, canceled, userId, cleanActionId, accountPin)
        if (res === false) {
          const consumed = await host.consumedCardAction(conn, chat, `v:${parsed.id}`, cleanActionId, accountPin)
          if (consumed !== 'answered') await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return consumed === 'answered' ? 'answered' : 'stale'
        }
        respondToast(event, host.text('answered'))
        return res
      }

      await host.processAction(conn, {
        id: cleanActionId,
        data: parsed.raw,
        chat,
        sender: { id: userId, name: event.user?.name },
      }, cleanActionId, accountPin)
      respondToast(event, host.text('answered'))
      return 'answered'
    })
  }

  const handleSelect = async (event) => {
    const ctxInfo = prepareInteraction(event)
    if (ctxInfo === undefined) return
    const { conn, userId, chat, accountPin, actionId } = ctxInfo
    const parsed = parseControlTarget(event.id, event.data)
    if (parsed === undefined) return
    const values = Array.isArray(event.values) ? event.values.map(String) : []

    return runDeduplicatedAction(conn, accountPin, actionId, async (cleanActionId) => {
      if (parsed.kind === 'p' || (parsed.kind === 'a' && host.isPrivacyApprovalId(parsed.id))) {
        const msg = host.isPrivacyApprovalId(parsed.id) ? host.text('privacyApprovalRefused') : host.text('stale')
        respondToast(event, msg)
        await enqueue(conn, chat.key, { chat, text: msg })
        return 'refused'
      }

      if (parsed.kind === 'a') {
        const choice = values[0]
        if (choice !== 'allow' && choice !== 'reject') return 'ignored'
        await host.processAction(conn, {
          id: cleanActionId,
          data: `a:${parsed.id}:${choice}`,
          chat,
          sender: { id: userId, name: event.user?.name },
        }, cleanActionId, accountPin)
        respondToast(event, host.text(choice))
        return 'answered'
      }

      if (parsed.kind === 'q') {
        const found = host.questionById(parsed.id)
        if (found === undefined) {
          const consumed = await host.consumedCardAction(conn, chat, `q:${parsed.id}`, cleanActionId, accountPin)
          if (consumed !== 'answered') await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return consumed === 'answered' ? 'answered' : 'stale'
        }
        const options = found.question.options ?? []
        const labels = values.map((val) => {
          if (/^\d+$/.test(val) && options[Number(val)] !== undefined) return options[Number(val)].label
          return options.find(opt => opt.label === val)?.label
        }).filter(Boolean)
        if (labels.length === 0) return 'invalid'
        const chosen = found.question.multiSelect === true ? labels : [labels[0]]
        const res = await submitQuestionLabels(conn, chat, parsed.id, chosen, userId, cleanActionId, accountPin)
        respondToast(event, host.text('answered'))
        return res
      }

      if (parsed.kind === 'v') {
        const found = host.viewById(parsed.id)
        if (found === undefined) {
          const consumed = await host.consumedCardAction(conn, chat, `v:${parsed.id}`, cleanActionId, accountPin)
          if (consumed !== 'answered') await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return consumed === 'answered' ? 'answered' : 'stale'
        }
        const choices = found.view.issueDraft === undefined ? imViewChoices(found.view.view) : []
        const firstVal = values[0]
        const choiceIdx = /^\d+$/.test(firstVal ?? '') && choices[Number(firstVal)] !== undefined
          ? Number(firstVal)
          : choices.findIndex(c => c.label === firstVal)
        if (choiceIdx >= 0) {
          const res = await host.answerViewCard(conn, chat, `v:${parsed.id}`, choiceIdx, userId, cleanActionId, accountPin)
          respondToast(event, host.text('answered'))
          return res
        }
        const res = await submitCustomView(conn, chat, parsed.id, parsed.suffix, { selected: values }, false, userId, cleanActionId, accountPin)
        respondToast(event, host.text('answered'))
        return res
      }

      if (parsed.kind === 'vf' && parsed.suffix !== undefined) {
        const viewId = parsed.id
        const fieldId = parsed.suffix
        const found = host.viewById(viewId)
        if (found === undefined) {
          await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return 'stale'
        }
        const draftKey = `${conn.id}:${chat.key}:${viewId}`
        const draft = viewDrafts.get(draftKey) ?? {}
        const control = collectViewControls(found.view).selects.find(s => s.id === `vf:${viewId}:${fieldId}`)
        draft[fieldId] = control?.multiple ? values : values[0]
        viewDrafts.set(draftKey, draft)
        if (event.data?.submit === true) {
          return submitCustomView(conn, chat, viewId, undefined, draft, false, userId, cleanActionId, accountPin)
        }
        respondToast(event, host.text('answered'))
        return 'updated'
      }

      return 'ignored'
    })
  }

  const handleCheck = async (event) => {
    const ctxInfo = prepareInteraction(event)
    if (ctxInfo === undefined) return
    const { conn, userId, chat, accountPin, actionId } = ctxInfo
    const parsed = parseControlTarget(event.id, event.data)
    if (parsed === undefined) return
    const checked = Boolean(event.checked)

    return runDeduplicatedAction(conn, accountPin, actionId, async (cleanActionId) => {
      if (parsed.kind === 'p' || (parsed.kind === 'a' && host.isPrivacyApprovalId(parsed.id))) {
        const msg = host.isPrivacyApprovalId(parsed.id) ? host.text('privacyApprovalRefused') : host.text('stale')
        respondToast(event, msg)
        await enqueue(conn, chat.key, { chat, text: msg })
        return 'refused'
      }

      if (parsed.kind === 'qc' && /^\d+$/.test(parsed.suffix ?? '')) {
        const idx = Number(parsed.suffix)
        const found = host.questionById(parsed.id)
        if (found === undefined) {
          await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return 'stale'
        }
        const draftKey = `${conn.id}:${chat.key}:${parsed.id}`
        let set = questionDrafts.get(draftKey)
        if (set === undefined) questionDrafts.set(draftKey, set = new Set())
        if (checked) set.add(idx)
        else set.delete(idx)
        if (event.data?.submit === true && set.size > 0) {
          const options = found.question.options ?? []
          const labels = [...set].sort((a, b) => a - b).map(i => options[i]?.label).filter(Boolean)
          questionDrafts.delete(draftKey)
          if (labels.length > 0) return submitQuestionLabels(conn, chat, parsed.id, labels, userId, cleanActionId, accountPin)
        }
        respondToast(event, checked ? 'Selected' : 'Unselected')
        return 'updated'
      }

      if (parsed.kind === 'vc' || parsed.kind === 'v') {
        const viewId = parsed.id
        const fieldId = parsed.suffix
        const found = host.viewById(viewId)
        if (found === undefined) {
          await enqueue(conn, chat.key, { chat, text: host.text('stale') })
          return 'stale'
        }
        const draftKey = `${conn.id}:${chat.key}:${viewId}`
        const draft = viewDrafts.get(draftKey) ?? {}
        if (fieldId !== undefined) draft[fieldId] = checked
        else draft.confirmed = checked
        viewDrafts.set(draftKey, draft)
        if (event.data?.submit === true) {
          return submitCustomView(conn, chat, viewId, event.data?.action, draft, false, userId, cleanActionId, accountPin)
        }
        respondToast(event, host.text('answered'))
        return 'updated'
      }

      return 'ignored'
    })
  }

  const handleMessage = async (event, next) => {
    if (disposed || host.isStopped()) return next()
    const message = event?.message
    if (message === undefined || message.sender?.self === true) return next()

    const botId = event.bot?.id ?? message.chat?.bot ?? event.source?.bot
    const conn = findConnectionForEvent(botId, message.chat, event.source?.id)
    const matchedByRuleOrBot = conn !== undefined && (
      handlesConnection(conn)
      || event.source?.id === sourceIdOf(conn.id)
      || providedSources.has(conn.id)
      || resolveSatoriBotIds(conn, getImAdapters()).includes(botId)
    )
    if (!matchedByRuleOrBot || conn.enabled === false) {
      return next()
    }
    dshActiveConns.add(conn.id)
    if (host.removingConnections.has(conn.id) || host.swappingConnections.has(conn.id)) {
      return next()
    }

    const kind = chatKindFromRef(message.chat?.ref)
    const mentioned = Boolean(message.addressed || message.mentions?.self || kind === 'direct')
    if (kind === 'group' && !mentioned) {
      return next()
    }

    const localChatKey = resolveLocalChatKey(conn, message.chat)
    rememberChatContext(conn, localChatKey, message.chat, {
      botId,
      lastMessageKey: message.key,
      thread: message.thread,
      referrer: message.referrer,
    })

    const { text, images, files, quote } = extractInboundContent(message, event.bot?.selfId)
    const msgId = message.key ?? message.id ?? ''
    const dshMsg = {
      messageId: msgId,
      chat: { key: localChatKey, kind, title: message.chat?.ref?.name },
      sender: { id: String(message.sender?.id ?? ''), name: message.sender?.name },
      text,
      mentioned,
      ...(quote !== undefined ? { quote } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
    }

    const chatRecord = conn.chats?.[localChatKey]
    const target = host.resolveTarget(conn, chatRecord ?? (kind === 'direct' ? { kind: 'direct' } : undefined))
    const threadKey = message.chat?.key !== undefined && message.thread?.id !== undefined
      ? `${message.chat.key}:${message.thread.id}`
      : undefined
    const priorSessionId = threadKey !== undefined ? threadSessions.get(threadKey) : undefined
    const resolved = target !== undefined ? resolveDshImTargetSession(rt, target, priorSessionId) : undefined
    const accountPin = botId ?? conn.account?.id

    const cacheKey = message.chat?.key !== undefined && msgId !== '' ? `${message.chat.key}:${msgId}` : undefined
    const outcome = await host.ingestBridgeMessage(conn, dshMsg, accountPin, { resolved })
    const deliveredSid = outcome?.sessionId ?? resolved?.activeSessionId

    let sessions
    if (outcome?.deduplicated === true && cacheKey !== undefined && recentMessageOutcomes.has(cacheKey)) {
      const prior = recentMessageOutcomes.get(cacheKey)
      return prior
    }
    if (outcome?.kind === 'prompt' && deliveredSid !== undefined) {
      sessions = [deliveredSid]
      if (threadKey !== undefined) threadSessions.set(threadKey, deliveredSid)
    }
    const result = {
      kind: 'handled',
      by: BRIDGE_OWNER,
      ...(sessions !== undefined ? { sessions } : {}),
    }
    if (cacheKey !== undefined) {
      recentMessageOutcomes.set(cacheKey, result)
      while (recentMessageOutcomes.size > 500) recentMessageOutcomes.delete(recentMessageOutcomes.keys().next().value)
    }
    return result
  }

  const mount = (sub) => {
    const imService = sub?.im ?? sub?.get?.('im')
    if (imService === undefined || typeof imService.sources?.provide !== 'function') return
    disposed = false
    mountedIm = imService
    mountedCtx = sub

    const subscribe = () => {
      if (typeof sub.on !== 'function') return
      mountDisposers.push(sub.on('im/message', handleMessage))
      mountDisposers.push(sub.on('im/button', (event) => {
        void host.trackOutbound(Promise.resolve(handleButton(event)).catch((error) => {
          rt.warn?.('ds-bot: dsh-im button failed: %s', error?.message ?? String(error))
        }))
      }))
      mountDisposers.push(sub.on('im/select', (event) => {
        void host.trackOutbound(Promise.resolve(handleSelect(event)).catch((error) => {
          rt.warn?.('ds-bot: dsh-im select failed: %s', error?.message ?? String(error))
        }))
      }))
      mountDisposers.push(sub.on('im/check', (event) => {
        void host.trackOutbound(Promise.resolve(handleCheck(event)).catch((error) => {
          rt.warn?.('ds-bot: dsh-im check failed: %s', error?.message ?? String(error))
        }))
      }))
      for (const loginEv of ['login-added', 'login-updated', 'login-removed']) {
        try {
          mountDisposers.push(sub.on(loginEv, () => {
            sync()
            void host.trackOutbound(Promise.resolve(host.sync?.()).catch(() => {}))
          }))
        } catch {}
      }
    }

    const cleanup = () => {
      disposed = true
      for (const connId of providedSources.keys()) withdrawSource(connId)
      while (mountDisposers.length > 0) {
        const off = mountDisposers.pop()
        try { off?.() } catch {}
      }
      for (const [key, entry] of activeStreams.entries()) {
        activeStreams.delete(key)
        if (!entry.closed) {
          entry.closed = true
          void Promise.resolve(entry.stream?.abort?.()).catch(() => {})
        }
      }
      chatMeta.clear()
      dshChatToConn.clear()
      dshActiveConns.clear()
      threadSessions.clear()
      questionDrafts.clear()
      viewDrafts.clear()
      recentMessageOutcomes.clear()
      mountedIm = undefined
      mountedCtx = undefined
    }

    subscribe()
    sync()
    if (typeof sub.effect === 'function') {
      sub.effect(() => cleanup, 'ds-bot: dsh-im-bridge')
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['im'], (sub) => { mount(sub) })
    ctx.inject(['imAdapters'], () => {
      sync()
      void host.trackOutbound?.(Promise.resolve(host.sync?.()).catch(() => {}))
    })
  } else if (ctx.get?.('im') !== undefined) {
    mount(ctx)
  }

  return {
    isActive: () => !disposed && mountedIm !== undefined,
    hasActiveRules: () => providedSources.size > 0,
    handlesConnection,
    isConnectionLive,
    syncConnectionStatus,
    sync,
    enqueue,
    sendCard,
    handleStreamAttempt,
    finishStreamTurn,
    abortSessionStreams,
    publishStream,
    dispose: async () => {
      for (const connId of providedSources.keys()) withdrawSource(connId)
      disposed = true
      for (const [key, entry] of activeStreams.entries()) {
        activeStreams.delete(key)
        if (!entry.closed) {
          entry.closed = true
          await Promise.resolve(entry.stream?.abort?.()).catch(() => {})
        }
      }
      await Promise.allSettled([...sendQueues.values()].map(q => q.tail))
    },
    resolveDshChatKey,
  }
}
