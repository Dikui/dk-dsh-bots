import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  BOT_TYPES,
  SESSION_KINDS,
  SESSION_PROFILES,
  liveSessionIds,
  ownershipSignature,
  resolveBotType,
  resolveSession,
  resolveSessionOwnership,
} from '../src/host/bot-identity.js'
import { fakeContext } from './fake-ctx.js'

test('resolveBotType classifies private, local, external, and standard Bots with strict precedence', () => {
  assert.deepEqual(BOT_TYPES, ['private', 'local', 'external', 'standard'])
  assert.deepEqual(SESSION_KINDS, ['chat', 'group', 'task', 'relay', 'past', 'alias', 'none'])
  assert.deepEqual(SESSION_PROFILES, ['relay', 'task', 'private', 'standard'])

  const rt = {
    state: {
      bots: {
        std: { id: 'std', sessionId: 'std', model: 'custom/chat' },
        privFlag: { id: 'privFlag', sessionId: 'privFlag', private: true, model: 'local-claude-code' },
        privPrivacy: { id: 'privPrivacy', sessionId: 'privPrivacy', privacy: true },
        privExplicit: { id: 'privExplicit', sessionId: 'privExplicit', botType: 'private' },
        locModel: { id: 'locModel', sessionId: 'locModel', model: 'local-codex-cli/default' },
        locApplied: { id: 'locApplied', sessionId: 'locApplied', model: '', appliedModel: 'local-claude-code/sonnet' },
        locExplicit: { id: 'locExplicit', sessionId: 'locExplicit', botType: 'local' },
        extFlag: { id: 'extFlag', sessionId: 'extFlag', external: true },
        extApi: { id: 'extApi', sessionId: 'extApi', apiBound: true },
        extImDirect: { id: 'extImDirect', sessionId: 'extImDirect', model: 'custom/chat' },
        extImChat: { id: 'extImChat', sessionId: 'extImChat', model: 'custom/chat' },
        extApiToken: { id: 'extApiToken', sessionId: 'extApiToken', model: 'custom/chat' },
        extApiBinding: { id: 'extApiBinding', sessionId: 'extApiBinding', model: 'custom/chat' },
        inactiveBindings: { id: 'inactiveBindings', sessionId: 'inactiveBindings', model: 'custom/chat' },
      },
      im: {
        connections: {
          c1: { enabled: true, botId: 'extImDirect' },
          c2: { enabled: true, chats: { ch1: { target: { botId: 'extImChat' } } } },
          cOff: { enabled: false, botId: 'inactiveBindings' },
        },
      },
      api: {
        bindings: { extApiBinding: true, inactiveBindings: false },
        tokens: {
          tActive: { botIds: ['extApiToken'] },
          tRevoked: { revoked: true, botIds: ['inactiveBindings'] },
          tPaused: { paused: true, privateBotIds: ['inactiveBindings'] },
        },
      },
    },
    botOf: id => rt.state.bots[id],
  }

  assert.equal(resolveBotType(rt, 'std'), 'standard')
  assert.equal(resolveBotType(rt, 'privFlag'), 'private')
  assert.equal(resolveBotType(rt, 'privPrivacy'), 'private')
  assert.equal(resolveBotType(rt, 'privExplicit'), 'private')
  assert.equal(resolveBotType(rt, 'locModel'), 'local')
  assert.equal(resolveBotType(rt, 'locApplied'), 'local')
  assert.equal(resolveBotType(rt, 'locExplicit'), 'local')
  assert.equal(resolveBotType(rt, 'extFlag'), 'external')
  assert.equal(resolveBotType(rt, 'extApi'), 'external')
  assert.equal(resolveBotType(rt, 'extImDirect'), 'external')
  assert.equal(resolveBotType(rt, 'extImChat'), 'external')
  assert.equal(resolveBotType(rt, 'extApiToken'), 'external')
  assert.equal(resolveBotType(rt, 'extApiBinding'), 'external')
  assert.equal(resolveBotType(rt, 'inactiveBindings'), 'standard')
  assert.equal(resolveBotType(rt, 'missing'), undefined)

  // imView() fallback was removed in Batch 3; only state.im.connections counts.
  const rtImView = {
    state: { bots: { viaView: { id: 'viaView', sessionId: 'viaView' } } },
    botOf: id => rtImView.state.bots[id],
    imView: () => ({ connections: [{ enabled: true, chats: { x: { target: { botId: 'viaView' } } } }] }),
  }
  assert.equal(resolveBotType(rtImView, 'viaView'), 'standard')
})

test('store rt.resolveSession unifies all ownership maps, 4 profiles, 4 botTypes, and parity with selfOf/isBotSession/isTeamSession', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-identity-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const state = {
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    bots: {
      std: {
        id: 'std',
        sessionId: 'std-chat',
        name: 'Std',
        model: 'custom/chat',
        createdAt: 1,
        segments: [{ sessionId: 'std-past', endedAt: 2 }],
        tasks: [
          { id: 't1', sessionId: 'std-task', status: 'running', segments: [], startedAt: 3, updatedAt: 3 },
        ],
      },
      priv: {
        id: 'priv',
        sessionId: 'priv-chat',
        name: 'Priv',
        private: true,
        model: 'custom/chat',
        createdAt: 1,
        segments: [{ sessionId: 'priv-past', endedAt: 2 }],
        tasks: [
          { id: 't2', sessionId: 'priv-task', status: 'running', segments: [], startedAt: 3, updatedAt: 3 },
        ],
      },
      loc: {
        id: 'loc',
        sessionId: 'loc-chat',
        name: 'Loc',
        model: 'local-claude-code/sonnet',
        createdAt: 1,
      },
      ext: {
        id: 'ext',
        sessionId: 'ext-chat',
        name: 'Ext',
        model: 'custom/chat',
        createdAt: 1,
      },
    },
    rooms: {
      pubRoom: {
        id: 'pub-room',
        sessionId: 'pub-relay-cur',
        name: 'Public',
        members: ['std', 'loc'],
        sessions: { std: 'pub-grp-std' },
        parts: [{ sessionId: 'pub-relay-past', endedAt: 5 }],
        segments: { std: [{ sessionId: 'pub-grp-past', endedAt: 4 }] },
        createdAt: 1,
      },
      privRoom: {
        id: 'priv-room',
        sessionId: 'priv-relay-cur',
        name: 'PrivateRoom',
        private: true,
        members: ['std', 'priv'],
        sessions: { std: 'priv-grp-std', priv: 'priv-grp-priv' },
        createdAt: 1,
      },
      privMemberRoom: {
        id: 'mem-room',
        sessionId: 'mem-relay-cur',
        name: 'MemberPrivate',
        members: ['std', 'priv'],
        sessions: { std: 'mem-grp-std' },
        createdAt: 1,
      },
    },
    im: {
      connections: {
        im1: { enabled: true, botId: 'ext' },
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()

  assert.deepEqual(rt.resolveSession('std-chat'), {
    kind: 'chat', botId: 'std', roomId: undefined, isPrivate: false, botType: 'standard', profile: 'standard',
  })
  assert.deepEqual(rt.resolveSession('loc-chat'), {
    kind: 'chat', botId: 'loc', roomId: undefined, isPrivate: false, botType: 'standard', profile: 'standard',
  })
  assert.deepEqual(rt.resolveSession('ext-chat'), {
    kind: 'chat', botId: 'ext', roomId: undefined, isPrivate: false, botType: 'external', profile: 'standard',
  })
  assert.deepEqual(rt.resolveSession('priv-chat'), {
    kind: 'chat', botId: 'priv', roomId: undefined, isPrivate: true, botType: 'private', profile: 'private',
  })

  // Task profile overrides private/standard (strictest wins).
  assert.deepEqual(rt.resolveSession('std-task'), {
    kind: 'task', botId: 'std', roomId: undefined, isPrivate: false, botType: 'standard', profile: 'task',
  })
  assert.deepEqual(rt.resolveSession('priv-task'), {
    kind: 'task', botId: 'priv', roomId: undefined, isPrivate: true, botType: 'private', profile: 'task',
  })

  // Group member sessions inherit room privacy (direct room.private or any private member Bot).
  assert.deepEqual(rt.resolveSession('pub-grp-std'), {
    kind: 'group', botId: 'std', roomId: 'pub-room', isPrivate: false, botType: 'standard', profile: 'standard',
  })
  assert.deepEqual(rt.resolveSession('priv-grp-std'), {
    kind: 'group', botId: 'std', roomId: 'priv-room', isPrivate: true, botType: 'standard', profile: 'private',
  })
  assert.deepEqual(rt.resolveSession('mem-grp-std'), {
    kind: 'group', botId: 'std', roomId: 'mem-room', isPrivate: true, botType: 'standard', profile: 'private',
  })

  // Relay sessions (current + rotated room parts) always resolve to 'relay'.
  assert.deepEqual(rt.resolveSession('pub-relay-cur'), {
    kind: 'relay', botId: undefined, roomId: 'pub-room', isPrivate: false, botType: undefined, profile: 'relay',
  })
  assert.deepEqual(rt.resolveSession('pub-relay-past'), {
    kind: 'past', botId: undefined, roomId: 'pub-room', isPrivate: false, botType: undefined, profile: 'relay',
  })
  assert.deepEqual(rt.resolveSession('priv-relay-cur'), {
    kind: 'relay', botId: undefined, roomId: 'priv-room', isPrivate: true, botType: undefined, profile: 'relay',
  })

  // Past Bot / group member segments preserve botId + roomId + privacy.
  assert.deepEqual(rt.resolveSession('std-past'), {
    kind: 'past', botId: 'std', roomId: undefined, isPrivate: false, botType: 'standard', profile: 'standard',
  })
  assert.deepEqual(rt.resolveSession('priv-past'), {
    kind: 'past', botId: 'priv', roomId: undefined, isPrivate: true, botType: 'private', profile: 'private',
  })
  assert.deepEqual(rt.resolveSession('pub-grp-past'), {
    kind: 'past', botId: 'std', roomId: 'pub-room', isPrivate: false, botType: 'standard', profile: 'standard',
  })

  // Alias IDs (bot.id when sessionId differs, room.id when sessionOfRoom differs).
  assert.deepEqual(rt.resolveSession('std'), {
    kind: 'alias', botId: 'std', roomId: undefined, isPrivate: false, botType: 'standard', profile: 'standard',
  })
  assert.deepEqual(rt.resolveSession('pub-room'), {
    kind: 'alias', botId: undefined, roomId: 'pub-room', isPrivate: false, botType: undefined, profile: 'standard',
  })

  // Unknown/user session.
  assert.deepEqual(rt.resolveSession('user-main'), {
    kind: 'none', botId: undefined, roomId: undefined, isPrivate: false, botType: undefined, profile: undefined,
  })
  assert.deepEqual(rt.resolveSession(''), {
    kind: 'none', botId: undefined, roomId: undefined, isPrivate: false, botType: undefined, profile: undefined,
  })

  // Consolidated ownership helper parity.
  assert.equal(rt.selfOf('std-chat'), 'std')
  assert.equal(rt.selfOf('pub-grp-std'), 'std')
  assert.equal(rt.selfOf('std-past'), 'std')
  assert.equal(rt.selfOf('std-task'), 'std')
  assert.equal(rt.selfOf('std'), undefined)
  assert.equal(rt.isBotSession('std-chat'), true)
  assert.equal(rt.isBotSession('pub-grp-std'), true)
  assert.equal(rt.isBotSession('std-task'), true)
  assert.equal(rt.isBotSession('pub-relay-cur'), false)
  assert.equal(rt.isBotSession('std-past'), false)
  for (const id of ['std-chat', 'std-task', 'pub-grp-std', 'pub-relay-cur', 'pub-relay-past', 'std-past', 'std', 'pub-room']) {
    assert.equal(rt.isTeamSession(id), true, `isTeamSession(${id})`)
  }
  assert.equal(rt.isTeamSession('user-main'), false)
})

test('resolveSessionOwnership and resolveSession fall back cleanly for minimal test doubles without store maps', () => {
  const mockRt = {
    state: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-s', private: true, tasks: [{ sessionId: 'b1-t', roomId: 'r1' }] },
      },
      rooms: {
        r1: { id: 'r1', sessionId: 'r1-s', members: ['b1'], sessions: { b1: 'r1-b1' } },
      },
    },
    botOf: id => mockRt.state.bots[id],
    roomOf: id => (id === 'r1' || id === 'r1-s' ? mockRt.state.rooms.r1 : undefined),
    sessionOfRoom: room => room.sessionId,
  }
  assert.equal(resolveSessionOwnership(mockRt, 'b1-s').kind, 'chat')
  assert.equal(resolveSession(mockRt, 'b1-s').profile, 'private')
  assert.equal(resolveSession(mockRt, 'b1-t').profile, 'task')
  assert.equal(resolveSession(mockRt, 'r1-s').profile, 'relay')
  assert.equal(resolveSession(mockRt, 'r1-b1').profile, 'private')
  assert.equal(resolveSession(mockRt, 'other').kind, 'none')
})

test('liveSessionIds and ownershipSignature handle map-backed runtimes, minimal map doubles, and state fallbacks', () => {
  assert.deepEqual(liveSessionIds(undefined), [])
  assert.equal(ownershipSignature(undefined), '0:0')

  const minimalRt = {
    chatOwners: new Map([['s-chat', 'b1'], ['s-shared', 'b1']]),
    groupOwners: new Map([['s-shared', { botId: 'b1', roomId: 'r1' }], ['s-grp', { botId: 'b2', roomId: 'r1' }]]),
    roomOwners: new Map([['s-relay', 'r1']]),
  }
  assert.deepEqual(liveSessionIds(minimalRt), ['s-chat', 's-shared', 's-grp', 's-relay'])
  assert.equal(ownershipSignature(minimalRt), '2:2')
  minimalRt.groupOwners.delete('s-grp')
  assert.equal(ownershipSignature(minimalRt), '2:1')

  // Map-only test double omitting state and groupOwners/roomOwners.
  assert.deepEqual(liveSessionIds({ chatOwners: new Map([['only-chat', 'b1'], ['', 'skip']]) }), ['only-chat'])

  // State fallback when ownership maps are absent.
  const stateOnlyRt = {
    state: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-chat' },
        b2: { id: 'b2' },
      },
      rooms: {
        r1: { id: 'r1', sessionId: 'r1-relay', sessions: { b1: 'r1-b1', b2: 'b1-chat' } },
      },
    },
    sessionOfRoom: room => room.sessionId,
  }
  assert.deepEqual(liveSessionIds(stateOnlyRt), ['b1-chat', 'b2', 'r1-relay', 'r1-b1'])
  assert.equal(ownershipSignature(stateOnlyRt), '0:0')
})
