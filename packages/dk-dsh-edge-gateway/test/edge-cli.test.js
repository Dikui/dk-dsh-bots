import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createGatewayStore } from '../src/store.js'

const execFileAsync = promisify(execFile)
const CLI = resolve(import.meta.dirname, '..', 'bin', 'edge-cli.mjs')

test('edge-cli manages enable/disable, users, tokens, grants, threads, connect-info, status, and strips legacy config keys', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Seed legacy config.json with removed feishu/bark/webhook keys.
  writeFileSync(configPath, JSON.stringify({
    enabled: false,
    feishu: { appId: 'cli_old', appSecret: 'legacy_secret_value' },
    bark: { key: 'old_bark' },
    webhook: { url: 'https://old.invalid' },
  }, null, 2))

  const runRaw = (...args) => execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, ...args],
    { encoding: 'utf8' },
  )
  const run = (...args) => JSON.parse(runRaw(...args))

  const enabled = run('enable', '--port', '17999', '--url', 'https://bot.example.com/', '--trusted-proxy')
  assert.equal(enabled.ok, true)
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.port, 17999)
  assert.equal(enabled.publicBaseUrl, 'https://bot.example.com')
  assert.equal(enabled.trustedProxy, true)
  assert.equal('feishu' in enabled, false)
  assert.equal('bark' in enabled, false)
  assert.equal('webhook' in enabled, false)

  const diskCfg = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.equal('feishu' in diskCfg, false)
  assert.equal('bark' in diskCfg, false)
  assert.equal('webhook' in diskCfg, false)

  // Non-HTTPS --url rejected.
  assert.throws(() => runRaw('enable', '--url', 'http://bot.example.com'))

  const user = run('user', 'add', '--id', 'alice', '--name', 'Alice', '--rate', '10', '--daily', '50', '--concurrent', '2')
  assert.equal(user.id, 'alice')
  assert.equal(user.dailyQuota, 50)

  const updatedQuota = run('user', 'quota', '--id', 'alice', '--daily', '0', '--concurrent', '4')
  assert.equal(updatedQuota.dailyQuota, 0)
  assert.equal(updatedQuota.maxConcurrentRuns, 4)

  const created = run('token', 'create', '--user', 'alice', '--label', 'laptop')
  assert.ok(created.token.startsWith('dke_live_'))

  const tokens = run('token', 'list', '--user', 'alice')
  assert.equal(tokens.length, 1)
  assert.equal('token' in tokens[0], false)
  assert.equal('tokenHash' in tokens[0], false)

  const grant = run('grant', 'add', '--user', 'alice', '--bot', 'researcher')
  assert.equal(grant.ok, true)
  assert.equal(run('grant', 'list', '--user', 'alice').length, 1)

  // Seed a thread to verify thread list.
  const store = createGatewayStore(dbPath)
  try {
    store.createThread({ threadId: 'thr_1', userId: 'alice', botId: 'researcher', threadKey: 'default', sessionId: 'ses_1', sessionEpoch: 1 })
  } finally {
    store.close()
  }
  const threads = run('thread', 'list', '--user', 'alice')
  assert.equal(threads.length, 1)
  assert.equal(threads[0].threadId, 'thr_1')

  const connectRaw = runRaw('connect-info', '--user', 'alice')
  assert.equal(connectRaw.includes(created.token), false)
  const connect = JSON.parse(connectRaw)
  assert.equal(connect.mcpUrl, 'https://bot.example.com/mcp')
  assert.match(connect.templates.aiPrompt, /https:\/\/bot\.example\.com\/mcp/)
  assert.match(connect.templates.aiSkill, /^---\nname: dk-bots/m)
  assert.equal(connect.templates.aiPrompt.includes('dke_live_'), false)
  assert.equal(connect.templates.aiSkill.includes('dke_live_'), false)
  assert.equal(connect.templates.claudeCode, 'claude mcp add --transport http dk-bots https://bot.example.com/mcp')
  assert.match(connect.templates.codex, /\[mcp_servers\.dk_bots\]/)
  assert.match(connect.templates.codex, /codex mcp login dk_bots/)
  assert.match(connect.templates.dsh, /@deepseek-ai\/dsh-mcp-client/)
  assert.equal(connect.templates.mcpRemote, 'npx mcp-remote https://bot.example.com/mcp')

  const promptZh = runRaw('connect-info', '--user', 'alice', '--lang', 'zh', '--format', 'prompt')
  assert.equal(promptZh.includes(created.token), false)
  assert.match(promptZh, /请帮我接入一个远程 Bot 服务/)
  assert.match(promptZh, /https:\/\/bot\.example\.com\/mcp/)
  assert.match(promptZh, /\/oauth\/device/)
  assert.match(promptZh, /<YOUR_DKE_LIVE_TOKEN>/)

  const skillEn = runRaw('connect-info', '--user', 'alice', '--lang', 'en', '--format', 'skill')
  assert.equal(skillEn.includes(created.token), false)
  assert.equal(skillEn.includes('dke_live_'), false)
  assert.match(skillEn, /^---\nname: dk-bots/m)
  assert.match(skillEn, /https:\/\/bot\.example\.com\/mcp/)

  const statusRaw = runRaw('status')
  assert.equal(statusRaw.includes(created.token), false)
  const status = JSON.parse(statusRaw)
  assert.equal(status.enabled, true)
  assert.equal(status.users, 1)
  assert.equal(status.tokens, 1)
  assert.equal(status.grants, 1)
  assert.equal(status.threads, 1)
  assert.equal(status.activeRuns, 0)
  assert.equal(status.pendingAccessRequests, 0)
  assert.equal(status.hasAccessPasscode, false)
  assert.equal('pushTargets' in status, false)
  assert.equal('webSessions' in status, false)

  // Passcode set / show / clear via CLI.
  const setRand = run('passcode', 'set', '--random')
  assert.equal(setRand.enabled, true)
  assert.match(setRand.accessPasscode, /^[A-Z0-9]{6}$/)
  assert.equal(run('passcode', 'set', 'TEAM99').accessPasscode, 'TEAM99')
  assert.equal(run('passcode', 'show').accessPasscode, 'TEAM99')
  assert.equal(run('status').hasAccessPasscode, true)
  assert.equal(run('passcode', 'clear').enabled, false)
  assert.equal(run('passcode', 'show').accessPasscode, null)

  // Pending OAuth request approve / deny via CLI.
  const reqStore = createGatewayStore(dbPath)
  try {
    reqStore.createOAuthClient({ clientId: 'cli_test', clientName: 'Test Client', redirectUris: ['http://127.0.0.1:4000/cb'] })
    reqStore.createOAuthRequest({
      requestId: 'req_app',
      clientId: 'cli_test',
      clientName: 'Test Client',
      redirectUri: 'http://127.0.0.1:4000/cb',
      codeChallenge: 'a'.repeat(43),
      applicantName: '张三',
      pollSecretHash: '0'.repeat(64),
      expiresAt: Date.now() + 60_000,
    })
    reqStore.createOAuthRequest({
      requestId: 'req_den',
      clientId: 'cli_test',
      clientName: 'Test Client',
      redirectUri: 'http://127.0.0.1:4000/cb',
      codeChallenge: 'b'.repeat(43),
      applicantName: 'Bob',
      pollSecretHash: '1'.repeat(64),
      expiresAt: Date.now() + 60_000,
    })
  } finally {
    reqStore.close()
  }
  assert.equal(run('request', 'list').length, 2)
  const approved = run('request', 'approve', '--id', 'req_app', '--bot', 'researcher')
  assert.equal(approved.ok, true)
  assert.equal(approved.request.status, 'approved')
  assert.match(approved.user.id, /^member_/)
  const denied = run('request', 'deny', '--id', 'req_den', '--reason', 'nope')
  assert.equal(denied.ok, true)
  assert.equal(denied.request.status, 'denied')

  // Member PIN set and clear via CLI.
  const pinSet = run('user', 'pin', '--id', 'alice', '--pin', '886699')
  assert.deepEqual(pinSet, { ok: true, id: 'alice', hasPin: true })
  const aliceWithPin = run('user', 'list').find(u => u.id === 'alice')
  assert.equal(aliceWithPin.hasPin, true)
  assert.equal('pinHash' in aliceWithPin, false)
  const pinCleared = run('user', 'pin', '--id', 'alice', '--clear')
  assert.deepEqual(pinCleared, { ok: true, id: 'alice', hasPin: false })

  // Zero-token Apple Shortcut builder (unsigned XML always works cross-platform; signed checked on macOS).
  const unsignedOut = join(dir, 'unsigned.shortcut')
  const unsignedRes = run('shortcut', '--out', unsignedOut, '--url', 'https://bot.example.com', '--unsigned')
  assert.equal(unsignedRes.ok, true)
  assert.equal(unsignedRes.signed, false)
  assert.equal(unsignedRes.actionCount, 146)
  const unsignedXml = readFileSync(unsignedOut, 'utf8')
  assert.ok(unsignedXml.includes('share_actions'))
  assert.ok(unsignedXml.indexOf('如何处理这次分享') > 0 && unsignedXml.indexOf('如何处理这次分享') < unsignedXml.indexOf('/v1/uploads?filename='))
  assert.ok(unsignedXml.includes('share_ids') && unsignedXml.includes('"share_action"') && !unsignedXml.includes('复现'))
  assert.ok(unsignedXml.includes('已发送到') && unsignedXml.includes('run_id'))
  assert.equal(unsignedXml.includes('/oauth/device'), true)
  assert.equal(unsignedXml.includes('/v1/uploads?filename='), true)
  assert.equal(unsignedXml.includes('"method":"tools/call"'), true)
  assert.equal(unsignedXml.includes('"arguments":'), true)
  assert.equal(unsignedXml.includes('WFImageContentItem'), true)
  assert.equal(unsignedXml.includes('WFPDFContentItem'), true)
  assert.equal(unsignedXml.includes('WFGenericFileContentItem'), true)
  assert.equal(unsignedXml.includes('https://bot.example.com'), true)
  assert.equal(unsignedXml.includes('dke_live_'), false)
  assert.equal(unsignedXml.includes('is.workflow.actions.getitemtype'), true)
  assert.equal(unsignedXml.includes('is.workflow.actions.gettype'), false)
  const actionIds = [...unsignedXml.matchAll(/<key>WFWorkflowActionIdentifier<\/key>\s*<string>([^<]+)<\/string>/g)].map(m => m[1])
  assert.equal(actionIds.length, unsignedRes.actionCount)
  const allowedActionIds = new Set([
    'is.workflow.actions.appendvariable',
    'is.workflow.actions.ask',
    'is.workflow.actions.choosefromlist',
    'is.workflow.actions.conditional',
    'is.workflow.actions.count',
    'is.workflow.actions.delay',
    'is.workflow.actions.detect.dictionary',
    'is.workflow.actions.dictionary',
    'is.workflow.actions.documentpicker.open',
    'is.workflow.actions.documentpicker.save',
    'is.workflow.actions.downloadurl',
    'is.workflow.actions.exit',
    'is.workflow.actions.format.date',
    'is.workflow.actions.getdevicedetails',
    'is.workflow.actions.getitemfromlist',
    'is.workflow.actions.getitemtype',
    'is.workflow.actions.gettext',
    'is.workflow.actions.getvalueforkey',
    'is.workflow.actions.list',
    'is.workflow.actions.notification',
    'is.workflow.actions.properties.files',
    'is.workflow.actions.repeat.count',
    'is.workflow.actions.repeat.each',
    'is.workflow.actions.setvalueforkey',
    'is.workflow.actions.setvariable',
    'is.workflow.actions.text.combine',
    'is.workflow.actions.text.match',
    'is.workflow.actions.urlencode',
  ])
  const unknownActionIds = [...new Set(actionIds)].filter(id => !allowedActionIds.has(id))
  assert.deepEqual(unknownActionIds, [])

  const genericOut = join(dir, 'generic.shortcut')
  const generic = run('shortcut', '--generic', '--unsigned', '--out', genericOut)
  const genericXml = readFileSync(genericOut, 'utf8')
  assert.equal(generic.publicBaseUrl, null)
  assert.doesNotMatch(genericXml, /bot\.example\.com|dk-bots-token\.txt|dke_live_/)
  assert.match(genericXml, /请输入管理员提供的 DK Bots 网关地址/)
  assert.ok(genericXml.indexOf('is.workflow.actions.hash') > 0 &&
    genericXml.indexOf('is.workflow.actions.hash') < genericXml.indexOf('WFGetFilePath'))
  assert.equal(genericXml.match(/dk-bots-\uFFFC\.txt/g)?.length, 3)
  assert.throws(() => runRaw('shortcut', '--generic', '--url', 'https://bot.example.com', '--out', genericOut))

  if (process.platform === 'darwin' && existsSync('/usr/bin/shortcuts')) {
    const signedOut = join(dir, '导入DKBot.shortcut')
    const signedRes = run('shortcut', '--out', signedOut, '--url', 'https://bot.example.com')
    assert.equal(signedRes.ok, true)
    assert.equal(signedRes.signed, true)
    assert.equal(signedRes.actionCount, unsignedRes.actionCount)
    const signedBytes = readFileSync(signedOut)
    assert.equal(signedBytes.subarray(0, 4).toString('ascii'), 'AEA1')
    assert.equal(signedBytes.includes(Buffer.from('dke_live_')), false)
  }

  assert.equal(run('grant', 'revoke', '--user', 'alice', '--bot', 'researcher').ok, true)
  assert.equal(run('token', 'revoke', '--id', created.id).ok, true)
  assert.equal(run('user', 'disable', '--id', 'alice').enabled, false)
  assert.equal(run('user', 'enable', '--id', 'alice').enabled, true)
  assert.equal(run('disable').enabled, false)

  // Removed legacy commands fail cleanly.
  for (const legacyArgs of [
    ['feishu', 'status'],
    ['push', 'set', '--user', 'alice', '--url', 'https://push.invalid'],
    ['session', 'revoke', '--user', 'alice'],
    ['user', 'bind-feishu', '--id', 'alice', '--open-id', 'ou_123'],
    ['user', 'admin', '--id', 'alice', '--enable'],
  ]) {
    assert.throws(() => runRaw(...legacyArgs))
  }
})

test('concurrent edge-cli invocations safely coordinate SQLite BEGIN IMMEDIATE initialization', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-lock-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  await Promise.all([
    execFileAsync(process.execPath, [CLI, '--db', dbPath, '--config', configPath, 'user', 'add', '--id', 'u1', '--name', 'One']),
    execFileAsync(process.execPath, [CLI, '--db', dbPath, '--config', configPath, 'user', 'add', '--id', 'u2', '--name', 'Two']),
    execFileAsync(process.execPath, [CLI, '--db', dbPath, '--config', configPath, 'status']),
  ])
  const users = JSON.parse(execFileSync(process.execPath, [CLI, '--db', dbPath, '--config', configPath, 'user', 'list'], { encoding: 'utf8' }))
  assert.equal(users.length, 2)
})
