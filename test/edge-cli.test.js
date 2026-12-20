import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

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

