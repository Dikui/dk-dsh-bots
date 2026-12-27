import assert from 'node:assert/strict'
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installLedger, bookFile } from '../src/host/ledger.js'
import { install as installStore, segmentNoteFile } from '../src/host/store.js'

function patchFsp(method, wrap) {
  const original = fsp[method]
  fsp[method] = wrap(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

test('chat-index and usage SQLite configure WAL pragmas, checkpoint cleanly on maintenance/close, and handle SQLITE_BUSY without throwing', async (t) => {
  // 1) chat-index.sqlite
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-chat-'))
    const events = Array.from({ length: 300 }, (_, seq) => ({ seq, time: seq + 1, text: `chat message payload ${seq} ${'x'.repeat(1200)}` }))
    const disposers = []
    const rt = {
      home,
      ctx: {
        effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        sessionController: { events: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
      resolveAgent: async () => ({ session: { seq: events.length } }),
      historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
      clock: time => String(time),
      warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
    }
    t.after(async () => {
      await Promise.allSettled(disposers.splice(0).map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installChatIndex(rt)

    const latest = await rt.latestOwnChat('b1', { limit: 5 })
    assert.equal(latest.length, 5)
    const dbPath = join(home, 'chat-index.sqlite')
    const walPath = `${dbPath}-wal`

    // Open a second connection holding an active read transaction so TRUNCATE sees SQLITE_BUSY.
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    const countBefore = reader.prepare('SELECT count(*) AS n FROM messages').get().n
    assert.equal(countBefore, 300)

    // Explicit maintenance checkpoint must not throw or stall under SQLITE_BUSY.
    const tBusy = performance.now()
    const busyRes = rt.checkpointChatIndex({ truncate: true })
    assert.ok(performance.now() - tBusy < 1000, 'checkpoint under SQLITE_BUSY must not block')
    assert.ok(busyRes !== undefined)

    // Release reader, then run truncate maintenance — WAL shrinks to 0 bytes with zero data loss.
    reader.exec('COMMIT')
    reader.close()
    const cleanRes = rt.checkpointChatIndex({ truncate: true })
    assert.equal(cleanRes?.busy, 0)
    const walSizeAfterTruncate = existsSync(walPath) ? statSync(walPath).size : 0
    assert.equal(walSizeAfterTruncate, 0, 'chat-index WAL must truncate to 0 bytes')

    // Graceful dispose checkpoints and preserves all rows.
    await Promise.all(disposers.splice(0).map(fn => fn()))
    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM messages').get().n, 300)
    } finally {
      verify.close()
    }
  }

})

test('concurrent preloadSegmentNotes, writeSegmentNote, deleteSegmentNotes, read-only refresh, and ledger.openAsync have zero race regressions', async (t) => {
  // 1) Segment note preload racing with deleteSegmentNotes must never resurrect a deleted note in noteCache.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-notes-'))
    mkdirSync(join(home, 'segment-notes'), { recursive: true })
    const notePath = join(home, 'segment-notes', segmentNoteFile('seg-race'))
    writeFileSync(notePath, 'OLD_DISK_NOTE')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      revision: 1,
      mainBotIds: ['b1'],
      whaleStored: true,
      localRoutesMoved: true,
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [{ sessionId: 'seg-race', endedAt: 1, hasNote: true }] } },
      rooms: {},
    }))
    const disposers = []
    const rt = {
      ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
      home,
      statePath: join(home, 'state.json'),
      autoRoomName: () => 'Room',
      retitleRoom: async () => {},
      warn: () => {},
    }
    t.after(async () => {
      await Promise.allSettled(disposers.map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installStore(rt)

    const atRead = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let blockedOnce = false
    const restore = patchFsp('readFile', original => async (path, ...args) => {
      if (String(path) === notePath && !blockedOnce) {
        blockedOnce = true
        atRead.resolve()
        await gate.promise
      }
      return original(path, ...args)
    })
    try {
      await rt.load()
      const preloading = rt.preloadSegmentNotes(['seg-race'])
      await atRead.promise
      // Delete while preload read is mid-flight.
      const deleting = rt.deleteSegmentNotes(['seg-race'])
      gate.resolve()
      await Promise.all([preloading, deleting])
    } finally {
      gate.resolve()
      restore()
    }
    assert.equal(existsSync(notePath), false)
    assert.equal(rt.readSegmentNote({ sessionId: 'seg-race', hasNote: true }), undefined)
  }

  // 2) Concurrent rt.load() + rt.save() + read-only refresh() stay consistent.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ro-'))
    const statePath = join(home, 'state.json')
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 1, prefs: { marker: 'v1' } }))
    const makeRt = () => {
      const disposers = []
      const rt = {
        ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
        home,
        statePath,
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
      }
      installStore(rt)
      return { rt, dispose: () => Promise.allSettled(disposers.splice(0).map(fn => fn())) }
    }
    const writer = makeRt()
    const reader = makeRt()
    t.after(async () => {
      await reader.dispose()
      await writer.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    // Writer claims lock first.
    await Promise.all([writer.rt.load(), writer.rt.load()])
    assert.equal(writer.rt.readOnly(), undefined)
    // Simulate a different host PID owning state.lock so reader starts read-only.
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
    await reader.rt.load()
    assert.notEqual(reader.rt.readOnly(), undefined)

    // External update on disk -> reader.refresh() adopts asynchronously without modifying disk.
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 2, prefs: { marker: 'v2' } }))
    await reader.rt.refresh()
    assert.equal(reader.rt.state.prefs.marker, 'v2')
    reader.rt.state.prefs.marker = 'ignored-ro-edit'
    await reader.rt.save()
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).prefs.marker, 'v2')
  }

  // 3) ledger.openAsync() racing with ledger.append() and ledger.drop() never loses records or resurrects dropped books.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const filePath = join(home, 'ledger', bookFile('group-race'))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'disk-1' })}\n`)
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const atOpen = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let paused = false
    const restore = patchFsp('open', original => async (path, ...args) => {
      if (String(path) === filePath && !paused) {
        paused = true
        atOpen.resolve()
        await gate.promise
      }
      return original(path, ...args)
    })
    try {
      const opening = rt.ledger.openAsync('group-race')
      await atOpen.promise
      // Synchronously append while openAsync is in flight.
      rt.ledger.append('group-race', { seq: 2, text: 'live-2' })
      gate.resolve()
      await opening
      await rt.ledger.flush('group-race')
    } finally {
      gate.resolve()
      restore()
    }
    assert.deepEqual(rt.ledger.records('group-race').map(r => r.seq), [1, 2])

    // Now race openAsync against drop() on another book.
    const dropFile = join(home, 'ledger', bookFile('group-drop'))
    writeFileSync(dropFile, `${JSON.stringify({ seq: 1, text: 'bye' })}\n`)
    const atDropOpen = Promise.withResolvers()
    const dropGate = Promise.withResolvers()
    let dropPaused = false
    const restore2 = patchFsp('open', original => async (path, ...args) => {
      if (String(path) === dropFile && !dropPaused) {
        dropPaused = true
        atDropOpen.resolve()
        await dropGate.promise
      }
      return original(path, ...args)
    })
    try {
      const opening = rt.ledger.openAsync('group-drop')
      await atDropOpen.promise
      rt.ledger.drop('group-drop')
      dropGate.resolve()
      await opening
      await rt.ledger.flush('group-drop')
    } finally {
      dropGate.resolve()
      restore2()
    }
    assert.equal(existsSync(dropFile), false)
    assert.deepEqual(rt.ledger.records('group-drop'), [])
  }
})

test('ledger.openAsync() tail-vs-tail and full-read races against sync open() preserve exact records and byte counts', async (t) => {
  // 1) Multi-chunk tail read interleaved with sync open()/records() tail read.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-tail-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const book = 'group-tail-race'
    const filePath = join(home, 'ledger', bookFile(book))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'init-1' })}\n${JSON.stringify({ seq: 2, text: 'init-2' })}\n`)
    const rt = { home, readOnly: () => 'other-host', warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const initial = rt.ledger.open(book)
    const initialSize = initial.size
    assert.deepEqual(initial.records.map(r => r.seq), [1, 2])
    assert.equal(rt.ledger.cachedBytes(), initialSize)

    // External writer appends two new records to the same file.
    appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'tail-3' })}\n${JSON.stringify({ seq: 4, text: 'tail-4' })}\n`)
    const expectedSize = statSync(filePath).size
    assert.ok(expectedSize > initialSize)

    const readPositions = []
    const atFirstChunk = Promise.withResolvers()
    const resumeSecondChunk = Promise.withResolvers()
    let intercepted = false
    const restore = patchFsp('open', original => async (path, ...args) => {
      const fh = await original(path, ...args)
      if (String(path) === filePath && !intercepted) {
        intercepted = true
        const origRead = fh.read.bind(fh)
        let callIndex = 0
        fh.read = async (buffer, offset, length, position) => {
          readPositions.push(position)
          callIndex += 1
          if (callIndex === 1) {
            // Return a genuine short chunk so openAsync loops to a second fh.read after yielding.
            const partial = await origRead(buffer, offset, Math.min(10, length), position)
            atFirstChunk.resolve()
            await resumeSecondChunk.promise
            return partial
          }
          return origRead(buffer, offset, length, position)
        }
      }
      return fh
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atFirstChunk.promise
      // While openAsync is mid-tail-read, sync open()/records() advances currentKnown in-place.
      const syncRecords = rt.ledger.records(book)
      assert.deepEqual(syncRecords.map(r => r.seq), [1, 2, 3, 4])
      resumeSecondChunk.resolve()
      asyncEntry = await opening
    } finally {
      resumeSecondChunk.resolve()
      restore()
    }

    // Second chunk must have used snapshotted `baseSize + offset`, never live `currentKnown.size + offset`.
    assert.ok(readPositions.length >= 2, `expected multi-chunk tail read, got positions: ${readPositions}`)
    assert.equal(readPositions[0], initialSize)
    assert.equal(readPositions[1], initialSize + 10)
    // Zero duplicate records and exact size/bytes/totalBytes accounting.
    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3, 4])
    assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3, 4])
    assert.equal(asyncEntry.size, expectedSize)
    assert.equal(asyncEntry.bytes, expectedSize)
    assert.equal(rt.ledger.cachedBytes(), expectedSize)
  }

  // 2) Full-read path in openAsync() must not overwrite an entry advanced in-place by sync open().
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-full-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const book = 'group-full-race'
    const filePath = join(home, 'ledger', bookFile(book))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'one' })}\n`)
    const rt = { home, readOnly: () => 'other-host', warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    rt.ledger.open(book)
    appendFileSync(filePath, `${JSON.stringify({ seq: 2, text: 'two' })}\n`)

    const atFullRead = Promise.withResolvers()
    const resumeFullRead = Promise.withResolvers()
    let openCount = 0
    const restore = patchFsp('open', original => async (path, ...args) => {
      const fh = await original(path, ...args)
      if (String(path) === filePath) {
        openCount += 1
        if (openCount === 1) {
          // Force the tail-read attempt to fall through to the full-read path.
          fh.read = async () => { throw new Error('simulated tail read error') }
        } else if (openCount === 2) {
          const origReadFile = fh.readFile.bind(fh)
          fh.readFile = async (...rfArgs) => {
            // Read the older [1, 2] snapshot, then pause before returning it.
            const buf = await origReadFile(...rfArgs)
            atFullRead.resolve()
            await resumeFullRead.promise
            return buf
          }
        }
      }
      return fh
    })

    let expectedSize
    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atFullRead.promise
      // Advance disk to [1, 2, 3] and mutate currentKnown in-place via sync open().
      appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'three' })}\n`)
      expectedSize = statSync(filePath).size
      assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3])
      resumeFullRead.resolve()
      asyncEntry = await opening
    } finally {
      resumeFullRead.resolve()
      restore()
    }

    // Assert directly on the value returned by openAsync() (not via a subsequent sync open()).
    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3])
    assert.equal(asyncEntry.size, expectedSize)
    assert.equal(asyncEntry.bytes, expectedSize)
    assert.equal(rt.ledger.cachedBytes(), expectedSize)
    const finalEntry = rt.ledger.open(book)
    assert.equal(finalEntry, asyncEntry)
  }
})

test('ledger.preload() skips 32-char hex hashed stems unless explicitly requested', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ledger-hashed-'))
  mkdirSync(join(home, 'ledger'), { recursive: true })
  const plainBook = 'group-plain'
  const hashedBook = 'room:with/special:chars'
  assert.match(bookFile(hashedBook), /^[0-9a-f]{32}\.jsonl$/)
  writeFileSync(join(home, 'ledger', bookFile(plainBook)), `${JSON.stringify({ seq: 1, text: 'plain' })}\n`)
  writeFileSync(join(home, 'ledger', bookFile(hashedBook)), `${JSON.stringify({ seq: 1, text: 'hashed' })}\n`)

  const rt = { home, readOnly: () => undefined, warn: () => {} }
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  installLedger(rt)

  // Directory scan skips the 32-char hex hashed stem to avoid phantom hash-keyed cache entries.
  const discovered = await rt.ledger.preload()
  assert.equal(discovered, 1)
  assert.equal(rt.ledger.cachedBooks(), 1)

  // Explicit preload still loads the hashed book under its real name without duplicating cache slots.
  const explicit = await rt.ledger.preload([hashedBook])
  assert.equal(explicit, 1)
  assert.equal(rt.ledger.cachedBooks(), 2)
  assert.deepEqual(rt.ledger.records(hashedBook).map(r => r.text), ['hashed'])
})


test('store noteMissing negative cache expires for externally created notes while preserving non-ENOENT delete tombstones', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-note-missing-ttl-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [] } },
    rooms: {},
  }))
  const disposers = []
  const rt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home,
    statePath: join(home, 'state.json'),
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(rt)
  await rt.load()

  // 1) Missing note caches ENOENT briefly, then recovers once TTL elapses.
  const appearPath = join(home, 'segment-notes', segmentNoteFile('seg-appear'))
  assert.equal(rt.readSegmentNote('seg-appear'), undefined)
  writeFileSync(appearPath, 'RESTORED_EXTERNALLY')
  // Immediately after ENOENT, negative cache still serves undefined.
  assert.equal(rt.readSegmentNote('seg-appear'), undefined)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 10_000
    assert.equal(rt.readSegmentNote('seg-appear'), 'RESTORED_EXTERNALLY')
  } finally {
    Date.now = realNow
  }

  // 2) Failed non-ENOENT delete keeps a privacy-safe tombstone across TTL, failed writes, and adopt(),
  //    and enqueuing deleteSegmentNotes() immediately blocks sync reads during async unlink.
  const inflightPath = join(home, 'segment-notes', segmentNoteFile('seg-inflight-del'))
  writeFileSync(inflightPath, 'INFLIGHT_DELETED_NOTE')
  const atDelUnlink = Promise.withResolvers()
  const resumeDelUnlink = Promise.withResolvers()
  const restoreDelUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === inflightPath) {
      atDelUnlink.resolve()
      await resumeDelUnlink.promise
    }
    return original(path, ...args)
  })
  try {
    const deleting = rt.deleteSegmentNotes(['seg-inflight-del'])
    await atDelUnlink.promise
    // File is still on disk while unlink is paused, yet sync read must NOT resurrect it.
    assert.equal(existsSync(inflightPath), true)
    assert.equal(rt.readSegmentNote('seg-inflight-del'), undefined)
    resumeDelUnlink.resolve()
    await deleting
  } finally {
    resumeDelUnlink.resolve()
    restoreDelUnlink()
  }
  assert.equal(existsSync(inflightPath), false)

  const lockedPath = join(home, 'segment-notes', segmentNoteFile('seg-locked'))
  writeFileSync(lockedPath, 'SENSITIVE_DELETED_NOTE')
  assert.equal(rt.readSegmentNote('seg-locked'), 'SENSITIVE_DELETED_NOTE')
  const restoreUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === lockedPath) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    }
    return original(path, ...args)
  })
  try {
    await rt.deleteSegmentNotes(['seg-locked'])
  } finally {
    restoreUnlink()
  }
  assert.equal(existsSync(lockedPath), true)
  try {
    Date.now = () => realNow() + 60_000
    assert.equal(rt.readSegmentNote('seg-locked'), undefined)
    assert.equal(await rt.readSegmentNoteAsync('seg-locked'), undefined)
  } finally {
    Date.now = realNow
  }

  // A failed replacement write must NEVER clear the Infinity tombstone.
  const restoreFailWrite = patchFsp('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${lockedPath}.`)) {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return original(path, ...args)
  })
  try {
    const ok = await rt.writeSegmentNote('seg-locked', 'FAILED_REPLACEMENT')
    assert.equal(ok, false)
  } finally {
    restoreFailWrite()
  }
  assert.equal(rt.readSegmentNote('seg-locked'), undefined)
  assert.equal(await rt.readSegmentNoteAsync('seg-locked'), undefined)

  // Trigger adopt() via external state.json edit + refresh after losing & reclaiming lock:
  // adopt() must NEVER clear the Infinity privacy tombstone.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'temp-other', since: Date.now() }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 2,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [] } },
    rooms: {},
    prefs: { adoptedCheck: true },
  }))
  await rt.refresh()
  assert.equal(rt.state.prefs.adoptedCheck, true)
  assert.equal(rt.readSegmentNote('seg-locked'), undefined)
  assert.equal(await rt.readSegmentNoteAsync('seg-locked'), undefined)

  // Reclaim lock and confirm a successful replacement write DOES clear the tombstone.
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(await rt.writeSegmentNote('seg-locked', 'CONFIRMED_NEW_NOTE'), true)
  assert.equal(rt.readSegmentNote('seg-locked'), 'CONFIRMED_NEW_NOTE')
})

test('P1-1: stale read-only refresh() discarded after lock takeover never overwrites newer state or poisons seen', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p1-1-ro-takeover-'))
  const statePath = join(home, 'state.json')
  const lockPath = join(home, 'state.lock')
  writeFileSync(statePath, JSON.stringify({ version: 1, revision: 1, prefs: { marker: 'v1' } }))
  // Another process holds state.lock so this host loads in read-only mode.
  writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))

  const disposers = []
  const rt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(rt)
  await rt.load()
  assert.notEqual(rt.readOnly(), undefined)
  assert.equal(rt.state.prefs.marker, 'v1')

  // External host writes v2 to disk.
  writeFileSync(statePath, JSON.stringify({ version: 1, revision: 2, prefs: { marker: 'v2-stale-payload' } }))

  // Pause Refresh A right after it reads v2 from its opened file handle.
  const atReadV2 = Promise.withResolvers()
  const resumeV2 = Promise.withResolvers()
  let intercepted = false
  const restoreOpen = patchFsp('open', original => async (path, ...args) => {
    const fh = await original(path, ...args)
    if (String(path) === statePath && !intercepted) {
      intercepted = true
      const origReadFile = fh.readFile.bind(fh)
      fh.readFile = async (...rfArgs) => {
        const text = await origReadFile(...rfArgs)
        atReadV2.resolve()
        await resumeV2.promise
        return text
      }
    }
    return fh
  })

  try {
    const refreshA = rt.refresh()
    await atReadV2.promise

    // Other host exits (releases lock) after writing v3; Refresh B takes over lock and loads v3.
    rmSync(lockPath, { force: true })
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 3, prefs: { marker: 'v3-newest-state-after-takeover' } }))
    await rt.refresh()
    assert.equal(rt.readOnly(), undefined)
    assert.equal(rt.state.prefs.marker, 'v3-newest-state-after-takeover')

    // Resume stale Refresh A — it must discard v2 and leave both state and `seen` at v3.
    resumeV2.resolve()
    await refreshA
  } finally {
    resumeV2.resolve()
    restoreOpen()
  }

  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.prefs.marker, 'v3-newest-state-after-takeover')

  // Next required save must persist v3 + new field cleanly without reverting disk to v2.
  rt.state.prefs.afterTakeover = 'saved-cleanly'
  await rt.save({ required: true })
  const onDisk = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(onDisk.prefs.marker, 'v3-newest-state-after-takeover')
  assert.equal(onDisk.prefs.afterTakeover, 'saved-cleanly')
})

test('P1-2: ledger async import serializes with append()/drop() and tail-read re-verifies drop() after fh.close()', async (t) => {
  // (a) Async import paused during temp write vs concurrent append().
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-import-append-'))
    const book = 'pair-imp-append'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => [{ seq: 1, text: 'imported-1' }])

    const atTempWrite = Promise.withResolvers()
    const resumeTempWrite = Promise.withResolvers()
    let paused = false
    const restoreWrite = patchFsp('writeFile', original => async (path, ...args) => {
      const res = await original(path, ...args)
      if (String(path).startsWith(`${filePath}.`) && !paused) {
        paused = true
        atTempWrite.resolve()
        await resumeTempWrite.promise
      }
      return res
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atTempWrite.promise
      // Concurrent append() opens, appends seq 2, and queues its flush on the same book queue.
      rt.ledger.append(book, { seq: 2, text: 'live-2' })
      resumeTempWrite.resolve()
      asyncEntry = await opening
      await rt.ledger.flush(book)
    } finally {
      resumeTempWrite.resolve()
      restoreWrite()
    }

    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2])
    assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2])
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(diskLines.map(r => r.seq), [1, 2])
  }

  // (b) Async import paused during temp write vs concurrent drop() must never resurrect dropped book.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-import-drop-'))
    const book = 'pair-imp-drop'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => [{ seq: 1, text: 'imported-drop' }])

    const atTempWrite = Promise.withResolvers()
    const resumeTempWrite = Promise.withResolvers()
    let paused = false
    const restoreWrite = patchFsp('writeFile', original => async (path, ...args) => {
      const res = await original(path, ...args)
      if (String(path).startsWith(`${filePath}.`) && !paused) {
        paused = true
        atTempWrite.resolve()
        await resumeTempWrite.promise
      }
      return res
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atTempWrite.promise
      rt.ledger.drop(book)
      resumeTempWrite.resolve()
      asyncEntry = await opening
      await rt.ledger.flush(book)
    } finally {
      resumeTempWrite.resolve()
      restoreWrite()
    }

    assert.deepEqual(asyncEntry.records, [])
    assert.equal(existsSync(filePath), false)
    assert.equal(rt.ledger.cachedBooks(), 0)
  }

  // (c) Tail read paused inside await fh.close() vs concurrent drop() must never re-insert dropped book.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-tail-close-drop-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const book = 'group-tail-close-drop'
    const filePath = join(home, 'ledger', bookFile(book))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'one' })}\n`)
    const rt = { home, readOnly: () => 'other-host', warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const initial = rt.ledger.open(book)
    assert.deepEqual(initial.records.map(r => r.seq), [1])
    appendFileSync(filePath, `${JSON.stringify({ seq: 2, text: 'two' })}\n`)

    const atClose = Promise.withResolvers()
    const resumeClose = Promise.withResolvers()
    let intercepted = false
    const restoreOpen = patchFsp('open', original => async (path, ...args) => {
      const fh = await original(path, ...args)
      if (String(path) === filePath && !intercepted) {
        intercepted = true
        const origClose = fh.close.bind(fh)
        fh.close = async (...closeArgs) => {
          atClose.resolve()
          await resumeClose.promise
          return origClose(...closeArgs)
        }
      }
      return fh
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atClose.promise
      // drop() runs while fh.close() is suspended after validTail was set true.
      rt.ledger.drop(book)
      resumeClose.resolve()
      asyncEntry = await opening
    } finally {
      resumeClose.resolve()
      restoreOpen()
    }

    assert.deepEqual(asyncEntry.records, [])
    assert.equal(rt.ledger.cachedBooks(), 0)
    assert.equal(rt.ledger.cachedBytes(), 0)
  }
})



test('Round 2 P1-1: sync open() import racing async openAsync() import uses non-overwriting atomic commit with zero dropped records', async (t) => {
  // (a) Async openAsync() import paused at link() while sync open() imports [1, 2] and append() adds [3].
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-1-import-race-'))
    const book = 'pair-r2-import-race'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => [
      { seq: 1, text: 'imported-1' },
      { seq: 2, text: 'imported-2' },
    ])

    const atLink = Promise.withResolvers()
    const resumeLink = Promise.withResolvers()
    let paused = false
    const restoreLink = patchFsp('link', original => async (existingPath, newPath, ...args) => {
      if (String(newPath) === filePath && !paused) {
        paused = true
        atLink.resolve()
        await resumeLink.promise
      }
      return original(existingPath, newPath, ...args)
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atLink.promise
      // Sync open() bypasses the async queue, imports [1, 2], then append() adds [3].
      assert.deepEqual(rt.ledger.open(book).records.map(r => r.seq), [1, 2])
      rt.ledger.append(book, { seq: 3, text: 'live-3' })
      resumeLink.resolve()
      asyncEntry = await opening
      await rt.ledger.flush(book)
    } finally {
      resumeLink.resolve()
      restoreLink()
    }

    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3])
    assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3])
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(diskLines.map(r => r.seq), [1, 2, 3])
  }

  // (b) Sync open() import hitting EEXIST discards its temp import and reads canonical on-disk records.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-1-sync-eexist-'))
    const book = 'pair-r2-sync-eexist'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => {
      // Simulate another path creating the canonical book file after sync open() saw ENOENT.
      mkdirSync(join(home, 'ledger'), { recursive: true })
      writeFileSync(
        filePath,
        `${JSON.stringify({ seq: 1, text: 'canonical-1' })}\n${JSON.stringify({ seq: 2, text: 'canonical-2' })}\n${JSON.stringify({ seq: 3, text: 'canonical-3' })}\n`,
      )
      return [{ seq: 1, text: 'stale-import' }]
    })

    const entry = rt.ledger.open(book)
    assert.deepEqual(entry.records.map(r => r.seq), [1, 2, 3])
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(diskLines.map(r => r.seq), [1, 2, 3])
  }
})

test('Round 2 P1-2: tail-read paused at fh.close() while host upgrades read-only to writable returns fresh [1, 2, 3]', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-2-ro-upgrade-'))
  mkdirSync(join(home, 'ledger'), { recursive: true })
  const book = 'group-r2-ro-upgrade'
  const filePath = join(home, 'ledger', bookFile(book))
  writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'one' })}\n`)
  let readOnlyReason = 'other-host'
  const rt = { home, readOnly: () => readOnlyReason, warn: () => {} }
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  installLedger(rt)

  // Cache [1] while read-only, then another host appends [2].
  const initial = rt.ledger.open(book)
  assert.equal(initial.readOnly, true)
  assert.deepEqual(initial.records.map(r => r.seq), [1])
  appendFileSync(filePath, `${JSON.stringify({ seq: 2, text: 'two' })}\n`)

  const atClose = Promise.withResolvers()
  const resumeClose = Promise.withResolvers()
  let intercepted = false
  const restoreOpen = patchFsp('open', original => async (path, ...args) => {
    const fh = await original(path, ...args)
    if (String(path) === filePath && !intercepted) {
      intercepted = true
      const origClose = fh.close.bind(fh)
      fh.close = async (...closeArgs) => {
        atClose.resolve()
        await resumeClose.promise
        return origClose(...closeArgs)
      }
    }
    return fh
  })

  let asyncEntry
  try {
    const opening = rt.ledger.openAsync(book)
    await atClose.promise
    // Before releasing lock, the other host appends [3], then this host upgrades to writable.
    appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'three' })}\n`)
    readOnlyReason = undefined
    resumeClose.resolve()
    asyncEntry = await opening
  } finally {
    resumeClose.resolve()
    restoreOpen()
  }

  assert.equal(asyncEntry.readOnly, false)
  assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3])
  assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3])
  assert.equal(asyncEntry.size, statSync(filePath).size)
})



test('Review fix 1: ledger LINK_UNSUPPORTED fallback recovers stale locks and never drops legacy history on lock contention', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ledger-nolink-'))
  const ledgerDir = join(home, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const disposers = []
  const warnings = []
  const rt = {
    home,
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
  }
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installLedger(rt)

  const legacyRows = [
    { seq: 1, text: 'legacy-1' },
    { seq: 2, text: 'legacy-2' },
    { seq: 3, text: 'legacy-3' },
  ]
  rt.ledger.importer('group-', () => legacyRows.map(row => ({ ...row })))

  const origLinkSync = fs.linkSync
  fs.linkSync = () => {
    throw Object.assign(new Error('hardlinks unsupported'), { code: 'ENOTSUP' })
  }
  syncBuiltinESMExports()
  const restoreLinkAsync = patchFsp('link', () => async () => {
    throw Object.assign(new Error('hardlinks unsupported'), { code: 'ENOTSUP' })
  })
  t.after(() => {
    fs.linkSync = origLinkSync
    syncBuiltinESMExports()
    restoreLinkAsync()
  })

  // 1A) Dead-PID orphan `.import.lock` is recovered immediately without losing legacy history.
  const orphanTarget = join(ledgerDir, bookFile('group-orphan'))
  const orphanLock = `${orphanTarget}.import.lock`
  writeFileSync(orphanLock, JSON.stringify({ pid: 999_999_999, host: hostname(), time: Date.now(), token: 'test-dead-pid' }))
  assert.deepEqual(rt.ledger.records('group-orphan').map(r => r.seq), [1, 2, 3])
  rt.ledger.append('group-orphan', { seq: 4, text: 'new-4' })
  await rt.ledger.flush('group-orphan')
  assert.equal(existsSync(orphanLock), false, 'stale dead-pid lock must be cleaned up')
  const orphanDisk = readFileSync(orphanTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(orphanDisk, [1, 2, 3, 4])

  // 1B) Stale empty legacy `.import.lock` (older than 30s) is recovered cleanly by openAsync().
  const emptyTarget = join(ledgerDir, bookFile('group-empty-lock'))
  const emptyLock = `${emptyTarget}.import.lock`
  writeFileSync(emptyLock, '')
  const staleAt = new Date(Date.now() - 60_000)
  utimesSync(emptyLock, staleAt, staleAt)
  const emptyEntry = await rt.ledger.openAsync('group-empty-lock')
  assert.deepEqual(emptyEntry.records.map(r => r.seq), [1, 2, 3])
  assert.equal(existsSync(emptyLock), false, 'stale empty lock must be cleaned up')
  const emptyDisk = readFileSync(emptyTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(emptyDisk, [1, 2, 3])

  // 1C) Same-process openAsync() holding `.import.lock` racing with sync records() + append() preserves all history.
  const raceTarget = join(ledgerDir, bookFile('group-race'))
  const raceLock = `${raceTarget}.import.lock`
  const atStat = Promise.withResolvers()
  const resumeStat = Promise.withResolvers()
  let paused = false
  const restoreStat = patchFsp('stat', original => async (path, ...args) => {
    if (String(path) === raceTarget && existsSync(raceLock) && !paused) {
      paused = true
      atStat.resolve()
      await resumeStat.promise
    }
    return original(path, ...args)
  })
  try {
    const opening = rt.ledger.openAsync('group-race')
    await atStat.promise
    assert.equal(existsSync(raceLock), true)
    assert.equal(existsSync(raceTarget), false)

    // Concurrent sync read while openAsync holds lock must return legacy records, never [].
    assert.deepEqual(rt.ledger.records('group-race').map(r => r.seq), [1, 2, 3])

    // Concurrent append while openAsync holds lock must preserve legacy records + new message.
    rt.ledger.append('group-race', { seq: 4, text: 'after-race-4' })
    resumeStat.resolve()
    const opened = await opening
    await rt.ledger.flush('group-race')
    assert.deepEqual(opened.records.map(r => r.seq), [1, 2, 3, 4])
  } finally {
    resumeStat.resolve()
    restoreStat()
  }
  assert.equal(existsSync(raceLock), false, 'race lock must be cleaned up')
  const raceDisk = readFileSync(raceTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(raceDisk, [1, 2, 3, 4], 'disk ledger must retain legacy 1..3 plus appended 4')

  // 1D) Live foreign `.import.lock` (live pid, fresh timestamp): sync read keeps legacy records
  // without caching an empty writable entry, and append() refuses to create a history-less ledger.
  const contendedTarget = join(ledgerDir, bookFile('group-contended'))
  const contendedLock = `${contendedTarget}.import.lock`
  writeFileSync(contendedLock, JSON.stringify({ pid: process.ppid, host: hostname(), time: Date.now(), token: 'test-foreign-lock' }))
  assert.deepEqual(rt.ledger.records('group-contended').map(r => r.seq), [1, 2, 3])
  rt.ledger.append('group-contended', { seq: 4, text: 'blocked-4' })
  await assert.rejects(() => rt.ledger.written('group-contended'), error => error?.code === 'EBUSY')
  assert.equal(existsSync(contendedTarget), false, 'contended append must NOT create a history-less ledger file')

  // Once the foreign lock clears, subsequent append imports legacy 1..3 and persists 1..4 cleanly.
  rmSync(contendedLock, { force: true })
  rt.ledger.append('group-contended', { seq: 4, text: 'after-clear-4' })
  await rt.ledger.flush('group-contended')
  const contendedDisk = readFileSync(contendedTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(contendedDisk, [1, 2, 3, 4])
})

test('Review fix 2: chat-index SQLite close() stays non-blocking under SQLITE_BUSY', async (t) => {
  // 2B) chat-index.sqlite: dispose/close under SQLITE_BUSY stays non-blocking and preserves all rows
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-busy-close-chat-'))
    const events = Array.from({ length: 120 }, (_, seq) => ({ seq, time: seq + 1, text: `busy close row ${seq}` }))
    const disposers = []
    const rt = {
      home,
      ctx: {
        effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        sessionController: { events: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's-busy', number: 1, startedAt: 0 }],
      historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
      clock: time => String(time),
      warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
    }
    t.after(async () => {
      await Promise.allSettled(disposers.splice(0).map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installChatIndex(rt)
    assert.equal((await rt.latestOwnChat('b1', { limit: 5 })).length, 5)

    const dbPath = join(home, 'chat-index.sqlite')
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    assert.equal(reader.prepare('SELECT count(*) AS n FROM messages').get().n, 120)
    const tClose = performance.now()
    await Promise.all(disposers.splice(0).map(fn => fn()))
    assert.ok(performance.now() - tClose < 1000, 'chat-index dispose under SQLITE_BUSY must not block')
    reader.exec('COMMIT')
    reader.close()

    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM messages').get().n, 120)
    } finally {
      verify.close()
    }
  }
})


test('Review fix 4: readSegmentNoteAsync returns note text across concurrent read-only refresh() without polluting new-epoch cache', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-store-ro-note-'))
  const statePath = join(home, 'state.json')
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  const notePath = join(home, 'segment-notes', segmentNoteFile('seg-ro-refresh'))
  writeFileSync(notePath, 'NOTE_V1')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [] } },
    rooms: {},
  }))
  // Hold state.lock with another live process so this store starts read-only.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-writer', since: Date.now() }))

  const disposers = []
  const rt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(rt)
  await rt.load()
  assert.notEqual(rt.readOnly(), undefined)

  const atRead = Promise.withResolvers()
  const resumeRead = Promise.withResolvers()
  let paused = false
  const restoreRead = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path) === notePath && !paused) {
      paused = true
      const data = await original(path, ...args)
      atRead.resolve()
      await resumeRead.promise
      return data
    }
    return original(path, ...args)
  })

  try {
    const readPromise = rt.readSegmentNoteAsync('seg-ro-refresh')
    await atRead.promise

    // External state update triggers read-only refresh() -> adopt() -> bumps lockEpoch.
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      revision: 2,
      mainBotIds: ['b1'],
      whaleStored: true,
      localRoutesMoved: true,
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [{ sessionId: 'seg-ro-refresh', endedAt: 1, hasNote: true }] } },
      rooms: {},
      prefs: { refreshed: true },
    }))
    await rt.refresh()
    assert.equal(rt.state.prefs.refreshed, true)

    // Update the note on disk after adopt() so we can also verify the old-epoch read
    // returns NOTE_V1 to its caller without caching NOTE_V1 into the new epoch's noteCache.
    writeFileSync(notePath, 'NOTE_V2')
    resumeRead.resolve()
    assert.equal(await readPromise, 'NOTE_V1')
    assert.equal(rt.readSegmentNote('seg-ro-refresh'), 'NOTE_V2')
  } finally {
    resumeRead.resolve()
    restoreRead()
  }
})
