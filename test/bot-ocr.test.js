import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

class MockAdapter extends LlmAdapter {
  async resolveModel(provider, id) {
    return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
  }
  async *stream() {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeSeedTeam() {
  return {
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    bots: {
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Standard',
        role: 'Lead',
        model: 'ocr-test/chat',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

function makeCordisBridgeHost(root) {
  const hostCtx = fakeContext()
  hostCtx.tools = root.tools
  hostCtx.llm = root.llm
  hostCtx.provide = (key, value) => root.provide(key, value)
  const baseGet = hostCtx.get
  hostCtx.get = (name) => {
    try {
      const fromRoot = root.get(name)
      if (fromRoot !== undefined) return fromRoot
    } catch {}
    return baseGet(name)
  }
  hostCtx.inject = (deps, cb) => root.inject(deps, cb)
  hostCtx.plugin = function (plugin, config) {
    return root.plugin(plugin, config)
  }
  return hostCtx
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

test('read_document is mounted exclusively in Bot sessions via rt.teamTools and never on global ctx.tools', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-scope-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await mountAgentLoopTestHarness(root)
  root.llm.registerAdapter(['ocr-test'], new MockAdapter())
  t.after(async () => {
    await root.stop?.()
    rmSync(dir, { recursive: true, force: true })
  })

  writeFileSync(join(dir, 'state.json'), JSON.stringify(makeSeedTeam()))
  const hostCtx = makeCordisBridgeHost(root)
  const rt = createRuntime(hostCtx, {
    home: dir,
    memory: false,
    ocr: {
      credentials: {
        describe: async ref => (ref === 'DEEPSEEK_API_KEY' ? { configured: true } : { configured: false }),
        resolve: async ref => (ref === 'DEEPSEEK_API_KEY' ? { value: 'sk-bot-ocr-isolated' } : undefined),
      },
    },
  })
  await rt.load()

  assert.equal(
    rt.teamTools.some(tool => tool?.name === 'read_document'),
    true,
    'read_document must be registered in rt.teamTools',
  )
  assert.equal(
    root.tools.getRegistration('read_document', undefined),
    undefined,
    'read_document must never be registered on global ctx.tools',
  )
  assert.equal(
    root.get('ocr'),
    undefined,
    'dk-dsh-bots must not provide a global ocr service',
  )

  const nativeAgent = await createTestAgent(root, SessionId('native-session'), { provider: 'ocr-test', model: 'chat' })
  const botAgent = await createTestAgent(root, SessionId('std-s'), { provider: 'ocr-test', model: 'chat' })
  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: nativeAgent })
    await fn({ agent: botAgent })
  }
  assert.equal(
    root.tools.getAll(nativeAgent).some(tool => tool?.name === 'read_document'),
    false,
    'native DSH sessions must not see read_document',
  )
  assert.equal(
    root.tools.getAll(botAgent).some(tool => tool?.name === 'read_document'),
    true,
    'Bot sessions must receive read_document from rt.teamTools',
  )

  await hostCtx.dispose()
})

test('bot-ocr enforces data/workspace/extraDirs/symlink boundaries and redacts filename + output', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-guard-'))
  const workDir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-work-'))
  const extraDir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-extra-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-out-'))
  const origFetch = globalThis.fetch
  const uploadedNames = []
  t.after(() => {
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
    rmSync(extraDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  writeFileSync(join(workDir, 'SECRET_XYZ_12345.pdf'), '%PDF-1.4')
  writeFileSync(join(extraDir, 'extra.pdf'), '%PDF-1.4')
  writeFileSync(join(outsideDir, 'secret.pdf'), '%PDF-1.4')
  symlinkSync(join(outsideDir, 'secret.pdf'), join(workDir, 'escape-link.pdf'))

  globalThis.fetch = async (_url, init) => {
    const file = init?.body?.get?.('file')
    if (file) uploadedNames.push(file.name)
    return jsonResponse({
      id: 'ocr-2',
      object: 'ocr.result',
      created: 1,
      purpose: 'text_recognition',
      page_count: 1,
      pages: [{ index: 0, text: 'Leaked token: SECRET_XYZ_12345', finish_reason: 'stop' }],
    })
  }

  const seed = makeSeedTeam()
  seed.bots.std.extraDirs = [realpathSync(extraDir)]
  writeFileSync(join(dir, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext({
    services: {
      fs: {
        resolve: async (p, opts) => {
          const abs = resolve(opts?.cwd ?? workDir, p)
          return { displayPath: abs, processPath: abs }
        },
        stat: async () => ({ type: 'file', size: 12 }),
        processPath: target => target.processPath,
        readBytes: async () => new Uint8Array([37, 80, 68, 70]),
      },
      workingDirectory: {
        ensure: async () => workDir,
      },
    },
  })
  const rt = createRuntime(ctx, {
    home: dir,
    memory: false,
    ocr: {
      credentials: {
        describe: async () => ({ configured: true }),
        resolve: async () => ({ value: 'sk-ocr-test-key' }),
      },
    },
  })
  await rt.load()
  const tool = rt.teamTools.find(item => item?.name === 'read_document')
  assert.ok(tool, 'expected read_document in rt.teamTools')

  await assert.rejects(
    () => tool.execute({ path: join(dir, 'state.json') }, { agent: { id: 'std', session: { id: 'std-s' } } }),
    /cannot be read/,
  )
  await assert.rejects(
    () => tool.execute({ path: join(dir, 'missing.json') }, { agent: { id: 'std', session: { id: 'std-s' } } }),
    /cannot be read/,
  )
  await assert.rejects(
    () => tool.execute({ path: join(outsideDir, 'secret.pdf') }, { agent: { id: 'std', session: { id: 'std-s' } } }),
    /outside.*allowed workspace/,
  )
  await assert.rejects(
    () => tool.execute({ path: join(workDir, 'escape-link.pdf') }, { agent: { id: 'std', session: { id: 'std-s' } } }),
    /outside.*allowed workspace/,
  )

  const origRedact = rt.redactSecrets
  rt.redactSecrets = text => String(text).replaceAll('SECRET_XYZ_12345', '[REDACTED]')
  t.after(() => { rt.redactSecrets = origRedact })
  const out = await tool.execute({ path: join(workDir, 'SECRET_XYZ_12345.pdf') }, { agent: { id: 'std', session: { id: 'std-s' } } })
  assert.match(out, /Recognized \[REDACTED\]\.pdf/)
  assert.match(out, /\[REDACTED\]/)
  assert.doesNotMatch(out, /SECRET_XYZ_12345/)
  assert.deepEqual(uploadedNames, ['[REDACTED].pdf'])

  const extraOut = await tool.execute({ path: join(extraDir, 'extra.pdf') }, { agent: { id: 'std', session: { id: 'std-s' } } })
  assert.match(extraOut, /Recognized extra\.pdf/)

  await ctx.dispose()
})

test('bot-ocr default credential bridge falls back to host key without exposing rt.ctx.credentials and prefers Bot key', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-cred-'))
  const workDir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-cred-work-'))
  const origFetch = globalThis.fetch
  const authHeaders = []
  t.after(() => {
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  })
  writeFileSync(join(workDir, 'doc.pdf'), '%PDF-1.4')
  globalThis.fetch = async (_url, init) => {
    authHeaders.push(init?.headers?.authorization)
    return jsonResponse({ page_count: 1, pages: [{ index: 0, text: 'ok' }] })
  }

  const botRecordKey = 'dk-dsh-bots/key-' + createHash('sha256').update(resolve(dir) + '\0DEEPSEEK_API_KEY').digest('hex')
  const records = new Map()
  const hostCreds = {
    describe: async ref => (ref === 'DEEPSEEK_API_KEY' ? { configured: true } : { configured: false }),
    resolve: async ref => (ref === 'DEEPSEEK_API_KEY' ? { value: 'sk-host-ocr-key' } : undefined),
    describeRecord: async key => (records.has(key) ? { kind: 'api-key', configured: true } : { configured: false }),
    readRecord: async key => records.get(key),
  }

  writeFileSync(join(dir, 'state.json'), JSON.stringify(makeSeedTeam()))
  mkdirSync(join(workDir, '.tmp'), { recursive: true })
  const ctx = fakeContext({
    services: {
      credentials: hostCreds,
      fs: {
        resolve: async p => ({ displayPath: p, processPath: p }),
        stat: async () => ({ type: 'file', size: 12 }),
        processPath: target => target.processPath,
        readBytes: async () => new Uint8Array([37, 80, 68, 70]),
      },
      workingDirectory: { ensure: async () => workDir },
    },
  })
  const rt = createRuntime(ctx, { home: dir, memory: false })
  await rt.load()
  const tool = rt.teamTools.find(item => item?.name === 'read_document')
  assert.ok(tool)

  // General isolated proxy stays locked, and non-allowlisted refs stay blocked.
  assert.equal(await rt.ctx.get('credentials').resolve('DEEPSEEK_API_KEY'), undefined)
  assert.equal(await rt.botModelServices.ocrCredentials.resolve('OTHER_SECRET'), undefined)

  // Falls back to host DEEPSEEK_API_KEY when Bot record is absent.
  await tool.execute({ path: join(workDir, 'doc.pdf') }, { agent: { id: 'std', session: { id: 'std-s' } } })
  assert.equal(authHeaders.at(-1), 'Bearer sk-host-ocr-key')

  // Bot-specific auxiliary record takes precedence when configured.
  records.set(botRecordKey, { kind: 'api-key', key: 'sk-bot-own-key' })
  await tool.execute({ path: join(workDir, 'doc.pdf') }, { agent: { id: 'std', session: { id: 'std-s' } } })
  assert.equal(authHeaders.at(-1), 'Bearer sk-bot-own-key')

  await ctx.dispose()
})

test('config ocr: false skips registering read_document', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-bot-ocr-off-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'state.json'), JSON.stringify(makeSeedTeam()))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home: dir, memory: false, ocr: false })
  await rt.load()
  assert.equal(rt.teamTools.some(tool => tool?.name === 'read_document'), false)
  await ctx.dispose()
})
