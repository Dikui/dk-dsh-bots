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
  w.addBot('b')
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
  const a = w.addBot('a'); w.addBot('b'); const c = w.addBot('c')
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

test('allows read-only single-file access to session-owned hard-linked attachments while refusing other sessions, searches, writes, and outputs', async (t) => {
  const { install: installFileBoundary } = await import('../src/host/file-boundary.js')
  const w = world(t, { bots: { a: 'a-dir', b: 'b-dir', c: 'c-dir' }, rooms: { g: 'g-dir' } })
  const a = w.addBot('a')
  const b = w.addBot('b')
  const c = w.addBot('c')
  const room = w.addRoom('g', { members: ['a', 'b'] })

  const attRoot = join(w.dshHome, 'attachments', 'v1')
  const objDir = join(attRoot, 'file-objects')
  const filesDir = join(attRoot, 'files')
  const imagesDir = join(attRoot, 'images')
  mkdirSync(objDir, { recursive: true })
  mkdirSync(filesDir, { recursive: true })
  mkdirSync(imagesDir, { recursive: true })

  // Mirror dsh-attachment-local: hard-linked file object (nlink === 2).
  const canonicalObj = join(objDir, 'doc-obj')
  const filePath = join(filesDir, 'doc.pdf')
  const imagePath = join(imagesDir, 'photo.png')
  writeFileSync(canonicalObj, 'pdf-bytes')
  linkSync(canonicalObj, filePath)
  writeFileSync(imagePath, 'png-bytes')

  const fileRef = { attachmentId: 'sha256:file-a', name: 'doc.pdf', bytes: 9 }
  const imgRef = { attachmentId: 'sha256:img-g', mediaType: 'image/png', bytes: 9, width: 1, height: 1 }

  room.log = [{ seq: 1, who: 'User', text: 'look', images: [imgRef] }]
  const sessionA = {
    id: a,
    messages: [{ role: 'user', content: [{ type: 'file', attachment: fileRef }] }],
  }
  const attachments = {
    fileHostPath: ref => (ref?.attachmentId === fileRef.attachmentId ? filePath : undefined),
    imageHostPath: ref => (ref?.attachmentId === imgRef.attachmentId ? imagePath : undefined),
  }
  w.rt.ctx = {
    get: name => (
      name === 'attachments' ? attachments
        : name === 'sessions' ? { get: sid => (sid === a ? sessionA : undefined) }
          : undefined
    ),
  }
  installFileBoundary(w.rt)

  // Owner session can read its own hard-linked file attachment via read, read_image, and document_render input.
  assert.equal(fileBoundaryRefusal(w.rt, a, call('read', { file_path: filePath })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, a, call('read_image', { file_path: filePath })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, a, call('document_render', { path: filePath })), undefined)
  assert.equal(w.rt.guard.isAuthorizedSessionAttachmentRead(a, call('document_render', { path: filePath }), filePath), true)

  // Another Bot cannot read session A's attachment.
  assert.match(fileBoundaryRefusal(w.rt, b, call('read', { file_path: filePath })) ?? '', /outside the authorized folders/)
  assert.equal(w.rt.guard.isAuthorizedSessionAttachmentRead(b, call('read', { file_path: filePath }), filePath), false)

  // Writes, directory searches, present, and document_render outputs targeting attachments/v1 remain denied.
  assert.match(fileBoundaryRefusal(w.rt, a, call('write', { file_path: filePath })) ?? '', /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, a, call('edit', { file_path: filePath })) ?? '', /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, a, call('glob', { path: filesDir, pattern: '*' })) ?? '', /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, a, call('grep', { path: filesDir, pattern: 'pdf' })) ?? '', /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, a, call('present', { files: [{ path: filePath }] })) ?? '', /outside the authorized folders/)
  assert.match(fileBoundaryRefusal(w.rt, a, call('document_render', { path: filePath, output_path: filePath })) ?? '', /outside the authorized folders/)
  assert.equal(w.rt.guard.isAuthorizedSessionAttachmentRead(a, call('document_render', { path: filePath, output_path: filePath }), filePath), false)

  // Group member can read an image ref listed in room.log; non-member C is refused.
  assert.equal(fileBoundaryRefusal(w.rt, room.sessions.a, call('read_image', { file_path: imagePath })), undefined)
  assert.match(fileBoundaryRefusal(w.rt, c, call('read_image', { file_path: imagePath })) ?? '', /outside the authorized folders/)
})

test('isolates external thread segments for attachment reads and blocks nested .bot-inbox writes (Findings 2 & 3)', async (t) => {
  const { install: installFileBoundary } = await import('../src/host/file-boundary.js')
  const w = world(t, { bots: { a: 'a-dir' } })
  const desktopA = w.addBot('a')
  const attRoot = join(w.dshHome, 'attachments', 'v1', 'files')
  mkdirSync(attRoot, { recursive: true })
  const extFile = join(attRoot, 'ext-doc.pdf')
  writeFileSync(extFile, 'ext-pdf')
  const extRef = { attachmentId: 'sha256:ext-1', name: 'ext-doc.pdf', bytes: 7 }

  const ext1Old = 'ext-1-seg-old'
  const ext1Cur = 'ext-1-seg-cur'
  const ext2Cur = 'ext-2-seg-cur'
  const origIsBot = w.rt.isBotSession
  const origSelfOf = w.rt.selfOf
  w.rt.externalOwners = new Map([
    [ext1Cur, { threadId: 'ext-1', botId: 'a' }],
    [ext2Cur, { threadId: 'ext-2', botId: 'a' }],
  ])
  w.rt.externalPastOwners = new Map([[ext1Old, { threadId: 'ext-1', botId: 'a' }]])
  w.state.externalSessions = {
    'ext-1': { threadId: 'ext-1', botId: 'a', sessionId: ext1Cur, segments: [{ sessionId: ext1Old }] },
    'ext-2': { threadId: 'ext-2', botId: 'a', sessionId: ext2Cur, segments: [] },
  }
  w.rt.isBotSession = sid => origIsBot(sid) || w.rt.externalOwners.has(sid)
  w.rt.selfOf = sid => origSelfOf(sid) ?? w.rt.externalOwners.get(sid)?.botId ?? w.rt.externalPastOwners.get(sid)?.botId
  w.rt.partsOf = () => [{ sessionId: ext1Old }]
  const sessions = new Map([
    [ext1Old, { id: ext1Old, messages: [{ role: 'user', content: [{ type: 'file', attachment: extRef }] }] }],
    [ext1Cur, { id: ext1Cur, messages: [] }],
    [ext2Cur, { id: ext2Cur, messages: [] }],
    [desktopA, { id: desktopA, messages: [] }],
  ])
  const attachments = { fileHostPath: ref => (ref?.attachmentId === extRef.attachmentId ? extFile : undefined) }
  w.rt.ctx = {
    get: name => (
      name === 'attachments' ? attachments
        : name === 'sessions' ? { get: sid => sessions.get(sid) }
          : undefined
    ),
  }
  installFileBoundary(w.rt)

  // External thread ext-1 can read an attachment from its own earlier segment, and render into workspace output.
  assert.equal(fileBoundaryRefusal(w.rt, ext1Cur, call('read', { file_path: extFile })), undefined)
  assert.equal(fileBoundaryRefusal(w.rt, ext1Cur, call('document_render', { path: extFile, output_path: 'preview.png' })), undefined)
  assert.equal(w.rt.guard.isAuthorizedSessionAttachmentRead(ext1Cur, call('document_render', { path: extFile, output_path: 'preview.png' }), extFile), true)

  // Sibling external thread ext-2 on the same Bot cannot read ext-1's attachment.
  assert.match(fileBoundaryRefusal(w.rt, ext2Cur, call('read', { file_path: extFile })) ?? '', /outside the authorized folders/)
  assert.equal(w.rt.guard.isAuthorizedSessionAttachmentRead(ext2Cur, call('read', { file_path: extFile }), extFile), false)

  // Relative document_render output_path resolving to the same target file is refused as a write.
  w.rt.sessionFolder = () => attRoot
  assert.match(fileBoundaryRefusal(w.rt, ext1Cur, call('document_render', { path: extFile, output_path: 'ext-doc.pdf' })) ?? '', /outside the authorized folders/)
  assert.equal(w.rt.guard.isAuthorizedSessionAttachmentRead(ext1Cur, call('document_render', { path: extFile, output_path: 'ext-doc.pdf' }), extFile), false)

  // Parent Bot at workspace root can read nested sub/.bot-inbox but cannot write/edit/patch/render into it.
  w.rt.sessionFolder = () => w.botDirs.a
  const nestedInbox = join(w.botDirs.a, 'sub', '.bot-inbox', '0123456789abcdef')
  mkdirSync(nestedInbox, { recursive: true })
  const nestedFile = join(nestedInbox, 'note.txt')
  writeFileSync(nestedFile, 'ro')
  assert.equal(fileBoundaryRefusal(w.rt, desktopA, call('read', { file_path: nestedFile })), undefined)
  assert.match(fileBoundaryRefusal(w.rt, desktopA, call('write', { file_path: nestedFile })) ?? '', /staged inbox files are read-only/)
  assert.match(fileBoundaryRefusal(w.rt, desktopA, call('edit', { file_path: join(nestedInbox, 'new.txt') })) ?? '', /staged inbox files are read-only/)
  assert.match(
    fileBoundaryRefusal(w.rt, desktopA, call('apply_patch', { input: `*** Begin Patch\n*** Update File: ${nestedFile}\n*** End Patch` })) ?? '',
    /staged inbox files are read-only/,
  )
  assert.match(
    fileBoundaryRefusal(w.rt, desktopA, call('document_render', { path: join(w.botDirs.a, 'own.txt'), output_path: 'sub/.bot-inbox/out.png' })) ?? '',
    /staged inbox files are read-only/,
  )
})

test('reads unloaded cold external segments via eventsBackwards and blocks writes when Bot root is inside .bot-inbox (Round-3 Findings 2 & 3)', async (t) => {
  const { install: installFileBoundary } = await import('../src/host/file-boundary.js')
  const w = world(t, { bots: { a: 'a-dir' } })
  const desktopA = w.addBot('a')
  const attRoot = join(w.dshHome, 'attachments', 'v1', 'files')
  mkdirSync(attRoot, { recursive: true })
  const extFile = join(attRoot, 'cold-ext.pdf')
  writeFileSync(extFile, 'cold-pdf')
  const extRef = { attachmentId: 'sha256:cold-ext-1', name: 'cold-ext.pdf', bytes: 8 }

  const ext1Old = 'ext-cold-seg-old'
  const ext1Cur = 'ext-cold-seg-cur'
  const ext2Cur = 'ext-cold-2-cur'
  const origIsBot = w.rt.isBotSession
  const origSelfOf = w.rt.selfOf
  w.rt.externalOwners = new Map([
    [ext1Cur, { threadId: 'ext-cold-1', botId: 'a' }],
    [ext2Cur, { threadId: 'ext-cold-2', botId: 'a' }],
  ])
  w.rt.externalPastOwners = new Map([[ext1Old, { threadId: 'ext-cold-1', botId: 'a' }]])
  w.state.externalSessions = {
    'ext-cold-1': { threadId: 'ext-cold-1', botId: 'a', sessionId: ext1Cur, segments: [{ sessionId: ext1Old, throughSeq: 10 }] },
    'ext-cold-2': { threadId: 'ext-cold-2', botId: 'a', sessionId: ext2Cur, segments: [] },
  }
  w.rt.isBotSession = sid => origIsBot(sid) || w.rt.externalOwners.has(sid)
  w.rt.selfOf = sid => origSelfOf(sid) ?? w.rt.externalOwners.get(sid)?.botId ?? w.rt.externalPastOwners.get(sid)?.botId
  w.rt.partsOf = () => [{ sessionId: desktopA }]
  const attachments = { fileHostPath: ref => (ref?.attachmentId === extRef.attachmentId ? extFile : undefined) }
  // sessions.get returns undefined for the unloaded cold segment; only eventsBackwards has it.
  w.rt.ctx = {
    get: name => (
      name === 'attachments' ? attachments
        : name === 'sessions' ? { get: () => undefined }
          : undefined
    ),
  }
  w.rt.eventsBackwards = async function* (sid) {
    if (sid === ext1Old) {
      yield { seq: 5, type: 'user/message', data: { content: [{ type: 'file', attachment: extRef }] } }
    }
  }
  installFileBoundary(w.rt)

  assert.equal(await w.rt.guard.fileBoundaryRefusal(ext1Cur, call('read', { file_path: extFile })), undefined)
  assert.equal(await w.rt.guard.isAuthorizedSessionAttachmentRead(ext1Cur, call('document_render', { path: extFile, output_path: 'out.png' }), extFile), true)
  assert.match((await w.rt.guard.fileBoundaryRefusal(ext2Cur, call('read', { file_path: extFile }))) ?? '', /outside the authorized folders/)
  assert.match((await w.rt.guard.fileBoundaryRefusal(desktopA, call('read', { file_path: extFile }))) ?? '', /outside the authorized folders/)

  // Bot whose primary root itself sits inside .bot-inbox/bucket can read but cannot write.
  const inboxBucket = join(w.team, '.bot-inbox', '0123456789abcdef')
  mkdirSync(inboxBucket, { recursive: true })
  const inboxFile = join(inboxBucket, 'item.txt')
  writeFileSync(inboxFile, 'ro')
  const inboxBot = w.addBot('inboxbot', { workDir: inboxBucket })
  w.rt.sessionFolder = () => inboxBucket
  assert.equal(fileBoundaryRefusal(w.rt, inboxBot, call('read', { file_path: 'item.txt' })), undefined)
  assert.match(fileBoundaryRefusal(w.rt, inboxBot, call('write', { file_path: 'new.txt' })) ?? '', /staged inbox files are read-only/)
  assert.match(fileBoundaryRefusal(w.rt, inboxBot, call('edit', { file_path: 'item.txt' })) ?? '', /staged inbox files are read-only/)
  assert.match(fileBoundaryRefusal(w.rt, inboxBot, call('apply_patch', { input: '*** Begin Patch\n*** Add File: new.txt\n*** End Patch' })) ?? '', /staged inbox files are read-only/)
})

test('enforces throughSeq on warm resident segments and allows Chief cold-segment attachment reads (Round-4 Finding 2-B)', async (t) => {
  const { install: installFileBoundary } = await import('../src/host/file-boundary.js')
  const w = world(t, { bots: { chief: 'chief-dir', a: 'a-dir' } })
  const chiefSid = w.addBot('chief')
  const botASid = w.addBot('a')
  w.state.mainBotIds = ['chief']

  const attRoot = join(w.dshHome, 'attachments', 'v1', 'files')
  mkdirSync(attRoot, { recursive: true })
  const seq5File = join(attRoot, 'seq5.pdf')
  const seq15File = join(attRoot, 'seq15.pdf')
  const noSeqFile = join(attRoot, 'noseq.pdf')
  const strSeqFile = join(attRoot, 'strseq.pdf')
  const chiefColdFile = join(attRoot, 'chief-cold.pdf')
  writeFileSync(seq5File, 'ok-seq5')
  writeFileSync(seq15File, 'blocked-seq15')
  writeFileSync(noSeqFile, 'blocked-noseq')
  writeFileSync(strSeqFile, 'blocked-strseq')
  writeFileSync(chiefColdFile, 'chief-ok')

  const ref5 = { attachmentId: 'sha256:seq-5', name: 'seq5.pdf', bytes: 7 }
  const ref15 = { attachmentId: 'sha256:seq-15', name: 'seq15.pdf', bytes: 13 }
  const refNoSeq = { attachmentId: 'sha256:no-seq', name: 'noseq.pdf', bytes: 13 }
  const refStrSeq = { attachmentId: 'sha256:str-seq', name: 'strseq.pdf', bytes: 14 }
  const refChief = { attachmentId: 'sha256:chief-cold', name: 'chief-cold.pdf', bytes: 8 }

  const segOld = 'a-seg-old'
  const chiefOld = 'chief-seg-old'
  const eventsById = new Map([
    [segOld, [
      { seq: 5, type: 'user/message', data: { content: [{ type: 'file', attachment: ref5 }] } },
      { seq: '5', type: 'user/message', data: { content: [{ type: 'file', attachment: refStrSeq }] } },
      { type: 'user/message', data: { content: [{ type: 'file', attachment: refNoSeq }] } },
      { seq: 15, type: 'user/message', data: { content: [{ type: 'file', attachment: ref15 }] } },
    ]],
    [chiefOld, [
      { seq: 5, type: 'user/message', data: { content: [{ type: 'file', attachment: refChief }] } },
      { type: 'user/message', data: { content: [{ type: 'file', attachment: refNoSeq }] } },
    ]],
  ])
  const warmSegOld = {
    id: segOld,
    surface: { nodes: [5, { strSeq: true }, { noSeq: true }, 15] },
    eventAt: node => (typeof node === 'number'
      ? eventsById.get(segOld).find(e => e.seq === node)
      : node?.strSeq
        ? eventsById.get(segOld).find(e => e.seq === '5')
        : eventsById.get(segOld).find(e => e.seq === undefined)),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'file', attachment: ref15 }] }],
    messages: [{ role: 'user', content: [{ type: 'file', attachment: ref15 }] }],
  }
  const origParts = w.rt.partsOf
  w.rt.partsOf = botId => (
    botId === 'a'
      ? [{ sessionId: segOld, throughSeq: 10 }, { sessionId: botASid }]
      : botId === 'chief'
        ? [{ sessionId: chiefOld, throughSeq: 10 }, { sessionId: chiefSid }]
        : (origParts?.(botId) ?? [])
  )
  const attachments = {
    fileHostPath: ref => (
      ref?.attachmentId === ref5.attachmentId ? seq5File
        : ref?.attachmentId === ref15.attachmentId ? seq15File
          : ref?.attachmentId === refNoSeq.attachmentId ? noSeqFile
            : ref?.attachmentId === refStrSeq.attachmentId ? strSeqFile
              : ref?.attachmentId === refChief.attachmentId ? chiefColdFile
                : undefined
    ),
  }
  const warmSessions = new Map([[segOld, warmSegOld]])
  w.rt.ctx = {
    get: name => (
      name === 'attachments' ? attachments
        : name === 'sessions' ? { get: sid => warmSessions.get(sid) }
          : undefined
    ),
  }
  w.rt.eventsBackwards = async function* (sid) {
    const list = eventsById.get(sid) ?? []
    for (let i = list.length - 1; i >= 0; i -= 1) yield list[i]
  }
  installFileBoundary(w.rt)

  // Warm resident segment respects throughSeq=10 (allows integer seq=5, denies seq=15, missing seq, and string seq='5').
  assert.equal(await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: seq5File })), undefined)
  assert.match((await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: seq15File }))) ?? '', /outside the authorized folders/)
  assert.match((await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: noSeqFile }))) ?? '', /outside the authorized folders/)
  assert.match((await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: strSeqFile }))) ?? '', /outside the authorized folders/)
  assert.equal(await w.rt.guard.isAuthorizedSessionAttachmentRead(botASid, call('read', { file_path: seq15File }), seq15File), false)

  // Unloaded cold segment behaves identically, rejecting seq=15, missing seq, and string seq='5'.
  warmSessions.delete(segOld)
  assert.equal(await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: seq5File })), undefined)
  assert.match((await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: seq15File }))) ?? '', /outside the authorized folders/)
  assert.match((await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: noSeqFile }))) ?? '', /outside the authorized folders/)
  assert.match((await w.rt.guard.fileBoundaryRefusal(botASid, call('read', { file_path: strSeqFile }))) ?? '', /outside the authorized folders/)

  // Chief cold-segment attachment read under dshHome is allowed, while missing seq and unrelated dshHome reads/outputs stay denied.
  assert.equal(await w.rt.guard.fileBoundaryRefusal(chiefSid, call('read', { file_path: chiefColdFile })), undefined)
  assert.match(
    (await w.rt.guard.fileBoundaryRefusal(chiefSid, call('read', { file_path: noSeqFile }))) ?? '',
    /protected host data/,
  )
  assert.match(
    (await w.rt.guard.fileBoundaryRefusal(chiefSid, call('read', { file_path: join(w.dshHome, 'data', 'secret.txt') }))) ?? '',
    /protected host data/,
  )
  assert.match(
    (await w.rt.guard.fileBoundaryRefusal(chiefSid, call('document_render', { path: chiefColdFile, output_path: join(w.dshHome, 'data', 'out.png') }))) ?? '',
    /protected host data/,
  )
})
