import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { resolveExecutionDefinition, sameToolDefinition, unwrapToolOrigin } from '../src/host/dsh-tools-compat.js'
import { isCorruptSessionError } from '../src/host/session-log-repair.js'
import { createScriptSchedules } from '../src/host/script-schedules.js'
import { fakeContext } from './fake-ctx.js'

test('dsh-tools-compat unwraps DSH 0.3.0 ToolDefinition.origin chains safely with cycle guard', () => {
  const baseDef = { name: 'bash', execute: async () => ({}) }
  const wrappedDef = { name: 'bash', origin: baseDef, execute: async () => ({}) }
  const deepWrapped = { name: 'bash', origin: wrappedDef, execute: async () => ({}) }
  assert.equal(unwrapToolOrigin(deepWrapped), baseDef)
  assert.equal(sameToolDefinition(baseDef, wrappedDef), true)
  assert.equal(sameToolDefinition(wrappedDef, baseDef), true)
  assert.equal(sameToolDefinition(baseDef, deepWrapped), true)
  assert.equal(sameToolDefinition(baseDef, undefined), false)
  assert.equal(sameToolDefinition(undefined, undefined), false)

  const cyclic = { name: 'bash' }
  cyclic.origin = cyclic
  assert.equal(unwrapToolOrigin(cyclic), cyclic)

  const tools = { get: () => baseDef, getAll: () => [baseDef] }
  assert.equal(resolveExecutionDefinition(tools, { name: 'bash', agent: {}, definition: wrappedDef }), wrappedDef)
})

test('session-log-repair recognizes SESSION_DATA_CORRUPT while keeping SESSION_QUERY_CORRUPT_SESSION distinct', () => {
  assert.equal(isCorruptSessionError({ code: 'SESSION_DATA_CORRUPT' }), true)
  assert.equal(isCorruptSessionError({ code: 'SESSION_QUERY_CORRUPT_SESSION' }), false)
})

test('script-schedules uses scoped tools.registrations when PTC run_code container is active and reads result.output logs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-script-030-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ptcDef = { name: 'run_code', execute: async () => 'ptc' }
  const pingDef = {
    name: 'ping_status',
    description: 'read ping',
    parameters: {},
    execute: async () => 'pong',
  }
  const agent = { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } }
  let seenBindings
  const tools = {
    getAll: () => [ptcDef],
    get: name => (name === 'run_code' ? ptcDef : undefined),
    registrations: {
      getAll: () => [pingDef],
      get: name => (name === 'ping_status' ? pingDef : undefined),
    },
  }
  const ptcRuntime = {
    programFormat: 'function-body',
    run: async (spec) => {
      seenBindings = spec.bindings.find(b => b.global === 'tools')?.functions
      const reply = await seenBindings.ping_status({})
      return { value: reply === 'pong' ? null : 'bad', output: [{ text: 'line-1' }, 'line-2'] }
    },
  }
  const ctx = fakeContext({ services: { tools, ptcRuntime } })
  const rt = {
    ctx,
    home,
    botOf: id => (id === 'm1' ? { id: 'm1', name: 'M1' } : undefined),
    chatOf: id => (id === 'm1' ? 'm1' : undefined),
    sessionFolder: () => home,
    roomOf: () => undefined,
    chatOwners: new Map([['m1', 'm1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    resolveAgent: async () => agent,
    load: async () => {},
    readOnly: () => undefined,
    teamTools: [],
  }
  const schedules = createScriptSchedules(rt)
  const outcome = await schedules.testDraft({
    target: 'm1',
    script: 'return null;',
    timeoutMs: 5_000,
  })
  assert.equal(typeof seenBindings?.ping_status, 'function')
  assert.equal(seenBindings?.run_code, undefined)
  assert.equal(outcome.outcome, 'noop')
  assert.deepEqual(outcome.logs, ['line-1', 'line-2'])
})
