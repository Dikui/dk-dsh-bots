import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  EXECUTION_REFUSAL_REASON,
  executionBoundaryGaps,
  executionBoundaryRefusal,
  executionGloballyOpenable,
  isExecutionCandidate,
  webEgressRefusal,
} from '../src/host/execution-boundary.js'

function makeRt(overrides = {}) {
  return {
    chatOwners: new Map([['bot-chat', 'bot'], ['bot-other', 'bot2']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    roomOwners: new Map(),
    externalOwners: new Map(),
    externalPastOwners: new Map(),
    pastOwners: new Map(),
    state: { bots: { bot: { id: 'bot' }, bot2: { id: 'bot2' } }, rooms: {} },
    ctx: { get: () => undefined },
    ...overrides,
  }
}

const exec = (name, id = 'bot-chat', args = {}) => ({
  name,
  agent: { id, session: { id, header: {} } },
  arguments: args,
})

const sandboxAccount = (dir, confine = async () => ({ argv: ['bwrap', '--', 'true'], enforcement: 'full' })) => ({
  describe: async () => ({ runner: 'bwrap', enforcement: 'full' }),
  confine,
})

test('execution candidates cover commands, terminals, jobs, web and worktrees only', () => {
  for (const name of ['bash', 'terminal_send', 'job_output', 'web_fetch', 'web_search', 'enter_worktree', 'exit_worktree']) {
    assert.equal(isExecutionCandidate(name), true, name)
  }
  for (const name of ['read', 'write', 'present', 'skill', 'mcp__x__y', undefined, '']) {
    assert.equal(isExecutionCandidate(name), false, String(name))
  }
})

test('current host without executionRunnerConfines allows execution tools while keeping relay and archived refusals', async () => {
  const rt = makeRt()
  assert.equal(executionBoundaryGaps(rt).length, 0)
  for (const name of ['bash', 'pwsh', 'terminal_open', 'terminal_send', 'web_search', 'web_fetch']) {
    const args = name === 'web_fetch' ? { url: 'https://example.com/' } : {}
    const reason = await executionBoundaryRefusal(rt, 'bot-chat', exec(name, 'bot-chat', args))
    assert.equal(reason, undefined, name)
  }
  assert.match(await executionBoundaryRefusal(rt, 'bot-chat', exec('run_code', 'bot-chat')), /verifiable execution sandbox/)
  // Non-Bot sessions are outside this boundary.
  assert.equal(await executionBoundaryRefusal(rt, 'native-user', exec('bash', 'native-user')), undefined)
  // Relay sessions never run execution tools.
  rt.roomOwners.set('relay-1', 'room-1')
  assert.match(await executionBoundaryRefusal(rt, 'relay-1', exec('bash', 'relay-1')), /relay/)
  // Archived segments keep no execution boundary.
  rt.pastOwners.set('old', { botId: 'bot' })
  assert.match(await executionBoundaryRefusal(rt, 'old', exec('bash', 'old')), new RegExp(EXECUTION_REFUSAL_REASON.slice(0, 30)))
})

test('the verified-runner check can refuse with its own reason and a throw fails closed', async () => {
  const rt = makeRt({ executionRunnerConfines: () => 'seccomp profile not active' })
  assert.equal(executionBoundaryGaps(rt)[0], 'seccomp profile not active')
  const throwing = makeRt({ executionRunnerConfines: () => { throw new Error('probe failed') } })
  assert.match(executionBoundaryGaps(throwing)[0], /could not be evaluated/)
  const yes = makeRt({ executionRunnerConfines: () => true })
  assert.deepEqual(executionBoundaryGaps(yes), [])
  const no = makeRt({ executionRunnerConfines: () => false })
  assert.match(executionBoundaryGaps(no)[0], /verified to confine/)
})

test('global grants never open host-owned job/shell implementations, persistent terminals, web or PTC tools', () => {
  const rt = makeRt({ executionRunnerConfines: () => true })
  for (const name of ['bash', 'pwsh', 'job_list', 'job_kill', 'job_output', 'terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_signal', 'terminal_close', 'web_search', 'web_fetch', 'run_code', 'cua']) {
    assert.equal(executionGloballyOpenable(rt, name), false, name)
  }
  assert.equal(executionGloballyOpenable(rt, 'enter_worktree'), true)
  assert.equal(executionGloballyOpenable(makeRt(), 'enter_worktree'), false)
  assert.equal(executionGloballyOpenable(undefined, 'enter_worktree'), false)
  assert.equal(executionGloballyOpenable(rt, 'read'), false)
})

test('full access and read-only host are refused; foreign jobs are refused, own jobs keep working', async () => {
  const jobs = {
    store: new Map([['own', { id: 'own', owner: 'bot-chat', kind: 'bash', label: 'watch', status: 'running' }]]),
    get: (id, owner) => { const job = jobs.store.get(id); return job?.owner === owner ? job : undefined },
    list: owner => [...jobs.store.values()].filter(job => job.owner === owner),
  }
  const policy = { mode: 'danger-full-access', workspaceRoot: '/tmp' }
  let endpointCalls = 0
  const rt = makeRt({
    executionRunnerConfines: () => true,
    ctx: {
      get: name => name === 'jobs' ? jobs
        : name === 'sandboxPolicy' ? { resolve: () => policy } : undefined,
    },
    jobEndpoint: async () => { endpointCalls += 1; return {} },
  })
  assert.match(await executionBoundaryRefusal(rt, 'bot-chat', exec('bash')), /full access/)
  // Private job tools work without a verified runner; foreign jobs are refused.
  assert.equal(await executionBoundaryRefusal(rt, 'bot-chat', exec('job_list')), undefined)
  assert.match(await executionBoundaryRefusal(rt, 'bot-chat', exec('job_output', 'bot-chat', { job_id: 'foreign' })), /does not belong/)
  assert.equal(await executionBoundaryRefusal(rt, 'bot-chat', exec('job_output', 'bot-chat', { job_id: 'own' })), undefined)
  assert.equal(await executionBoundaryRefusal(rt, 'bot-other', exec('job_kill', 'bot-other', { job_id: 'own' })), 'That background job does not belong to this Bot session.')
  // A relay/archived session cannot use job tools.
  rt.pastOwners.set('old', { botId: 'bot' })
  assert.match(await executionBoundaryRefusal(rt, 'old', exec('job_list', 'old')), /execution boundary/)
  // Kill is refused while the host is read-only; reads stay available.
  const locked = makeRt({ ...rt, readOnly: () => 'Read-only mode is active.' })
  assert.match(await executionBoundaryRefusal(locked, 'bot-chat', exec('job_kill', 'bot-chat', { job_id: 'own' })), /Read-only/)
  assert.equal(await executionBoundaryRefusal(locked, 'bot-chat', exec('job_output', 'bot-chat', { job_id: 'own' })), undefined)
  assert.equal(endpointCalls, 0)
})

test('a verified runner still needs a sandbox provider that confines this policy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bots-exec-'))
  try {
    const policy = { mode: 'workspace-write', workspaceRoot: dir }
    const rt = makeRt({
      executionRunnerConfines: () => true,
      ctx: { get: name => name === 'sandboxPolicy' ? { resolve: () => policy } : undefined },
    })
    assert.match(await executionBoundaryRefusal(rt, 'bot-chat', exec('bash')), /no enforcing sandbox provider/)
    const partial = makeRt({
      executionRunnerConfines: () => true,
      ctx: { get: name => name === 'sandboxPolicy' ? { resolve: () => policy } : name === 'sandbox' ? { describe: async () => ({ runner: 'windows-acl', enforcement: 'partial' }), confine: async () => ({ argv: ['x'], enforcement: 'partial' }) } : undefined },
    })
    assert.match(await executionBoundaryRefusal(partial, 'bot-chat', exec('bash')), /full enforcement/)
    const refusing = makeRt({
      executionRunnerConfines: () => true,
      ctx: { get: name => name === 'sandboxPolicy' ? { resolve: () => policy } : name === 'sandbox' ? sandboxAccount(dir, async () => { throw new Error('SANDBOX_UNAVAILABLE') }) : undefined },
    })
    assert.match(await executionBoundaryRefusal(refusing, 'bot-chat', exec('bash')), /refused to confine/)
    // With a full provider and a verified runner, a command inside the folder
    // opens; the value is re-evaluated on every call.
    let verified = true
    const open = makeRt({
      executionRunnerConfines: () => verified,
      ctx: { get: name => name === 'sandboxPolicy' ? { resolve: () => policy } : name === 'sandbox' ? sandboxAccount(dir) : undefined },
    })
    assert.equal(await executionBoundaryRefusal(open, 'bot-chat', exec('bash')), undefined)
    verified = false
    assert.match(await executionBoundaryRefusal(open, 'bot-chat', exec('bash')), /verified to confine/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a worktree session with shared git metadata is refused, and terminal cwd stays in the folder', async () => {
  const base = await mkdtemp(join(tmpdir(), 'bots-wt-'))
  try {
    const worktree = join(base, 'worktree')
    const gitDir = join(base, 'repo', '.git', 'worktrees', 'wt')
    await mkdir(worktree, { recursive: true })
    await mkdir(gitDir, { recursive: true })
    await writeFile(join(gitDir, 'commondir'), '../..\n')
    const policy = { mode: 'workspace-write', workspaceRoot: worktree, additionalWritableRoots: [gitDir] }
    const rt = makeRt({
      executionRunnerConfines: () => true,
      ctx: {
        get: name => name === 'sandboxPolicy' ? { resolve: () => policy }
          : name === 'sandbox' ? sandboxAccount(worktree) : undefined,
      },
    })
    assert.match(await executionBoundaryRefusal(rt, 'bot-chat', exec('bash')), /Git metadata/)
    // An extra writable directory inside the session folder is normal.
    const nested = join(worktree, 'extra')
    await mkdir(nested)
    policy.additionalWritableRoots = [nested]
    assert.equal(await executionBoundaryRefusal(rt, 'bot-chat', exec('bash')), undefined)
    // A terminal cannot start outside the session folder.
    policy.additionalWritableRoots = []
    const reason = await executionBoundaryRefusal(rt, 'bot-chat', exec('terminal_open', 'bot-chat', { cwd: '/etc' }))
    assert.match(reason, /authorized folder/)
    // A worktree inside the session folder needs the worktree service.
    assert.match(await executionBoundaryRefusal(rt, 'bot-chat', exec('enter_worktree', 'bot-chat', { name: 'x' })), /unavailable/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('web pre-flight refuses intranet, credentials, non-http and data-carrying requests', () => {
  assert.match(webEgressRefusal('web_fetch', { url: 'file:///etc/passwd' }), /http\(s\)/)
  assert.match(webEgressRefusal('web_fetch', { url: 'https://user:pass@example.com/' }), /credentials/)
  assert.match(webEgressRefusal('web_fetch', { url: 'https://u@example.com/' }), /credentials/)
  for (const url of [
    'http://localhost:8080/x', 'http://127.0.0.1/', 'http://10.0.0.5/', 'http://172.16.1.2/', 'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://[fe80::1]/', 'http://[fd00::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://100.64.0.1/', 'http://0.0.0.0/', 'http://224.0.0.1/',
    'http://service.local/', 'http://db.internal/', 'http://api.localhost/',
  ]) {
    assert.match(webEgressRefusal('web_fetch', { url }), /local, intranet|non-public|valid/, url)
  }
  assert.match(webEgressRefusal('web_fetch', { url: 'https://example.com/?api_key=abc' }), /credentials/)
  assert.match(webEgressRefusal('web_fetch', { url: 'https://example.com/?token=abc' }), /credentials/)
  assert.equal(webEgressRefusal('web_fetch', { url: 'https://example.com/?page=2' }), undefined)
  assert.match(webEgressRefusal('web_search', { include_content: true, q: 'x' }), /cannot fetch page content/)
  assert.equal(webEgressRefusal('web_search', { q: 'x' }), undefined)
})

// A real local loopback fixture: refused requests must never reach the server.
test('refused web_fetch calls are never sent to a local fixture server', async () => {
  let hits = 0
  const server = createServer((req, res) => {
    hits += 1
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1/other' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const base = `http://127.0.0.1:${port}`
    const web = {
      search: async () => { hits += 1; return {} },
      // Mimic the provider: validate the URL at request time.
      fetch: async request => {
        if (webEgressRefusal('web_fetch', { url: request.url }) !== undefined) throw new Error('refused')
        hits += 1
        return { url: request.url }
      },
    }
    const rt = makeRt({ ctx: { get: name => name === 'web' ? web : undefined } })
    for (const args of [
      { url: `${base}/` },
      { url: `${base}/redirect` },
      { url: `http://user:pw@127.0.0.1:${port}/` },
      { url: `http://127.0.0.1:${port}/?access_token=abc` },
      { url: 'http://169.254.169.254/latest/meta-data' },
    ]) {
      const reason = await executionBoundaryRefusal(rt, 'bot-chat', exec('web_fetch', 'bot-chat', args))
      assert.equal(typeof reason, 'string', JSON.stringify(args))
    }
    assert.equal(await executionBoundaryRefusal(rt, 'bot-chat', exec('web_fetch', 'bot-chat', { url: 'https://example.com/' })), undefined)
    // The fixture provider enforces the same pre-flight at request time; a
    // refused request never reaches its network call.
    await assert.rejects(web.fetch({ url: `${base}/` }))
    const before = hits
    // Same scope retries return the same boundary reason and send nothing.
    const again = await executionBoundaryRefusal(rt, 'bot-chat', exec('web_fetch', 'bot-chat', { url: `${base}/` }))
    assert.match(again, /local, intranet/)
    assert.equal(hits, before)
    assert.equal(hits, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
