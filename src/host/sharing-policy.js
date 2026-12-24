// Delegation-chain permission enforcement (issue 11).
//
// Every delegation is a chain of Bot identities (root caller -> ... -> executor).
// Ordinary delegation is allowed only when each hop's callee permissions stay
// within the caller's own permissions (no borrowing another Bot to reach data
// or secrets the caller is not approved for). When the chain cannot be isolated
// from the caller's private chat/memory context we refuse the hop.

import { botPermissionSet } from './delegation-scope.js'
export { botPermissionSet }

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })

// Write folder permission implies read folder permission on the same root.
function permissionCoveredBy(set, cap) {
  if (set.has(cap)) return true
  if (typeof cap === 'string' && cap.startsWith('folder:') && cap.endsWith(':read')) {
    return set.has(`${cap.slice(0, -5)}:write`)
  }
  return false
}

// Ordinary delegation (issue 11) is allowed only when the callee's permission set is
// covered by the caller's, so a lower-privilege Bot cannot borrow another Bot to
// reach data it is not approved for. When the isolation cannot be established the
// caller must refuse the cross-permission delegation.
export function delegationPermissionCheck(rt, { callerBotId, calleeBotId, roomId, sessionId }) {
  const ctxOpts = roomId !== undefined || sessionId !== undefined ? { roomId, sessionId } : undefined
  const caller = botPermissionSet(rt, callerBotId, ctxOpts)
  const callee = botPermissionSet(rt, calleeBotId, ctxOpts)
  const extra = [...callee].filter(id => !permissionCoveredBy(caller, id))
  if (extra.length > 0) {
    return { allowed: false, reason: `Delegating to a Bot with additional capabilities (${extra.length} not granted to the caller) is not allowed.` }
  }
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

function chainOf(db, senderBotId, parentWorkId, calleeBotId) {
  const chain = [senderBotId]
  const seen = new Set(chain)
  let cursor = parentWorkId ? db?.getWork?.(parentWorkId) : undefined
  let guard = 0
  while (cursor && guard < 64) {
    guard += 1
    const call = db?.listCalls?.({ childWorkId: cursor.workId ?? cursor.work_id, status: 'open', limit: 1 })?.[0]
      ?? db?.listCalls?.({ childWorkId: cursor.workId ?? cursor.work_id, limit: 1 })?.[0]
    const caller = call?.callerBotId
    if (typeof caller === 'string' && caller !== '' && !seen.has(caller)) {
      seen.add(caller)
      chain.unshift(caller)
    }
    const parentId = call?.parentWorkId ?? cursor.parentWorkId ?? cursor.parent_work_id
    cursor = parentId ? db?.getWork?.(parentId) : undefined
  }
  if (cursor) throw invalid('Delegation chain is incomplete')
  if (typeof calleeBotId === 'string' && calleeBotId !== '' && calleeBotId !== senderBotId) chain.push(calleeBotId)
  return chain
}

export function delegationChain(db, senderBotId, parentWorkId, calleeBotId) {
  return chainOf(db, senderBotId, parentWorkId, calleeBotId)
}

// Permission-set intersection along the chain: the effective permissions that may be
// exercised for this delegation are the intersection of every Bot on the chain.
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

export function delegationChainCheck(rt, db, { callerBotId, calleeBotId, parentWorkId, roomId, sessionId }) {
  const chain = delegationChain(db, callerBotId, parentWorkId, calleeBotId)
  if (!callerBotId || !calleeBotId || chain.some(id => !id || rt.state?.bots?.[id]?.id !== id || rt.deletingBots?.has(id))) {
    return { allowed: false, chain, reason: 'Delegation identity could not be verified.' }
  }
  const ctxOpts = roomId !== undefined || sessionId !== undefined ? { roomId, sessionId } : undefined
  for (let i = 0; i < chain.length - 1; i += 1) {
    const from = chain[i]
    const to = chain[i + 1]
    const fromSet = botPermissionSet(rt, from, ctxOpts)
    const toSet = botPermissionSet(rt, to, ctxOpts)
    const extra = [...toSet].filter(id => !permissionCoveredBy(fromSet, id))
    if (extra.length === 0) continue
    return {
      allowed: false,
      chain,
      reason: `Ordinary delegation cannot pass from ${rt?.botOf?.(from)?.name ?? from} to ${rt?.botOf?.(to)?.name ?? to}: the callee holds capabilities the caller is not granted (${extra.length}).`,
    }
  }
  return { allowed: true, chain, effective: chainPermissionIntersection(rt, chain, ctxOpts) }
}

// A delegation must run in an isolated execution context: it cannot silently carry the
// caller's private chat/history/memory into the callee.
export function delegationIsolationCheck({ isolated, crossPermission }) {
  if (crossPermission && isolated !== true) {
    return { allowed: false, reason: 'Delegation context is not isolated; refusing a cross-permission delegation.' }
  }
  return { allowed: true }
}

// Refusal reason for an ordinary delegate_work hop, or undefined when the hop stays
// within the caller's own permissions. Fails closed when the chain cannot be resolved.
export function delegationAdmissionRefusal(rt, exec, sender, target, opts = {}) {
  try {
    const sessionId = opts.sessionId ?? exec?.agent?.id
    const parentWorkId = opts.parentWorkId
      ?? rt?.workOf?.(rt?.live?.get?.(sessionId)?.info)
      ?? rt?.resolveWorkForSession?.(sessionId, { ensureForeground: false })?.workId
    const check = delegationChainCheck(rt, rt?.coordDb, {
      callerBotId: sender.id,
      calleeBotId: target.id,
      parentWorkId,
      roomId: opts.roomId,
      sessionId,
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
  if (rt?.deletingBots?.has?.(calleeBotId) === true) return false
  if (!rt?.state?.bots?.[callerBotId] || !rt?.state?.bots?.[calleeBotId]) return false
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
    if (call === undefined) return undefined
    const calleeBotId = call.calleeBotId
    const callerBotId = call.callerBotId
    if (!callerBotId || !calleeBotId || call.meta?.sharing) return 'Invalid ordinary delegation.'
    const roomId = call.roomId ?? work.roomId
    const check = delegationChainCheck(rt, db, {
      callerBotId,
      calleeBotId,
      parentWorkId: call.parentWorkId,
      ...(roomId ? { roomId } : {}),
    })
    if (!check.allowed) return check.reason
    const isolation = delegationIsolationCheck({
      isolated: isolatedCallContext(rt, callerBotId, calleeBotId),
      crossPermission: permissionsDiffer(rt, callerBotId, calleeBotId, roomId ? { roomId } : undefined),
    })
    if (!isolation.allowed) return isolation.reason
    return undefined
  } catch (error) {
    return `delegation permission could not be re-verified: ${error?.message ?? error}`
  }
}

// A work result can contain arbitrary text, attachments or references. Refuse
// delivery if the delegation chain no longer holds or context isolation fails.
export function canDeliverWorkResult(rt, db, { call, parent, work, callMeta } = {}) {
  try {
    if (!call || !parent || !work || callMeta?.sharing || call.meta?.sharing) return false
    const { callerBotId, calleeBotId } = call
    if (!callerBotId || !calleeBotId || (parent.botId && parent.botId !== callerBotId)
      || (work.botId && work.botId !== calleeBotId)) return false
    if (callerBotId === calleeBotId) return rt.state.bots[callerBotId]?.id === callerBotId
    const roomId = call.roomId ?? parent.roomId ?? work.roomId
    const check = delegationChainCheck(rt, db, {
      callerBotId,
      calleeBotId,
      parentWorkId: parent.workId,
      ...(roomId ? { roomId } : {}),
    })
    return check.allowed && isolatedCallContext(rt, callerBotId, calleeBotId)
  } catch {
    return false
  }
}
