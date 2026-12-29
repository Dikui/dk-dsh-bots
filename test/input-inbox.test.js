import assert from 'node:assert/strict'
import {
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { fileBoundaryRefusal } from '../src/host/file-boundary.js'
import {
  MAX_STAGED_INPUT_FILE_BYTES,
  STAGED_INBOX_DIR,
  isSensitiveSourcePath,
  stageInputFiles,
} from '../src/host/input-inbox.js'
import {
  formatInputFileMention,
  handleStagedIntake,
  installInputInbox,
  isBotOrGroupComposerSession,
  needsBotDesktopStaging,
} from '../src/client/input-inbox.js'

function createWorld(t, { sharedDirs = [] } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-input-inbox-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dshHome = join(base, 'ds-home')
  const team = join(base, 'team')
  const downloads = join(base, 'Downloads')
  const groupDir = join(base, 'group-work')
  const shared = join(base, 'shared')
  mkdirSync(join(dshHome, 'data'), { recursive: true })
  mkdirSync(team, { recursive: true })
  mkdirSync(downloads, { recursive: true })
  mkdirSync(groupDir, { recursive: true })
  mkdirSync(shared, { recursive: true })
  writeFileSync(join(dshHome, 'data', 'secret.txt'), 'host-secret')
  const state = {
    bots: {
      asset: { id: 'asset', name: '资产管理员', sessionId: 's-asset', extraDirs: [] },
      chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', extraDirs: [] },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', sessionId: 's-r1', workDir: groupDir, members: ['asset', 'chief'], sessions: { asset: 's-r1-asset', chief: 's-r1-chief' } },
    },
    sharedDirs,
  }
  const chatOwners = new Map([['s-asset', 'asset'], ['s-chief', 'chief']])
  const groupOwners = new Map([
    ['s-r1-asset', { roomId: 'r1', botId: 'asset' }],
    ['s-r1-chief', { roomId: 'r1', botId: 'chief' }],
  ])
  const rt = {
    dshHome,
    home: dshHome,
    state,
    teamFolder: () => team,
    defaultTeamFolder: () => team,
    workDirOf: ({ botId, roomId } = {}) => roomId ? state.rooms[roomId]?.workDir : state.bots[botId]?.workDir,
    extraDirsOf: ({ botId, roomId } = {}) => [
      ...(roomId ? state.rooms[roomId]?.extraDirs ?? [] : []),
      ...(botId && !state.rooms[roomId]?.workDir ? state.bots[botId]?.extraDirs ?? [] : []),
    ],
    chatOwners,
    groupOwners,
    taskOwners: new Map(),
    pastOwners: new Map(),
    chatOf: id => state.bots[id]?.sessionId,
    botOf: id => state.bots[id],
    roomOf: ref => state.rooms[ref] ?? Object.values(state.rooms).find(r => r.sessionId === ref),
    isBotSession: sid => chatOwners.has(sid) || groupOwners.has(sid),
    selfOf: sid => chatOwners.get(sid) ?? groupOwners.get(sid)?.botId,
    sessionFolder: session => (groupOwners.has(session?.id) ? groupDir : team),
    inData: async target => target.startsWith(dshHome) && !target.startsWith(team),
    guarded: async () => false,
  }
  return { base, dshHome, team, downloads, groupDir, shared, rt }
}

const callTool = (name, args, sessionId) => ({
  name,
  arguments: args,
  agent: { id: sessionId, session: { id: sessionId, header: {} } },
})

test('stages external files read-only into .bot-inbox, deduplicates, and protects against writes', async (t) => {
  const w = createWorld(t)
  const srcFile = join(w.downloads, 'nexttoken-016-2026-年终总结-完整文字稿.md')
  const content = '# 访谈文字稿\n完整内容\n'
  writeFileSync(srcFile, content)

  const first = await stageInputFiles(w.rt, {
    sessionId: 's-asset',
    items: [{ path: srcFile, name: basename(srcFile), isDirectory: false }],
  })
  assert.equal(first.results.length, 1)
  const staged = first.results[0]
  assert.equal(staged.status, 'staged')
  assert.equal(staged.isDirectory, false)
  assert.equal(staged.name, 'nexttoken-016-2026-年终总结-完整文字稿.md')
  assert.ok(staged.path.startsWith(join(w.team, STAGED_INBOX_DIR)))
  assert.equal(readFileSync(staged.path, 'utf8'), content)
  assert.equal(statSync(staged.path).mode & 0o222, 0, 'staged file must be read-only (0o444)')

  // Both asset bot and sibling bot sharing the team workspace can read it, neither can write it.
  assert.equal(fileBoundaryRefusal(w.rt, 's-asset', callTool('read', { file_path: staged.path }, 's-asset')), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, 's-chief', callTool('read', { file_path: staged.path }, 's-chief')), undefined)
  assert.match(fileBoundaryRefusal(w.rt, 's-asset', callTool('write', { file_path: staged.path }, 's-asset')) ?? '', /staged inbox files are read-only/)
  assert.match(fileBoundaryRefusal(w.rt, 's-asset', callTool('edit', { file_path: staged.path }, 's-asset')) ?? '', /staged inbox files are read-only/)
  assert.match(
    fileBoundaryRefusal(w.rt, 's-asset', callTool('apply_patch', { input: `*** Begin Patch\n*** Update File: ${staged.path}\n*** End Patch` }, 's-asset')) ?? '',
    /staged inbox files are read-only/,
  )

  // Original external path stays refused with actionable guidance.
  const denied = fileBoundaryRefusal(w.rt, 's-asset', callTool('read', { file_path: srcFile }, 's-asset')) ?? ''
  assert.match(denied, /outside the authorized folders/)
  assert.match(denied, /add or drag the file into the chat/)

  // Deduplication on repeat staging yields identical path and bucket.
  const second = await stageInputFiles(w.rt, {
    sessionId: 's-asset',
    items: [{ path: srcFile, name: basename(srcFile), isDirectory: false }],
  })
  assert.equal(second.results[0].status, 'staged')
  assert.equal(second.results[0].path, staged.path)
  assert.equal(readdirSync(join(w.team, STAGED_INBOX_DIR)).length, 1)
})

test('stages group chat external files into the group workspace readable by all members', async (t) => {
  const w = createWorld(t)
  const srcFile = join(w.downloads, 'notes.md')
  writeFileSync(srcFile, 'group notes')
  const res = await stageInputFiles(w.rt, {
    sessionId: 's-r1',
    items: [{ path: srcFile, name: 'notes.md', isDirectory: false }],
  })
  assert.equal(res.results[0].status, 'staged')
  assert.ok(res.results[0].path.startsWith(join(w.groupDir, STAGED_INBOX_DIR)))
  assert.equal(fileBoundaryRefusal(w.rt, 's-r1-asset', callTool('read', { file_path: res.results[0].path }, 's-r1-asset')), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, 's-r1-chief', callTool('read', { file_path: res.results[0].path }, 's-r1-chief')), undefined)
})

test('keeps in-zone files and folders zero-copy without creating .bot-inbox', async (t) => {
  const w = createWorld(t)
  w.rt.state.sharedDirs = [{ path: w.shared, bots: ['asset'], mode: 'read' }]
  const localFile = join(w.team, 'doc.md')
  const localDir = join(w.team, 'subdir')
  const sharedFile = join(w.shared, 'ref.md')
  mkdirSync(localDir, { recursive: true })
  writeFileSync(localFile, 'local')
  writeFileSync(sharedFile, 'shared')

  const res = await stageInputFiles(w.rt, {
    sessionId: 's-asset',
    items: [
      { path: localFile, name: 'doc.md', isDirectory: false },
      { path: localDir, name: 'subdir', isDirectory: true },
      { path: sharedFile, name: 'ref.md', isDirectory: false },
    ],
  })
  assert.deepEqual(res.results.map(r => r.status), ['in-zone', 'in-zone', 'in-zone'])
  assert.equal(res.results[0].path, localFile)
  assert.equal(res.results[1].path, localDir)
  assert.equal(res.results[1].isDirectory, true)
  assert.equal(res.results[2].path, sharedFile)
  assert.equal(existsSync(join(w.team, STAGED_INBOX_DIR)), false)
})

test('refuses external directories, sensitive paths, host data, oversized files, and non-owner RPC calls', async (t) => {
  const w = createWorld(t)
  const extDir = join(w.downloads, 'folder')
  mkdirSync(extDir, { recursive: true })
  const envFile = join(w.downloads, '.env')
  writeFileSync(envFile, 'SECRET=1')
  const envExample = join(w.downloads, '.env.example')
  writeFileSync(envExample, 'EXAMPLE=1')
  const hostSecret = join(w.dshHome, 'data', 'secret.txt')
  const hugeFile = join(w.downloads, 'huge.bin')
  const fd = openSync(hugeFile, 'w')
  ftruncateSync(fd, MAX_STAGED_INPUT_FILE_BYTES + 1)
  closeSync(fd)

  const res = await stageInputFiles(w.rt, {
    sessionId: 's-asset',
    items: [
      { path: extDir, name: 'folder', isDirectory: true },
      { path: envFile, name: '.env', isDirectory: false },
      { path: hostSecret, name: 'secret.txt', isDirectory: false },
      { path: hugeFile, name: 'huge.bin', isDirectory: false },
      { path: envExample, name: '.env.example', isDirectory: false },
    ],
  })
  assert.deepEqual(res.results.map(r => [r.status, r.code]), [
    ['refused', 'directory-outside-workspace'],
    ['refused', 'sensitive-path'],
    ['refused', 'sensitive-path'],
    ['refused', 'too-large'],
    ['staged', undefined],
  ])
  assert.equal(isSensitiveSourcePath('/mock-home/alice/.ssh/id_rsa', '/mock-home/alice'), true)
  assert.equal(isSensitiveSourcePath('/mock-home/alice/.aws/credentials', '/mock-home/alice'), true)
  assert.equal(isSensitiveSourcePath('/mock-home/alice/.codex/auth.json', '/mock-home/alice'), true)
  assert.equal(isSensitiveSourcePath('/mock-home/alice/.claude/settings.json', '/mock-home/alice'), true)
  assert.equal(isSensitiveSourcePath('/mock-home/alice/Downloads/notes.md', '/mock-home/alice'), false)

  // Non-owner channelCall must be refused with 403 / bot/refused.
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-inbox-rpc-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  assert.ok(rt.channelRoutes().some(route => route.endpoint === 'stage-input-files' && route.domain === 'input-inbox' && route.readOnly === false))
  const deniedRpc = await rt.channelCall('stage-input-files', { sessionId: 's-x', items: [] }, undefined, { localDesktop: true })
  assert.equal(deniedRpc.ok, false)
  assert.equal(deniedRpc.error.code, 'bot/refused')
  assert.equal(deniedRpc.error.details.status, 403)
})

test('refuses protected .git paths, hard-linked files, uppercase .BOT-INBOX writes, and unshared group folders', async (t) => {
  const w = createWorld(t)
  const gitDir = join(w.team, '.git')
  mkdirSync(gitDir, { recursive: true })
  const gitConfig = join(gitDir, 'config')
  writeFileSync(gitConfig, '[remote "origin"]\nurl = https://example.invalid/repo.git\n')
  const extTarget = join(w.downloads, 'alias-target.txt')
  writeFileSync(extTarget, 'external-data')
  const hardLinked = join(w.team, 'hardlinked.txt')
  linkSync(extTarget, hardLinked)

  const res = await stageInputFiles(w.rt, {
    sessionId: 's-asset',
    items: [
      { path: gitConfig, name: 'config', isDirectory: false },
      { path: hardLinked, name: 'hardlinked.txt', isDirectory: false },
    ],
  })
  assert.deepEqual(res.results.map(r => [r.status, r.code]), [
    ['refused', 'sensitive-path'],
    ['refused', 'sensitive-path'],
  ])
  assert.equal(existsSync(join(w.team, STAGED_INBOX_DIR)), false)

  // Case-insensitive .BOT-INBOX write refusal even before .bot-inbox exists.
  const upperWrite = fileBoundaryRefusal(w.rt, 's-asset', callTool('write', { file_path: join(w.team, '.BOT-INBOX', 'bypass.txt') }, 's-asset')) ?? ''
  assert.match(upperWrite, /staged inbox files are read-only/)

  // Group without room.workDir refuses staging when a member has a custom bot.workDir outside teamFolder.
  const customDir = join(w.base, 'chief-custom')
  mkdirSync(customDir, { recursive: true })
  const legacyRoomShared = join(w.base, 'legacy-room-shared')
  mkdirSync(legacyRoomShared, { recursive: true })
  const legacyFile = join(legacyRoomShared, 'legacy.md')
  writeFileSync(legacyFile, 'legacy')
  w.rt.state.sharedDirs = [{ path: legacyRoomShared, bots: ['room:r1'], mode: 'read' }]
  const extNotes = join(w.downloads, 'notes.md')
  writeFileSync(extNotes, 'notes')
  // Legacy bots: ['room:<id>'] is NOT treated as in-zone (matches sharedForBot).
  const legacyRes = await stageInputFiles(w.rt, {
    sessionId: 's-r1',
    items: [{ path: legacyFile, name: 'legacy.md', isDirectory: false }],
  })
  assert.equal(legacyRes.results[0].status, 'staged')

  w.rt.state.rooms.r2 = { id: 'r2', name: 'Mixed', sessionId: 's-r2', members: ['asset', 'chief'], sessions: {} }
  w.rt.state.bots.chief.workDir = customDir
  await assert.rejects(
    () => stageInputFiles(w.rt, { sessionId: 's-r2', items: [{ path: extNotes, name: 'notes.md', isDirectory: false }] }),
    err => err?.code === 'bot/refused' && /do not share a common working folder/.test(err.message),
  )
})

test('client intake intercepts desktop external non-image gestures and ignores plain-text pastes, web files, images, and non-bot sessions', async () => {
  assert.equal(formatInputFileMention('/tmp/a b/report.md'), '@"/tmp/a b/report.md"')
  assert.equal(formatInputFileMention('/tmp/dir', true), '@/tmp/dir/')
  assert.equal(formatInputFileMention('C:\\work\\dir\\', true), '@C:\\work\\dir/')
  assert.equal(needsBotDesktopStaging([{ hostPath: '/tmp/a.md', isDirectory: false, file: { type: 'text/markdown' } }]), true)
  assert.equal(needsBotDesktopStaging([{ hostPath: '', isDirectory: false, file: { type: 'text/markdown' } }]), false)
  assert.equal(needsBotDesktopStaging([{ hostPath: '/tmp/p.png', isDirectory: false, file: { type: 'image/png' } }]), false)

  assert.equal(isBotOrGroupComposerSession({
    byId: {},
    roomsById: {},
    agentOf: {},
    agents: [{ id: 'a1', sessions: ['s-agent-only'] }],
  }, 's-agent-only'), false)
  assert.equal(isBotOrGroupComposerSession({
    byId: { 's-asset': { id: 'asset' } },
    roomsById: {},
  }, 's-asset', id => id === 's-asset'), false)

  const listeners = new Map()
  let modalElements = []
  const bgCard = {
    getAttribute: attr => (attr === 'data-composer-session' ? 's-asset' : null),
    closest: () => null,
    querySelector: () => ({ disabled: false }),
  }
  const doc = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
    querySelector: () => bgCard,
    querySelectorAll: () => modalElements,
  }
  let canInsert = true
  let addRefsResult = true
  const rpcCalls = []
  const insertedRefs = []
  const addedAttachments = []
  const notices = []
  const mockCtx = {
    sessions: {
      binding: sid => ({ ctx: { sid }, session: { getSnapshot: () => ({ subagent: null }) } }),
    },
    get: name => name === 'conversation' ? {
      input: {
        for: () => ({
          canInsertReferences: () => canInsert,
          addReferences: refs => {
            if (!addRefsResult) return false
            insertedRefs.push(...refs)
            return true
          },
          addAttachments: ids => { addedAttachments.push(...ids); return true },
        }),
      },
      createDrafts: (_sid, files) => files.map((f, i) => ({ id: `d-${i}`, file: f })),
      releaseDraftAttachments: () => {},
    } : undefined,
  }
  const makeCard = sid => ({
    getAttribute: attr => (attr === 'data-composer-session' ? sid : null),
    closest: () => null,
    querySelector: () => ({ disabled: false }),
  })
  const roster = {
    getSnapshot: () => ({
      bots: [{ id: 'asset', sessionId: 's-asset', parts: ['s-asset'] }],
      rooms: [],
      byId: { 's-asset': { id: 'asset' } },
      roomsById: {},
    }),
  }
  const stop = installInputInbox({
    ctx: mockCtx,
    roster,
    actions: { notice: (msg, opts) => notices.push([msg, opts]) },
    doc,
    getHostPath: file => file.__hostPath ?? '',
    stageCall: async (ep, payload) => {
      rpcCalls.push([ep, payload])
      return { results: [{ status: 'staged', path: '/ws/.bot-inbox/abcd/my doc.md', isDirectory: false, name: 'my doc.md' }] }
    },
  })

  // 1. Plain-text paste with @/path is never intercepted.
  let prevented = false
  listeners.get('paste')({
    defaultPrevented: false,
    clipboardData: { items: [], files: [], getData: () => '@/mock-home/victim/Downloads/secret.md' },
    target: { closest: sel => sel.includes('data-composer-card') ? makeCard('s-asset') : null },
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.equal(rpcCalls.length, 0)

  // 2. Non-Bot native DSH session is never intercepted.
  const extFile = { name: 'my doc.md', type: 'text/markdown', __hostPath: '/mock-home/u/Downloads/my doc.md' }
  listeners.get('change')({
    target: { tagName: 'INPUT', type: 'file', files: [extFile], value: 'fake', closest: () => makeCard('s-native') },
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.equal(rpcCalls.length, 0)

  // 3. Synthetic PasteGuard file (hostPath === '') and image-only drop are ignored.
  listeners.get('change')({
    target: { tagName: 'INPUT', type: 'file', files: [{ name: 'paste.txt', type: 'text/plain', __hostPath: '' }], value: 'x', closest: () => makeCard('s-asset') },
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  listeners.get('drop')({
    dataTransfer: { items: [], files: [{ name: 'pic.png', type: 'image/png', __hostPath: '/tmp/pic.png' }] },
    target: { closest: sel => sel.includes('data-composer-card') ? makeCard('s-asset') : null },
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.equal(rpcCalls.length, 0)

  // 4. Desktop external non-image file in Bot chat IS intercepted and staged with quoted path.
  let stopped = false
  listeners.get('change')({
    target: { tagName: 'INPUT', type: 'file', files: [extFile], value: 'picked', closest: () => makeCard('s-asset') },
    preventDefault: () => { prevented = true },
    stopPropagation: () => { stopped = true },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0][0], 'stage-input-files')
  assert.equal(insertedRefs.length, 1)
  assert.equal(insertedRefs[0].ref, '@"/ws/.bot-inbox/abcd/my doc.md"')
  assert.equal(insertedRefs[0].label, 'my doc.md')

  // 5. Missing host path falls back to browser upload.
  await handleStagedIntake({
    ctx: mockCtx,
    actions: { notice: (msg, opts) => notices.push([msg, opts]) },
    sessionId: 's-asset',
    entries: [{ file: new File(['hello'], 'remote.md', { type: 'text/markdown' }), name: 'remote.md', hostPath: '/remote/remote.md', isDirectory: false }],
    stageCall: async () => ({ results: [{ status: 'refused', code: 'missing', name: 'remote.md' }] }),
  })
  assert.deepEqual(addedAttachments, ['d-0'])
  assert.equal(notices.length, 0)

  // 6. Background paste behind a modal dialog is ignored.
  prevented = false
  modalElements = [{ contains: () => false }]
  listeners.get('paste')({
    defaultPrevented: false,
    clipboardData: { items: [], files: [extFile] },
    target: { closest: () => null },
    composedPath: () => [{ closest: () => null }],
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.equal(rpcCalls.length, 1)
  modalElements = []

  // 7. Paste whose composedPath()[0] is inside a Shadow DOM editable control is ignored.
  listeners.get('paste')({
    defaultPrevented: false,
    clipboardData: { items: [], files: [extFile] },
    target: { closest: () => null },
    composedPath: () => [{ closest: sel => sel.includes('input') ? {} : null }],
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.equal(rpcCalls.length, 1)

  // 8. When canInsertReferences() is false, event is not consumed or staged.
  canInsert = false
  listeners.get('change')({
    target: { tagName: 'INPUT', type: 'file', files: [extFile], value: 'picked', closest: () => makeCard('s-asset') },
    preventDefault: () => { prevented = true },
    stopPropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.equal(rpcCalls.length, 1)
  canInsert = true

  // 9. When addReferences returns false after staging, a warning notice is emitted instead of dropping silently.
  addRefsResult = false
  await handleStagedIntake({
    ctx: mockCtx,
    actions: { notice: (msg, opts) => notices.push([msg, opts]) },
    sessionId: 's-asset',
    entries: [{ file: extFile, name: 'my doc.md', hostPath: extFile.__hostPath, isDirectory: false }],
    stageCall: async () => ({ results: [{ status: 'staged', path: '/ws/.bot-inbox/abcd/my doc.md', isDirectory: false, name: 'my doc.md' }] }),
  })
  assert.equal(notices.length, 1)
  assert.equal(notices[0][1]?.tone, 'warn')
  addRefsResult = true

  stop()
})

test('tools.js filters context.toolStep, emits bot-tool-availability only when revoked tools exist, and keeps registration intact', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tool-avail-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = fakeContext()
  const variableHooks = new Map()
  const basePrompt = ctx.systemPrompt
  const origVariable = basePrompt.variable
  basePrompt.variable = (name, fn) => {
    variableHooks.set(name, fn)
    return typeof origVariable === 'function' ? origVariable.call(basePrompt, name, fn) : undefined
  }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  const sessionId = 's-asset-avail'
  rt.state.bots.asset = {
    id: 'asset',
    name: '资产管理员',
    sessionId,
    dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: ['dsh:tool:read'] },
  }
  rt.chatOwners.set(sessionId, 'asset')

  const variable = variableHooks.get('ds_bot_connector_scope')
  assert.equal(typeof variable, 'function', 'ds_bot_connector_scope variable must be registered')
  const agent = {
    id: sessionId,
    session: {
      id: sessionId,
      header: {},
      snapshotEvents: () => [{ type: 'request/header', data: { header: { tools: [{ name: 'read' }, { name: 'glob' }, { name: 'bash' }] } } }],
    },
    ctx: {
      tools: {
        getAll: () => [{ name: 'read' }, { name: 'glob' }, { name: 'bash' }, { name: 'mcp__pw__navigate' }],
        restrict: () => () => {},
      },
    },
  }
  // DSH runs variables BEFORE system-prompt/assemble; verify cold filtering on context.toolStep.
  const coldContext = { agent, scope: agent, toolStep: { agent, declarations: [{ name: 'read' }, { name: 'glob' }] } }
  variable(coldContext)
  assert.deepEqual(coldContext.toolStep.declarations.map(d => d.name), ['read'])

  const assemble = ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(assemble)

  // Real DSH assembly shape: NO `tools` property on assembled, only `sections`/`contexts`.
  const result = await assemble({}, { agent, toolStep: { agent, declarations: [{ name: 'read' }, { name: 'glob' }, { name: 'bash' }] } }, async () => ({
    sections: [
      { name: 'bot-identity', order: 10300, text: 'id' },
      { name: 'bot-memory', order: 10320, text: 'mem' },
      { name: 'tail', order: 10400, text: 'tail' },
    ],
  }))
  const avail = result.sections.find(s => s.name === 'bot-tool-availability')
  assert.ok(avail, 'should emit bot-tool-availability when historical tools from request/header were revoked')
  assert.equal(avail.order, 10325)
  assert.equal(avail.interpolate, false)
  assert.match(avail.text, /bash, glob/)
  assert.doesNotMatch(avail.text, /\bread\b/)
  assert.ok(result.sections.findIndex(s => s.name === 'bot-tool-availability') < result.sections.findIndex(s => s.name === 'tail'))

  // Without agent.ctx.tools.restrict (unisolated held), ds_bot_connector_scope fails closed to match ctx.tools.guard.
  const unisolatedId = 's-unisolated'
  rt.chatOwners.set(unisolatedId, 'asset')
  const unisolatedAgent = {
    id: unisolatedId,
    session: { id: unisolatedId, header: {}, snapshotEvents: () => [] },
    ctx: { tools: { getAll: () => [{ name: 'read' }, { name: 'glob' }] } },
  }
  const unisolatedContext = { agent: unisolatedAgent, scope: unisolatedAgent, toolStep: { agent: unisolatedAgent, declarations: [{ name: 'read' }, { name: 'glob' }] } }
  variable(unisolatedContext)
  assert.deepEqual(unisolatedContext.toolStep.declarations.map(d => d.name), [])
})

test('models.js retries degenerate-turn PI_AI_ERROR exactly once when zero output was emitted, with one-shot hint', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-degen-retry-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = fakeContext()
  const contextHooks = new Map()
  const basePrompt = ctx.systemPrompt
  const origContext = basePrompt.context
  basePrompt.context = (def) => {
    contextHooks.set(def.name, def)
    const off = typeof origContext === 'function' ? origContext.call(basePrompt, def) : undefined
    return () => { contextHooks.delete(def.name); off?.() }
  }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  const sessionId = 's-degen'
  rt.chatOwners.set(sessionId, 'chief')
  const finishListeners = ctx.listeners.get('agent/request-finish') ?? []
  assert.ok(finishListeners.length > 0)
  const runFinish = payload => finishListeners.reduceRight((next, fn) => () => fn(payload, next), async () => undefined)()

  const degenFailure = {
    code: 'PI_AI_ERROR',
    message: '[acp-proxy: the turn degenerated again after the continuation nudge]',
  }
  const agent = { id: sessionId, session: { id: sessionId } }
  const signal = new AbortController().signal
  const policy = { mode: 'normal', maxRetries: 2, retryableCodes: ['MALFORMED_RESPONSE'] }

  // 1st attempt: retries once and arms one-shot context hint.
  const first = await runFinish({ agent, turn: 1, step: 1, signal, reason: { kind: 'error', failure: degenFailure }, config: { provider: 'opencode-go' }, retryPolicy: policy })
  assert.deepEqual(first, { kind: 'retry' })
  const hintHook = contextHooks.get('ds-bot:degenerate-turn-retry')
  assert.ok(hintHook, 'degenerate-turn retry context hook must be registered')
  assert.match(hintHook.text({ agent, signal }), /explicitly declared in your current tool schema/)
  assert.equal(hintHook.text({ agent, signal }), '', 'hint is one-shot')

  // 2nd attempt on the same (turn, step): stops (strictly 1 retry cap).
  const second = await runFinish({ agent, turn: 1, step: 1, signal, reason: { kind: 'error', failure: degenFailure }, config: { provider: 'opencode-go' }, retryPolicy: policy })
  assert.equal(second, undefined)
})

test('turns.js omits "and the user has fixed it" for non-blocking runtime errors while preserving it for QUOTA/AUTH', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-turns-retry-copy-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = fakeContext()
  const delivered = []
  let route
  const baseReg = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => { if (opts?.path === '/api/bot' || route === undefined) route = opts; return baseReg(opts) }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  const chief = 'chief'
  const chatId = 's-chief'
  rt.state.mainBotIds = [chief]
  rt.state.bots[chief] = { id: chief, name: 'Chief', sessionId: chatId, model: 'deepseek/deepseek-v4-flash', failures: {} }
  rt.chatOwners.set(chatId, chief)
  rt.deliver = async (msg) => { delivered.push(msg) }

  rt.state.bots[chief].failures = { [chatId]: { turn: 50, code: 'PI_AI_ERROR', message: 'degen', consecutive: 1 } }
  let res = await (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'resume', payload: { botId: chief } }) }))).json()
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(delivered.at(-1).role, 'continue')
  assert.doesNotMatch(delivered.at(-1).text, /the user has fixed it/)
  assert.match(delivered.at(-1).text, /Permissions and folder access did not change/)

  rt.state.bots[chief].failures = { [chatId]: { turn: 51, code: 'QUOTA', message: 'quota', consecutive: 1 } }
  res = await (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'resume', payload: { botId: chief } }) }))).json()
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.match(delivered.at(-1).text, /Your last turn failed \(QUOTA\) and the user has fixed it/)
})
