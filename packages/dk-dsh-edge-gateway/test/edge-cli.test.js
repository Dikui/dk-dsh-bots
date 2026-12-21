import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const CLI = resolve(import.meta.dirname, '..', 'bin', 'edge-cli.mjs')

test('edge-cli manages enable/disable, users, tokens, grants, push web-url, and status safely', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const run = (...args) => JSON.parse(execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, ...args],
    { encoding: 'utf8' },
  ))

  const enabled = run('enable', '--port', '17999')
  assert.equal(enabled.ok, true)
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.port, 17999)

  const user = run('user', 'add', '--id', 'alice', '--name', 'Alice')
  assert.equal(user.id, 'alice')

  const created = run('token', 'create', '--user', 'alice', '--label', 'iphone')
  assert.ok(created.token.startsWith('dke_live_'))

  const tokens = run('token', 'list', '--user', 'alice')
  assert.equal(tokens.length, 1)
  assert.equal('token' in tokens[0], false)
  assert.equal('tokenHash' in tokens[0], false)

  const grant = run('grant', 'add', '--user', 'alice', '--bot', 'b1', '--shared')
  assert.equal(grant.shared, true)

  const pushSet = run(
    'push', 'set',
    '--user', 'alice',
    '--url', 'https://push.example.com/dev1',
    '--web-url', 'https://bot.example.com/',
  )
  assert.equal(pushSet.webBaseUrl, 'https://bot.example.com')

  const status = run('status')
  assert.equal(status.enabled, true)
  assert.equal(status.users, 1)
  assert.equal(status.tokens, 1)
  assert.equal(status.grants, 1)
  assert.equal(status.pushTargets, 1)
  assert.equal(JSON.stringify(status).includes(created.token), false)

  assert.equal(run('disable').enabled, false)
  assert.equal(run('status').enabled, false)

  const revoked = run('token', 'revoke', '--id', created.id)
  assert.equal(revoked.ok, true)
  assert.equal(run('status').tokens, 0)
})

test('edge-cli manages Feishu credentials and targets without echoing secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-feishu-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const runRaw = (...args) => execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, ...args],
    { encoding: 'utf8' },
  )
  const runAsync = async (...args) => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI, '--db', dbPath, '--config', configPath, ...args],
      { encoding: 'utf8' },
    )
    return stdout
  }
  const run = (...args) => JSON.parse(runRaw(...args))

  const secret = 'fs_super_secret_value_123'
  const setRaw = runRaw(
    'feishu', 'set',
    '--app-id', 'cli_demo_app',
    '--app-secret', secret,
    '--web-url', 'https://bot.example.com/',
  )
  assert.equal(setRaw.includes(secret), false)
  const setJson = JSON.parse(setRaw)
  assert.equal(setJson.ok, true)
  assert.equal(setJson.feishu.appId, 'cli_demo_app')
  assert.equal(setJson.feishu.linkMode, 'web_app')
  assert.equal(setJson.feishu.webBaseUrl, 'https://bot.example.com')
  assert.equal(setJson.feishu.authOnly, true)
  assert.equal(setJson.feishu.hasSecret, true)

  const enableAfterSetRaw = runRaw('enable', '--port', '17988')
  assert.equal(enableAfterSetRaw.includes(secret), false)
  assert.equal(JSON.parse(enableAfterSetRaw).feishu.hasSecret, true)
  const disableAfterSetRaw = runRaw('disable')
  assert.equal(disableAfterSetRaw.includes(secret), false)
  assert.equal(JSON.parse(disableAfterSetRaw).feishu.hasSecret, true)

  const feishuStatusRaw = runRaw('feishu', 'status')
  assert.equal(feishuStatusRaw.includes(secret), false)
  const feishuStatus = JSON.parse(feishuStatusRaw)
  assert.equal(feishuStatus.configured, true)
  assert.equal(feishuStatus.hasSecret, true)

  run('user', 'add', '--id', 'alice', '--name', 'Alice')
  const pushSet = run('push', 'set', '--user', 'alice', '--driver', 'feishu', '--open-id', 'ou_alice123')
  assert.equal(pushSet.driver, 'feishu')
  assert.equal(pushSet.receiveId, 'ou_alice123')
  assert.equal(pushSet.receiveIdType, 'open_id')
  assert.equal(pushSet.privacyMode, 'minimal')
  assert.equal(pushSet.feishuConfigured, true)

  const bound = run('user', 'bind-feishu', '--id', 'alice', '--open-id', 'ou_alice_bound')
  assert.equal(bound.feishuOpenId, 'ou_alice_bound')
  assert.equal(run('user', 'list')[0].feishuOpenId, 'ou_alice_bound')
  const unbound = run('user', 'unbind-feishu', '--id', 'alice')
  assert.equal(unbound.feishuOpenId, null)
  const revokedSess = run('session', 'revoke', '--user', 'alice')
  assert.deepEqual(revokedSess, { ok: true, userId: 'alice', revoked: 0 })

  const allowTokJson = run(
    'feishu', 'set',
    '--app-id', 'cli_demo_app',
    '--app-secret', secret,
    '--web-url', 'https://bot.example.com',
    '--allow-token',
  )
  assert.equal(allowTokJson.feishu.authOnly, false)

  const statusRaw = runRaw('status')
  assert.equal(statusRaw.includes(secret), false)
  assert.equal(JSON.parse(statusRaw).feishuConfigured, true)

  assert.throws(() => runRaw(
    'feishu', 'set',
    '--app-id', 'cli_demo_app',
    '--app-secret', secret,
    '--api-base', 'http://127.0.0.1:9999',
  ))

  // End-to-end CLI push test against a loopback mock Feishu server (async execFile avoids blocking event loop)
  const seenRequests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      seenRequests.push({ url: req.url, auth: req.headers.authorization, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok_cli_test', expire: 7200 }))
      } else {
        res.end(JSON.stringify({ code: 0, msg: 'ok' }))
      }
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise(resolveClose => server.close(resolveClose)))
  const { port } = server.address()

  const setLoopbackRaw = runRaw(
    'feishu', 'set',
    '--app-id', 'cli_demo_app',
    '--app-secret', secret,
    '--api-base', `http://127.0.0.1:${port}`,
    '--web-url', 'https://bot.example.com',
    '--allow-loopback',
  )
  assert.equal(setLoopbackRaw.includes(secret), false)

  const testRaw = await runAsync('push', 'test', '--user', 'alice', '--allow-loopback')
  assert.equal(testRaw.includes(secret), false)
  assert.deepEqual(JSON.parse(testRaw), { ok: true, status: 200 })
  assert.equal(seenRequests.length, 2)
  assert.equal(seenRequests[0].url, '/open-apis/auth/v3/tenant_access_token/internal')
  assert.equal(seenRequests[0].body.app_id, 'cli_demo_app')
  assert.equal(seenRequests[0].body.app_secret, secret)
  assert.equal(seenRequests[1].url, '/open-apis/im/v1/messages?receive_id_type=open_id')
  assert.equal(seenRequests[1].auth, 'Bearer tok_cli_test')
  assert.equal(seenRequests[1].body.receive_id, 'ou_alice123')
  assert.equal(seenRequests[1].body.msg_type, 'interactive')

  const cleared = run('feishu', 'clear')
  assert.equal(cleared.configured, false)
  assert.equal(run('feishu', 'status').configured, false)
  assert.equal(run('status').feishuConfigured, false)
})

test('edge-cli manages feishu auto-provision and unlimited (0) user quotas without echoing secrets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-auto-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const runRaw = (...args) => execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, ...args],
    { encoding: 'utf8' },
  )
  const run = (...args) => JSON.parse(runRaw(...args))

  const secret = 'fs_super_secret_value_123'
  const setRaw = runRaw(
    'feishu', 'set',
    '--app-id', 'cli_demo_app',
    '--app-secret', secret,
    '--web-url', 'https://bot.example.com',
  )
  assert.equal(setRaw.includes(secret), false)

  // Enabling auto-provision without bots fails cleanly
  assert.throws(() => runRaw('feishu', 'auto-provision', '--enable'))

  const enabledRaw = runRaw(
    'feishu', 'auto-provision',
    '--enable',
    '--bots', 'b1, b2, b1',
    '--rate', '0',
    '--daily', '0',
    '--concurrent', '0',
    '--push-privacy', 'minimal',
  )
  assert.equal(enabledRaw.includes(secret), false)
  const enabled = JSON.parse(enabledRaw)
  assert.equal(enabled.ok, true)
  assert.equal(enabled.feishu.autoProvision, true)
  assert.deepEqual(enabled.feishu.defaultBotIds, ['b1', 'b2'])
  assert.equal(enabled.feishu.defaultRateLimitPerMin, 0)
  assert.equal(enabled.feishu.defaultDailyQuota, 0)
  assert.equal(enabled.feishu.defaultMaxConcurrentRuns, 0)
  assert.equal(enabled.feishu.defaultPushPrivacy, 'minimal')

  const statusRaw = runRaw('feishu', 'status')
  assert.equal(statusRaw.includes(secret), false)
  const status = JSON.parse(statusRaw)
  assert.equal(status.autoProvision, true)
  assert.deepEqual(status.defaultBotIds, ['b1', 'b2'])

  const disabledRaw = runRaw('feishu', 'auto-provision', '--disable')
  assert.equal(disabledRaw.includes(secret), false)
  const disabled = JSON.parse(disabledRaw)
  assert.equal(disabled.feishu.autoProvision, false)
  assert.deepEqual(disabled.feishu.defaultBotIds, ['b1', 'b2'])
  assert.equal(disabled.feishu.hasSecret, true)

  const added = run('user', 'add', '--id', 'alice', '--name', 'Alice', '--rate', '0', '--daily', '0', '--concurrent', '0')
  assert.equal(added.rateLimitPerMin, 0)
  assert.equal(added.dailyQuota, 0)
  assert.equal(added.maxConcurrentRuns, 0)

  const tightened = run('user', 'quota', '--id', 'alice', '--rate', '15', '--daily', '50', '--concurrent', '2')
  assert.equal(tightened.rateLimitPerMin, 15)
  assert.equal(tightened.dailyQuota, 50)
  assert.equal(tightened.maxConcurrentRuns, 2)

  const reset = run('user', 'quota', '--id', 'alice', '--rate', '0', '--daily', '0', '--concurrent', '0')
  assert.equal(reset.rateLimitPerMin, 0)
  assert.equal(reset.dailyQuota, 0)
  assert.equal(reset.maxConcurrentRuns, 0)
})

test('edge-cli install/uninstall copies pure addon files, strips DSH bundle metadata, preserves Feishu secret safely, and updates status', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-install-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  const addonDir = join(dir, 'addon')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const runRaw = (...args) => execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, ...args],
    { encoding: 'utf8' },
  )
  const run = (...args) => JSON.parse(runRaw(...args))

  const secret = 'fs_super_secret_value_123'
  runRaw('feishu', 'set', '--app-id', 'cli_demo_app', '--app-secret', secret, '--web-url', 'https://bot.example.com')

  const statusBefore = run('status')
  assert.equal(statusBefore.installed, false)
  assert.equal(statusBefore.addonDir, addonDir)

  const installRaw = runRaw('install', '--port', '17955')
  assert.equal(installRaw.includes(secret), false)
  const installed = JSON.parse(installRaw)
  assert.equal(installed.ok, true)
  assert.equal(installed.installed, true)
  assert.equal(installed.enabled, true)
  assert.equal(installed.port, 17955)
  assert.equal(installed.addonDir, addonDir)
  assert.equal(installed.feishu.hasSecret, true)

  assert.equal(existsSync(join(addonDir, 'index.js')), true)
  assert.equal(existsSync(join(addonDir, 'src', 'server.js')), true)
  assert.equal(existsSync(join(addonDir, 'bin', 'edge-cli.mjs')), true)
  assert.equal(existsSync(join(addonDir, 'cordis.patch.yml')), false)
  assert.equal(lstatSync(addonDir).isSymbolicLink(), false)
  assert.equal(lstatSync(join(addonDir, 'index.js')).isSymbolicLink(), false)
  const addonPkg = JSON.parse(readFileSync(join(addonDir, 'package.json'), 'utf8'))
  assert.equal('dsh' in addonPkg, false)
  const installedMeta = JSON.parse(readFileSync(join(addonDir, '.installed.json'), 'utf8'))
  assert.equal(installedMeta.name, 'dk-dsh-edge-gateway')
  assert.equal(installedMeta.source, 'local')

  const statusAfterInstall = run('status')
  assert.equal(statusAfterInstall.installed, true)
  assert.equal(statusAfterInstall.enabled, true)
  assert.equal(statusAfterInstall.feishuConfigured, true)

  const uninstalled = run('uninstall')
  assert.equal(uninstalled.ok, true)
  assert.equal(uninstalled.installed, false)
  assert.equal(uninstalled.removed, true)
  assert.equal(existsSync(addonDir), false)

  const statusAfterUninstall = run('status')
  assert.equal(statusAfterUninstall.installed, false)
  assert.equal(statusAfterUninstall.enabled, false)
})

test('edge-cli feishu set accepts --app-secret-stdin and DK_EDGE_FEISHU_APP_SECRET without echoing secret', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-stdin-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const secret = 'fs_super_secret_value_123'
  const stdinOut = execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, 'feishu', 'set', '--app-id', 'cli_stdin_app', '--app-secret-stdin', '--web-url', 'https://bot.example.com'],
    { input: `${secret}\n`, encoding: 'utf8' },
  )
  assert.equal(stdinOut.includes(secret), false)
  const stdinJson = JSON.parse(stdinOut)
  assert.equal(stdinJson.ok, true)
  assert.equal(stdinJson.feishu.appId, 'cli_stdin_app')
  assert.equal(stdinJson.feishu.hasSecret, true)

  const envOut = execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, 'feishu', 'set', '--app-id', 'cli_env_app', '--web-url', 'https://bot.example.com'],
    { env: { ...process.env, DK_EDGE_FEISHU_APP_SECRET: secret }, encoding: 'utf8' },
  )
  assert.equal(envOut.includes(secret), false)
  const envJson = JSON.parse(envOut)
  assert.equal(envJson.feishu.appId, 'cli_env_app')
  assert.equal(envJson.feishu.hasSecret, true)
})

test('edge-cli persists user admin toggles and rejects disabled grant targets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-cli-admin-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const runRaw = (...args) => execFileSync(
    process.execPath,
    [CLI, '--db', dbPath, '--config', configPath, ...args],
    { encoding: 'utf8' },
  )
  const run = (...args) => JSON.parse(runRaw(...args))

  run('user', 'add', '--id', 'alice', '--name', 'Alice')
  run('user', 'add', '--id', 'bob', '--name', 'Bob')
  assert.equal(run('user', 'list').find(user => user.id === 'alice').admin, false)

  const enabled = run('user', 'admin', '--id', 'alice', '--enable')
  assert.deepEqual(enabled, { ok: true, id: 'alice', admin: true })
  assert.equal(run('user', 'list').find(user => user.id === 'alice').admin, true)
  assert.equal(run('user', 'list').find(user => user.id === 'bob').admin, false)

  assert.throws(() => runRaw('user', 'admin', '--id', 'alice', '--enable', '--disable'))
  assert.throws(() => runRaw('user', 'admin', '--id', 'ghost', '--enable'))

  const disabled = run('user', 'admin', '--id', 'alice', '--disable')
  assert.deepEqual(disabled, { ok: true, id: 'alice', admin: false })
  assert.equal(run('user', 'list').find(user => user.id === 'alice').admin, false)

  run('user', 'disable', '--id', 'bob')
  assert.throws(() => runRaw('grant', 'add', '--user', 'bob', '--bot', 'b1'))
  assert.throws(() => runRaw('grant', 'add', '--user', 'ghost', '--bot', 'b1'))
})
