// Tests for retiring per-Bot background task sub-sessions (L3) and live
// foreground-to-background handoff (L4) while keeping multi-Bot delegation,
// slow shell native background jobs, and safe legacy upgrade migration (#2808).
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { TEAM_TOOLS, BACKGROUND_WAIT_MS } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
const disposers = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-retire-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (disposers.length > 0) {
    try { await disposers.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('Retire per-Bot background task sub-sessions and fg-handoff (#2808)', () => {
  it('registers zero task_* tools while keeping delegate_work, cancel_work, note_bot, and slow shell background config', () => {
    const retired = ['task_start', 'task_send', 'task_stop', 'task_list', 'task_read']
    for (const name of retired) {
      assert.equal(TEAM_TOOLS.includes(name), false, `${name} must not remain in TEAM_TOOLS`)
    }
    assert.ok(TEAM_TOOLS.includes('delegate_work'))
    assert.ok(TEAM_TOOLS.includes('cancel_work'))
    assert.ok(TEAM_TOOLS.includes('note_bot'))
    assert.equal(BACKGROUND_WAIT_MS, 5_000)

    const home = makeHome('tools')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    const names = rt.teamTools.map(tool => tool.name)
    for (const name of retired) {
      assert.equal(names.includes(name), false, `${name} must not be registered in rt.teamTools`)
    }
  })

  it('refuses fg-handoff and per-Bot task creation with bot/unsupported and exposes empty task views', async () => {
    const home = makeHome('unsupported')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())

    assert.equal(rt.canMoveForeground(), false)
    assert.deepEqual(rt.canBackgroundView(), {})
    assert.equal(rt.shouldSpawnPeerTask(), false)
    assert.equal(rt.mustIsolateHiddenWork(), false)
    assert.deepEqual(rt.taskViewOf({ id: 'b1', tasks: [{ id: 't1', status: 'running' }] }), [])

    await assert.rejects(
      () => rt.moveForegroundToBackground({ botId: 'b1' }),
      err => err?.code === 'bot/unsupported',
    )
    await assert.rejects(
      () => rt.startTask('s1', { title: 'x', brief: 'y' }),
      err => err?.code === 'bot/unsupported',
    )
  })

  it('preserves legacy bot.tasks session IDs in state.privateArchives when deleting a private Bot (P0 regression)', async () => {
    const home = makeHome('private-delete')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'main',
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main', createdAt: 1, segments: [] },
        priv: {
          id: 'priv',
          name: 'Vault',
          private: true,
          sessionId: 'sess-priv',
          createdAt: 2,
          segments: [],
          tasks: [
            {
              id: 't-priv-1',
              title: 'Secret audit',
              from: 'sess-priv',
              sessionId: 'sess-priv-task-cur',
              status: 'completed',
              startedAt: 10,
              updatedAt: 20,
              segments: [{ sessionId: 'sess-priv-task-seg0', endedAt: 15 }],
            },
          ],
        },
      },
      rooms: {},
    }), 'utf8')

    const ctx = fakeContext()
    ctx.workspaceRegistry = { archivedSessionIds: new Set(), archiveSession: async () => {} }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    await rt.deleteBot('priv')

    const archive = (rt.state.privateArchives ?? []).find(entry => entry.id === 'priv')
    assert.ok(archive, 'deleted private Bot must keep a privateArchives entry')
    assert.ok(archive.sessionIds.includes('sess-priv-task-cur'), 'legacy task sessionId must remain protected in privateArchives')
    assert.ok(archive.sessionIds.includes('sess-priv-task-seg0'), 'legacy task segment sessionId must remain protected in privateArchives')
  })

  it('degrades user steer to queue during a hidden peer delegation turn and prevents steerWaiters wake (P1 regression)', async () => {
    const home = makeHome('steer-hidden-peer')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'chief',
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1, segments: [] },
      },
      rooms: {},
    }), 'utf8')

    const prompts = []
    const ctx = fakeContext()
    ctx.sessionController = {
      prompt: async (args) => { prompts.push(args) },
    }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Simulate an active hidden peer delegation turn on Chief's chat session.
    rt.live.set('sess-chief', {
      turn: 1,
      info: { role: 'request', fromId: 'helper', exchangeId: 'ex-hidden-1', hidden: true },
      claimed: [{ role: 'request', fromId: 'helper', exchangeId: 'ex-hidden-1', hidden: true }],
    })
    assert.equal(rt.isHiddenBotWorkTurn('chief', rt.live.get('sess-chief').info), true)

    // User sends mode: 'steer' (e.g. IM /steer) -> must degrade cleanly to 'queue' so it never enters the hidden peer turn.
    await rt.sendUser({
      sessionId: 'chief',
      content: [{ type: 'text', text: 'User private message' }],
      mode: 'steer',
    })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].mode, 'queue', 'user steer must degrade to queue while hidden peer delegation runs')

    // Clear hidden peer turn -> normal foreground user turn still accepts mode: 'steer'.
    rt.live.set('sess-chief', { turn: 2, info: undefined, claimed: [] })
    await rt.sendUser({
      sessionId: 'chief',
      content: [{ type: 'text', text: 'Steer normal turn' }],
      mode: 'steer',
    })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].mode, 'steer')
  })
})
