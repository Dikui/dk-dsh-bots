import test from 'node:test'
import assert from 'node:assert/strict'

import {
  GITHUB_CLIENT_ID,
  CATALOG,
  CONNECTOR_CATALOG,
  CATEGORIES,
  entryOf,
  secretPrefix,
  tokenSecretOf,
  refreshSecretOf,
  clientSecretOf,
  keySecretOf,
  envSecretOf,
  customId,
} from '../src/catalog.js'

test('catalog exports CONNECTOR_CATALOG alias, categories, and expected auth definitions', () => {
  assert.equal(CONNECTOR_CATALOG, CATALOG)
  assert.ok(Array.isArray(CATEGORIES) && CATEGORIES.length > 0)
  assert.ok(typeof GITHUB_CLIENT_ID === 'string' && GITHUB_CLIENT_ID.length > 5)

  const github = entryOf('github')
  assert.ok(github)
  assert.equal(github.auth.kind, 'oauth')
  assert.equal(github.auth.client.deviceFlow, true)
  assert.ok(github.remote.url.startsWith('https://'))

  const slack = entryOf('slack')
  assert.ok(slack)
  assert.equal(slack.auth.kind, 'oauth')

  const amap = entryOf('amap')
  assert.ok(amap)
  assert.equal(amap.auth.kind, 'key')

  const x = entryOf('x')
  assert.ok(x)
  assert.equal(x.auth.kind, 'cli')

  const mail = entryOf('mail')
  assert.ok(mail)
  assert.equal(mail.auth.kind, 'none')

  assert.equal(entryOf('does-not-exist'), undefined)
})

test('secret naming helpers follow deterministic upper-snake naming convention', () => {
  assert.equal(secretPrefix('github'), 'CONNECTOR_GITHUB')
  assert.equal(secretPrefix('my-custom_1'), 'CONNECTOR_MY_CUSTOM_1')
  assert.equal(tokenSecretOf('github'), 'GITHUB_TOKEN')
  assert.equal(tokenSecretOf('slack'), 'CONNECTOR_SLACK_TOKEN')
  assert.equal(refreshSecretOf('slack'), 'CONNECTOR_SLACK_REFRESH')
  assert.equal(clientSecretOf('slack'), 'CONNECTOR_SLACK_CLIENT_SECRET')
  assert.equal(keySecretOf('exa'), 'CONNECTOR_EXA_KEY')
  assert.equal(envSecretOf('playwright', 'browser-path'), 'CONNECTOR_PLAYWRIGHT_BROWSER_PATH')
})

test('customId slugifies names, blocks reserved/built-in collisions, and disambiguates taken IDs', () => {
  assert.equal(customId('My Notion Workspace!', new Set()), 'my-notion-workspace')
  assert.equal(customId('!!!', []), 'custom')

  const taken = new Set(['github-x', 'my-app'])
  const ghCustom = customId('GitHub', taken)
  assert.notEqual(ghCustom, 'github')
  assert.notEqual(ghCustom, 'github-x')

  const appCustom = customId('My App', taken)
  assert.notEqual(appCustom, 'my-app')

  const mailCustom = customId('Mail', taken)
  assert.notEqual(mailCustom, 'mail')
})
