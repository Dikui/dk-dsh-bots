import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MAIL_TOOL_NAMES,
  PRESETS,
  IMAP_ID,
  presetOf,
  mailSecretName,
  htmlToText,
  parseAddresses,
  allAddressesAllowed,
  formatMailSearchRows,
  formatMailMessages,
  createMailConnector,
} from '../src/mail/index.js'
import { connectImap, connectGmail } from '../src/mail/transport.js'

test('mail presets, secret naming, address parser, and allowlist rules work as expected', () => {
  assert.deepEqual(IMAP_ID, { name: 'ds-bot', version: '0.1', vendor: 'DS Bot' })
  assert.ok(Array.isArray(PRESETS) && PRESETS.length >= 4)

  const qq = presetOf('alice@qq.com')
  assert.ok(qq)
  assert.equal(qq.imap.host, 'imap.qq.com')
  assert.equal(presetOf('bob@foxmail.com')?.id, 'qq')
  assert.equal(presetOf('carol@163.com')?.imap.host, 'imap.163.com')
  assert.equal(presetOf('dan@gmail.com')?.id, 'gmail')
  assert.equal(presetOf('eve@custom-company.org'), undefined)

  const sec = mailSecretName('Alice.Smith+Work@Example-Company-Very-Long-Domain.com', 'PASSWORD')
  assert.ok(sec.startsWith('MAIL_'))
  assert.ok(sec.endsWith('_PASSWORD'))
  assert.ok(sec.length <= 64)
  assert.match(sec, /^[A-Z0-9_]+$/)

  assert.deepEqual(
    parseAddresses('Alice <alice@example.com>, Bob@Corp.IO; "Carol, Jr." <carol@example.org>'),
    ['alice@example.com', 'bob@corp.io', 'carol@example.org'],
  )

  assert.equal(allAddressesAllowed('a@example.com', '', '', ['a@example.com']), true)
  assert.equal(allAddressesAllowed('a@example.com', 'b@corp.io', '', ['a@example.com', 'b@corp.io']), true)
  assert.equal(allAddressesAllowed('a@evil.com', '', '', ['a@example.com']), false)
  assert.equal(allAddressesAllowed('', '', '', ['a@example.com']), false)
})

test('htmlToText strips scripts/styles, decodes entities, and normalizes paragraphs', () => {
  const html = [
    '<html><head><style>.x{color:red}</style><script>alert(1)</script></head>',
    '<body><div>Hello &amp; welcome<br/>Line 2</div>',
    '<p>Item &quot;A&quot; &#39;B&#39; &lt;tag&gt;</p>',
    '<ul><li>First</li><li>Second</li></ul></body></html>',
  ].join('')
  const out = htmlToText(html)
  assert.ok(!out.includes('alert(1)'))
  assert.ok(!out.includes('color:red'))
  assert.match(out, /Hello & welcome\nLine 2/)
  assert.match(out, /Item "A" 'B' <tag>/)
  assert.match(out, /First\nSecond/)
})

test('formatMailSearchRows and formatMailMessages produce readable output', () => {
  const searchOut = formatMailSearchRows([
    {
      uid: 42,
      date: '2026-12-18T00:00:00Z',
      from: 'boss@example.com',
      to: 'me@example.com',
      subject: 'Quarter review',
      seen: false,
      flagged: true,
    },
  ])
  assert.match(searchOut, /\[42\]/)
  assert.match(searchOut, /\(unread\)/)
  assert.match(searchOut, /Quarter review/)

  const readOut = formatMailMessages([
    {
      subject: 'Quarter review',
      from: 'boss@example.com',
      to: 'me@example.com',
      date: '2026-12-18T00:00:00Z',
      text: 'Please check the attached sheet.',
      attachments: [{ filename: 'q4.csv', size: 120 }],
    },
  ], ['q4.csv'])
  assert.match(readOut, /Subject: Quarter review/)
  assert.match(readOut, /Please check the attached sheet/)
  assert.match(readOut, /q4\.csv \(120 bytes\)/)
  assert.match(readOut, /Saved attachments: q4\.csv/)
})

test('connectImap closes client on handshake error and connectGmail refreshes token on 401', async () => {
  let closed = false
  class FailingImapFlow {
    on() {}
    async connect() { throw new Error('AUTH failed') }
    async logout() {}
    close() { closed = true }
  }
  const fakeNodemailer = {
    createTransport: () => ({ on() {}, verify: async () => {}, close() {} }),
  }
  await assert.rejects(
    () => connectImap(
      {
        address: 'a@b.c',
        imap: { host: 'imap.example.com', port: 993, secure: true },
        smtp: { host: 'smtp.example.com', port: 465, secure: true },
      },
      { password: 'p', modules: { ImapFlow: FailingImapFlow, nodemailer: fakeNodemailer } },
    ),
    /AUTH failed/,
  )
  assert.equal(closed, true)

  let refreshCount = 0
  let currentTok = 'tok-old'
  let authHeaderSeen
  const gmail = connectGmail(
    { address: 'me@gmail.com' },
    {
      token: () => currentTok,
      refresh: async () => {
        refreshCount++
        currentTok = 'tok-new'
        return true
      },
      fetch: async (url, init) => {
        authHeaderSeen = init.headers.Authorization
        if (authHeaderSeen === 'Bearer tok-old') {
          return new Response('unauthorized', { status: 401 })
        }
        if (String(url).includes('/messages/m1')) {
          return new Response(JSON.stringify({
            id: 'm1',
            threadId: 't1',
            labelIds: ['UNREAD'],
            payload: {
              headers: [
                { name: 'Subject', value: 'Gmail hello' },
                { name: 'From', value: 'sender@example.com' },
                { name: 'To', value: 'me@gmail.com' },
              ],
            },
          }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    },
  )

  const res = await gmail.search({})
  assert.equal(refreshCount, 1)
  assert.equal(authHeaderSeen, 'Bearer tok-new')
  assert.deepEqual(res.map((r) => r.uid), ['m1'])
})

test('createMailConnector registers mail tools, enforces readOnly and approval/rule-revocation send guards', async () => {
  const registered = new Map()
  let readOnlyMode
  const secretsStore = new Map([
    [mailSecretName('me@example.com', 'PASSWORD'), 'app-pass'],
  ])
  const state = {
    connectors: {
      mail: {
        accounts: {
          work: {
            id: 'work',
            address: 'me@example.com',
            provider: 'custom',
            imap: { host: 'imap.example.com', port: 993, secure: true },
            smtp: { host: 'smtp.example.com', port: 465, secure: true },
          },
        },
        allowedRecipients: ['coworker@example.com'],
        noDraftFor: [],
      },
    },
  }

  const sentMessages = []
  const savedDrafts = []

  const mail = createMailConnector({
    state,
    readOnly: () => readOnlyMode,
    secretValues: secretsStore,
    addTeamTool: (tool) => registered.set(tool.name, tool),
    removeTeamTool: (name) => registered.delete(name),
    connect: async () => ({
      kind: 'imap',
      usable: true,
      close: async () => {},
      search: async () => [{
        uid: '10',
        folder: 'INBOX',
        from: 'coworker@example.com',
        to: 'me@example.com',
        subject: 'Hello Team',
        date: '2026-12-18T01:00:00Z',
        seen: false,
        flagged: false,
      }],
      read: async () => ({
        messages: [{
          uid: '10',
          folder: 'INBOX',
          subject: 'Hello Team',
          from: 'coworker@example.com',
          to: 'me@example.com',
          date: '2026-12-18T01:00:00Z',
          text: 'Message body!',
          attachments: [],
        }],
      }),
      draft: async (draft) => {
        savedDrafts.push(draft)
        return { folder: 'Drafts', id: 1 }
      },
      send: async (msg) => {
        sentMessages.push(msg)
        return { messageId: '<msg-1@example.com>' }
      },
      update: async () => {},
    }),
  })

  try {
    assert.deepEqual([...registered.keys()].sort(), [...MAIL_TOOL_NAMES].sort())

    const searchOut = await registered.get('mail_search').execute({ text: 'Hello' })
    assert.match(searchOut, /\[10\].*Hello Team/)

    const readOut = await registered.get('mail_read').execute({ uid: '10' })
    assert.match(readOut, /Subject: Hello Team/)
    assert.match(readOut, /Message body!/)

    const draftOut = await registered.get('mail_draft').execute({
      to: 'coworker@example.com',
      subject: 'Re: Hello',
      body: 'Draft text',
    })
    assert.match(draftOut, /Draft saved/)
    assert.equal(savedDrafts.length, 1)

    // External recipient not on allowlist returns send approval card instead of sending
    const cardOut = await registered.get('mail_send').execute({
      to: 'outsider@evil.org',
      subject: 'Hi',
      body: 'Needs confirmation',
    })
    assert.match(cardOut, /send card/i)
    assert.equal(sentMessages.length, 0)

    const pendingReq = state.mailRequests.default.at(-1)
    assert.equal(pendingReq.status, 'pending')

    // User approves via transactional mail-send-answer endpoint
    await mail.endpoint('mail-send-answer', { requestId: pendingReq.id, choice: 'send' })
    assert.equal(sentMessages.length, 1)
    assert.equal(sentMessages[0].to, 'outsider@evil.org')

    // Allowlisted recipient sends immediately without pending card
    const allowOut = await registered.get('mail_send').execute({
      to: 'coworker@example.com',
      subject: 'Confirmed',
      body: 'Approved body',
    })
    assert.match(allowOut, /Sent "Confirmed"/)
    assert.equal(sentMessages.length, 2)

    // Read-only mode blocks sending and mail-send-answer execution
    readOnlyMode = 'Read-only mode enabled'
    const roOut = await registered.get('mail_send').execute({
      to: 'coworker@example.com',
      subject: 'Blocked in RO',
      body: 'Should not send',
    })
    assert.match(roOut, /No card can be shown now/)
    assert.equal(sentMessages.length, 2)
    await assert.rejects(
      () => mail.endpoint('mail-send-answer', { requestId: 'any', choice: 'send' }),
      /Read-only mode enabled/,
    )
  } finally {
    await mail.dispose()
  }
})
