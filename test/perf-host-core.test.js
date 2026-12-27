import assert from 'node:assert/strict'
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { PNG } from 'pngjs'
import { createRuntime } from '../index.js'
import { install as installAgentCommands } from '../src/host/agent-commands.js'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installFolders } from '../src/host/folders.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installImages } from '../src/host/images.js'
import { install as installLedger } from '../src/host/ledger.js'
import { avatarRef, clearAvatarRefCache, install as installMedia } from '../src/host/media.js'
import { install as installModels } from '../src/host/models.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installPermissions } from '../src/host/permissions.js'
import { install as installPrivacy } from '../src/host/host-guard.js'
import { install as installRequests } from '../src/host/requests.js'
import { install as installSecrets, redactDeep, redactor } from '../src/host/secrets.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTasks } from '../src/host/tasks.js'
import { install as installTurns } from '../src/host/turns.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
const tempDir = (_t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const seedState = (extra = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  views: {},
  closedCards: {},
  prefs: {},
  revision: 1,
  ...extra,
})

const minimalCtx = (services = {}) => {
  const ctx = fakeContext({ services })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        status: 'idle',
        session: {
          id: sessionId,
          seq: 1,
          header: {},
          requestHeader: () => ({}),
          snapshotEvents: () => [],
          deriveMessages: () => [],
          toolHistory: () => [],
        },
        followup() {},
        steer() {},
        inject() {},
        cancel() {},
        async whenIdle() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s-${Math.random().toString(36).slice(2, 8)}` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      events: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  return { ctx, agents, agentOf }
}

const makeLargePng = (width = 800, height = 800) => {
  const png = new PNG({ width, height })
  // Fill with pseudo-random bytes so zlib compression stays well above PREVIEW_MIN_BYTES (100 KB).
  let x = 0x12345678
  for (let i = 0; i < png.data.length; i += 4) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    png.data[i] = x & 0xff
    png.data[i + 1] = (x >>> 8) & 0xff
    png.data[i + 2] = (x >>> 16) & 0xff
    png.data[i + 3] = 255
  }
  return PNG.sync.write(png)
}

test('store.js coalesces queued saves, rejects coalesced required:true on READ_ONLY_RESULT, and skips redundant onStoreSync', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-store-')
  const statePath = join(home, 'state.json')
  writeFileSync(statePath, JSON.stringify(seedState()))
  const ctx = fakeContext()
  const rt = { ctx, home, statePath, warn() {} }
  installStore(rt)
  t.after(() => ctx.dispose())
  await rt.load()

  let savedCount = 0
  rt.onSaved(() => { savedCount += 1 })

  // Burst 10 concurrent saves: at most 2 disk writes (the in-flight one + 1 coalesced follow-up).
  const revBefore = rt.state.revision
  const burst = Array.from({ length: 10 }, (_, i) => {
    rt.state.prefs.step = i
    return rt.save()
  })
  await Promise.all(burst)
  assert.equal(savedCount <= 2, true, `expected at most 2 coalesced writes, got ${savedCount}`)
  assert.equal(rt.state.revision - revBefore, savedCount)
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).prefs.step, 9)

  // Conditional notifyStoreSync on refresh: unchanged poll must NOT trigger sync listeners.
  let syncCalls = 0
  rt.onStoreSync = () => { syncCalls += 1 }
  await rt.refresh()
  await rt.refresh()
  assert.equal(syncCalls, 0, 'unchanged refresh should not invoke onStoreSync')

  // Coalesced save hitting READ_ONLY_RESULT: remove lock and write a newer-version file so
  // the first save triggers adoptAfterReclaim (turning host read-only via `stuck`), and a
  // second coalesced save with `required: true` joins `pendingSave` and MUST reject while
  // the non-required save resolves.
  const lockPath = join(home, 'state.lock')
  unlinkSync(lockPath)
  writeFileSync(statePath, JSON.stringify({ version: 99, revision: 999 }))
  const nonRequired = rt.save({ required: false })
  const requiredCoalesced = rt.save({ required: true })
  await nonRequired
  await assert.rejects(() => requiredCoalesced, /cannot save the Bot team.*newer DK Bots/)

  // Restore a valid v1 state owned by another host to verify read-only refresh behavior.
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid + 999_999, host: 'other-host', at: Date.now() }))
  writeFileSync(statePath, JSON.stringify(seedState({ revision: rt.state.revision + 5, prefs: { fromOther: true } })))
  syncCalls = 0
  await rt.refresh()
  assert.equal(syncCalls, 1, 'refresh after lock loss / state adopt invokes onStoreSync once')
  assert.equal(rt.state.prefs.fromOther, true)
  // Another unchanged poll while read-only stays silent.
  await rt.refresh()
  assert.equal(syncCalls, 1, 'subsequent unchanged read-only refresh must not fire onStoreSync')

  // Required save rejects when read-only; non-required save resolves.
  await assert.rejects(() => rt.save({ required: true }), /cannot save the Bot team/)
  await rt.save()
})

test('agent-commands.js skips command resync on unrelated saves and resyncs on coverage change or commands/change', () => {
  const scoped = new Map()
  let registerCalls = 0
  const globalDefs = [{ name: 'compact', description: 'global compact' }]
  const listeners = new Map()
  const emit = (event, payload) => { for (const fn of listeners.get(event) ?? []) fn(payload) }
  const childCommands = (sessionId) => ({
    list: () => [...globalDefs, ...(scoped.get(sessionId)?.values() ?? [])],
    register(def) {
      registerCalls += 1
      const map = scoped.get(sessionId) ?? new Map()
      map.set(def.name, def)
      scoped.set(sessionId, map)
      emit('commands/change', {})
      return () => { map.delete(def.name); emit('commands/change', {}) }
    },
  })
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    get: name => (name === 'agents' ? { list: () => [] } : undefined),
    effect: () => {},
  }
  const savedListeners = new Set()
  const covered = new Set(['a'])
  const rt = {
    ctx,
    state: { rooms: {}, bots: { a: { id: 'a', sessionId: 'a' } } },
    chatOwners: covered,
    chatOf: () => undefined,
    roomOf: () => undefined,
    onSaved: fn => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
  }
  installAgentCommands(rt)

  const commands = childCommands('a')
  const agent = {
    id: 'a',
    session: { id: 'a' },
    ctx: {
      plugin(def) {
        def.apply({ commands, get: name => (name === 'commands' ? commands : undefined) })
        return { dispose() {} }
      },
    },
  }
  emit('agent/created', { agent })
  assert.equal(registerCalls, 1)

  // Unrelated saves keep the same coverage: must NOT re-register.
  for (const fn of savedListeners) fn()
  for (const fn of savedListeners) fn()
  assert.equal(registerCalls, 1, 'unrelated state saves must not churn command registrations')

  // Coverage drops -> unmount; coverage returns -> register again.
  covered.delete('a')
  for (const fn of savedListeners) fn()
  assert.equal(scoped.get('a')?.size ?? 0, 0)
  covered.add('a')
  for (const fn of savedListeners) fn()
  assert.equal(registerCalls, 2)

  // commands/change still triggers full resync.
  emit('commands/change', {})
  assert.equal(registerCalls, 3)
})

test('capabilities.js skips unrelated saves, tracks active bot.tasks settlement, and retries after transient loadInputs failure', async () => {
  let reconcileCalls = 0
  let failNextLoadSecrets = false
  const agent = { id: 'a', session: { id: 'a' } }
  const ctx = fakeContext({
    services: {
      mcp: { listServers: () => [], getServerTools: () => [] },
      agents: { list: () => [agent], get: id => (id === 'a' ? agent : undefined) },
    },
  })
  const rt = {
    ctx,
    state: {
      bots: {
        a: {
          id: 'a',
          sessionId: 'a',
          capabilities: [],
          packs: [],
          tasks: [{ id: 't1', sessionId: 'a-task-1', status: 'running' }],
        },
      },
      rooms: {},
      capabilities: { items: {}, packs: {} },
    },
    home: tmpdir(),
    load: async () => {},
    loadSecrets: async () => {
      reconcileCalls += 1
      if (failNextLoadSecrets) {
        failNextLoadSecrets = false
        throw new Error('transient secrets read error')
      }
    },
    readOnly: () => undefined,
    chatOwners: new Map([['a', 'a'], ['a-task-1', 'a']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map([['a-task-1', { botId: 'a', taskId: 't1' }]]),
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: id => (id === 'a' || id === 'a-task-1' ? 'a' : undefined),
    isBotSession: id => rt.chatOwners.has(id),
    hasSecret: () => false,
    warn() {},
  }
  installCapabilities(rt)
  await rt.ensureCapabilities('a')
  rt.capabilitiesStateSaved()
  await new Promise(resolve => setTimeout(resolve, 25))
  const baseline = reconcileCalls

  // Unrelated state saves keep identical fingerprint -> skip reconcile.
  rt.capabilitiesStateSaved()
  rt.capabilitiesStateSaved()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(reconcileCalls, baseline, 'unrelated state save should skip capability reconcile')

  // Settling an active background task changes capabilityFingerprint() and triggers reconcile!
  rt.state.bots.a.tasks[0].status = 'done'
  rt.chatOwners.delete('a-task-1')
  rt.capabilitiesStateSaved()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(reconcileCalls, baseline + 1, 'settling a background task must change fingerprint and trigger reconcile')

  // Transient loadInputs() failure must NOT advance lastReconcileFingerprint: next save retries!
  failNextLoadSecrets = true
  rt.state.bots.a.capabilities.push('cap-1')
  rt.capabilitiesStateSaved()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(reconcileCalls, baseline + 2, 'first attempt runs and fails transiently')
  rt.capabilitiesStateSaved()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(reconcileCalls, baseline + 3, 'subsequent save must retry after transient loadInputs failure')

  // Once succeeded, repeating save with same state is skipped again.
  rt.capabilitiesStateSaved()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(reconcileCalls, baseline + 3)
  await ctx.dispose()
})

test('secrets.js avoids rt.save in noteUsed via shellEnv.resolve, skips reload on unchanged read-only sync, and zero-allocates in redactDeep', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-secrets-')
  let registeredShellEnv = null
  const shellEnv = {
    register(spec) {
      registeredShellEnv = spec
      return () => { if (registeredShellEnv === spec) registeredShellEnv = null }
    },
  }
  const ctx = fakeContext({ services: { shellEnv } })
  let saveCalls = 0
  let secretsChangedCalls = 0
  let readOnlyReason
  const rt = {
    ctx,
    home,
    state: { bots: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, rooms: {} },
    teamTools: [],
    readOnly: () => readOnlyReason,
    hasLoaded: () => true,
    botOf: id => rt.state.bots[id],
    selfOf: id => id,
    isBotSession: id => id === 'a',
    secretsChanged: () => { secretsChangedCalls += 1 },
    save: async () => { saveCalls += 1 },
    load: async () => {},
    warn() {},
  }
  installSecrets(rt)
  t.after(() => ctx.dispose())

  await rt.secretEndpoint('secret-set', { name: 'API_TOKEN', value: 'super-secret-value-12345' })
  assert.ok(registeredShellEnv, 'secrets.js must register shellEnv contribution')
  const savesAfterSet = saveCalls

  // Trigger real noteUsed() through shellEnv.resolve and advance fake timers past USED_SAVE_MS (5000ms).
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const envVars = registeredShellEnv.resolve({ agent: { id: 'a' }, arguments: { command: 'echo $DSH_SECRET_API_TOKEN' } })
  assert.equal(envVars.DSH_SECRET_API_TOKEN, 'super-secret-value-12345')
  t.mock.timers.tick(5_500)
  t.mock.timers.reset()
  let persistedSecrets
  const persistDeadline = Date.now() + 2000
  while (Date.now() < persistDeadline) {
    try {
      const parsed = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
      if (typeof parsed.secrets?.[0]?.lastUsedAt === 'number') {
        persistedSecrets = parsed
        break
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(typeof persistedSecrets?.secrets[0].lastUsedAt, 'number', 'noteUsed persisted lastUsedAt to secrets.json')
  assert.equal(saveCalls, savesAfterSet, 'noteUsed timer firing must persist secrets.json without calling rt.save()')

  // Unchanged objects/arrays in redactDeep return identical reference (zero allocation).
  const redact = redactor([{ name: 'API_TOKEN', value: 'super-secret-value-12345' }])
  const unchangedObj = { role: 'user', content: [{ type: 'text', text: 'plain hello' }] }
  assert.equal(redactDeep(unchangedObj, redact), unchangedObj)

  // Changed values redact cleanly without mutating the original.
  const secretObj = { role: 'user', content: [{ type: 'text', text: 'token is super-secret-value-12345' }] }
  const redacted = redactDeep(secretObj, redact)
  assert.notEqual(redacted, secretObj)
  assert.match(redacted.content[0].text, /\[secret:API_TOKEN\]/)
  assert.equal(secretObj.content[0].text, 'token is super-secret-value-12345')

  // Read-only host with unchanged secrets.json short-circuits onStoreSync (0 reloads / 0 secretsChanged).
  readOnlyReason = 'Another host'
  const changedBeforePoll = secretsChangedCalls
  rt.onStoreSync()
  rt.onStoreSync()
  await Promise.resolve()
  assert.equal(secretsChangedCalls, changedBeforePoll, 'unchanged read-only onStoreSync must not reload or emit secretsChanged')

  // Externally replacing secrets.json DOES trigger reload and secretsChanged on next onStoreSync.
  const updatedPayload = {
    version: 1,
    secrets: [
      ...persistedSecrets.secrets,
      { name: 'EXTRA_KEY', value: 'extra-value-99999', purpose: 'ext', scope: 'all', createdAt: 2, updatedAt: 2 },
    ],
  }
  const extTemp = join(home, 'secrets.json.ext.tmp')
  writeFileSync(extTemp, JSON.stringify(updatedPayload))
  fs.renameSync(extTemp, join(home, 'secrets.json'))
  rt.onStoreSync()
  await Promise.resolve()
  assert.equal(secretsChangedCalls, changedBeforePoll + 1, 'modified secrets.json must trigger reload on read-only onStoreSync')
  assert.ok(rt.secretsView().some(item => item.name === 'EXTRA_KEY'))
})

test('secrets.js deterministic barriers: own in-flight rename skips false reload without swallowing external revocations', async (t) => {
  const home = tempDir(t, 'ds-bot-secrets-barriers-')
  let registeredShellEnv = null
  const shellEnv = {
    register(spec) {
      registeredShellEnv = spec
      return () => { if (registeredShellEnv === spec) registeredShellEnv = null }
    },
  }
  const ctx = fakeContext({ services: { shellEnv } })
  let secretsChangedCalls = 0
  let readOnlyReason
  const rt = {
    ctx,
    home,
    state: { bots: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, rooms: {} },
    teamTools: [],
    readOnly: () => readOnlyReason,
    hasLoaded: () => true,
    botOf: id => rt.state.bots[id],
    selfOf: id => id,
    isBotSession: id => id === 'a',
    secretsChanged: () => { secretsChangedCalls += 1 },
    save: async () => {},
    load: async () => {},
    warn() {},
  }
  installSecrets(rt)
  t.after(() => ctx.dispose())

  const secretsPath = join(home, 'secrets.json')
  const atomicReplace = (payload) => {
    const tmp = `${secretsPath}.ext.${Date.now()}.${Math.random()}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2))
    fs.renameSync(tmp, secretsPath)
  }

  // Case 1: Own rename has already published on disk, but the write continuation has not resumed yet.
  // A read-only onStoreSync in this exact window must NOT mistake our own file for an external edit.
  const origRename = fsp.rename
  let holdNextRename = false
  let renamePublishedResolve
  let releaseRenameResolve
  const patchRename = () => {
    fsp.rename = async (src, dst) => {
      const res = await origRename(src, dst)
      if (holdNextRename && dst === secretsPath) {
        holdNextRename = false
        renamePublishedResolve?.()
        await new Promise((resolve) => { releaseRenameResolve = resolve })
      }
      return res
    }
    syncBuiltinESMExports()
  }
  t.after(() => {
    fsp.rename = origRename
    syncBuiltinESMExports()
  })
  patchRename()

  await rt.secretEndpoint('secret-set', { name: 'TOKEN_A', value: 'secret-value-aaaa' })
  holdNextRename = true
  const published1 = new Promise((resolve) => { renamePublishedResolve = resolve })
  const write1 = rt.secretEndpoint('secret-set', { name: 'TOKEN_B', value: 'secret-value-bbbb' })
  await published1
  readOnlyReason = 'Another host'
  const changedDuringOwnRename = secretsChangedCalls
  rt.onStoreSync()
  rt.onStoreSync()
  await Promise.resolve()
  assert.equal(secretsChangedCalls, changedDuringOwnRename, 'own published rename before continuation must not trigger false reload')
  releaseRenameResolve()
  await write1
  const changedAfterOwnWrite = secretsChangedCalls
  assert.equal(changedAfterOwnWrite, changedDuringOwnRename + 1, 'secret-set emits one notification upon completion')
  rt.onStoreSync()
  await Promise.resolve()
  assert.equal(secretsChangedCalls, changedAfterOwnWrite, 'settled own rename must remain unchanged on read-only sync')

  // Case 2: Own rename publishes, then another host atomically replaces secrets.json (revoking TOKEN_A)
  // BEFORE our write continuation resumes. The continuation must NOT stamp the external file as seen.
  readOnlyReason = undefined
  holdNextRename = true
  const published2 = new Promise((resolve) => { renamePublishedResolve = resolve })
  const write2 = rt.secretEndpoint('secret-set', { name: 'TOKEN_C', value: 'secret-value-cccc' })
  await published2
  atomicReplace({
    version: 1,
    secrets: [
      { name: 'TOKEN_EXT', value: 'external-value-9999', purpose: 'ext', scope: 'all', createdAt: 3, updatedAt: 3 },
    ],
  })
  releaseRenameResolve()
  await write2
  // Even without another read-only poll, resolving env after regaining/keeping write ownership must see the revocation.
  const envAfterExternalOverwrite = registeredShellEnv.resolve({
    agent: { id: 'a' },
    arguments: { command: 'echo $DSH_SECRET_TOKEN_A $DSH_SECRET_TOKEN_EXT' },
  })
  assert.equal(envAfterExternalOverwrite.DSH_SECRET_TOKEN_A, undefined, 'revoked TOKEN_A must not be injected after external overwrite during continuation')
  assert.equal(rt.secretsView().some(item => item.name === 'TOKEN_A'), false)
  assert.equal(rt.secretsView().some(item => item.name === 'TOKEN_EXT'), true)
  // After microtask re-declaration, the newly registered shellEnv resolves TOKEN_EXT too.
  await Promise.resolve()
  const envAfterRedeclare = registeredShellEnv.resolve({
    agent: { id: 'a' },
    arguments: { command: 'echo $DSH_SECRET_TOKEN_A $DSH_SECRET_TOKEN_EXT' },
  })
  assert.equal(envAfterRedeclare.DSH_SECRET_TOKEN_A, undefined)
  assert.equal(envAfterRedeclare.DSH_SECRET_TOKEN_EXT, 'external-value-9999')

  // Case 3: In-flight lease-aware write fails after lease loss while another host revokes a secret,
  // then this host regains write ownership before the next read. The cached revoked key must NOT be injected.
  const home2 = tempDir(t, 'ds-bot-secrets-lease-loss-')
  let shellEnv2 = null
  const ctx2 = fakeContext({
    services: {
      shellEnv: {
        register(spec) {
          shellEnv2 = spec
          return () => { if (shellEnv2 === spec) shellEnv2 = null }
        },
      },
    },
  })
  let readOnly2
  let failOnAssertCall = 0
  let assertCount = 0
  const secretsPath2 = join(home2, 'secrets.json')
  const rt2 = {
    ctx: ctx2,
    home: home2,
    state: { bots: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, rooms: {} },
    teamTools: [],
    readOnly: () => readOnly2,
    hasLoaded: () => true,
    teamWriteLease: () => ({ epoch: 1 }),
    assertTeamWriteLease: () => {
      assertCount += 1
      if (failOnAssertCall > 0 && assertCount === failOnAssertCall) {
        readOnly2 = 'Another host'
        const tmp = `${secretsPath2}.rev.${Date.now()}.tmp`
        writeFileSync(tmp, JSON.stringify({
          version: 1,
          secrets: [
            { name: 'KEPT_KEY', value: 'kept-value-8888', purpose: 'kept', scope: 'all', createdAt: 4, updatedAt: 4 },
          ],
        }, null, 2))
        fs.renameSync(tmp, secretsPath2)
        // Intentionally do NOT call rt2.onStoreSync() here so the failed write alone
        // must force reconciliation when write ownership is later reacquired.
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
    botOf: id => rt2.state.bots[id],
    selfOf: id => id,
    isBotSession: id => id === 'a',
    secretsChanged() {},
    save: async () => {},
    load: async () => {},
    warn() {},
  }
  installSecrets(rt2)
  t.after(() => ctx2.dispose())

  await rt2.secretEndpoint('secret-set', { name: 'REVOKED_KEY', value: 'secret-value-1111' })
  assert.equal(
    shellEnv2.resolve({ agent: { id: 'a' }, arguments: { command: 'echo $DSH_SECRET_REVOKED_KEY' } }).DSH_SECRET_REVOKED_KEY,
    'secret-value-1111',
  )
  // Trigger a second write that loses its lease mid-flight while another process revokes REVOKED_KEY.
  assertCount = 0
  failOnAssertCall = 3
  await assert.rejects(
    rt2.secretEndpoint('secret-set', { name: 'OTHER_KEY', value: 'secret-value-2222' }),
    /lease lost/,
  )
  // Host regains write ownership before reading env.
  readOnly2 = undefined
  const envAfterReacquire = shellEnv2.resolve({
    agent: { id: 'a' },
    arguments: { command: 'echo $DSH_SECRET_REVOKED_KEY' },
  })
  assert.equal(envAfterReacquire.DSH_SECRET_REVOKED_KEY, undefined, 'revoked key must not leak after failed in-flight write and lock reacquisition')
  assert.equal(rt2.secretsView().some(item => item.name === 'REVOKED_KEY'), false)
  assert.equal(rt2.secretsView().some(item => item.name === 'KEPT_KEY'), true)

  // Case 4: Another host revokes KEPT_KEY and this host reloads that revocation via onStoreSync()
  // WHILE an in-flight secret-set on KEPT_KEY is still running and subsequently fails. The failed
  // write's rollback must NOT resurrect KEPT_KEY into memory over the newer disk reload.
  let triggerSyncAndFail = false
  let assertCount4 = 0
  const origAssert2 = rt2.assertTeamWriteLease
  rt2.assertTeamWriteLease = () => {
    assertCount4 += 1
    if (triggerSyncAndFail && assertCount4 === 3) {
      triggerSyncAndFail = false
      readOnly2 = 'Another host'
      const tmp = `${secretsPath2}.rev4.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify({
        version: 1,
        secrets: [
          { name: 'SURVIVOR_KEY', value: 'survivor-value-7777', purpose: 'surv', scope: 'all', createdAt: 5, updatedAt: 5 },
        ],
      }, null, 2))
      fs.renameSync(tmp, secretsPath2)
      rt2.onStoreSync()
      throw Object.assign(new Error('lease lost after reload'), { code: 'ELOCKLOST' })
    }
    return origAssert2()
  }
  triggerSyncAndFail = true
  failOnAssertCall = 0
  await assert.rejects(
    rt2.secretEndpoint('secret-set', { name: 'KEPT_KEY', value: 'attempted-update-9999' }),
    /lease lost after reload/,
  )
  assert.equal(rt2.secretsView().some(item => item.name === 'KEPT_KEY'), false, 'rollback must not resurrect externally revoked KEPT_KEY')
  assert.equal(rt2.secretsView().some(item => item.name === 'SURVIVOR_KEY'), true)
  readOnly2 = undefined
  const envAfterRollback = shellEnv2.resolve({
    agent: { id: 'a' },
    arguments: { command: 'echo $DSH_SECRET_KEPT_KEY $DSH_SECRET_SURVIVOR_KEY' },
  })
  assert.equal(envAfterRollback.DSH_SECRET_KEPT_KEY, undefined)
  assert.equal(envAfterRollback.DSH_SECRET_SURVIVOR_KEY, 'survivor-value-7777')

  // Case 5: External deletion (ENOENT) between own rename and continuation must NOT collide
  // with seenStamp sentinel (null vs ''), so the next read clears deleted keys.
  readOnlyReason = undefined
  holdNextRename = true
  const published5 = new Promise((resolve) => { renamePublishedResolve = resolve })
  const write5 = rt.secretEndpoint('secret-set', { name: 'TOKEN_DEL', value: 'delete-me-5555' })
  await published5
  unlinkSync(secretsPath)
  releaseRenameResolve()
  await write5
  const envAfterDelete = registeredShellEnv.resolve({
    agent: { id: 'a' },
    arguments: { command: 'echo $DSH_SECRET_TOKEN_DEL $DSH_SECRET_TOKEN_EXT' },
  })
  assert.equal(envAfterDelete.DSH_SECRET_TOKEN_DEL, undefined, 'deleted secrets.json must invalidate cached keys')
  assert.equal(envAfterDelete.DSH_SECRET_TOKEN_EXT, undefined)
  assert.equal(rt.secretsView().length, 0)

  // Case 6: Pre-write lease loss (call 1) while rt.readOnly() is still undefined but
  // rt.teamWriteAccess() is undefined must set syncPending and NOT clear it early before
  // write access returns.
  let writeAccess2 = { epoch: 1 }
  rt2.teamWriteAccess = () => writeAccess2
  rt2.assertTeamWriteLease = () => {
    if (writeAccess2 === undefined) throw Object.assign(new Error('pre-write lease lost'), { code: 'ELOCKLOST' })
  }
  await rt2.secretEndpoint('secret-set', { name: 'PRE_FAIL_KEY', value: 'pre-fail-value-6666' })
  writeAccess2 = undefined
  // Reject synchronously at the first assertTeamWriteLease before any file write starts.
  await assert.rejects(
    rt2.secretEndpoint('secret-set', { name: 'ANOTHER_KEY', value: 'another-value-6666' }),
    /pre-write lease lost/,
  )
  // Resolve while another host holds the lock but has not yet written secrets.json: syncPending must stay sticky.
  assert.equal(
    shellEnv2.resolve({ agent: { id: 'a' }, arguments: { command: 'echo $DSH_SECRET_PRE_FAIL_KEY' } }).DSH_SECRET_PRE_FAIL_KEY,
    'pre-fail-value-6666',
  )
  // External host now revokes PRE_FAIL_KEY, and this host regains write access without any onStoreSync call.
  const revTmp = `${secretsPath2}.rev6.${Date.now()}.tmp`
  writeFileSync(revTmp, JSON.stringify({
    version: 1,
    secrets: [{ name: 'STAY_KEY', value: 'stay-value-6666', purpose: 'stay', scope: 'all', createdAt: 6, updatedAt: 6 }],
  }, null, 2))
  fs.renameSync(revTmp, secretsPath2)
  writeAccess2 = { epoch: 2 }
  const envAfterPreFail = shellEnv2.resolve({
    agent: { id: 'a' },
    arguments: { command: 'echo $DSH_SECRET_PRE_FAIL_KEY' },
  })
  assert.equal(envAfterPreFail.DSH_SECRET_PRE_FAIL_KEY, undefined, 'pre-write lease loss must keep syncPending sticky until write access returns')
  assert.equal(rt2.secretsView().some(item => item.name === 'STAY_KEY'), true)
})



test('images.js skips repeated idle offload scans, handles tool/result message.content, and WeakSet-tracks agent.session across dispose', async (t) => {
  const ctx = fakeContext()
  ctx.sessions = {
    messageProjections: [{ type: 'image/offload' }],
    flush: async () => {},
  }
  let surfaceWalks = 0
  const makeSession = () => ({
    id: 'a',
    seq: 2,
    surface: {
      get nodes() { surfaceWalks += 1; return [] },
    },
    eventAt: () => undefined,
    deriveEventMessage: event => event?.data?.derived ?? event?.data,
  })
  const session1 = makeSession()
  const agent1 = { id: 'a', session: session1 }
  const rt = {
    ctx,
    home: tempDir(t, 'ds-bot-perf-images-'),
    config: {},
    state: seedState(),
    readOnly: () => undefined,
    isBotSession: id => id === 'a',
    botOf: id => rt.state.bots[id],
    selfOf: id => id,
    warn() {},
  }
  installImages(rt)
  t.after(() => ctx.dispose())

  const [onStatus] = ctx.listeners.get('agent/status')
  const [onEvent] = ctx.listeners.get('session/event')
  const [onDisposed] = ctx.listeners.get('agent/disposed')

  // First idle scans surface.nodes once.
  onStatus({ agent: agent1, status: 'idle' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(surfaceWalks, 1)

  // Repeated idles without any new image skip the surface walk entirely.
  onStatus({ agent: agent1, status: 'idle' })
  onStatus({ agent: agent1, status: 'idle' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(surfaceWalks, 1, 'subsequent idle with no new image must skip offloadTargets surface walk')

  // tool/result with non-image data.content must NOT short-circuit before inspecting data.message.content.
  onEvent(session1, {
    type: 'tool/result',
    data: {
      content: [{ type: 'text', text: 'raw tool output' }],
      message: { content: [{ type: 'image', attachment: { attachmentId: 'att-tool' } }] },
    },
  })
  onStatus({ agent: agent1, status: 'idle' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(surfaceWalks, 2, 'tool/result image in data.message.content must re-arm offloadTargets scan')

  // Dispose immediately after queueing idle check: setImmediate finishes on session1,
  // but a newly loaded session2 for the same sessionId is NOT in checkedSessions WeakSet.
  onEvent(session1, { type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'att-2' } }] } })
  onStatus({ agent: agent1, status: 'idle' })
  onDisposed({ agent: agent1 })
  await new Promise(resolve => setImmediate(resolve))
  const walksAfterDispose = surfaceWalks
  const session2 = makeSession()
  onStatus({ agent: { id: 'a', session: session2 }, status: 'idle' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(surfaceWalks, walksAfterDispose + 1, 'new agent.session instance after agent/disposed must not be skipped by WeakSet')
})

test('host-guard.js catches newly created/redirected symlinks without bumping state.revision and deduplicates per-call realBeyond', async (t) => {
  const base = tempDir(t, 'ds-bot-perf-host-guard-')
  const home = join(base, 'data')
  const guardedDir = join(home, 'connectors')
  const openDir = join(base, 'open-work')
  const realSecretTarget = join(base, 'vault-target')
  const symlinkAlias = join(openDir, 'innocent-link')
  mkdirSync(home, { recursive: true })
  mkdirSync(guardedDir, { recursive: true })
  mkdirSync(openDir, { recursive: true })
  mkdirSync(realSecretTarget, { recursive: true })
  writeFileSync(join(guardedDir, 'token.json'), '{"secret":true}')
  writeFileSync(join(realSecretTarget, 'vault.txt'), 'vault secret')

  const { ctx } = minimalCtx()
  const adoptListeners = new Set()
  const rt = {
    ctx,
    home,
    config: { workspace: openDir },
    dshHome: join(base, 'dsh'),
    statePath: join(home, 'state.json'),
    state: seedState({
      revision: 1,
      bots: {
        a: { id: 'a', name: 'Chief', sessionId: 'a', workDir: openDir },
        'bot-secret-1': { id: 'bot-secret-1', name: 'Secret', sessionId: 'bot-secret-1', workDir: openDir },
      },
    }),
    onAdopted: fn => { adoptListeners.add(fn); return () => adoptListeners.delete(fn) },
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    groupSessionsOf: () => [],
    selfOf: id => id,
    isBotSession: id => id === 'a' || id === 'bot-secret-1',
    warn() {},
  }
  installFolders(rt)
  let realCalls = 0
  const realBeyondActual = rt.realBeyond
  rt.realBeyond = async (p) => { realCalls += 1; return realBeyondActual(p) }
  installPrivacy(rt)
  t.after(() => ctx.dispose())

  const [toolGuard] = ctx.listeners.get('tools/execute')
  const callRead = async (filePath) => {
    try {
      return await toolGuard({ name: 'read', arguments: { file_path: filePath }, agent: { id: 'a', session: { id: 'a' } } }, async () => 'allowed')
    } catch (error) {
      return error.message
    }
  }

  // 1. Reading an open path succeeds at revision 1.
  writeFileSync(join(openDir, 'notes.txt'), 'public')
  assert.equal(await callRead(join(openDir, 'notes.txt')), 'allowed')

  // 2. Externally create a symlink from openDir -> guardedDir WITHOUT bumping state.revision!
  // Host guard MUST catch it immediately via live realpath resolution.
  symlinkSync(guardedDir, symlinkAlias)
  const blockedViaSymlink = await callRead(join(symlinkAlias, 'token.json'))
  assert.match(String(blockedViaSymlink), /DK Bots host state|secret store|credential/, 'symlink into host-protected dir must be blocked without revision bump')

  // 3. Replace guardedDir itself with a symlink pointing to realSecretTarget WITHOUT bumping state.revision!
  // Reading realSecretTarget directly MUST be blocked because hostProtectedSet resolves live realpath!
  rmSync(guardedDir, { recursive: true, force: true })
  symlinkSync(realSecretTarget, guardedDir)
  const blockedTarget = await callRead(join(realSecretTarget, 'vault.txt'))
  assert.match(String(blockedTarget), /DK Bots host state|secret store|credential/, 'redirected host-protected dir symlink target must be blocked without revision bump')

  // 4. Per-call memo deduplication: a `glob` call checking both `path` and `pattern` resolves
  // protected host sets ONCE per call instead of twice!
  const beforeSingle = realCalls
  await toolGuard({ name: 'glob', arguments: { path: openDir }, agent: { id: 'a', session: { id: 'a' } } }, async () => 'ok')
  const singleCalls = realCalls - beforeSingle
  const beforeDouble = realCalls
  await toolGuard({ name: 'glob', arguments: { path: openDir, pattern: join(openDir, '*.txt') }, agent: { id: 'a', session: { id: 'a' } } }, async () => 'ok')
  const doubleCalls = realCalls - beforeDouble
  assert.equal(doubleCalls <= singleCalls + 1, true, `expected per-call memo to deduplicate glob path+pattern (${doubleCalls} vs single ${singleCalls})`)
})



test('parts.js and turns.js preserve active session state on cold-unload agent/disposed and clean up archived sessions', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-parts-turns-')
  const { ctx } = minimalCtx()
  let tailPageCalls = 0
  ctx.sessionController.events = async ({ address }) => {
    tailPageCalls += 1
    return {
      records: [{
        event: {
          seq: 1,
          type: 'user/message',
          time: 1234,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `tail-${address.sessionId}` }] },
        },
      }],
      hasMore: false,
    }
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: seedState({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a-live', segments: [{ sessionId: 'a-old', endedAt: 1 }], createdAt: 1 },
      },
    }),
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    selfOf: id => (id === 'a-live' || id === 'a-old' ? 'a' : undefined),
    isBotSession: id => rt.chatOwners.has(id) || rt.groupOwners.has(id),
    chatOwners: new Map([['a-live', 'a']]),
    groupOwners: new Map(),
    pastOwners: new Map([['a-old', { botId: 'a' }]]),
    taskOwners: new Map(),
    teamTools: [],
    noteFailure() {},
    warn() {},
  }
  installParts(rt)
  installTurns(rt)
  t.after(() => ctx.dispose())

  // Populate `tails` in parts.js for both active and archived sessions.
  rt.chatTail('a-live')
  rt.chatTail('a-old')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(rt.chatTail('a-live')?.preview, 'tail-a-live')
  assert.equal(rt.chatTail('a-old')?.preview, 'tail-a-old')
  const pagesAfterFill = tailPageCalls

  // Populate live entries for active bot session (with pending) and two archived sessions.
  const activeEntry = rt.liveOf('a-live')
  activeEntry.pending = { kind: 'bot', exchangeId: 'ex-1' }
  const archivedCarry = rt.liveOf('a-old')
  archivedCarry.carry = { info: { exchangeId: 'ex-2' }, texts: ['kept'], joined: [], later: [], shown: 0 }
  rt.liveOf('a-dead-empty')

  // Emit agent/disposed for active session (idle cold-unload) -> MUST preserve BOTH tails and live entry!
  for (const fn of ctx.listeners.get('agent/disposed') ?? []) fn({ agent: { id: 'a-live' } })
  assert.equal(rt.chatTail('a-live')?.preview, 'tail-a-live', 'active bot session tail must survive cold-unload agent/disposed')
  assert.equal(tailPageCalls, pagesAfterFill, 'active bot session tail was not evicted')
  assert.equal(rt.live.has('a-live'), true, 'active bot session live entry must survive cold-unload agent/disposed')
  assert.equal(rt.live.get('a-live').pending.exchangeId, 'ex-1')

  // Emit agent/disposed for archived session with carry -> parts.js clears tail, while turns.js preserves carry!
  for (const fn of ctx.listeners.get('agent/disposed') ?? []) fn({ agent: { id: 'a-old' } })
  assert.equal(rt.chatTail('a-old'), undefined, 'archived session tail must be evicted on agent/disposed')
  assert.equal(rt.live.has('a-old'), true, 'forgetSessionTurn must keep live entry when carry is set')
  assert.equal(rt.live.get('a-old').carry.texts[0], 'kept')

  // Emit agent/disposed for empty archived session -> cleaned up!
  for (const fn of ctx.listeners.get('agent/disposed') ?? []) fn({ agent: { id: 'a-dead-empty' } })
  assert.equal(rt.live.has('a-dead-empty'), false, 'archived empty session live entry is cleaned on agent/disposed')
})

test('chat-index.js configures WAL + busy_timeout, unlinks WAL/SHM on corruption, and survives SQLITE_BUSY without unlinking DB', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-chatindex-')
  const ctx = fakeContext()
  const rt = {
    ctx,
    home,
    state: seedState(),
    readOnly: () => undefined,
    load: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    chatOf: id => id,
    partsOf: () => [],
    warn() {},
  }
  installChatIndex(rt)
  t.after(() => ctx.dispose())

  await rt.searchOwnChat('a', 'hello')
  const dbPath = join(home, 'chat-index.sqlite')
  const checkDb = new DatabaseSync(dbPath)
  try {
    const mode = checkDb.prepare('PRAGMA journal_mode').get()
    assert.equal(String(mode.journal_mode).toLowerCase(), 'wal')
  } finally {
    checkDb.close()
  }
  await ctx.dispose()

  // Corrupt the SQLite file along with stale -wal/-shm sidecars and verify rebuild removes them cleanly.
  writeFileSync(dbPath, 'not-a-valid-sqlite-database-header')
  writeFileSync(`${dbPath}-wal`, 'stale-wal-garbage')
  writeFileSync(`${dbPath}-shm`, 'stale-shm-garbage')
  const ctx2 = fakeContext()
  const rt2 = { ...rt, ctx: ctx2 }
  installChatIndex(rt2)
  t.after(() => ctx2.dispose())
  const res = await rt2.searchOwnChat('a', 'hello')
  assert.deepEqual(res.lines, [])
  const recovered = new DatabaseSync(dbPath)
  try {
    assert.ok(recovered.prepare('SELECT count(*) AS c FROM messages').get())
  } finally {
    recovered.close()
  }
  await ctx2.dispose()

  // SQLITE_BUSY must NEVER trigger unlink/rebuild: create a valid DB in rollback journal mode,
  // hold BEGIN EXCLUSIVE on a separate connection, and verify chat-index leaves the DB intact.
  const busyHome = tempDir(t, 'ds-bot-perf-chatindex-busy-')
  const busyDbPath = join(busyHome, 'chat-index.sqlite')
  const locker = new DatabaseSync(busyDbPath)
  t.after(() => { try { locker.close() } catch {} })
  locker.exec('CREATE TABLE sentinel (v TEXT); INSERT INTO sentinel VALUES (\'keep-me\');')
  locker.exec('BEGIN EXCLUSIVE')

  const ctx3 = fakeContext()
  const rt3 = { ...rt, ctx: ctx3, home: busyHome }
  installChatIndex(rt3)
  t.after(() => ctx3.dispose())
  const busyRes = await rt3.searchOwnChat('a', 'hello')
  assert.deepEqual(busyRes.lines, [])
  await ctx3.dispose()

  locker.exec('ROLLBACK')
  locker.close()
  const verifyDb = new DatabaseSync(busyDbPath)
  try {
    assert.equal(verifyDb.prepare('SELECT v FROM sentinel').get().v, 'keep-me', 'SQLITE_BUSY must never unlink or rebuild the database')
  } finally {
    verifyDb.close()
  }
})

test('handoffs.js persists long results in coordDb, clears whole cache on adopt, and prunes orphan result files', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-handoffs-')
  const ctx = fakeContext()
  const adoptListeners = new Set()
  const rt = {
    ctx,
    home,
    state: seedState({ revision: 2 }),
    readOnly: () => undefined,
    load: async () => {},
    onAdopted: fn => { adoptListeners.add(fn); return () => adoptListeners.delete(fn) },
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    save: async () => { rt.state.revision += 1 },
    warn() {},
  }
  installCoordDb(rt)
  installHandoffs(rt)
  t.after(() => ctx.dispose())

  // 1. closeWork writes long result text to handoff-results/ and records resultRef in coordDb.
  const longText = 'x'.repeat(25_000)
  const parent = rt.openWork('parent-retain', { from: 'a', to: 'a' })
  assert.ok(parent)
  const child = rt.openWork('w-retain', { from: 'a', to: 'b', parent: 'parent-retain' })
  assert.ok(child)
  rt.closeWork('w-retain', 'Writer', longText)
  const savedWork = rt.coordDb.getWork('w-retain')
  assert.ok(savedWork?.resultRef, 'long result file reference saved in coordDb')
  const retainedPath = join(home, 'handoff-results', savedWork.resultRef)
  assert.equal(existsSync(retainedPath), true, 'long result file written to disk')

  // 2. onAdopted clears in-memory `whole` cache; answerText still reads full text from disk.
  for (const fn of adoptListeners) fn()
  assert.equal(rt.answerText('parent-retain', '', 'Chief').includes(longText), true)

  // 3. Unreferenced orphan result files are pruned on startup sweep while referenced ones stay.
  const orphanPath = join(home, 'handoff-results', 'orphan-unused.txt')
  writeFileSync(orphanPath, 'stale orphan result')
  const deadline = Date.now() + 3000
  while (existsSync(orphanPath) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(existsSync(orphanPath), false, 'unreferenced orphan result file must be pruned')
  assert.equal(existsSync(retainedPath), true, 'referenced coordDb result file must be retained')
})

test('handoffs.js startup pruning cannot remove a retried result using stale references', { timeout: 10_000 }, async (t) => {
  const home = tempDir(t, 'ds-bot-perf-handoffs-retry-')
  const resultsDir = join(home, 'handoff-results')
  const firstPath = join(resultsDir, 'first-orphan.txt')
  const retriedPath = join(resultsDir, 'w-retry.txt')
  const lastPath = join(resultsDir, 'last-orphan.txt')
  mkdirSync(resultsDir, { recursive: true })
  for (const path of [firstPath, retriedPath, lastPath]) writeFileSync(path, 'left behind by crashed host')

  const ctx = fakeContext()
  const adoptListeners = new Set()
  const rt = {
    ctx,
    home,
    state: seedState(),
    readOnly: () => undefined,
    load: async () => {},
    onAdopted: fn => { adoptListeners.add(fn); return () => adoptListeners.delete(fn) },
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    warn() {},
  }
  installCoordDb(rt)
  installHandoffs(rt)
  t.after(() => ctx.dispose())
  assert.ok(rt.openWork('parent-retry', { from: 'a', to: 'a' }))
  assert.ok(rt.openWork('w-retry', { from: 'a', to: 'b', parent: 'parent-retry' }))

  const result = 'retried result '.repeat(2_000)
  const settled = Promise.withResolvers()
  const pruned = Promise.withResolvers()
  const afterDelete = (path) => {
    if (path === firstPath) {
      // An async prune yields here; a prune that keeps its snapshot current does not.
      queueMicrotask(() => {
        try {
          rt.closeWork('w-retry', 'Writer', result)
          settled.resolve()
        } catch (error) {
          settled.reject(error)
        }
      })
    }
    if (path === lastPath) pruned.resolve()
  }
  const { readdir, rm } = fsp
  const unlink = unlinkSync
  const scan = t.mock.method(fsp, 'readdir', (path, ...args) => path === resultsDir
    ? Promise.resolve(['first-orphan.txt', 'w-retry.txt', 'last-orphan.txt'])
    : readdir(path, ...args))
  const asyncDelete = t.mock.method(fsp, 'rm', async (path, ...args) => {
    await rm(path, ...args)
    afterDelete(path)
  })
  const syncDelete = t.mock.method(fs, 'unlinkSync', (path) => {
    unlink(path)
    afterDelete(path)
  })
  syncBuiltinESMExports()
  t.after(() => {
    scan.mock.restore()
    asyncDelete.mock.restore()
    syncDelete.mock.restore()
    syncBuiltinESMExports()
  })

  // Keep the event loop referenced while handoffs.js's unref'd startup prune timer fires
  // (Node 22's test timeout timer is unref'd, so awaiting unref-only work cancels the test).
  let guard
  try {
    await Promise.race([
      Promise.all([settled.promise, pruned.promise]),
      new Promise((_, reject) => {
        guard = setTimeout(() => reject(new Error('startup prune did not finish in time')), 5_000)
      }),
    ])
  } finally {
    clearTimeout(guard)
  }
  assert.equal(rt.coordDb.getWork('w-retry').resultRef, 'w-retry.txt')
  for (const fn of adoptListeners) fn()
  assert.ok(rt.answerText('parent-retry', '', 'Chief').includes(result), 'the committed result remains readable from disk')
})

test('handoffs.js startup orphan sweep preserves live unsaved results and finishes on load failure or without ctx.effect', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-handoffs-sweep-')
  const resultsDir = join(home, 'handoff-results')
  mkdirSync(resultsDir, { recursive: true })
  const stalePath = join(resultsDir, 'stale-crash.txt')
  writeFileSync(stalePath, 'left behind by crashed host', 'utf8')

  const ctx = fakeContext()
  const workSettledListeners = new Set()
  let releaseLoad
  const loadGate = new Promise(resolve => { releaseLoad = resolve })
  const rt = {
    ctx,
    home,
    state: seedState({ revision: 2 }),
    readOnly: () => undefined,
    load: () => loadGate,
    onWorkSettled: fn => { workSettledListeners.add(fn); return () => workSettledListeners.delete(fn) },
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    save: async () => {},
    warn() {},
  }
  installCoordDb(rt)
  installHandoffs(rt)
  t.after(() => ctx.dispose())

  // Write a live result file before startupSweep finishes (not yet referenced in coordDb).
  const longText = 'r'.repeat(25_000)
  const liveFile = rt.keepResultFile('w-live-pre-sweep', longText)
  assert.ok(liveFile, 'keepResultFile returns filename')
  const livePath = join(resultsDir, liveFile)
  assert.equal(existsSync(livePath), true, 'live result written before startup sweep')

  // An intermediate work-settled prune before the startup sweep finishes must NOT end
  // startup-sweep protection or delete live files written before or after that settled event.
  for (const fn of workSettledListeners) fn({ work: { workId: 'w-other' }, outcome: 'done', settledCalls: [] })
  await new Promise(resolve => setTimeout(resolve, 20))
  const liveFile2 = rt.keepResultFile('w-live-after-settled', longText)
  assert.ok(liveFile2, 'second keepResultFile returns filename')
  const livePath2 = join(resultsDir, liveFile2)
  assert.equal(existsSync(livePath), true, 'intermediate settled prune must not delete live file 1')
  assert.equal(existsSync(livePath2), true, 'live file 2 written before startup sweep finishes')

  // Release startup load so pruneOrphanResultFiles() runs now.
  releaseLoad()
  const sweepDeadline = Date.now() + 3000
  while (existsSync(stalePath) && Date.now() < sweepDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(stalePath), false, 'startup orphan sweep removes genuine prior-crash orphan')
  assert.equal(existsSync(livePath), true, 'startup orphan sweep must not delete live file 1 created before sweep finished')
  assert.equal(existsSync(livePath2), true, 'startup orphan sweep must not delete live file 2 created after intermediate settled prune')

  // Disposing the host while a settled-work prune is in flight must NEVER delete live result files on disk.
  const liveFile3 = rt.keepResultFile('w-live-before-dispose', longText)
  const livePath3 = join(resultsDir, liveFile3)
  for (const fn of workSettledListeners) fn({ work: { workId: 'w-dispose-race' }, outcome: 'done', settledCalls: [] })
  await ctx.dispose()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(livePath3), true, 'in-flight pruneOrphanResultFiles after ctx.dispose() must not unlink live result files')

  // Legacy migration regression: a result file referenced via `work.meta.legacyResults[*].file`
  // must survive startup orphan pruning and remain readable via `answerText()`.
  const legacyHome = tempDir(t, 'ds-bot-perf-handoffs-legacy-')
  const legacyResultsDir = join(legacyHome, 'handoff-results')
  mkdirSync(legacyResultsDir, { recursive: true })
  const legacyBody = 'L'.repeat(5_000)
  const legacyFile = 'w-legacy-child.txt'
  const legacyFilePath = join(legacyResultsDir, legacyFile)
  const legacyStalePath = join(legacyResultsDir, 'w-legacy-orphan.txt')
  writeFileSync(legacyFilePath, legacyBody)
  writeFileSync(legacyStalePath, 'orphan')
  const legacyCtx = fakeContext()
  const legacyRt = {
    ctx: legacyCtx,
    home: legacyHome,
    state: seedState({
      revision: 3,
      bots: {
        b1: { id: 'b1', name: 'Chief', sessionId: 'dm-b1', createdAt: 1 },
        b2: { id: 'b2', name: 'Writer', sessionId: 'dm-b2', createdAt: 2 },
      },
    }),
    readOnly: () => undefined,
    load: async () => {},
    botOf: id => legacyRt.state.bots[id],
    chatOf: id => legacyRt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    save: async () => {},
    warn() {},
  }
  installCoordDb(legacyRt)
  legacyRt.coordDb.importLegacyState({
    state: {
      bots: legacyRt.state.bots,
      works: {
        'w-legacy-parent': {
          from: 'b1',
          to: 'b2',
          state: 'open',
          open: [],
          results: [{ id: 'w-legacy-child', name: 'Tester', text: legacyBody.slice(0, 2000), file: legacyFile, length: legacyBody.length }],
          at: 1000,
        },
      },
    },
  })
  installHandoffs(legacyRt)
  t.after(() => legacyCtx.dispose())
  const legacyDeadline = Date.now() + 3000
  while (existsSync(legacyStalePath) && Date.now() < legacyDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(legacyStalePath), false, 'startup sweep still prunes unreferenced orphan file')
  assert.equal(existsSync(legacyFilePath), true, 'startup sweep must preserve file referenced by work.meta.legacyResults')
  const legacyAnswer = legacyRt.answerText('handoff:w-legacy-parent', 'done', 'Writer')
  assert.ok(legacyAnswer.includes(legacyBody), 'answerText restores full body from preserved legacyResults file')

  // Fail-closed DB read error path: if coordDb.listWorks() throws during prune, no unhandled
  // rejection is emitted and result files on disk are preserved untouched.
  const errHome = tempDir(t, 'ds-bot-perf-handoffs-dberr-')
  const errResultsDir = join(errHome, 'handoff-results')
  mkdirSync(errResultsDir, { recursive: true })
  const errProtectedPath = join(errResultsDir, 'w-db-err-keep.txt')
  writeFileSync(errProtectedPath, 'must stay on db error')
  const errCtx = fakeContext()
  const errSettled = new Set()
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const errRt = {
    ctx: errCtx,
    home: errHome,
    state: seedState({ revision: 4 }),
    readOnly: () => undefined,
    load: async () => {},
    onWorkSettled: fn => { errSettled.add(fn); return () => errSettled.delete(fn) },
    botOf: id => errRt.state.bots[id],
    chatOf: id => errRt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    save: async () => {},
    warn() {},
    hasExistingCoordDb: () => true,
    existingCoordDb: () => ({
      isClosed: () => false,
      listWorks: () => { throw new Error('simulated SQLITE_CORRUPT') },
      listCalls: () => [],
    }),
  }
  installHandoffs(errRt)
  t.after(() => errCtx.dispose())
  for (const fn of errSettled) fn({ work: { workId: 'w-err' }, outcome: 'done', settledCalls: [] })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(unhandled.length, 0, 'DB error during prune must never emit unhandledRejection')
  assert.equal(existsSync(errProtectedPath), true, 'DB error during prune must fail closed and preserve files')

  // Startup failure path: if rt.load() rejects before pruneOrphanResultFiles(), the startup
  // chain still settles cleanly without unhandled rejection.
  const failHome = tempDir(t, 'ds-bot-perf-handoffs-loadfail-')
  const failCtx = fakeContext()
  const warns = []
  const failRt = {
    ctx: failCtx,
    home: failHome,
    state: seedState({ revision: 1 }),
    readOnly: () => undefined,
    load: async () => { throw new Error('boom load') },
    botOf: id => failRt.state.bots[id],
    chatOf: id => failRt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    save: async () => {},
    warn: (...args) => warns.push(args.join(' ')),
  }
  installCoordDb(failRt)
  installHandoffs(failRt)
  t.after(() => failCtx.dispose())
  const warnDeadline = Date.now() + 2000
  while (warns.length === 0 && Date.now() < warnDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(warns.length, 1, 'failed startup load is warned and finished cleanly')

  // Narrow runtime without ctx.effect initializes without throwing or leaking startup tracking.
  const narrowHome = tempDir(t, 'ds-bot-perf-handoffs-narrow-')
  const narrowRt = {
    home: narrowHome,
    state: seedState({ revision: 1 }),
    readOnly: () => undefined,
    botOf: id => narrowRt.state.bots[id],
    chatOf: id => narrowRt.state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    save: async () => {},
    warn() {},
  }
  installHandoffs(narrowRt)
  const narrowFile = narrowRt.keepResultFile('w-narrow', longText)
  assert.ok(narrowFile && existsSync(join(narrowHome, 'handoff-results', narrowFile)))
})

test('ledger.js bounds LRU, handles prepend rename TOCTOU, broken UTF-8 byte boundaries, torn recovery, and write-failure rollback', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-ledger-')
  let readOnly
  const writerCtx = fakeContext()
  const writerRt = { ctx: writerCtx, home, readOnly: () => undefined, warn() {} }
  installLedger(writerRt)
  t.after(() => writerCtx.dispose())

  // Write 40 distinct books and flush -> settled writes trigger LRU eviction down to 32.
  for (let i = 0; i < 40; i += 1) {
    writerRt.ledger.append(`group-r${i}`, { seq: 1, text: `book ${i}` })
  }
  await writerRt.ledger.flush()
  assert.equal(writerRt.ledger.cachedBooks() <= 32, true, `expected <= 32 cached books, got ${writerRt.ledger.cachedBooks()}`)

  // O(1) firstSeq, lastSeq, nextAnchor.
  writerRt.ledger.append('group-idx', { seq: 10, text: 'ten' })
  writerRt.ledger.append('group-idx', { event: 'anchor', id: 'anc-1', from: 10 })
  writerRt.ledger.append('group-idx', { seq: 11, text: 'eleven' })
  writerRt.ledger.append('group-idx', { event: 'anchor', id: 'anc-2', from: 12 })
  writerRt.ledger.append('group-idx', { seq: 12, text: 'twelve' })
  await writerRt.ledger.flush('group-idx')
  assert.equal(writerRt.ledger.firstSeq('group-idx'), 10)
  assert.equal(writerRt.ledger.lastSeq('group-idx'), 12)
  assert.equal(writerRt.ledger.nextAnchor('group-idx', 10, 'anc-1'), 12)
  assert.equal(writerRt.ledger.nextAnchor('group-idx', 12, 'anc-2'), undefined)

  // Read-only host reads incremental append on same inode, and falls back to full read on prepend rename.
  const readerCtx = fakeContext()
  const readerRt = { ctx: readerCtx, home, readOnly: () => readOnly, warn() {} }
  readOnly = 'another host'
  installLedger(readerRt)
  t.after(() => readerCtx.dispose())

  assert.deepEqual(readerRt.ledger.records('group-idx').map(r => r.seq).filter(Boolean), [10, 11, 12])
  writerRt.ledger.append('group-idx', { seq: 13, text: 'thirteen' })
  await writerRt.ledger.flush('group-idx')
  assert.deepEqual(readerRt.ledger.records('group-idx').map(r => r.seq).filter(Boolean), [10, 11, 12, 13])

  // Prepend rewrites via rename (new inode): reader detects inode change and falls back to full read.
  writerRt.ledger.prepend('group-idx', [{ seq: 5, text: 'five' }])
  await writerRt.ledger.flush('group-idx')
  assert.deepEqual(readerRt.ledger.records('group-idx').map(r => r.seq).filter(Boolean), [5, 10, 11, 12, 13])

  // Broken non-UTF-8 bytes in file: raw byte length `buf.length` MUST be tracked (not inflated U+FFFD length),
  // so subsequent incremental tail reads start at the exact byte offset without cutting the next JSON line!
  const utf8Path = join(home, 'ledger', 'group-badutf8.jsonl')
  writeFileSync(utf8Path, Buffer.concat([
    Buffer.from([0x80, 0x81, 0xff, 0x0a]),
    Buffer.from('{"seq":1,"text":"first"}\n', 'utf8'),
  ]))
  assert.deepEqual(readerRt.ledger.records('group-badutf8').map(r => r.seq), [1])
  appendFileSync(utf8Path, '{"seq":2,"text":"second"}\n', 'utf8')
  assert.deepEqual(readerRt.ledger.records('group-badutf8').map(r => r.seq), [1, 2], 'incremental tail must not drift after invalid UTF-8 bytes')

  // Torn file recovery: file ends mid-line without '\n' -> reader marks torn=true ->
  // once writer completes the line, reader MUST NOT return stale cached records even if size matches or grows.
  const tornPath = join(home, 'ledger', 'group-torn.jsonl')
  writeFileSync(tornPath, '{"seq":1,"text":"ok"}\n{"seq":2,"text":"par')
  assert.deepEqual(readerRt.ledger.records('group-torn').map(r => r.seq), [1])
  // Overwrite in-place with same byte count or append completion -> torn entry re-reads whole file!
  appendFileSync(tornPath, 'tial-done"}\n', 'utf8')
  assert.deepEqual(readerRt.ledger.records('group-torn').map(r => r.seq), [1, 2], 'torn read-only cache entry must re-read whole file to recover completed line')

  // Write failure rollback: make target path a directory so appendFile fails with EISDIR.
  const failPath = join(home, 'ledger', 'group-fail.jsonl')
  mkdirSync(failPath, { recursive: true })
  writerRt.ledger.append('group-fail', { seq: 1, text: 'cannot land' })
  await writerRt.ledger.flush('group-fail')
  assert.deepEqual(writerRt.ledger.records('group-fail'), [], 'failed append must roll back record from memory')
  assert.equal(writerRt.ledger.open('group-fail').size, -1, 'failed append must reset entry.size to -1')
})

test('delivery.js pairIndex WeakMap advances incrementally and resets cleanly on ledger rollback/reload', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-delivery-')
  const { ctx } = minimalCtx()
  const rt = {
    ctx,
    home,
    state: seedState(),
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    hideBotUnusedTools() {},
    warn() {},
  }
  installLedger(rt)
  installDelivery(rt)
  t.after(() => ctx.dispose())

  const book = 'pair-a-b'
  // 1. Append first message + delivered mark.
  rt.ledger.append(book, { id: 'm1', from: 'a', to: 'b', role: 'reply', replyTo: 'req-1', text: 'first reply' })
  rt.ledger.append(book, { event: 'delivered', id: 'm1' })
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-1'), true)
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-2'), false)

  // 2. Append second message + delivered mark -> WeakMap index advances incrementally.
  rt.ledger.append(book, { id: 'm2', from: 'a', to: 'b', role: 'reply', replyTo: 'req-2', text: 'second reply' })
  rt.ledger.append(book, { event: 'delivered', id: 'm2' })
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-2'), true)
  assert.equal(rt.exchangesOf('a', 'b').length, 2)

  // 3. Simulate ledger rollback / reload replacing records array (dropping m2) -> pairIndex resets cleanly!
  await rt.ledger.flush(book)
  const entry = rt.ledger.open(book)
  entry.records = entry.records.slice(0, 2)
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-1'), true)
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-2'), false, 'pairIndex WeakMap must reset when records array is replaced')
  assert.equal(rt.exchangesOf('a', 'b').length, 1)
})

test('groups.js read_group_chat opens ledger once outside loop and dropRoomStepEcho clears held step lines', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-groups-')
  const { ctx } = minimalCtx()
  const room = {
    id: 'r1',
    name: 'Ops',
    members: ['a', 'b'],
    admin: 'a',
    mode: 'everyone',
    seq: 21,
    sessions: { a: 'ga', b: 'gb' },
    log: [{ seq: 21, who: 'Chief', botId: 'a', text: 'latest message' }],
  }
  const rt = {
    ctx,
    home,
    state: seedState({ rooms: { r1: room } }),
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    findRooms: ref => (ref === 'r1' || ref === 'Ops' ? [room] : []),
    pickRoom: ref => (ref === 'r1' || ref === 'Ops' ? { room } : { error: 'Unknown group' }),
    chatOf: id => id,
    sessionOfRoom: r => r.sessionId ?? r.id,
    selfOf: id => (id === 'ga' ? 'a' : id === 'gb' ? 'b' : id),
    isBotSession: id => ['a', 'b', 'ga', 'gb'].includes(id),
    isMain: id => id === 'a',
    isAdminOf: (r, id) => r.admin === id,
    chatOwners: new Map([['a', 'a'], ['b', 'b']]),
    groupOwners: new Map([['ga', { botId: 'a', roomId: 'r1' }], ['gb', { botId: 'b', roomId: 'r1' }]]),
    pastOwners: new Map(),
    live: new Map([['ga', { turn: 1 }]]),
    roomProgress: new Map(),
    teamTools: [],
    warn() {},
  }
  installLedger(rt)
  installGroups(rt)
  t.after(() => ctx.dispose())

  // Populate 20 earlier non-member/event records (seq 2..20) + 1 member record at seq 1 in group ledger.
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'Chief', botId: 'a', text: 'earliest real line' })
  for (let seq = 2; seq <= 20; seq += 1) {
    rt.ledger.append(book, { seq, kind: 'working', who: 'Chief', botId: 'a', text: `step ${seq}` })
  }
  await rt.ledger.flush(book)

  // Spy on rt.ledger.open and rt.ledger.record: read_group_chat opens book ONCE outside loop (0 record() calls).
  let openCalls = 0
  let recordCalls = 0
  const origOpen = rt.ledger.open
  const origRecord = rt.ledger.record
  rt.ledger.open = (name) => { openCalls += 1; return origOpen(name) }
  rt.ledger.record = (name, seq) => { recordCalls += 1; return origRecord(name, seq) }
  const readTool = rt.teamTools.find(tool => tool.name === 'read_group_chat')
  const out = await readTool.execute({ group: 'Ops' }, { agent: { id: 'ga' } })
  assert.match(String(out), /before_seq: 21/, 'read_group_chat detects earlier member line at seq 1')
  assert.equal(openCalls, 1, `read_group_chat must open ledger exactly once outside loop, got ${openCalls}`)
  assert.equal(recordCalls, 0, `read_group_chat must not call ledger.record() in a loop, got ${recordCalls}`)

  // dropRoomStepEcho clears buffered step lines so a suppressed/cut turn never leaks lines into next turn.
  const info = { role: 'room', roomId: 'r1', exchangeId: 'ex-1' }
  // First step flushes immediately (first === true); second step within ROOM_STEP_GAP_MS is buffered in entry.lines!
  await rt.roomStepText('ga', info, 'first step line', true).catch(() => {})
  await rt.roomStepText('ga', info, 'buffered stale step line', false)
  rt.dropRoomStepEcho('ga')
  assert.equal(rt.takeRoomSteps('ga'), '', 'dropRoomStepEcho must clear held step lines')
})

test('mobile.js bounds string-only avatarRef cache with dispose cleanup and caches null previews without re-shrinking', async () => {
  clearAvatarRefCache()
  const img = `data:image/png;base64,${'A'.repeat(1024)}`
  const first = avatarRef(img)
  const second = avatarRef(img)
  assert.equal(first, second)
  assert.equal(first.length, 16)
  // Non-string Buffer input works without crashing or polluting string cache.
  const bufRef = avatarRef(Buffer.from('raw-avatar-bytes'))
  assert.equal(bufRef.length, 16)
  // Fill past 64-entry LRU cap cleanly.
  for (let i = 0; i < 80; i += 1) {
    assert.equal(avatarRef(`data:image/png;base64,img-${i}`).length, 16)
  }
  assert.equal(avatarRef(img), first)

  // Real mobileEndpoint('image', { preview: true }) test:
  // Call 1 returns a small PNG (< 100KB) -> previewImage returns null -> cached as null in `previews`.
  // Call 2 returns a large (> 100KB) valid shrinkable PNG for the SAME attachmentId ->
  // because `previews.has(key)` is true with null, mobile.js MUST skip previewImage and return the original PNG!
  const largePng = makeLargePng(800, 800)
  assert.equal(largePng.length > 100_000, true, 'fixture PNG exceeds PREVIEW_MIN_BYTES')
  let readCount = 0
  const attachments = {
    readImage: async () => {
      readCount += 1
      return { data: readCount === 1 ? Buffer.from('tiny-unshrinkable') : largePng }
    },
  }
  const { ctx } = minimalCtx({ attachments })
  ctx.sessionController.events = async () => ({
    records: [{
      event: {
        seq: 1,
        type: 'user/message',
        data: {
          content: [{
            type: 'image',
            attachment: { attachmentId: 'att-null-cache', mediaType: 'image/png', width: 800, height: 800 },
          }],
        },
      },
    }],
    hasMore: false,
  })
  const rt = {
    ctx,
    state: seedState(),
    chatOwners: new Map([['a', 'a']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    sessionOfRoom: r => r.id,
    partsOf: () => [{ sessionId: 'a' }],
    onApproval: () => () => {},
    warn() {},
  }
  installMedia(rt)

  const res1 = await rt.mediaEndpoint('image', { sessionId: 'a', attachmentId: 'att-null-cache', preview: true })
  assert.equal(res1.mime, 'image/png')
  assert.equal(res1.preview, undefined)

  const res2 = await rt.mediaEndpoint('image', { sessionId: 'a', attachmentId: 'att-null-cache', preview: true })
  assert.equal(res2.mime, 'image/png', 'cached null preview must skip previewImage instead of converting to image/jpeg')
  assert.equal(res2.preview, undefined)

  // Plugin dispose invokes clearAvatarRefCache cleanly.
  await ctx.dispose()
})

test('approvals.js removes abort listeners on normal settle and cleans up pending/listeners on dispose', async () => {
  const ctx = fakeContext()
  const rt = {
    ctx,
    groupOwners: new Map([['gb', { botId: 'b', roomId: 'r1' }]]),
    chatOwners: new Map([['a', 'a']]),
    botOf: () => undefined,
    roomOf: () => undefined,
    warn() {},
  }
  installApprovals(rt)

  let added = 0
  let removed = 0
  const signal = {
    aborted: false,
    addEventListener(type, fn) { if (type === 'abort' && typeof fn === 'function') added += 1 },
    removeEventListener(type, fn) { if (type === 'abort' && typeof fn === 'function') removed += 1 },
  }
  const [onApprovalReq] = ctx.listeners.get('approval/request')
  const pendingPromise = onApprovalReq({ agent: { id: 'gb' }, toolName: 'bash', reason: 'test', signal }, () => Promise.resolve('allowed-once'))
  assert.equal(added, 1)
  const open = rt.approvalsView()
  assert.equal(open.length, 1)
  rt.answerApproval(open[0].id, 'allow')
  assert.equal(await pendingPromise, 'allowed-once')
  assert.equal(removed, 1, 'abort listener must be removed after normal approval settle')

  let listenerCalls = 0
  rt.onApproval(() => { listenerCalls += 1 })
  const pending2 = onApprovalReq({ agent: { id: 'gb' }, toolName: 'bash', reason: 'test2' }, () => Promise.resolve('allowed-once'))
  await ctx.dispose()
  assert.equal(await pending2, 'cancelled')
  assert.equal(rt.approvalsView().length, 0)
  const callsAfterDispose = listenerCalls
  onApprovalReq({ agent: { id: 'gb' }, toolName: 'bash', reason: 'after' }, () => Promise.resolve('allowed-once'))
  assert.equal(listenerCalls, callsAfterDispose, 'approvalListeners cleared on dispose')
})

test('tasks.js caps task.notes to last 50 entries', async () => {
  const state = seedState({
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], admin: 'a', sessions: { a: 'ga', b: 'gb' }, tasks: {} } },
  })
  const rt = {
    state,
    teamTools: [],
    load: async () => {},
    save: async () => {},
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    selfOf: id => (id === 'gb' ? 'b' : 'a'),
    isMain: id => id === 'a',
    isAdminOf: (room, id) => room.admin === id,
    groupOwners: new Map([['ga', { botId: 'a', roomId: 'r1' }], ['gb', { botId: 'b', roomId: 'r1' }]]),
  }
  installTasks(rt)
  const tool = rt.teamTools.find(d => d.name === 'group_task')
  await tool.execute({ action: 'open', goal: 'Long task' }, { agent: { id: 'gb' } })
  const taskId = Object.keys(state.rooms.r1.tasks)[0]
  for (let i = 0; i < 65; i += 1) rt.taskNote('r1', taskId, `note ${i}`)
  const notes = state.rooms.r1.tasks[taskId].notes
  assert.equal(notes.length, 50)
  assert.equal(notes[0].text, 'note 15')
  assert.equal(notes.at(-1).text, 'note 64')
})

test('requests.js, permissions.js, models.js, and roster.js clean up state maps on deleteBot and deleteRoom', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-lifecycle-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedState({
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b'],
        admin: 'a',
        mode: 'admin',
        sessionId: 'r1-p2',
        parts: [{ sessionId: 'r1', endedAt: 10 }],
        sessions: { a: 'ga', b: 'gb' },
      },
    },
    questions: { 'r1-p2': { id: 'q1' }, r1: { id: 'q0' }, b: { id: 'qb' } },
    views: { 'r1-p2': { id: 'v1' }, r1: { id: 'v0' }, b: { id: 'vb' } },
    closedCards: { 'r1-p2': { c1: 'dismissed' }, r1: { c0: 'replied' }, b: { cb: 'replied' } },
    exchangeTurns: { 'r1-p2': [1], r1: [2], b: [3] },
    requests: {
      'b\u0000chat\u0000req-1': { fingerprint: 'f1', outcome: 'delivered', receipt: 'ok', at: 1 },
      'a\u0000chat\u0000req-2': { fingerprint: 'f2', outcome: 'delivered', receipt: 'ok', at: 1 },
    },
    sessionModelSelections: {
      'r1-p2': { requested: { provider: 'p', model: 'm' }, resolved: { provider: 'p', model: 'm' } },
      b: { requested: { provider: 'p', model: 'm' }, resolved: { provider: 'p', model: 'm' } },
      a: { requested: { provider: 'p', model: 'm' }, resolved: { provider: 'p', model: 'm' } },
    },
  })))
  const { ctx } = minimalCtx()
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  await rt.load()

  rt.liveOf('r1-p2')
  assert.equal(rt.live.has('r1-p2'), true)
  await rt.deleteRoom('r1')
  assert.equal(rt.state.questions['r1-p2'], undefined)
  assert.equal(rt.state.questions.r1, undefined)
  assert.equal(rt.state.views['r1-p2'], undefined)
  assert.equal(rt.state.closedCards['r1-p2'], undefined)
  assert.equal(rt.state.closedCards.r1, undefined)
  assert.equal(rt.state.exchangeTurns['r1-p2'], undefined)
  assert.equal(rt.state.sessionModelSelections['r1-p2'], undefined)
  assert.equal(rt.live.has('r1-p2'), false)

  await rt.deleteBot('b')
  assert.equal(rt.state.requests['b\u0000chat\u0000req-1'], undefined, 'deleted bot requests pruned')
  assert.ok(rt.state.requests['a\u0000chat\u0000req-2'], 'surviving bot requests preserved')
  assert.equal(rt.state.sessionModelSelections.b, undefined, 'deleted bot sessionModelSelections pruned')
  assert.ok(rt.state.sessionModelSelections.a, 'surviving bot sessionModelSelections preserved')
})


test('models.js clears in-memory sessionSelections on agent/disposed and truly evicts expired reasoningCache entries', async (t) => {
  let infoCalls = 0
  let selectCalls = 0
  const ctx = fakeContext({
    services: {
      llm: {
        listProviders: () => [{ id: 'p', name: 'P' }],
        listModels: async () => [{ id: 'm1', name: 'M1', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => { infoCalls += 1; return { reasoning: { efforts: [{ id: 'high', name: 'High' }] } } },
      },
    },
  })
  ctx.sessionController = {
    selectModel: async ({ provider, model }) => {
      selectCalls += 1
      return { selected: { provider, model } }
    },
  }
  const rt = {
    ctx,
    state: seedState(),
    save: async () => {},
    warn() {},
  }
  installModels(rt)
  t.after(() => ctx.dispose())

  // First selectRoomSession calls selectModel and caches in sessionSelections; second skips it.
  await rt.selectRoomSession('s1')
  assert.equal(selectCalls, 1)
  await rt.selectRoomSession('s1')
  assert.equal(selectCalls, 1, 'in-memory sessionSelections suppresses duplicate selectModel')

  // agent/disposed clears in-memory sessionSelections while keeping durable state.sessionModelSelections.
  for (const fn of ctx.listeners.get('agent/disposed') ?? []) fn({ agent: { id: 's1' } })
  assert.ok(rt.state.sessionModelSelections.s1, 'durable selection kept across agent/disposed')
  await rt.selectRoomSession('s1')
  assert.equal(selectCalls, 2, 'agent/disposed actually cleared in-memory sessionSelections so selectModel runs again')

  rt.forgetSessionModel('s1')
  assert.equal(rt.state.sessionModelSelections.s1, undefined)

  // Verify expired reasoningCache entry is ACTUALLY evicted during sweep:
  // insert p/m1 at t=10_000, sweep via p/m2 at t=25_000, then rewind Date.now to 15_000 (within
  // p/m1's original TTL!). If p/m1 was truly deleted from the Map, resolveModelInfo MUST run again!
  let fakeNow = 10_000
  const origNow = Date.now
  Date.now = () => fakeNow
  t.after(() => { Date.now = origNow })

  await rt.reasoningOf('p/m1')
  await rt.reasoningOf('p/m1')
  assert.equal(infoCalls, 1)

  fakeNow = 25_000
  await rt.reasoningOf('p/m2')
  assert.equal(infoCalls, 2)

  fakeNow = 15_000
  await rt.reasoningOf('p/m1')
  assert.equal(infoCalls, 3, 'p/m1 must have been physically evicted from reasoningCache during p/m2 sweep')
})

test('permissions.js forgetBotPermissions clears populated per-bot request state and requests.js prunes bot requests', async () => {
  const presets = new Map()
  let failResolve = false
  const ctx = fakeContext({
    services: {
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'strict', options: [{ value: 'strict' }, { value: 'standard' }, { value: 'wide' }] }),
        resolve: name => name,
        set: (session, name) => { presets.set(session.id, name) },
      },
    },
  })
  const state = seedState()
  const rt = {
    ctx,
    state,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    readOnly: () => undefined,
    chatOf: id => id,
    groupSessionsOf: () => [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    roomOf: () => undefined,
    resolveAgent: async (sessionId) => {
      if (failResolve) throw new Error('agent offline')
      return { id: sessionId, session: { id: sessionId } }
    },
    save: async () => {},
    warn() {},
  }
  installPermissions(rt)
  installRequests(rt)

  // Populate a real tracked permission request for bot 'b' (request.applied = 'standard').
  const botB = state.bots.b
  botB.permission = 'strict'
  await rt.setPermission(botB, 'standard')
  assert.equal(botB.permission, 'standard')
  assert.equal(presets.get('b'), 'standard')

  // Simulate state reset / bot re-creation with permission 'wide', then clear tracked request via forgetBotPermissions('b').
  botB.permission = 'wide'
  rt.forgetBotPermissions('b')

  // A failing setPermission now initializes a fresh request from botB.permission ('wide'), rolling back to 'wide'
  // (NOT stale 'standard' from the forgotten request!).
  failResolve = true
  await assert.rejects(() => rt.setPermission(botB, 'strict'), /agent offline/)
  assert.equal(botB.permission, 'wide', 'forgetBotPermissions cleared stale request.applied so rollback uses current permission')

  // requests.js forgetBotRequests removes deleted bot entries while preserving others.
  const reqA = rt.requestIdentity({ caller: 'a', context: 'chat', name: 'k1', payload: { x: 1 } })
  const reqB = rt.requestIdentity({ caller: 'b', context: 'chat', name: 'k1', payload: { x: 1 } })
  await rt.admitRequest(reqA, async () => 'rA')
  await rt.admitRequest(reqB, async () => 'rB')
  rt.forgetBotRequests('b')
  assert.ok(rt.state.requests[reqA.key])
  assert.equal(rt.state.requests[reqB.key], undefined)
})


test('ledger.js mergeRecords releases writing pin for LRU eviction and concurrent drop does not leak totalBytes', async (t) => {
  const home = tempDir(t, 'ds-bot-perf-ledger-merge-')
  const ctx = fakeContext()
  const rt = { ctx, home, readOnly: () => undefined, warn() {} }
  installLedger(rt)
  t.after(() => ctx.dispose())

  // 1. Migrate 40 books via mergeRecords(): writing/lastWrite must clear in finally() so LRU stays <= 32.
  for (let i = 0; i < 40; i += 1) {
    const ok = await rt.ledger.mergeRecords(`pair-m${i}`, [{ id: `r${i}`, seq: 1, text: 'migrated' }])
    assert.equal(ok, true)
  }
  await rt.ledger.flush()
  assert.ok(rt.ledger.cachedBooks() <= 32, `migrated books must be evicted to <= 32, got ${rt.ledger.cachedBooks()}`)

  // 2. Drop all remaining books and verify queued append/prepend raced with drop() leaves cachedBytes === 0.
  for (let i = 0; i < 40; i += 1) rt.ledger.drop(`pair-m${i}`)
  await rt.ledger.flush()
  assert.equal(rt.ledger.cachedBooks(), 0)
  assert.equal(rt.ledger.cachedBytes(), 0)

  rt.ledger.append('pair-race', { id: 'a1', seq: 2, text: 'hello world' })
  rt.ledger.prepend('pair-race', [{ id: 'a0', seq: 1, text: 'earlier record' }])
  rt.ledger.drop('pair-race')
  await rt.ledger.flush()
  assert.equal(rt.ledger.cachedBooks(), 0)
  assert.equal(rt.ledger.cachedBytes(), 0, 'queued append/prepend after drop must not leak totalBytes')
})


