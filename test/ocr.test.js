import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  DEFAULT_KEY_REF,
  OCR_ENDPOINT_PATH,
  OCR_MIMES,
  OCR_PROMPT,
  OCR_PURPOSES,
  OFFICIAL_ORIGIN,
  OcrError,
  createCredentialResolver,
  createOcrClient,
  createOcrTool,
  formatOcrPages,
  mimeOfName,
  sliceSafe,
} from '../src/host/ocr.js'

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

const stubFetch = (t, handler) => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init)
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}

const makeStore = (entries = {}) => ({
  describe: async ref => (entries[ref] === undefined
    ? { configured: false, writable: true }
    : { configured: true, writable: true }),
  resolve: async ref => (entries[ref] === undefined
    ? undefined
    : { value: entries[ref], source: 'test' }),
})

const execFor = (session, extra = {}) => ({
  agent: { id: 'bot1', session },
  callId: 'call-1',
  ...extra,
})

const sessionWithAttachment = (kind, attachmentId, name) => ({
  id: 'session-1',
  surface: { nodes: [0] },
  eventAt: () => ({ type: 'user/message' }),
  deriveEventMessage: () => ({
    content: [{
      type: kind,
      attachment: {
        attachmentId,
        ...(name === undefined ? {} : { name }),
      },
    }],
  }),
})

const locatorOf = (text) => {
  const match = text.match(/saved to ("(?:\\.|[^"\\])*")/)
  assert.ok(match, 'expected response to quote saved locator')
  return JSON.parse(match[1])
}

test('constants and MIME helpers map supported extensions safely', () => {
  assert.equal(OFFICIAL_ORIGIN, 'https://api.deepseek.com')
  assert.equal(OCR_ENDPOINT_PATH, '/v1/tools/ocr')
  assert.equal(DEFAULT_KEY_REF, 'DEEPSEEK_API_KEY')
  assert.deepEqual(OCR_PURPOSES, ['text_recognition', 'rich_layout_recognition'])
  assert.match(OCR_PROMPT, /Transcribe all text/)
  assert.equal(OCR_MIMES.pdf, 'application/pdf')
  assert.equal(mimeOfName('/tmp/dir/report.PDF'), 'application/pdf')
  assert.equal(mimeOfName('slides.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
  assert.equal(mimeOfName('README'), 'application/octet-stream')
  assert.equal(sliceSafe('ab😀cd', 3), 'ab')
})

test('createOcrClient posts multipart /v1/tools/ocr payload with redirect:error and formats pages', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({
    id: 'ocr-1',
    object: 'ocr.result',
    created: 1,
    purpose: 'text_recognition',
    page_count: 2,
    pages: [
      { index: 0, text: 'Page zero text', finish_reason: 'stop' },
      { index: 1, text: 'Page one cut', finish_reason: 'length' },
    ],
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
  }))

  const client = createOcrClient({ credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-ocr-1' }) })
  const result = await client.recognize({
    bytes: new Uint8Array([37, 80, 68, 70]),
    name: '../../nested/scan.pdf',
    purpose: 'text_recognition',
  })

  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.url, 'https://api.deepseek.com/v1/tools/ocr')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
  assert.equal(call.init.headers.authorization, 'Bearer sk-ocr-1')
  assert.ok(call.init.body instanceof FormData)
  assert.equal(call.init.body.get('purpose'), 'text_recognition')
  const file = call.init.body.get('file')
  assert.equal(file.name, 'scan.pdf')
  assert.equal(file.type, 'application/pdf')
  assert.equal(result.pageCount, 2)
  assert.equal(result.hasIncompletePages, true)
  assert.match(result.rawText, /\[page 0\]\nPage zero text/)
  assert.match(result.rawText, /\[page 1 — possibly incomplete\]\nPage one cut/)
})

test('isolated key resolver and explicit store never fall back to host ctx.credentials, env, or model routes', async (t) => {
  const hostCtx = {
    get: name => ({
      credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-host-leak', OTHER_KEY: 'sk-other' }),
      settings: { describe: () => [{ ns: 'llm-deepseek-api-key', value: { apiKeyEnv: 'OTHER_KEY', baseURL: 'https://proxy.example/v1' } }] },
      launchEnvironment: { get: () => ({ value: 'https://proxy.example/v1' }) },
    })[name],
    llm: { listConfigurableProviders: () => [{ provider: 'deepseek-official', settingsNs: 'llm-deepseek-api-key' }] },
  }

  const prevBase = process.env.DEEPSEEK_BASE_URL
  const prevKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_BASE_URL = 'https://proxy.example/v1'
  process.env.DEEPSEEK_API_KEY = 'sk-env-leak'
  t.after(() => {
    if (prevBase === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = prevBase
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
  })

  const calls = stubFetch(t, () => jsonResponse({
    id: 'ocr-iso',
    page_count: 1,
    pages: [{ index: 0, text: 'ok' }],
  }))

  // 1. Isolated store overrides ctx.credentials and ignores DEEPSEEK_BASE_URL.
  let dynamicSecret = 'sk-isolated-1'
  const isolatedStore = {
    describe: async () => ({ configured: true }),
    resolve: async () => ({ value: dynamicSecret }),
  }
  const isolated = createOcrClient({ ctx: hostCtx, credentials: isolatedStore })
  await isolated.recognize({ bytes: new Uint8Array([1]), name: 'doc.pdf' })
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/ocr')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-isolated-1')

  // Key rotation reaches the very next call.
  dynamicSecret = 'sk-isolated-2'
  await isolated.recognize({ bytes: new Uint8Array([1]), name: 'doc.pdf' })
  assert.equal(calls[1].init.headers.authorization, 'Bearer sk-isolated-2')

  // 2. Empty isolated store MUST NOT fall back to hostCtx.credentials or process.env.
  const emptyIsolated = createOcrClient({ ctx: hostCtx, credentials: makeStore({}) })
  await assert.rejects(
    () => emptyIsolated.recognize({ bytes: new Uint8Array([1]), name: 'doc.pdf' }),
    /DEEPSEEK_API_KEY.*not set/,
  )
  assert.equal(calls.length, 2)

  // 3. Explicit null store refuses cleanly without falling back to hostCtx.credentials.
  const nullStore = createOcrClient({ ctx: hostCtx, credentials: null })
  assert.equal((await nullStore.describeKey()).configured, false)
  await assert.rejects(
    () => nullStore.recognize({ bytes: new Uint8Array([1]), name: 'doc.pdf' }),
    /no credential store/,
  )
  assert.equal(calls.length, 2)

  // 4. Custom resolveKey callback overrides ctx.credentials and never leaks host keys.
  const customResolver = createCredentialResolver({
    ctx: hostCtx,
    resolveKey: async () => 'sk-fn-key',
  })
  assert.equal(await customResolver.resolveKey(), 'sk-fn-key')

  const emptyFnResolver = createOcrClient({
    ctx: hostCtx,
    resolveKey: async () => undefined,
  })
  await assert.rejects(
    () => emptyFnResolver.recognize({ bytes: new Uint8Array([1]), name: 'doc.pdf' }),
    /DEEPSEEK_API_KEY.*not set/,
  )
  assert.equal(calls.length, 2)
})

test('missing key and missing credential store fail before fetch', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({}))
  const unkeyed = createOcrClient({ credentials: makeStore({}) })
  const status = await unkeyed.describeKey()
  assert.equal(status.configured, false)
  assert.equal(status.ref, 'DEEPSEEK_API_KEY')
  await assert.rejects(() => unkeyed.recognize({ bytes: new Uint8Array([1]) }), /not set/)

  const noStore = createOcrClient({})
  await assert.rejects(() => noStore.recognize({ bytes: new Uint8Array([1]) }), /no credential store/)
  assert.equal(calls.length, 0)
})

test('upstream errors never echo secrets and reject invalid JSON, empty pages, or aborted signals', async (t) => {
  const secret = 'sk-super-secret-xyz'
  const client = createOcrClient({ credentials: makeStore({ DEEPSEEK_API_KEY: secret }) })

  // HTTP 401/503 with secret-bearing body must only emit fixed phrase.
  const calls = stubFetch(t, () => jsonResponse({
    error: { type: `t-${secret}`, message: `m-${secret}`, code: `c-${secret}` },
  }, 401))
  await assert.rejects(
    () => client.recognize({ bytes: new Uint8Array([1]) }),
    (err) => {
      assert.match(err.message, /HTTP 401.*not accepted/)
      assert.equal(err.message.includes(secret), false)
      return true
    },
  )

  // HTTP 200 with in-body { error } must not echo secret.
  globalThis.fetch = async () => jsonResponse({ error: { message: secret } }, 200)
  await assert.rejects(
    () => client.recognize({ bytes: new Uint8Array([1]) }),
    (err) => {
      assert.match(err.message, /reported an error/)
      assert.equal(err.message.includes(secret), false)
      return true
    },
  )

  // HTTP 200 with null / array / non-JSON body.
  for (const raw of ['null', '[]', 'not-json']) {
    globalThis.fetch = async () => new Response(raw, { status: 200 })
    await assert.rejects(
      () => client.recognize({ bytes: new Uint8Array([1]) }),
      /no usable answer/,
    )
  }

  // HTTP 200 with zero pages.
  globalThis.fetch = async () => jsonResponse({ pages: [] }, 200)
  await assert.rejects(
    () => client.recognize({ bytes: new Uint8Array([1]) }),
    /no pages/,
  )

  // Pre-aborted signal skips fetch.
  const abortBefore = calls.length
  const ctl = new AbortController()
  ctl.abort(new Error('cancelled-by-caller'))
  await assert.rejects(
    () => client.recognize({ bytes: new Uint8Array([1]), signal: ctl.signal }),
    /cancelled-by-caller/,
  )
  assert.equal(calls.length, abortBefore)
})

test('bounds and validation enforce option limits, byte limits, response size, and page caps', async (t) => {
  assert.throws(() => createOcrClient({ maxBytes: 0 }), OcrError)
  assert.throws(() => createOcrClient({ maxPages: -5 }), OcrError)
  assert.throws(() => createOcrClient({ maxResponseBytes: 1.5 }), OcrError)
  assert.throws(() => createOcrClient({ timeoutMs: 0 }), OcrError)
  assert.throws(() => createOcrClient({ origin: 'ftp://api.deepseek.com' }), OcrError)
  assert.throws(() => createOcrClient({ origin: 'https://user:pass@api.deepseek.com' }), OcrError)
  assert.throws(() => createOcrClient({ path: 'relative/path' }), OcrError)
  assert.throws(() => createOcrClient({ keyRef: 'bad key' }), OcrError)
  assert.throws(() => formatOcrPages([{ index: 0, text: 'a' }, { index: 1, text: 'b' }], { maxPages: 1 }), /too many pages/)

  const calls = stubFetch(t, () => jsonResponse({ pages: [{ index: 0, text: 'ok' }] }))
  const boundedClient = createOcrClient({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    maxBytes: 4,
    maxResponseBytes: 32,
    maxPages: 2,
  })

  // Input byte bounds.
  await assert.rejects(() => boundedClient.recognize({ bytes: 'not-uint8' }), /Uint8Array/)
  await assert.rejects(() => boundedClient.recognize({ bytes: new Uint8Array(0) }), /empty/)
  await assert.rejects(() => boundedClient.recognize({ bytes: new Uint8Array(5) }), /larger than 4 bytes/)
  await assert.rejects(() => boundedClient.recognize({ bytes: new Uint8Array(2), purpose: 'bad' }), /purpose must be/)
  assert.equal(calls.length, 0)

  // Oversized response body is aborted during streaming.
  globalThis.fetch = async () => new Response(JSON.stringify({ pages: [{ index: 0, text: 'x'.repeat(200) }] }), { status: 200 })
  await assert.rejects(
    () => boundedClient.recognize({ bytes: new Uint8Array([1]) }),
    /more data than expected/,
  )

  // Excessive pages / invalid page_count in response.
  const largeClient = createOcrClient({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    maxPages: 2,
  })
  globalThis.fetch = async () => jsonResponse({
    page_count: 3,
    pages: [{ index: 0, text: 'a' }, { index: 1, text: 'b' }, { index: 2, text: 'c' }],
  })
  await assert.rejects(
    () => largeClient.recognize({ bytes: new Uint8Array([1]) }),
    /too many pages/,
  )

  globalThis.fetch = async () => jsonResponse({
    page_count: 99,
    pages: [{ index: 0, text: 'a' }],
  })
  await assert.rejects(
    () => largeClient.recognize({ bytes: new Uint8Array([1]) }),
    /invalid page count/,
  )
})

test('read_document validates args, attachment session scope, stream size, and workspace data guards', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({ pages: [{ index: 0, text: 'ok' }] }))
  const attachments = {
    async readImage(ref) {
      return { ref: { ...ref, mediaType: 'image/png' }, data: new Uint8Array([1, 2, 3]) }
    },
    async* readFileStream() {
      yield new Uint8Array([1, 2, 3])
      yield new Uint8Array([4, 5, 6])
    },
  }
  const fs = {
    resolve: async (path, { cwd }) => ({ targetKey: `${cwd}/${path}`, displayPath: `${cwd}/${path}` }),
    stat: async () => ({ type: 'file', size: 3 }),
    processPath: target => target.displayPath,
    readBytes: async () => new Uint8Array([1, 2, 3]),
  }

  const tool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    attachments,
    fs,
    workingDirectory: { ensure: async () => '/work' },
    inData: path => String(path).startsWith('/dsh-data'),
    maxBytes: 4,
  })

  // Bad argument combinations fail before I/O or fetch.
  await assert.rejects(() => tool.execute(null, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /JSON object/)
  await assert.rejects(() => tool.execute({}, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /exactly one/)
  await assert.rejects(() => tool.execute({ path: 'a.pdf', attachment_id: 'id-1' }, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /exactly one/)
  await assert.rejects(() => tool.execute({ path: 'a\0.pdf' }, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /Invalid path/)
  await assert.rejects(() => tool.execute({ path: 'a.pdf', purpose: 'unknown' }, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /purpose must be/)

  // Session attachment scoping rejects guessed IDs or missing session.
  await assert.rejects(() => tool.execute({ attachment_id: 'id-other' }, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /not in this conversation/)
  await assert.rejects(() => tool.execute({ attachment_id: 'id-1' }, {}), /not an upload/)

  // Streamed file exceeding maxBytes (6 > 4) aborts before fetch.
  await assert.rejects(() => tool.execute({ attachment_id: 'id-1' }, execFor(sessionWithAttachment('file', 'id-1', 'a.pdf'))), /larger than/)
  assert.equal(calls.length, 0)

  // Image attachment succeeds within maxBytes (3 <= 4).
  const imgOut = await tool.execute({ attachment_id: 'img-1' }, execFor(sessionWithAttachment('image', 'img-1', 'photo.png')))
  assert.match(imgOut, /photo\.png/)
  assert.equal(calls.length, 1)

  // Protected data directory blocks workspace reads.
  const dataFs = {
    resolve: async () => ({ targetKey: '/dsh-data/secret.pdf', displayPath: '/dsh-data/secret.pdf' }),
    stat: async () => ({ type: 'file', size: 3 }),
    processPath: target => target.displayPath,
    readBytes: async () => new Uint8Array([1, 2, 3]),
  }
  const guardedTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs: dataFs,
    inData: path => String(path).startsWith('/dsh-data'),
  })
  await assert.rejects(() => guardedTool.execute({ path: 'secret.pdf' }, execFor(sessionWithAttachment('file', 'x'))), /cannot be read/)
  assert.equal(calls.length, 1)
})

test('built-in dshHome guard blocks host data files while permitting workspace subdirectories', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({ pages: [{ index: 0, text: 'workspace ok' }] }))
  const dshHome = '/Users/test/.dsh'
  const makeWorkspaceTool = (cwd, resolvedPath) => createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    dshHome,
    workingDirectory: { ensure: async () => cwd },
    fs: {
      resolve: async () => ({ displayPath: resolvedPath }),
      stat: async () => ({ type: 'file', size: 2 }),
      processPath: target => target.displayPath,
      readBytes: async () => new Uint8Array([1, 2]),
    },
  })

  const outside = makeWorkspaceTool('/work', '/Users/test/.dsh/credentials.json')
  await assert.rejects(() => outside.execute({ path: '../.dsh/credentials.json' }, execFor(sessionWithAttachment('file', 'x'))), /cannot be read/)
  assert.equal(calls.length, 0)

  const insideSubdir = makeWorkspaceTool('/Users/test/.dsh/team-work', '/Users/test/.dsh/team-work/doc.pdf')
  const ok = await insideSubdir.execute({ path: 'doc.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.match(ok, /workspace ok/)
  assert.equal(calls.length, 1)
})

test('spill containment: shared store, fallback inline, redaction, and private directory isolation', async (t) => {
  const fs = {
    resolve: async (path, { cwd }) => ({ displayPath: `${cwd}/${path}` }),
    stat: async () => ({ type: 'file', size: 3 }),
    processPath: target => target.displayPath,
    readBytes: async () => new Uint8Array([37, 80, 68, 70]),
  }

  // 1. Shared spillStore receives redacted text and sanitized filename.
  const spills = []
  stubFetch(t, () => jsonResponse({
    page_count: 1,
    pages: [{ index: 0, text: 'SECRET '.repeat(200) }],
  }))
  const sharedTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs,
    workingDirectory: { ensure: async () => '/work' },
    spillStore: {
      saveText: async (input) => {
        spills.push(input)
        return { locator: `/tmp/spill/${input.suggestedName}`, bytes: Buffer.byteLength(input.content, 'utf8') }
      },
    },
    inlineMaxChars: 50,
    redactText: (_sid, text) => text.replaceAll('SECRET', '[redacted]'),
    redactName: (_sid, name) => name.replaceAll('SECRET', 'file'),
  })
  const sharedOut = await sharedTool.execute({ path: '../../SECRET.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.equal(spills.length, 1)
  assert.equal(spills[0].suggestedName, 'file.ocr.txt')
  assert.doesNotMatch(spills[0].content, /SECRET/)
  assert.equal(locatorOf(sharedOut), '/tmp/spill/file.ocr.txt')
  assert.equal(sharedOut.includes('undefined'), false)

  // 2. Failing spillStore degrades cleanly to inline full text.
  const inlineTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs,
    workingDirectory: { ensure: async () => '/work' },
    spillStore: { saveText: async () => { throw new Error('disk full') } },
    inlineMaxChars: 50,
    warn: () => {},
  })
  const inlineOut = await inlineTool.execute({ path: 'report.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.match(inlineOut, /full result is below/)
  assert.ok(inlineOut.length > 500)

  // 3. Private caller spills ONLY to <workDir>/.ocr/<ownerId>/<sessionId>/ with TOCTOU snapshot & unique UUIDs.
  const workDir = mkdtempSync(join(tmpdir(), 'dk-dsh-ocr-priv-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const sharedStoreCalls = []
  let privateAlive = true
  globalThis.fetch = async () => {
    privateAlive = false
    return jsonResponse({ page_count: 1, pages: [{ index: 0, text: 'private '.repeat(200) }] })
  }
  const privTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs,
    workingDirectory: { ensure: async () => workDir },
    spillStore: { saveText: async (input) => { sharedStoreCalls.push(input); return { locator: '/tmp/bad' } } },
    inlineMaxChars: 50,
    resolveSpillPolicy: () => (privateAlive ? { isPrivate: true, ownerId: 'bot1', workDir } : { isPrivate: false }),
  })
  const privOut = await privTool.execute({ path: 'scan.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.equal(sharedStoreCalls.length, 0)
  const privLocator = locatorOf(privOut)
  assert.equal(dirname(privLocator), join(workDir, '.ocr', 'bot1', 'session-1'))
  assert.match(privLocator, /scan\.ocr\.txt$/)
  assert.equal(statSync(privLocator).mode & 0o777, 0o600)
  assert.equal(readFileSync(privLocator, 'utf8'), `[page 0]\n${'private '.repeat(200)}`)

  // 4. Traversal ownerId or symlink escape inside .ocr fails closed to truncated inline output.
  const escapeDir = mkdtempSync(join(tmpdir(), 'dk-dsh-ocr-esc-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dk-dsh-ocr-out-'))
  t.after(() => {
    rmSync(escapeDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })
  mkdirSync(join(escapeDir, '.ocr'), { recursive: true })
  symlinkSync(outsideDir, join(escapeDir, '.ocr', 'bot1'))

  const escapedTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs,
    workingDirectory: { ensure: async () => escapeDir },
    spillStore: { saveText: async () => { throw new Error('must not touch shared store') } },
    inlineMaxChars: 50,
    warn: () => {},
    resolveSpillPolicy: () => ({ isPrivate: true, ownerId: 'bot1', workDir: escapeDir }),
  })
  const escapedOut = await escapedTool.execute({ path: 'scan.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.match(escapedOut, /could not save a private copy/)
  assert.ok(escapedOut.length < 300)

  const traversalTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs,
    workingDirectory: { ensure: async () => workDir },
    spillStore: { saveText: async () => { throw new Error('must not touch shared store') } },
    inlineMaxChars: 50,
    resolveSpillPolicy: () => ({ isPrivate: true, ownerId: '../evil', workDir }),
  })
  const traversalOut = await traversalTool.execute({ path: 'scan.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.match(traversalOut, /could not save a private copy/)

  // 5. redactName applies before upload and inline output header.
  const uploaded = []
  globalThis.fetch = async (_url, init) => {
    const file = init?.body?.get?.('file')
    if (file) uploaded.push(file.name)
    return jsonResponse({ page_count: 1, pages: [{ index: 0, text: 'clean' }] })
  }
  const redactedTool = createOcrTool({
    credentials: makeStore({ DEEPSEEK_API_KEY: 'sk-1' }),
    fs,
    workingDirectory: { ensure: async () => workDir },
    redactName: (_sid, name) => name.replaceAll('secret', 'redacted'),
  })
  const redactedOut = await redactedTool.execute({ path: 'secret-report.pdf' }, execFor(sessionWithAttachment('file', 'x')))
  assert.deepEqual(uploaded, ['redacted-report.pdf'])
  assert.match(redactedOut, /Recognized redacted-report\.pdf/)
  assert.doesNotMatch(redactedOut, /secret-report\.pdf/)
})
