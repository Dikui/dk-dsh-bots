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
  edgeSkillProvider,
  encodeMessageCursor,
  encodeOlderCursor,
  install as installBotsService,
} from '../src/host/bots-service.js'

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
  assert.deepEqual(settings.bot.dshAccess, { mode: 'inherit', skills: true, deny: [], allow: [] })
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

  // 3. Minimal real addon receives dkBots + config.dshHome and disposes cleanly
  const hookHome = mkdtempSync(join(tmpdir(), 'dke-bots-hook-'))
  t.after(() => rmSync(hookHome, { recursive: true, force: true }))
  const hookMarker = join(hookHome, 'lifecycle.json')
  const hookAddonDir = join(hookHome, 'dk-dsh-gateway', 'addon')
  mkdirSync(hookAddonDir, { recursive: true })
  writeFileSync(join(hookAddonDir, 'index.js'), `
    import { writeFileSync } from 'node:fs'
    export function apply(ctx, config) {
      const state = { applied: true, disposed: false, hasDkBots: Boolean(ctx.get('dkBots')), dshHome: config.dshHome }
      writeFileSync(${JSON.stringify(hookMarker)}, JSON.stringify(state))
      return {
        dispose() {
          state.disposed = true
          writeFileSync(${JSON.stringify(hookMarker)}, JSON.stringify(state))
        },
      }
    }
  `)
  const hookEnv = makeMinimalFakeRt(hookHome)
  installBotsService(hookEnv.rt)
  for (let i = 0; i < 100 && !existsSync(hookMarker); i += 1) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(existsSync(hookMarker), true)
  const appliedState = JSON.parse(readFileSync(hookMarker, 'utf8'))
  assert.deepEqual(appliedState, { applied: true, disposed: false, hasDkBots: true, dshHome: hookHome })
  for (const cleanup of hookEnv.cleanups) await cleanup()
  const disposedState = JSON.parse(readFileSync(hookMarker, 'utf8'))
  assert.equal(disposedState.disposed, true)

  // 4. End-to-end: CLI install copies real edge-gateway addon into dshHome and install(rt) boots + disposes it
  const realHome = mkdtempSync(join(tmpdir(), 'dke-bots-real-'))
  t.after(() => rmSync(realHome, { recursive: true, force: true }))
  const cli = resolve(import.meta.dirname, '..', 'packages', 'dk-dsh-edge-gateway', 'bin', 'edge-cli.mjs')
  const configPath = join(realHome, 'dk-dsh-gateway', 'config.json')
  execFileSync(process.execPath, [cli, 'install', '--config', configPath, '--no-enable'], { encoding: 'utf8' })
  writeFileSync(configPath, JSON.stringify({ enabled: true, host: '127.0.0.1', port: 0 }, null, 2))
  const realEnv = makeMinimalFakeRt(realHome)
  installBotsService(realEnv.rt)
  const dbPath = join(realHome, 'dk-dsh-gateway', 'gateway.sqlite')
  for (let i = 0; i < 100 && !existsSync(dbPath); i += 1) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(existsSync(dbPath), true)
  await new Promise(r => setTimeout(r, 60))
  for (const cleanup of realEnv.cleanups) await cleanup()
  assert.equal(realEnv.provided.has('dkBots'), false)
})

test('bots-service registers bundled setup-edge-feishu skill provider and hot-loads, hot-reloads on config change, and hot-unloads addon', async (t) => {
  // 1. Bundled setup-edge-feishu skill provider
  const provider = edgeSkillProvider()
  assert.equal(provider.name, 'ds-bot-edge-addon')
  const items = await provider.list()
  const setupSkill = items.find(item => item.name === 'setup-edge-feishu')
  assert.ok(setupSkill)
  assert.match(setupSkill.description, /edge|feishu/i)
  const loaded = await provider.get(setupSkill)
  assert.match(loaded.content, /edge-addon\.mjs/)
  assert.match(loaded.content, /--app-secret-stdin/)

  // 2. Hot-load, hot-reload on config.json change, and hot-uninstall without restarting host
  const hotHome = mkdtempSync(join(tmpdir(), 'dke-bots-hot-'))
  t.after(() => rmSync(hotHome, { recursive: true, force: true }))
  const providers = []
  const env = makeMinimalFakeRt(hotHome)
  env.rt.config = { edgeAddonPollMs: 30 }
  env.rt.addBotSkillProvider = (fn) => { providers.push(fn) }
  installBotsService(env.rt)
  assert.equal(providers.includes(edgeSkillProvider), true)

  const gwDir = join(hotHome, 'dk-dsh-gateway')
  const addonDir = join(gwDir, 'addon')
  const cfgPath = join(gwDir, 'config.json')
  const logPath = join(hotHome, 'events.jsonl')
  mkdirSync(addonDir, { recursive: true })
  writeFileSync(cfgPath, JSON.stringify({ enabled: true }))
  writeFileSync(join(addonDir, 'index.js'), `
    import { appendFileSync } from 'node:fs'
    export function apply(_ctx, config) {
      appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ type: 'apply', dshHome: config.dshHome }) + '\\n')
      return {
        dispose() {
          appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ type: 'dispose' }) + '\\n')
        },
      }
    }
  `)

  const readEvents = () => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []

  for (let i = 0; i < 100 && readEvents().filter(e => e.type === 'apply').length < 1; i += 1) {
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(readEvents().filter(e => e.type === 'apply').length, 1)

  // Trigger config change (different byte size + fresh mtime) -> dispose old + apply new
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
})
