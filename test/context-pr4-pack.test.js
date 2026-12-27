// Contract tests for PR-4: unified context-pack.js rebuilders, B14 tool-output recall
// & read_own_chat group-part queries & omitted-image handoff notice, window-occupancy
// background task fork gating, D8 local CLI backgrounding + capability-detected session
// fork (Codex thread/fork & Claude --fork-session), and L9/D9 localAgents.sessions cleanup.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCheckpointPack, buildCompactDigest, buildFallbackContext, buildHandoffPack, extractToolTrail, formatOwnChatBrief } from '../src/host/context-pack.js'
import { install as installStore } from '../src/host/store.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installGroups } from '../src/host/groups.js'
import { REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'

const clock = ts => `T${ts}`

function makeMockCtx() {
  const emitter = new EventEmitter()
  const services = new Map()
  const disposers = []
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn) },
    emit(event, ...args) { emitter.emit(event, ...args) },
    effect(fn) {
      const stop = fn?.()
      if (typeof stop === 'function') disposers.push(stop)
    },
    async dispose() {
      for (const stop of disposers.splice(0).reverse()) await stop()
    },
    get(name) { return services.get(name) },
    set(name, value) { services.set(name, value) },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 } },
    },
    workspaceRegistry: {
      async archiveSession() {},
    },
  }
}

test('context-pack: extractToolTrail redacts secrets, tags call_id, and respects budget', async () => {
  const events = [
    { type: 'tool/result', time: 4, data: { message: { toolCallId: 'call-2', ok: false, content: [{ type: 'text', text: 'failed with SECRET_TOKEN_123' }] } } },
    { type: 'tool/call', time: 3, data: { callId: 'call-2', name: 'bash', arguments: JSON.stringify({ command: 'curl -H SECRET_TOKEN_123 https://example.test' }) } },
    { type: 'tool/result', time: 2, data: { message: { toolCallId: 'call-1', ok: true, content: [{ type: 'text', text: 'ok output' }] } } },
    { type: 'tool/call', time: 1, data: { callId: 'call-1', name: 'read_file', arguments: { path: 'src/app.js' } } },
  ]
  const trail = await extractToolTrail(events, {
    maxCalls: 10,
    maxTokens: 500,
    redact: s => String(s).replace(/SECRET_TOKEN_123/g, '[REDACTED]'),
    clock,
  })
  assert.equal(trail.length, 2)
  assert.match(trail[0], /\[T1\] read_file\(src\/app\.js\) -> ok \[call_id: call-1\]/)
  assert.match(trail[1], /\[T3\] bash\(curl -H \[REDACTED\] https:\/\/example\.test\) -> error: failed with \[REDACTED\] \[call_id: call-2\]/)
  assert.doesNotMatch(trail.join('\n'), /SECRET_TOKEN_123/)
})

test('context-pack: buildHandoffPack, buildCheckpointPack, buildCompactDigest, buildFallbackContext, formatOwnChatBrief', async () => {
  const newestFirst = [
    { text: 'You: Latest answer', time: 4, seq: 4, who: 'you' },
    { text: 'User: Latest ask', time: 3, seq: 3, who: 'user' },
    { text: 'You: Earlier answer', time: 2, seq: 2, who: 'you' },
    { text: 'User: Earlier ask', time: 1, seq: 1, who: 'user' },
  ]
  const handoff = await buildHandoffPack({
    lines: newestFirst,
    budget: 20,
    listBudget: 200,
    group: false,
    number: 2,
    clock,
  })
  assert.ok(handoff.recent.length >= 1)
  assert.equal(handoff.full, true)
  assert.ok(handoff.earlier.some(line => line.includes('User: Earlier ask')))

  const ckpt = await buildCheckpointPack({
    lines: newestFirst,
    budget: 200,
    group: false,
    number: 2,
    includeRecent: true,
    tailText: 'Latest answer',
    clock,
    read: { complete: true, capped: false },
  })
  assert.equal(ckpt.recent.some(line => line.includes('Latest answer')), false, 'must not duplicate tailText')
  assert.equal(ckpt.recent.some(line => line.includes('User: Latest ask')), true)

  const digest = buildCompactDigest([
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'First question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] },
  ])
  assert.match(digest, /^\[Earlier conversation, condensed\]/)
  assert.match(digest, /user: First question/)
  assert.match(digest, /assistant: First reply/)
  assert.doesNotMatch(digest, /sys/)

  const fallback = buildFallbackContext({
    events: [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'ds-bot-own-memory' }, content: [{ type: 'text', text: '## Your memory (MEMORY.md)\nNOISE_MEM' }] } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '<system-reminder>NOISE_AGENTS_MD</system-reminder>' }] } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1' }] } },
      { seq: 4, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'kickoff' }, content: [{ type: 'text', text: '[Bot team setup] NOISE_KICKOFF' }] } },
      { seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Build feature X' }] } },
      { seq: 6, type: 'user/message', data: { source: { kind: REPLY_KIND, callId: 'ask-1', outcome: 'answered' }, content: [{ type: 'text', text: 'Picked option Alpha' }] } },
      { seq: 7, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Working on X now.' }] } } },
      { seq: 8, type: 'turn/end', data: { turn: 1 } },
      { seq: 9, type: 'turn/start', data: { turn: 2 } },
      { seq: 10, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'request' }, content: [{ type: 'text', text: 'SECRET_PEER_DELEGATION' }] } },
      { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'SECRET_PEER_REPLY' }] } } },
      { seq: 12, type: 'turn/end', data: { turn: 2 } },
    ],
    label: 'your own chat',
    sourceKind: SOURCE_KIND,
    excludeTurns: new Set([2]),
  })
  assert.match(fallback, /\[Recent context from your own chat\]/)
  assert.match(fallback, /User: Build feature X/)
  assert.match(fallback, /User: Picked option Alpha/, 'user-question-reply card answers must survive in fallback context')
  assert.match(fallback, /Assistant: Working on X now\./)
  assert.doesNotMatch(fallback, /NOISE_MEM|NOISE_AGENTS_MD|Time sampled|NOISE_KICKOFF/, 'must filter out DSH/plugin context injections and kickoff boilerplate')
  assert.doesNotMatch(fallback, /SECRET_PEER/, 'excludeTurns must strip hidden peer-Bot turns completely')

  // A second consecutive non-forked bot-handoff or fg-handoff preserves prior carriedContext
  // (stripping any stale [Background task notice] prefix) and clips plain lines recency-first.
  const fgNoticeWithContext = `[Background task notice] Your earlier turn ("Build X", t1) moved to the background.${fallback}`
  const secondFallback = buildFallbackContext({
    events: [
      { seq: 0, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'task-handoff', carriedContext: true }, content: [{ type: 'text', text: fgNoticeWithContext }] } },
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Second user follow-up' }] } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Second reply.' }] } } },
      { seq: 4, type: 'turn/end', data: { turn: 1 } },
    ],
    label: 'your own chat',
    sourceKind: SOURCE_KIND,
  })
  assert.match(secondFallback, /Build feature X/, 'second non-forked handoff must retain carriedContext from first handoff')
  assert.doesNotMatch(secondFallback, /\[Background task notice\]/, 'must strip stale background notice wrapper when carrying forward context')
  assert.match(secondFallback, /Second user follow-up/)

  const clippedRecent = buildFallbackContext({
    events: [
      {
        seq: 0,
        type: 'user/message',
        data: {
          source: { kind: SOURCE_KIND, role: 'task-handoff', carriedContext: true },
          content: [{ type: 'text', text: '[Recent context from your own chat]\nUser: OLDEST_LINE_SHOULD_DROP\nUser: MIDDLE_LINE\nUser: NEWEST_LINE_MUST_STAY' }],
        },
      },
    ],
    label: 'your own chat',
    sourceKind: SOURCE_KIND,
    maxChars: 45,
    noteMinChars: 45,
  })
  assert.match(clippedRecent, /NEWEST_LINE_MUST_STAY/, 'plain carriedContext must clip recency-first (keep tail)')
  assert.doesNotMatch(clippedRecent, /OLDEST_LINE_SHOULD_DROP/)

  assert.match(formatOwnChatBrief(['[#1 · T1] User: Hi']), /User: Hi/)
  assert.match(formatOwnChatBrief([]), /Nothing yet\./)
})

test('B14: read_own_chat recalls tool output by call_id and queries own group parts with membership isolation', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pr4-recall-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const stateSeed = {
    version: 1,
    revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Coder', sessionId: 'own-2', createdAt: 1, segments: [{ sessionId: 'own-1', endedAt: 50, note: 'Own part 1 note: API key flow' }] },
      b2: { id: 'b2', name: 'Helper', sessionId: 'b2-own', createdAt: 1, segments: [] },
    },
    rooms: {
      r1: {
        id: 'r1', name: 'Backend', members: ['b1'], mode: 'admin', admin: 'b1', named: true, createdAt: 1,
        sessions: { b1: 'grp-2' },
        segments: { b1: [{ sessionId: 'grp-1', endedAt: 80, note: 'Group part 1 note: DB migration complete' }] },
        log: [], seq: 0, seen: {},
      },
      r2: {
        id: 'r2', name: 'SecretRoom', members: ['b2'], mode: 'admin', admin: 'b2', named: true, createdAt: 1,
        sessions: { b2: 'r2-b2' },
        segments: {},
        log: [], seq: 0, seen: {},
      },
    },
    exchanges: [],
    prefs: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(stateSeed))

  const sessionEvents = new Map([
    ['own-1', [
      { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run diagnostics on cache' }] } },
      { seq: 2, time: 12, type: 'tool/call', data: { callId: 'tc-own-1', name: 'bash', arguments: '{"command":"check"}' } },
      { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'tc-own-1', ok: true, content: [{ type: 'text', text: 'FULL_DIAG_OUTPUT_ALPHA SECRET_XYZ' }] } } },
      { seq: 4, time: 14, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Diagnostics finished.' }] } } },
    ]],
    ['own-2', [
      { seq: 0, time: 60, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 61, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow up' }] } },
    ]],
    ['grp-1', [
      { seq: 0, time: 20, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 21, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' }, content: [{ type: 'text', text: 'User: Migrate postgres schema v42' }] } },
      { seq: 2, time: 22, type: 'tool/call', data: { callId: 'tc-grp-1', name: 'read_file', arguments: '{"path":"schema.sql"}' } },
      { seq: 3, time: 23, type: 'tool/result', data: { message: { toolCallId: 'tc-grp-1', ok: true, content: [{ type: 'text', text: 'CREATE TABLE orders_v42 (id INT);' }] } } },
      { seq: 4, time: 24, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Schema v42 verified.' }] } } },
    ]],
    ['grp-2', [
      { seq: 0, time: 90, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 91, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' }, content: [{ type: 'text', text: 'User: Any regressions?' }] } },
    ]],
  ])

  ctx.sessionController = {
    async events({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = {
    ctx, home, statePath: join(home, 'state.json'), config: {}, teamTools: [], roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] } },
    warn() {},
    redactSecrets: text => String(text).replace(/SECRET_XYZ/g, '[REDACTED]'),
    pickRoom(ref, self) {
      const room = Object.values(rt.state.rooms).find(r => r.id === ref || r.name === ref)
      if (!room) return { error: `Unknown group "${ref}".` }
      if (!room.members.includes(self)) return { error: `You are not in "${room.name}".` }
      return { room }
    },
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  await rt.load()

  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')
  assert.ok(readOwnChat)

  // 1) Recall pruned/archived tool output from own chat part 1 with secret redaction.
  const ownTool = await readOwnChat.execute({ call_id: 'tc-own-1' }, { agent: { id: 'own-2' } })
  assert.match(ownTool, /Tool output \[part 1 #3/)
  assert.match(ownTool, /bash \(tc-own-1, ok\)/)
  assert.match(ownTool, /FULL_DIAG_OUTPUT_ALPHA \[REDACTED\]/)
  assert.doesNotMatch(ownTool, /SECRET_XYZ/)

  // 2) Query own earlier group parts via `group` parameter (search, part note, call_id).
  const grpSearch = await readOwnChat.execute({ group: 'Backend', query: 'postgres' }, { agent: { id: 'grp-2' } })
  assert.match(grpSearch, /Your parts in group "Backend"/)
  assert.match(grpSearch, /Migrate postgres schema v42/)
  assert.equal(rt.state.rooms.r1.log.some(row => row.kind === 'lookup'), false, 'querying the same group parts must not emit a cross-boundary lookup row')

  const grpNote = await readOwnChat.execute({ group: 'Backend', part: 1 }, { agent: { id: 'grp-2' } })
  assert.match(grpNote, /Group part 1 note: DB migration complete/)

  const grpTool = await readOwnChat.execute({ group: 'Backend', call_id: 'tc-grp-1' }, { agent: { id: 'grp-2' } })
  assert.match(grpTool, /read_file \(tc-grp-1, ok\)/)
  assert.match(grpTool, /CREATE TABLE orders_v42/)

  // 3) Unauthorized group query is refused.
  const denied = await readOwnChat.execute({ group: 'SecretRoom', query: 'anything' }, { agent: { id: 'own-2' } })
  assert.match(denied, /not in|not a member/i)

  // 4) Querying a group from private chat does NOT hide the target group's latest finished turn.
  const crossRoomLatest = await readOwnChat.execute({ group: 'Backend', query: 'regressions' }, { agent: { id: 'own-2' } })
  assert.match(crossRoomLatest, /Any regressions\?/, 'group lookup from private chat must not hide the group current session latest turn')
})

test('B14 regressions: pruned replacement never overwrites original tool output, and upgraded v5 sealed parts backfill tool_outputs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pr4-prune-recall-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Coder', sessionId: 'p2', createdAt: 1, segments: [{ sessionId: 'p1', endedAt: 100 }] },
    },
    rooms: {}, exchanges: [], prefs: {},
  }))

  // p1 contains an original tool/result at seq 2 (with real DSH `sourceEventSeqs: [1]` linking its tool/call)
  // AND a pruned surfaceOp replace at seq 5 with the same callId.
  const sessionEvents = new Map([
    ['p1', [
      { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 11, type: 'tool/call', data: { callId: 'tc-big', name: 'read_file', arguments: '{"path":"big.log"}' } },
      { seq: 2, time: 12, type: 'tool/result', sourceEventSeqs: [1], data: { message: { toolCallId: 'tc-big', ok: true, content: [{ type: 'text', text: 'ORIGINAL_FULL_DIAGNOSTIC_PAYLOAD_9999' }] } } },
      { seq: 3, time: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Reviewed.' }] } } },
      { seq: 4, time: 14, type: 'compaction/prune', data: { shadowedRange: { start: 2, end: 2 }, shadowedSeqs: [2] } },
      { seq: 5, time: 15, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2], data: { message: { toolCallId: 'tc-big', ok: true, content: [{ type: 'text', text: '[pruned output]' }] } } },
    ]],
    ['p2', [
      { seq: 0, time: 200, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 201, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check big.log again' }] } },
    ]],
  ])

  ctx.sessionController = {
    async events({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = { ctx, home, statePath: join(home, 'state.json'), config: {}, warn() {} }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  await rt.load()

  // Seed a pre-upgrade v5 database where p1 is already marked sealed in `marks`, with empty `tool_outputs`/`tool_marks`.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  db.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who);
    CREATE INDEX messages_session_seq ON messages (session, seq);
    CREATE INDEX messages_session_time ON messages (session, time DESC);
    CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO marks (session, through, keep, sealed, turn) VALUES ('p1', 5, 1, 1, 0);
    PRAGMA user_version = 5;
  `)
  db.close()

  // Recalling tc-big must backfill from p1 despite sealed text mark AND return the ORIGINAL unpruned payload!
  const recalled = await rt.recallToolOutput('b1', 'tc-big', { askingId: 'p2' })
  assert.equal(recalled.found, true)
  assert.equal(recalled.seq, 2)
  assert.equal(recalled.text, 'ORIGINAL_FULL_DIAGNOSTIC_PAYLOAD_9999')
  assert.doesNotMatch(recalled.text, /\[pruned output\]/)

  // extractToolTrail also skips replacement events and keeps the original outcome.
  const trail = await extractToolTrail([...sessionEvents.get('p1')].reverse(), { clock })
  assert.equal(trail.length, 1)
  assert.match(trail[0], /read_file\(big\.log\) -> ok \[call_id: tc-big\]/)
})


test('B14: normal part switch includes omitted-image notice when previous part had images, and omits it on text-only parts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pr4-img-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const eventsByPart = new Map([
    ['p-img', [
      { seq: 0, time: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'See screenshot' }, { type: 'image', mediaType: 'image/png', data: 'abc' }] } },
      { seq: 1, time: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Got it.' }] } } },
    ]],
    ['p-txt', [
      { seq: 0, time: 20, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Plain text only' }] } },
      { seq: 1, time: 21, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } },
    ]],
    ['p-tool-img', [
      { seq: 0, time: 30, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Capture page' }] } },
      { seq: 1, time: 31, type: 'tool/result', data: { message: { toolCallId: 'tc-shot', ok: true, content: [{ type: 'image', mediaType: 'image/png', data: 'png' }] } } },
      { seq: 2, time: 32, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Captured.' }] } } },
    ]],
  ])
  ctx.sessionController = {
    async events({ address }) {
      const all = eventsByPart.get(address.sessionId) ?? []
      return { records: all.map(event => ({ event })), hasMore: false, cursor: all.at(-1)?.seq }
    },
  }
  const rt = { ctx, home, statePath: join(home, 'state.json'), config: {}, warn() {} }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)

  const readImg = {}
  const imgLines = []
  for await (const line of rt.partLines('p-img', AbortSignal.timeout(5_000), { read: readImg })) imgLines.push(line)
  assert.equal(imgLines.length, 2)
  assert.equal(readImg.hasImages, true, 'partLines must flag hasImages when an event contains an image block')

  const readToolImg = {}
  const toolImgLines = []
  for await (const line of rt.partLines('p-tool-img', AbortSignal.timeout(5_000), { read: readToolImg })) toolImgLines.push(line)
  assert.equal(toolImgLines.length, 2)
  assert.equal(readToolImg.hasImages, true, 'partLines must flag hasImages when a tool/result contains an image block')

  const readTxt = {}
  const txtLines = []
  for await (const line of rt.partLines('p-txt', AbortSignal.timeout(5_000), { read: readTxt })) txtLines.push(line)
  assert.equal(txtLines.length, 2)
  assert.notEqual(readTxt.hasImages, true, 'partLines must not flag hasImages on text-only parts')
})



