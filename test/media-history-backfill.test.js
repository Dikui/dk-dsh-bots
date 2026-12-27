import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import * as zlib from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { isUnreadableHistoryPartError } from '../src/host/media.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const zstdFrame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
})

function startUnit(config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-backfill-'))
  const ctx = fakeContext({ services: { attachments: fakeAttachments(config.attachmentDirectory) } })
  const history = {}
  const pageErrors = new Map()
  const workspaces = new Map()
  let sessions = 0
  const warnings = []
  // The private session pool captures the resolver when the runtime mounts.
  // Route live/cold transitions through the same resolver throughout the test.
  const agents = {
    resolve: async sessionId => ({
      agent: { session: { id: sessionId, seq: (history[sessionId]?.at(-1)?.seq ?? 0) + 1 }, followup: () => {} },
    }),
  }

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: sessionId => agents.resolve(sessionId),
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      events: async ({ address, beforeSeq, throughSeq, maxMessages }, signal) => {
        const failure = pageErrors.get(address.sessionId)
        if (failure !== undefined) {
          throw typeof failure === 'function' ? failure({ address, beforeSeq, throughSeq, maxMessages }, signal) : failure
        }
        const all = (history[address.sessionId] ?? []).filter(event => (
          (throughSeq === undefined || event.seq <= throughSeq)
          && (beforeSeq === undefined || event.seq < beforeSeq)
        ))
        const events = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { get: () => undefined, flush: async () => true },
  })

  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }

  const rt = createRuntime(ctx, { home, ...config })
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args)
    return origWarn?.(...args)
  }

  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { ctx, rt, call, history, pageErrors, warnings, agents, stop }
}

async function createTeam(call) {
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const room = (await call('create-room', { name: 'Launch', members: [chief, writer.id] })).value
  await call('update-room', { id: room.id, mode: 'everyone' })
  return { chief, writer, room }
}

// Boots a real DSH 0.3 SessionController + JSONL persistence + SQLite SessionQuery
// stack and attaches it to DS Bot runtime so tests verify the live DSH error contract.
async function startRealDsh(t) {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-backfill-'))
  let root
  let unit
  t.after(async () => {
    if (unit) await unit.stop().catch(() => {})
    if (root) await root.fiber.dispose().catch(() => {})
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })
  const sessionsRoot = join(base, 'sessions')
  const projectDir = join(base, 'proj')
  mkdirSync(projectDir, { recursive: true })

  root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(base, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: sessionsRoot })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)
  await mountAgentLoopTestHarness(root)
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'p', model: 'm' }),
    saveSelection: async () => {},
  })
  root.provide('connection', { fetch: { register: () => () => {} }, listen: () => () => {} })
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: {
      maxImageBytes: 1_000_000,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 1_000_000,
      maxImagePixels: 1_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
    },
    admitPromptContent: async content => content,
  })
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  assert.deepEqual(SessionController.inject.filter(name => !root.get(name)), [])
  await root.plugin(SessionController)

  unit = startUnit()
  const origResolveAgent = unit.agents.resolve
  unit.ctx.sessionController.events = (req, signal) => root.sessionController.events(req, signal)
  unit.agents.resolve = async (sessionId) => {
    if (String(sessionId).startsWith('s-real-')) {
      throw new RemoteError('session/not-found', 'cold archived part', { sessionId })
    }
    return origResolveAgent(sessionId)
  }

  const makeHeaderLine = (id, version = 4) => `${JSON.stringify({
    type: 'session',
    version,
    id,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
  })}\n`

  async function persistSession(id, events = []) {
    const header = { version: 4, id, createdAt: 1000, cwd: projectDir, isSeeded: false, delegationDepth: 0 }
    const handle = await root.sessionPersistence.create(header, [])
    if (events.length > 0) await handle.append(events)
    await handle.flush()
    await handle.close()
    const st = await root.sessionPersistence.stat(id)
    return st.location.path
  }

  return { ...unit, root, base, sessionsRoot, projectDir, persistSession, makeHeaderLine }
}

test('isUnreadableHistoryPartError accepts only permanent DSH missing/corrupt errors and rejects aborts, timeouts, OS errno, and unknown failures', () => {
  // Permanent DSH 0.2.2-rc.5 unreadable-log contract errors -> true.
  const permanent = [
    new RemoteError('session/not-found', 'session "s1" not found', { sessionId: 's1' }),
    new SessionQueryError('session "s1" not found', 'SESSION_QUERY_SESSION_NOT_FOUND'),
    new SessionPersistenceNotFoundError('s1'),
    new SessionQueryError(
      'stored session "s1" is corrupt: bad frame',
      'SESSION_QUERY_CORRUPT_SESSION',
      { cause: new SessionPersistenceCorruptionError('bad frame', { cause: Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 }) }) },
    ),
    new SessionPersistenceCorruptionError('stored log is corrupt'),
    Object.assign(new Error('invalid v4 record'), { name: 'SessionFormatError' }),
    new SessionFormatUnsupportedError('session "s1" uses log format v99'),
    new SessionQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('session "s1" uses log format v99'),
    }),
    new SessionQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('corrupt session log "/tmp/s1": requested id "s1" does not match header id "s2"'),
    }),
    new SessionQueryError('failed to observe session "s1": version mismatch', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('session generation filename identifies v4, but its header identifies v99'),
    }),
    new SessionQueryError('failed to observe session "s1": retired', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('session header uses retired policy baseline fields'),
    }),
    new SessionQueryError('invalid session surface', 'SESSION_QUERY_INVALID_SURFACE'),
    new SessionQueryError('source conflict', 'SESSION_QUERY_SOURCE_CONFLICT'),
    Object.assign(new Error('unreadable log'), { code: 'session/log_unreadable' }),
  ]
  for (const error of permanent) {
    assert.equal(isUnreadableHistoryPartError(error), true, `expected permanent unreadable: ${error.name} / ${error.code} / ${error.message}`)
  }

  // Anti-contract: aborts, timeouts, OS I/O errors, transient/unknown failures -> false.
  const transient = [
    new DOMException('aborted', 'AbortError'),
    new DOMException('timed out', 'TimeoutError'),
    new RemoteError('gateway/cancelled', 'session observation was aborted', {}, {
      cause: new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    }),
    new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' }),
    Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }),
    Object.assign(new Error('EIO: input/output error'), { code: 'EIO', errno: -5, syscall: 'read' }),
    new SessionQueryError(
      'failed to observe session "s1": EACCES: permission denied, open "/tmp/corrupt session log/s1"',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EACCES: permission denied, open "/tmp/corrupt session log/s1"'), { code: 'EACCES', errno: -13, syscall: 'open' }) },
    ),
    new SessionQueryError(
      'failed to observe session "s1": EMFILE: too many open files',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }) },
    ),
    new SessionQueryError(
      'failed to observe session "s1": temporary storage stall',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error('temporary storage stall') },
    ),
    new RemoteError('gateway/internal', 'internal host error', {}),
    new RemoteError('gateway/bad-request', 'session history cut 10 exceeds 5', {}),
    new Error('temporary read error'),
    new TypeError('cannot read property of undefined'),
  ]
  for (const error of transient) {
    assert.equal(isUnreadableHistoryPartError(error), false, `must NOT swallow transient error: ${error.name} / ${error.code} / ${error.message}`)
  }

  // When the shared deadline signal has already aborted, even a permanent error must not be swallowed.
  const aborted = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
  assert.equal(isUnreadableHistoryPartError(new RemoteError('session/not-found', 'session "s1" not found', { sessionId: 's1' }), aborted), false)
  assert.equal(isUnreadableHistoryPartError(new SessionQueryError('stored session "s1" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'), aborted), false)
})

test('isUnreadableHistoryPartError respects deep transient/IO/SQLite causes, Zstd numeric errno, duplicate/flat targeting, and cross-session v3 migration failures', async (t) => {
  // 1. Deep transient / OS / SQLite causes MUST override outer CORRUPT_SESSION / PERSISTENCE_FAILED labels.
  const nestedTransient = [
    ['CORRUPT_SESSION -> Error -> EIO', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: new Error('wrapper', { cause: Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }) }),
    })],
    ['CORRUPT_SESSION -> Error -> SQLITE_BUSY', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: new Error('wrapper', { cause: Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }) }),
    })],
    ['CORRUPT_SESSION -> Error -> SQLITE_IOERR', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: new Error('wrapper', { cause: Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }) }),
    })],
    ['CORRUPT_SESSION -> Node native ERR_SQLITE_ERROR / errcode 8', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: Object.assign(new Error('attempt to write a readonly database'), { code: 'ERR_SQLITE_ERROR', errcode: 8 }),
    })],
    ['PERSISTENCE_FAILED -> corrupt session log -> EIO', new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('corrupt session log: truncated', {
        cause: Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }),
      }),
    })],
  ]
  for (const [label, err] of nestedTransient) {
    assert.equal(isUnreadableHistoryPartError(err, undefined, 's-1'), false, `${label} must NOT be skipped`)
  }

  // 10-level deep TimeoutError (beyond any fixed depth-8 cap) + cyclic cause graph must return false without hanging.
  let deep = new DOMException('timed out', 'TimeoutError')
  for (let i = 0; i < 10; i += 1) deep = new Error(`wrap-${i}`, { cause: deep })
  assert.equal(
    isUnreadableHistoryPartError(new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', { cause: deep }), undefined, 's-1'),
    false,
    '10-level nested TimeoutError must propagate',
  )
  const cyclic = new Error('cycle')
  cyclic.cause = cyclic
  assert.equal(
    isUnreadableHistoryPartError(new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', { cause: cyclic }), undefined, 's-1'),
    true,
    'cyclic cause without transient error must terminate cleanly',
  )

  // 2. Zstd decode error has numeric `errno` (e.g. 10) + `ZSTD_error_*` code — MUST still be treated as permanent corruption.
  const zstdErr = Object.assign(new Error('Unknown frame descriptor'), { code: 'ZSTD_error_prefix_unknown', errno: 10 })
  assert.equal(
    isUnreadableHistoryPartError(
      new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
        cause: new SessionPersistenceCorruptionError('session "s-1": stored log is corrupt', { cause: zstdErr }),
      }),
      undefined,
      's-1',
    ),
    true,
    'Zstd numeric errno must not be mistaken for an OS filesystem failure',
  )

  // 3. Duplicate session ID (including quoted IDs like `s"x`): target-specific skips, foreign propagates.
  //    Legacy flat-file layout & encoding mismatch are whole-root errors and ALWAYS propagate.
  const dupOwn = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('duplicate JSONL session id "s-dup" appears in multiple project directories'),
  })
  assert.equal(isUnreadableHistoryPartError(dupOwn, undefined, 's-dup'), true)
  assert.equal(isUnreadableHistoryPartError(dupOwn, undefined, 's-other'), false)

  const dupQuoted = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('duplicate JSONL session id "s"x" appears in multiple project directories'),
  })
  assert.equal(isUnreadableHistoryPartError(dupQuoted, undefined, 's"x'), true)
  assert.equal(isUnreadableHistoryPartError(dupQuoted, undefined, 's"y'), false)

  const dupNewline = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('duplicate JSONL session id "s\nx" appears in multiple project directories'),
  })
  assert.equal(isUnreadableHistoryPartError(dupNewline, undefined, 's\nx'), true)
  assert.equal(isUnreadableHistoryPartError(dupNewline, undefined, 's\ny'), false)

  // Newline in data directory path must still protect an intact v3 from a bad sibling v4 header
  // (both retired-policy AND `corrupt session log "<path>"` path comparison).
  const newlinePathSiblingErr = new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
    cause: new SessionPersistenceCorruptionError(
      'session "s-v3": stored log is corrupt: Error: session header uses retired policy baseline fields (raw log: /tmp/dir\nwith-nl/s-v3/session.v3.jsonl.zstd)',
      { cause: new Error('session header uses retired policy baseline fields') },
    ),
  })
  assert.equal(isUnreadableHistoryPartError(newlinePathSiblingErr, undefined, 's-v3'), false)

  const newlinePathMismatchErr = new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
    cause: new SessionPersistenceCorruptionError(
      'session "s-v3": stored log is corrupt: Error: corrupt session log "/tmp/dir\nwith-nl/s-bad-v4/session.v4.jsonl.zstd": header id "x" and cwd identify "/tmp/other" (raw log: /tmp/dir\nwith-nl/s-v3/session.v3.jsonl.zstd)',
      { cause: new Error('corrupt session log "/tmp/dir\nwith-nl/s-bad-v4/session.v4.jsonl.zstd": header id "x" and cwd identify "/tmp/other"') },
    ),
  })
  assert.equal(isUnreadableHistoryPartError(newlinePathMismatchErr, undefined, 's-v3'), false)

  // Cross-session v3->v4 migration refusals MUST propagate across each independent guard:
  // (a) catalog conflict wording alone, (b) source-artifact-unchanged suffix alone, (c) historical v3 raw log alone.
  assert.equal(isUnreadableHistoryPartError(
    new SessionQueryError('failed: subagent conflicts with its parent catalog', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('subagent conflicts with its parent catalog'),
    }),
    undefined,
    's-v3',
  ), false)
  assert.equal(isUnreadableHistoryPartError(
    new SessionQueryError('failed: cannot migrate; source v3 artifact remains unchanged', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('cannot migrate; source v3 artifact remains unchanged'),
    }),
    undefined,
    's-v3',
  ), false)
  assert.equal(isUnreadableHistoryPartError(
    new SessionQueryError('failed: custom refusal (raw log: /tmp/proj/s-v3/session.v3.jsonl.zstd)', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('custom refusal (raw log: /tmp/proj/s-v3/session.v3.jsonl.zstd)'),
    }),
    undefined,
    's-v3',
  ), false)

  // Future v99 logs AND ordinary v4 corrupt-header logs MUST still be skipped even when their
  // directory path contains migration-conflict phrases.
  for (const hostilePath of [
    '/tmp/conflicts with its parent catalog/--proj--/s-v99/session.v99.jsonl.zstd',
    '/tmp/; source v3 artifact remains unchanged/--proj--/s-v99/session.v99.jsonl.zstd',
  ]) {
    const v99Err = new SessionQueryError(
      `failed to observe session "s-v99": session "s-v99" uses log format v99 (raw log: ${hostilePath})`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new SessionFormatUnsupportedError(`session "s-v99" uses log format v99 (raw log: ${hostilePath})`) },
    )
    assert.equal(isUnreadableHistoryPartError(v99Err, undefined, 's-v99'), true, `future v99 with path ${hostilePath} must still be skipped`)

    const v4CorruptPathErr = new SessionQueryError(
      `failed to observe session "s-bad": corrupt session log "${hostilePath}": requested id "s-bad" does not match header id "s-different"`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error(`corrupt session log "${hostilePath}": requested id "s-bad" does not match header id "s-different"`) },
    )
    assert.equal(isUnreadableHistoryPartError(v4CorruptPathErr, undefined, 's-bad'), true, `v4 header corruption with path ${hostilePath} must still be skipped`)
  }

  const flatRoot = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('session artifact "/tmp/proj/s~002Fx.jsonl.zstd" uses the unsupported flat-file layout; use a separate root or move it into a project/session directory before loading'),
  })
  assert.equal(isUnreadableHistoryPartError(flatRoot, undefined, 's~002Fx'), false)
  assert.equal(isUnreadableHistoryPartError(flatRoot, undefined, 's/x'), false)

  const encodingMismatch = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('session artifact "/tmp/proj/s-1/s-1.v4.jsonl" uses .jsonl, but this backend is configured for compression "zstd"; use a separate root or select the matching compression mode'),
  })
  assert.equal(isUnreadableHistoryPartError(encodingMismatch, undefined, 's-1'), false)

  // 4. Real DSH 0.2.2-rc.5:
  //    - Older duplicate JSONL session ID part (behind an intact empty head) IS skipped cleanly.
  //    - Older intact v3 part beside a bad sibling v4 (retired policy OR mismatched header id) MUST propagate.
  const { call, rt, sessionsRoot, projectDir, persistSession, makeHeaderLine, warnings } = await startRealDsh(t)
  const { room } = await createTeam(call)

  const intactPart = 's-real-intact-p0'
  const intactPath = await persistSession(intactPart, [
    {
      seq: 0,
      time: 1010,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'm0',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Intact older message' }],
      },
    },
  ])
  const emptyHead = 's-real-empty-head'
  await persistSession(emptyHead)
  const realProjectDir = dirname(dirname(intactPath))

  // Create a real duplicate JSONL session id across two project directories for older part `s-real-dup-p1`.
  const dupPart = 's-real-dup-p1'
  const dupDir1 = join(sessionsRoot, 'proj-a', dupPart)
  const dupDir2 = join(sessionsRoot, 'proj-b', dupPart)
  mkdirSync(dupDir1, { recursive: true })
  mkdirSync(dupDir2, { recursive: true })
  writeFileSync(join(dupDir1, 'session.v4.jsonl.zstd'), zstdFrame(makeHeaderLine(dupPart, 4)))
  writeFileSync(join(dupDir2, 'session.v4.jsonl.zstd'), zstdFrame(makeHeaderLine(dupPart, 4)))

  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: intactPart, endedAt: 15 },
    { sessionId: dupPart, endedAt: 25 },
  ]
  saved.sessionId = emptyHead
  await rt.save()
  await rt.load()

  const readPageError = async (sessionId) => {
    try {
      await rt.ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 10 }, AbortSignal.timeout(5000))
      assert.fail(`expected sessionController.events to throw for ${sessionId}`)
    } catch (error) {
      return error
    }
  }

  warnings.length = 0
  const dupError = await readPageError(dupPart)
  assert.match(String(dupError?.cause?.message ?? dupError?.message ?? ''), /duplicate JSONL session id "s-real-dup-p1"/)
  assert.equal(
    isUnreadableHistoryPartError(dupError, undefined, dupPart),
    true,
    'duplicate JSONL session id targeting the requested session must classify as unreadable',
  )
  assert.equal(
    isUnreadableHistoryPartError(dupError, undefined, 's-other'),
    false,
    'duplicate JSONL session id for another session must not classify as unreadable',
  )

  // Remove the duplicate so corpus is clean, then place an intact v3 part beside a bad sibling v4.
  rmSync(join(sessionsRoot, 'proj-a'), { recursive: true, force: true })
  rmSync(join(sessionsRoot, 'proj-b'), { recursive: true, force: true })

  const v3Part = 's-real-v3-intact'
  const badSiblingV4 = 's-real-bad-sibling-v4'
  const intactDir = join(realProjectDir, v3Part)
  const siblingDir = join(realProjectDir, badSiblingV4)
  mkdirSync(intactDir, { recursive: true })
  mkdirSync(siblingDir, { recursive: true })
  writeFileSync(join(intactDir, 'session.v3.jsonl.zstd'), zstdFrame(`${JSON.stringify({
    type: 'session',
    version: 3,
    id: v3Part,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
  })}\n`))
  writeFileSync(join(siblingDir, 'session.v4.jsonl.zstd'), zstdFrame(`${JSON.stringify({
    type: 'session',
    version: 4,
    id: badSiblingV4,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
    sandboxMode: 'legacy-retired',
  })}\n`))

  saved.parts = [
    { sessionId: intactPart, endedAt: 15 },
    { sessionId: v3Part, endedAt: 25 },
  ]
  saved.sessionId = emptyHead
  await rt.save()
  await rt.load()

  const siblingRetiredErr = await readPageError(v3Part)
  assert.equal(
    siblingRetiredErr?.code === 'SESSION_QUERY_CORRUPT_SESSION' && /retired policy baseline fields/.test(String(siblingRetiredErr?.cause?.message ?? siblingRetiredErr?.message ?? '')),
    true,
  )
  assert.equal(
    isUnreadableHistoryPartError(siblingRetiredErr, undefined, v3Part),
    false,
    'v3 migration failure caused by a sibling bad v4 retired-policy header must NOT classify as unreadable',
  )

  // Replace sibling v4 with mismatched header id (directory says badSiblingV4, header says s-different-id).
  writeFileSync(join(siblingDir, 'session.v4.jsonl.zstd'), zstdFrame(makeHeaderLine('s-different-id', 4)))
  const siblingMismatchErr = await readPageError(v3Part)
  assert.equal(
    siblingMismatchErr?.code === 'SESSION_QUERY_CORRUPT_SESSION' && /corrupt session log/.test(String(siblingMismatchErr?.cause?.message ?? siblingMismatchErr?.message ?? '')),
    true,
  )
  assert.equal(
    isUnreadableHistoryPartError(siblingMismatchErr, undefined, v3Part),
    false,
    'v3 migration failure caused by a sibling bad v4 mismatched header id must NOT classify as unreadable',
  )

  // Remove the bad sibling v4 and corrupt the v3 part's OWN body with a torn JSONL record inside a valid Zstd frame.
  rmSync(siblingDir, { recursive: true, force: true })
  writeFileSync(
    join(intactDir, 'session.v3.jsonl.zstd'),
    Buffer.concat([
      zstdFrame(`${JSON.stringify({
        type: 'session',
        version: 3,
        id: v3Part,
        createdAt: 1000,
        cwd: projectDir,
        isSeeded: false,
        delegationDepth: 0,
      })}\n`),
      zstdFrame('{"seq":'),
    ]),
  )
  const ownCorruptV3Err = await readPageError(v3Part)
  assert.equal(
    isUnreadableHistoryPartError(ownCorruptV3Err, undefined, v3Part),
    true,
    'genuinely corrupt v3 part body must classify as unreadable',
  )
})

test('image and file-download skip permanently unreadable parts when scanning multi-part history, while rethrowing transient errors', async (t) => {
  const { call, ctx, agents, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { chief } = await createTeam(call)

  const photo = await ctx.get('attachments').saveImage({
    data: Buffer.from('PNG bytes'),
    mediaType: 'image/png',
    width: 4,
    height: 4,
  })
  const fileRef = await ctx.get('attachments').saveFile({
    data: Buffer.from('archived attachment body'),
    name: 'report.txt',
  })

  const part1 = rt.chatOf(chief)
  const part2 = 's-part-2'
  rt.state.bots[chief].segments = [{ sessionId: part1, endedAt: 10 }]
  rt.state.bots[chief].sessionId = part2
  rt.chatOwners.set(part2, chief)
  rt.pastOwners.set(part1, { botId: chief })
  history[part1] = [{
    seq: 1,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: photo }] },
  }]
  history[part2] = [{
    seq: 1,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: fileRef }] },
  }]
  agents.resolve = async () => {
    throw new RemoteError('session/not-found', 'cold', {})
  }

  // Transient error on `part2` must propagate for `image` (checked before caching the locator in `imageLocators`).
  pageErrors.set(part2, Object.assign(new Error('EACCES'), { code: 'EACCES', errno: -13, syscall: 'open' }))
  await assert.rejects(
    rt.mediaEndpoint('image', { sessionId: part2, attachmentId: photo.attachmentId }),
    { code: 'EACCES' },
  )

  // `image` scans newest-first (`part2` then `part1`): corrupt `part2` is skipped so `part1` serves the image.
  pageErrors.set(part2, new SessionQueryError('stored session is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const img = await rt.mediaEndpoint('image', { sessionId: part2, attachmentId: photo.attachmentId })
  assert.equal(Buffer.from(img.data, 'base64').toString(), 'PNG bytes')
  pageErrors.delete(part2)

  // `file-download` scans `[...owned].reverse()` (`part1` then `part2`): corrupt `part1` is skipped so `part2` serves the file.
  pageErrors.set(part1, new SessionQueryError('stored session is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const file = await rt.mediaEndpoint('file-download', { sessionId: part2, attachmentId: fileRef.attachmentId })
  assert.equal(file.name, 'report.txt')
  assert.equal(Buffer.from(file.bytes, 'base64').toString(), 'archived attachment body')

  // Transient error on `part1` must propagate for `file-download`.
  pageErrors.set(part1, Object.assign(new Error('EACCES'), { code: 'EACCES', errno: -13, syscall: 'open' }))
  await assert.rejects(
    rt.mediaEndpoint('file-download', { sessionId: part2, attachmentId: fileRef.attachmentId }),
    { code: 'EACCES' },
  )
})
