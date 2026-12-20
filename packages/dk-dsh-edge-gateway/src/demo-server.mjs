#!/usr/bin/env node
// Local interactive preview server for the dk-dsh-bots mobile Web (PWA).
// Strictly binds 127.0.0.1:17910 (never touches tunnel port 17900 or ~/.dsh).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateToken, hashToken } from './auth.js'
import { createEdgeGatewayServer } from './server.js'

const HOST = '127.0.0.1'
const PORT = Number(process.env.DEMO_PORT || 17910)
const DEMO_TOKEN = process.env.DEMO_TOKEN || generateToken().raw
const print = text => process.stdout.write(`${text}\n`)

const encodeCursor = (sessionId, seq) =>
  Buffer.from(JSON.stringify({ s: sessionId, q: seq }), 'utf8').toString('base64url')

const decodeCursor = (raw) => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (typeof parsed?.s !== 'string' || parsed.s === '' || !Number.isInteger(parsed?.q) || parsed.q < -1) return null
    return { sessionId: parsed.s, afterSeq: parsed.q }
  } catch {
    return null
  }
}

const encodeOlderCursor = (sessionId, beforeSeq = null) => {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  return Buffer.from(
    JSON.stringify(beforeSeq === null || beforeSeq === undefined ? { d: 'b', s: sessionId } : { d: 'b', s: sessionId, b: beforeSeq }),
    'utf8',
  ).toString('base64url')
}

const decodeOlderCursor = (raw) => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (parsed?.d !== 'b' || typeof parsed?.s !== 'string' || parsed.s === '') return null
    if (parsed.b !== undefined && (!Number.isInteger(parsed.b) || parsed.b < 0)) return null
    return { sessionId: parsed.s, beforeSeq: parsed.b ?? null }
  } catch {
    return null
  }
}

function makeSeedHistory(count, startAt, intervalMs, prefix, baseSeq = 1) {
  const rows = []
  for (let i = 0; i < count; i += 1) {
    const isUser = i % 2 === 0
    const round = Math.floor(i / 2) + 1
    rows.push({
      seq: baseSeq + i,
      kind: isUser ? 'user' : 'bot',
      text: isUser
        ? `[${prefix} #${round}] 帮我确认第 ${round} 条历史记录可以按页回翻吗？`
        : `[${prefix} #${round}] 可以，这是第 ${round} 轮演示回复，走 \`before\` 游标按页加载，零跳动保留当前阅读位置。`,
      time: startAt + i * intervalMs,
    })
  }
  return rows
}

function createDemoBackend() {
  const listeners = new Set()
  const now = Date.now()
  const whaleS0 = makeSeedHistory(16, now - 3_600_000, 45_000, '旧对话段')
  const whaleS1History = makeSeedHistory(30, now - 1_800_000, 35_000, '当前段')
  const botDefs = [
    {
      id: 'whale',
      name: '小鲸助理',
      role: '日常问答',
      color: 'blue',
      avatarShape: 'whale',
      parts: [
        {
          sessionId: 'demo-whale-s0',
          startedAt: now - 3_600_000,
          messages: whaleS0,
        },
        {
          sessionId: 'demo-whale-s1',
          startedAt: now - 1_800_000,
          messages: [
            ...whaleS1History,
            {
              seq: 31,
              kind: 'user',
              text: '你好，介绍一下这个轻量移动版怎么用？',
              time: now - 180_000,
            },
            {
              seq: 32,
              kind: 'bot',
              text: [
                '## 欢迎使用 DK Bot 移动版',
                '',
                '这套页面直接由 `dk-dsh-bots` 内置网关提供，走**无状态 HTTPS 短连接**，不再依赖易断的 WebSocket 长连接。',
                '',
                '- **快问题**：12 秒内直接返回结果',
                '- **慢任务**：自动转后台并返回 `runId`，可切换应用等待 Bark 提醒',
                '- **选图直发**：底部相册按钮会自动压缩图片后随请求发出',
                '- **无限翻历史**：首屏显示最新 30 条，向上滑可跨 `/new` 对话段无限加载更早记录',
                '- **换段测试**：发送 `/new` 可体验 `sessionChanged` 新对话段分隔',
                '',
                '| 模式 | 触发方式 | 适用场景 |',
                '| :--- | :--- | :--- |',
                '| 同步短等 | 普通对话 | 问答、润色、总结 |',
                '| 异步后台 | `深度研究` 或含「慢」 | 调研、长分析 |',
                '| 插话打断 | 执行中点「插话打断」 | 及时纠偏方向 |',
                '',
                '```js',
                '// 示例：网关保持纯短连接契约',
                "const res = await fetch('/v1/bots/whale/turns', { method: 'POST' })",
                '```',
              ].join('\n'),
              time: now - 175_000,
            },
          ],
        },
      ],
    },
    {
      id: 'reviewer',
      name: '代码审阅',
      role: 'PR 检查',
      color: 'purple',
      avatarShape: 'hex',
      parts: [{
        sessionId: 'demo-reviewer-s1',
        startedAt: now - 300_000,
        messages: [
          {
            seq: 1,
            kind: 'bot',
            text: '贴一段代码或截屏发我，我会按 **正确性 / 安全 / 精简度** 三档给出短评。',
            time: now - 300_000,
          },
        ],
      }],
    },
    {
      id: 'digest',
      name: '日报整理',
      role: '总结归纳',
      color: 'emerald',
      avatarShape: 'leaf',
      parts: [{
        sessionId: 'demo-digest-s1',
        startedAt: now - 600_000,
        messages: [
          {
            seq: 1,
            kind: 'bot',
            text: '把零散要点甩给我，我帮你整理成可复制的 **今日结论 + 明日待办**。',
            time: now - 600_000,
          },
        ],
      }],
    },
    {
      id: 'research',
      name: '深度研究',
      role: '慢任务演示',
      color: 'amber',
      avatarShape: 'spark',
      parts: [{
        sessionId: 'demo-research-s1',
        startedAt: now - 900_000,
        messages: [
          {
            seq: 1,
            kind: 'bot',
            text: '发给我的消息会模拟 **18 秒后台任务**，让你完整体验：`12s 短等 → 202 转后台 → 轮询 / 插话打断 / 停止 / Bark 推送`。',
            time: now - 900_000,
          },
        ],
      }],
    },
  ]

  const headPartOf = bot => bot.parts.at(-1)
  const state = new Map(botDefs.map(def => {
    const head = def.parts.at(-1)
    return [def.id, {
      ...def,
      sessionId: head.sessionId,
      segIndex: def.parts.length - 1,
      seq: head.messages.at(-1)?.seq ?? 0,
      running: false,
      activeTimer: null,
      activeTurn: null,
      turnCounter: 1,
      steeredNotes: [],
    }]
  }))

  const emit = (event) => {
    for (const fn of listeners) fn(event)
  }

  const lastPreviewOf = (bot) => {
    const last = headPartOf(bot)?.messages.at(-1)
    if (!last?.text) return ''
    return last.text.replace(/\s+/g, ' ').replace(/[#*`|>]/g, '').trim().slice(0, 48)
  }

  const viewOf = (bot) => ({
    id: bot.id,
    name: bot.name,
    role: bot.role,
    color: bot.color,
    avatarShape: bot.avatarShape,
    running: bot.running,
    lastPreview: lastPreviewOf(bot),
    cursor: encodeCursor(bot.sessionId, bot.seq),
  })

  const scanBackwardDemo = (parts, startPartIndex, startBeforeSeq, limit) => {
    const result = []
    let collected = 0
    let olderCursor = null
    let newestPartWithItems = null
    for (let idx = startPartIndex; idx >= 0 && collected < limit; idx -= 1) {
      const part = parts[idx]
      const before = idx === startPartIndex && Number.isInteger(startBeforeSeq) ? startBeforeSeq : undefined
      const eligible = part.messages
        .filter(m => before === undefined || m.seq < before)
        .map(m => ({ ...m, id: `${part.sessionId}:${m.kind}:${m.seq}`, sessionId: part.sessionId }))
      if (eligible.length === 0) continue
      const remaining = limit - collected
      if (eligible.length >= remaining) {
        const sliceStart = eligible.length - remaining
        const chosen = eligible.slice(sliceStart)
        if (newestPartWithItems !== null) {
          result.unshift({
            id: `divider:${newestPartWithItems.sessionId}`,
            kind: 'divider',
            sessionId: newestPartWithItems.sessionId,
            seq: null,
            turn: null,
            text: '已开启新对话段',
            time: newestPartWithItems.startedAt,
          })
        }
        result.unshift(...chosen)
        collected += chosen.length
        newestPartWithItems = part
        if (sliceStart > 0) {
          olderCursor = encodeOlderCursor(part.sessionId, chosen[0].seq)
        } else {
          olderCursor = idx > 0 ? encodeOlderCursor(parts[idx - 1].sessionId, null) : null
        }
        break
      }
      if (newestPartWithItems !== null) {
        result.unshift({
          id: `divider:${newestPartWithItems.sessionId}`,
          kind: 'divider',
          sessionId: newestPartWithItems.sessionId,
          seq: null,
          turn: null,
          text: '已开启新对话段',
          time: newestPartWithItems.startedAt,
        })
      }
      result.unshift(...eligible)
      collected += eligible.length
      newestPartWithItems = part
    }
    return { items: result, olderCursor }
  }

  const backend = {
    kind: 'demo',
    apiVersion: 1,
    getHostState: () => ({ writable: true, readOnlyReason: null, revision: 1 }),
    onWriteLeaseChanged: () => () => {},
    listBots: async () => [...state.values()].map(viewOf),
    getBot: async (id) => {
      const bot = state.get(id)
      return bot ? viewOf(bot) : null
    },
    sendMessage: async ({ botId, text = '', images = [], requestId, mode = 'queue' }) => {
      const bot = state.get(botId)
      if (!bot) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })

      const trimmed = text.trim()
      if (trimmed === '/new') {
        bot.segIndex += 1
        bot.sessionId = `demo-${bot.id}-s${bot.segIndex}`
        bot.seq = 1
        const newMsg = {
          seq: 1,
          kind: 'bot',
          text: `已切换到新对话段 **${bot.sessionId}**。下一次增量同步会展示换段分隔线。`,
          time: Date.now(),
        }
        bot.parts.push({ sessionId: bot.sessionId, startedAt: newMsg.time, messages: [newMsg] })
        setTimeout(() => {
          emit({
            type: 'turn.completed',
            botId: bot.id,
            sessionId: bot.sessionId,
            turn: ++bot.turnCounter,
            requestIds: [requestId],
            reply: newMsg.text,
            seq: 1,
          })
        }, 120)
        return { botId: bot.id, sessionId: bot.sessionId, requestId, alreadyAdmitted: false, durable: true }
      }

      const head = headPartOf(bot)
      if (mode === 'steer' && bot.running) {
        bot.steeredNotes.push(trimmed || '[补充图片]')
        const steerSeq = ++bot.seq
        head.messages.push({
          seq: steerSeq,
          kind: 'user',
          text: trimmed || '(补充图片)',
          ...(images.length > 0 ? { imageCount: images.length } : {}),
          requestId,
          time: Date.now(),
        })
        if (bot.activeTimer) {
          clearTimeout(bot.activeTimer)
          bot.activeTimer = null
        }
        const activeTurn = bot.activeTurn
        bot.activeTimer = setTimeout(() => {
          const reply = [
            '### 已按你的插话调整方向',
            '',
            `收到补充要求：**${bot.steeredNotes.join(' / ')}**`,
            '',
            '- 保留了上一轮分析主线',
            '- 已优先聚焦你刚补充的要点',
          ].join('\n')
          bot.seq += 1
          head.messages.push({ seq: bot.seq, kind: 'bot', text: reply, time: Date.now() })
          bot.running = false
          bot.activeTimer = null
          bot.activeTurn = null
          bot.steeredNotes = []
          emit({
            type: 'turn.completed',
            botId: bot.id,
            sessionId: bot.sessionId,
            turn: activeTurn?.turn ?? bot.turnCounter,
            requestIds: activeTurn ? [...activeTurn.requestIds, requestId] : [requestId],
            reply,
            seq: bot.seq,
          })
        }, 600)
        return { botId: bot.id, sessionId: bot.sessionId, requestId, alreadyAdmitted: false, durable: true }
      }

      const userSeq = ++bot.seq
      head.messages.push({
        seq: userSeq,
        kind: 'user',
        text: trimmed,
        ...(images.length > 0 ? { imageCount: images.length } : {}),
        requestId,
        time: Date.now(),
      })

      const isSlow = bot.id === 'research' || /慢|长任务|异步/.test(trimmed)
      const delayMs = isSlow ? 18_000 : 350
      const turn = ++bot.turnCounter
      bot.running = true
      bot.activeTurn = { turn, requestIds: [requestId] }
      emit({ type: 'turn.started', botId: bot.id, sessionId: bot.sessionId, turn, requestIds: [requestId], seq: userSeq })

      const imageNote = images.length > 0
        ? `\n\n> 已收到 **${images.length}** 张压缩图片（约 **${Math.round(Buffer.from(images[0].data, 'base64').length / 1024)} KB**，\`${images[0].mediaType}\`）。`
        : ''

      bot.activeTimer = setTimeout(() => {
        const reply = isSlow
          ? [
            '### 后台任务已完成',
            '',
            `针对「${trimmed || '图片分析'}」的整理结果：`,
            '',
            '1. 已模拟超过 12 秒短等阈值，网关返回 `202` 转后台。',
            '2. 期间切走锁屏或刷新页面，均可凭 `runId` / 游标无缝取回。',
            '3. 若配置了私有 Bark，此时会收到完成提醒并可一键跳回此对话。',
            imageNote,
          ].filter(Boolean).join('\n')
          : [
            `**[${bot.name} 演示回复]**`,
            '',
            trimmed ? `你说：「${trimmed}」` : '收到你的图片。',
            '',
            '- 这条回复在 `12s` 同步短等窗口内直接 `200` 返回。',
            '- 如需体验 `202` 异步后台任务，切到 **深度研究** 或在消息里带「慢」字。',
            imageNote,
          ].filter(Boolean).join('\n')
        bot.seq += 1
        head.messages.push({ seq: bot.seq, kind: 'bot', text: reply, time: Date.now() })
        bot.running = false
        bot.activeTimer = null
        bot.activeTurn = null
        bot.steeredNotes = []
        emit({
          type: 'turn.completed',
          botId: bot.id,
          sessionId: bot.sessionId,
          turn,
          requestIds: [requestId],
          reply,
          seq: bot.seq,
        })
      }, delayMs)

      return { botId: bot.id, sessionId: bot.sessionId, requestId, alreadyAdmitted: false, durable: true }
    },
    stopBot: async (botId) => {
      const bot = state.get(botId)
      if (!bot) return false
      if (bot.activeTimer) {
        clearTimeout(bot.activeTimer)
        bot.activeTimer = null
      }
      const prev = bot.activeTurn
      bot.running = false
      bot.activeTurn = null
      bot.steeredNotes = []
      if (prev) {
        emit({
          type: 'turn.stopped',
          botId: bot.id,
          sessionId: bot.sessionId,
          turn: prev.turn,
          requestIds: prev.requestIds,
          reply: '',
          seq: bot.seq,
        })
      }
      return true
    },
    listMessagesAfter: async (botId, { cursor, before, limit = 30 } = {}) => {
      const bot = state.get(botId)
      if (!bot) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found', status: 404 })
      if (cursor && before) {
        throw Object.assign(new Error('Cannot combine after and before cursors'), { code: 'bot/invalid', status: 400 })
      }
      const head = headPartOf(bot)
      const clampedLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 30))

      // Mode B: backward pagination
      if (before) {
        const decodedBefore = decodeOlderCursor(before)
        if (!decodedBefore) throw Object.assign(new Error('Invalid cursor'), { code: 'bot/invalid', status: 400 })
        const startIdx = bot.parts.findIndex(part => part.sessionId === decodedBefore.sessionId)
        if (startIdx === -1) {
          return {
            botId: bot.id,
            sessionId: bot.sessionId,
            sessionChanged: false,
            items: [],
            cursor: encodeCursor(bot.sessionId, bot.seq),
            hasMore: false,
            olderCursor: null,
            hasOlder: false,
            running: bot.running,
          }
        }
        const scanned = scanBackwardDemo(bot.parts, startIdx, decodedBefore.beforeSeq, clampedLimit)
        return {
          botId: bot.id,
          sessionId: bot.sessionId,
          sessionChanged: false,
          items: scanned.items,
          cursor: encodeCursor(bot.sessionId, bot.seq),
          hasMore: false,
          olderCursor: scanned.olderCursor,
          hasOlder: scanned.olderCursor !== null,
          running: bot.running,
        }
      }

      // Mode A: initial load (latest `limit` messages across parts)
      if (!cursor) {
        const scanned = scanBackwardDemo(bot.parts, bot.parts.length - 1, null, clampedLimit)
        return {
          botId: bot.id,
          sessionId: bot.sessionId,
          sessionChanged: false,
          items: scanned.items,
          cursor: encodeCursor(bot.sessionId, bot.seq),
          hasMore: false,
          olderCursor: scanned.olderCursor,
          hasOlder: scanned.olderCursor !== null,
          running: bot.running,
        }
      }

      // Mode C: forward incremental delta
      const decoded = decodeCursor(cursor)
      if (!decoded) throw Object.assign(new Error('Invalid cursor'), { code: 'bot/invalid', status: 400 })
      const sessionChanged = decoded.sessionId !== bot.sessionId
      const afterSeq = sessionChanged ? -1 : decoded.afterSeq
      const filtered = head.messages.filter(m => m.seq > afterSeq)
      const items = filtered.slice(0, clampedLimit).map(m => ({ ...m, id: `${bot.sessionId}:${m.kind}:${m.seq}`, sessionId: bot.sessionId }))
      const nextSeq = items.length > 0 ? items.at(-1).seq : Math.max(afterSeq, bot.seq)
      return {
        botId: bot.id,
        sessionId: bot.sessionId,
        sessionChanged,
        items,
        cursor: encodeCursor(bot.sessionId, nextSeq),
        hasMore: filtered.length > clampedLimit,
        olderCursor: null,
        hasOlder: false,
        running: bot.running,
      }
    },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }

  return backend
}

const tempDir = mkdtempSync(join(tmpdir(), 'dk-edge-demo-'))
const gw = createEdgeGatewayServer({
  dbPath: join(tempDir, 'gateway.sqlite'),
  backend: createDemoBackend(),
  host: HOST,
  port: PORT,
  allowInsecureLoopbackPush: true,
  fetchFn: async (url, init) => {
    print(`[demo-bark] POST ${url} ${init?.body ?? ''}`)
    return { ok: true, status: 200 }
  },
  info: (fmt, ...args) => print(fmt.replace(/%s/g, () => args.shift()).replace(/%d/g, () => args.shift())),
  warn: (fmt, ...args) => console.warn(fmt.replace(/%s/g, () => args.shift()).replace(/%d/g, () => args.shift())),
})

gw.store.createUser({ id: 'demo', name: 'Demo User' })
gw.store.createToken({
  id: 'tok_demo',
  userId: 'demo',
  label: 'local-preview',
  tokenHash: hashToken(DEMO_TOKEN),
  tokenPrefix: DEMO_TOKEN.slice(0, 17),
})
for (const botId of ['whale', 'reviewer', 'digest', 'research']) {
  gw.store.grantBot({ userId: 'demo', botId })
}

const boundPort = await gw.start()
print('')
print(`DK Bot Mobile PWA Demo: http://${HOST}:${boundPort}/`)
print(`Demo Bearer Token:      ${DEMO_TOKEN}`)
print(`Temp DB (isolated):     ${tempDir}`)
print('')

const shutdown = async () => {
  await gw.close()
  rmSync(tempDir, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
