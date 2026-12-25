import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  buildUiKit,
  createRtBackend,
  decodeMessageCursor,
  decodeOlderCursor,
  encodeMessageCursor,
  encodeOlderCursor,
  install as installBotsService,
} from '../src/host/bots-service.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

test('Edge creation restricts host tools and ignores caller-supplied privileges', async () => {
  let options
  const rt = {
    ctx: { on: () => () => {} }, state: {}, load: async () => {},
    createBot: async input => { options = input; return { id: 'b1', workDir: '/private' } },
  }
  const backend = createRtBackend(rt)
  const fields = { name: 'Helper', role: '研究', instructions: '简洁回答' }
  assert.deepEqual(await backend.createEdgeBot({ ...fields, main: true, workDir: '/', permission: 'full' }), { id: 'b1' })
  assert.deepEqual(options, { ...fields, dshAccess: { mode: 'restrict', skills: false, deny: ['*'] } })
  rt.readOnly = () => 'read-only'
  await assert.rejects(backend.createEdgeBot(fields), { status: 503 })
  backend.dispose()
})

test('bots-service provides dkBots Cordis service, strips sensitive fields, and exposes UI kit', async () => {
  const cur = encodeMessageCursor('sess-1', 12)
  assert.deepEqual(decodeMessageCursor(cur), { sessionId: 'sess-1', afterSeq: 12 })
  assert.equal(decodeMessageCursor('not-valid'), null)

  const kit = buildUiKit()
  assert.ok(kit.themes?.deepseek && kit.themes?.paper)
  assert.ok(kit.inks?.deepseek)
  assert.ok(kit.shapes?.['dk-pebble'] && kit.shapes?.whale)
  assert.ok(Array.isArray(kit.pickerShapes) && kit.pickerShapes.length > 0)
  assert.ok(Array.isArray(kit.characterColors) && kit.characterColors.includes('aurora'))

  const provided = new Map()
  const cleanups = []
  const fakeRt = {
    dshHome: tmpdir(),
    config: {},
    state: {
      revision: 3,
      bots: {
        b1: { id: 'b1', name: 'Helper', role: '问答', color: 'blue', avatar: { shape: 'whale' }, workDir: '/secret/mac/path' },
      },
    },
    readOnly: () => undefined,
    load: async () => {},
    onSaved: () => () => {},
    onAdopted: () => () => {},
    botOf: id => fakeRt.state.bots[id],
    chatOf: () => 'sess-b1',
    partsOf: () => [{ sessionId: 'sess-b1', throughSeq: 10 }],
    workView: () => ({}),
    live: new Map(),
    chatOwners: new Map([['sess-b1', 'b1']]),
    taskOwners: new Map(),
    groupOwners: new Map(),
    sendUser: async req => ({ sessionId: 'sess-b1', requestId: req.requestId, alreadyAdmitted: false, durable: true }),
    stopChat: async () => true,
    resolveLiveAgent: async () => ({ session: { seq: 11 } }),
    displayItems: () => [{ id: 'm1', kind: 'bot', seq: 5, turn: 1, text: 'hello', time: 100, images: 2 }],
    ctx: {
      provide: (key, value) => {
        provided.set(key, value)
        return () => provided.delete(key)
      },
      on: () => () => {},
      sessionController: {
        page: async () => ({ hasMore: false, records: [{ event: { seq: 5, type: 'assistant/message' } }] }),
      },
      effect: (fn) => { cleanups.push(fn()) },
      logger: { info: () => {}, warn: () => {} },
    },
  }

  const backend = installBotsService(fakeRt)
  assert.equal(provided.get('dkBots'), backend)
  assert.equal(backend.getUiKit(), kit)
  const listed = await backend.listBots()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].color, 'blue')
  assert.equal(listed[0].avatarShape, 'whale')
  assert.equal('workDir' in listed[0], false)
  const delta = await backend.listMessagesAfter('b1', { limit: 10 })
  assert.equal(delta.items[0].imageCount, 2)
  for (const cleanup of cleanups) await cleanup()
  assert.equal(provided.has('dkBots'), false)
})

function createPagedFakeRt(partSpecs, { errorBySession = {} } = {}) {
  const eventsBySession = new Map(partSpecs.map(spec => [spec.sessionId, spec.events]))
  const parts = partSpecs.map(spec => ({
    sessionId: spec.sessionId,
    ...(Number.isInteger(spec.throughSeq) ? { throughSeq: spec.throughSeq } : {}),
    ...(Number.isFinite(spec.startedAt) ? { startedAt: spec.startedAt } : {}),
  }))
  const headId = parts.at(-1)?.sessionId
  const rt = {
    dshHome: tmpdir(),
    config: {},
    state: {
      revision: 1,
      bots: { b1: { id: 'b1', name: 'Pager', role: '历史', color: 'blue' } },
    },
    warn: () => {},
    readOnly: () => undefined,
    load: async () => {},
    onSaved: () => () => {},
    onAdopted: () => () => {},
    botOf: id => rt.state.bots[id],
    chatOf: () => headId,
    partsOf: () => parts,
    workView: () => ({}),
    live: new Map(),
    chatOwners: new Map(parts.map(p => [p.sessionId, 'b1'])),
    taskOwners: new Map(),
    groupOwners: new Map(),
    sendUser: async req => ({ sessionId: headId, requestId: req.requestId, alreadyAdmitted: false, durable: true }),
    stopChat: async () => true,
    resolveLiveAgent: async (sid) => {
      const list = eventsBySession.get(sid) ?? []
      const lastSeq = list.at(-1)?.seq ?? -1
      return { session: { seq: lastSeq + 1 } }
    },
    displayItems: (_sid, events) => events.flatMap((ev) => {
      if (ev.type === 'tool/call') return []
      if (Array.isArray(ev.blocks)) {
        return ev.blocks.map(text => ({ kind: 'bot', seq: ev.seq, turn: 1, text, time: ev.time }))
      }
      return [{ kind: ev.kind ?? 'bot', seq: ev.seq, turn: 1, text: ev.text, time: ev.time }]
    }),
    ctx: {
      on: () => () => {},
      sessionController: {
        page: async ({ address, throughSeq, beforeSeq, maxMessages = 100 }) => {
          const err = errorBySession[address.sessionId]
          if (err) throw err
          const all = eventsBySession.get(address.sessionId) ?? []
          const filtered = all.filter(ev => (
            (throughSeq === undefined || ev.seq <= throughSeq)
            && (beforeSeq === undefined || ev.seq < beforeSeq)
          ))
          const start = Math.max(0, filtered.length - maxMessages)
          return {
            hasMore: start > 0,
            records: filtered.slice(start).map(event => ({ event })),
          }
        },
      },
    },
  }
  return rt
}

test('bidirectional history pagination: cursors, latest-first single part, multi-part dividers, atomic seq, silent budgets, unreadable skip, and forward catch-up', async () => {
  const ocTail = encodeOlderCursor('sess-p0', null)
  assert.deepEqual(decodeOlderCursor(ocTail), { sessionId: 'sess-p0', beforeSeq: null })
  const ocSeq = encodeOlderCursor('sess-p1', 42)
  assert.deepEqual(decodeOlderCursor(ocSeq), { sessionId: 'sess-p1', beforeSeq: 42 })
  assert.equal(decodeOlderCursor('invalid'), null)
  assert.equal(decodeOlderCursor(encodeMessageCursor('sess-p1', 10)), null)
  assert.equal(encodeOlderCursor('sess-p1', -1), null)
  assert.equal(decodeOlderCursor(Buffer.from(JSON.stringify({ d: 'b', s: 'p1', b: -5 })).toString('base64url')), null)

  const events75 = Array.from({ length: 75 }, (_, i) => ({
    seq: i + 1,
    kind: i % 2 === 0 ? 'user' : 'bot',
    text: `m${i + 1}`,
    time: 1000 + i,
  }))
  const singleBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: events75 }]))
  const page1 = await singleBackend.listMessagesAfter('b1', { limit: 30 })
  assert.equal(page1.items.length, 30)
  assert.equal(page1.items[0].seq, 46)
  assert.equal(page1.items.at(-1).seq, 75)
  assert.equal(page1.hasOlder, true)
  assert.ok(page1.olderCursor)
  assert.deepEqual(decodeMessageCursor(page1.cursor), { sessionId: 'p0', afterSeq: 75 })

  const page2 = await singleBackend.listMessagesAfter('b1', { before: page1.olderCursor, limit: 30 })
  assert.equal(page2.items.length, 30)
  assert.equal(page2.items[0].seq, 16)
  assert.equal(page2.items.at(-1).seq, 45)
  assert.equal(page2.hasOlder, true)

  const page3 = await singleBackend.listMessagesAfter('b1', { before: page2.olderCursor, limit: 30 })
  assert.equal(page3.items.length, 15)
  assert.equal(page3.items[0].seq, 1)
  assert.equal(page3.items.at(-1).seq, 15)
  assert.equal(page3.hasOlder, false)
  assert.equal(page3.olderCursor, null)

  const mergedSeqs = [...page3.items, ...page2.items, ...page1.items].map(item => item.seq)
  assert.deepEqual(mergedSeqs, Array.from({ length: 75 }, (_, i) => i + 1))

  const fwdStart = encodeMessageCursor('p0', 0)
  const fwd1 = await singleBackend.listMessagesAfter('b1', { after: fwdStart, limit: 30 })
  assert.equal(fwd1.items.length, 30)
  assert.equal(fwd1.hasMore, true)
  assert.equal(fwd1.items.at(-1).seq, 30)
  const fwd2 = await singleBackend.listMessagesAfter('b1', { after: fwd1.cursor, limit: 30 })
  assert.equal(fwd2.items.length, 30)
  assert.equal(fwd2.hasMore, true)
  assert.equal(fwd2.items[0].seq, 31)
  const fwd3 = await singleBackend.listMessagesAfter('b1', { after: fwd2.cursor, limit: 30 })
  assert.equal(fwd3.items.length, 15)
  assert.equal(fwd3.hasMore, false)
  assert.equal(fwd3.items.at(-1).seq, 75)
  singleBackend.dispose()

  const invalidBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: events75 }]))
  await assert.rejects(() => invalidBackend.listMessagesAfter('b1', { after: 'a', before: 'b' }), err => err.status === 400 && err.code === 'bot/invalid')
  await assert.rejects(() => invalidBackend.listMessagesAfter('b1', { before: 'bad' }), err => err.status === 400 && err.code === 'bot/invalid')
  await assert.rejects(() => invalidBackend.listMessagesAfter('b1', { after: 'bad' }), err => err.status === 400 && err.code === 'bot/invalid')
  invalidBackend.dispose()

  const mkEvents = (count, prefix) => Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    kind: 'bot',
    text: `${prefix}-${i + 1}`,
    time: 2000 + i,
  }))
  const multiBackend = createRtBackend(createPagedFakeRt([
    { sessionId: 'p0', startedAt: 100, events: mkEvents(25, 'p0') },
    { sessionId: 'p1', startedAt: 200, events: mkEvents(10, 'p1') },
  ]))
  const merged = await multiBackend.listMessagesAfter('b1', { limit: 30 })
  const mergedMsgs = merged.items.filter(item => item.kind !== 'divider')
  const mergedDivs = merged.items.filter(item => item.kind === 'divider')
  assert.equal(mergedMsgs.length, 30)
  assert.equal(mergedDivs.length, 1)
  assert.equal(mergedDivs[0].id, 'divider:p1')
  assert.equal(merged.items[0].text, 'p0-6')
  assert.equal(merged.items[20].kind, 'divider')
  assert.equal(merged.items.at(-1).text, 'p1-10')
  assert.equal(merged.hasOlder, true)
  const rest = await multiBackend.listMessagesAfter('b1', { before: merged.olderCursor, limit: 30 })
  assert.deepEqual(rest.items.map(i => i.text), ['p0-1', 'p0-2', 'p0-3', 'p0-4', 'p0-5'])
  assert.equal(rest.hasOlder, false)

  const exact = await multiBackend.listMessagesAfter('b1', { limit: 10 })
  assert.equal(exact.items.length, 10)
  assert.equal(exact.items[0].text, 'p1-1')
  assert.deepEqual(decodeOlderCursor(exact.olderCursor), { sessionId: 'p0', beforeSeq: null })
  const prevExact = await multiBackend.listMessagesAfter('b1', { before: exact.olderCursor, limit: 10 })
  assert.equal(prevExact.items.length, 10)
  assert.equal(prevExact.items[0].text, 'p0-16')
  assert.equal(prevExact.items.at(-1).text, 'p0-25')
  multiBackend.dispose()

  const atomicEvents = [
    { seq: 1, kind: 'user', text: 'u1', time: 1 },
    { seq: 2, blocks: ['block-a', 'block-b'], time: 2 },
    { seq: 3, kind: 'user', text: 'u3', time: 3 },
  ]
  const atomicBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: atomicEvents }]))
  const atomicPage = await atomicBackend.listMessagesAfter('b1', { limit: 2 })
  assert.equal(atomicPage.items.length, 3)
  assert.deepEqual(atomicPage.items.map(i => i.text), ['block-a', 'block-b', 'u3'])
  assert.notEqual(atomicPage.items[0].id, atomicPage.items[1].id)
  const atomicPrev = await atomicBackend.listMessagesAfter('b1', { before: atomicPage.olderCursor, limit: 2 })
  assert.deepEqual(atomicPrev.items.map(i => i.text), ['u1'])
  assert.equal(atomicPrev.hasOlder, false)
  const atomicFwd = await atomicBackend.listMessagesAfter('b1', { after: encodeMessageCursor('p0', 1), limit: 1 })
  assert.deepEqual(atomicFwd.items.map(i => i.text), ['block-a', 'block-b'])
  assert.equal(atomicFwd.hasMore, true)
  atomicBackend.dispose()

  const gapEvents = [
    { seq: 1, kind: 'bot', text: 'ancient-visible', time: 1 },
    ...Array.from({ length: 2200 }, (_, i) => ({ seq: i + 2, type: 'tool/call', time: i + 2 })),
  ]
  const gapBackend = createRtBackend(createPagedFakeRt([{ sessionId: 'p0', events: gapEvents }]))
  const gap1 = await gapBackend.listMessagesAfter('b1', { limit: 10 })
  assert.equal(gap1.items.length, 0)
  assert.equal(gap1.hasOlder, true)
  assert.ok(gap1.olderCursor)
  const gap2 = await gapBackend.listMessagesAfter('b1', { before: gap1.olderCursor, limit: 10 })
  assert.deepEqual(gap2.items.map(i => i.text), ['ancient-visible'])
  assert.equal(gap2.hasOlder, false)
  gapBackend.dispose()

  const corruptErr = Object.assign(
    new Error('corrupt session log "/sessions/v3/2026-01-01/part-bad.jsonl.zst": torn record'),
    { name: 'SessionPersistenceCorruptionError' },
  )
  const skipBackend = createRtBackend(createPagedFakeRt([
    { sessionId: 'p0-intact', startedAt: 10, events: mkEvents(2, 'intact') },
    { sessionId: 'p1-bad', startedAt: 20, events: [] },
    { sessionId: 'p2-head', startedAt: 30, events: mkEvents(1, 'head') },
  ], { errorBySession: { 'p1-bad': corruptErr } }))
  const skipped = await skipBackend.listMessagesAfter('b1', { limit: 10 })
  assert.deepEqual(skipped.items.filter(i => i.kind !== 'divider').map(i => i.text), ['intact-1', 'intact-2', 'head-1'])
  assert.equal(skipped.items.some(i => i.kind === 'divider' && i.id === 'divider:p2-head'), true)
  assert.equal(skipped.hasOlder, false)
  skipBackend.dispose()
})

test('createRtBackend redacts capability secrets, drops obsolete private/codeMode settings, and scopes schedule mutations to owning Bot', async () => {
  const b1 = { id: 'b1', name: 'Chief', role: 'Lead', capabilities: ['mcp-a'], packs: [], private: true, codeMode: 'script' }
  const b2 = { id: 'b2', name: 'Other', role: 'Helper', capabilities: [], packs: [] }
  const updateCalls = []
  const rt = {
    ctx: { on: () => () => {} },
    state: {
      revision: 1,
      mainBotIds: ['b1'],
      bots: { b1, b2 },
      capabilities: {
        items: {
          'mcp-a': { name: 'mcp-a', kind: 'mcp', description: 'Safe desc', transport: 'streamable-http', approved: true },
        },
      },
    },
    load: async () => {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    chatOf: id => `sess-${id}`,
    updateBot: async (id, patch) => { updateCalls.push({ id, patch }) },
    cachedCatalog: () => [{ ref: 'p/m1', provider: 'p', providerName: 'P', id: 'm1', name: 'M1' }],
    cachedDefault: () => 'p/m1',
    permissionCatalog: () => ({ defaultPreset: 'workspace', options: [] }),
    secretsView: () => [
      { name: 'TEAM_KEY', scope: 'all', value: 'MUST_NOT_LEAK_SECRET' },
      { name: 'B1_KEY', scope: ['b1'], value: 'MUST_NOT_LEAK_B1' },
      { name: 'OTHER_KEY', scope: ['b2'], value: 'MUST_NOT_LEAK_OTHER' },
    ],
    capabilityLibraryView: () => [{
      name: 'mcp-a',
      kind: 'mcp',
      description: 'Safe desc',
      builtin: false,
      env: { SECRET_KEY: 'SUPER_SECRET' },
      headers: { Authorization: 'Bearer SECRET_HDR' },
      command: '/bin/sh',
      args: ['-c', 'echo'],
      url: 'https://secret.example/mcp',
      ownedSecrets: ['SECRET_KEY'],
    }],
    scheduleEndpoint: async (endpoint) => {
      if (endpoint === 'schedules') {
        return {
          available: true,
          canPause: true,
          tasks: [
            { id: 't1', botId: 'b1', sessionId: 'sess-b1', title: 'Mine', status: 'active' },
            { id: 't2', botId: 'b2', sessionId: 'sess-b2', title: 'Others', status: 'active' },
          ],
        }
      }
      throw new Error(`Unexpected schedule endpoint: ${endpoint}`)
    },
  }
  const backend = createRtBackend(rt)
  const settings = await backend.getBotSettings('b1')
  const rawSettings = JSON.stringify(settings)
  assert.equal(rawSettings.includes('SUPER_SECRET'), false)
  assert.equal(rawSettings.includes('SECRET_HDR'), false)
  assert.equal(rawSettings.includes('/bin/sh'), false)
  assert.equal(rawSettings.includes('secret.example'), false)
  assert.equal(rawSettings.includes('ownedSecrets'), false)
  assert.equal(rawSettings.includes('MUST_NOT_LEAK_'), false)
  assert.deepEqual(settings.capabilities, [{ name: 'mcp-a', kind: 'mcp', description: 'Safe desc', builtin: false }])
  assert.deepEqual(settings.bot.dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.ok(settings.equipment && typeof settings.equipment === 'object')
  assert.ok(settings.equipment.governanceTools.includes('create_bot'))
  assert.ok(Array.isArray(settings.equipment.hardConflictTools))
  assert.equal(settings.equipment.dshSkillsInherited, true)
  assert.ok(Array.isArray(settings.equipment.skills))
  assert.ok(settings.equipment.tools.some(item => item.id === 'mcp-a' && item.source === 'custom' && item.kind === 'mcp'))
  assert.deepEqual(settings.secretsInScope, ['TEAM_KEY', 'B1_KEY'])
  assert.equal(Object.hasOwn(settings.bot, 'private'), false)
  assert.equal(Object.hasOwn(settings.bot, 'codeMode'), false)
  const listed = await backend.listBots()
  assert.equal(Object.hasOwn(listed[0], 'private'), false)
  const updated = await backend.updateBotSettings('b1', { role: 'Architect', private: true, codeMode: 'script' })
  assert.deepEqual(updateCalls, [{ id: 'b1', patch: { role: 'Architect' } }])
  assert.equal(Object.hasOwn(updated.bot, 'private'), false)
  assert.equal(Object.hasOwn(updated.bot, 'codeMode'), false)
  for (const restricted of [{ permission: 'full' }, { workDir: '/tmp/x' }, { extraDirs: ['/etc'] }, { isMain: false }, { dshAccess: { mode: 'inherit' } }]) {
    await assert.rejects(
      () => backend.updateBotSettings('b1', restricted),
      (err) => err.code === 'bot/refused' && err.status === 403,
    )
  }

  const list = await backend.listBotSchedules('b1')
  assert.deepEqual(list.tasks.map(t => t.id), ['t1'])

  await assert.rejects(
    () => backend.mutateBotSchedule('b1', { action: 'create', mode: 'script', title: 'x', prompt: 'y' }),
    (err) => err.status === 400,
  )
  await assert.rejects(
    () => backend.mutateBotSchedule('b1', { action: 'delete', id: 't2' }),
    (err) => err.status === 404,
  )
  backend.dispose()
})

test('Edge copy, delete, admin settings, and hidden flags stay on safe roster APIs', async () => {
  const createCalls = []
  const updateCalls = []
  const mainCalls = []
  const flagCalls = []
  const deleteCalls = []
  const state = {
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: {
        id: 'b1', name: 'Chief', role: 'Lead', instructions: 'Lead the team',
        permission: 'workspace', workDir: '/srv/work', extraDirs: ['/srv/extra'],
        model: 'p/m1', dshAccess: { mode: 'restrict', skills: false, deny: ['*'] },
      },
      b2: {
        id: 'b2', name: 'Helper', role: 'Writer', instructions: 'Be clear',
        permission: 'full', workDir: '/srv/private', extraDirs: ['/etc'],
        capabilities: ['mcp-a'], secret: 'MUST_NOT_COPY', model: 'p/m1',
      },
    },
  }
  const rt = {
    ctx: { on: () => () => {} },
    state,
    load: async () => {},
    readOnly: () => undefined,
    botOf: id => state.bots[id],
    chatOf: id => `sess-${id}`,
    workView: () => ({}),
    live: new Map(),
    isMain: id => state.mainBotIds.includes(id),
    createBot: async (input) => {
      createCalls.push(input)
      const bot = {
        id: `b${createCalls.length + 2}`,
        name: input.name,
        role: input.role,
        instructions: input.instructions,
        dshAccess: input.dshAccess,
      }
      state.bots[bot.id] = bot
      return bot
    },
    updateBot: async (id, patch) => {
      updateCalls.push({ id, patch })
      Object.assign(state.bots[id], patch)
    },
    setMain: async (id, main) => {
      mainCalls.push([id, main])
      const others = state.mainBotIds.filter(other => other !== id)
      state.mainBotIds = main ? [...others, id] : others
    },
    setFlags: async (id, flags) => {
      flagCalls.push({ id, flags })
      Object.assign(state.bots[id], flags)
    },
    deleteBot: async (id) => {
      deleteCalls.push(id)
      delete state.bots[id]
    },
    cachedCatalog: () => [{ ref: 'p/m1', provider: 'p', providerName: 'P', id: 'm1', name: 'M1' }],
    cachedDefault: () => 'p/m1',
    permissionCatalog: () => ({ defaultPreset: 'workspace', options: [] }),
    capabilityLibraryView: () => [],
    secretsView: () => [],
  }
  const backend = createRtBackend(rt)

  assert.deepEqual(await backend.copyEdgeBot('b2', 'Copy'), { id: 'b3' })
  assert.deepEqual(createCalls, [{
    name: 'Copy', role: 'Writer', instructions: 'Be clear',
    dshAccess: { mode: 'restrict', skills: false, deny: ['*'] },
  }])
  assert.equal(JSON.stringify(createCalls).includes('MUST_NOT_COPY'), false)
  assert.equal(Object.hasOwn(state.bots.b3, 'permission'), false)
  assert.equal(Object.hasOwn(state.bots.b3, 'workDir'), false)
  assert.equal(Object.hasOwn(state.bots.b3, 'capabilities'), false)

  await backend.updateBotSettings('b3', { hidden: true })
  assert.deepEqual(flagCalls, [{ id: 'b3', flags: { hidden: true } }])
  assert.equal((await backend.getBot('b3')).hidden, true)
  assert.equal((await backend.listBots()).find(bot => bot.id === 'b3').hidden, true)
  assert.equal((await backend.getBotSettings('b3')).bot.hidden, true)

  await assert.rejects(
    () => backend.deleteEdgeBot('b1'),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.deepEqual(deleteCalls, [])
  rt.workView = () => ({ b2: { since: 1 } })
  await assert.rejects(
    () => backend.deleteEdgeBot('b2'),
    err => err.code === 'bot/busy' && err.status === 409,
  )
  assert.deepEqual(deleteCalls, [])
  rt.workView = () => ({})
  assert.deepEqual(await backend.deleteEdgeBot('b2'), { ok: true })
  assert.deepEqual(deleteCalls, ['b2'])

  const adminPatch = {
    permission: 'ask',
    workDir: '/srv/new-work',
    extraDirs: ['/srv/new-extra'],
    dshAccess: { mode: 'restrict', skills: true, deny: ['mcp:x'] },
    isMain: true,
  }
  const adminSettings = await backend.updateEdgeAdminSettings('b1', adminPatch)
  assert.deepEqual(updateCalls.at(-1), {
    id: 'b1',
    patch: {
      permission: 'ask',
      workDir: '/srv/new-work',
      extraDirs: ['/srv/new-extra'],
      dshAccess: adminPatch.dshAccess,
    },
  })
  assert.deepEqual(mainCalls, [['b1', true]])
  assert.equal(adminSettings.bot.permission, 'ask')
  assert.equal(adminSettings.bot.workDir, '/srv/new-work')
  assert.deepEqual(adminSettings.bot.extraDirs, ['/srv/new-extra'])
  assert.deepEqual(adminSettings.bot.dshAccess, { mode: 'restrict', skills: true, deny: ['mcp:x'], allow: [], selected: [] })
  assert.equal(adminSettings.bot.isMain, true)

  const updatesBefore = updateCalls.length
  await assert.rejects(
    () => backend.updateEdgeAdminSettings('b1', { model: 'local/agent' }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  await assert.rejects(
    () => backend.updateEdgeAdminSettings('b1', { dshAccess: { mode: 'nope' } }),
    err => err.code === 'bot/invalid' && err.status === 400,
  )
  await assert.rejects(
    () => backend.updateEdgeAdminSettings('b1', { isMain: 'yes' }),
    err => err.code === 'bot/invalid' && err.status === 400,
  )
  await assert.rejects(
    () => backend.updateEdgeAdminSettings('b1', { isMain: false }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.equal(updateCalls.length, updatesBefore)
  assert.deepEqual(mainCalls, [['b1', true]])
  backend.dispose()
})

test('Edge local-agent models cannot bypass deny-all access and capability attach is guarded', async () => {
  const state = {
    revision: 1,
    mainBotIds: [],
    bots: {
      restricted: {
        id: 'restricted', name: 'Edge', role: '', instructions: '', model: 'p/m1',
        dshAccess: { mode: 'restrict', skills: false, deny: ['*'] },
      },
      open: { id: 'open', name: 'Open', role: '', instructions: '', model: 'p/m1' },
      local: {
        id: 'local', name: 'Local', role: '', instructions: '',
        model: 'local/agent', appliedModel: 'local/agent',
      },
    },
  }
  const updateCalls = []
  const endpointCalls = []
  const rt = {
    ctx: { on: () => () => {} },
    state,
    load: async () => {},
    readOnly: () => undefined,
    botOf: id => state.bots[id],
    chatOf: id => `sess-${id}`,
    workView: () => ({}),
    live: new Map(),
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local/'),
    isMain: () => false,
    updateBot: async (id, patch) => {
      updateCalls.push({ id, patch })
      Object.assign(state.bots[id], patch)
    },
    setMain: async () => {},
    setFlags: async () => {},
    capabilityEndpoint: async (endpoint, body) => { endpointCalls.push({ endpoint, body }) },
    cachedCatalog: () => [],
    cachedDefault: () => null,
    permissionCatalog: () => ({ defaultPreset: 'workspace', options: [] }),
    capabilityLibraryView: () => [],
    secretsView: () => [],
  }
  const backend = createRtBackend(rt)

  await assert.rejects(
    () => backend.updateBotSettings('restricted', { model: 'local/agent', changeEngine: true }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.equal(updateCalls.length, 0)
  await backend.updateBotSettings('open', { model: 'local/agent', changeEngine: true })
  assert.deepEqual(updateCalls, [{ id: 'open', patch: { model: 'local/agent', changeEngine: true } }])

  await assert.rejects(
    () => backend.updateEdgeAdminSettings('local', { dshAccess: { mode: 'restrict', skills: false, deny: ['*'] } }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.equal(updateCalls.length, 1)
  state.bots.local.dshAccess = { mode: 'restrict', skills: false, deny: ['*'] }
  await assert.rejects(
    () => backend.updateEdgeAdminSettings('local', { permission: 'ask' }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.equal(updateCalls.length, 1)

  await assert.rejects(
    () => backend.setBotCapability('restricted', { name: 'mcp-a', attached: true }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.deepEqual(endpointCalls, [])
  await backend.setBotCapability('open', { name: 'mcp-a', attached: true })
  assert.deepEqual(endpointCalls, [{
    endpoint: 'bot-capability',
    body: { botId: 'open', name: 'mcp-a', attached: true },
  }])
  await assert.rejects(
    () => backend.setBotCapability('open', { name: 'mcp-a', attached: 'yes' }),
    err => err.code === 'bot/invalid' && err.status === 400,
  )
  await assert.rejects(
    () => backend.setBotCapability('open', { name: 'mcp-a', attached: true, mode: 'sometimes' }),
    err => err.code === 'bot/invalid' && err.status === 400,
  )

  const createDeleteCalls = []
  const localDefaultRt = {
    ctx: { on: () => () => {} },
    state: { revision: 1, mainBotIds: [], bots: {} },
    load: async () => {},
    readOnly: () => undefined,
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local/'),
    createBot: async (input) => {
      const bot = { id: 'local-edge', model: 'local/agent', ...input }
      localDefaultRt.state.bots[bot.id] = bot
      return bot
    },
    deleteBot: async (id) => {
      createDeleteCalls.push(id)
      delete localDefaultRt.state.bots[id]
    },
    warn: () => {},
  }
  const localDefaultBackend = createRtBackend(localDefaultRt)
  await assert.rejects(
    () => localDefaultBackend.createEdgeBot({ name: 'Local Edge', role: '', instructions: '' }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.deepEqual(createDeleteCalls, ['local-edge'])
  assert.equal(localDefaultRt.state.bots['local-edge'], undefined)
  localDefaultBackend.dispose()

  const legacyStubCalls = []
  const legacyStubRt = {
    ctx: { on: () => () => {} },
    state: { revision: 1, mainBotIds: [], bots: {} },
    load: async () => {},
    readOnly: () => undefined,
    isLocalAgentRef: () => false,
    isLocalAgentRoute: () => false,
    localAgentBadge: () => undefined,
    createBot: async () => {
      const bot = { id: 'legacy-local-edge', model: 'local-codex-cli/default' }
      legacyStubRt.state.bots[bot.id] = bot
      return bot
    },
    deleteBot: async (id) => {
      legacyStubCalls.push(id)
      delete legacyStubRt.state.bots[id]
    },
    warn: () => {},
  }
  const legacyStubBackend = createRtBackend(legacyStubRt)
  await assert.rejects(
    () => legacyStubBackend.createEdgeBot({ name: 'Legacy Local', role: '', instructions: '' }),
    err => err.code === 'bot/refused' && err.status === 403,
  )
  assert.deepEqual(legacyStubCalls, ['legacy-local-edge'])
  assert.equal(legacyStubRt.state.bots['legacy-local-edge'], undefined)
  legacyStubBackend.dispose()
  backend.dispose()
})

function makeMinimalFakeRt(dshHome, { warn = () => {} } = {}) {
  const provided = new Map()
  const cleanups = []
  const rt = {
    dshHome,
    config: {},
    state: { revision: 1, bots: {} },
    warn,
    readOnly: () => undefined,
    load: async () => {},
    onSaved: () => () => {},
    onAdopted: () => () => {},
    botOf: () => undefined,
    chatOf: () => undefined,
    partsOf: () => [],
    workView: () => ({}),
    live: new Map(),
    chatOwners: new Map(),
    taskOwners: new Map(),
    groupOwners: new Map(),
    sendUser: async () => ({}),
    stopChat: async () => true,
    ctx: {
      provide: (key, value) => {
        provided.set(key, value)
        return () => provided.delete(key)
      },
      on: () => () => {},
      effect: (fn) => { cleanups.push(fn()) },
      logger: { info: () => {}, warn },
    },
  }
  return { rt, provided, cleanups }
}

test('install(rt) stays inert without edge-gateway addon, refuses symlinked addon, and boots/disposes installed addon in rt.dshHome', async (t) => {
  // 1. No addon installed: stays completely inert
  const emptyHome = mkdtempSync(join(tmpdir(), 'dke-bots-empty-'))
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }))
  const emptyEnv = makeMinimalFakeRt(emptyHome)
  installBotsService(emptyEnv.rt)
  assert.equal(existsSync(join(emptyHome, 'dk-dsh-gateway')), false)
  for (const cleanup of emptyEnv.cleanups) await cleanup()
  assert.equal(emptyEnv.provided.has('dkBots'), false)

  // 2. Symlinked addon entry is refused and warned without executing
  const symHome = mkdtempSync(join(tmpdir(), 'dke-bots-sym-'))
  const symTargetDir = mkdtempSync(join(tmpdir(), 'dke-bots-sym-target-'))
  t.after(() => {
    rmSync(symHome, { recursive: true, force: true })
    rmSync(symTargetDir, { recursive: true, force: true })
  })
  const symMarker = join(symTargetDir, 'ran.txt')
  const symTargetEntry = join(symTargetDir, 'index.js')
  writeFileSync(symTargetEntry, `import { writeFileSync } from 'node:fs'\nexport function apply() { writeFileSync(${JSON.stringify(symMarker)}, 'ran') }\n`)
  const symAddonDir = join(symHome, 'dk-dsh-gateway', 'addon')
  mkdirSync(symAddonDir, { recursive: true })
  symlinkSync(symTargetEntry, join(symAddonDir, 'index.js'))
  const warnings = []
  const symEnv = makeMinimalFakeRt(symHome, { warn: (fmt, ...args) => warnings.push([fmt, ...args]) })
  installBotsService(symEnv.rt)
  await new Promise(r => setTimeout(r, 40))
  assert.equal(existsSync(symMarker), false)
  assert.ok(warnings.some(([fmt]) => String(fmt).includes('symlinked')))
  for (const cleanup of symEnv.cleanups) await cleanup()

  // 3. Minimal v2 addon (versioned releases layout + current.json) receives dkBots v2 + config.dshHome and disposes cleanly
  const hookHome = mkdtempSync(join(tmpdir(), 'dke-bots-hook-'))
  t.after(() => rmSync(hookHome, { recursive: true, force: true }))
  const hookMarker = join(hookHome, 'lifecycle.json')
  const hookAddonDir = join(hookHome, 'dk-dsh-gateway', 'addon')
  const releaseDir = join(hookAddonDir, 'releases', 'sig-v2')
  mkdirSync(releaseDir, { recursive: true })
  writeFileSync(join(releaseDir, 'package.json'), JSON.stringify({ name: 'dk-dsh-edge-gateway', version: '0.2.0', dkBotsAddonApiVersion: 2 }))
  writeFileSync(join(releaseDir, 'index.js'), `
    import { writeFileSync } from 'node:fs'
    export const addonApiVersion = 2
    export function apply(ctx, config) {
      const api = ctx.get('dkBots')
      const state = { applied: true, disposed: false, hasDkBots: Boolean(api), apiVersion: api?.apiVersion, dshHome: config.dshHome }
      writeFileSync(${JSON.stringify(hookMarker)}, JSON.stringify(state))
      return {
        dispose() {
          state.disposed = true
          writeFileSync(${JSON.stringify(hookMarker)}, JSON.stringify(state))
        },
      }
    }
  `)
  writeFileSync(join(hookAddonDir, 'current.json'), JSON.stringify({
    name: 'dk-dsh-edge-gateway',
    version: '0.2.0',
    dkBotsAddonApiVersion: 2,
    sig: 'sig-v2',
    release: 'releases/sig-v2',
    installedAt: Date.now(),
  }))
  const hookEnv = makeMinimalFakeRt(hookHome)
  installBotsService(hookEnv.rt)
  for (let i = 0; i < 100 && !existsSync(hookMarker); i += 1) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(existsSync(hookMarker), true)
  const appliedState = JSON.parse(readFileSync(hookMarker, 'utf8'))
  assert.deepEqual(appliedState, { applied: true, disposed: false, hasDkBots: true, apiVersion: 2, dshHome: hookHome })
  for (const cleanup of hookEnv.cleanups) await cleanup()
  const disposedState = JSON.parse(readFileSync(hookMarker, 'utf8'))
  assert.equal(disposedState.disposed, true)

  // 4. Reject v1 addon (missing manifest or addonApiVersion !== 2) BEFORE calling apply()
  for (const caseDef of [
    { name: 'v1-manifest', pkg: { dkBotsAddonApiVersion: 1 }, modExport: 'export const addonApiVersion = 2' },
    { name: 'missing-manifest', pkg: null, modExport: 'export const addonApiVersion = 2' },
    { name: 'v1-module', pkg: { dkBotsAddonApiVersion: 2 }, modExport: 'export const addonApiVersion = 1' },
  ]) {
    const badHome = mkdtempSync(join(tmpdir(), `dke-bots-${caseDef.name}-`))
    t.after(() => rmSync(badHome, { recursive: true, force: true }))
    const badMarker = join(badHome, 'ran.txt')
    const badAddonDir = join(badHome, 'dk-dsh-gateway', 'addon')
    mkdirSync(badAddonDir, { recursive: true })
    if (caseDef.pkg) writeFileSync(join(badAddonDir, 'package.json'), JSON.stringify(caseDef.pkg))
    writeFileSync(join(badAddonDir, 'index.js'), `
      import { writeFileSync } from 'node:fs'
      ${caseDef.modExport}
      export function apply() { writeFileSync(${JSON.stringify(badMarker)}, 'ran') }
    `)
    const badWarns = []
    const badEnv = makeMinimalFakeRt(badHome, { warn: (fmt, ...args) => badWarns.push([fmt, ...args]) })
    installBotsService(badEnv.rt)
    await new Promise(r => setTimeout(r, 40))
    assert.equal(existsSync(badMarker), false, `${caseDef.name} must not call apply()`)
    assert.ok(badWarns.some(([fmt]) => String(fmt).includes('dkBotsAddonApiVersion') || String(fmt).includes('addonApiVersion')), `${caseDef.name} must warn`)
    for (const cleanup of badEnv.cleanups) await cleanup()
  }
})

test('bots-service v2 facade exposes lease transitions by (access, epoch, serial), external threads, run events, and removes setup-edge-feishu', async (t) => {
  // setup-edge-feishu skill file is deleted and no skill provider is registered
  assert.equal(existsSync(resolve(import.meta.dirname, '..', 'src', 'host', 'skills', 'setup-edge-feishu', 'SKILL.md')), false)
  const providers = []
  const hotHome = mkdtempSync(join(tmpdir(), 'dke-bots-hot-'))
  t.after(() => rmSync(hotHome, { recursive: true, force: true }))
  const env = makeMinimalFakeRt(hotHome)
  env.rt.config = { edgeAddonPollMs: 30 }
  env.rt.addBotSkillProvider = (fn) => { providers.push(fn) }
  installBotsService(env.rt)
  assert.equal(providers.length, 0)

  const gwDir = join(hotHome, 'dk-dsh-gateway')
  const addonDir = join(gwDir, 'addon')
  const releaseDir = join(addonDir, 'releases', 'hot-v2')
  const cfgPath = join(gwDir, 'config.json')
  const logPath = join(hotHome, 'events.jsonl')
  mkdirSync(releaseDir, { recursive: true })
  writeFileSync(cfgPath, JSON.stringify({ enabled: true }))
  writeFileSync(join(releaseDir, 'package.json'), JSON.stringify({ name: 'dk-dsh-edge-gateway', dkBotsAddonApiVersion: 2 }))
  writeFileSync(join(releaseDir, 'index.js'), `
    import { appendFileSync } from 'node:fs'
    export const addonApiVersion = 2
    export function apply(_ctx, config) {
      appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ type: 'apply', dshHome: config.dshHome }) + '\\n')
      return {
        dispose() {
          appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ type: 'dispose' }) + '\\n')
        },
      }
    }
  `)
  writeFileSync(join(addonDir, 'current.json'), JSON.stringify({
    name: 'dk-dsh-edge-gateway',
    dkBotsAddonApiVersion: 2,
    sig: 'hot-v2',
    release: 'releases/hot-v2',
  }))

  const readEvents = () => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []

  for (let i = 0; i < 100 && readEvents().filter(e => e.type === 'apply').length < 1; i += 1) {
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(readEvents().filter(e => e.type === 'apply').length, 1)

  // Trigger config change -> dispose old + apply new
  writeFileSync(cfgPath, JSON.stringify({ enabled: true, port: 17911 }, null, 2))
  for (let i = 0; i < 100 && readEvents().filter(e => e.type === 'apply').length < 2; i += 1) {
    await new Promise(r => setTimeout(r, 25))
  }
  const afterReload = readEvents()
  assert.equal(afterReload.filter(e => e.type === 'apply').length, 2)
  assert.equal(afterReload.filter(e => e.type === 'dispose').length, 1)

  // Remove addon directory -> hot-unload disposes active handle
  rmSync(addonDir, { recursive: true, force: true })
  for (let i = 0; i < 100 && readEvents().filter(e => e.type === 'dispose').length < 2; i += 1) {
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(readEvents().filter(e => e.type === 'dispose').length, 2)
  for (const cleanup of env.cleanups) await cleanup()

  // Verify v2 lease notifications fire when (epoch, serial) changes even with same writable=true
  let lease = { access: 'locked', epoch: 1, serial: 1, reason: null }
  let leaseCb
  const externalRunCbs = new Set()
  const leaseEvents = []
  const runEvents = []
  const rt = {
    ctx: { on: () => () => {} },
    state: {
      revision: 1,
      mainBotIds: ['main1'],
      bots: {
        main1: { id: 'main1', name: 'Main', externalAccess: false },
        ext1: { id: 'ext1', name: 'Ext', externalAccess: true },
        priv1: { id: 'priv1', name: 'Priv', externalAccess: false },
      },
      externalSessions: {},
    },
    externalOwners: new Map(),
    externalPastOwners: new Map(),
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    teamWriteLease: () => lease,
    assertTeamWriteLease: (l) => {
      if (l?.access !== 'locked' || l.epoch !== lease.epoch || l.serial !== lease.serial) {
        throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
      }
      return lease
    },
    onWriteLeaseChanged: (cb) => { leaseCb = cb; return () => { leaseCb = undefined } },
    onExternalRunChanged: (cb) => { externalRunCbs.add(cb); return () => externalRunCbs.delete(cb) },
    emitExternalRunChanged: (snap) => { for (const cb of externalRunCbs) cb(snap) },
    botOf: id => rt.state.bots[id],
    isMain: id => rt.state.mainBotIds.includes(id),
    chatOf: id => `chat-${id}`,
    createSession: async () => 'ses-ext-1',
    externalAddress: tid => `ext:${tid}`,
    cachedCatalog: () => [],
    cachedDefault: () => '',
  }
  const backend = createRtBackend(rt)
  assert.equal(backend.apiVersion, 2)
  backend.onWriteLeaseChanged(state => leaseEvents.push(state))
  backend.subscribe(ev => runEvents.push(ev))

  const acquired = await backend.acquireWriteLease()
  assert.deepEqual(acquired, { access: 'locked', epoch: 1, serial: 1, reason: null })
  lease = { access: 'locked', epoch: 2, serial: 1, reason: null }
  leaseCb()
  assert.equal(leaseEvents.length, 1)
  assert.equal(leaseEvents[0].epoch, 2)
  assert.throws(() => backend.assertWriteLease(acquired), { code: 'ELOCKLOST' })

  const thread = await backend.ensureExternalThread({ botId: 'ext1', callerId: 'alice', threadKey: 'default' })
  assert.equal(thread.botId, 'ext1')
  assert.equal(thread.sessionId, 'ses-ext-1')
  await assert.rejects(() => backend.ensureExternalThread({ botId: 'main1', callerId: 'alice', threadKey: 'default' }), { status: 403 })
  await assert.rejects(() => backend.ensureExternalThread({ botId: 'priv1', callerId: 'alice', threadKey: 'default' }), { status: 403 })
  assert.equal((await backend.getBot('ext1')).externalAccess, true)
  assert.equal((await backend.getBot('priv1')).externalAccess, false)

  rt.emitExternalRunChanged({ runId: 'r1', rootWorkId: 'w_ext_r1', stateVersion: 3, status: 'completed' })
  assert.equal(runEvents.length, 1)
  assert.equal(runEvents[0].type, 'external.run.changed')
  assert.equal(runEvents[0].runId, 'r1')

  const ctrl = { status: () => ({ available: true }) }
  const unregister = backend.registerEdgeAdmin(ctrl)
  assert.equal(rt.edgeAdminController, ctrl)
  unregister()
  assert.equal(rt.edgeAdminController, undefined)

  // sendExternalMessage rejects cancel-tombstoned runs with 409 (using actual coordDb shape)
  const kicked = []
  rt.kickScheduler = async (arg) => { kicked.push(arg) }
  rt.coordDb = {
    readonly: false,
    isClosed: () => false,
    openExternalRootWork: ({ runId, rootWorkId }) => ({ accepted: false, cancelled: true, reason: 'cancel_tombstoned', runId, rootWorkId }),
    answerExternalQuestionWait: ({ rootWorkId, opId }) => (
      opId === 'op-replay'
        ? { ok: true, replayed: true, wait: { waitId: 'wt_q_1' }, work: { workId: rootWorkId, status: 'queued' } }
        : { ok: true, replayed: false, wait: { waitId: 'wt_q_1' }, work: { workId: rootWorkId, status: 'queued' } }
    ),
    evaluateExternalRootTransition: () => ({ changed: false }),
  }
  await assert.rejects(
    () => backend.sendExternalMessage({ runId: 'r_tomb', rootWorkId: 'w_ext_r_tomb', threadId: thread.threadId, botId: 'ext1', callerId: 'alice', requestId: 'req_tomb', text: 'late' }),
    err => err.code === 'bot/cancelled' && err.status === 409,
  )

  // answerExternalQuestion kicks scheduler on fresh queued answer, not on replay
  const freshAns = await backend.answerExternalQuestion({ runId: 'r1', rootWorkId: 'w_ext_r1', waitId: 'wt_q_1', version: 1, callerId: 'alice', answer: 'yes', opId: 'op-fresh', payloadDigest: 'd1' })
  assert.equal(freshAns.ok, true)
  await backend.answerExternalQuestion({ runId: 'r1', rootWorkId: 'w_ext_r1', waitId: 'wt_q_1', version: 1, callerId: 'alice', answer: 'yes', opId: 'op-replay', payloadDigest: 'd1' })
  assert.deepEqual(kicked, [{ workId: 'w_ext_r1' }])

  // sendExternalMessage & answerExternalQuestion emit external.run.changed via rt.emitExternalRunChanged
  runEvents.length = 0
  rt.coordDb.openExternalRootWork = ({ runId, rootWorkId }) => ({
    accepted: true,
    snapshot: { runId, rootWorkId, stateVersion: 1, status: 'queued' },
  })
  rt.coordDb.evaluateExternalRootTransition = () => ({
    changed: true,
    snapshot: { runId: 'r1', rootWorkId: 'w_ext_r1', stateVersion: 4, status: 'running' },
  })
  const sentOk = await backend.sendExternalMessage({ runId: 'r_open', rootWorkId: 'w_ext_r_open', threadId: thread.threadId, botId: 'ext1', callerId: 'alice', requestId: 'req_open', text: 'hello' })
  assert.equal(sentOk.ok, true)
  assert.equal(runEvents.some(ev => ev.type === 'external.run.changed' && ev.runId === 'r_open'), true)
  const ansOk = await backend.answerExternalQuestion({ runId: 'r1', rootWorkId: 'w_ext_r1', waitId: 'wt_q_1', version: 1, callerId: 'alice', answer: 'yes', opId: 'op-emit', payloadDigest: 'd2' })
  assert.equal(ansOk.ok, true)
  assert.equal(runEvents.some(ev => ev.type === 'external.run.changed' && ev.runId === 'r1' && ev.stateVersion === 4), true)

  // Fallback emission from res.snapshot when evaluateExternalRootTransition reports changed: false
  runEvents.length = 0
  rt.coordDb.answerExternalQuestionWait = ({ rootWorkId }) => ({
    ok: true,
    replayed: false,
    wait: { waitId: 'wt_q_2' },
    work: { workId: rootWorkId, status: 'queued' },
    snapshot: { runId: 'r1', rootWorkId, stateVersion: 5, status: 'queued' },
  })
  rt.coordDb.evaluateExternalRootTransition = () => ({ changed: false })
  const ansFallback = await backend.answerExternalQuestion({ runId: 'r1', rootWorkId: 'w_ext_r1', waitId: 'wt_q_2', version: 2, callerId: 'alice', answer: 'ok', opId: 'op-fallback', payloadDigest: 'd3' })
  assert.equal(ansFallback.ok, true)
  assert.equal(runEvents.some(ev => ev.type === 'external.run.changed' && ev.runId === 'r1' && ev.stateVersion === 5), true)

  backend.dispose()
})

test('createRtBackend exposes Bot deny lists and forwards explicit capability deny or legacy attachment calls', async () => {
  const bot = { id: 'b1', name: 'Chief', role: 'Lead', capabilities: ['guide', 'echo'], packs: [], capabilityDeny: ['echo'] }
  const calls = []
  const rt = {
    ctx: { on: () => () => {} },
    state: {
      revision: 1,
      mainBotIds: ['b1'],
      bots: { b1: bot },
      capabilities: { items: {} },
    },
    load: async () => {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    chatOf: id => `sess-${id}`,
    cachedCatalog: () => [],
    cachedDefault: () => '',
    permissionCatalog: () => null,
    capabilityLibraryView: () => [
      { name: 'guide', kind: 'skill', description: 'Guide', builtin: false },
      { name: 'echo', kind: 'mcp', description: 'Echo', builtin: false, disabled: true },
    ],
    capabilityEndpoint: async (endpoint, body) => {
      calls.push({ endpoint, body })
      return {}
    },
  }
  const backend = createRtBackend(rt)
  try {
    const settings = await backend.getBotSettings('b1')
    assert.deepEqual(settings.bot.capabilityDeny, ['echo'])
    assert.deepEqual(settings.capabilities, [
      { name: 'guide', kind: 'skill', description: 'Guide', builtin: false },
      { name: 'echo', kind: 'mcp', description: 'Echo', builtin: false, disabled: true },
    ])

    await backend.setBotCapability('b1', { name: 'guide', denied: true })
    await backend.setBotCapability('b1', { name: 'guide', denied: false })
    await backend.setBotCapability('b1', { name: 'guide', attached: true, mode: 'catalog' })
    await backend.setBotCapability('b1', { name: 'guide', attached: false })
    await backend.setBotCapability('b1', { name: 'guide', attached: true, denied: false })
    assert.deepEqual(calls, [
      { endpoint: 'bot-capability', body: { botId: 'b1', name: 'guide', denied: true } },
      { endpoint: 'bot-capability', body: { botId: 'b1', name: 'guide', denied: false } },
      { endpoint: 'bot-capability', body: { botId: 'b1', name: 'guide', attached: true, mode: 'catalog' } },
      { endpoint: 'bot-capability', body: { botId: 'b1', name: 'guide', attached: false } },
      { endpoint: 'bot-capability', body: { botId: 'b1', name: 'guide', attached: true, denied: false } },
    ])
    await assert.rejects(
      () => backend.setBotCapability('b1', { name: 'guide', denied: 'yes' }),
      err => err.code === 'bot/invalid' && err.status === 400,
    )
    assert.equal(calls.length, 5)
  } finally {
    backend.dispose()
  }
})

test('listMessagesAfter passes externalView and real displayItems projects external caller turns even when exchangeTurns contains the turn', async (t) => {
  const seenOptions = []
  const partId = 'ext-ses-1'
  const rt = {
    ctx: {
      on: () => () => {},
      sessionController: {
        page: async () => ({
          hasMore: false,
          records: [
            { event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
            {
              event: {
                seq: 2,
                type: 'user/message',
                time: 100,
                data: {
                  content: [{ type: 'text', text: '[keep brackets] Reply PONG' }],
                  source: { kind: 'bot', form: 'relay', role: 'request', coordWorkId: 'w_ext_r1' },
                },
              },
            },
            {
              event: {
                seq: 3,
                type: 'assistant/message',
                time: 200,
                data: { turn: 1, message: { content: [{ type: 'text', text: 'PONG' }] } },
              },
            },
          ],
        }),
      },
    },
    state: {
      revision: 1,
      mainBotIds: [],
      bots: { ext1: { id: 'ext1', name: 'Ext', externalAccess: true } },
      externalSessions: {
        thr_1: { threadId: 'thr_1', botId: 'ext1', sessionId: partId, segments: [] },
      },
      exchangeTurns: { [partId]: [1] },
    },
    load: async () => {},
    botOf: id => rt.state.bots[id],
    resolveLiveAgent: async () => undefined,
    displayItems: (_sid, events, _session, _seedTurn, opts) => {
      seenOptions.push(opts)
      return events
        .filter(ev => ev.type === 'user/message' || ev.type === 'assistant/message')
        .map(ev => ({
          kind: ev.type === 'user/message' ? 'user' : 'bot',
          seq: ev.seq,
          turn: 1,
          text: ev.type === 'user/message' ? ev.data.content[0].text : ev.data.message.content[0].text,
          time: ev.time,
        }))
    },
  }
  const backend = createRtBackend(rt)
  const modeC = await backend.listMessagesAfter('ext1', { threadId: 'thr_1', sessionId: partId, limit: 30 })
  assert.deepEqual(seenOptions, [{ externalView: true }])
  assert.equal(modeC.items.length, 2)
  assert.equal(modeC.items[0].kind, 'user')
  assert.equal(modeC.items[1].kind, 'bot')
  const modeA = await backend.listMessagesAfter('ext1', { threadId: 'thr_1', limit: 30 })
  assert.deepEqual(seenOptions[1], { externalView: true })
  assert.equal(modeA.items.length, 2)
  backend.dispose()

  // Real parts.js displayItems test with externalView: true
  const home = mkdtempSync(join(tmpdir(), 'ext-display-items-'))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    bots: { ext1: { id: 'ext1', name: 'Ext', sessionId: 'ext1', externalAccess: true, createdAt: 1 } },
    rooms: {},
    mainBotIds: [],
    exchangeTurns: { [partId]: [1] },
  }))
  const realRt = createRuntime(ctx, { home, memory: false })
  await realRt.load()
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 2,
      type: 'user/message',
      time: 100,
      data: {
        content: [{ type: 'text', text: '[keep brackets] Reply PONG' }],
        source: { kind: 'bot', form: 'relay', role: 'request', coordWorkId: 'w_ext_r1' },
      },
    },
    {
      seq: 3,
      type: 'user/message',
      time: 150,
      data: {
        content: [{ type: 'text', text: 'internal sub-bot reply' }],
        source: { kind: 'bot', form: 'relay', role: 'reply', senderSessionId: 'sub1', coordWorkId: 'w_ext_r1' },
      },
    },
    {
      seq: 4,
      type: 'assistant/message',
      time: 200,
      data: { turn: 1, message: { content: [{ type: 'text', text: 'PONG' }] } },
    },
  ]
  // Default view still hides turn 1 assistant reply and emits no user/bot items via exchangeTurns
  assert.deepEqual(realRt.displayItems(partId, events).filter(item => item.kind === 'user' || item.kind === 'bot'), [])
  // External view ignores exchangeTurns, preserves caller prompt verbatim, and does not surface sub-Bot reply as user
  const extItems = realRt.displayItems(partId, events, undefined, undefined, { externalView: true })
  assert.equal(extItems.some(item => item.kind === 'user' && item.text === '[keep brackets] Reply PONG'), true)
  assert.equal(extItems.some(item => item.kind === 'bot' && item.text === 'PONG'), true)
  assert.equal(extItems.some(item => item.kind === 'user' && item.text.includes('internal sub-bot reply')), false)

  // External view with includeQuestions preserves callId on question items, strips [Answer · wait ...] prefix, and keeps answeredBy
  const qAndAnsEvents = [
    { seq: 10, type: 'tool/call', time: 300, data: { name: 'ask_user', callId: 'call_ext_q1', arguments: { question: 'Save?', options: [{ label: 'Yes' }] } } },
    {
      seq: 11,
      type: 'user/message',
      time: 400,
      data: {
        content: [{ type: 'text', text: '[Answer · wait wt_q_9]\nYes' }],
        source: { kind: 'bot', form: 'relay', role: 'answer', answeredBy: 'desktop', coordWorkId: 'w_ext_r1' },
      },
    },
  ]
  const qAndAnsItems = realRt.displayItems(partId, qAndAnsEvents, undefined, undefined, { externalView: true, includeQuestions: true })
  assert.equal(qAndAnsItems.find(item => item.kind === 'question')?.callId, 'call_ext_q1')
  const deskAns = qAndAnsItems.find(item => item.kind === 'user')
  assert.equal(deskAns?.text, 'Yes')
  assert.equal(deskAns?.answeredBy, 'desktop')

  // normalizePartItems (through listMessagesAfter) preserves callId on question and answeredBy on user
  const metaRt = {
    ctx: {
      on: () => () => {},
      sessionController: {
        page: async () => ({
          hasMore: false,
          records: [
            { event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
            { event: qAndAnsEvents[0] },
            { event: qAndAnsEvents[1] },
          ],
        }),
      },
    },
    state: {
      revision: 1,
      mainBotIds: [],
      bots: { ext1: { id: 'ext1', name: 'Ext', externalAccess: true } },
      externalSessions: { thr_meta: { threadId: 'thr_meta', botId: 'ext1', sessionId: partId, segments: [] } },
      exchangeTurns: {},
    },
    load: async () => {},
    botOf: id => metaRt.state.bots[id],
    resolveLiveAgent: async () => undefined,
    displayItems: (_sid, evs, _session, _seedTurn, opts) => realRt.displayItems(_sid, evs, _session, _seedTurn, opts),
  }
  const metaBackend = createRtBackend(metaRt)
  const metaPage = await metaBackend.listMessagesAfter('ext1', { threadId: 'thr_meta', includeQuestions: true, limit: 20 })
  assert.equal(metaPage.items.find(item => item.kind === 'question')?.callId, 'call_ext_q1')
  assert.equal(metaPage.items.find(item => item.kind === 'user')?.answeredBy, 'desktop')
  assert.equal(metaPage.items.find(item => item.kind === 'user')?.text, 'Yes')

  // Mixed inbox batching: source.externalAnswers isolates desktop answer from sub-Bot result regardless of order
  const mixedResultThenAnswer = [
    {
      seq: 20,
      type: 'user/message',
      time: 500,
      data: {
        content: [{ type: 'text', text: '[Result for call c1]\ninternal sub output\n\n[Answer · wait wt_q_mix]\nYes' }],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'answer',
          answeredBy: 'desktop',
          externalAnswers: [{ text: 'Yes', answeredBy: 'desktop' }],
          coordWorkId: 'w_ext_r1',
        },
      },
    },
  ]
  const mixed1 = realRt.displayItems(partId, mixedResultThenAnswer, undefined, undefined, { externalView: true })
  assert.deepEqual(mixed1.filter(i => i.kind === 'user').map(i => ({ text: i.text, answeredBy: i.answeredBy })), [{ text: 'Yes', answeredBy: 'desktop' }])

  const mixedAnswerThenResult = [
    {
      seq: 21,
      type: 'user/message',
      time: 600,
      data: {
        content: [{ type: 'text', text: '[Answer · wait wt_q_mix]\nYes\n\n[Result for call c1]\ninternal sub output' }],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'reply',
          senderSessionId: 'sub1',
          externalAnswers: [{ text: 'Yes', answeredBy: 'desktop' }],
          coordWorkId: 'w_ext_r1',
        },
      },
    },
  ]
  const mixed2 = realRt.displayItems(partId, mixedAnswerThenResult, undefined, undefined, { externalView: true })
  assert.deepEqual(mixed2.filter(i => i.kind === 'user').map(i => ({ text: i.text, answeredBy: i.answeredBy })), [{ text: 'Yes', answeredBy: 'desktop' }])
  metaBackend.dispose()
})

test('archiveExternalThread and pruneExternalSessions archive external sessions in workspaceRegistry', async (t) => {
  const archived = []
  const saveEvents = []
  const rt = {
    ctx: {
      on: () => () => {},
      workspaceRegistry: {
        archiveSession: async (sid, opts) => {
          archived.push({ sid, opts, stillLive: rt.externalOwners.has(sid) })
          if (sid === 'ses-missing') {
            const err = new Error('missing')
            err.name = 'WorkspaceUnknownSessionError'
            throw err
          }
        },
      },
    },
    state: {
      revision: 1,
      mainBotIds: [],
      bots: { ext1: { id: 'ext1', name: 'Ext', externalAccess: true } },
      externalSessions: {
        thr_arch: {
          threadId: 'thr_arch',
          botId: 'ext1',
          role: 'root',
          sessionId: 'ses-live',
          segments: [{ sessionId: 'ses-seg-1' }, { sessionId: 'ses-missing' }, { sessionId: 'ses-live' }],
          createdAt: 1,
          updatedAt: 1,
        },
      },
    },
    externalOwners: new Map([['ses-live', { threadId: 'thr_arch', botId: 'ext1' }]]),
    externalPastOwners: new Map(),
    load: async () => {},
    save: async () => { saveEvents.push('saved') },
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 1, serial: 1, reason: null }),
    assertTeamWriteLease: l => l,
    onWriteLeaseChanged: () => () => {},
    onExternalRunChanged: () => () => {},
    botOf: id => rt.state.bots[id],
    isMain: () => false,
    chatOf: id => `chat-${id}`,
    cachedCatalog: () => [],
    cachedDefault: () => '',
  }
  const backend = createRtBackend(rt)
  t.after(() => backend.dispose())
  const res = await backend.archiveExternalThread('thr_arch')
  assert.equal(res.ok, true)
  assert.deepEqual(saveEvents, ['saved'])
  assert.deepEqual(archived, [
    { sid: 'ses-live', opts: { stopActivity: true }, stillLive: false },
    { sid: 'ses-seg-1', opts: { stopActivity: true }, stillLive: false },
    { sid: 'ses-missing', opts: { stopActivity: true }, stillLive: false },
  ])

  // Real store.js pruneExternalSessions archives expired entries and dropped segment overflow.
  const pruned = []
  const home = mkdtempSync(join(tmpdir(), 'ext-prune-archive-'))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { archiveSession: async (sid, opts) => { pruned.push({ sid, opts }) } }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const oldAt = Date.now() - 20 * 24 * 60 * 60 * 1000
  const overflowSegments = Array.from({ length: 34 }, (_, i) => ({ sessionId: `seg-ov-${i}` }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    bots: { ext1: { id: 'ext1', name: 'Ext', sessionId: 'ext1', externalAccess: true, createdAt: 1 } },
    rooms: {},
    mainBotIds: [],
    externalSessions: {
      thr_expired: { threadId: 'thr_expired', botId: 'ext1', sessionId: 'ses-expired', segments: [{ sessionId: 'ses-exp-seg' }], archivedAt: oldAt },
      thr_orphan: { threadId: 'thr_orphan', botId: 'deleted-bot', sessionId: 'ses-orphan', segments: [] },
      thr_seg_ov: { threadId: 'thr_seg_ov', botId: 'ext1', sessionId: 'ses-seg-live', segments: overflowSegments },
    },
  }))
  const realRt = createRuntime(ctx, { home, memory: false })
  await realRt.load()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pruned.map(item => item.sid).sort(), ['seg-ov-0', 'seg-ov-1', 'ses-exp-seg', 'ses-expired', 'ses-orphan'])
  assert.ok(pruned.every(item => item.opts?.stopActivity === true))
  assert.equal('thr_expired' in realRt.state.externalSessions, false)
  assert.equal('thr_orphan' in realRt.state.externalSessions, false)
  assert.equal(realRt.state.externalSessions.thr_seg_ov.segments.length, 32)
})
