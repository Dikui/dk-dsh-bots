// Delegation-chain enforcement (two-tier dynamic bots).
//
// Cross-permission delegation is allowed: low-privilege front-door Bots may delegate to
// higher-privilege specialist Bots. Every hop still enforces hard invariants:
//   - live, non-deleting participants on the chain
//   - isolated execution context (isolatedCallContext)
//   - external runs may never target a Main Bot (fail-closed across ancestry)

import { botPermissionSet } from './delegation-scope.js'
export { botPermissionSet }

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })

const isLiveBot = (rt, id) => (
  typeof id === 'string' && id !== ''
  && rt?.state?.bots != null
  && Object.hasOwn(rt.state.bots, id)
  && rt.state.bots[id]?.id === id
  && rt?.deletingBots?.has?.(id) !== true
)

const isExternalAddress = addr => typeof addr === 'string' && (addr.startsWith('ext:') || addr.startsWith('sub:'))

const isExternalSession = (rt, sid) => (
  typeof sid === 'string' && sid !== ''
  && (rt?.externalOwners?.has?.(sid) === true || rt?.externalPastOwners?.has?.(sid) === true)
)

export const isExternalWork = (rt, work) => Boolean(work) && (
  work.originKind === 'external'
  || (typeof work.externalRunId === 'string' && work.externalRunId !== '')
  || isExternalAddress(work.logicalAddress)
  || isExternalSession(rt, work.sessionId)
)

const isExternalContext = (rt, db, { isExternal, parentWorkId, sessionId, work, parent } = {}) => (
  isExternal === true
  || isExternalWork(rt, work)
  || isExternalWork(rt, parent)
  || isExternalSession(rt, sessionId)
  || (parentWorkId !== undefined && parentWorkId !== '' && isExternalWork(rt, db?.getWork?.(parentWorkId)))
)

// External Main Bot guard for one hop.
export function delegationTopologyRefusal(rt, callerBotId, calleeBotId, { isExternal } = {}) {
  if (isExternal === true && rt?.isMain?.(calleeBotId) === true) {
    return 'Main Bots cannot participate in external delegated runs.'
  }
  return undefined
}

// Write folder permission implies read folder permission on the same root.
function permissionCoveredBy(set, cap) {
  if (set.has(cap)) return true
  if (typeof cap === 'string' && cap.startsWith('folder:') && cap.endsWith(':read')) {
    return set.has(`${cap.slice(0, -5)}:write`)
  }
  return false
}

// Per-hop delegation check. Cross-permission hops are allowed; live identity,
// context isolation, and the external Main Bot guard apply.
export function delegationPermissionCheck(rt, { callerBotId, calleeBotId, sessionId, isExternal }) {
  if (!isLiveBot(rt, callerBotId) || !isLiveBot(rt, calleeBotId)) {
    return { allowed: false, reason: 'Delegation identity could not be verified.' }
  }
  if (callerBotId !== calleeBotId && !isolatedCallContext(rt, callerBotId, calleeBotId)) {
    return { allowed: false, reason: 'Delegation context is not isolated; refusing delegation.' }
  }
  const external = isExternalContext(rt, undefined, { isExternal, sessionId })
  const refusal = delegationTopologyRefusal(rt, callerBotId, calleeBotId, { isExternal: external })
  if (refusal !== undefined) return { allowed: false, reason: refusal }
  return { allowed: true }
}

// True when the two Bots' effective permission sets differ (either direction).
export function permissionsDiffer(rt, callerBotId, calleeBotId, opts) {
  const a = botPermissionSet(rt, callerBotId, opts)
  const b = botPermissionSet(rt, calleeBotId, opts)
  if (a.size !== b.size) return true
  for (const id of a) if (!b.has(id)) return true
  return false
}

export function chainCrossesPermissions(rt, chain, opts) {
  for (let i = 0; i < chain.length - 1; i += 1) {
    const from = botPermissionSet(rt, chain[i], opts)
    const to = botPermissionSet(rt, chain[i + 1], opts)
    if ([...to].some(id => !permissionCoveredBy(from, id))) return true
  }
  return false
}

function chainMetaOf(rt, db, senderBotId, parentWorkId, calleeBotId, { parent } = {}) {
  const chain = [senderBotId]
  const seen = new Set(chain)
  const visitedWorks = new Set()
  let external = false
  let cursor
  if (typeof parentWorkId === 'string' && parentWorkId !== '') {
    cursor = db?.getWork?.(parentWorkId)
      ?? (parent && (parent.workId === parentWorkId || parent.work_id === parentWorkId) ? parent : undefined)
    if (!cursor) throw invalid('Delegation chain parent work could not be verified.')
  }
  let guard = 0
  while (cursor && guard < 64) {
    guard += 1
    const cursorId = cursor.workId ?? cursor.work_id
    if (typeof cursorId === 'string' && cursorId !== '') {
      if (visitedWorks.has(cursorId)) throw invalid('Delegation chain is incomplete')
      visitedWorks.add(cursorId)
    }
    if (isExternalWork(rt, cursor)) external = true
    const call = db?.listCalls?.({ childWorkId: cursorId, status: 'open', limit: 1 })?.[0]
      ?? db?.listCalls?.({ childWorkId: cursorId, limit: 1 })?.[0]
    const caller = call?.callerBotId
    if (typeof caller === 'string' && caller !== '' && !seen.has(caller)) {
      seen.add(caller)
      chain.unshift(caller)
    }
    const parentId = call?.parentWorkId ?? cursor.parentWorkId ?? cursor.parent_work_id
    if (typeof parentId === 'string' && parentId !== '') {
      const nextCursor = db?.getWork?.(parentId)
      if (!nextCursor) throw invalid('Delegation chain ancestor work could not be verified.')
      cursor = nextCursor
    } else {
      cursor = undefined
    }
  }
  if (cursor) throw invalid('Delegation chain is incomplete')
  if (typeof calleeBotId === 'string' && calleeBotId !== '' && calleeBotId !== senderBotId) chain.push(calleeBotId)
  return { chain, external }
}

export function delegationChain(db, senderBotId, parentWorkId, calleeBotId) {
  return chainMetaOf(undefined, db, senderBotId, parentWorkId, calleeBotId).chain
}

// Permission-set intersection along the chain: informational helper computing the
// permissions shared by every Bot on the chain.
export function chainPermissionIntersection(rt, chain, opts) {
  let out
  for (const botId of chain) {
    const set = botPermissionSet(rt, botId, opts)
    if (out === undefined) {
      out = new Set(set)
      continue
    }
    const next = new Set()
    for (const id of out) {
      if (permissionCoveredBy(set, id)) {
        next.add(id)
      } else if (id.startsWith('folder:') && id.endsWith(':write')) {
        const readId = `${id.slice(0, -6)}:read`
        if (set.has(readId)) next.add(readId)
      }
    }
    out = next
  }
  return out ?? new Set()
}

export function delegationChainCheck(rt, db, { callerBotId, calleeBotId, parentWorkId, parent, roomId, sessionId, isExternal }) {
  let meta
  try {
    meta = chainMetaOf(rt, db, callerBotId, parentWorkId, calleeBotId, { parent })
  } catch (err) {
    const fallbackChain = [
      ...(callerBotId ? [callerBotId] : []),
      ...(calleeBotId && calleeBotId !== callerBotId ? [calleeBotId] : []),
    ]
    return { allowed: false, chain: fallbackChain, reason: err?.message ?? 'Delegation chain could not be verified.' }
  }
  const { chain, external: chainExternal } = meta
  if (!callerBotId || !calleeBotId || chain.some(id => !isLiveBot(rt, id))) {
    return { allowed: false, chain, reason: 'Delegation identity could not be verified.' }
  }
  const external = chainExternal || isExternalContext(rt, db, { isExternal, parentWorkId, parent, sessionId })
  if (chain.length === 1) {
    const refusal = delegationTopologyRefusal(rt, callerBotId, calleeBotId, { isExternal: external })
    if (refusal !== undefined) return { allowed: false, chain, reason: refusal }
  }
  for (let i = 0; i < chain.length - 1; i += 1) {
    const from = chain[i]
    const to = chain[i + 1]
    if (!isolatedCallContext(rt, from, to)) {
      return { allowed: false, chain, reason: 'Delegation context is not isolated; refusing delegation.' }
    }
    const refusal = delegationTopologyRefusal(rt, from, to, { isExternal: external })
    if (refusal !== undefined) return { allowed: false, chain, reason: refusal }
  }
  const ctxOpts = roomId !== undefined || sessionId !== undefined ? { roomId, sessionId } : undefined
  return { allowed: true, chain, effective: chainPermissionIntersection(rt, chain, ctxOpts) }
}

// Refusal reason for a delegate_work hop, or undefined when the hop passes live identity,
// isolation, and external Main Bot invariants. Fails closed when the chain cannot be resolved.
export function delegationAdmissionRefusal(rt, exec, sender, target, opts = {}) {
  try {
    const sessionId = opts.sessionId ?? exec?.agent?.id
    const parentWorkId = opts.parentWorkId
      ?? rt?.workOf?.(rt?.live?.get?.(sessionId)?.info)
      ?? rt?.resolveWorkForSession?.(sessionId, { ensureForeground: false })?.workId
    const isExternal = isExternalContext(rt, rt?.coordDb, {
      isExternal: opts.isExternal,
      parentWorkId,
      sessionId,
    })
    const check = delegationChainCheck(rt, rt?.coordDb, {
      callerBotId: sender.id,
      calleeBotId: target.id,
      parentWorkId,
      roomId: opts.roomId,
      sessionId,
      isExternal,
    })
    return check.allowed ? undefined : check.reason
  } catch {
    return 'The delegation permission chain could not be verified.'
  }
}

// Whether a delegation call runs in an execution context isolated from the caller's
// private chat and memory.
export function isolatedCallContext(rt, callerBotId, calleeBotId) {
  if (typeof callerBotId !== 'string' || callerBotId === '' || typeof calleeBotId !== 'string' || calleeBotId === '') return false
  if (rt?.deletingBots?.has?.(callerBotId) === true || rt?.deletingBots?.has?.(calleeBotId) === true) return false
  if (!rt?.state?.bots || !Object.hasOwn(rt.state.bots, callerBotId) || !Object.hasOwn(rt.state.bots, calleeBotId)) return false
  const callerChat = rt?.chatOf?.(callerBotId)
  const calleeChat = rt?.chatOf?.(calleeBotId)
  if (callerChat !== undefined && calleeChat !== undefined && callerChat !== '' && callerChat === calleeChat) return false
  return true
}

// Execution-time re-check for a delegated work.
export function workPermissionRefusal(rt, db, work) {
  try {
    if (!work || work.kind === 'foreground') return undefined
    const calls = db?.listCalls?.({ childWorkId: work.workId, status: 'open', limit: 1 }) ?? []
    const call = calls[0]
    if (call === undefined) {
      if (isExternalWork(rt, work) && rt?.isMain?.(work.botId) === true) {
        return 'Main Bots cannot participate in external delegated runs.'
      }
      if (typeof work.parentWorkId === 'string' && work.parentWorkId !== '') {
        const p = db?.getWork?.(work.parentWorkId)
        if (!p) return 'Delegation parent work could not be verified.'
        const { external } = chainMetaOf(rt, db, work.botId, work.parentWorkId, work.botId, { parent: p })
        if ((external || isExternalWork(rt, work)) && rt?.isMain?.(work.botId) === true) {
          return 'Main Bots cannot participate in external delegated runs.'
        }
        const isDelegatedChildShape = work.kind === 'task' && (
          work.meta?.externalRole === 'sub'
          || ((work.originKind === 'bot' || work.originKind === 'external') && p.botId && work.botId && p.botId !== work.botId)
        )
        if (isDelegatedChildShape) {
          return 'Delegation call record could not be verified.'
        }
      }
      return undefined
    }
    const calleeBotId = call.calleeBotId
    const callerBotId = call.callerBotId
    if (!callerBotId || !calleeBotId || call.meta?.sharing) return 'Invalid ordinary delegation.'
    if (work.botId && work.botId !== calleeBotId) return 'Invalid ordinary delegation.'
    if (typeof call.parentWorkId !== 'string' || call.parentWorkId === '') {
      return 'Delegation parent work could not be verified.'
    }
    const roomId = call.roomId ?? work.roomId
    const parent = db?.getWork?.(call.parentWorkId)
    if (parent === undefined) {
      return 'Delegation parent work could not be verified.'
    }
    if (parent.botId && parent.botId !== callerBotId) return 'Invalid ordinary delegation.'
    const isExternal = isExternalContext(rt, db, {
      work,
      parent,
      parentWorkId: call.parentWorkId,
      sessionId: work.sessionId,
    })
    const check = delegationChainCheck(rt, db, {
      callerBotId,
      calleeBotId,
      parentWorkId: call.parentWorkId,
      parent,
      ...(roomId ? { roomId } : {}),
      sessionId: work.sessionId,
      isExternal,
    })
    if (!check.allowed) return check.reason
    if (callerBotId !== calleeBotId && !isolatedCallContext(rt, callerBotId, calleeBotId)) {
      return 'Delegation context is not isolated; refusing delegation.'
    }
    return undefined
  } catch (error) {
    return `delegation permission could not be re-verified: ${error?.message ?? error}`
  }
}

// A work result can contain arbitrary text, attachments or references. Refuse
// delivery if the delegation chain no longer holds, external Main guard fails, or
// context isolation fails.
export function canDeliverWorkResult(rt, db, { call, parent, work, callMeta } = {}) {
  try {
    if (!call || !parent || !work || callMeta?.sharing || call.meta?.sharing) return false
    const { callerBotId, calleeBotId } = call
    if (!callerBotId || !calleeBotId || (parent.botId && parent.botId !== callerBotId)
      || (work.botId && work.botId !== calleeBotId)) return false
    const isExternal = isExternalContext(rt, db, {
      work,
      parent,
      parentWorkId: parent.workId,
      sessionId: work.sessionId ?? parent.sessionId,
    })
    if (callerBotId === calleeBotId) {
      if (!isLiveBot(rt, callerBotId)) return false
      return delegationTopologyRefusal(rt, callerBotId, calleeBotId, { isExternal }) === undefined
    }
    const roomId = call.roomId ?? parent.roomId ?? work.roomId
    const check = delegationChainCheck(rt, db, {
      callerBotId,
      calleeBotId,
      parentWorkId: parent.workId,
      parent,
      ...(roomId ? { roomId } : {}),
      sessionId: work.sessionId ?? parent.sessionId,
      isExternal,
    })
    return check.allowed && isolatedCallContext(rt, callerBotId, calleeBotId)
  } catch {
    return false
  }
}
