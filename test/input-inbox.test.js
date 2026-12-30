import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { open as openPromise } from 'node:fs/promises'
import * as realFs from 'node:fs'
import {
  existsSync,
  chmodSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import { fileBoundaryRefusal } from '../src/host/file-boundary.js'
import { handleDirfdCommand } from '../src/host/inbox-dirfd-worker.js'
import {
  MAX_STAGED_INPUT_FILE_BYTES,
  STAGED_INBOX_DIR,
  formatBotFileHandleText,
  isSensitiveSourcePath,
  projectMessagesFilesToInbox,
  resetDirfdWorker,
  stageAttachmentFile,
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

test('stageAttachmentFile and projectMessagesFilesToInbox materialize FileBlocks read-only with cache reuse and fallback', async (t) => {
  const w = createWorld(t)
  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  w.rt.ctx = { get: name => (name === 'attachments' ? attachments : undefined) }

  const pasteName = 'Pasted text (5420 characters).txt'
  const pasteBody = 'x'.repeat(5420)
  const ref = await attachments.saveFile({ data: Buffer.from(pasteBody), name: pasteName })
  const rawHostPath = attachments.fileHostPath(ref)
  assert.ok(rawHostPath.startsWith(attDir))

  const largeName = 'Pasted text (12000 characters).txt'
  const largeRef = await attachments.saveFile({ data: Buffer.from('y'.repeat(12000)), name: largeName })

  // Without session history membership, raw attachments/v1 path stays denied.
  assert.match(
    fileBoundaryRefusal(w.rt, 's-asset', callTool('read', { file_path: rawHostPath }, 's-asset')) ?? '',
    /outside the authorized folders/,
  )

  const plainMsg = Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: 'hello' }]) })
  const fileMsg = Object.freeze({
    role: 'user',
    content: Object.freeze([
      Object.freeze({ type: 'file', attachment: ref }),
      Object.freeze({ type: 'file', attachment: largeRef }),
      Object.freeze({ type: 'text', text: '收藏这个项目' }),
    ]),
  })
  const input = Object.freeze([plainMsg, fileMsg])

  const projected = await projectMessagesFilesToInbox(w.rt, input, 's-asset')
  assert.notEqual(projected, input)
  assert.equal(projected[0], plainMsg, 'messages without FileBlocks stay strictly identical')
  assert.equal(projected[1].content[2], fileMsg.content[2])
  const handle1 = projected[1].content[0].text
  const handle2 = projected[1].content[1].text
  assert.ok(handle1.includes(ref.attachmentId), 'handle must expose full attachment_id')
  assert.ok(handle2.includes(largeRef.attachmentId), 'second handle must expose full attachment_id')
  assert.doesNotMatch(handle1, /attachments[\\/]v1/)

  const stagedPath = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref })
  const stagedLargePath = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: largeRef })
  assert.ok(stagedPath?.startsWith(join(w.team, STAGED_INBOX_DIR)))
  assert.ok(stagedLargePath?.startsWith(join(w.team, STAGED_INBOX_DIR)))
  assert.notEqual(stagedPath, stagedLargePath, 'hashed attachmentId buckets must not collide')
  assert.equal(readFileSync(stagedPath, 'utf8'), pasteBody)
  assert.equal(statSync(stagedPath).mode & 0o222, 0, 'materialized attachment must be read-only (0o444)')
  assert.ok(handle1.includes(JSON.stringify(stagedPath)))

  // Bot can read the staged .bot-inbox copy but cannot write/edit it.
  assert.equal(fileBoundaryRefusal(w.rt, 's-asset', callTool('read', { file_path: stagedPath }, 's-asset')), undefined)
  assert.match(fileBoundaryRefusal(w.rt, 's-asset', callTool('write', { file_path: stagedPath }, 's-asset')) ?? '', /staged inbox files are read-only/)
  assert.match(fileBoundaryRefusal(w.rt, 's-asset', callTool('edit', { file_path: stagedPath }, 's-asset')) ?? '', /staged inbox files are read-only/)

  // Second projection hits disk cache without re-streaming bytes and stays byte-identical.
  const bytesAfterFirst = attachments.stats.streamBytes
  const projectedAgain = await projectMessagesFilesToInbox(w.rt, input, 's-asset')
  assert.equal(attachments.stats.streamBytes, bytesAfterFirst)
  assert.equal(projectedAgain[1].content[0].text, handle1)

  // Missing workspace falls back cleanly to read_own_chat instructions without leaking attachments/v1.
  w.rt.teamFolder = () => join(w.base, 'does-not-exist')
  w.rt.defaultTeamFolder = () => join(w.base, 'does-not-exist')
  w.rt.sessionFolder = () => undefined
  const fallbackProjected = await projectMessagesFilesToInbox(w.rt, [fileMsg], 's-asset')
  const fallbackText = fallbackProjected[0].content[0].text
  assert.equal(fallbackText, formatBotFileHandleText(ref, undefined))
  assert.match(fallbackText, /read_own_chat/)
  assert.ok(fallbackText.includes(ref.attachmentId))
  assert.doesNotMatch(fallbackText, /attachments[\\/]v1/)
})

test('llm/stream materializes Bot FileBlocks into .bot-inbox before dispatching downstream', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-inbox-stream-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const attDir = join(home, 'att-store')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  const ref = await attachments.saveFile({ data: Buffer.from('hello from upload'), name: 'notes.txt' })
  const seenRequests = []
  const nativeLlm = {
    stream(options) {
      seenRequests.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
      })()
    },
  }
  const ctx = fakeContext({ services: { attachments, llm: nativeLlm } })
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  const sessionId = 's-stream-bot'
  rt.state.bots.chief = { id: 'chief', name: 'Chief', sessionId, extraDirs: [] }
  rt.chatOwners.set(sessionId, 'chief')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  rt.state.teamWorkDir = workspace

  const frozenMessages = Object.freeze([
    Object.freeze({ role: 'user', content: Object.freeze([Object.freeze({ type: 'file', attachment: ref })]) }),
  ])
  const result = []
  for await (const chunk of rt.ctx.llm.stream({ sessionId, provider: 'deepseek', model: 'deepseek-chat', messages: frozenMessages })) {
    result.push(chunk)
  }
  assert.deepEqual(result, [{ type: 'text-delta', text: 'ok' }])
  assert.equal(seenRequests.length, 1)
  const dispatchedContent = seenRequests[0].messages[0].content
  assert.equal(dispatchedContent.some(b => b.type === 'file'), false, 'FileBlock must be projected before downstream')
  assert.equal(dispatchedContent[0].type, 'text')
  assert.ok(dispatchedContent[0].text.includes(join(realpathSync(workspace), STAGED_INBOX_DIR)), dispatchedContent[0].text)
  assert.ok(dispatchedContent[0].text.includes(ref.attachmentId))
  assert.equal(frozenMessages[0].content[0].type, 'file', 'caller frozen messages must not be mutated')
  assert.equal(Object.isFrozen(dispatchedContent[0]), true, 'projected text blocks must stay frozen when source is frozen')
})

test('hardens .bot-inbox against symlinked dirs, link targets, and fake same-length files (Finding 1)', async (t) => {
  const w = createWorld(t)
  const outside = join(w.base, 'outside-target')
  mkdirSync(outside, { recursive: true })
  const oldOutsideFile = join(outside, 'keep.txt')
  writeFileSync(oldOutsideFile, 'do-not-delete')
  const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
  utimesSync(oldOutsideFile, oldTime, oldTime)

  const src = join(w.downloads, 'real.txt')
  const body = 'REAL-CONTENT-1234'
  writeFileSync(src, body)
  const realDigest = createHash('sha256').update(body).digest('hex')
  const realBucket = realDigest.slice(0, 16)

  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  w.rt.ctx = { get: name => (name === 'attachments' ? attachments : undefined) }
  const ref = await attachments.saveFile({ data: Buffer.from(body), name: 'real.txt' })
  const attBucket = createHash('sha256').update(ref.attachmentId).digest('hex').slice(0, 16)

  // 1a. Symlinked .bot-inbox is refused and GC never deletes files inside the symlink target.
  const inboxLink = join(w.team, STAGED_INBOX_DIR)
  symlinkSync(outside, inboxLink)
  const refusedInbox = await stageInputFiles(w.rt, { sessionId: 's-asset', items: [{ path: src, name: 'real.txt' }] })
  assert.equal(refusedInbox.results[0].status, 'refused')
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref }), undefined)
  await new Promise(r => setTimeout(r, 40))
  assert.equal(existsSync(oldOutsideFile), true)
  rmSync(inboxLink, { force: true })

  // 1b. Symlinked bucket dir is refused and outside target stays untouched.
  mkdirSync(inboxLink, { recursive: true })
  const bucketLink = join(inboxLink, realBucket)
  symlinkSync(outside, bucketLink)
  const refusedBucket = await stageInputFiles(w.rt, { sessionId: 's-asset', items: [{ path: src, name: 'real.txt' }] })
  assert.equal(refusedBucket.results[0].status, 'refused')
  assert.equal(existsSync(oldOutsideFile), true)
  rmSync(bucketLink, { force: true })

  const attBucketLink = join(inboxLink, attBucket)
  symlinkSync(outside, attBucketLink)
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref }), undefined)
  assert.equal(existsSync(oldOutsideFile), true)
  rmSync(attBucketLink, { force: true })

  // 1c. Pre-existing symlink and hardlink at destPath are refused without unlinking or chmod-ing their targets.
  const attBucketDir = join(inboxLink, attBucket)
  mkdirSync(attBucketDir, { recursive: true })
  const destPath = join(attBucketDir, 'real.txt')
  const victim = join(outside, 'victim.txt')
  writeFileSync(victim, 'VICTIM-LONG-BYTES-HERE', { mode: 0o644 })
  const origMode = statSync(victim).mode & 0o777
  symlinkSync(victim, destPath)
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref }), undefined)
  assert.equal(readFileSync(victim, 'utf8'), 'VICTIM-LONG-BYTES-HERE')
  assert.equal(statSync(victim).mode & 0o777, origMode)

  const hardVictim = join(outside, 'hard-victim.txt')
  writeFileSync(hardVictim, 'HARD-VICTIM-BYTES-HERE', { mode: 0o644 })
  const hardOrigMode = statSync(hardVictim).mode & 0o777
  rmSync(destPath, { force: true })
  linkSync(hardVictim, destPath)
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref }), undefined)
  assert.equal(statSync(hardVictim).mode & 0o777, hardOrigMode)
  assert.equal(readFileSync(hardVictim, 'utf8'), 'HARD-VICTIM-BYTES-HERE')

  // Removing the tampered entry lets staging succeed with a single read-only link.
  rmSync(destPath, { force: true })
  const stagedFresh = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref })
  assert.equal(stagedFresh, destPath)
  assert.equal(readFileSync(destPath, 'utf8'), body)
  assert.equal(statSync(destPath).mode & 0o222, 0)
  assert.equal(statSync(destPath).nlink, 1)

  // 1d. Pre-existing same-length writable or read-only fake file is refused without unlinking it.
  const realBucketDir = join(inboxLink, realBucket)
  mkdirSync(realBucketDir, { recursive: true })
  const inputDest = join(realBucketDir, 'real.txt')
  writeFileSync(inputDest, 'FAKE-CONTENT-1234', { mode: 0o644 })
  const refusedFakeRw = await stageInputFiles(w.rt, { sessionId: 's-asset', items: [{ path: src, name: 'real.txt' }] })
  assert.equal(refusedFakeRw.results[0].status, 'refused')
  assert.equal(readFileSync(inputDest, 'utf8'), 'FAKE-CONTENT-1234')

  rmSync(inputDest, { force: true })
  writeFileSync(inputDest, 'FAKE-CONTENT-9999', { mode: 0o444 })
  const refusedFakeRo = await stageInputFiles(w.rt, { sessionId: 's-asset', items: [{ path: src, name: 'real.txt' }] })
  assert.equal(refusedFakeRo.results[0].status, 'refused')
  assert.equal(readFileSync(inputDest, 'utf8'), 'FAKE-CONTENT-9999')

  // Once removed, input staging publishes the verified read-only file.
  rmSync(inputDest, { force: true })
  const stagedInputClean = await stageInputFiles(w.rt, { sessionId: 's-asset', items: [{ path: src, name: 'real.txt' }] })
  assert.equal(stagedInputClean.results[0].status, 'staged')
  assert.equal(readFileSync(inputDest, 'utf8'), body)
  assert.equal(statSync(inputDest).mode & 0o222, 0)
})

test('isolates external sessions from .bot-inbox and withholds files when group vault is locked (Finding 2)', async (t) => {
  const w = createWorld(t)
  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  const ref = await attachments.saveFile({ data: Buffer.from('external secret'), name: 'ext.txt' })
  w.rt.externalOwners = new Map([['s-ext-1', { threadId: 'ext-1', botId: 'asset' }]])
  w.rt.ctx = {
    get: name => (
      name === 'attachments' ? attachments
        : name === 'fs' ? { processPathFromHostPath: p => p }
          : undefined
    ),
  }

  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-ext-1', ref }), undefined)
  await assert.rejects(
    () => stageInputFiles(w.rt, { sessionId: 's-ext-1', items: [{ path: attachments.fileHostPath(ref), name: 'ext.txt' }] }),
    /not permitted/,
  )
  const extMsg = Object.freeze({ role: 'user', content: Object.freeze([Object.freeze({ type: 'file', attachment: ref })]) })
  const extProjected = await projectMessagesFilesToInbox(w.rt, Object.freeze([extMsg]), 's-ext-1')
  const extText = extProjected[0].content[0].text
  assert.match(extText, /session-isolated read-only attachment/)
  assert.ok(extText.includes(attachments.fileHostPath(ref)))
  assert.equal(existsSync(join(w.team, STAGED_INBOX_DIR)), false, 'external sessions must not materialize into shared .bot-inbox')
  assert.equal(Object.isFrozen(extProjected[0].content[0]), true)

  // Locked group vault withholds FileBlock without leaking paths or staging into .bot-inbox.
  w.rt.groupVaultUnavailable = () => true
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-r1-asset', ref }), undefined)
  const lockedProjected = await projectMessagesFilesToInbox(w.rt, [extMsg], 's-r1-asset')
  assert.match(lockedProjected[0].content[0].text, /withheld until group vault unlocks/)
  assert.doesNotMatch(lockedProjected[0].content[0].text, /attachments[\\/]v1/)
  assert.equal(existsSync(join(w.groupDir, STAGED_INBOX_DIR)), false)
})

test('llm/stream projects aside history requests tagged by tagUsage while bypassing non-history ownRequest (Finding 5)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-inbox-aside-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const attDir = join(home, 'att-store')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  const ref = await attachments.saveFile({ data: Buffer.from('aside doc'), name: 'aside.txt' })
  const seen = []
  const nativeLlm = {
    stream(options) {
      seen.push(options)
      return (async function* () { yield { type: 'text-delta', text: 'ok' } })()
    },
  }
  const ctx = fakeContext({ services: { attachments, llm: nativeLlm } })
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  const sessionId = 's-aside-bot'
  rt.state.bots.chief = { id: 'chief', name: 'Chief', sessionId, extraDirs: [] }
  rt.chatOwners.set(sessionId, 'chief')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  rt.state.teamWorkDir = workspace

  const asideMsgs = Object.freeze([Object.freeze({ role: 'user', content: Object.freeze([Object.freeze({ type: 'file', attachment: ref })]) })])
  rt.tagUsage(asideMsgs, { kind: 'aside', sessionId })
  assert.equal(rt.ownRequest({ messages: asideMsgs }), true)
  for await (const chunk of rt.ctx.llm.stream({ sessionId, purpose: 'aside', provider: 'deepseek', model: 'deepseek-chat', messages: asideMsgs })) { void chunk }
  assert.equal(seen.length, 1)
  assert.equal(seen[0].messages[0].content[0].type, 'text')
  assert.ok(seen[0].messages[0].content[0].text.includes(STAGED_INBOX_DIR))
  assert.equal(rt.ownRequest(seen[0]), true, 'usage tag must carry onto projected messages')
  assert.equal(Object.isFrozen(seen[0].messages[0].content[0]), true)

  const titleMsgs = Object.freeze([Object.freeze({ role: 'user', content: Object.freeze([Object.freeze({ type: 'file', attachment: ref })]) })])
  rt.tagUsage(titleMsgs, { kind: 'title', sessionId })
  for await (const chunk of rt.ctx.llm.stream({ sessionId, purpose: 'title', provider: 'deepseek', model: 'deepseek-chat', messages: titleMsgs })) { void chunk }
  assert.equal(seen.length, 2)
  assert.equal(seen[1].messages[0].content[0].type, 'file', 'non-history ownRequest must bypass projection')
})

test('decouples singleflight cancellation across concurrent stageAttachmentFile callers (Finding 6)', async (t) => {
  const w = createWorld(t)
  let streamAborted = false
  let releaseChunk
  let streamStarted = false
  const attachments = {
    async* readFileStream(_ref, signal) {
      streamStarted = true
      await new Promise((resolveDone, rejectDone) => {
        releaseChunk = resolveDone
        signal?.addEventListener('abort', () => {
          streamAborted = true
          rejectDone(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
      yield Buffer.from('shared-payload')
    },
  }
  w.rt.ctx = { get: name => (name === 'attachments' ? attachments : undefined) }
  const ref = { attachmentId: 'sha256:singleflight-1', name: 'shared.txt', bytes: 14 }
  const c1 = new AbortController()
  const c2 = new AbortController()

  const p1 = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref, signal: c1.signal })
  const p2 = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref, signal: c2.signal })
  for (let i = 0; i < 40 && !streamStarted; i += 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(streamStarted, true)

  // Cancelling caller 1 must reject only caller 1 while caller 2 completes.
  c1.abort()
  await assert.rejects(() => p1, error => error?.name === 'AbortError')
  assert.equal(streamAborted, false)
  releaseChunk()
  const path2 = await p2
  assert.ok(path2)
  assert.equal(readFileSync(path2, 'utf8'), 'shared-payload')

  // Cancelling all callers aborts the underlying stream.
  streamAborted = false
  streamStarted = false
  const ref2 = { attachmentId: 'sha256:singleflight-2', name: 'shared2.txt', bytes: 14 }
  const a1 = new AbortController()
  const a2 = new AbortController()
  const q1 = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: ref2, signal: a1.signal })
  const q2 = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: ref2, signal: a2.signal })
  for (let i = 0; i < 40 && !streamStarted; i += 1) await new Promise(r => setTimeout(r, 10))
  a1.abort()
  a2.abort()
  await assert.rejects(() => q1, error => error?.name === 'AbortError')
  await assert.rejects(() => q2, error => error?.name === 'AbortError')
  assert.equal(streamAborted, true)
})

test('renews bucket mtime on cache hit so same-turn GC does not delete old attachment A (Finding 7)', async (t) => {
  const w = createWorld(t)
  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  w.rt.ctx = { get: name => (name === 'attachments' ? attachments : undefined) }
  const refA = await attachments.saveFile({ data: Buffer.from('attachment-A'), name: 'a.txt' })
  const refB = await attachments.saveFile({ data: Buffer.from('attachment-B'), name: 'b.txt' })

  const pathA = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: refA })
  assert.ok(pathA)
  // Let pathA's own background GC pass finish before aging bucketA to simulate an old bucket on disk.
  await new Promise(r => setTimeout(r, 40))
  const bucketA = join(pathA, '..')
  const stale = new Date(Date.now() - 16 * 24 * 60 * 60 * 1000)
  utimesSync(bucketA, stale, stale)

  // Cache hit on A renews bucketA's mtime before B runs GC.
  const hitA = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: refA })
  assert.equal(hitA, pathA)
  const pathB = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: refB })
  assert.ok(pathB)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(existsSync(pathA), true, 'renewed cache-hit bucket A must survive GC triggered by B')
  assert.equal(existsSync(pathB), true)
})

test('GC removes only expired UUID temp files and leaves .tmp-notes/ and non-UUID temp files untouched (Round-3 Finding 7)', async (t) => {
  const w = createWorld(t)
  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  w.rt.ctx = { get: name => (name === 'attachments' ? attachments : undefined) }
  const ref = await attachments.saveFile({ data: Buffer.from('trigger-gc'), name: 'trigger.txt' })
  const inboxDir = join(w.team, STAGED_INBOX_DIR)
  const tmpNotesDir = join(inboxDir, '.tmp-notes')
  const tmpKeepFile = join(inboxDir, '.tmp-keep.txt')
  const tmpUuidFile = join(inboxDir, '.tmp-11111111-2222-3333-4444-555555555555')
  mkdirSync(tmpNotesDir, { recursive: true })
  writeFileSync(join(tmpNotesDir, 'memo.txt'), 'keep me')
  writeFileSync(tmpKeepFile, 'keep me too')
  writeFileSync(tmpUuidFile, 'stale-orphan')
  const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
  utimesSync(tmpNotesDir, old, old)
  utimesSync(tmpKeepFile, old, old)
  utimesSync(tmpUuidFile, old, old)

  assert.ok(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref }))
  await new Promise(r => setTimeout(r, 80))
  assert.equal(existsSync(tmpNotesDir), true, '.tmp-notes/ directory must not be deleted by GC')
  assert.equal(existsSync(join(tmpNotesDir, 'memo.txt')), true)
  assert.equal(existsSync(tmpKeepFile), true, 'non-UUID .tmp-* file must not be deleted by GC')
  assert.equal(existsSync(tmpUuidFile), false, 'expired UUID temp file must be cleaned up by GC')
})

test('stream failure uses controlled staging dir, never chmods swapped temp path, closes handles on EEXIST, and quarantines GC safely (Round-4 Finding 1)', async (t) => {
  const w = createWorld(t)
  const victim = join(w.base, 'victim-mode.txt')
  writeFileSync(victim, 'secret', { mode: 0o644 })
  const origMode = statSync(victim).mode & 0o777
  const inboxDir = join(w.team, STAGED_INBOX_DIR)
  const controlledDir = join(w.dshHome, '.staging-inbox')
  let sawControlledTemp = false
  let sawWorkspaceTemp = false
  const inspectAttachments = {
    async* readFileStream() {
      if (existsSync(controlledDir) && readdirSync(controlledDir).some(n => n.startsWith('.tmp-'))) {
        sawControlledTemp = true
      }
      if (existsSync(inboxDir) && readdirSync(inboxDir).some(n => n.startsWith('.tmp-'))) {
        sawWorkspaceTemp = true
      }
      throw new Error('upstream stream boom')
    },
  }
  w.rt.ctx = { get: name => (name === 'attachments' ? inspectAttachments : undefined) }
  const ref = { attachmentId: 'sha256:swap-fail-1', name: 'boom.txt', bytes: 10 }
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref }), undefined)
  assert.equal(sawControlledTemp, true, 'temp files must live in host-controlled .staging-inbox')
  assert.equal(sawWorkspaceTemp, false, 'temp files must not enter workspace .bot-inbox when controlled dir exists')

  // Even without a controlled dir (fallback mode), swapping a temp path for a symlink never chmods the target.
  const origHome = w.rt.home
  const origDshHome = w.rt.dshHome
  w.rt.home = undefined
  w.rt.dshHome = undefined
  let swapped = false
  const swapAttachments = {
    async* readFileStream() {
      if (!swapped && existsSync(inboxDir)) {
        for (const name of readdirSync(inboxDir)) {
          if (name.startsWith('.tmp-')) {
            const p = join(inboxDir, name)
            rmSync(p, { force: true })
            symlinkSync(victim, p)
            swapped = true
          }
        }
      }
      throw new Error('upstream stream boom')
    },
  }
  w.rt.ctx = { get: name => (name === 'attachments' ? swapAttachments : undefined) }
  assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: { attachmentId: 'sha256:swap-fail-2', name: 'boom2.txt', bytes: 10 } }), undefined)
  assert.equal(swapped, true)
  assert.equal(statSync(victim).mode & 0o777, origMode)
  assert.equal(readFileSync(victim, 'utf8'), 'secret')
  w.rt.home = origHome
  w.rt.dshHome = origDshHome

  // Repeated EEXIST publish failures must close every FileHandle (no fd leak).
  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const fakeAtt = fakeAttachments(attDir)
  w.rt.ctx = { get: name => (name === 'attachments' ? fakeAtt : undefined) }
  const conflictRef = await fakeAtt.saveFile({ data: Buffer.from('REAL-BYTES'), name: 'conflict.txt' })
  const conflictBucket = createHash('sha256').update(conflictRef.attachmentId).digest('hex').slice(0, 16)
  const conflictBucketDir = join(inboxDir, conflictBucket)
  mkdirSync(conflictBucketDir, { recursive: true })
  writeFileSync(join(conflictBucketDir, 'conflict.txt'), 'FAKE-BYTES', { mode: 0o644 })
  const countFds = () => (existsSync('/dev/fd') ? readdirSync('/dev/fd').length : undefined)
  const beforeFds = countFds()
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: conflictRef }), undefined)
  }
  const afterFds = countFds()
  if (beforeFds !== undefined && afterFds !== undefined) {
    assert.ok(afterFds <= beforeFds + 2, `FileHandle leak suspected: fds went ${beforeFds} -> ${afterFds}`)
  }

  // Quarantine GC deletes a stale real bucket while leaving a symlinked bucket target completely untouched.
  const externalKeep = join(w.base, 'ext-gc-keep')
  mkdirSync(externalKeep, { recursive: true })
  writeFileSync(join(externalKeep, 'user.txt'), 'must-stay')
  const staleRealBucket = join(inboxDir, 'aaaaaaaaaaaaaaaa')
  const staleLinkBucket = join(inboxDir, 'bbbbbbbbbbbbbbbb')
  mkdirSync(staleRealBucket, { recursive: true })
  writeFileSync(join(staleRealBucket, 'old.txt'), 'bye', { mode: 0o444 })
  symlinkSync(externalKeep, staleLinkBucket)
  const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
  utimesSync(staleRealBucket, old, old)
  const triggerRef = await fakeAtt.saveFile({ data: Buffer.from('gc-ok'), name: 'gc.txt' })
  assert.ok(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: triggerRef }))
  await new Promise(r => setTimeout(r, 80))
  assert.equal(existsSync(staleRealBucket), false, 'stale real bucket must be quarantined and removed')
  assert.equal(existsSync(join(externalKeep, 'user.txt')), true, 'external symlink target must never be touched by GC')

  // Pre-existing permissive .staging-inbox mode is tightened to 0o700, and pre-link fchmod EPERM leaves no writable file.
  const { chmodSync } = await import('node:fs')
  chmodSync(controlledDir, 0o755)
  const tightenRef = await fakeAtt.saveFile({ data: Buffer.from('tighten-me'), name: 'tighten.txt' })
  const tightenedPath = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: tightenRef })
  assert.ok(tightenedPath)
  assert.equal(statSync(controlledDir).mode & 0o077, 0, '.staging-inbox permissions must be tightened to 0o700')

  const epermRef = await fakeAtt.saveFile({ data: Buffer.from('eperm-bytes'), name: 'eperm.txt' })
  const epermBucket = createHash('sha256').update(epermRef.attachmentId).digest('hex').slice(0, 16)
  const epermDest = join(inboxDir, epermBucket, 'eperm.txt')
  const probeFile = join(w.base, 'fh-probe.txt')
  writeFileSync(probeFile, 'p')
  const probeFh = await openPromise(probeFile, 'r')
  const fhProto = Object.getPrototypeOf(probeFh)
  await probeFh.close()
  const origChmod = fhProto.chmod
  let threwOnce = false
  fhProto.chmod = async function patchedChmod(mode) {
    if (!threwOnce && mode === 0o444) {
      threwOnce = true
      throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
    }
    return origChmod.call(this, mode)
  }
  try {
    assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: epermRef }), undefined)
  } finally {
    fhProto.chmod = origChmod
  }
  assert.equal(threwOnce, true)
  assert.equal(existsSync(epermDest), false, 'failed pre-link fchmod must never leave a writable file at destPath')
  const retriedPath = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: epermRef })
  assert.equal(retriedPath, epermDest)
  assert.equal(statSync(epermDest).mode & 0o222, 0)
})

test('abort during cache lookup skips stream start and immediate retry after full cancel succeeds (Round-3 Finding 6)', async (t) => {
  const w = createWorld(t)
  let streamCalls = 0
  let releaseFirst
  let firstStarted = false
  const attachments = {
    async* readFileStream(_ref, signal) {
      streamCalls += 1
      if (streamCalls === 1) {
        firstStarted = true
        await new Promise((resolveDone, rejectDone) => {
          releaseFirst = resolveDone
          signal?.addEventListener('abort', () => rejectDone(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
        })
      }
      yield Buffer.from('retry-ok')
    },
  }
  w.rt.ctx = { get: name => (name === 'attachments' ? attachments : undefined) }

  // 1) Pre-aborted signal during cache lookup never starts readFileStream.
  const preAbort = new AbortController()
  const preRef = { attachmentId: 'sha256:preabort-1', name: 'never.txt', bytes: 8 }
  const pPre = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: preRef, signal: preAbort.signal })
  preAbort.abort()
  await assert.rejects(() => pPre, error => error?.name === 'AbortError')
  assert.equal(streamCalls, 0)

  // 2) Aborting all callers and retrying immediately in the next tick succeeds cleanly.
  const ref = { attachmentId: 'sha256:retry-after-abort', name: 'ok.txt', bytes: 8 }
  const c1 = new AbortController()
  const p1 = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref, signal: c1.signal })
  for (let i = 0; i < 40 && !firstStarted; i += 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(firstStarted, true)
  c1.abort()
  const retryPromise = stageAttachmentFile(w.rt, { sessionId: 's-asset', ref })
  await assert.rejects(() => p1, error => error?.name === 'AbortError')
  releaseFirst?.()
  const retryPath = await retryPromise
  assert.ok(retryPath)
  assert.equal(readFileSync(retryPath, 'utf8'), 'retry-ok')
  assert.equal(streamCalls, 2)
})

test('read_own_chat blocks desktop main chat from reading external_thread attachment_id while keeping browse (Round-3 Finding 2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-ext-att-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const attDir = join(home, 'att')
  mkdirSync(attDir, { recursive: true })
  const attachments = fakeAttachments(attDir)
  const ref = await attachments.saveFile({ data: Buffer.from('external-only-bytes'), name: 'ext-secret.txt' })
  const ctx = fakeContext({ services: { attachments } })
  const extEvent = {
    seq: 0,
    time: Date.now() - 1000,
    type: 'user/message',
    data: {
      content: [{ type: 'file', attachment: ref }, { type: 'text', text: 'ext upload msg' }],
      source: { kind: 'bot', role: 'request', coordWorkId: 'w_ext_alpha' },
    },
  }
  const mainSid = 's-asset-main'
  const extSid = 's-ext-alpha'
  ctx.sessionController = {
    ...(ctx.sessionController ?? {}),
    events: async ({ address, beforeSeq, throughSeq }) => {
      const all = address?.sessionId === extSid ? [{ event: extEvent }] : []
      const upper = throughSeq === undefined ? all : all.filter(r => r.event.seq <= throughSeq)
      const filtered = beforeSeq === undefined ? upper : upper.filter(r => r.event.seq < beforeSeq)
      return { records: filtered, hasMore: false }
    },
  }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()
  rt.ctx.sessionController = ctx.sessionController
  rt.state.bots.asset = { id: 'asset', name: 'Asset', sessionId: mainSid, extraDirs: [] }
  rt.chatOwners.set(mainSid, 'asset')
  rt.state.externalSessions = {
    thr_alpha: {
      threadId: 'thr_alpha',
      botId: 'asset',
      callerId: 'u1',
      callerName: 'Alice',
      threadKey: 'k1',
      role: 'root',
      sessionId: extSid,
      segments: [],
    },
  }
  rt.externalOwners.set(extSid, { threadId: 'thr_alpha', botId: 'asset', callerId: 'u1', threadKey: 'k1', role: 'root' })

  const readOwnChat = rt.teamTools.find(t => t.name === 'read_own_chat')
  assert.ok(readOwnChat)

  // External thread can still read its own attachment.
  const extRead = await readOwnChat.execute({ attachment_id: ref.attachmentId }, { agent: { id: extSid } })
  assert.match(extRead, /external-only-bytes/)

  // Desktop main chat can still browse the external thread transcript, but cannot extract its attachment bytes.
  const desktopBrowse = await readOwnChat.execute({ external_thread: 'thr_alpha', view: 'browse' }, { agent: { id: mainSid } })
  assert.match(desktopBrowse, /ext upload msg/)
  const desktopAtt = await readOwnChat.execute({ external_thread: 'thr_alpha', attachment_id: ref.attachmentId }, { agent: { id: mainSid } })
  assert.match(desktopAtt, /isolated to their own external conversation/)
  assert.doesNotMatch(desktopAtt, /external-only-bytes/)
})

test('Round-6 hardening: pinned futimes renewal, nlink=2 rollback on temp unlink failure, 0o500 repair, and IPC child disconnect race', async (t) => {
  const w = createWorld(t)
  const attDir = join(w.dshHome, 'attachments', 'v1')
  mkdirSync(attDir, { recursive: true })
  const fakeAtt = fakeAttachments(attDir)
  w.rt.ctx = { get: name => (name === 'attachments' ? fakeAtt : undefined) }
  const inboxDir = join(w.team, STAGED_INBOX_DIR)
  const controlledDir = join(w.dshHome, '.staging-inbox')
  t.after(() => {
    try { if (existsSync(controlledDir)) chmodSync(controlledDir, 0o700) } catch { /* ignore */ }
  })

  // Warm up so .staging-inbox exists.
  const warmRef = await fakeAtt.saveFile({ data: Buffer.from('warmup-bytes'), name: 'warm.txt' })
  assert.ok(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: warmRef }))
  assert.equal(statSync(controlledDir).mode & 0o777, 0o700)

  // 1) Simulate temp unlink failure (EACCES via 0o500 on controlledDir) leaving nlink=2 before rollback.
  const rollbackRef = await fakeAtt.saveFile({ data: Buffer.from('rollback-bytes'), name: 'rb.txt' })
  const rbBucket = createHash('sha256').update(rollbackRef.attachmentId).digest('hex').slice(0, 16)
  const rbDest = join(inboxDir, rbBucket, 'rb.txt')
  let lockedOnce = false
  const lockingAttachments = {
    async* readFileStream(ref, signal) {
      for await (const chunk of fakeAtt.readFileStream(ref, signal)) {
        yield chunk
      }
      if (!lockedOnce && ref.attachmentId === rollbackRef.attachmentId) {
        lockedOnce = true
        chmodSync(controlledDir, 0o500)
      }
    },
  }
  w.rt.ctx = { get: name => (name === 'attachments' ? lockingAttachments : undefined) }
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    assert.equal(await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: rollbackRef }), undefined)
    assert.equal(lockedOnce, true)
    assert.equal(existsSync(rbDest), false, 'failed temp unlink must roll back linked target instead of returning nlink=2')
    assert.equal(statSync(controlledDir).mode & 0o777, 0o500)
  }

  // 2) Retry without manual chmod: 0o500 .staging-inbox is auto-repaired to exact 0o700.
  w.rt.ctx = { get: name => (name === 'attachments' ? fakeAtt : undefined) }
  const repairedDest = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: rollbackRef })
  assert.equal(repairedDest, rbDest)
  assert.equal(statSync(controlledDir).mode & 0o777, 0o700, 'existing 0o500 .staging-inbox must be repaired to 0o700')
  assert.equal(statSync(rbDest).nlink, 1)
  assert.equal(statSync(rbDest).mode & 0o222, 0)

  // 3a) Pinned futimes renewal on warm cache hit.
  const rbBucketDir = join(inboxDir, rbBucket)
  const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
  utimesSync(rbBucketDir, old, old)
  const warmHitPath = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: rollbackRef })
  assert.equal(warmHitPath, rbDest)
  assert.ok(statSync(rbBucketDir).mtimeMs > Date.now() - 60_000, 'warm cache hit must renew bucket mtime via pinned futimes')

  // 3b) Pinned futimes renewal on cold SHA-256 verification hit (pre-existing authentic read-only file, uncached inode).
  const coldBody = Buffer.from('cold-sha256-renewal-bytes')
  const coldDigest = createHash('sha256').update(coldBody).digest('hex')
  const coldRef = { attachmentId: `sha256:${coldDigest}`, name: 'cold.txt', bytes: coldBody.length }
  const coldBucket = createHash('sha256').update(coldRef.attachmentId).digest('hex').slice(0, 16)
  const coldBucketDir = join(inboxDir, coldBucket)
  const coldDest = join(coldBucketDir, 'cold.txt')
  mkdirSync(coldBucketDir, { recursive: true })
  writeFileSync(coldDest, coldBody, { mode: 0o444 })
  utimesSync(coldBucketDir, old, old)
  const coldHitPath = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: coldRef })
  assert.equal(coldHitPath, coldDest)
  assert.ok(statSync(coldBucketDir).mtimeMs > Date.now() - 60_000, 'cold SHA-256 cache hit must renew bucket mtime via pinned futimes')

  // 4) Disconnecting old dirfd worker must not reject requests sent to the newly spawned worker.
  const ipcRef = await fakeAtt.saveFile({ data: Buffer.from('after-disconnect-bytes'), name: 'ipc.txt' })
  resetDirfdWorker()
  const ipcDest = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref: ipcRef })
  assert.ok(ipcDest)
  assert.equal(readFileSync(ipcDest, 'utf8'), 'after-disconnect-bytes')
  assert.equal(statSync(ipcDest).nlink, 1)
  assert.equal(statSync(ipcDest).mode & 0o222, 0)
})

test('Round-7 hardening: post-linkSync verification failure inside dirfd worker rolls back newly created link cleanly', async (t) => {
  const savedCwd = process.cwd()
  t.after(() => {
    try { process.chdir(savedCwd) } catch { /* ignore */ }
  })
  const w = createWorld(t)
  const primaryRootReal = realpathSync(w.team)
  const body = Buffer.from('win-rollback-eio-bytes')
  const digest = createHash('sha256').update(body).digest('hex')
  const ref = { attachmentId: `sha256:${digest}`, name: 'eio.txt', bytes: body.length }
  const bucket = createHash('sha256').update(ref.attachmentId).digest('hex').slice(0, 16)
  const safeName = 'eio.txt'
  const destPath = join(primaryRootReal, STAGED_INBOX_DIR, bucket, safeName)

  const runCmd = (cmd, fsOps) => {
    try {
      return handleDirfdCommand(cmd, fsOps)
    } finally {
      process.chdir(savedCwd)
    }
  }

  const inbox = runCmd({ op: 'ensureInbox', primaryRootReal, create: true })
  assert.equal(inbox.exists, true)

  const tmpPath = join(w.dshHome, `.tmp-${digest.slice(0, 8)}-eio`)
  writeFileSync(tmpPath, body, { mode: 0o600 })
  const tmpStat = lstatSync(tmpPath, { bigint: true })
  const publishPayload = {
    op: 'publish',
    primaryRootReal,
    rootDev: inbox.rootDev,
    rootIno: inbox.rootIno,
    inboxIno: inbox.ino,
    bucket,
    safeName,
    srcTmpPath: tmpPath,
    tmpDev: String(tmpStat.dev),
    tmpIno: String(tmpStat.ino),
  }

  // 1) Injected EIO on lstatSync('..') immediately after linkSync rolls back the new writable link.
  let linked1 = false
  let injected1 = false
  const fsParentEio = {
    ...realFs,
    linkSync(src, dst) {
      realFs.linkSync(src, dst)
      linked1 = true
    },
    lstatSync(target, opts) {
      if (linked1 && !injected1 && target === '..') {
        injected1 = true
        throw Object.assign(new Error('injected EIO on parentAfter'), { code: 'EIO' })
      }
      return realFs.lstatSync(target, opts)
    },
  }
  assert.throws(() => runCmd(publishPayload, fsParentEio), error => error?.code === 'EIO')
  assert.equal(injected1, true)
  assert.equal(existsSync(destPath), false, 'post-linkSync EIO on parentAfter must roll back writable destPath')
  assert.equal(statSync(tmpPath).nlink, 1)

  // 2) Injected EIO on lstatSync(safeName) immediately after linkSync rolls back the new writable link.
  let linked2 = false
  let injected2 = false
  const fsTargetEio = {
    ...realFs,
    linkSync(src, dst) {
      realFs.linkSync(src, dst)
      linked2 = true
    },
    lstatSync(target, opts) {
      if (linked2 && !injected2 && target === safeName) {
        injected2 = true
        throw Object.assign(new Error('injected EIO on linked'), { code: 'EIO' })
      }
      return realFs.lstatSync(target, opts)
    },
  }
  assert.throws(() => runCmd(publishPayload, fsTargetEio), error => error?.code === 'EIO')
  assert.equal(injected2, true)
  assert.equal(existsSync(destPath), false, 'post-linkSync EIO on linked must roll back writable destPath')
  assert.equal(statSync(tmpPath).nlink, 1)

  // 3) Retry via stageAttachmentFile succeeds cleanly with read-only nlink=1 target (no stale EEXIST).
  w.rt.ctx = {
    get: name => (name === 'attachments'
      ? { async* readFileStream() { yield body } }
      : undefined),
  }
  const recovered = await stageAttachmentFile(w.rt, { sessionId: 's-asset', ref })
  assert.equal(recovered, destPath)
  assert.equal(readFileSync(recovered, 'utf8'), body.toString('utf8'))
  assert.equal(statSync(recovered).nlink, 1)
  assert.equal(statSync(recovered).mode & 0o222, 0)
})
