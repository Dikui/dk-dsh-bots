import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AmbiguousWorkspacePathError,
  resolveWorkspaceByPath,
  workspaceMainDirectory,
} from '../src/host/dsh-workspace-compat.js'

test('workspace directory uses the 0.4 environments service and never falls back to a stale path', () => {
  const calls = []
  const registry = {
    environments: {
      mainDirectory(id) {
        calls.push(id)
        if (id === 'missing') throw new Error('unknown environment')
        return id === 'empty' ? '' : `/env/${id}`
      },
    },
  }
  assert.equal(workspaceMainDirectory(registry, { id: 'w', defaultEnvironmentId: 'e1', path: '/stale' }), '/env/e1')
  assert.equal(workspaceMainDirectory(registry, { id: 'w', defaultEnvironmentId: 'empty', path: '/stale' }), undefined)
  assert.equal(workspaceMainDirectory(registry, { id: 'w', defaultEnvironmentId: 'missing', path: '/stale' }), undefined)
  assert.equal(workspaceMainDirectory({}, { id: 'w', defaultEnvironmentId: 'e1', path: '/stale' }), undefined)
  assert.equal(workspaceMainDirectory(registry, { id: 'w', defaultEnvironmentId: null, path: '/stale' }), undefined)
  assert.deepEqual(calls, ['e1', 'empty', 'missing'])
})

test('workspace directory keeps the 0.3 workspace.path for records without an environment', () => {
  assert.equal(workspaceMainDirectory({}, { id: 'w', path: '/legacy' }), '/legacy')
  assert.equal(workspaceMainDirectory({}, { id: 'w', path: '' }), undefined)
  assert.equal(workspaceMainDirectory({}, {}), undefined)
  assert.equal(workspaceMainDirectory({}, undefined), undefined)
})

test('0.4 lookup picks one Workspace or the recorded preferred Workspace', async () => {
  const a = { id: 'a', defaultEnvironmentId: 'ea' }
  const b = { id: 'b', defaultEnvironmentId: 'eb' }
  const found = { byPath: new Map([['/one', [a]], ['/two', [a, b]], ['/none', []]]) }
  const calls = []
  const registry = {
    async findByMainDirectory(path) {
      calls.push(path)
      return found.byPath.get(path)
    },
    resolveByPath() { throw new Error('0.3 lookup must not be used') },
    get() { throw new Error('0.3 get must not be used') },
  }
  assert.equal(await resolveWorkspaceByPath(registry, '/one'), a)
  assert.equal(await resolveWorkspaceByPath(registry, '/two', { preferredId: 'b' }), b)
  assert.equal(await resolveWorkspaceByPath(registry, '/two', { preferredId: 'a' }), a)
  assert.equal(await resolveWorkspaceByPath(registry, '/none', { preferredId: 'a' }), undefined)
  assert.equal(await resolveWorkspaceByPath(registry, ''), undefined)
  await assert.rejects(resolveWorkspaceByPath(registry, '/two'), (error) => {
    assert.ok(error instanceof AmbiguousWorkspacePathError)
    assert.equal(error.code, 'DSH_WORKSPACE_PATH_AMBIGUOUS')
    assert.equal(error.path, '/two')
    assert.deepEqual(error.workspaceIds, ['a', 'b'])
    return true
  })
  assert.deepEqual(calls, ['/one', '/two', '/two', '/none', '/two'])
})

test('ambiguous 0.4 lookup rejects before a caller can create a duplicate Workspace', async () => {
  const registry = {
    async findByMainDirectory() { return [{ id: 'a' }, { id: 'b' }] },
  }
  let created = 0
  await assert.rejects(async () => {
    const workspace = await resolveWorkspaceByPath(registry, '/shared', { preferredId: 'other' })
      ?? (++created, { id: 'new' })
    return workspace
  }, { code: 'DSH_WORKSPACE_PATH_AMBIGUOUS' })
  assert.equal(created, 0)
})

test('0.3 lookup keeps its first result, but a matching preferred Workspace wins', async () => {
  const found = { id: 'first', path: '/shared' }
  const preferred = { id: 'preferred', path: '/shared' }
  const calls = []
  const registry = {
    async resolveByPath(path) {
      calls.push(['resolveByPath', path])
      return path === '/none' ? undefined : found
    },
    get(id) {
      calls.push(['get', id])
      return id === 'preferred' ? preferred : undefined
    },
  }
  assert.equal(await resolveWorkspaceByPath(registry, '/shared'), found)
  assert.equal(await resolveWorkspaceByPath(registry, '/shared', { preferredId: 'first' }), found)
  assert.equal(await resolveWorkspaceByPath(registry, '/shared', { preferredId: 'preferred' }), preferred)
  assert.equal(await resolveWorkspaceByPath(registry, '/shared', { preferredId: 'preferred', extra: true }), preferred)
  assert.equal(await resolveWorkspaceByPath(registry, '/none', { preferredId: 'preferred' }), undefined)
  assert.equal(await resolveWorkspaceByPath(registry, '/none'), undefined)
  assert.equal(await resolveWorkspaceByPath({}, '/shared'), undefined)
  assert.equal(await resolveWorkspaceByPath(null, '/shared'), undefined)
  assert.deepEqual(calls, [
    ['resolveByPath', '/shared'],
    ['resolveByPath', '/shared'], ['get', 'first'],
    ['resolveByPath', '/shared'], ['get', 'preferred'],
    ['resolveByPath', '/shared'], ['get', 'preferred'],
    ['resolveByPath', '/none'], ['get', 'preferred'],
    ['resolveByPath', '/none'],
  ])
})

test('0.3 preferred matching accepts a symlinked directory reporting the same path', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-ws-compat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'real')
  const link = join(root, 'link')
  await import('node:fs/promises').then(fs => fs.mkdir(directory))
  symlinkSync(directory, link)
  const preferred = { id: 'preferred', path: link }
  const registry = {
    async resolveByPath() { return { id: 'first', path: await realpathSync(directory) } },
    get() { return preferred },
  }
  assert.equal(await resolveWorkspaceByPath(registry, realpathSync(directory), { preferredId: 'preferred' }), preferred)
})
