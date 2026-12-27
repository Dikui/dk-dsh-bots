import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRtBackend } from '../src/host/bots-service.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeAttachments } from './fake-ctx.js'

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

test('sendExternalMessage ingests images/files via ctx.attachments and persists files in openExternalRootWork', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-ext-att-'))
  const db = openCoordinationDb({ path: join(dir, 'coordination.sqlite') })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const imgPath = join(dir, 'shot.png')
  const pdfPath = join(dir, 'doc.pdf')
  writeFileSync(imgPath, PNG_1X1)
  writeFileSync(pdfPath, Buffer.from('%PDF-1.4\nhello\n%%EOF\n'))

  const attStore = fakeAttachments(dir)
  const emitted = []
  const state = {
    bots: {
      ext1: { id: 'ext1', name: 'Helper', role: 'Help', isMain: false, externalAccess: true },
    },
    externalSessions: {},
  }
  const rt = {
    state,
    coordDb: db,
    externalOwners: new Map(),
    botOf: id => state.bots[id],
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 1, serial: 1 }),
    save: async () => {},
    externalAddress: tid => `ext:${tid}`,
    emitExternalRunChanged: ev => emitted.push(ev),
    real: async p => realpathSync(p),
    inData: async () => false,
  }
  const ctx = {
    get: name => (name === 'attachments' ? attStore : undefined),
    on: () => () => {},
    sessionController: { events: async () => ({ records: [], hasMore: false }) },
  }
  rt.ctx = ctx
  rt.load = async () => {}
  const svc = createRtBackend(rt)
  const thread = await svc.ensureExternalThread({ threadId: 'thr_att', botId: 'ext1', callerId: 'alice', threadKey: 'default' })
  const res = await svc.sendExternalMessage({
    runId: 'run_att_1',
    rootWorkId: 'w_ext_run_att_1',
    threadId: thread.threadId,
    botId: 'ext1',
    callerId: 'alice',
    requestId: 'req_att_1',
    text: '',
    attachments: [
      { kind: 'image', name: 'shot.png', mime: 'image/png', path: imgPath },
      { kind: 'file', name: 'doc.pdf', mime: 'application/pdf', path: pdfPath },
    ],
  })

  assert.equal(res.admittedAttachments.images.length, 1)
  assert.equal(res.admittedAttachments.files.length, 1)
  assert.equal(res.admittedAttachments.images[0].mediaType, 'image/png')
  assert.equal(res.admittedAttachments.files[0].name, 'doc.pdf')

  const msgs = db.listInbox('w_ext_run_att_1')
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].payload.images.length, 1)
  assert.equal(msgs[0].payload.files.length, 1)
  assert.equal(emitted.length, 1)
})

test('listExternalThreadFiles and openExternalThreadFile expose deliverables/attachments and block rt.inData paths', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dk-ext-files-'))
  const dataDir = join(dir, 'internal-data')
  const outPath = join(dir, 'report.md')
  const secretPath = join(dir, 'secret.env')
  writeFileSync(outPath, '# Report\nOK\n')
  writeFileSync(secretPath, 'SECRET=1\n')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const attStore = fakeAttachments(dir)
  const pdfRef = await attStore.saveFile({ data: Buffer.from('%PDF-1.4\nbody\n'), name: 'notes.pdf' })
  const imgRef = await attStore.saveImage({ data: PNG_1X1, mediaType: 'image/png', name: 'chart.png' })
  const state = {
    bots: {
      ext1: { id: 'ext1', name: 'Helper', role: 'Help', isMain: false, externalAccess: true },
    },
    externalSessions: {
      thr_1: {
        threadId: 'thr_1',
        botId: 'ext1',
        callerId: 'alice',
        threadKey: 'default',
        sessionId: 'ses_1',
        createdAt: 100,
      },
    },
  }
  const events = [
    {
      seq: 1,
      time: 100,
      type: 'user/message',
      data: { content: [{ type: 'image', attachment: imgRef }, { type: 'file', attachment: pdfRef }] },
    },
    {
      seq: 2,
      time: 200,
      type: 'deliverables/presented',
      data: {
        files: [
          { path: outPath, name: 'report.md' },
          { path: secretPath, name: 'secret.env' },
        ],
      },
    },
  ]
  const rt = {
    state,
    botOf: id => state.bots[id],
    resolveAgent: async () => ({ session: { seq: 3 } }),
    real: async p => realpathSync(p),
    inData: async p => p === realpathSync(secretPath) || p.startsWith(dataDir),
  }
  const ctx = {
    get: name => (name === 'attachments' ? attStore : undefined),
    on: () => () => {},
    sessionController: {
      events: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
  }
  rt.ctx = ctx
  rt.load = async () => {}
  const svc = createRtBackend(rt)
  const listed = await svc.listExternalThreadFiles('ext1', { threadId: 'thr_1' })
  assert.equal(listed.files.length, 3)
  assert.equal(listed.files.some(f => f.name === 'secret.env'), false)
  assert.equal(JSON.stringify(listed).includes(outPath), false)

  const report = listed.files.find(f => f.name === 'report.md')
  const opened = await svc.openExternalThreadFile('ext1', {
    threadId: 'thr_1',
    sourceKind: report.sourceKind,
    sessionId: report.sessionId,
    seq: report.seq,
    index: report.index,
  })
  assert.equal((await opened.readRange(0, 100)).toString('utf8'), '# Report\nOK\n')

  await assert.rejects(
    () => svc.openExternalThreadFile('ext1', {
      threadId: 'thr_1',
      sourceKind: 'presented',
      sessionId: 'ses_1',
      seq: 2,
      index: 1,
    }),
    err => err?.status === 403,
  )

  const pdfMeta = listed.files.find(f => f.name === 'notes.pdf')
  const openedPdf = await svc.openExternalThreadFile('ext1', {
    threadId: 'thr_1',
    sourceKind: pdfMeta.sourceKind,
    sessionId: pdfMeta.sessionId,
    attachmentId: pdfMeta.attachmentId,
  })
  assert.equal((await openedPdf.readRange(0, 100)).toString('utf8'), '%PDF-1.4\nbody\n')

  const imgMeta = listed.files.find(f => f.name === 'chart.png')
  const openedImg = await svc.openExternalThreadFile('ext1', {
    threadId: 'thr_1',
    sourceKind: imgMeta.sourceKind,
    sessionId: imgMeta.sessionId,
    attachmentId: imgMeta.attachmentId,
  })
  assert.deepEqual(await openedImg.readRange(0, 100), PNG_1X1)
})
