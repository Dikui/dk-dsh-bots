import test from 'node:test'
import assert from 'node:assert/strict'

import {
  X_PUBLIC_TOOL_NAMES,
  X_TOOL_NAMES,
  formatPosts,
  formatUser,
  formatThread,
  formatDms,
  createXConnector,
} from '../src/x/index.js'

import {
  X_BEARER_SECRET,
  X_ACCESS_SECRET,
  isPinnedXApiBase,
  createPkcePair,
  buildXAuthorizeUrl,
  exchangeXAuthCode,
} from '../src/x/api.js'

import {
  isAllowedInstallUrl,
  isAllowedAuthUrl,
  parseGrokDeviceOutput,
} from '../src/x/installer.js'

import {
  isDroppedEnvKey,
} from '../src/x/platform-env.js'

import {
  buildSearchPostsQuery,
  buildGetUserQuery,
  buildGetThreadQuery,
  normalizePostTarget,
  validateModelName,
  validateCommandPath,
  buildHeadlessGrokEnv,
} from '../src/x/runner.js'

test('X tool names, formatting helpers, and API payloads work cleanly', () => {
  assert.deepEqual(X_PUBLIC_TOOL_NAMES, ['x_search_posts', 'x_get_user', 'x_get_thread'])
  assert.ok(X_TOOL_NAMES.includes('x_send_dm'))
  assert.ok(X_TOOL_NAMES.includes('x_get_home_timeline'))
  assert.ok(X_TOOL_NAMES.includes('x_post_tweet'))
  assert.equal(X_TOOL_NAMES.length, 14)

  const postsText = formatPosts({
    posts: [{
      handle: 'alice',
      author: 'Alice',
      text: 'Shipping standalone connector package!',
      date: '2026-12-18',
      metrics: '5 likes',
      url: 'https://x.com/alice/status/101',
    }],
  })
  assert.match(postsText, /@alice/)
  assert.match(postsText, /Shipping standalone connector package!/)

  const userText = formatUser({
    id: 'u1',
    handle: 'alice',
    name: 'Alice',
    bio: 'Systems builder',
    followers: '120',
    following: '30',
    postsCount: '45',
  })
  assert.match(userText, /Alice/)
  assert.match(userText, /@alice/)
  assert.match(userText, /Systems builder/)

  const threadText = formatThread({
    author: '@alice',
    url: 'https://x.com/alice/status/101',
    posts: [
      { handle: 'alice', text: 'Root post' },
      { handle: 'bob', text: 'Reply post' },
    ],
  })
  assert.match(threadText, /Root post/)
  assert.match(threadText, /Reply post/)

  const dmsText = formatDms({
    messages: [{ senderHandle: 'alice', senderName: 'Alice', text: 'Hi DM', conversationId: 'conv1' }],
  })
  assert.match(dmsText, /Hi DM/)
})

test('createXConnector registers API-mode public tools, OAuth-mode full tools, and filters readOnly', async () => {
  const registered = new Map()
  const secrets = new Map([
    [X_BEARER_SECRET, 'app-bearer-123'],
    [X_ACCESS_SECRET, 'user-oauth-123'],
  ])

  const xApp = createXConnector({
    state: { connectors: { x: { enabled: true, mode: 'api' } } },
    secretValues: secrets,
    addTeamTool: (t) => registered.set(t.name, t),
    removeTeamTool: (n) => registered.delete(n),
    fetch: async () => new Response(JSON.stringify({
      data: [{ id: 'p1', text: 'Hello X', author_id: 'u1' }],
      includes: { users: [{ id: 'u1', username: 'alice', name: 'Alice' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  })

  try {
    await xApp.ready
    assert.deepEqual([...registered.keys()].sort(), [...X_PUBLIC_TOOL_NAMES].sort())
    const searchTool = registered.get('x_search_posts')
    assert.equal(searchTool.parameters.type, 'object')
    assert.ok('query' in searchTool.parameters.properties)

    const userTool = registered.get('x_get_user')
    assert.deepEqual(userTool.parameters.required, ['handle'])
    await assert.rejects(() => userTool.execute({}), /handle is required/)

    const searchRes = await searchTool.execute({ query: 'connectors', limit: 10 })
    assert.match(searchRes, /Hello X/)
  } finally {
    await xApp.dispose()
    registered.clear()
  }

  const xOAuth = createXConnector({
    state: {
      connectors: {
        x: {
          enabled: true,
          mode: 'oauth',
          userId: 'u1',
          account: '@alice',
          includeDms: true,
          scopes: [
            'tweet.read',
            'tweet.write',
            'users.read',
            'follows.read',
            'like.write',
            'bookmark.read',
            'bookmark.write',
            'dm.read',
            'dm.write',
          ],
        },
      },
    },
    secretValues: secrets,
    addTeamTool: (t) => registered.set(t.name, t),
    removeTeamTool: (n) => registered.delete(n),
  })

  try {
    await xOAuth.ready
    assert.deepEqual([...registered.keys()].sort(), [...X_TOOL_NAMES].sort())
    const postTool = registered.get('x_post_tweet')
    assert.equal(postTool.parameters.type, 'object')
    assert.ok(postTool.parameters.required.includes('text'))
    await assert.rejects(() => postTool.execute({}), /text is required/)

    await xOAuth.set({ readOnly: true })
    assert.equal(registered.has('x_post_tweet'), false)
    assert.equal(registered.has('x_send_dm'), false)
    assert.equal(registered.has('x_like_post'), false)
    assert.equal(registered.has('x_search_posts'), true)
    assert.equal(registered.has('x_get_home_timeline'), true)
  } finally {
    await xOAuth.dispose()
  }
})

test('X API helpers validate pinned hosts, build queries, and execute PKCE OAuth exchange', async () => {
  assert.equal(isPinnedXApiBase('https://api.x.com/2'), true)
  assert.equal(isPinnedXApiBase('http://api.x.com/2'), false)
  assert.equal(isPinnedXApiBase('https://evil.example.com/2'), false)

  const q = buildSearchPostsQuery({ query: 'mcp', limit: 20, sort: 'Latest' })
  assert.match(q.prompt, /mcp/)

  const uq = buildGetUserQuery({ handle: '@alice', limit: 5 })
  assert.match(uq.prompt, /@alice/)

  const tq = buildGetThreadQuery({ urlOrId: '1234567890', maxReplies: 15 })
  assert.match(tq.prompt, /1234567890/)

  assert.deepEqual(normalizePostTarget('https://x.com/alice/status/1234567890'), {
    id: '1234567890',
    url: 'https://x.com/alice/status/1234567890',
  })
  assert.deepEqual(normalizePostTarget('1234567890'), {
    id: '1234567890',
    url: 'https://x.com/i/web/status/1234567890',
  })

  const pkce = createPkcePair()
  const authUrl = buildXAuthorizeUrl({
    clientId: 'x-cid-1',
    redirectUri: 'http://127.0.0.1:56122/callback',
    state: 'st-1',
    codeChallenge: pkce.challenge,
  })
  assert.match(authUrl, /^https:\/\/x\.com\/i\/oauth2\/authorize\?/)
  assert.equal(new URL(authUrl).searchParams.get('code_challenge_method'), 'S256')

  const tokens = await exchangeXAuthCode({
    clientId: 'x-cid-1',
    code: 'xcode-1',
    codeVerifier: pkce.verifier,
    redirectUri: 'http://127.0.0.1:56122/callback',
    fetchImpl: async (_url, init) => {
      const form = new URLSearchParams(init.body)
      assert.equal(form.get('code'), 'xcode-1')
      assert.equal(form.get('code_verifier'), pkce.verifier)
      return new Response(JSON.stringify({ access_token: 'x-access-1', refresh_token: 'x-refresh-1', expires_in: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  assert.equal(tokens.accessToken, 'x-access-1')
  assert.equal(tokens.refreshToken, 'x-refresh-1')
})

test('X runner & installer enforce URL allowlists, command validation, env isolation, and device code parsing', () => {
  assert.equal(isAllowedInstallUrl('https://x.ai/cli/v1/grok.tar.gz'), true)
  assert.equal(isAllowedInstallUrl('https://storage.googleapis.com/grok-build-public-artifacts/cli/v1/grok.tar.gz'), true)
  assert.equal(isAllowedInstallUrl('http://x.ai/cli/v1/grok.tar.gz'), false)
  assert.equal(isAllowedInstallUrl('https://github.com/foo/bar'), false)
  assert.equal(isAllowedInstallUrl('https://evil.example.com/install.sh'), false)

  assert.equal(isAllowedAuthUrl('https://accounts.x.ai/device'), true)
  assert.equal(isAllowedAuthUrl('https://evil.example.com/device'), false)

  const parsedDevice = parseGrokDeviceOutput('\x1b[32mOpen https://accounts.x.ai/device\nEnter code:\n  WXYZ-1234\x1b[0m\n')
  assert.equal(parsedDevice.verificationUri, 'https://accounts.x.ai/device')
  assert.equal(parsedDevice.userCode, 'WXYZ-1234')

  assert.equal(validateModelName('grok-3-mini'), 'grok-3-mini')
  assert.throws(() => validateModelName('bad model; rm -rf'), /valid/i)
  assert.equal(validateCommandPath('/usr/local/bin/grok'), '/usr/local/bin/grok')
  assert.throws(() => validateCommandPath('relative/grok;id'), /invalid|control/i)

  assert.throws(() => buildHeadlessGrokEnv({ PATH: '/usr/bin' }), /dedicated GROK_HOME/)
  assert.equal(isDroppedEnvKey('OPENAI_API_KEY'), true)
  assert.equal(isDroppedEnvKey('DSH_HOME'), true)
  assert.equal(isDroppedEnvKey('DEEPSEEK_API_KEY'), true)
  assert.equal(isDroppedEnvKey('GIT_CONFIG_PARAMETERS'), true)
  assert.equal(isDroppedEnvKey('PATH'), false)

  const env = buildHeadlessGrokEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/home',
    OPENAI_API_KEY: 'must-be-dropped',
    DS_BOT_SECRET: 'must-be-dropped',
    DSH_TOKEN: 'must-be-dropped',
    DEEPSEEK_API_KEY: 'must-be-dropped',
    GIT_CONFIG_PARAMETERS: "'foo=bar'",
    GROK_MEMORY: '1',
  }, '/tmp/isolated-grok-home')
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.DS_BOT_SECRET, undefined)
  assert.equal(env.DSH_TOKEN, undefined)
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined)
  assert.equal(env.GROK_MEMORY, '0')
  assert.equal(env.GROK_HOME, '/tmp/isolated-grok-home')
  assert.equal(env.PATH, '/usr/bin:/bin')
})
