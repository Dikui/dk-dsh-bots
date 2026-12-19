import { ENGINES } from '../src/host/local-agents/engines.js'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { createSession } from '../src/host/browser/session.js'
import { runIsolatedScript } from '../src/host/browser/script-runner.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { lineSplitter } from '../src/host/local-agents/lines.js'
import { terminateChild } from '../src/host/local-agents/discover.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { shrink } from '../src/host/preview-worker.js'
import { previewImage } from '../src/host/preview.js'
import { createCatalogManager, hasExecutable } from '../src/host/plugins/catalog.js'
import { defaultRegistryUrl } from '../src/host/plugins/registry-url.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { PNG } from 'pngjs'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (fn, tries = 80) => {
  for (let i = 0; i < tries; i += 1) {
    const val = await fn()
    if (val !== undefined && val !== false) return val
    await delay(25)
  }
  return undefined
}

// ============================================================================
// 1. Browser Subsystem
// ============================================================================

test('browser mount reclaims idle standalone sessions, pauses during hold, and enforces LRU maxSessions', async () => {
  const closed = []
  let activeHold = null
  const registered = new Map()
  const ctx = {
    effect: () => () => {},
    tools: {
      register: (def) => {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
  }
  const openSession = async ({ botId }) => ({
    botId,
    frame: async () => ({ image: 'img', url: `https://${botId}.test`, title: botId }),
    close: async () => { closed.push(botId) },
  })
  const api = {}
  mountBrowserPlugin(ctx, {
    toolDefs: [{
      name: 'browser_ping',
      description: 'ping',
      parameters: {},
      needsBrowser: true,
      execute: async (_args, { session }) => `ok:${session.botId}`,
    }],
    defineTool: spec => spec,
    keyOf: exec => exec.agent.id,
    profileRoot: tmpdir(),
    idleTimeoutMs: 60,
    maxSessions: 2,
    getHold: botId => (activeHold === botId ? { reason: 'login' } : null),
    openSession,
    api,
  })
  try {
    const ping = registered.get('browser_ping')
    // Hold prevents idle reclamation on bot-1.
    activeHold = 'bot-1'
    assert.equal(await ping.execute({}, { agent: { id: 'bot-1' } }), 'ok:bot-1')
    await delay(100)
    assert.deepEqual(closed, [], 'held session must not be reclaimed while idle')

    // Opening bot-2 and bot-3 exceeds maxSessions=2: bot-1 is held so bot-2 (LRU idle) is evicted.
    assert.equal(await ping.execute({}, { agent: { id: 'bot-2' } }), 'ok:bot-2')
    assert.equal(await ping.execute({}, { agent: { id: 'bot-3' } }), 'ok:bot-3')
    assert.deepEqual(closed, ['bot-2'], 'LRU cap evicts idle unheld session')

    // Release hold on bot-1 and verify idle timeout reclaims both remaining standalone sessions.
    activeHold = null
    await delay(130)
    assert.ok(closed.includes('bot-1'), 'bot-1 reclaimed after hold released')
    assert.ok(closed.includes('bot-3'), 'bot-3 reclaimed after idle timeout')
  } finally {
    await api.dispose()
  }
})

test('browser mount respects session.hold when standalone caller omits getHold', async () => {
  const closed = []
  const openedByBot = new Map()
  const registered = new Map()
  const ctx = {
    effect: () => () => {},
    tools: {
      register: (def) => {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
  }
  const openSession = async ({ botId }) => {
    const session = {
      botId,
      hold: null,
      close: async () => { closed.push(botId) },
    }
    openedByBot.set(botId, session)
    return session
  }
  const api = {}
  mountBrowserPlugin(ctx, {
    toolDefs: [{
      name: 'browser_ping',
      description: 'ping',
      parameters: {},
      needsBrowser: true,
      execute: async (_args, { session }) => `ok:${session.botId}`,
    }],
    defineTool: spec => spec,
    keyOf: exec => exec.agent.id,
    profileRoot: tmpdir(),
    idleTimeoutMs: 60,
    maxSessions: 1,
    openSession,
    api,
  })
  try {
    const ping = registered.get('browser_ping')
    await ping.execute({}, { agent: { id: 'bot-1' } })
    openedByBot.get('bot-1').hold = { reason: 'login' }
    await delay(100)
    assert.deepEqual(closed, [], 'standalone session with session.hold must not be evicted on idle')
    await ping.execute({}, { agent: { id: 'bot-2' } })
    assert.deepEqual(closed, [], 'standalone session with session.hold must not be evicted by maxSessions')
    openedByBot.get('bot-1').hold = null
    await delay(130)
    assert.ok(closed.includes('bot-1'), 'standalone session reclaimed once session.hold clears')
  } finally {
    await api.dispose()
  }
})

test('browser createSession.close removes context and browser event listeners', async () => {
  const browser = new EventEmitter()
  browser.close = async () => {}
  const context = new EventEmitter()
  context.pages = () => []
  context.cookies = async () => []
  context.close = async () => {}
  const page = new EventEmitter()
  page.isClosed = () => false
  page.url = () => 'about:blank'

  const session = createSession({ context, browser, page, botId: 'b1' })
  assert.equal(context.listenerCount('close'), 1)
  assert.equal(context.listenerCount('page'), 1)
  assert.equal(browser.listenerCount('disconnected'), 1)
  await session.close()
  assert.equal(context.listenerCount('close'), 0)
  assert.equal(context.listenerCount('page'), 0)
  assert.equal(browser.listenerCount('disconnected'), 0)
})

test('runIsolatedScript aborts promptly on signal and clearTimeout cancels callback and host timer', async () => {
  // 1. AbortSignal kills hung script promptly.
  const ac = new AbortController()
  const started = Date.now()
  setTimeout(() => ac.abort(new Error('turn stopped')), 80)
  await assert.rejects(
    () => runIsolatedScript('await new Promise(r => setTimeout(r, 30000)); return "late"', {}, { timeout: 10_000, signal: ac.signal }),
    /aborted|turn stopped/i,
  )
  assert.ok(Date.now() - started < 3000, 'aborted script should exit promptly')

  // 2. clearTimeout cancels host timer and guarantees callback does NOT fire.
  let fired = false
  const t0 = Date.now()
  const result = await runIsolatedScript(
    'let hit = false; const id = setTimeout(() => { hit = true; mark() }, 40); clearTimeout(id); await new Promise(r => setTimeout(r, 120)); return hit ? "fired" : "cancelled"',
    { mark: async () => { fired = true } },
    { timeout: 5000 },
  )
  assert.equal(result, 'cancelled')
  assert.equal(fired, false, 'cancelled timer callback must NOT fire')
  assert.ok(Date.now() - t0 < 3000, 'clearTimeout should finish promptly')
})

// ============================================================================
// 2. Local Agents
// ============================================================================

test('ClaudeSession.kill captures child before clearing so SIGKILL escalation fires on SIGTERM-ignoring process', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-kill-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const holdScript = 'if (process.platform !== "win32") process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'

  const engine = new ClaudeEngine(
    'local-claude-code',
    { id: 'claude-code', kind: 'claude', command: process.execPath, args: ['-e', holdScript, '--'] },
    { findExecutable: () => process.execPath },
  )
  const session = await engine.open('s1', { cwd: dir })
  const realChild = session.child
  assert.ok(realChild && typeof realChild.pid === 'number', 'real child spawned with pid')
  const exited = new Promise((resolve) => {
    if (realChild.exitCode !== null || realChild.signalCode !== null) resolve()
    else realChild.once('exit', resolve)
  })
  const kills = []
  const origKill = realChild.kill.bind(realChild)
  realChild.kill = (sig) => {
    kills.push(sig)
    if (sig === 'SIGKILL') origKill(sig)
    return true
  }
  const realSetTimeout = globalThis.setTimeout
  let sigkillCallback
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 5_000) {
      sigkillCallback = () => fn(...args)
      return { unref() {} }
    }
    return realSetTimeout(fn, ms, ...args)
  }
  try {
    session.kill()
    assert.equal(session.child, undefined)
    if (process.platform === 'win32') {
      await exited
    } else {
      assert.deepEqual(kills, ['SIGTERM'])
      assert.equal(typeof sigkillCallback, 'function')
      sigkillCallback()
      assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'])
    }
  } finally {
    globalThis.setTimeout = realSetTimeout
    try { origKill('SIGKILL') } catch {}
    await exited
  }
  await engine.close()
  assert.equal(engine.sessions.size, 0)
})

test('terminateChild clears SIGKILL timer on exit and error and skips unspawned children', () => {
  for (const eventName of ['exit', 'error']) {
    const child = new EventEmitter()
    child.pid = 4242
    child.exitCode = null
    child.signalCode = null
    const signals = []
    child.kill = sig => signals.push(sig)
    let cleared = false
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const token = { unref() {} }
    globalThis.setTimeout = () => token
    globalThis.clearTimeout = (id) => { if (id === token) cleared = true }
    try {
      terminateChild(child, { platform: 'linux' })
      assert.deepEqual(signals, ['SIGTERM'])
      if (eventName === 'exit') child.emit('exit', 0, null)
      else child.emit('error', new Error('spawn ENOENT'))
      assert.equal(cleared, true, `SIGKILL timer must clear on ${eventName}`)
      assert.equal(child.listenerCount('exit'), 0, `exit listener cleaned after ${eventName}`)
      assert.equal(child.listenerCount('error'), 0, `error listener cleaned after ${eventName}`)
    } finally {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    }
  }

  // Unspawned child (pid === undefined) must not signal or arm a timer.
  const unspawned = new EventEmitter()
  unspawned.exitCode = null
  unspawned.signalCode = null
  let killCalled = false
  unspawned.kill = () => { killCalled = true }
  terminateChild(unspawned)
  assert.equal(killCalled, false)
  assert.equal(unspawned.listenerCount('exit'), 0)
  assert.equal(unspawned.listenerCount('error'), 0)
})

test('lineSplitter drops oversized newline-less chunks safely and recovers at next newline', () => {
  const lines = []
  const push = lineSplitter(line => lines.push(line), { maxLineChars: 16 })
  push('x'.repeat(20))
  push('y'.repeat(10))
  push('\nok\n')
  assert.deepEqual(lines, ['ok'])
})

test('AcpEngine evicts terminal toolCalls, caps cache, cleans maps in forget(), and closes peer', async () => {
  let peerClosed = false
  const engine = new AcpEngine('local-acp-fake', { id: 'acp-fake', kind: 'acp', command: 'acp-fake', args: [] }, { findExecutable: () => 'acp-fake' })
  engine.peer = {
    close: () => { peerClosed = true },
    notify: () => {},
    request: async () => ({}),
  }
  const session = engine.createSession('s1')
  session.acpSessionId = 'acp-1'
  engine.sessions.set('s1', session)
  engine.commands.set('acp-1', ['cmd'])
  engine.sessionEfforts.set('acp-1', 'high')

  // Feed 130 active tool_call updates; cache must stay <= 100.
  for (let i = 0; i < 130; i += 1) {
    engine.onNotice('session/update', {
      sessionId: 'acp-1',
      update: { sessionUpdate: 'tool_call', toolCallId: `tc-${i}`, title: 'Write', rawInput: { content: 'a'.repeat(50) } },
    })
  }
  assert.ok(session.toolCalls.size <= 100, `toolCalls capped at 100, got ${session.toolCalls.size}`)

  // Completing a tool_call evicts its heavy payload from toolCalls.
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-129', status: 'completed' },
  })
  assert.equal(session.toolCalls.has('tc-129'), false)

  engine.forget('s1')
  assert.equal(engine.commands.has('acp-1'), false)
  assert.equal(engine.sessionEfforts.has('acp-1'), false)

  await engine.close()
  assert.equal(peerClosed, true)
})

test('CodexEngine rejects approval requests for unknown threads and closes peer on close()', async () => {
  let peerClosed = false
  const engine = new CodexEngine('local-codex', { id: 'codex', kind: 'codex', command: 'codex' }, { findExecutable: () => 'codex' })
  engine.peer = { close: () => { peerClosed = true } }
  await assert.rejects(
    () => engine.onRequest('item/commandExecution/requestApproval', { threadId: 'unknown-thread', command: 'ls' }),
    { code: -32603, message: 'unknown thread' },
  )
  await engine.close()
  assert.equal(peerClosed, true)
})

test('LoopbackMcp cleans calls on client disconnect and flushes final error SSE frame on close()', async (t) => {
  let resolveCall
  const mcp = new LoopbackMcp(
    () => [{ name: 'slow', description: 'slow', parameters: {} }],
    () => new Promise(r => { resolveCall = r }),
  )
  await mcp.listen()
  t.after(() => mcp.close())

  // 1. Client disconnect removes entry from mcp.calls immediately.
  const ac = new AbortController()
  const reqPromise = fetch(mcp.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
    signal: ac.signal,
  }).catch(() => {})
  await until(() => mcp.calls.size === 1)
  assert.equal(mcp.calls.size, 1, 'in-flight call must be tracked')
  ac.abort()
  await reqPromise
  await until(() => mcp.calls.size === 0)
  assert.equal(mcp.calls.size, 0, 'aborted client must clear mcp.calls entry')
  resolveCall?.({ text: 'late', isError: false })

  // 2. close() flushes final error SSE frame to an active caller before closing sockets.
  const activeRespP = fetch(mcp.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
  })
  await until(() => mcp.calls.size === 1)
  const t0 = Date.now()
  mcp.close()
  const activeResp = await activeRespP
  assert.equal(activeResp.status, 200)
  const sseBody = await activeResp.text()
  assert.match(sseBody, /the session closed/, 'close() must allow final error SSE frame to flush')
  assert.equal(mcp.calls.size, 0)
  assert.ok(Date.now() - t0 < 2000)
})

test('mcp-stdio delivers response for piped one-shot stdin request after immediate stdin close', async (t) => {
  const mcp = new LoopbackMcp(
    () => [{ name: 'ping_tool', description: 'ping', parameters: { type: 'object', properties: {} } }],
    async () => ({ text: 'pong', isError: false }),
  )
  await mcp.listen()
  t.after(() => mcp.close())

  const bridgePath = fileURLToPath(new URL('../src/host/local-agents/mcp-stdio.js', import.meta.url))
  const child = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, DSBOT_MCP_URL: mcp.url, DSBOT_MCP_TOKEN: mcp.token },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })}\n`)

  const [code] = await new Promise(resolve => child.once('exit', (...args) => resolve(args)))
  assert.equal(code, 0)
  const parsed = JSON.parse(stdout.trim())
  assert.equal(parsed.id, 7)
  assert.ok(parsed.result.tools.some(tool => tool.name === 'ping_tool'))
})

test('LocalAgentAdapter cleans up dsb-probe temp dir, preserves suspended sessions, and handles idleCloseMs <= 0', async (t) => {
  let probeDirSeen
  let closedCount = 0
  const fakeEngine = {
    listModels: async ({ cwd }) => {
      probeDirSeen = cwd
      return [{ id: 'm1', name: 'M1' }]
    },
    close: async () => { closedCount += 1 },
    forget: async () => {},
  }
  const adapter = new LocalAgentAdapter({
    customAgents: () => [{ id: 'fake', name: 'Fake', command: 'fake', args: [] }],
    spawnEngine: () => fakeEngine,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    record: () => undefined,
    dropRecord: () => {},
    idleCloseMs: 40,
  })
  t.after(() => adapter.dispose())

  const models = await adapter.probeModels('local-acp-fake')
  assert.ok(models.some(m => m.id === 'm1'), 'probed model m1 should be listed')
  assert.ok(probeDirSeen && probeDirSeen.includes('dsb-probe-'))
  assert.equal(existsSync(probeDirSeen), false, 'dsb-probe-* temp dir must be cleaned in finally')

  // Suspended session must survive idle timer without being closed.
  closedCount = 0
  const live = await adapter.liveFor({ sessionId: 'sess-1', provider: 'local-acp-fake', model: 'default' }, 'default')
  live.state = 'suspended'
  live.push({ type: 'status', text: 'waiting approval' })
  await delay(100)
  assert.equal(live.dead, false, 'suspended session must not be torn down by idle timer')
  assert.equal(closedCount, 0)

  // Once idle, timer reclaims it cleanly.
  live.state = 'idle'
  await delay(100)
  assert.equal(live.dead, true, 'idle session reclaimed after returning from suspended state')
  assert.equal(closedCount, 1)

  // idleCloseMs <= 0 must never schedule an idle timer or tight-loop on suspended sessions.
  const noIdleAdapter = new LocalAgentAdapter({
    customAgents: () => [{ id: 'fake', name: 'Fake', command: 'fake', args: [] }],
    spawnEngine: () => fakeEngine,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    record: () => undefined,
    dropRecord: () => {},
    idleCloseMs: 0,
  })
  t.after(() => noIdleAdapter.dispose())
  const noIdleLive = await noIdleAdapter.liveFor({ sessionId: 'sess-0', provider: 'local-acp-fake', model: 'default' }, 'default')
  noIdleLive.state = 'suspended'
  noIdleLive.push({ type: 'status', text: 'waiting' })
  assert.equal(noIdleLive.idle, undefined, 'idleCloseMs <= 0 must not arm idle timer')
})

test('local-agents install deduplicates concurrent probeVersions and aborts superseded force probeSignIns', async (t) => {
  const binDir = mkdtempSync(join(tmpdir(), 'dsb-fake-cli-'))
  t.after(() => rmSync(binDir, { recursive: true, force: true }))
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'claude.cmd'), '@echo off\r\necho 1.0.0\r\n')
  } else {
    const fakeClaude = join(binDir, 'claude')
    writeFileSync(fakeClaude, '#!/bin/sh\necho 1.0.0\n')
    chmodSync(fakeClaude, 0o755)
  }
  const engines = { ...ENGINES }
  for (const key of Object.keys(ENGINES)) delete ENGINES[key]
  const fixture = join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude')
  ENGINES['local-claude-code'] = { ...engines['local-claude-code'], command: fixture, commands: [fixture] }
  t.after(() => Object.assign(ENGINES, engines))
  const origPath = process.env.PATH
  process.env.PATH = `${binDir}${delimiter}${origPath ?? ''}`
  t.after(() => { process.env.PATH = origPath })

  let versionCalls = 0
  let nowMs = 1_000_000
  const seenSignals = []
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    config: {},
    state: { prefs: {}, bots: {}, rooms: {} },
    load: async () => {},
    save: async () => {},
    warn: () => {},
    botOf: () => undefined,
    selfOf: () => undefined,
    catalog: async () => [],
    botModelServices: { llm: { listProviders: () => [], registerAdapter: () => ({ replace() {}, dispose() {} }) } },
  }
  installLocalAgents(rt, {
    now: () => nowMs,
    probeVersion: async () => {
      versionCalls += 1
      await delay(30)
      return undefined // failure gets cached briefly
    },
    probeSignIn: async (_exe, _check, { signal }) => {
      seenSignals.push(signal)
      await delay(80)
      return true
    },
  })

  // Concurrent local-agents scans deduplicate version probes.
  const [listA] = await Promise.all([
    rt.localAgentsEndpoint('local-agents', {}),
    rt.localAgentsEndpoint('local-agents', {}),
  ])
  const afterFirst = versionCalls
  assert.ok(afterFirst >= 1, 'should have probed installed fake claude')
  const claudeEntry = listA.detected.find(entry => entry.route === 'local-claude-code')
  assert.equal(claudeEntry?.signedIn, true, 'real probeSignIn boolean contract should be reflected')

  // Within failure cache TTL (30s), another call does not re-probe version.
  await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(versionCalls, afterFirst, 'version failure should be briefly cached')

  // Superseded force sign-in probes abort the earlier signal.
  nowMs += 31_000
  const beforeRefresh = seenSignals.length
  const p1 = rt.localAgentsEndpoint('local-agent-refresh', {})
  await delay(15)
  const p2 = rt.localAgentsEndpoint('local-agent-refresh', {})
  await Promise.all([p1, p2])
  const refreshSignals = seenSignals.slice(beforeRefresh)
  assert.ok(refreshSignals.length >= 2)
  assert.equal(refreshSignals[0].aborted, true, 'superseded force sign-in probe must abort')
})

// ============================================================================
// 3. Connectors
// ============================================================================

test('preview-worker handles Buffer and plain Uint8Array (including subarrays) and rejects >64MP PNG bombs', () => {
  const bomb = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bomb, 0)
  bomb.writeUInt32BE(13, 8)
  bomb.write('IHDR', 12, 'ascii')
  bomb.writeUInt32BE(20_000, 16)
  bomb.writeUInt32BE(20_000, 20)
  assert.throws(() => shrink(bomb, 'image/png', 512, 72), /max resolution|64MP/i)

  // Plain Uint8Array bomb (no Buffer methods) must also be rejected via DataView.
  const bombU8 = new Uint8Array(bomb.length)
  bombU8.set(bomb)
  assert.throws(() => shrink(bombU8, 'image/png', 512, 72), /max resolution|64MP/i)

  // Real valid PNG as plain Uint8Array and sliced subarray with non-zero byteOffset must shrink cleanly.
  const png = new PNG({ width: 32, height: 32 })
  png.data.fill(200)
  const pngBuf = PNG.sync.write(png)
  const padded = new Uint8Array(pngBuf.length + 7)
  padded.set(pngBuf, 5)
  const slice = padded.subarray(5, 5 + pngBuf.length)
  const out = shrink(slice, 'image/png', 16, 72)
  assert.ok(Buffer.isBuffer(out) && out.length > 0 && out[0] === 0xff && out[1] === 0xd8)
})

test('previewImage processes concurrent large PNG jobs cleanly through bounded queue', async () => {
  const png = new PNG({ width: 600, height: 600 })
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = (i * 13) & 255
    png.data[i + 1] = (i * 29) & 255
    png.data[i + 2] = (i * 53) & 255
    png.data[i + 3] = 255
  }
  const bytes = PNG.sync.write(png)
  assert.ok(bytes.length >= 100_000, 'test PNG must exceed PREVIEW_MIN_BYTES')
  const results = await Promise.all([
    previewImage(bytes, 'image/png'),
    previewImage(bytes, 'image/png'),
    previewImage(bytes, 'image/png'),
  ])
  for (const out of results) {
    assert.ok(Buffer.isBuffer(out) && out.length > 0 && out[0] === 0xff && out[1] === 0xd8)
  }
})

test('computer/index.js cursor-wait aborts cleanly, onBotDelete cleans maps, and get_window_state replaces stale tokens', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-comp-perf-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['bot-a'],
    bots: {
      'bot-a': { id: 'bot-a', name: 'BotA', role: 'Lead', capabilities: [], packs: [] },
      'bot-b': { id: 'bot-b', name: 'BotB', role: 'Helper', capabilities: [], packs: [] },
    },
    rooms: {},
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline') } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  // 1. cursor-wait respects AbortSignal immediately.
  const ac = new AbortController()
  const waitP = rt.computerEndpoint('cursor-wait', { after: 0 }, ac.signal)
  const t0 = Date.now()
  ac.abort()
  const res = await waitP
  assert.deepEqual(res.events, [])
  assert.ok(Date.now() - t0 < 500, 'aborted cursor-wait must resolve immediately')

  // 2. get_window_state replaces old token:* entries for that window.
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'bot-b', level: 'background' })
  rt.botOf('bot-b').computer = { apps: { '/Applications/Editor.app': { name: 'Editor', path: '/Applications/Editor.app', grantedAt: 0 } } }
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const sessionId = rt.chatOf('bot-b')
  await track(
    { name: 'cua_driver_native__get_window_state', arguments: { window_id: 9 }, agent: { id: sessionId }, callId: 'w1' },
    async () => ({ isError: false, value: { window_id: 9, pid: 77, name: 'Editor', path: '/Applications/Editor.app', elements: [{ element_token: 'old-tok' }] } }),
  )
  await track(
    { name: 'cua_driver_native__get_window_state', arguments: { window_id: 9 }, agent: { id: sessionId }, callId: 'w2' },
    async () => ({ isError: false, value: { window_id: 9, pid: 77, name: 'Editor', path: '/Applications/Editor.app', elements: [{ element_token: 'new-tok' }] } }),
  )
  const staleGate = await gate({ name: 'cua_driver_native__click', arguments: { element_token: 'old-tok' }, agent: { id: sessionId }, callId: 'c1' }, async () => 'ok')
  assert.equal(staleGate.kind, 'deny')
  const freshGate = await gate({ name: 'cua_driver_native__click', arguments: { element_token: 'new-tok' }, agent: { id: sessionId }, callId: 'c2' }, async () => 'ok')
  assert.equal(freshGate, 'ok')

  // 3. Deleting bot cleans control & holds in computerLive().
  await rt.computerEndpoint('takeover', { botId: 'bot-b' })
  assert.ok(rt.computerLive().holds['bot-b'])
  assert.ok(rt.computerLive().bots['bot-b'])
  await rt.deleteBot('bot-b')
  assert.equal(rt.botOf('bot-b'), undefined)
  assert.equal(rt.computerLive().holds['bot-b'], undefined)
  assert.equal(rt.computerLive().bots['bot-b'], undefined)
})

test('plugins catalog hasExecutable handles POSIX X_OK, Windows PATHEXT, and separate force vs cache in-flight loads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-path-'))
  try {
    // 1. POSIX X_OK checks (only on non-Windows).
    if (process.platform !== 'win32') {
      const binDir = join(dir, 'bin')
      mkdirSync(binDir)
      const exePath = join(binDir, 'my-tool')
      const nonExePath = join(binDir, 'not-exe')
      writeFileSync(exePath, '#!/bin/sh\n')
      chmodSync(exePath, 0o755)
      writeFileSync(nonExePath, 'plain text')
      chmodSync(nonExePath, 0o644)

      let clock = 10_000
      assert.equal(hasExecutable('my-tool', { env: { PATH: binDir }, platform: 'linux', now: () => clock }), true)
      assert.equal(hasExecutable('not-exe', { env: { PATH: binDir }, platform: 'linux', now: () => clock }), false)
      assert.equal(hasExecutable('missing-bin', { env: { PATH: binDir }, platform: 'linux', now: () => clock }), false)

      // Owner-without-x but other-with-x (0o601) has (mode & 0o111) !== 0 yet fails real X_OK for non-root owner.
      if (process.getuid?.() !== 0) {
        const otherExecOnly = join(binDir, 'other-exec-only')
        writeFileSync(otherExecOnly, '#!/bin/sh\n')
        chmodSync(otherExecOnly, 0o601)
        assert.equal(hasExecutable('other-exec-only', { env: { PATH: binDir }, platform: 'linux', now: () => clock }), false)
      }

      // Negative cache holds for 30s even if file appears, then clears after TTL.
      const latePath = join(binDir, 'missing-bin')
      writeFileSync(latePath, '#!/bin/sh\n')
      chmodSync(latePath, 0o755)
      assert.equal(hasExecutable('missing-bin', { env: { PATH: binDir }, platform: 'linux', now: () => clock + 5_000 }), false)
      assert.equal(hasExecutable('missing-bin', { env: { PATH: binDir }, platform: 'linux', now: () => clock + 31_000 }), true)
    }

    // 2. Windows PATH/PATHEXT case-insensitivity, dotted command names, and skipping extensionless POSIX shims.
    const winFiles = new Set([
      'c:\\tools\\only-shim',
      'c:\\tools\\npx',
      'c:\\tools\\npx.cmd',
      'c:\\tools\\foo.v2.cmd',
    ])
    const winEnv = { Path: '"C:\\Tools"', pathext: '.EXE;.CMD;.BAT' }
    const winCheck = p => winFiles.has(p.toLowerCase())
    assert.equal(hasExecutable('only-shim', { env: winEnv, platform: 'win32', isFile: winCheck }), false, 'must skip extensionless POSIX shim on Windows')
    assert.equal(hasExecutable('npx', { env: winEnv, platform: 'win32', isFile: winCheck }), true, 'resolves npx via case-insensitive Path and pathext')
    assert.equal(hasExecutable('npx.cmd', { env: winEnv, platform: 'win32', isFile: winCheck }), true, 'resolves explicit PATHEXT command')
    assert.equal(hasExecutable('foo.v2', { env: winEnv, platform: 'win32', isFile: winCheck }), true, 'appends PATHEXT when dot extension is not in PATHEXT')
    assert.equal(hasExecutable('C:\\Tools\\foo.v2', { env: winEnv, platform: 'win32', isFile: winCheck }), true, 'handles win32 absolute path with non-PATHEXT dot')

    // 3. force: true must NOT reuse an in-flight force: false disk-cache load; force: false MAY reuse in-flight force: true.
    const cachePath = join(dir, 'cat.json')
    const sig = `official:${defaultRegistryUrl(process.env)}`
    writeFileSync(cachePath, JSON.stringify({
      fetchedAt: 100_000,
      signature: sig,
      entries: [{ id: 'stale-disk-plugin', name: 'Stale', kind: 'mcp', sourceId: 'official' }],
      errors: [],
      offline: false,
    }))

    let clockMs = 101_000
    let fetches = 0
    const mgr = createCatalogManager({
      cachePath,
      now: () => clockMs,
      fetchImpl: async () => {
        fetches += 1
        await delay(40)
        return new Response(JSON.stringify({
          schemaVersion: 1,
          plugins: [{ id: `fresh-live-plugin-${fetches}`, name: 'Fresh', kind: 'mcp', install: { mcp: { packageSpec: '@test/fresh@1.0.0' } } }],
        }), { status: 200 })
      },
    })
    const pCache = mgr.load({ force: false })
    const pForce = mgr.load({ force: true })
    const [diskRes, liveRes] = await Promise.all([pCache, pForce])
    assert.equal(fetches, 1, 'force: true must hit network instead of reusing in-flight force: false disk load')
    assert.ok(diskRes.entries.some(e => e.id === 'stale-disk-plugin'))
    assert.ok(liveRes.entries.some(e => e.id === 'fresh-live-plugin-1'))

    // Advance past 1h cache TTL so force: false cannot return stale memoryCache and must join in-flight force: true.
    clockMs += 2 * 60 * 60 * 1000
    const pForce2 = mgr.load({ force: true })
    const pForce3 = mgr.load({ force: true })
    const pNormalJoin = mgr.load({ force: false })
    const [r1, r2, r3] = await Promise.all([pForce2, pForce3, pNormalJoin])
    assert.equal(fetches, 2, 'concurrent force: true and force: false loads must share the live fetch')
    assert.equal(r1, r2)
    assert.equal(r3, r1, 'force: false must reuse in-flight force: true load')
    assert.ok(r3.entries.some(e => e.id === 'fresh-live-plugin-2'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('switching browser slots never toggles a native DSH bundle', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-plug-slot-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const bundle = {
    name: 'dsh-ego-browser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: enabled ? 'enable' : 'disable', target: name, enabled }
    },
  }
  ctx = fakeContext({ services: { pluginManager: fakePm } })
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()

  await rt.plugins.setSlot('browser', 'dsh:dsh-ego-browser')
  assert.deepEqual(toggles, [])
  await rt.plugins.setSlot('browser', 'builtin:readonly')
  assert.deepEqual(toggles, [])
})

