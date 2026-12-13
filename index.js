/**
 * Stage 0 probe host plugin for `dk-dsh-bots`.
 * Verifies isolated preset mounting (`dk-bot` vs untouched `standard`),
 * live `dk-bot` session creation & atomic handoff, and built-in `node:sqlite`
 * FTS5 `trigram` Chinese substring recall on DSH 0.3.0-rc.1.
 *
 * @module dk-dsh-bots
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const PROBE_KEY = Symbol.for('dk-dsh-bots.probe')
const ROUTE_BASE = '/api/dk-dsh-bots/probe'
const SELF_TEST_TRIGGERED = Symbol('dk-dsh-bots.selfTestTriggered')

export const name = 'dk-dsh-bots'
export const inject = ['connection', 'agents', 'sessions']

/** Read shared probe telemetry written by `dk-dsh-bots/steward`. */
function readStewardTelemetry() {
  return globalThis[PROBE_KEY] ?? {
    stewardActivatedCount: 0,
    lastActivatedAt: null,
    compactionOwner: null,
    hooksRegistered: [],
    observedEvents: [],
  }
}

/** Verify `node:sqlite` FTS5 `trigram` substring search in-process. */
function verifySqliteTrigram(sampleRows, queryText) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE VIRTUAL TABLE chat_fts USING fts5(
        session_id UNINDEXED,
        role UNINDEXED,
        body,
        tokenize='trigram'
      );
    `)
    const insert = db.prepare('INSERT INTO chat_fts (session_id, role, body) VALUES (?, ?, ?)')
    for (const row of sampleRows) {
      insert.run(row.sessionId, row.role, row.body)
    }
    const stmt = db.prepare(
      'SELECT session_id AS sessionId, role, body FROM chat_fts WHERE chat_fts MATCH ? LIMIT 10',
    )
    const hits = stmt.all(queryText).map(row => ({
      sessionId: row.sessionId,
      role: row.role,
      body: row.body,
    }))
    return { ok: true, nodeVersion: process.version, hits }
  } finally {
    db.close()
  }
}

/** Extract concatenated text blocks from a derived DSH message. */
function extractMessageText(message) {
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** Build a valid `user/message` SessionEvent payload. */
function makeUserMessage(text, source = { kind: 'user' }) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }
}

/** Build a valid `assistant/message` SessionEvent payload. */
function makeAssistantMessage(text) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: {
      kind: 'model',
      provider: 'probe-local',
      model: 'probe-model',
    },
  }
}

/** Append one complete synthetic turn to a live DSH Session and flush it. */
async function appendSyntheticTurn(sessions, session, userText, assistantText, source) {
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', makeUserMessage(userText, source), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: makeAssistantMessage(assistantText),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const flushed = await sessions.flush(session)
  return {
    flushed,
    messages: session.deriveMessages(),
  }
}

/** Read body JSON safely from a Web Request. */
async function readJsonBody(request) {
  try {
    const raw = await request.text()
    if (raw.trim().length === 0) return {}
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** Write JSON atomically (temp file + rename) for probe verification reports. */
async function writeAtomicJson(targetPath, data) {
  await mkdir(dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${process.pid}.tmp`
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(tempPath, targetPath)
}

/**
 * Activate Stage 0 probe host routes and optional isolated self-test hook.
 * @param {import('@deepseek-ai/cordis').Context} ctx - DSH Host plugin context.
 */
export function apply(ctx) {
  const bots = [
    {
      id: 'main-bot',
      name: 'Main Bot',
      role: '全局统筹与日常对话助手',
      isMain: true,
      avatarId: 'pebble',
      ink: 'teal',
      needsYouCount: 0,
      currentSessionId: null,
      pastSessionIds: [],
      segmentEpoch: 1,
      contextRatio: 0.22,
    },
    {
      id: 'research-bot',
      name: 'Research Bot',
      role: 'Deep research & codebase review',
      isMain: false,
      avatarId: 'sprout',
      ink: 'moss',
      needsYouCount: 1,
      currentSessionId: null,
      pastSessionIds: [],
      segmentEpoch: 1,
      contextRatio: 0.42,
    },
    {
      id: 'writer-bot',
      name: 'Writer Bot',
      role: 'Notes & synthesis',
      isMain: false,
      avatarId: 'cloud',
      ink: 'violet',
      needsYouCount: 0,
      currentSessionId: null,
      pastSessionIds: [],
      segmentEpoch: 1,
      contextRatio: 0.18,
    },
    {
      id: 'repo-watcher',
      name: 'Repo Watcher',
      role: '代码仓只读巡检与提醒',
      isMain: false,
      avatarId: 'radar',
      ink: 'slate',
      needsYouCount: 1,
      currentSessionId: null,
      pastSessionIds: [],
      segmentEpoch: 1,
      contextRatio: 0.31,
    },
  ]

  /** In-memory transcript cache for the probe handoff/FTS5 endpoint. */
  const sessionArchive = new Map()
  const hostObservedEvents = []
  let latestAgentPresets = ctx.get?.('agentPresets')

  if (typeof ctx.on === 'function') {
    const offSessionEvent = ctx.on('session/event', (session, event) => {
      if (session?.header?.agentPreset !== 'dk-bot') return
      hostObservedEvents.push({
        time: Date.now(),
        sessionId: String(session.id),
        type: String(event?.type ?? 'unknown'),
      })
      if (hostObservedEvents.length > 50) {
        hostObservedEvents.splice(0, hostObservedEvents.length - 50)
      }
    })
    ctx.effect?.(() => offSessionEvent, 'dk-dsh-bots: host session/event observer')
  }

  const getBot = botId => bots.find(b => b.id === botId) ?? bots.find(b => b.id === 'research-bot') ?? bots[0]

  const mountPresetForAgent = (presetId) => async (agentCtx) => {
    const presetsService = latestAgentPresets ?? ctx.get?.('agentPresets')
    if (presetsService && typeof presetsService.mount === 'function') {
      await presetsService.mount(agentCtx, presetId)
    }
  }

  const snapshotStatus = async () => {
    const steward = readStewardTelemetry()
    const presetsService = latestAgentPresets ?? ctx.get?.('agentPresets')
    let presets = []
    if (presetsService && typeof presetsService.list === 'function') {
      try {
        presets = await presetsService.list()
      } catch (error) {
        presets = [{ id: 'error', diagnostic: error instanceof Error ? error.message : String(error) }]
      }
    }
    const dkBot = presets.find(p => p.id === 'dk-bot')
    const standard = presets.find(p => p.id === 'standard')
    const sqliteCheck = verifySqliteTrigram(
      [{ sessionId: 'probe-check', role: 'user', body: '前天为什么否决方案B' }],
      '否决方案',
    )
    return {
      ok: true,
      plugin: name,
      dshNodeVersion: process.version,
      sqliteFts5Trigram: sqliteCheck.ok && sqliteCheck.hits.length === 1,
      dkBotPresetReady: Boolean(dkBot && !dkBot.diagnostic),
      dkBotDiagnostic: dkBot?.diagnostic ?? null,
      standardPresetIntact: Boolean(standard && !standard.diagnostic),
      standardDiagnostic: standard?.diagnostic ?? null,
      presets: presets.map(p => ({
        id: p.id,
        name: p.name ?? p.id,
        diagnostic: p.diagnostic ?? null,
      })),
      steward,
      bots: bots.map(b => ({ ...b, pastSessionIds: [...b.pastSessionIds] })),
    }
  }

  const createBotSession = async ({ botId, userText, assistantText }) => {
    const bot = getBot(botId)
    const sessionId = randomUUID()
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd: process.cwd(),
        agentPreset: 'dk-bot',
      },
      setup: mountPresetForAgent('dk-bot'),
    })
    try {
      const presetsService = latestAgentPresets ?? ctx.get?.('agentPresets')
      const composedPreset = presetsService?.composedPreset?.(handle.agent.ctx) ?? null
      const compactionService = presetsService?.serviceFor?.(handle.agent, 'compaction')
      const compactionOwner = compactionService?.owner ?? null

      const session = handle.agent.session
      const { flushed, messages } = await appendSyntheticTurn(
        ctx.sessions,
        session,
        userText ?? '我们讨论方案 A 和方案 B，因为方案 B 缺少离线纠偏能力，我们决定否决方案 B。',
        assistantText ?? '已记录结论：方案 B 因缺少离线纠偏能力而被否决，后续沿用方案 A。',
      )
      const indexedRows = messages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ sessionId, role: m.role, body: extractMessageText(m) }))
      sessionArchive.set(sessionId, indexedRows)

      if (bot.currentSessionId && bot.currentSessionId !== sessionId) {
        bot.pastSessionIds.push(bot.currentSessionId)
      }
      bot.currentSessionId = sessionId

      return {
        ok: true,
        botId: bot.id,
        sessionId,
        presetId: 'dk-bot',
        composedPreset,
        compactionOwner,
        flushed,
        messageCount: messages.length,
        steward: readStewardTelemetry(),
      }
    } finally {
      await handle.dispose()
    }
  }

  const handoffBotSession = async ({ botId, fromSessionId, query }) => {
    const bot = getBot(botId)
    const sourceId = fromSessionId ?? bot.currentSessionId
    if (!sourceId) {
      throw new Error('No source session exists for handoff; create a dk-bot session first')
    }
    const toSessionId = randomUUID()
    const handle = await ctx.agents.create({
      sessionId: toSessionId,
      meta: {
        cwd: process.cwd(),
        agentPreset: 'dk-bot',
      },
      setup: mountPresetForAgent('dk-bot'),
    })
    try {
      const presetsService = latestAgentPresets ?? ctx.get?.('agentPresets')
      const composedPreset = presetsService?.composedPreset?.(handle.agent.ctx) ?? null
      const compactionOwner = presetsService?.serviceFor?.(handle.agent, 'compaction')?.owner ?? null
      const session = handle.agent.session
      const handoffSummary = `[Handoff from ${sourceId}] 上一段已确认采用方案 A，早期方案 B 讨论与工具明细均已归档，可通过历史回查追溯。`
      const { flushed, messages } = await appendSyntheticTurn(
        ctx.sessions,
        session,
        handoffSummary,
        '已接收上一段交接摘要，需要追溯早期细节时可回查原文。',
        { kind: 'user', form: 'recall' },
      )

      const sourceRows = sessionArchive.get(sourceId) ?? []
      const targetRows = messages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ sessionId: toSessionId, role: m.role, body: extractMessageText(m) }))
      sessionArchive.set(toSessionId, targetRows)

      const allRows = [...sourceRows, ...targetRows]
      const recall = verifySqliteTrigram(allRows, query || '否决方案')

      if (!bot.pastSessionIds.includes(sourceId)) {
        bot.pastSessionIds.push(sourceId)
      }
      bot.currentSessionId = toSessionId
      bot.segmentEpoch = (bot.segmentEpoch ?? 1) + 1
      bot.contextRatio = 0.14

      return {
        ok: true,
        botId: bot.id,
        fromSessionId: sourceId,
        toSessionId,
        composedPreset,
        compactionOwner,
        flushed,
        newSessionMessageCount: messages.length,
        query: query || '否决方案',
        recalledHits: recall.hits,
      }
    } finally {
      await handle.dispose()
    }
  }

  // Register same-origin JSON probe routes for the Client workbench & sidebar.
  const registerRoute = (subPath, method, handler) => {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `${ROUTE_BASE}/${subPath}`,
      methods: [method],
      ...(method === 'POST' ? { requestBody: 'buffered' } : {}),
      fetch: handler,
    }), `dk-dsh-bots: route ${method} ${subPath}`)
  }

  registerRoute('status', 'GET', async () => Response.json(await snapshotStatus()))

  registerRoute('create-bot', 'POST', async (request) => {
    const body = await readJsonBody(request)
    if (body === null) return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 })
    const nameStr = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '协作助手'
    const slug = nameStr.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bot'
    const id = bots.some(b => b.id === slug) ? `${slug}-${Date.now().toString(36)}` : slug
    const bot = {
      id,
      name: nameStr,
      role: typeof body.role === 'string' && body.role.trim() ? body.role.trim() : '专项协作助手',
      isMain: false,
      avatarId: typeof body.avatarId === 'string' && body.avatarId.trim() ? body.avatarId.trim() : 'pebble',
      ink: typeof body.ink === 'string' && body.ink.trim() ? body.ink.trim() : 'teal',
      needsYouCount: 0,
      currentSessionId: null,
      pastSessionIds: [],
      segmentEpoch: 1,
      contextRatio: 0.10,
    }
    bots.push(bot)
    return Response.json({ ok: true, bot, status: await snapshotStatus() })
  })

  registerRoute('create-bot-session', 'POST', async (request) => {
    const body = await readJsonBody(request)
    if (body === null) return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 })
    try {
      const created = await createBotSession({
        botId: typeof body.botId === 'string' ? body.botId : 'research-bot',
        userText: typeof body.userText === 'string' ? body.userText : undefined,
        assistantText: typeof body.assistantText === 'string' ? body.assistantText : undefined,
      })
      return Response.json({ ...created, status: await snapshotStatus() })
    } catch (error) {
      return Response.json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      )
    }
  })

  registerRoute('handoff', 'POST', async (request) => {
    const body = await readJsonBody(request)
    if (body === null) return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 })
    try {
      const handed = await handoffBotSession({
        botId: typeof body.botId === 'string' ? body.botId : 'research-bot',
        fromSessionId: typeof body.fromSessionId === 'string' ? body.fromSessionId : undefined,
        query: typeof body.query === 'string' ? body.query : '否决方案',
      })
      return Response.json({ ...handed, status: await snapshotStatus() })
    } catch (error) {
      return Response.json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      )
    }
  })

  // Track `agentPresets` optionally and execute isolated Stage 0 self-test if requested.
  const runSelfTestIfConfigured = async () => {
    const reportPath = process.env.DK_DSH_BOTS_PROBE_SELF_TEST
    if (!reportPath || globalThis[SELF_TEST_TRIGGERED]) return
    globalThis[SELF_TEST_TRIGGERED] = true

    let report
    try {
      let before = await snapshotStatus()
      const waitDeadline = Date.now() + 5000
      while ((!before.dkBotPresetReady || !before.standardPresetIntact) && Date.now() < waitDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
        before = await snapshotStatus()
      }
      const session1 = await createBotSession({ botId: 'research-bot' })
      const handoff = await handoffBotSession({
        botId: 'research-bot',
        fromSessionId: session1.sessionId,
        query: '否决方案',
      })

      // Control check: verify a `standard` agent keeps stock `BasicCompactionEngine`.
      const stdHandle = await ctx.agents.create({
        sessionId: randomUUID(),
        meta: { cwd: process.cwd(), agentPreset: 'standard' },
        setup: mountPresetForAgent('standard'),
      })
      let standardControl
      try {
        const presetsService = latestAgentPresets ?? ctx.get?.('agentPresets')
        const stdCompaction = presetsService?.serviceFor?.(stdHandle.agent, 'compaction')
        standardControl = {
          composedPreset: presetsService?.composedPreset?.(stdHandle.agent.ctx) ?? null,
          compactionClass: stdCompaction?.constructor?.name ?? null,
          compactionOwner: stdCompaction?.owner ?? null,
        }
      } finally {
        await stdHandle.dispose()
      }

      const after = await snapshotStatus()
      const hostObservedEventTypes = [...new Set(hostObservedEvents.map(e => e.type))]
      const observedEventTypes = [...new Set(after.steward.observedEvents.map(e => e.type))]
      const checks = {
        dkBotPresetReady: after.dkBotPresetReady,
        standardPresetIntact: after.standardPresetIntact,
        stewardActivated: after.steward.stewardActivatedCount >= 1,
        stewardOwner: after.steward.compactionOwner === 'dk-dsh-bots/steward',
        session1Preset: session1.composedPreset === 'dk-bot',
        session1CompactionOwner: session1.compactionOwner === 'dk-dsh-bots/steward',
        handoffPreset: handoff.composedPreset === 'dk-bot',
        handoffCompactionOwner: handoff.compactionOwner === 'dk-dsh-bots/steward',
        standardPreset: standardControl.composedPreset === 'standard',
        standardCompactionClass: standardControl.compactionClass === 'BasicCompactionEngine',
        hostObservedUserMsg: hostObservedEventTypes.includes('user/message'),
        stewardObservedUserMsg: observedEventTypes.includes('session/event:user/message'),
        session1Flushed: Boolean(session1.flushed && session1.messageCount >= 2),
        handoffFlushed: Boolean(handoff.flushed && handoff.toSessionId !== handoff.fromSessionId),
        fts5RecalledSegment1: handoff.recalledHits.some(hit => hit.sessionId === session1.sessionId),
      }
      const ok = Object.values(checks).every(Boolean)
      report = {
        ok,
        checks,
        dshNodeVersion: process.version,
        dkBotPresetReady: after.dkBotPresetReady,
        dkBotDiagnostic: after.dkBotDiagnostic,
        standardPresetIntact: after.standardPresetIntact,
        standardDiagnostic: after.standardDiagnostic,
        presets: after.presets,
        stewardActivatedCount: after.steward.stewardActivatedCount,
        compactionOwner: after.steward.compactionOwner,
        observedEventCount: after.steward.observedEvents.length,
        observedEventTypes,
        hostObservedEventCount: hostObservedEvents.length,
        hostObservedEventTypes,
        standardControl,
        session1: {
          id: session1.sessionId,
          composedPreset: session1.composedPreset,
          compactionOwner: session1.compactionOwner,
          flushed: session1.flushed,
          messageCount: session1.messageCount,
        },
        handoff: {
          fromSessionId: handoff.fromSessionId,
          toSessionId: handoff.toSessionId,
          composedPreset: handoff.composedPreset,
          compactionOwner: handoff.compactionOwner,
          flushed: handoff.flushed,
          recalledHits: handoff.recalledHits,
        },
      }
    } catch (error) {
      report = {
        ok: false,
        error: error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error),
        steward: readStewardTelemetry(),
      }
    }

    try {
      await writeAtomicJson(reportPath, report)
    } catch (writeError) {
      ctx.logger?.warn?.('dk-dsh-bots: failed to write probe report: %o', writeError)
    }
  }

  if (typeof ctx.inject === 'function') {
    const handle = ctx.inject(['agentPresets'], (scoped) => {
      latestAgentPresets = scoped.agentPresets
      void runSelfTestIfConfigured()
      return () => {
        if (latestAgentPresets === scoped.agentPresets) latestAgentPresets = undefined
      }
    })
    ctx.effect(() => () => { void handle?.dispose?.() }, 'dk-dsh-bots: agentPresets observer')
  } else if (latestAgentPresets) {
    void runSelfTestIfConfigured()
  }
}

export default { name, inject, apply }
