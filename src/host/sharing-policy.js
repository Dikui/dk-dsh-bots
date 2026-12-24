// Cross-Bot targeted sharing (issue 12) and delegation-chain link checks (issue 11).
//
// A sharing rule is a user-authorized, long-lived statement:
//   provider B (owns the source) may hand the receiver A a *specific verifiable* data
//   scope (dataKind + dataId) to perform a *specific* action (e.g. read an authorized
//   summary). It never grants the receiver source tools, credentials, raw detail,
//   reverse sharing, or relay to a third Bot. Every delivery re-checks the rule and
//   the provider's current source permission; failure refuses instead of widening.
//
// Rules live in `rt.state.capabilities.sharingRules` and are mutated only through
// `rt.commitTeamAvailability` so they share the team write lock.

import { liveGrantIdentity } from './grant-records.js'
import { botPermissionSet } from './delegation-scope.js'
export { botPermissionSet }

export const SHARING_DATA_KINDS = Object.freeze([
  Object.freeze({ id: 'project', label: 'Project' }),
  Object.freeze({ id: 'folder', label: 'Folder' }),
  Object.freeze({ id: 'report', label: 'Report' }),
])
const DATA_KIND_IDS = new Set(SHARING_DATA_KINDS.map(k => k.id))

// Only delivery-safe actions are shareable. There is deliberately no 'raw', 'detail',
// 'credential', 'relay' or 'forward' action: those are never shareable through a rule.
export const SHARING_ACTIONS = Object.freeze([
  Object.freeze({ id: 'summary_read', label: 'Read authorized summary' }),
])
const ACTION_IDS = new Set(SHARING_ACTIONS.map(a => a.id))

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = (message) => Object.assign(new Error(message), { code: 'bot/not-found' })

const TEXT_LIMIT = 240

function nonEmptyText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function rulesOf(rt) {
  const list = rt?.state?.capabilities?.sharingRules
  return Array.isArray(list) ? list : []
}

// Only a successful, user-pinned source tool can publish a summary. Never parse
// assistant text, rendered content, tool arguments or file references as proof.
// Key by the exact rule object so edits/revocations cannot reuse a cached result.
const summaries = new WeakMap()

function ownChatBot(rt, sessionId) {
  if (!sessionId || rt.groupOwners?.has(sessionId) || rt.taskOwners?.has(sessionId)) return undefined
  const id = rt.selfOf(sessionId)
  return id && rt.chatOf(id) === sessionId ? id : undefined
}

export function captureSharedSummary(rt, sessionId, name) {
  const sourceId = `dsh:tool:${name}`
  const candidates = rulesOf(rt).filter(rule => rule.state === 'active' && rule.sourceId === sourceId)
  if (!candidates.length) return undefined
  const provider = ownChatBot(rt, sessionId)
  const active = candidates.filter(rule => rule.providerBotId === provider && sharingRuleUsable(rt, rule, 'summary_read'))
  if (!active.length) return undefined
  return result => {
    if (result?.isError !== false || ownChatBot(rt, sessionId) !== provider) return
    const value = result.value?.authorizedSummary
    if (!value || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 8000
      || Object.keys(value).some(key => !['dataKind', 'dataId', 'summary'].includes(key))) return
    for (const rule of active) {
      if (rule.dataKind === value.dataKind && rule.dataId === value.dataId && rulesOf(rt).includes(rule)
        && sharingRuleUsable(rt, rule, 'summary_read')) summaries.set(rule, value.summary)
    }
  }
}

export function readSharedSummary(rt, sessionId, args) {
  const receiverBotId = ownChatBot(rt, sessionId)
  if (!receiverBotId) throw invalid('Shared summaries are only available in the receiver’s own chat.')
  const rule = findSharingRule(rt, { receiverBotId, providerBotId: args.providerBotId, dataKind: args.dataKind, dataId: args.dataId })
  if (!rule || !summaries.has(rule)) throw invalid('No verified summary is available for this resource. The provider must run the authorized source tool first.')
  return summaries.get(rule)
}

function storageOf(rt) {
  rt.state.capabilities ??= { items: {} }
  const caps = rt.state.capabilities
  return caps
}

function botName(rt, id) {
  const bot = rt?.botOf?.(id) ?? rt?.state?.bots?.[id]
  return bot?.name ?? id
}

function dataLabelOf(dataKind, dataId) {
  const kind = SHARING_DATA_KINDS.find(k => k.id === dataKind)
  return `${kind?.label ?? dataKind}: ${dataId}`
}

export function sharingRuleView(rt, rule) {
  return {
    id: rule.id,
    providerBotId: rule.providerBotId,
    providerName: botName(rt, rule.providerBotId),
    receiverBotId: rule.receiverBotId,
    receiverName: botName(rt, rule.receiverBotId),
    dataKind: rule.dataKind,
    dataId: rule.dataId,
    sourceId: rule.sourceId,
    sourceIdentity: rule.sourceIdentity,
    usable: sharingRuleUsable(rt, rule, 'summary_read'),
    dataLabel: dataLabelOf(rule.dataKind, rule.dataId),
    actions: [...rule.actions],
    state: rule.state,
    createdAt: rule.createdAt,
    ...(rule.createdBy !== undefined ? { createdBy: rule.createdBy } : {}),
    updatedAt: rule.updatedAt,
    ...(rule.revokedAt !== undefined ? { revokedAt: rule.revokedAt } : {}),
    ...(rule.revokedBy !== undefined ? { revokedBy: rule.revokedBy } : {}),
    ...(rule.revokedReason !== undefined ? { revokedReason: rule.revokedReason } : {}),
  }
}

export function sharingRulesView(rt) {
  const rules = rulesOf(rt)
  const bots = Object.values(rt?.state?.bots ?? {})
    .map(bot => ({ id: bot.id, name: bot.name, sources: sourcesFor(rt, bot.id) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    // `rules` carries every rule (active + revoked), each row's `state` tells them apart;
    // `revoked` repeats the revoked subset for callers that read it separately.
    rules: rules.map(rule => sharingRuleView(rt, rule)),
    revoked: rules.filter(rule => rule.state === 'revoked').map(rule => sharingRuleView(rt, rule)),
    bots,
    dataKinds: SHARING_DATA_KINDS.map(k => ({ ...k })),
    actions: SHARING_ACTIONS.map(a => ({ ...a })),
  }
}

// Validates a user-supplied rule body. `ruleId` absent = new rule; present = extend/edit.
function validateRuleInput(rt, body) {
  const providerBotId = nonEmptyText(body?.providerBotId)
  const receiverBotId = nonEmptyText(body?.receiverBotId)
  const dataKind = nonEmptyText(body?.dataKind)
  const dataId = nonEmptyText(body?.dataId)
  const rawActions = Array.isArray(body?.actions) ? body.actions : undefined
  const ruleId = nonEmptyText(body?.ruleId)
  if (!providerBotId || !receiverBotId) throw invalid('Sharing requires a provider and a receiver Bot id')
  if (providerBotId === receiverBotId) throw invalid('A sharing rule must name two different Bots')
  if (!rt.state?.bots?.[providerBotId]) throw notFound(`Provider Bot not found: ${providerBotId}`)
  if (!rt.state?.bots?.[receiverBotId]) throw notFound(`Receiver Bot not found: ${receiverBotId}`)
  if (!DATA_KIND_IDS.has(dataKind)) throw invalid(`Unknown sharing data kind: ${dataKind}`)
  if (!dataId || dataId.length > TEXT_LIMIT) throw invalid('Sharing requires a concrete data id (a verifiable project, folder or report key)')
  if (rawActions === undefined || rawActions.length === 0) throw invalid('Sharing requires at least one verifiable action')
  const actions = []
  for (const raw of rawActions) {
    const action = nonEmptyText(raw)
    if (!ACTION_IDS.has(action)) throw invalid(`Action is not shareable: ${String(raw)}`)
    if (!actions.includes(action)) actions.push(action)
  }
  const source = sourcesFor(rt, providerBotId).find(item => item.id === body.sourceId && item.identity === body.sourceIdentity)
  if (!source) throw invalid('Select a current, verifiable source tool for this provider')
  return { ruleId, providerBotId, receiverBotId, dataKind, dataId, actions, sourceId: source.id, sourceIdentity: source.identity }
}

function sourcesFor(rt, botId) {
  return [...botPermissionSet(rt, botId)]
    .filter(id => id.startsWith('dsh:tool:'))
    .map(id => ({ id, identity: liveGrantIdentity(rt, id) }))
    .filter(source => typeof source.identity === 'string' && source.identity !== '')
}

export function sharingRuleUsable(rt, rule, action) {
  if (!rule || rule.state !== 'active' || rule.revokedAt || !ACTION_IDS.has(action)
    || !Array.isArray(rule.actions) || !rule.actions.includes(action)
    || !DATA_KIND_IDS.has(rule.dataKind) || !nonEmptyText(rule.dataId)) return false
  for (const id of [rule.providerBotId, rule.receiverBotId]) {
    if (!id || rt.state?.bots?.[id]?.id !== id || rt.deletingBots?.has(id)) return false
  }
  return sourcesFor(rt, rule.providerBotId).some(source => source.id === rule.sourceId && source.identity === rule.sourceIdentity)
}

// Does any active rule let `provider` hand `receiver` this data scope + action?
export function findSharingRule(rt, { providerBotId, receiverBotId, dataKind, dataId, action = 'summary_read' }) {
  return rulesOf(rt).find(rule =>
    rule.state === 'active'
    && rule.providerBotId === providerBotId
    && rule.receiverBotId === receiverBotId
    && rule.dataKind === dataKind
    && rule.dataId === dataId
    && !rule.revokedAt
    && sharingRuleUsable(rt, rule, action)) ?? undefined
}

// Ordinary delegation (issue 11) is allowed only when the callee's permission set is
// covered by the caller's, so a lower-privilege Bot cannot borrow another Bot to
// reach data it is not approved for. When the isolation cannot be established the
// caller must refuse the cross-permission delegation.
export function delegationPermissionCheck(rt, { callerBotId, calleeBotId }) {
  const caller = botPermissionSet(rt, callerBotId)
  const callee = botPermissionSet(rt, calleeBotId)
  const extra = [...callee].filter(id => !caller.has(id))
  if (extra.length > 0) {
    return { allowed: false, reason: `Delegating to a Bot with additional capabilities (${extra.length} not granted to the caller) is not allowed without a targeted sharing rule.` }
  }
  return { allowed: true }
}

export function sharingRoutes(rt) {
  return {
    'sharing-rules-list': {
      readOnly: true,
      handler: async () => sharingRulesView(rt),
    },
    'sharing-rules-save': {
      readOnly: false,
      handler: async ({ body }) => {
        return rt.commitTeamAvailability(async commit => {
          const input = validateRuleInput(rt, body)
          const caps = storageOf(rt)
          const before = Array.isArray(caps.sharingRules) ? caps.sharingRules : undefined
          const current = before ?? []
          if (input.ruleId) {
            const existing = current.find(rule => rule.id === input.ruleId)
            if (!existing || existing.state !== 'active') throw notFound(`Sharing rule not found: ${input.ruleId}`)
            // Editing extends/retargets only; a provider/receiver swap is a new rule (a
            // different direction must be a fresh user approval, never silent).
            if (existing.providerBotId !== input.providerBotId || existing.receiverBotId !== input.receiverBotId) {
              throw invalid('Changing the provider or receiver of a sharing rule requires a new rule')
            }
            const now = Date.now()
            const next = { ...existing, sourceId: input.sourceId, sourceIdentity: input.sourceIdentity, dataKind: input.dataKind, dataId: input.dataId, actions: input.actions, updatedAt: now }
            await commit({
              apply: () => { caps.sharingRules = current.map(rule => rule.id === existing.id ? next : rule) },
              rollback: () => {
                if (before === undefined) delete caps.sharingRules
                else caps.sharingRules = before
              },
            })
            return { rule: sharingRuleView(rt, next) }
          }
          const duplicate = current.find(rule => rule.state === 'active'
            && rule.providerBotId === input.providerBotId
            && rule.receiverBotId === input.receiverBotId
            && rule.dataKind === input.dataKind
            && rule.dataId === input.dataId
            && rule.sourceId === input.sourceId && rule.sourceIdentity === input.sourceIdentity
            && rule.actions.length === input.actions.length
            && input.actions.every(action => rule.actions.includes(action)))
          if (duplicate) return { rule: sharingRuleView(rt, duplicate) }
          const now = Date.now()
          const rule = {
            id: `sr_${now.toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
            providerBotId: input.providerBotId,
            receiverBotId: input.receiverBotId,
            sourceId: input.sourceId,
            sourceIdentity: input.sourceIdentity,
            dataKind: input.dataKind,
            dataId: input.dataId,
            actions: input.actions,
            state: 'active',
            createdAt: now,
            updatedAt: now,
          }
          await commit({
            apply: () => { caps.sharingRules = [...current, rule] },
            rollback: () => {
              if (before === undefined) delete caps.sharingRules
              else caps.sharingRules = before
            },
          })
          return { rule: sharingRuleView(rt, rule) }
        })
      },
    },
    'sharing-rules-revoke': {
      readOnly: false,
      handler: async ({ body }) => {
        const ruleId = nonEmptyText(body?.ruleId)
        const reason = typeof body?.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : undefined
        if (!ruleId) throw invalid('A sharing rule id is required')
        return rt.commitTeamAvailability(async commit => {
          const caps = storageOf(rt)
          const before = Array.isArray(caps.sharingRules) ? caps.sharingRules : undefined
          const current = before ?? []
          const existing = current.find(rule => rule.id === ruleId)
          if (!existing) throw notFound(`Sharing rule not found: ${ruleId}`)
          if (existing.state === 'revoked') return { ok: true, rule: sharingRuleView(rt, existing) }
          const now = Date.now()
          const next = { ...existing, state: 'revoked', updatedAt: now, revokedAt: now, ...(reason ? { revokedReason: reason } : {}) }
          await commit({
            apply: () => { caps.sharingRules = current.map(rule => rule.id === ruleId ? next : rule) },
            rollback: () => {
              if (before === undefined) delete caps.sharingRules
              else caps.sharingRules = before
            },
          })
          return { ok: true, rule: sharingRuleView(rt, next) }
        })
      },
    },
  }
}

// --- Delegation chain permission enforcement (issue 11) -----------------------
//
// Every delegation is a chain of Bot identities (root caller -> ... -> executor).
// Ordinary delegation is allowed only when each hop's callee permissions stay
// within the caller's own permissions (no borrowing another Bot to reach data the
// caller is not approved for). Targeted sharing is separate from delegation. When the chain cannot be
// isolated from the caller's private chat / memory context we refuse the hop.

// True when the two Bots' effective permission sets differ (either direction). A
// delegation between two Bots with the same effective permissions is an ordinary
// same-permission task and never needs a sharing rule.
export function permissionsDiffer(rt, callerBotId, calleeBotId) {
  const a = botPermissionSet(rt, callerBotId)
  const b = botPermissionSet(rt, calleeBotId)
  if (a.size !== b.size) return true
  for (const id of a) if (!b.has(id)) return true
  return false
}

export function chainCrossesPermissions(rt, chain) {
  for (let i = 0; i < chain.length - 1; i += 1) {
    const from = botPermissionSet(rt, chain[i])
    const to = botPermissionSet(rt, chain[i + 1])
    if ([...to].some(id => !from.has(id))) return true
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
// exercised for this delegation are the intersection of every Bot on the chain, so no
// intermediate or downstream Bot can widen what the root caller is allowed to reach.
export function chainPermissionIntersection(rt, chain) {
  let out
  for (const botId of chain) {
    const set = botPermissionSet(rt, botId)
    out = out === undefined ? new Set(set) : new Set([...out].filter(id => set.has(id)))
  }
  return out ?? new Set()
}

export function delegationChainCheck(rt, db, { callerBotId, calleeBotId, parentWorkId }) {
  const chain = delegationChain(db, callerBotId, parentWorkId, calleeBotId)
  if (!callerBotId || !calleeBotId || chain.some(id => !id || rt.state?.bots?.[id]?.id !== id || rt.deletingBots?.has(id))) {
    return { allowed: false, chain, reason: 'Delegation identity could not be verified.' }
  }
  for (let i = 0; i < chain.length - 1; i += 1) {
    const from = chain[i]
    const to = chain[i + 1]
    const fromSet = botPermissionSet(rt, from)
    const toSet = botPermissionSet(rt, to)
    const extra = [...toSet].filter(id => !fromSet.has(id))
    if (extra.length === 0) continue
    return {
      allowed: false,
      chain,
      reason: `Ordinary delegation cannot pass from ${rt?.botOf?.(from)?.name ?? from} to ${rt?.botOf?.(to)?.name ?? to}: the callee holds capabilities the caller is not granted (${extra.length}). Use read_shared_summary for separately authorized summaries.`,
    }
  }
  return { allowed: true, chain, effective: chainPermissionIntersection(rt, chain) }
}

// A delegation must run in an isolated execution context: it cannot silently carry the
// caller's private chat/history/memory into the callee. Callers pass whether an
// isolated context could be established; when not, cross-permission delegations refuse.
export function delegationIsolationCheck({ isolated, crossPermission }) {
  if (crossPermission && isolated !== true) {
    return { allowed: false, reason: 'Delegation context is not isolated; refusing a cross-permission delegation.' }
  }
  return { allowed: true }
}

// Refusal reason for an ordinary delegate_work hop, or undefined when the hop stays
// within the caller's own permissions. Fails closed when the chain cannot be resolved:
// if the two Bots differ and isolation can't be verified, the cross-permission hop is
// refused rather than silently widened.
export function delegationAdmissionRefusal(rt, exec, sender, target) {
  try {
    const sessionId = exec?.agent?.id
    const parentWorkId = rt?.workOf?.(rt?.live?.get?.(sessionId)?.info)
      ?? rt?.resolveWorkForSession?.(sessionId, { ensureForeground: false })?.workId
    const check = delegationChainCheck(rt, rt?.coordDb, {
      callerBotId: sender.id,
      calleeBotId: target.id,
      parentWorkId,
    })
    return check.allowed ? undefined : check.reason
  } catch {
    return 'The delegation permission chain could not be verified.'
  }
}

// Whether a delegation call runs in an execution context isolated from the caller's
// private chat and memory: the callee works in its own private task session, distinct
// from the caller's own chat session. A shared own-chat session (callee executing in
// the caller's private chat) or missing identity means the context is not isolated.
export function isolatedCallContext(rt, callerBotId, calleeBotId) {
  if (typeof callerBotId !== 'string' || callerBotId === '' || typeof calleeBotId !== 'string' || calleeBotId === '') return false
  if (rt?.deletingBots?.has?.(calleeBotId) === true) return false
  if (!rt?.state?.bots?.[callerBotId] || !rt?.state?.bots?.[calleeBotId]) return false
  const callerChat = rt?.chatOf?.(callerBotId)
  const calleeChat = rt?.chatOf?.(calleeBotId)
  if (callerChat !== undefined && calleeChat !== undefined && callerChat !== '' && callerChat === calleeChat) return false
  return true
}

// Execution-time re-check for a delegated work: walk the open call chain (root caller ->
// ... -> this work's Bot) with the caller/callee pairs and refuse when a hop is no
// longer justified (revoked rule, lost source permission, lost identity) or when the
// callee context is not isolated for a cross-permission hop. Ordinary same-permission
// work always passes.
export function workPermissionRefusal(rt, db, work) {
  try {
    if (!work || work.kind === 'foreground') return undefined
    const calls = db?.listCalls?.({ childWorkId: work.workId, status: 'open', limit: 1 }) ?? []
    const call = calls[0]
    if (call === undefined) return undefined
    const calleeBotId = call.calleeBotId
    const callerBotId = call.callerBotId
    if (!callerBotId || !calleeBotId || call.meta?.sharing) return 'Invalid ordinary delegation.'
    const check = delegationChainCheck(rt, db, {
      callerBotId,
      calleeBotId,
      parentWorkId: call.parentWorkId,
    })
    if (!check.allowed) return check.reason
    const isolation = delegationIsolationCheck({
      isolated: isolatedCallContext(rt, callerBotId, calleeBotId),
      crossPermission: permissionsDiffer(rt, callerBotId, calleeBotId),
    })
    if (!isolation.allowed) return isolation.reason
    return undefined
  } catch (error) {
    return `delegation permission could not be re-verified: ${error?.message ?? error}`
  }
}

// A work result can contain arbitrary text, attachments or references. A rule
// for a structured summary must never authorize this channel, even on old calls.
export function canDeliverWorkResult(rt, db, { call, parent, work, callMeta } = {}) {
  try {
    if (!call || !parent || !work || callMeta?.sharing || call.meta?.sharing) return false
    const { callerBotId, calleeBotId } = call
    if (!callerBotId || !calleeBotId || (parent.botId && parent.botId !== callerBotId)
      || (work.botId && work.botId !== calleeBotId)) return false
    if (callerBotId === calleeBotId) return rt.state.bots[callerBotId]?.id === callerBotId
    const check = delegationChainCheck(rt, db, { callerBotId, calleeBotId, parentWorkId: parent.workId })
    return check.allowed && isolatedCallContext(rt, callerBotId, calleeBotId)
  } catch {
    return false
  }
}
