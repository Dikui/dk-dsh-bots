// Unified embedded memory engine (Batch 6 / P0-5): unconditional mount,
// legacy registry migration, marker persistence, worker denial, and disable flag.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const EMBEDDED_ID = 'dk-dsh-mem'
const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: {
      id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff',
      model: 'deepseek/v4', instructions: '', createdAt: 1,
    },
  },
  rooms: {},
  exchanges: [],
  questions: {},
}

function tempHome(t) {
  const root = mkdtempSync(join(tmpdir(), 'bots-embedded-'))
  const home = join(root, 'home')
  mkdirSync(home)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return { root, home }
}

async function openRuntime(t, home, config = {}) {
  const sections = []
  const ctx = fakeContext()
  ctx.systemPrompt = {
    ...(ctx.systemPrompt ?? {}),
    section(def) { sections.push(def); return () => {} },
    register() { return () => {} },
  }
  const rt = createRuntime(ctx, { home, ...config })
  t.after(async () => { await ctx.dispose() })
  await rt.load?.()
  await rt.externalMemoryEngineActive?.ready?.()
  return { ctx, rt, sections }
}

function tool(rt, name, sessionId = 'm1') {
  const def = rt.teamTools.find(item => item.name === name)
  assert.ok(def, `expected tool ${name}`)
  return args => def.execute(args, { agent: { id: sessionId, session: { id: sessionId } } })
}

function setTeam(rt, team = TEAM) {
  rt.state.bots = structuredClone(team.bots)
  rt.state.mainBotIds = [...team.mainBotIds]
  for (const bot of Object.values(team.bots)) rt.chatOwners.set(bot.sessionId, bot.id)
}

test('fresh install mounts embedded engine at order 10320, persists memory tools, and denies workers', async t => {
  const { home } = tempHome(t)
  const { rt, sections } = await openRuntime(t, home)
  assert.equal(rt.memoryEnabled, true)
  assert.equal(rt.externalMemoryEngineActive(), true)
  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID)
  const sec = sections.find(s => s.name === 'bot-memory')
  assert.ok(sec)
  assert.equal(sec.order, 10320)
  assert.equal(sec.interpolate, false)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'memory', '.embedded-engine.json'), 'utf8')), {
    engineId: EMBEDDED_ID,
    version: '0.0.2',
  })
  setTeam(rt)
  const write = tool(rt, 'memory_write')
  const read = tool(rt, 'memory_read')
  await write({ file: 'style.md', name: 'Style', type: 'user', description: 'Answer style', content: 'Prefers concise answers' })
  const listed = await tool(rt, 'memory_list')({})
  assert.match(String(listed), /style\.md/)
  assert.match(String(await read({ file: 'style.md' })), /concise answers/)
  await assert.rejects(async () => tool(rt, 'memory_list', 'worker-s')({}), /not found|Bot|denied|worker/i)
})

test('existing homes with state.json or plugins/memory/registry.json unconditionally mount embedded and migrate registry', async t => {
  const { home } = tempHome(t)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const slotDir = join(home, 'plugins', 'memory', 'slot-1')
  mkdirSync(slotDir, { recursive: true })
  writeFileSync(join(slotDir, 'keep.txt'), 'preserved')
  writeFileSync(join(home, 'plugins', 'memory', 'registry.json'), JSON.stringify({ active: EMBEDDED_ID, packages: {} }))

  const { rt } = await openRuntime(t, home)
  assert.equal(rt.externalMemoryEngineActive(), true)
  assert.equal(rt.externalMemoryBridge?.engineId, EMBEDDED_ID)
  assert.equal(existsSync(join(home, 'memory', '.embedded-engine.json')), true)
  assert.equal(existsSync(join(home, 'plugins', 'memory', 'registry.json')), false)
  assert.equal(existsSync(join(home, 'plugins', 'memory', 'registry.json.migrated')), true)
  assert.equal(readFileSync(join(slotDir, 'keep.txt'), 'utf8'), 'preserved')
})

test('config.memory === false disables memory without registering bot-memory section or marker', async t => {
  const { home } = tempHome(t)
  const { rt, sections } = await openRuntime(t, home, { memory: false })
  assert.equal(rt.memoryEnabled, false)
  assert.equal(sections.find(s => s.name === 'bot-memory'), undefined)
  assert.equal(existsSync(join(home, 'memory', '.embedded-engine.json')), false)
})
