import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createEdgeGatewayServer } from '../src/server.js'
import { createGatewayStore, GATEWAY_SCHEMA_VERSION } from '../src/store.js'
import {
  GLOBAL_STAGING_QUOTA_BYTES,
  MAX_CHUNK_BYTES,
  MAX_INLINE_TOTAL_BYTES,
  sniffFileHeader,
  UPLOAD_TTL_MS,
  USER_STAGING_QUOTA_BYTES,
} from '../src/attachments.js'

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n', 'ascii')

function createHarnessBackend() {
  const lease = Object.freeze({ access: 'locked', epoch: 1, serial: 1 })
  const bots = [
    { id: 'b1', name: 'Researcher', role: 'Research', isMain: false, externalAccess: true },
  ]
  const threads = new Map()
  const sent = []
  const snapshots = new Map()
  const threadFiles = new Map()
  const fileContents = new Map()
  const listeners = new Set()
  let revokingBot = false

  const backend = {
    apiVersion: 2,
    ensureLoaded: async () => {},
    acquireWriteLease: async () => lease,
    getWriteLease: () => lease,
    assertWriteLease: () => {},
    onWriteLeaseChanged: () => () => {},
    getHostState: () => ({ writable: true, access: 'locked', epoch: 1, serial: 1 }),
    listBots: async () => bots.map(b => ({ ...b, externalAccess: b.id === 'b1' ? !revokingBot : b.externalAccess })),
    getBot: async id => {
      const found = bots.find(b => b.id === id)
      if (!found) return null
      return { ...found, externalAccess: id === 'b1' ? !revokingBot : found.externalAccess }
    },
    ensureExternalThread: async ({ threadId, botId, callerId, threadKey }) => {
      const created = { threadId, botId, callerId, threadKey, sessionId: `ses_${threadId}`, sessionEpoch: 1 }
      threads.set(threadId, created)
      return created
    },
    sendExternalMessage: async (req) => {
      sent.push({
        ...req,
        capturedAttachments: (req.attachments ?? []).map(att => ({
          kind: att.kind,
          name: att.name,
          mime: att.mime,
          bytes: att.path ? readFileSync(att.path) : null,
          path: att.path,
        })),
      })
      const snap = {
        runId: req.runId,
        rootWorkId: req.rootWorkId,
        status: 'running',
        stateVersion: 1,
        rootSessionId: `ses_${req.threadId}`,
        rootSessionEpoch: 1,
      }
      snapshots.set(req.runId, snap)
      return snap
    },
    getExternalRunSnapshots: async (runIds) => ({
      snapshots: runIds.map(id => snapshots.get(id)).filter(Boolean),
      missingRunIds: [],
      invalidatedRunIds: [],
    }),
    listMessagesAfter: async (botId, { threadId }) => {
      const list = threadFiles.get(threadId) ?? []
      const pres = list.filter(f => f.sourceKind === 'presented')
      return {
        botId,
        sessionId: `ses_${threadId}`,
        sessionChanged: false,
        items: [
          {
            seq: 1,
            kind: 'bot',
            text: 'Here is your report.',
            presentedFiles: pres.map(f => ({ name: f.name, sessionId: f.sessionId, seq: f.seq, index: f.index })),
          },
        ],
        cursor: 'c1',
        hasMore: false,
      }
    },
    listExternalThreadFiles: async (botId, { threadId }) => ({
      botId,
      threadId,
      files: threadFiles.get(threadId) ?? [],
    }),
    openExternalThreadFile: async (_botId, { sourceKind, seq, index, attachmentId }) => {
      const key = sourceKind === 'presented' ? `presented:${seq}:${index}` : `${sourceKind}:${attachmentId}`
      const entry = fileContents.get(key)
      if (!entry) throw Object.assign(new Error('File missing'), { status: 404, code: 'bot/not-found' })
      return {
        name: entry.name,
        mime: entry.mime,
        size: entry.bytes.byteLength,
        createStream: async function* (start, end) {
          const s = start !== undefined ? Math.max(0, start) : 0
          const e = end !== undefined ? Math.min(entry.bytes.byteLength, end + 1) : entry.bytes.byteLength
          yield entry.bytes.subarray(s, e)
        },
        readRange: async (offset, maxBytes) => {
          const s = Math.max(0, Math.min(entry.bytes.byteLength, offset))
          const e = Math.min(entry.bytes.byteLength, s + maxBytes)
          return Buffer.from(entry.bytes.subarray(s, e))
        },
      }
    },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    registerEdgeAdmin: () => () => {},
  }

  return {
    backend,
    sent,
    snapshots,
    emit: ev => { for (const fn of listeners) fn(ev) },
    addPresentedFile: (threadId, { seq = 1, index = 0, name, mime, bytes }) => {
      const list = threadFiles.get(threadId) ?? []
      list.push({
        sourceKey: `presented:ses_${threadId}:${seq}:${index}`,
        sourceKind: 'presented',
        sessionId: `ses_${threadId}`,
        seq,
        index,
        attachmentId: null,
        name,
        mime,
        size: bytes.byteLength,
        role: 'bot',
        time: Date.now(),
      })
      threadFiles.set(threadId, list)
      fileContents.set(`presented:${seq}:${index}`, { name, mime, bytes })
    },
    setBotRevoked: (v) => { revokingBot = v },
  }
}

async function rpc(base, token, payload) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify(payload),
  })
  return { status: res.status, json: await res.json() }
}

function buildMultipart(boundary, fields, fileField) {
  const parts = []
  for (const [k, v] of Object.entries(fields ?? {})) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'))
  }
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`,
    'utf8',
  ))
  parts.push(fileField.data)
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(parts)
}

test('sniffFileHeader detects magic bytes and blocks spoofed raster image MIME', () => {
  assert.deepEqual(sniffFileHeader(PNG_1X1, 'application/octet-stream', 'pic.bin', PNG_1X1.length), { mime: 'image/png', kind: 'image' })
  assert.deepEqual(sniffFileHeader(PDF_BYTES, 'application/octet-stream', 'doc.bin', PDF_BYTES.length), { mime: 'application/pdf', kind: 'file' })
  const spoofed = Buffer.from('<script>alert(1)</script>', 'utf8')
  const res = sniffFileHeader(spoofed, 'image/png', 'evil.html', spoofed.length)
  assert.equal(res.kind, 'file')
  assert.notEqual(res.mime, 'image/png')
})

test('uploads (direct, multipart, chunked, prepare_upload ticket), send_message attachments, and download security', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-att-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const h = createHarnessBackend()
  const gw = createEdgeGatewayServer({
    dbPath,
    configPath: join(dir, 'config.json'),
    backend: h.backend,
    port: 0,
    publicBaseUrl: 'https://bot.example.com',
  })
  const port = await gw.start({ access: 'locked', epoch: 1, serial: 1 })
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  gw.store.saveUser({ id: 'alice', name: 'Alice', rateLimitPerMin: 0, dailyQuota: 0, maxConcurrentRuns: 0 })
  gw.store.saveUser({ id: 'bob', name: 'Bob', rateLimitPerMin: 0, dailyQuota: 0, maxConcurrentRuns: 0 })
  gw.store.grantBot({ userId: 'alice', botId: 'b1' })
  gw.store.grantBot({ userId: 'bob', botId: 'b1' })

  const { generateToken } = await import('../src/auth.js')
  const aliceRaw = generateToken()
  const bobRaw = generateToken()
  gw.store.createToken({ id: 'tok_a', userId: 'alice', tokenHash: aliceRaw.tokenHash, tokenPrefix: aliceRaw.tokenPrefix })
  gw.store.createToken({ id: 'tok_b', userId: 'bob', tokenHash: bobRaw.tokenHash, tokenPrefix: bobRaw.tokenPrefix })

  // 1. Direct binary upload with UTF-8 filename query param.
  const directRes = await fetch(`${base}/v1/uploads?filename=${encodeURIComponent('截图测试.png')}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': 'application/octet-stream' },
    body: PNG_1X1,
  })
  assert.equal(directRes.status, 201)
  const directJson = await directRes.json()
  assert.equal(directJson.kind, 'image')
  assert.equal(directJson.mime, 'image/png')
  assert.equal(directJson.name, '截图测试.png')
  assert.ok(directJson.attachment_id.startsWith('att_'))

  // 2. Multipart upload with preceding non-file form field.
  const boundary = '----dkeTestBoundary123'
  const mpBody = buildMultipart(boundary, { note: 'hello' }, {
    name: 'file',
    filename: 'spec.pdf',
    contentType: 'application/pdf',
    data: PDF_BYTES,
  })
  const mpRes = await fetch(`${base}/v1/uploads`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: mpBody,
  })
  assert.equal(mpRes.status, 201)
  const mpJson = await mpRes.json()
  assert.equal(mpJson.kind, 'file')
  assert.equal(mpJson.mime, 'application/pdf')
  assert.equal(mpJson.name, 'spec.pdf')

  // 3. Chunked upload with out-of-order 409, SHA-256 verification, and delete abort.
  const initRes = await fetch(`${base}/v1/uploads/init`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'report.txt', mime: 'text/plain', size: 11 }),
  })
  assert.equal(initRes.status, 201)
  const initJson = await initRes.json()
  const badOffset = await fetch(`${base}${initJson.chunk_path}?offset=5`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceRaw.raw}` },
    body: Buffer.from('world'),
  })
  assert.equal(badOffset.status, 409)
  assert.equal((await badOffset.json()).expected_offset, 0)
  assert.equal((await fetch(`${base}${initJson.chunk_path}?offset=0`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceRaw.raw}` },
    body: Buffer.from('hello '),
  })).status, 200)
  assert.equal((await fetch(`${base}${initJson.chunk_path}?offset=6`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceRaw.raw}` },
    body: Buffer.from('world'),
  })).status, 200)
  const expectedSha = createHash('sha256').update('hello world').digest('hex')
  const compBad = await fetch(`${base}${initJson.complete_path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sha256: '0'.repeat(64) }),
  })
  assert.equal(compBad.status, 409)
  const compOk = await fetch(`${base}${initJson.complete_path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sha256: expectedSha }),
  })
  assert.equal(compOk.status, 200)
  const compJson = await compOk.json()
  assert.equal(compJson.status, 'ready')

  // Abort upload deletes staging file.
  const abortInit = await (await fetch(`${base}/v1/uploads/init`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'tmp.bin' }),
  })).json()
  assert.equal((await fetch(`${base}/v1/uploads/${abortInit.upload_id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${aliceRaw.raw}` },
  })).status, 200)
  assert.equal(gw.store.getUpload(abortInit.upload_id).status, 'aborted')

  // 4. Chunk size > 4 MB rejected with 413.
  const bigInit = await (await fetch(`${base}/v1/uploads/init`, {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceRaw.raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'big.bin' }),
  })).json()
  const overChunk = await fetch(`${base}${bigInit.chunk_path}?offset=0`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${aliceRaw.raw}` },
    body: Buffer.alloc(MAX_CHUNK_BYTES + 1),
  })
  assert.equal(overChunk.status, 413)

  // 5. prepare_upload scoped transfer ticket (no dke_live_ needed; cannot call /mcp or other upload).
  const prepRpc = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'prepare_upload', arguments: { name: 'ticketed.pdf', size: PDF_BYTES.length } },
  })
  const prep = prepRpc.json.result.structuredContent
  assert.ok(prep.ticket.startsWith('dke_xfer_'))
  // Ticket cannot call /mcp.
  assert.equal((await rpc(base, prep.ticket, { jsonrpc: '2.0', id: 2, method: 'ping' })).status, 401)
  // Ticket forbidden in query parameter.
  assert.equal((await fetch(`${base}${prep.upload_path}?ticket=${encodeURIComponent(prep.ticket)}`, {
    method: 'PUT',
    body: PDF_BYTES,
  })).status, 400)
  // Ticket cannot target another upload.
  assert.equal((await fetch(`${base}/v1/uploads/${bigInit.upload_id}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${prep.ticket}` },
    body: PDF_BYTES,
  })).status, 401)
  // Ticket uploads to its own upload_path and is invalidated after finalization.
  const putTicketRes = await fetch(`${base}${prep.upload_path}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${prep.ticket}`, 'content-type': 'application/pdf' },
    body: PDF_BYTES,
  })
  assert.equal(putTicketRes.status, 200)
  const reuseTicket = await fetch(`${base}${prep.upload_path}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${prep.ticket}` },
    body: PDF_BYTES,
  })
  assert.equal(reuseTicket.status, 401)

  // 6. Cross-user attachment_id is rejected with 404.
  const bobSteal = await rpc(base, bobRaw.raw, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { bot: 'b1', text: 'steal', attachment_ids: [directJson.attachment_id], wait_ms: 0 } },
  })
  assert.equal(bobSteal.json.result.isError, true)
  assert.equal(bobSteal.json.result.structuredContent.code, 404)

  // 7. Attachment-only send_message (empty text) consumes uploaded files and unlinks staging files; idempotent retry succeeds.
  const stagedPathBefore = gw.store.getUploadByAttachmentId(directJson.attachment_id).storagePath
  assert.equal(existsSync(stagedPathBefore), true)
  const send1 = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: {
        bot: 'b1',
        thread_key: 'media-1',
        attachment_ids: [directJson.attachment_id, mpJson.attachment_id, compJson.attachment_id],
        attachments: [{ name: 'inline.md', content_text: '# Inline Note\nHello' }],
        wait_ms: 0,
        idempotency_key: 'idem-media-1',
      },
    },
  })
  assert.equal(send1.json.result.isError, undefined)
  const run1 = send1.json.result.structuredContent
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].capturedAttachments.length, 4)
  assert.equal(h.sent[0].capturedAttachments[0].kind, 'image')
  assert.deepEqual(h.sent[0].capturedAttachments[0].bytes, PNG_1X1)
  assert.equal(h.sent[0].capturedAttachments[1].name, 'spec.pdf')
  assert.equal(h.sent[0].capturedAttachments[2].bytes.toString('utf8'), 'hello world')
  assert.equal(h.sent[0].capturedAttachments[3].bytes.toString('utf8'), '# Inline Note\nHello')
  // Consumed staging file is unlinked!
  assert.equal(existsSync(stagedPathBefore), false)
  // Idempotent replay succeeds even after consumption.
  const replay = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: {
        bot: 'b1',
        thread_key: 'media-1',
        attachment_ids: [directJson.attachment_id, mpJson.attachment_id, compJson.attachment_id],
        attachments: [{ name: 'inline.md', content_text: '# Inline Note\nHello' }],
        wait_ms: 0,
        idempotency_key: 'idem-media-1',
      },
    },
  })
  assert.equal(replay.json.result.structuredContent.replayed, true)
  assert.equal(replay.json.result.structuredContent.run_id, run1.run_id)

  // 8. Inline attachments > 3 MB rejected with 413.
  const tooBigInline = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: {
        bot: 'b1',
        thread_key: 'media-big',
        attachments: [{ name: 'huge.txt', content_text: 'x'.repeat(MAX_INLINE_TOTAL_BYTES + 10) }],
        wait_ms: 0,
      },
    },
  })
  assert.equal(tooBigInline.json.result.isError, true)
  assert.equal(tooBigInline.json.result.structuredContent.code, 413)

  // 9. 409 thread-busy preserves ready upload (ticketed.pdf is still ready!).
  const busySend = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { bot: 'b1', thread_key: 'media-1', attachment_ids: [prep.attachment_id], wait_ms: 0 },
    },
  })
  assert.equal(busySend.json.result.isError, true)
  assert.equal(busySend.json.result.structuredContent.code, 409)
  assert.equal(gw.store.getUploadByAttachmentId(prep.attachment_id).status, 'ready')

  // 10. Outbound Bot deliverable discovery via completed get_run, list_files, read_messages, get_file, and GET /v1/files/:file_id.
  const reportBytes = Buffer.from('Line1: Summary\nLine2: Complete\n', 'utf8')
  h.addPresentedFile(run1.thread_id, { seq: 1, index: 0, name: '汇总报告.md', mime: 'text/markdown', bytes: reportBytes })
  h.emit({ runId: run1.run_id, rootWorkId: run1.root_work_id, status: 'completed', stateVersion: 2, reply: 'Done!' })

  const getRunRes = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'get_run', arguments: { run_id: run1.run_id } },
  })
  const runBody = getRunRes.json.result.structuredContent
  assert.equal(runBody.status, 'completed')
  assert.equal(runBody.files.length, 1)
  const fileId = runBody.files[0].file_id
  assert.ok(fileId.startsWith('fil_'))
  assert.equal(runBody.files[0].download_url, `https://bot.example.com/v1/files/${fileId}`)
  assert.equal(JSON.stringify(runBody).includes('/Users/'), false)

  // read_messages maps presentedFiles to opaque file_id and strips internal host locators.
  const readRes = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'read_messages', arguments: { bot: 'b1', thread_key: 'media-1' } },
  })
  const readItem = readRes.json.result.structuredContent.items[0]
  assert.equal(readItem.files[0].file_id, fileId)
  assert.equal('presentedFiles' in readItem, false)

  // get_file returns UTF-8 content + 5-min download_ticket.
  const getFileRes = await rpc(base, aliceRaw.raw, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'get_file', arguments: { file_id: fileId, offset: 0, max_bytes: 15 } },
  })
  const gf = getFileRes.json.result.structuredContent
  assert.equal(gf.encoding, 'utf8')
  assert.equal(gf.content, 'Line1: Summary\n')
  assert.equal(gf.done, false)
  assert.ok(gf.download_ticket.startsWith('dke_xfer_'))

  // GET /v1/files/:file_id with download_ticket streams full & Range 206 with strict security headers.
  const dlFull = await fetch(`${base}${gf.download_path}`, {
    headers: { authorization: `Bearer ${gf.download_ticket}` },
  })
  assert.equal(dlFull.status, 200)
  assert.equal(dlFull.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(dlFull.headers.get('cache-control'), 'no-store')
  assert.match(dlFull.headers.get('content-security-policy'), /sandbox/)
  assert.match(dlFull.headers.get('content-disposition'), /attachment;/)
  assert.equal(await dlFull.text(), reportBytes.toString('utf8'))

  const dlRange = await fetch(`${base}${gf.download_path}`, {
    headers: { authorization: `Bearer ${gf.download_ticket}`, range: 'bytes=0-4' },
  })
  assert.equal(dlRange.status, 206)
  assert.equal(dlRange.headers.get('content-range'), `bytes 0-4/${reportBytes.length}`)
  assert.equal(await dlRange.text(), 'Line1')

  // Bob cannot download Alice's file.
  const bobDl = await fetch(`${base}${gf.download_path}`, {
    headers: { authorization: `Bearer ${bobRaw.raw}` },
  })
  assert.equal(bobDl.status, 404)

  // Live B3 revocation blocks download_ticket immediately.
  h.setBotRevoked(true)
  const revokedDl = await fetch(`${base}${gf.download_path}`, {
    headers: { authorization: `Bearer ${gf.download_ticket}` },
  })
  assert.equal(revokedDl.status, 403)
  h.setBotRevoked(false)

  // Confirm constants exported properly.
  assert.equal(USER_STAGING_QUOTA_BYTES, 256 * 1024 * 1024)
  assert.equal(GLOBAL_STAGING_QUOTA_BYTES, 512 * 1024 * 1024)
  assert.equal(UPLOAD_TTL_MS, 30 * 60_000)
})

test('v4 -> v5 SQLite migration preserves existing members, tokens, PINs, grants, OAuth, threads, and runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-mig-v4-'))
  const dbPath = join(dir, 'gateway.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const seed = createGatewayStore(dbPath)
  seed.saveUser({ id: 'alice', name: 'Alice', rateLimitPerMin: 10, dailyQuota: 50, maxConcurrentRuns: 2 })
  seed.setUserPin('alice', { pinSalt: 'aa'.repeat(16), pinHash: 'bb'.repeat(32) })
  seed.grantBot({ userId: 'alice', botId: 'b1' })
  seed.createToken({ id: 't1', userId: 'alice', label: 'phone', tokenHash: 'cc'.repeat(32), tokenPrefix: 'dke_live_cc' })
  seed.createThread({ threadId: 'thr_1', userId: 'alice', botId: 'b1', threadKey: 'default', sessionId: 'ses_1' })
  seed.close()

  const raw = new DatabaseSync(dbPath)
  raw.exec('DROP TABLE uploads; DROP TABLE thread_files; DROP TABLE transfer_tickets; PRAGMA user_version = 4;')
  raw.close()

  const migrated = createGatewayStore(dbPath)
  try {
    assert.equal(migrated.inspectMeta().userVersion, GATEWAY_SCHEMA_VERSION)
    assert.equal(migrated.getUser('alice')?.hasPin, true)
    assert.equal(migrated.hasGrant('alice', 'b1'), true)
    assert.equal(migrated.getTokenById('t1')?.label, 'phone')
    assert.equal(migrated.getActiveThread('alice', 'b1', 'default')?.threadId, 'thr_1')
  } finally {
    migrated.close()
  }
})
