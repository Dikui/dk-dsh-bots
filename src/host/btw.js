// Aside cards (btw) are the earlier single-shot aside: the ask path is gone,
// but existing cards stay readable until the user deletes them. Shared snapshot,
// turn-anchor, and model-call helpers now live in aside.js.
// Cards live in a file per Bot and part (<home>/btw/<botId>/<partId>.json), not
// in state.json, so a save never rewrites them; only the host that owns the
// team writes them.
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { RESTART_ERROR, locatePrivate, registerAnchor } from './aside.js'
import { replaceFile } from './files.js'

// Temporary re-exports for callers and tests not yet switched to ./aside.js.
export { EMPTY_ERROR, RESTART_ERROR, TOOL_ERROR, callAside, locatePrivate, openTurnAt, snapshotOf, trimToolBoundary } from './aside.js'

const MAX_HISTORICAL_PARTS = 50

export function install(rt) {
  const { ctx, state } = rt
  registerAnchor(ctx)
  const dropped = new Set()

  // Cards by Bot and part. A part's list is read from
  // <home>/btw/<botId>/<partId>.json on first need and kept here; writes are
  // whole-file replaces, queued so a finish and a cancel never interleave. A
  // runtime without a home (a bare channel install) keeps cards in memory only.
  const cardsDir = typeof rt.home === 'string' ? join(rt.home, 'btw') : undefined
  const partFile = (botId, partId) => join(cardsDir, botId, `${partId}.json`)
  const partKey = (botId, partId) => `${botId}/${partId}`
  const writes = () => rt.readOnly?.() === undefined
  const writeKey = (botId, partId) => `${botId}:${partId}`
  /** @type {Map<string, Map<string, object[]>>} */
  const cards = new Map()
  // Bounded LRU of cached non-current parts (`botId\0partId`) so paging old history does not grow RAM unboundedly.
  const historicalParts = new Set()
  const reading = new Map()
  const writingParts = new Map()
  let writing = Promise.resolve()
  let deleting = Promise.resolve()

  const histKey = (botId, partId) => `${botId}\0${partId}`
  const isCurrentPart = (botId, partId) => rt.chatOf?.(botId) === partId
  const trackPart = (botId, partId) => {
    if (cardsDir === undefined || dropped.has(botId)) return
    const key = histKey(botId, partId)
    if (isCurrentPart(botId, partId)) {
      historicalParts.delete(key)
      const byBot = cards.get(botId)
      if (byBot !== undefined) {
        for (const cachedPart of byBot.keys()) {
          if (cachedPart !== partId) historicalParts.add(histKey(botId, cachedPart))
        }
      }
    } else {
      historicalParts.delete(key)
      historicalParts.add(key)
    }
    if (historicalParts.size <= MAX_HISTORICAL_PARTS) return
    for (const oldest of historicalParts) {
      if (historicalParts.size <= MAX_HISTORICAL_PARTS) break
      if (oldest === key) continue
      const sep = oldest.indexOf('\0')
      const bId = oldest.slice(0, sep)
      const pId = oldest.slice(sep + 1)
      if (isCurrentPart(bId, pId)) {
        historicalParts.delete(oldest)
        continue
      }
      if (reading.has(partKey(bId, pId)) || writingParts.has(writeKey(bId, pId))) continue
      historicalParts.delete(oldest)
      const byBot = cards.get(bId)
      if (byBot !== undefined) {
        byBot.delete(pId)
        if (byBot.size === 0) cards.delete(bId)
      }
    }
  }

  const listOf = (botId, partId) => cards.get(botId)?.get(partId) ?? []

  const writePart = (botId, partId, list) => {
    const key = writeKey(botId, partId)
    const snapshot = [...(list ?? cards.get(botId)?.get(partId) ?? [])]
    writingParts.set(key, (writingParts.get(key) ?? 0) + 1)
    const run = writing.then(async () => {
      if (cardsDir === undefined || !writes() || dropped.has(botId) || rt.botOf(botId) === undefined) return
      const path = partFile(botId, partId)
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.tmp`
      try {
        await writeFile(temp, JSON.stringify(snapshot, null, 2), 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).finally(() => {
      const remaining = (writingParts.get(key) ?? 0) - 1
      if (remaining <= 0) writingParts.delete(key)
      else writingParts.set(key, remaining)
    })
    writing = run.catch(() => {})
    return run
  }

  // A part's list, reading its file once. The owning host records the restart a
  // previous process left behind: an 'answering' card could only have failed
  // with it, and the file is written again. A reading host keeps the cards as
  // they were saved.
  async function readPart(botId, partId) {
    const held = cards.get(botId)?.get(partId)
    if (held !== undefined) {
      trackPart(botId, partId)
      return held
    }
    const key = partKey(botId, partId)
    const pending = reading.get(key)
    if (pending !== undefined) return pending
    const job = (async () => {
      let list = []
      if (cardsDir === undefined) {
        if (dropped.has(botId)) return list
        let byBot = cards.get(botId)
        if (byBot === undefined) { byBot = new Map(); cards.set(botId, byBot) }
        byBot.set(partId, list)
        trackPart(botId, partId)
        return list
      }
      try {
        const parsed = JSON.parse(await readFile(partFile(botId, partId), 'utf8'))
        if (Array.isArray(parsed)) {
          list = parsed.filter(card => card !== null && typeof card === 'object' && !Array.isArray(card))
            .map(card => ({ ...card, botId, partId }))
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable btw cards %s: %s', partFile(botId, partId), error?.code ?? error)
      }
      if (dropped.has(botId)) return list
      let byBot = cards.get(botId)
      if (byBot === undefined) { byBot = new Map(); cards.set(botId, byBot) }
      if (writes()) {
        const now = Date.now()
        let touched = false
        list = list.map((card) => {
          if (card.status !== 'answering') return card
          touched = true
          return { ...card, status: 'failed', error: card.error ?? RESTART_ERROR, finishedAt: card.finishedAt ?? now }
        })
        byBot.set(partId, list)
        if (touched) await writePart(botId, partId, list).catch(error => rt.warn('ds-bot: btw cards of %s not saved: %s', botId, error))
        if (dropped.has(botId)) return list
      } else {
        byBot.set(partId, list)
      }
      trackPart(botId, partId)
      return cards.get(botId)?.get(partId) ?? list
    })()
    reading.set(key, job)
    try {
      return await job
    } finally {
      reading.delete(key)
    }
  }

  // Only each Bot's current part is read up front. An earlier part's file is
  // read when that part's history is asked for (parts.js's earlier page).
  const originalLoad = rt.load?.bind(rt)
  if (typeof originalLoad === 'function') {
    let ready
    rt.load = () => (ready ??= (async () => {
      await originalLoad()
      for (const botId of Object.keys(state.bots)) await readPart(botId, rt.chatOf(botId))
    })())
  }

  const originalRefresh = rt.refresh?.bind(rt)
  if (typeof originalRefresh === 'function') {
    rt.refresh = async () => {
      const wasWriting = writes()
      await originalRefresh()
      // Taking over a team the other host closed makes this one the writer:
      // re-read the loaded parts so a leftover 'answering' is recorded now.
      if (wasWriting || !writes()) return
      for (const [botId, byBot] of cards) {
        const parts = Array.from(byBot.keys())
        byBot.clear()
        for (const partId of parts) await readPart(botId, partId)
      }
    }
  }

  // The team view carries each Bot's current part only; earlier parts come with
  // their history pages.
  const btwView = () => {
    const view = {}
    for (const botId of Object.keys(state.bots)) {
      const list = listOf(botId, rt.chatOf(botId))
      if (list.length > 0) view[botId] = list
    }
    return view
  }

  // Deleting a card removes only that saved aside. The whole read-modify-write
  // is queued so two cards deleted together cannot restore each other. A state
  // save afterwards bumps the revision, so every window polls the new lists.
  function btwDelete({ sessionId, cardId }) {
    const run = deleting.then(async () => {
      const { botId } = locatePrivate(rt, sessionId, "Side chat is only available in a Bot's private chat.")
      const list = await readPart(botId, sessionId)
      if (dropped.has(botId)) return { deleted: false }
      const next = list.filter(card => card?.id !== cardId)
      if (next.length === list.length) return { deleted: false }
      let byBot = cards.get(botId)
      if (byBot === undefined) { byBot = new Map(); cards.set(botId, byBot) }
      byBot.set(sessionId, next)
      try {
        await writePart(botId, sessionId, next)
      } catch (error) {
        if (!dropped.has(botId)) {
          let rollback = cards.get(botId)
          if (rollback === undefined) { rollback = new Map(); cards.set(botId, rollback) }
          rollback.set(sessionId, list)
          trackPart(botId, sessionId)
        }
        throw error
      }
      if (dropped.has(botId)) return { deleted: false }
      trackPart(botId, sessionId)
      await rt.save()
      return { deleted: true }
    })
    deleting = run.catch(() => {})
    return run
  }

  // Plugin unload; queued deletes and their file writes have to finish.
  async function btwDispose() {
    await deleting
    await writing
    cards.clear()
    historicalParts.clear()
    reading.clear()
    writingParts.clear()
  }

  // Clears the Bot's cards before the roster save.
  async function dropBot(botId) {
    dropped.add(botId)
    cards.delete(botId)
    const histPrefix = `${botId}\0`
    for (const key of historicalParts) if (key.startsWith(histPrefix)) historicalParts.delete(key)
    for (const key of reading.keys()) if (key.startsWith(`${botId}/`)) reading.delete(key)
    if (cardsDir !== undefined && writes()) await rm(join(cardsDir, botId), { recursive: true, force: true }).catch(error => rt.warn('ds-bot: btw cards of %s not removed: %s', botId, error))
  }

  // Channel can be installed without the roster (the thinking route test).
  rt.onBotDelete?.(dropBot)

  Object.assign(rt, { btwDelete, btwDispose, btwView, btwPartCards: readPart, btwCachedParts: () => [...cards.values()].reduce((sum, map) => sum + map.size, 0) })
}
