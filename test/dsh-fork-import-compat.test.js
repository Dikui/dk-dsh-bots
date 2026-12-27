import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findBuildForkSeed } from '../src/host/dsh-fork-compat.js'

test('fork seed loader falls back from legacy subpath to the 0.3.0-rc.5 / 0.4 root export', async () => {
  const seed = () => []
  const requests = []
  const found = await findBuildForkSeed(async (specifier) => {
    requests.push(specifier)
    if (specifier === '@deepseek-ai/dsh-session/fork') throw new Error("Package subpath './fork' is not defined")
    return specifier === '@deepseek-ai/dsh-session' ? { buildForkSeed: seed } : undefined
  })
  assert.equal(found, seed)
  assert.deepEqual(requests, ['@deepseek-ai/dsh-session/fork', '@deepseek-ai/dsh-session'])
})

test('fork seed loader keeps an older subpath export when present and reports absence cleanly', async () => {
  const seed = () => []
  const legacy = []
  assert.equal(await findBuildForkSeed(async (specifier) => {
    legacy.push(specifier)
    return { buildForkSeed: seed }
  }), seed)
  assert.deepEqual(legacy, ['@deepseek-ai/dsh-session/fork'])
  const roots = []
  assert.equal(await findBuildForkSeed(async (specifier) => {
    roots.push(specifier)
    return {}
  }), undefined)
  assert.deepEqual(roots, ['@deepseek-ai/dsh-session/fork', '@deepseek-ai/dsh-session'])
})
