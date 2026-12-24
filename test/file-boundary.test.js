import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  FILE_BOUNDARY_ISSUE,
  authorizedFolders,
  deliveryBoundaryRefusal,
  fileBoundaryRefusal,
  presentDeliveryRefusal,
} from '../src/host/file-boundary.js'

// Synthetic fixture: an isolated temp tree, never real user data.
function world(t, { bots = {}, rooms = {}, sharedDirs = [] } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-file-boundary-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  // The fixture's host data directory stands beside the folders; it is never a
  // Bot file zone, and host-guard's own fences cover it.
  const homeRoot = join(base, 'ds-home')
  const team = join(base, 'team')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(team, 'team.txt'), 'team')
  const dshHome = homeRoot
  mkdirSync(join(dshHome, 'data'), { recursive: true })
  writeFileSync(join(dshHome, 'data', 'secret.txt'), 'secret')
  const botDirs = {}
  for (const [id, dir] of Object.entries(bots)) {
    const abs = join(base, dir)
    mkdirSync(abs, { recursive: true })
    writeFileSync(join(abs, 'own.txt'), `${id} own`)
    botDirs[id] = abs
  }
  const roomDirs = {}
  for (const [id, dir] of Object.entries(rooms)) {
    const abs = join(base, dir)
    mkdirSync(abs, { recursive: true })
    writeFileSync(join(abs, 'room.txt'), `${id} room`)
    roomDirs[id] = abs
  }
  const state = { bots: {}, rooms: {}, sharedDirs }
  for (const id of Object.keys(bots)) {
    state.bots[id] = { id, name: id, workDir: botDirs[id], extraDirs: [] }
  }
  for (const id of Object.keys(rooms)) {
    state.rooms[id] = { id, name: id, workDir: roomDirs[id], members: [] }
  }
  const chatOwners = new Map()
  const groupOwners = new Map()
  const taskOwners = new Map()
  const roomOfId = id => state.rooms[id]
  const rt = {
    dshHome,
    home: dshHome,
    state,
    teamFolder: () => team,
    chatOwners,
    groupOwners,
    taskOwners,
    chatOf: id => state.bots[id]?.sessionId,
    botOf: id => state.bots[id],
    roomOf: roomOfId,
    sessionOfRoom: id => roomOfId(id)?.sessionId,
    isBotSession: sid => chatOwners.has(sid) || groupOwners.has(sid) || taskOwners.has(sid),
    selfOf: sid => chatOwners.get(sid) ?? groupOwners.get(sid)?.botId ?? taskOwners.get(sid)?.botId,
    sessionFolder: session => {
      const id = session?.id
      if (groupOwners.has(id)) {
        const room = roomOfId(groupOwners.get(id).roomId)
        return room?.workDir
      }
      if (chatOwners.has(id)) return state.bots[chatOwners.get(id)]?.workDir ?? undefined
      return undefined
    },
    extraDirsOf: ({ botId }) => state.bots[botId]?.extraDirs ?? [],
  }
  const addBot = (id, { workDir, extraDirs = [] } = {}) => {
    // workDir: undefined uses the bot's own fixture folder; null configures none.
    const dir = workDir === undefined ? botDirs[id] : workDir === null ? undefined : workDir
    state.bots[id] = { id, name: id, ...(dir !== undefined ? { workDir: dir } : {}), extraDirs }
    const session = `chat-${id}`
    state.bots[id].sessionId = session
    chatOwners.set(session, id)
    return session
  }
  const addRoom = (id, { members = [], workDir, extraDirs = [] } = {}) => {
    const room = state.rooms[id] ?? { id, name: id }
    room.members = members
    room.workDir = workDir ?? roomDirs[id] ?? join(team, id)
    room.extraDirs = extraDirs
    state.rooms[id] = room
    room.sessionId = `relay-${id}`
    for (const member of members) {
      const sid = `grp-${id}-${member}`
      room.sessions = { ...(room.sessions ?? {}), [member]: sid }
      groupOwners.set(sid, { roomId: id, botId: member })
    }
    return room
  }
  return { base, team, dshHome, botDirs, roomDirs, rt, state, addBot, addRoom }
}

const call = (name, args) => ({ name, arguments: args })

test('private folder: file tools inside are allowed, outside and symlinked out are refused', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b' } })
  const session = w.addBot('a')
  w.addBot('b')
  assert.equal(authorizedFolders(w.rt, session).error, undefined)
  assert.equal(authorizedFolders(w.rt, session).roots[0].path, w.botDirs.a)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.botDirs.a, 'own.txt') })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('write', { file_path: join(w.botDirs.a, 'new.txt') })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('edit', { file_path: join(w.botDirs.a, 'own.txt') })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('read_image', { file_path: join(w.botDirs.a, 'own.txt') })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('glob', { path: w.botDirs.a, pattern: '**/*.txt' })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('grep', { path: w.botDirs.a, pattern: 'needle' })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('apply_patch', {
    input: `*** Begin Patch\n*** Add File: ${join(w.botDirs.a, 'patched.txt')}\n+hello\n*** End Patch\n`,
  })), undefined)
  // Outside the folder.
  const outside = fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.team, 'team.txt') }))
  assert.ok(outside?.startsWith(FILE_BOUNDARY_ISSUE), outside)
  assert.match(outside, /outside the authorized folders/)
  // Another Bot's folder.
  assert.ok(fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.botDirs.b, 'own.txt') }))?.startsWith(FILE_BOUNDARY_ISSUE))
  // Symlink inside the folder pointing outside.
  symlinkSync(join(w.team, 'team.txt'), join(w.botDirs.a, 'link-out.txt'))
  assert.match(fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.botDirs.a, 'link-out.txt') })), /outside the authorized folders/)
  // Symlinked directory.
  symlinkSync(w.team, join(w.botDirs.a, 'link-dir'))
  assert.match(fileBoundaryRefusal(w.rt, session, call('write', { file_path: join(w.botDirs.a, 'link-dir', 'x.txt') })), /outside the authorized folders/)
  // `link-dir/..` must be walked by the filesystem, not collapsed lexically:
  // path.join would collapse it to a/team.txt, so build the raw spelling.
  const viaLink = `${w.botDirs.a}/link-dir/../team.txt`
  assert.match(fileBoundaryRefusal(w.rt, session, call('read', { file_path: viaLink })), /outside the authorized folders/)
  // Traversal.
  assert.match(fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.botDirs.a, '..', 'team', 'team.txt') })), /outside the authorized folders/)
  // Host data is outside the Bot's file zone.
  assert.match(fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.dshHome, 'data', 'secret.txt') })), /outside the authorized folders/)
})

test('configured folder that no longer exists fails closed instead of using the team folder', (t) => {
  const w = world(t, { bots: { a: 'a' } })
  const session = w.addBot('a', { workDir: join(w.base, 'gone') })
  rmSync(w.botDirs.a, { recursive: true, force: true })
  const auth = authorizedFolders(w.rt, session)
  assert.ok(auth.error, 'configured folder must not be silently dropped')
  assert.match(auth.error, /unavailable|not configured/)
  // The team workspace must not become readable through the failed folder.
  const refusal = fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.team, 'team.txt') }))
  assert.ok(refusal?.startsWith(FILE_BOUNDARY_ISSUE), refusal)
})

test('unconfigured bot uses the team workspace only through its verified Session folder', (t) => {
  const w = world(t, { bots: { a: 'a' } })
  const session = w.addBot('a', { workDir: null })
  assert.equal(authorizedFolders(w.rt, session).roots[0].path, w.team)
  assert.equal(fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.team, 'team.txt') })), undefined)
  // A missing Session folder cannot be verified: refuse rather than pass.
  w.rt.sessionFolder = () => undefined
  w.rt.teamFolder = () => join(w.base, 'missing-team')
  const refusal = fileBoundaryRefusal(w.rt, session, call('read', { file_path: join(w.team, 'team.txt') }))
  assert.ok(refusal?.startsWith(FILE_BOUNDARY_ISSUE), refusal)
})

test('shared folder: explicit members get their read/write scope, removed members lose it immediately', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b', c: 'c' } })
  const shared = join(w.base, 'shared')
  mkdirSync(shared, { recursive: true })
  writeFileSync(join(shared, 'doc.txt'), 'shared doc')
  w.state.sharedDirs = [
    { path: shared, bots: ['a', 'b'], mode: 'read' },
    { path: join(w.base, 'shared-rw'), bots: ['a'], mode: 'write' },
  ]
  mkdirSync(join(w.base, 'shared-rw'), { recursive: true })
  const sa = w.addBot('a')
  const sb = w.addBot('b')
  const sc = w.addBot('c')
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('read', { file_path: join(shared, 'doc.txt') })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, sb, call('read', { file_path: join(shared, 'doc.txt') })), undefined)
  // Read-only for b: writing is refused.
  assert.match(fileBoundaryRefusal(w.rt, sb, call('write', { file_path: join(shared, 'doc.txt') })), /read-only/)
  // a has write only on shared-rw, not on shared.
  assert.match(fileBoundaryRefusal(w.rt, sa, call('write', { file_path: join(shared, 'doc.txt') })), /read-only/)
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('write', { file_path: join(w.base, 'shared-rw', 'out.txt') })), undefined)
  // c is not a member.
  assert.match(fileBoundaryRefusal(w.rt, sc, call('read', { file_path: join(shared, 'doc.txt') })), /outside the authorized folders/)
  // Remove b: access goes away on the next call, no cached decision.
  w.state.sharedDirs = [{ path: shared, bots: ['a'], mode: 'read' }]
  assert.match(fileBoundaryRefusal(w.rt, sb, call('read', { file_path: join(shared, 'doc.txt') })), /outside the authorized folders/)
})

test('group folder: every member reads it; a member removed from the group loses access', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b' } })
  const roomDir = join(w.base, 'group-work')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, 'plan.txt'), 'plan')
  const sa = w.addBot('a')
  const sb = w.addBot('b')
  const room = w.addRoom('r1', { members: ['a', 'b'], workDir: roomDir })
  const ga = room.sessions.a
  const gb = room.sessions.b
  assert.equal(fileBoundaryRefusal(w.rt, ga, call('read', { file_path: join(roomDir, 'plan.txt') })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, gb, call('write', { file_path: join(roomDir, 'new.txt') })), undefined)
  // The group folder outranks the Bot's own folder for the member session.
  assert.match(fileBoundaryRefusal(w.rt, ga, call('read', { file_path: join(w.botDirs.a, 'own.txt') })), /outside the authorized folders/)
  // Own chat still reads its own folder.
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('read', { file_path: join(w.botDirs.a, 'own.txt') })), undefined)
  // After b leaves the group, its group Session has no verified zone.
  room.members = ['a']
  w.rt.groupOwners.delete(gb)
  assert.ok(fileBoundaryRefusal(w.rt, gb, call('read', { file_path: join(roomDir, 'plan.txt') }))?.startsWith(FILE_BOUNDARY_ISSUE))
  // A non-member Session is not a Bot Session at all.
  assert.ok(fileBoundaryRefusal(w.rt, 'nobody', call('read', { file_path: join(roomDir, 'plan.txt') }))?.startsWith(FILE_BOUNDARY_ISSUE))
})

test('present in a private chat: files must be in the Bot zone; delivery to the user is allowed', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b' } })
  const sa = w.addBot('a')
  w.addBot('b')
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('present', { files: [{ path: join(w.botDirs.a, 'own.txt') }] })), undefined)
  assert.match(fileBoundaryRefusal(w.rt, sa, call('present', { files: [{ path: join(w.botDirs.b, 'own.txt') }] })), /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, sa, call('present', { files: [{ path: join(w.team, 'team.txt') }] })), /outside the authorized folders/)
  // An absent path inside the zone is not a boundary violation (present's own
  // tool then reports the file missing); an absent path cannot escape the zone.
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('present', { files: [{ path: join(w.botDirs.a, 'missing.txt') }] })), undefined)
  assert.match(fileBoundaryRefusal(w.rt, sa, call('present', { files: [{ path: join(w.base, 'missing.txt') }] })), /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, sa, call('present', { files: [{ path: join(w.botDirs.a, 'own.txt') }], audience: 'room' })), /audience is unknown/)
})

test('present in a group: refused to a member who is not authorized for the file', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b' } })
  const roomDir = join(w.base, 'group-work')
  mkdirSync(roomDir, { recursive: true })
  writeFileSync(join(roomDir, 'plan.txt'), 'plan')
  w.addBot('a')
  w.addBot('b')
  const room = w.addRoom('r1', { members: ['a', 'b'], workDir: roomDir })
  const ga = room.sessions.a
  // Both members share the group folder → allowed.
  assert.equal(fileBoundaryRefusal(w.rt, ga, call('present', { files: [{ path: join(roomDir, 'plan.txt') }] })), undefined)
  // A file inside a's own folder is not in b's zone: refused for the room.
  const refusal = fileBoundaryRefusal(w.rt, ga, call('present', { files: [{ path: join(roomDir, '..', 'a', 'own.txt') }] }))
  assert.ok(refusal?.startsWith(FILE_BOUNDARY_ISSUE), refusal)
  // A member removed from the group: its group Session is no longer a member
  // Session, so it cannot present to the room at all.
  room.members = ['a']
  w.rt.groupOwners.delete(room.sessions.b)
  assert.match(fileBoundaryRefusal(w.rt, room.sessions.b, call('present', { files: [{ path: join(roomDir, 'plan.txt') }] })), /not a Bot Session|owner is unknown/)
  // Group with an unknown member list cannot receive files.
  room.members = undefined
  assert.match(fileBoundaryRefusal(w.rt, ga, call('present', { files: [{ path: join(roomDir, 'plan.txt') }] })), /no verifiable members/)
})

test('present in a group with a room share allows members outside the folder', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b' } })
  const shared = join(w.base, 'shared')
  mkdirSync(shared, { recursive: true })
  writeFileSync(join(shared, 'report.md'), 'report')
  w.addBot('a')
  w.addBot('b')
  const room = w.addRoom('r1', { members: ['a', 'b'], workDir: join(w.base, 'group-work') })
  mkdirSync(join(w.base, 'group-work'), { recursive: true })
  w.state.sharedDirs = [{ path: shared, bots: ['a'], mode: 'read' }]
  const ga = room.sessions.a
  // Authorized for a (member of the shared dir), but b is not: the group card
  // would leak a's file to b, so the present is refused.
  assert.match(fileBoundaryRefusal(w.rt, ga, call('present', { files: [{ path: join(shared, 'report.md') }] })), /not shared with group member b/)
  // An explicit room share lets the whole room see it.
  w.state.sharedDirs = [{ path: shared, rooms: ['r1'], mode: 'read' }]
  assert.equal(fileBoundaryRefusal(w.rt, ga, call('present', { files: [{ path: join(shared, 'report.md') }] })), undefined)
  // Revoked room share: refused again.
  w.state.sharedDirs = []
  assert.match(fileBoundaryRefusal(w.rt, ga, call('present', { files: [{ path: join(shared, 'report.md') }] })), /outside the authorized folders/)
})

test('cross-session file hand-off requires the receiver to be authorized', (t) => {
  const w = world(t, { bots: { a: 'a', b: 'b' } })
  const sa = w.addBot('a')
  const sb = w.addBot('b')
  const shared = join(w.base, 'shared')
  mkdirSync(shared, { recursive: true })
  writeFileSync(join(shared, 'doc.txt'), 'doc')
  w.state.sharedDirs = [{ path: shared, bots: ['b'], mode: 'read' }]
  // b is not authorized for a's private file.
  assert.match(deliveryBoundaryRefusal(w.rt, { fromSessionId: sa, toSessionId: sb, files: [join(w.botDirs.a, 'own.txt')] }), /not authorized/)
  // b is authorized for the shared file; a needs it in its own zone first.
  assert.match(deliveryBoundaryRefusal(w.rt, { fromSessionId: sa, toSessionId: sb, files: [join(shared, 'doc.txt')] }), /outside the authorized folders/)
  w.state.sharedDirs = [{ path: shared, bots: ['a', 'b'], mode: 'read' }]
  assert.equal(deliveryBoundaryRefusal(w.rt, { fromSessionId: sa, toSessionId: sb, files: [join(shared, 'doc.txt')] }), undefined)
  // Same-session hand-off is fine.
  assert.equal(deliveryBoundaryRefusal(w.rt, { fromSessionId: sa, toSessionId: sa, files: [join(w.botDirs.a, 'own.txt')] }), undefined)
  // A receiver that is not a verified Bot Session refuses.
  w.rt.chatOwners.delete(sb)
  assert.match(deliveryBoundaryRefusal(w.rt, { fromSessionId: sa, toSessionId: sb, files: [join(shared, 'doc.txt')] }), /not a Bot Session|owner is unknown/)
})

test('non-file tools pass through untouched; a hard-linked file cannot alias outside content', (t) => {
  const w = world(t, { bots: { a: 'a' } })
  const sa = w.addBot('a')
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('bash', { command: 'cat /etc/passwd' })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, sa, call('web_fetch', { url: 'https://example.com' })), undefined)
  // Hard link from a's folder to a team file aliases outside content.
  linkSync(join(w.team, 'team.txt'), join(w.botDirs.a, 'hard.txt'))
  assert.match(fileBoundaryRefusal(w.rt, sa, call('read', { file_path: join(w.botDirs.a, 'hard.txt') })), /hard-linked/)
})

test('a Session without a verifiable owner or with a symlinked configured folder is refused', (t) => {
  const w = world(t, { bots: { a: 'a' } })
  const sa = w.addBot('a')
  // Configured folder is a symlink: resolved to its target; a link to the team is refused as the zone.
  const link = join(w.base, 'link-team')
  symlinkSync(w.team, link)
  w.state.bots.a.workDir = link
  assert.equal(authorizedFolders(w.rt, sa).roots[0].path, w.team)
  // Configured folder is a symlink to outside: still only that target is the zone.
  const outside = join(w.base, 'outside')
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'o.txt'), 'o')
  const linkOut = join(w.base, 'link-out')
  symlinkSync(outside, linkOut)
  w.state.bots.a.workDir = linkOut
  assert.equal(authorizedFolders(w.rt, sa).roots[0].path, outside)
  assert.match(fileBoundaryRefusal(w.rt, sa, call('read', { file_path: join(w.team, 'team.txt') })), /outside the authorized folders/)
  // Unknown selfOf / botOf.
  w.rt.selfOf = () => undefined
  assert.ok(fileBoundaryRefusal(w.rt, sa, call('read', { file_path: join(outside, 'o.txt') }))?.startsWith(FILE_BOUNDARY_ISSUE))
})


test('a target-room delivery check rejects a non-member sender and private file recipients', (t) => {
  const w = world(t, { bots: { a: 'a-dir', b: 'b-dir', c: 'c-dir' }, rooms: { g: 'g-dir' } })
  const a = w.addBot('a'); const b = w.addBot('b'); const c = w.addBot('c')
  const room = w.addRoom('g', { members: ['a', 'b'] })
  w.state.bots.a.extraDirs = [room.workDir]
  // Shared room folder: A (member) can deliver a file from the group's dir.
  assert.equal(presentDeliveryRefusal(w.rt, { sessionId: a, roomId: room.id, files: [room.workDir + '/room.txt'] }), undefined)
  // C is not a member of room g: the target-room guard refuses before any post.
  assert.match(presentDeliveryRefusal(w.rt, { sessionId: c, roomId: room.id, files: [w.botDirs.c + '/own.txt'] }) ?? '', /File access denied/)
  // Unshared private file cannot be delivered to room g when B is not authorized for it.
  assert.match(presentDeliveryRefusal(w.rt, { sessionId: a, roomId: room.id, files: [w.botDirs.a + '/own.txt'] }) ?? '', /not shared with group member b/)
})

test('grep checks glob/include (not pattern), relative symlink traversal escapes, async inData, and uninitialized group member present', async (t) => {
  const { install: installFileBoundary } = await import('../src/host/file-boundary.js')
  const w = world(t, { bots: { a: 'a-dir', b: 'b-dir' }, rooms: { g: 'g-dir' } })
  const a = w.addBot('a')
  w.addBot('b')
  const room = w.addRoom('g', { members: ['a', 'b'] })
  // grep content regex pattern containing .. is allowed; glob/include targeting .. is refused.
  assert.equal(fileBoundaryRefusal(w.rt, a, call('grep', { path: w.botDirs.a, pattern: 'foo\\.\\.bar' })), undefined)
  assert.match(fileBoundaryRefusal(w.rt, a, call('grep', { path: w.botDirs.a, pattern: 'foo', glob: '../secret*' })) ?? '', /parent directories/)
  assert.match(fileBoundaryRefusal(w.rt, a, call('grep', { path: w.botDirs.a, pattern: 'foo', include: '.git/*' })) ?? '', /protected Git/)
  // Relative symlink `link/../x` escapes outside authorized roots.
  const outside = join(w.base, 'outside')
  mkdirSync(join(outside, 'nested'), { recursive: true })
  symlinkSync(join(outside, 'nested'), join(w.botDirs.a, 'link'))
  assert.match(fileBoundaryRefusal(w.rt, a, { name: 'read', arguments: { file_path: 'link/../x.txt' }, agent: { id: a, session: { id: a, header: { cwd: w.botDirs.a } } } }) ?? '', /outside the authorized folders/)
  // Async rt.inData prevents unconfigured openProject folder from being trusted when inside DS Bot data.
  const openDir = join(w.base, 'open-project')
  mkdirSync(openDir, { recursive: true })
  w.state.bots.c = { id: 'c', name: 'c', sessionId: 'chat-c' }
  w.rt.chatOwners.set('chat-c', 'c')
  w.rt.inData = async dir => dir === openDir
  installFileBoundary(w.rt)
  const blockedOpen = await w.rt.guard.fileBoundaryRefusal('chat-c', {
    name: 'read',
    arguments: { file_path: join(openDir, 'a.txt') },
    agent: { id: 'chat-c', session: { id: 'chat-c', header: { cwd: openDir } } },
  })
  assert.match(blockedOpen ?? '', /DeepSeek Harness data|outside the authorized folders/)
  // Uninitialized group member session shares room.workDir and room.extraDirs.
  delete room.sessions.b
  const extra = join(w.base, 'room-extra')
  mkdirSync(extra, { recursive: true })
  writeFileSync(join(extra, 'shared.txt'), 'ok')
  room.extraDirs = [extra]
  const origExtraDirs = w.rt.extraDirsOf
  w.rt.extraDirsOf = ({ botId, roomId }) => [
    ...(origExtraDirs({ botId }) ?? []),
    ...(roomId !== undefined ? (w.state.rooms[roomId]?.extraDirs ?? []) : []),
  ]
  assert.equal(fileBoundaryRefusal(w.rt, room.sessions.a, call('present', { files: [{ path: join(extra, 'shared.txt') }] })), undefined)
})
