import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findBuildForkSeed } from '../src/host/dsh-fork-compat.js'

test('fork seed loader loads buildForkSeed from the DSH 0.4 root export only', async () => {
  const seed = () => []
  const requests = []
  const found = await findBuildForkSeed(async (specifier) => {
    requests.push(specifier)
    return specifier === '@deepseek-ai/dsh-session' ? { buildForkSeed: seed } : undefined
  })
  assert.equal(found, seed)
  assert.deepEqual(requests, ['@deepseek-ai/dsh-session'])
})

test('fork seed loader reports absence and import errors cleanly', async () => {
  assert.equal(await findBuildForkSeed(async () => ({})), undefined)
  assert.equal(await findBuildForkSeed(async () => { throw new Error('missing') }), undefined)
})
