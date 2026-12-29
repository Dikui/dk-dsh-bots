// Permission-v1 merged approval cards (task 02).
//
// On top of the legacy single-change config proposals (`propose_bot_config`), a Bot
// asking for explicit DSH capabilities gets a merged, per-item approval card:
//   * one pending card per (Bot, requestedBy, session) — repeated requests merge into it;
//   * each item carries the exact canonical dshAccess.selected ID plus the non-sensitive
//     source/scope identity resolved live by `grant-records.js` (`grantIdentity`);
//   * approving an item appends exactly that ID to `bot.dshAccess.selected` (permanent),
//     committed through `patch.dshAccess` + `patch.dshAccessExpectedRevision` so a later
//     revoke/other decision can never be overwritten by a stale card;
//   * access cards never expire by time; only explicit reject blocks auto re-prompting
//     until the user reopens the card;
//   * legacy full-config cards (stored without `kind: 'access'`) can never grant
//     `dshAccess` again — approve is refused, reject is still honored;
//   * background task requests are routed to the owning Bot's approval entry (one card
//     per owning Bot), never executed while waiting.
import { randomUUID } from 'node:crypto'
import { foregroundAddress } from './threads.js'
import { isDisallowedDshToolGrantName, parseSharedCapabilityId, parseSharedSaveId, sharedSaveId } from './grant-id.js'
import { LEGACY_SHA256_RE, liveGrantIdentity, parseGrantId } from './grant-records.js'
import {
  globalToolIds,
  isHardConflictTool,
  isLiveDshCapability,
  matchesDshDeny,
  normalizeDshAccess,
  teamDisabledMcpServersOf,
  teamDisabledSkillsOf,
  teamDisabledToolsOf,
} from './bot-access-policy.js'

export const CARD_KIND_ACCESS = 'access'
export const CARD_KIND_CONFIG = 'config'
export const CARD_KIND_LEGACY = 'legacy'
export const SKIP_PROPOSAL_RECONCILE = Symbol('ds-bot.skipProposalReconcile')
const SETTLED_KEEP = 50

function hasPendingItems(proposal) {
  return Array.isArray(proposal?.accessItems) && proposal.accessItems.some(item => item?.state === 'pending')
}

export function isActiveCard(proposal) {
  if (!proposal) return false
  if (proposal.status === 'pending') return true
  return proposal.kind === CARD_KIND_ACCESS && proposal.status === 'partially_approved' && hasPendingItems(proposal)
}

// Per-session serialization of proposal mutations (merge, answer, reopen).
const queues = new Map()
export function serializeProposalOp(sessionKey, fn) {
  const prev = queues.get(sessionKey) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.catch(() => {})
  queues.set(sessionKey, tail)
  tail.finally(() => { if (queues.get(sessionKey) === tail) queues.delete(sessionKey) })
  return run
}

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function fail(message, code, status) {
  return Object.assign(new Error(message), { code, ...(status ? { status } : {}) })
}

function proposalMapOf(state, create = false) {
  if (state.configProposals && typeof state.configProposals === 'object' && !Array.isArray(state.configProposals)) return state.configProposals
  if (!create) return {}
  state.configProposals = {}
  return state.configProposals
}

/** Locate a proposal by id across all owners. */
export function findConfigProposal(state, proposalId) {
  const map = proposalMapOf(state)
  for (const [ownerBotId, list] of Object.entries(map)) {
    if (!Array.isArray(list)) continue
    const proposal = list.find(entry => entry?.id === proposalId)
    if (proposal) return { ownerBotId, proposal }
  }
  return undefined
}

const isTaskProposal = (proposal) => proposal?.kind === 'task' || proposal?.task === true || proposal?.taskId !== undefined

/** Whether a proposal is a permission-v1 access card (vs a legacy full-config card). */
export function isAccessCard(proposal) {
  return proposal?.kind === CARD_KIND_ACCESS
}

function currentSelected(bot) {
  const access = bot?.dshAccess === undefined ? normalizeDshAccess(undefined) : normalizeDshAccess(bot.dshAccess)
  return Array.isArray(access.selected) ? [...access.selected] : []
}

function revisionOf(bot) {
  return Number.isInteger(bot?.dshAccessRevision) && bot.dshAccessRevision >= 0 ? bot.dshAccessRevision : 0
}

function accessWithSelected(bot, selected) {
  const access = bot?.dshAccess === undefined ? normalizeDshAccess(undefined) : normalizeDshAccess(bot.dshAccess)
  return { ...access, mode: 'restrict', selected: [...selected] }
}

function capKindOf(id) {
  const parsed = parseGrantId(id)
  if (parsed) return parsed.kind
  if (typeof id === 'string' && id.startsWith('fuga:')) return 'business'
  return 'unknown'
}

function labelOf(id) {
  const parsed = parseGrantId(id)
  if (!parsed) return String(id ?? '')
  if (parsed.kind === 'tool') return parsed.name
  if (parsed.kind === 'skill') return parsed.name
  return parsed.tool ?? parsed.name
}

/** Non-sensitive human label for source/scope shown on the card. */
function displayIdentity(rt, id) {
  const parsed = parseGrantId(id)
  if (!parsed) return { source: 'unknown', scope: 'unknown' }
  if (parsed.kind === 'tool') {
    let snapshot
    try {
      const fromPlugin = typeof rt?.toolSources === 'function'
        ? rt.toolSources(parsed.name)
        : (Array.isArray(rt?.toolSources) ? rt.toolSources.find(entry => entry?.tool === parsed.name || entry?.name === parsed.name) : undefined)
      snapshot = Array.isArray(fromPlugin) ? (fromPlugin.length === 1 ? fromPlugin[0] : undefined) : fromPlugin
    } catch { snapshot = undefined }
    if (isPlain(snapshot)) {
      const src = ['pluginId', 'server', 'package', 'version', 'fingerprint', 'origin', 'path'].filter(f => typeof snapshot[f] === 'string' && snapshot[f] !== '').map(f => snapshot[f]).join('@') || 'dsh:host'
      const sc = ['accounts', 'resources', 'actions', 'projects', 'tenants', 'orgs', 'repos', 'channels'].filter(f => Array.isArray(snapshot.scope?.[f]) && snapshot.scope[f].length > 0).map(f => `${f}:${snapshot.scope[f].join(',')}`).join(' ') || 'default'
      return { source: src.slice(0, 200), scope: sc.slice(0, 200) }
    }
    return { source: 'dsh:host', scope: 'default' }
  }
  if (parsed.kind === 'skill') return { source: 'dsh:skill', scope: 'default' }
  return { source: `mcp:${parsed.name}`.slice(0, 200), scope: 'default' }
}

function makeItem(rt, id, state = 'pending') {
  const display = displayIdentity(rt, id)
  return {
    id: `ai_${randomUUID().slice(0, 8)}`,
    capability: id,
    label: labelOf(id),
    kind: capKindOf(id),
    source: display.source,
    scope: display.scope,
    state,
  }
}

function cardRevision(proposal) {
  return Number.isInteger(proposal.revision) ? proposal.revision : 0
}

function cardVersion(proposal) {
  return Number.isInteger(proposal.version) ? proposal.version : 1
}

function itemState(proposal, item) {
  if (proposal.status === 'expired') return item.state === 'approved' ? 'approved' : 'expired'
  if (proposal.status === 'rejected') return item.state === 'approved' ? 'approved' : 'rejected'
  if (proposal.status === 'cancelled') return item.state === 'approved' ? 'approved' : 'expired'
  return item.state
}

function makeSharedUseItem(meta) {
  return {
    id: `ai_${randomUUID().slice(0, 8)}`,
    capability: meta.parsed.raw,
    label: meta.item.name,
    kind: meta.parsed.kind,
    sharedKind: meta.parsed.sharedKind,
    mode: 'always',
    source: meta.preview.source,
    scope: meta.preview.scope,
    identity: meta.identity,
    state: 'pending',
  }
}

function makeSharedSaveItem(entry) {
  const { capability, validated, attach, requestedBy, body } = entry
  return {
    id: `ai_${randomUUID().slice(0, 8)}`,
    capability,
    label: validated.item.name,
    kind: 'shared-save',
    sharedKind: validated.item.kind,
    attach: Boolean(attach),
    mode: 'always',
    source: validated.preview.source,
    scope: validated.preview.scope,
    identity: validated.identity,
    saveDraft: {
      body: structuredClone(body),
      attach: Boolean(attach),
      mode: 'always',
      requestedBy,
    },
    state: 'pending',
  }
}

function scrubSaveDrafts(items) {
  for (const item of Array.isArray(items) ? items : []) {
    if (item && item.state !== 'pending' && Object.hasOwn(item, 'saveDraft')) {
      delete item.saveDraft
    }
  }
}

function riskKeysForItems(items) {
  const list = Array.isArray(items) ? items : []
  const hasDsh = list.some(item => Boolean(parseGrantId(item?.capability)))
  const hasShared = list.some(item => Boolean(parseSharedCapabilityId(item?.capability) || parseSharedSaveId(item?.capability)))
  const keys = []
  if (hasDsh || !hasShared) keys.push('Updates DSH tool, skill, and plugin access restrictions.')
  if (hasShared) keys.push('Updates shared team capabilities (including local stdio MCP approval and tool grants).')
  return keys
}

function isReopenable(proposal) {
  if (!proposal || proposal.kind !== CARD_KIND_ACCESS) return false
  if (isActiveCard(proposal)) return false
  const items = Array.isArray(proposal.accessItems) ? proposal.accessItems : []
  return items.some(item => (item.state === 'rejected' || item.state === 'expired') && !parseSharedSaveId(item.capability))
}

/** Build a safe public view of one stored access proposal. */
export function publicAccessProposal(proposal) {
  if (!proposal || typeof proposal !== 'object') return null
  if (proposal.kind !== CARD_KIND_ACCESS) {
    const changes = Array.isArray(proposal.changes) ? proposal.changes.map(entry => ({ ...entry })) : []
    const hasDsh = changes.some(entry => entry?.key === 'dshAccess')
    return {
      id: proposal.id,
      botId: proposal.botId,
      requestedBy: proposal.requestedBy,
      sessionId: proposal.sessionId,
      changes,
      riskKey: proposal.riskKey ?? '',
      reason: proposal.reason ?? '',
      status: proposal.status,
      createdAt: proposal.createdAt,
      ...(proposal.settledAt !== undefined ? { settledAt: proposal.settledAt } : {}),
      kind: hasDsh ? CARD_KIND_LEGACY : CARD_KIND_CONFIG,
    }
  }
  const items = Array.isArray(proposal.accessItems) ? proposal.accessItems : []
  const decisions = {}
  for (const item of items) {
    const state = itemState(proposal, item)
    if (state === 'approved' || state === 'rejected' || state === 'expired') decisions[item.id] = state
  }
  const out = {
    id: proposal.id,
    botId: proposal.botId,
    requestedBy: proposal.requestedBy,
    sessionId: proposal.sessionId,
    ...(proposal.callId ? { callId: proposal.callId } : {}),
    ...(proposal.externalContext !== undefined ? { externalContext: { ...proposal.externalContext } } : {}),
    ...(proposal.runId ? { runId: proposal.runId } : {}),
    ...(proposal.rootWorkId ? { rootWorkId: proposal.rootWorkId } : {}),
    ...(proposal.workId ? { workId: proposal.workId } : {}),
    ...(proposal.threadId ? { threadId: proposal.threadId } : {}),
    ...(proposal.sessionEpoch !== undefined ? { sessionEpoch: proposal.sessionEpoch } : {}),
    ...(proposal.logicalAddress ? { logicalAddress: proposal.logicalAddress } : {}),
    changes: Array.isArray(proposal.changes) ? proposal.changes.map(entry => ({ ...entry, before: Array.isArray(entry?.before) ? [...entry.before] : entry?.before, after: Array.isArray(entry?.after) ? [...entry.after] : entry?.after })) : [],
    ...(Array.isArray(proposal.riskKeys) ? { riskKeys: [...proposal.riskKeys] } : {}),
    riskNote: proposal.riskNote ?? '',
    reason: proposal.reason ?? '',
    status: proposal.status,
    createdAt: proposal.createdAt,
    ...(proposal.settledAt !== undefined ? { settledAt: proposal.settledAt } : {}),
    kind: CARD_KIND_ACCESS,
    version: cardVersion(proposal),
    revision: cardRevision(proposal),
    accessItems: items.map(({ identity: _identity, saveDraft: _saveDraft, ...item }) => ({ ...item, state: itemState(proposal, item) })),
    decisions,
    canReopen: isReopenable(proposal),
    ...(isTaskProposal(proposal) ? { task: true } : {}),
    ...(proposal.entryBotId !== undefined ? { entryBotId: proposal.entryBotId } : {}),
  }
  return out
}

function touch(proposal) {
  proposal.version = cardVersion(proposal) + 1
  return proposal.version
}

function sameSet(a, b) {
  const sa = [...new Set(a)].sort()
  const sb = [...new Set(b)].sort()
  return sa.length === sb.length && sa.every((v, i) => v === sb[i])
}

/** Keep an owner's proposal list tidy: active first (by createdAt), then last N settled. */
function storeProposal(state, ownerBotId, proposal) {
  const map = proposalMapOf(state, true)
  const existing = Array.isArray(map[ownerBotId]) ? map[ownerBotId] : []
  const idx = existing.findIndex(entry => entry?.id === proposal.id)
  if (idx >= 0) existing[idx] = proposal
  else existing.push(proposal)
  const active = existing.filter(entry => isActiveCard(entry))
  const settled = existing.filter(entry => !isActiveCard(entry)).slice(-SETTLED_KEEP)
  map[ownerBotId] = [...active, ...settled].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  return map[ownerBotId]
}

function removeProposal(state, ownerBotId, id) {
  const map = proposalMapOf(state)
  const list = map[ownerBotId]
  if (!Array.isArray(list)) return
  const idx = list.findIndex(entry => entry?.id === id)
  if (idx >= 0) list.splice(idx, 1)
}

/**
 * Snapshot the fields of a proposal that any decision (accept, reject, reopen)
 * may mutate, so a failed persist can restore them in memory exactly.
 */
function snapshotProposal(proposal) {
  return {
    status: proposal.status,
    version: proposal.version,
    revision: proposal.revision,
    expiresAt: proposal.expiresAt,
    settledAt: proposal.settledAt,
    hasSettledAt: Object.hasOwn(proposal, 'settledAt'),
    riskKeys: Array.isArray(proposal.riskKeys) ? [...proposal.riskKeys] : undefined,
    riskNote: proposal.riskNote,
    accessItems: Array.isArray(proposal.accessItems)
      ? proposal.accessItems.map(item => ({
        ...item,
        ...(Array.isArray(item?.identity) ? { identity: [...item.identity] } : {}),
        ...(item?.saveDraft !== undefined ? { saveDraft: structuredClone(item.saveDraft) } : {}),
      }))
      : undefined,
  }
}

function restoreProposal(proposal, snapshot) {
  proposal.status = snapshot.status
  if (snapshot.version === undefined) delete proposal.version
  else proposal.version = snapshot.version
  if (snapshot.revision === undefined) delete proposal.revision
  else proposal.revision = snapshot.revision
  if (snapshot.expiresAt === undefined) delete proposal.expiresAt
  else proposal.expiresAt = snapshot.expiresAt
  if (snapshot.hasSettledAt) proposal.settledAt = snapshot.settledAt
  else delete proposal.settledAt
  if (snapshot.riskKeys === undefined) delete proposal.riskKeys
  else proposal.riskKeys = snapshot.riskKeys
  if (snapshot.riskNote === undefined) delete proposal.riskNote
  else proposal.riskNote = snapshot.riskNote
  if (snapshot.accessItems === undefined) delete proposal.accessItems
  else proposal.accessItems = snapshot.accessItems
}

/** Read a stored proposal as the user should see it now. */
export function viewProposal(proposal, _now = Date.now(), publicizeLegacy = null) {
  if (!proposal || typeof proposal !== 'object') return null
  if (isAccessCard(proposal)) return publicAccessProposal(proposal)
  if (typeof publicizeLegacy === 'function') return publicizeLegacy(proposal)
  return publicAccessProposal({ ...proposal, kind: CARD_KIND_LEGACY })
}

/** Public view of all proposals for the roster state (no writes). */
export function publicProposalsView(state, publicizeLegacy) {
  return Object.fromEntries(Object.entries(proposalMapOf(state)).map(([botId, list]) => [
    botId,
    Array.isArray(list)
      ? list.map(entry => (isAccessCard(entry) ? publicAccessProposal(entry) : publicizeLegacy(entry))).filter(Boolean)
      : [],
  ]))
}

function blockedCards(state, botId, missing, botName, requestedBy, sessionId, saveEntries = []) {
  for (const list of Object.values(proposalMapOf(state))) {
    if (!Array.isArray(list)) continue
    for (const proposal of list) {
      if (proposal?.kind !== CARD_KIND_ACCESS || proposal.botId !== botId) continue
      // A rejection is scoped to the requester/session that received it; it
      // must not block an unrelated Bot's legitimate request for the same grant.
      if (requestedBy !== undefined && proposal.requestedBy !== requestedBy) continue
      if (sessionId !== undefined && proposal.sessionId !== sessionId) continue
      const status = proposal.status
      const items = Array.isArray(proposal.accessItems) ? proposal.accessItems : []
      const settledPartially = proposal.status === 'partially_approved' && !hasPendingItems(proposal)
      if (status !== 'rejected' && !settledPartially) continue
      if (missing.length > 0 && saveEntries.length === 0) {
        const settledIds = items
          .filter(item => item.state === 'rejected')
          .map(item => item.capability)
        if (settledIds.length === 0 || !sameSet(settledIds, missing)) continue
        return {
          ok: false,
          message: `The user already rejected this request for ${botName}. Do not ask again automatically; wait for the user to reopen the card or ask differently with the user.`,
        }
      }
      if (saveEntries.length > 0) {
        const settledSave = items.filter(item => item.state === 'rejected' && parseSharedSaveId(item.capability))
        const match = saveEntries.length === settledSave.length && saveEntries.every(entry =>
          settledSave.some(item => item.capability === entry.capability && item.identity === entry.validated.identity))
        if (match && missing.length === 0) {
          return {
            ok: false,
            message: `The user already rejected this capability change for ${botName}. Do not ask again automatically unless you change the definition.`,
          }
        }
      }
    }
  }
  return undefined
}

function ineligibleReason(rt, bot, id) {
  if (typeof id !== 'string' || id.trim() === '' || /\s/.test(id)) return 'Invalid capability id.'
  const parsed = parseGrantId(id)
  if (!parsed) return `Unsupported capability id: ${id}. Only exact DSH selections (dsh:tool:<name>, dsh:skill:<name>, dsh:mcp:<server>:<tool>) can be requested.`
  if (parsed.kind === 'tool' && isDisallowedDshToolGrantName(parsed.name)) {
    if (parsed.name.startsWith('mcp__')) {
      return `Unsupported MCP tool alias "${id}". Use canonical dsh:mcp:<server>:<tool> instead.`
    }
    return `Tool "${parsed.name}" conflicts with a host-owned tool and cannot be requested.`
  }
  if (parsed.kind === 'tool' && isHardConflictTool(rt, undefined, parsed.name)) {
    return `Tool "${parsed.name}" conflicts with a host-owned tool and cannot be requested.`
  }
  if (deniedByAccess(rt, bot, id)) return `${id} is denied for this Bot and cannot be requested.`
  return undefined
}

/**
 * Entry point for `propose_bot_config` access requests.
 * `input`: { target, requestedBy, sessionId, callKey, callId?, reason, requested: string[],
 *            ownerBotId, taskId?, externalMeta?, isMain?, externalWait?: { create(proposal) } }
 */
export async function proposeAccessApproval(rt, input) {
  await rt.load()
  const target = input.target
  const requestedBy = input.requestedBy
  const sessionId = input.sessionId
  const rawSaveItems = Array.isArray(input.saveItems) ? input.saveItems : []
  const wanted = [...new Set((input.requested ?? []).map(item => (typeof item === 'string' ? item.trim() : '')))]
  if (wanted.length === 0 && rawSaveItems.length === 0) {
    return { ok: false, message: 'Could not propose config change: name at least one capability to request.' }
  }
  const dshWanted = []
  const sharedWanted = []
  const unknownWanted = []
  for (const id of wanted) {
    if (parseGrantId(id)) dshWanted.push(id)
    else if (parseSharedCapabilityId(id)) sharedWanted.push(id)
    else unknownWanted.push(id)
  }
  if (unknownWanted.length > 0) {
    return { ok: false, message: `Could not propose config change: unsupported capability id(s): ${unknownWanted.join(', ')}.` }
  }
  // New requests only list the difference: IDs already effectively selected or inherited
  // from the team allowlist (when not denied for this Bot) need no request.
  const current = currentSelected(target)
  const globalSet = new Set(globalToolIds(rt))
  const dshMissing = dshWanted.filter(id => !current.includes(id) && !(globalSet.has(id) && !deniedByAccess(rt, target, id)))
  const rejectedReasons = []
  for (const id of dshMissing) {
    const reason = ineligibleReason(rt, target, id)
    if (reason !== undefined) rejectedReasons.push(reason)
  }
  if (rejectedReasons.length > 0) return { ok: false, message: `Could not propose config change: ${rejectedReasons.join(' ')}` }

  // Validate shared capability use items via `rt.sharedCapabilityMeta`.
  const sharedMissing = []
  const sharedMetas = new Map()
  for (const id of sharedWanted) {
    const meta = rt.sharedCapabilityMeta?.(id, { targetBot: target })
    if (!meta) {
      const parsed = parseSharedCapabilityId(id)
      return { ok: false, message: `No capability named ${parsed?.name ?? id}.` }
    }
    if (meta.blocked) {
      return { ok: false, message: `${meta.item.name} is disabled for ${target.name} and cannot be requested.` }
    }
    if (!meta.alreadyReady) {
      sharedMissing.push(id)
      sharedMetas.set(id, meta)
    }
  }

  // Validate shared capability save items (does NOT consume one-time secret-ref handles).
  const saveEntries = []
  for (const rawEntry of rawSaveItems) {
    if (typeof rt.validateSharedCapabilitySave !== 'function') {
      return { ok: false, message: 'Shared capability management is unavailable on this host.' }
    }
    let validated
    try {
      validated = await rt.validateSharedCapabilitySave(rawEntry.body, {
        botId: rawEntry.requestedBy ?? requestedBy,
        targetBotId: target.id,
        attach: rawEntry.attach === true,
      })
    } catch (error) {
      return { ok: false, message: error.message }
    }
    const capability = rawEntry.capability ?? sharedSaveId(validated.item.kind, validated.item.name)
    if (!capability) return { ok: false, message: 'Invalid capability name.' }
    saveEntries.push({
      capability,
      validated,
      attach: rawEntry.attach === true,
      mode: 'always',
      requestedBy: rawEntry.requestedBy ?? requestedBy,
      body: rawEntry.body,
    })
  }

  const missing = [...dshMissing, ...sharedMissing]
  if (missing.length === 0 && saveEntries.length === 0) {
    const detail = sharedWanted.length === 0 && rawSaveItems.length === 0
      ? 'already has these exact DSH selections'
      : 'already has these capabilities enabled and authorized'
    return { ok: false, message: `Could not propose config change: ${target.name} ${detail}; nothing new to request.` }
  }
  const ownerBotId = input.ownerBotId && rt.botOf?.(input.ownerBotId) !== undefined ? input.ownerBotId : requestedBy
  // A rejected card that already covers this exact set blocks automatic re-prompting
  // (the user must reopen it).
  const blockedNow = blockedCards(rt.state, target.id, missing, target.name, requestedBy, sessionId, saveEntries)
  if (blockedNow !== undefined) return blockedNow
  // Validate each added DSH ID is grantable and currently live on this host.
  const identities = new Map()
  for (const id of dshMissing) {
    const identity = itemIdentity(rt, id)
    if (identity === undefined) {
      return { ok: false, message: `Could not propose config change: the source or scope of ${id} cannot be verified right now.` }
    }
    if (!(await isLiveDshCapability(rt, id))) {
      return { ok: false, message: `Could not propose config change: ${id} is not currently available on this host.` }
    }
    identities.set(id, identity)
  }
  const reason = String(input.reason ?? '').trim().slice(0, 500)
  return withBotLockNs(rt, target.id, () => proposeAccessApprovalLocked(rt, {
    ...input, target, requestedBy, sessionId, wanted, dshMissing, sharedMissing, sharedMetas, saveEntries, missing, identities, ownerBotId, reason,
  }))
}

async function proposeAccessApprovalLocked(rt, { target, requestedBy, sessionId, dshMissing, sharedMissing, sharedMetas, saveEntries, missing, identities, ownerBotId, reason, callId, taskId, onCreate, callDelta }) {
  const state = rt.state
  await rt.load()
  // Re-check rejected-card blocking after taking the lock (another request may have
  // settled a card meanwhile).
  const blockedInLock = blockedCards(rt.state, target.id, missing, target.name, requestedBy, sessionId, saveEntries)
  if (blockedInLock !== undefined) return blockedInLock
  // Everything mutated below is restored on a failed save: merges, cancels, and the
  // new card itself.
  const listOwner = Array.isArray(proposalMapOf(state)[ownerBotId]) ? [...proposalMapOf(state)[ownerBotId]] : []
  const snapshots = new Map()
  const snap = (proposal) => {
    if (!snapshots.has(proposal.id)) snapshots.set(proposal.id, snapshotProposal(proposal))
  }
  let created
  const rollback = () => {
    for (const [id, before] of snapshots) {
      const found = findConfigProposal(state, id)?.proposal
      if (found) restoreProposal(found, before)
    }
  }
  const saveOrRollback = async () => {
    try {
      await rt.save()
    } catch (error) {
      rollback()
      if (created !== undefined) removeProposal(state, ownerBotId, created.id)
      throw error
    }
  }
  const list = listOwner
  const scopeOk = (proposal) => proposal?.kind === CARD_KIND_ACCESS && proposal.botId === target.id
  // Dedupe A: a pending card for the same source session — merge the new difference in.
  const sameSession = list.find(proposal => scopeOk(proposal) && isActiveCard(proposal)
    && proposal.requestedBy === requestedBy && proposal.sessionId === sessionId)
  if (sameSession !== undefined && cardRevision(sameSession) === revisionOf(target)) {
    snap(sameSession)
    const existingItems = sameSession.accessItems ?? []
    const existingIds = existingItems.map(item => item.capability)
    const toAddDsh = dshMissing.filter(id => !existingIds.includes(id) && !existingItems.some(item => item.state === 'pending' && item.capability === id))
    const toAddShared = sharedMissing.filter(id => !existingIds.includes(id) && !existingItems.some(item => item.state === 'pending' && item.capability === id))
    let updatedSave = false
    const toAddSave = []
    for (const entry of saveEntries) {
      const existingPendingSave = existingItems.find(item => item.state === 'pending' && item.capability === entry.capability)
      if (existingPendingSave) {
        if (existingPendingSave.identity !== entry.validated.identity) {
          existingPendingSave.source = entry.validated.preview.source
          existingPendingSave.scope = entry.validated.preview.scope
          existingPendingSave.identity = entry.validated.identity
          existingPendingSave.attach = entry.attach
          existingPendingSave.mode = entry.mode
          existingPendingSave.saveDraft = {
            body: structuredClone(entry.body),
            attach: entry.attach,
            mode: entry.mode,
            requestedBy: entry.requestedBy,
          }
          updatedSave = true
        }
      } else {
        toAddSave.push(entry)
      }
    }
    const stillPending = existingItems.some(item => item.state === 'pending')
    if (toAddDsh.length === 0 && toAddShared.length === 0 && toAddSave.length === 0 && !updatedSave && stillPending) {
      if (reason !== '' && sameSession.reason !== reason) {
        sameSession.reason = reason
        touch(sameSession)
        await saveOrRollback()
      }
      return { ok: true, proposal: sameSession, merged: true, message: `The config change proposal for ${target.name} is already on screen awaiting user approval. No settings have been changed yet.` }
    }
    if (toAddDsh.length > 0 || toAddShared.length > 0 || toAddSave.length > 0 || updatedSave) {
      for (const id of toAddDsh) {
        const item = makeItem(rt, id, 'pending')
        item.identity = identities.get(id)
        sameSession.accessItems.push(item)
      }
      for (const id of toAddShared) {
        sameSession.accessItems.push(makeSharedUseItem(sharedMetas.get(id)))
      }
      for (const entry of toAddSave) {
        sameSession.accessItems.push(makeSharedSaveItem(entry))
      }
      const nextRiskKeys = riskKeysForItems(sameSession.accessItems)
      sameSession.riskKeys = nextRiskKeys
      sameSession.riskNote = nextRiskKeys.join(' ')
      if (reason !== '') sameSession.reason = reason
      touch(sameSession)
      await saveOrRollback()
      return { ok: true, proposal: sameSession, merged: true, message: `The config change proposal for ${target.name} is already on screen awaiting user approval. No settings have been changed yet.` }
    }
    // Everything on that card was already granted: settle it and continue to a fresh card.
    scrubSaveDrafts(sameSession.accessItems)
    sameSession.status = 'approved'
    sameSession.settledAt = Date.now()
    touch(sameSession)
    await saveOrRollback()
  } else if (sameSession !== undefined) {
    // The card no longer describes the Bot's live access (revoked or changed elsewhere):
    // cancel it (not "expired", so it never blocks a fresh request) and create a fresh
    // card from the live state that asks only the new difference.
    snap(sameSession)
    for (const item of sameSession.accessItems ?? []) if (item.state === 'pending') item.state = 'expired'
    scrubSaveDrafts(sameSession.accessItems)
    sameSession.status = 'cancelled'
    sameSession.settledAt = Date.now()
    touch(sameSession)
    await saveOrRollback()
  }
  const now = Date.now()
  const items = [
    ...dshMissing.map(id => {
      const item = makeItem(rt, id, 'pending')
      item.identity = identities.get(id)
      return item
    }),
    ...sharedMissing.map(id => makeSharedUseItem(sharedMetas.get(id))),
    ...saveEntries.map(entry => makeSharedSaveItem(entry)),
  ]
  const snapshotSelected = currentSelected(target)
  const riskKeys = riskKeysForItems(items)
  const proposal = {
    id: randomUUID(),
    kind: CARD_KIND_ACCESS,
    botId: target.id,
    ownerBotId,
    entryBotId: ownerBotId,
    requestedBy,
    sessionId,
    ...(callId ? { callId } : {}),
    ...(taskId !== undefined ? { task: true, taskId } : {}),
    ...(callDelta?.externalMeta ?? {}),
    accessItems: items,
    status: 'pending',
    version: 1,
    revision: revisionOf(target),
    changes: [{ key: 'dshAccess', before: snapshotSelected, after: snapshotSelected }],
    riskKeys,
    riskNote: riskKeys.join(' '),
    reason,
    createdAt: now,
  }
  storeProposal(state, ownerBotId, proposal)
  created = proposal
  try {
    await rt.save()
  } catch (error) {
    rollback()
    removeProposal(state, ownerBotId, proposal.id)
    throw error
  }
  if (typeof onCreate === 'function') onCreate(proposal)
  return { ok: true, proposal, merged: false, message: `The config change proposal for ${target.name} is on screen awaiting user approval. No settings have been changed yet.` }
}

function withBotLockNs(rt, botId, fn) {
  return typeof rt.withBotLock === 'function' ? rt.withBotLock(botId, fn) : fn()
}

function pendingItemsOf(proposal) {
  return (Array.isArray(proposal.accessItems) ? proposal.accessItems : []).filter(item => item.state === 'pending')
}

function pendingCapabilities(proposal) {
  return pendingItemsOf(proposal).map(item => item.capability)
}

function buildAnswerText({ approve, accepted, rejected, remaining, targetName, grantedTools = [], grantedSkills = [], mountErrors = [] }) {
  if (!approve) {
    if (remaining.length > 0) return `The user rejected some requested permissions (${rejected.join(', ')}) for ${targetName}. Still pending on the card: ${remaining.join(', ')}.`
    if (accepted.length > 0) return `The user rejected (${rejected.join(', ')}) for ${targetName}. Already approved on this card: ${accepted.join(', ')}. Do not ask again for the rejected items automatically.`
    return `The user rejected the requested permissions (${rejected.join(', ')}) for ${targetName}. No access was granted. Do not ask again automatically; the user can reopen the request.`
  }
  const parts = [`The user approved and applied the requested permissions (${accepted.join(', ')}) for ${targetName}.`]
  if (grantedTools.length > 0) parts.push(`Ready tools: ${grantedTools.join(', ')}.`)
  if (grantedSkills.length > 0) parts.push(`Ready skills: ${grantedSkills.join(', ')}.`)
  if (mountErrors.length > 0) parts.push(`Mount errors: ${mountErrors.join('; ')}.`)
  if (remaining.length > 0) parts.push(`Still waiting on the card: ${remaining.join(', ')}.`)
  if (rejected.length > 0) parts.push(`Not approved: ${rejected.join(', ')}.`)
  parts.push('Continue the pending task if you were waiting on this approval.')
  return parts.join(' ')
}

function notifyRequester(rt, { proposal, ownerBotId, text, remainingCount = 0, approve = true }) {
  const isExternal = proposal?.externalContext !== undefined
    || proposal?.rootWorkId !== undefined
    || (typeof proposal?.logicalAddress === 'string' && proposal.logicalAddress.startsWith('ext:'))
  if (isExternal) {
    // Keep external access wait open until all pending items are decided; never leak to foregroundAddress.
    if (remainingCount > 0) return
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null)
    const writableDb = db && !db.readonly && !db.isClosed?.() ? db : null
    if (!writableDb) return
    const rootStopping = writableDb.isExternalRootStoppingOrTerminal?.(proposal.rootWorkId) === true
    const targetId = `config_proposal:${proposal.id}`
    const openWaits = writableDb.listWaits?.({ targetId, status: 'open' }) ?? []
    let woke = false
    for (const w of openWaits) {
      const res = writableDb.resolveWait?.({
        waitId: w.waitId,
        status: rootStopping ? 'cancelled' : 'resolved',
        resolution: { proposalId: proposal.id, decision: approve ? 'approved' : 'rejected', applyProgress: 'settled' },
        ...(rootStopping ? {} : {
          inboxMessage: {
            workId: w.workId ?? proposal.workId ?? proposal.rootWorkId,
            logicalAddress: proposal.logicalAddress,
            kind: 'answer',
            senderAddress: 'user',
            dedupKey: `config_proposal:${proposal.id}:${proposal.version ?? 1}`,
            bodyPreview: String(text ?? '').slice(0, 400),
            payload: {
              proposalId: proposal.id,
              role: 'update',
              text,
              status: 'resolved',
            },
            wake: true,
          },
        }),
      })
      if (res?.workWoken === true) woke = true
    }
    if (proposal.rootWorkId && typeof writableDb.evaluateExternalRootTransition === 'function') {
      const trans = writableDb.evaluateExternalRootTransition(proposal.rootWorkId)
      if (trans?.changed && trans.snapshot) rt.emitExternalRunChanged?.(trans.snapshot)
    }
    if (!rootStopping && woke) {
      void Promise.resolve(rt.kickScheduler?.({ botId: proposal.botId, workId: proposal.workId ?? proposal.rootWorkId })).catch(() => {})
    }
    return
  }
  if (typeof rt.deliver !== 'function') return
  const recipients = [...new Set([
    proposal.requestedBy,
    proposal.ownerBotId,
    ownerBotId,
  ].filter(id => typeof id === 'string' && id !== '' && rt.botOf?.(id) !== undefined))]
  for (const notifyBotId of recipients) {
    const address = foregroundAddress(notifyBotId)
    void rt.deliver({
      toId: notifyBotId,
      text,
      role: 'update',
      wake: true,
      ...(address ? { logicalAddress: address } : {}),
    }).catch(error => rt.warn?.('ds-bot: access proposal note not delivered: %s', error?.message ?? error))
  }
}

function grantApprovalRecords(rt, target, acceptIds) {
  try {
    const records = []
    for (const id of acceptIds) {
      const identity = liveGrantIdentity(rt, id)
      if (identity === undefined) return undefined
      records.push({ id, kind: parseGrantId(id)?.kind, identity, grantVersion: 1, approvedAt: Date.now() })
    }
    return records
  } catch { return undefined }
}

async function applyDelta(rt, proposal, target, acceptIds) {
  const liveSelected = currentSelected(target)
  const toAdd = acceptIds.filter(id => !liveSelected.includes(id))
  const nextAccess = accessWithSelected(target, [...liveSelected, ...toAdd])
  const lease = rt.teamWriteLease?.()
  if (lease !== undefined && typeof rt.assertTeamWriteLease === 'function') rt.assertTeamWriteLease(lease, 'access-proposal-apply')
  const applyUpdateBot = updateBotFn(rt)
  // Explicit approval records for the IDs added by this decision. If one cannot be
  // minted (identity vanished since verification), refuse rather than relying on the
  // store to derive a record on its own.
  let approvedGrants
  if (toAdd.length > 0) {
    approvedGrants = grantApprovalRecords(rt, target, toAdd)
    if (approvedGrants === undefined) {
      throw fail('The source or scope of the requested permission cannot be verified right now.', 'bot/forbidden', 403)
    }
  }
  const patch = {
    dshAccess: nextAccess,
    dshAccessExpectedRevision: cardRevision(proposal),
    [SKIP_PROPOSAL_RECONCILE]: true,
    ...(approvedGrants !== undefined ? { dshAccessApprovedGrants: approvedGrants } : {}),
  }
  try {
    await applyUpdateBot(target.id, patch)
    return { added: toAdd }
  } catch (error) {
    if (error?.code === 'bot/conflict') {
      throw fail('DSH access changed since this card was shown; reload and review it again.', 'bot/stale', 409)
    }
    if (error?.code === 'grant/unverifiable') {
      throw fail('The source or scope of the requested permission cannot be verified right now.', 'bot/forbidden', 403)
    }
    throw error
  }
}

function updateBotFn(rt) {
  return typeof rt.updateBotUnlocked === 'function'
    ? (botId, patch) => rt.updateBotUnlocked(botId, patch)
    : (botId, patch) => rt.updateBot(botId, patch)
}

function itemIdentity(rt, capability) {
  return liveGrantIdentity(rt, capability)
}

async function verifyApprovalItems(rt, proposal, decided) {
  const targetBot = rt.botOf(proposal.botId)
  for (const item of decided) {
    if (item.sourceUnavailable === true) throw fail(`The source or scope of ${item.capability} cannot be verified; it cannot be approved.`, 'bot/forbidden', 403)
    if (parseSharedSaveId(item.capability)) {
      if (!item.saveDraft?.body) {
        throw fail(`The draft for ${item.capability} is no longer available; ask the Bot to propose it again.`, 'bot/stale', 409)
      }
      if (typeof rt.validateSharedCapabilitySave !== 'function') {
        throw fail('Shared capability management is unavailable on this host.', 'bot/forbidden', 403)
      }
      let validated
      try {
        validated = await rt.validateSharedCapabilitySave(item.saveDraft.body, {
          botId: item.saveDraft.requestedBy ?? proposal.requestedBy,
          targetBotId: proposal.botId,
          attach: item.saveDraft.attach === true,
        })
      } catch (error) {
        throw fail(error.message, 'bot/forbidden', 403)
      }
      if (item.identity !== undefined && validated.identity !== item.identity) {
        throw fail(`${item.capability} changed since the card was shown; it cannot be approved with the old card.`, 'bot/stale', 409)
      }
      continue
    }
    if (parseSharedCapabilityId(item.capability)) {
      const meta = rt.sharedCapabilityMeta?.(item.capability, { targetBot })
      if (!meta) throw fail(`${item.capability} is no longer available on this host; it cannot be approved.`, 'bot/forbidden', 403)
      if (meta.blocked) throw fail(`${meta.item.name} is disabled for this Bot; it cannot be approved.`, 'bot/forbidden', 403)
      if (item.identity !== undefined && meta.identity !== item.identity) {
        throw fail(`The source or scope of ${item.capability} changed since the card was shown; it cannot be approved with the old card.`, 'bot/stale', 409)
      }
      continue
    }
    const reason = ineligibleReason(rt, targetBot, item.capability)
    if (reason !== undefined) throw fail(`${reason} It cannot be approved through this card.`, 'bot/forbidden', 403)
    const identity = itemIdentity(rt, item.capability)
    const identityMatches = item.identity === undefined
      || item.identity === identity
      || (typeof item.identity === 'string' && LEGACY_SHA256_RE.test(item.identity))
    if (identity === undefined || !identityMatches) {
      throw fail(`The source or scope of ${item.capability} changed since the card was shown; it cannot be approved with the old card.`, 'bot/forbidden', 403)
    }
    if (!(await isLiveDshCapability(rt, item.capability))) {
      throw fail(`${item.capability} is not currently available on this host; it cannot be approved.`, 'bot/forbidden', 403)
    }
  }
}

/**
 * Answer (approve/reject, whole card or per-item) one proposal. Legacy full-config
 * cards are delegated to `answerLegacy({ ownerBotId, proposal, body })` supplied by the
 * channel (after refusing legacy dshAccess grants here).
 */
export async function answerProposal(rt, { body, answerLegacy }) {
  const { proposal, ownerBotId } = findConfigProposal(rt.state, body?.id) ?? {}
  if (!proposal) throw fail('Config proposal not found', 'bot/not-found', 404)
  if (!isAccessCard(proposal)) {
    if (body?.approve === true) {
      const hasDsh = Array.isArray(proposal.changes) && proposal.changes.some(item => item?.key === 'dshAccess')
      if (hasDsh) {
        // A historical full-config card can never grant (or widen) DSH access again,
        // regardless of any version field sent by the caller.
        throw fail('Legacy full-config approval cards cannot change DSH access. Reject this card and ask the Bot to request the specific permission.', 'bot/legacy-card', 409)
      }
    }
    return answerLegacy({ ownerBotId, proposal, body })
  }
  if (body?.channel !== undefined && body.channel !== 'desktop' && body.channel !== 'local') {
    throw fail('Permission approvals can only be decided locally on the desktop.', 'bot/refused', 403)
  }
  const lockBotId = proposal.botId
  const runWithLock = async () => {
    await rt.load()
    const found = findConfigProposal(rt.state, proposal.id)
    const live = found?.proposal ?? proposal
    const target = rt.botOf(live.botId)
    if (target === undefined) throw fail('Unknown Bot', 'bot/not-found', 404)
    if (!isActiveCard(live)) {
      return { proposal: publicAccessProposal(live), alreadySettled: true, applied: false, accepted: [], remaining: [] }
    }
    if (body.version !== undefined && body.version !== cardVersion(live)) {
      throw fail('This approval card is outdated. Reload and review it again.', 'bot/stale', 409)
    }
    if (body.version === undefined && body.approve === true && cardRevision(live) !== revisionOf(target)) {
      // Old client without a version: only safe while the card still matches the Bot.
      throw fail('This approval card is outdated. Reload and review it again.', 'bot/stale', 409)
    }
    const items = Array.isArray(live.accessItems) ? live.accessItems : []
    const pending = items.filter(item => item.state === 'pending')
    let itemIds
    if (body.items !== undefined) {
      if (!Array.isArray(body.items) || body.items.some(id => typeof id !== 'string')) throw fail('items must be an array of item ids', 'bot/invalid', 400)
      if (body.items.length === 0) throw fail('Select at least one item.', 'bot/invalid', 400)
      const known = new Map(items.map(item => [item.id, item]))
      for (const id of body.items) if (!known.has(id)) throw fail(`Unknown approval item: ${id}`, 'bot/invalid', 400)
      itemIds = [...new Set(body.items)]
    } else {
      itemIds = pending.map(item => item.id)
    }
    if (itemIds.length === 0) throw fail('Nothing is pending on this card.', 'bot/stale', 409)
    const decided = items.filter(item => itemIds.includes(item.id))
    if (decided.some(item => item.state !== 'pending')) {
      throw fail('Some selected items were already decided. Reload the card and try again.', 'bot/stale', 409)
    }
    const dshDecided = decided.filter(item => Boolean(parseGrantId(item.capability)))
    const sharedUseDecided = decided.filter(item => Boolean(parseSharedCapabilityId(item.capability)))
    const sharedSaveDecided = decided.filter(item => Boolean(parseSharedSaveId(item.capability)))
    // The card's view of the Bot's access must still match the live Bot whenever any
    // DSH selection is present: never overwrite a later revoke or a concurrent decision.
    const cardHasDsh = items.some(item => Boolean(parseGrantId(item.capability)))
    if (cardHasDsh && cardRevision(live) !== revisionOf(target)) {
      throw fail('DSH access changed since this card was shown; reload and review it again.', 'bot/stale', 409)
    }
    if (body.approve !== true) {
      const before = snapshotProposal(live)
      try {
        for (const item of decided) item.state = 'rejected'
        scrubSaveDrafts(items)
        const remaining = items.filter(item => item.state === 'pending')
        const approved = items.filter(item => item.state === 'approved')
        if (remaining.length > 0) live.status = 'partially_approved'
        else live.status = approved.length > 0 ? 'partially_approved' : 'rejected'
        if (remaining.length === 0) live.settledAt = Date.now()
        touch(live)
        await rt.save()
      } catch (error) {
        restoreProposal(live, before)
        throw error
      }
      const remaining = items.filter(item => item.state === 'pending')
      const approved = items.filter(item => item.state === 'approved')
      const rejectedCaps = decided.map(item => item.capability)
      const text = buildAnswerText({
        approve: false,
        accepted: approved.map(item => item.capability),
        rejected: rejectedCaps,
        remaining: remaining.map(item => item.capability),
        targetName: target.name ?? target.id,
      })
      notifyRequester(rt, { proposal: live, ownerBotId, text, remainingCount: remaining.length, approve: false })
      return {
        proposal: publicAccessProposal(live),
        alreadySettled: false,
        applied: false,
        rejected: rejectedCaps,
        ...(remaining.length > 0 ? { remaining: remaining.map(item => item.capability) } : {}),
        ...(approved.length > 0 ? { accepted: approved.map(item => item.capability) } : {}),
      }
    }
    await verifyApprovalItems(rt, live, decided)
    const acceptCaps = decided.map(item => item.capability)
    const before = snapshotProposal(live)
    // Apply DSH delta first (with revision CAS), then shared save/use delta (with
    // synchronous mount + extensionGrants snapshot). If settling the card fails,
    // revert both exact deltas so no partial decision is left behind.
    let dshAdded = []
    if (dshDecided.length > 0) {
      const dshResult = await applyDelta(rt, live, target, dshDecided.map(item => item.capability))
      dshAdded = dshResult.added
    }
    let sharedResult
    if (sharedSaveDecided.length > 0 || sharedUseDecided.length > 0) {
      const lease = rt.teamWriteLease?.()
      if (lease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(lease, 'access-proposal-apply')
      }
      try {
        sharedResult = await rt.applyApprovedSharedDelta({
          targetBotId: target.id,
          sessionId: live.sessionId,
          requestedBy: live.requestedBy,
          saveItems: sharedSaveDecided,
          useItems: sharedUseDecided,
        })
      } catch (error) {
        if (dshAdded.length > 0) {
          const stillSelected = currentSelected(target)
          const toRevert = dshAdded.filter(id => stillSelected.includes(id))
          if (toRevert.length > 0) {
            try {
              await updateBotFn(rt)(target.id, {
                dshAccess: accessWithSelected(target, stillSelected.filter(id => !toRevert.includes(id))),
                dshAccessExpectedRevision: revisionOf(target),
                [SKIP_PROPOSAL_RECONCILE]: true,
              })
            } catch (revertError) {
              rt.warn?.('ds-bot: access approval rollback failed for %s: %s', target.id, revertError?.message ?? revertError)
            }
          }
        }
        throw error
      }
    }
    try {
      for (const item of decided) item.state = 'approved'
      scrubSaveDrafts(items)
      live.revision = revisionOf(target)
      const remaining = items.filter(item => item.state === 'pending')
      const approved = items.filter(item => item.state === 'approved')
      if (remaining.length > 0) live.status = 'partially_approved'
      else live.status = approved.length > 0 ? 'approved' : 'rejected'
      if (remaining.length === 0) live.settledAt = Date.now()
      touch(live)
      await rt.save()
    } catch (error) {
      restoreProposal(live, before)
      // Revert only the exact IDs this decision added (approved items before this answer stay).
      if (dshAdded.length > 0) {
        const stillSelected = currentSelected(target)
        const toRevert = dshAdded.filter(id => stillSelected.includes(id))
        if (toRevert.length > 0) {
          const reverted = stillSelected.filter(id => !toRevert.includes(id))
          try {
            await updateBotFn(rt)(target.id, {
              dshAccess: accessWithSelected(target, reverted),
              dshAccessExpectedRevision: revisionOf(target),
              [SKIP_PROPOSAL_RECONCILE]: true,
            })
          } catch (revertError) {
            rt.warn?.('ds-bot: access approval rollback failed for %s: %s', target.id, revertError?.message ?? revertError)
          }
        }
      }
      if (typeof sharedResult?.rollback === 'function') {
        await sharedResult.rollback().catch((revertError) => {
          rt.warn?.('ds-bot: shared capability approval rollback failed for %s: %s', target.id, revertError?.message ?? revertError)
        })
      }
      throw error
    }
    const remaining = items.filter(item => item.state === 'pending')
    const rejected = items.filter(item => item.state === 'rejected')
    const text = buildAnswerText({
      approve: true,
      accepted: acceptCaps,
      rejected: rejected.map(item => item.capability),
      remaining: remaining.map(item => item.capability),
      targetName: target.name ?? target.id,
      grantedTools: sharedResult?.grantedTools ?? [],
      grantedSkills: sharedResult?.grantedSkills ?? [],
      mountErrors: sharedResult?.mountErrors ?? [],
    })
    notifyRequester(rt, { proposal: live, ownerBotId, text, remainingCount: remaining.length, approve: true })
    return {
      proposal: publicAccessProposal(live),
      alreadySettled: false,
      applied: true,
      accepted: acceptCaps,
      ...(sharedResult?.grantedTools?.length ? { grantedTools: sharedResult.grantedTools } : {}),
      ...(sharedResult?.grantedSkills?.length ? { grantedSkills: sharedResult.grantedSkills } : {}),
      ...(sharedResult?.mountErrors?.length ? { mountErrors: sharedResult.mountErrors } : {}),
      ...(remaining.length > 0 ? { remaining: remaining.map(item => item.capability) } : {}),
      ...(rejected.length > 0 ? { rejected: rejected.map(item => item.capability) } : {}),
    }
  }
  return typeof rt.withBotLock === 'function' ? rt.withBotLock(lockBotId, runWithLock) : runWithLock()
}

/** Reopen a settled/expired access card for items that are still missing on the Bot. */
export async function reopenProposal(rt, body) {
  const found = findConfigProposal(rt.state, body?.id)
  if (!found) throw fail('Config proposal not found', 'bot/not-found', 404)
  const { proposal } = found
  if (!isAccessCard(proposal)) throw fail('Only permission requests can be reopened.', 'bot/legacy-card', 409)
  const runWithLock = async () => {
    await rt.load()
    const live = findConfigProposal(rt.state, body.id)?.proposal ?? proposal
    const target = rt.botOf(live.botId)
    if (target === undefined) throw fail('Unknown Bot', 'bot/not-found', 404)
    if (isActiveCard(live)) {
      return { proposal: publicAccessProposal(live), reopened: false }
    }
    if (body?.version !== undefined && body.version !== cardVersion(live)) {
      throw fail('This approval card is outdated. Reload and try again.', 'bot/stale', 409)
    }
    // From here on the card is mutated; a failed save restores it exactly (no partial
    // reopen, no status/version drift left in memory).
    const before = snapshotProposal(live)
    try {
      return await reopenLocked(rt, { live, target })
    } catch (error) {
      restoreProposal(live, before)
      throw error
    }
  }
  return typeof rt.withBotLock === 'function' ? rt.withBotLock(proposal.botId, runWithLock) : runWithLock()
}

async function reopenLocked(rt, { live, target }) {
  const current = currentSelected(target)
  const items = Array.isArray(live.accessItems) ? live.accessItems : []
  const reopened = []
  for (const item of items) {
    if (item.state !== 'rejected' && item.state !== 'expired') continue
    if (parseSharedSaveId(item.capability)) continue
    if (parseSharedCapabilityId(item.capability)) {
      const meta = rt.sharedCapabilityMeta?.(item.capability, { targetBot: target })
      if (meta?.alreadyReady) {
        item.state = 'approved'
        continue
      }
      item.state = 'pending'
      if (!meta || meta.blocked) {
        item.sourceUnavailable = true
      } else {
        delete item.sourceUnavailable
        item.identity = meta.identity
        item.source = meta.preview.source
        item.scope = meta.preview.scope
        item.mode = 'always'
      }
      reopened.push(item.capability)
      continue
    }
    if (current.includes(item.capability)) {
      // Already granted since: it drops out of the reopened request.
      item.state = 'approved'
      continue
    }
    item.state = 'pending'
    const liveId = itemIdentity(rt, item.capability)
    const available = liveId !== undefined && await isLiveDshCapability(rt, item.capability)
    if (!available) {
      item.sourceUnavailable = true
    } else {
      delete item.sourceUnavailable
      item.identity = liveId
      const display = displayIdentity(rt, item.capability)
      item.source = display.source
      item.scope = display.scope
    }
    reopened.push(item.capability)
  }
  if (reopened.length === 0) {
    touch(live)
    await rt.save()
    return { proposal: publicAccessProposal(live), reopened: false, message: 'Nothing to reopen: all requested permissions are already granted.' }
  }
  // Merge into an existing pending card for the same Bot if it now has the same pending set.
  const mine = items.filter(item => item.state === 'pending').map(item => item.capability)
  const other = Object.values(proposalMapOf(rt.state)).flat().find(entry => {
    if (!entry || entry === live || entry.kind !== CARD_KIND_ACCESS || entry.status !== 'pending' || entry.botId !== live.botId) return false
    return sameSet(pendingCapabilities(entry), mine) && cardRevision(entry) === revisionOf(target)
  })
  if (other !== undefined) {
    // Merged into the existing pending card; this card stays settled.
    for (const item of items) if (item.state === 'pending') item.state = 'rejected'
    live.status = 'rejected'
    live.settledAt = Date.now()
    touch(live)
    await rt.save()
    return { proposal: publicAccessProposal(other), reopened: true, mergedInto: other.id }
  }
  live.status = 'pending'
  live.revision = revisionOf(target)
  delete live.expiresAt
  delete live.settledAt
  touch(live)
  await rt.save()
  return { proposal: publicAccessProposal(live), reopened: true }
}

/**
 * Whether a tool/skill/MCP capability is denied by the Bot's own dshAccess deny
 * rules or team-level disable lists. Supports exact names, `mcp:<server>`,
 * `mcp__<server>__*`, and wildcard patterns via `matchesDshDeny`.
 */
export function deniedByAccess(rt, bot, idOrName) {
  const access = normalizeDshAccess(bot?.dshAccess)
  if (typeof idOrName === 'string') {
    const parsed = parseGrantId(idOrName)
    if (parsed?.kind === 'skill') {
      if (rt && teamDisabledSkillsOf(rt).has(parsed.name)) return true
      return matchesDshDeny(rt, 'skill', access)
    }
    if (parsed?.kind === 'mcp') {
      if (rt && teamDisabledMcpServersOf(rt).has(parsed.name)) return true
      const toolName = parsed.tool ?? `mcp__${parsed.name}__`
      return matchesDshDeny(rt, toolName, access)
    }
    if (parsed?.kind === 'tool') {
      if (rt && teamDisabledToolsOf(rt).has(parsed.name)) return true
      return matchesDshDeny(rt, parsed.name, access)
    }
  }
  return matchesDshDeny(rt, String(idOrName ?? ''), access)
}

/**
 * Reconciles active config and access proposals for `botId` after a direct
 * settings or capability grant mutation. Only settles items that are now
 * satisfied live; cards whose pending items were not granted remain untouched
 * so stale/revocation guards continue returning `bot/stale`.
 */
export function reconcileBotProposals(rt, botId) {
  const target = rt?.botOf?.(botId)
  if (!target) return { changed: false, rollback() {}, notify() {} }
  const selectedList = currentSelected(target)
  const selectedSet = new Set(selectedList)
  const globalSet = new Set(globalToolIds(rt))
  const defaultPermission = rt.permissionCatalog?.()?.defaultPreset
  const isDshGranted = (capId) => Boolean(parseGrantId(capId))
    && !deniedByAccess(rt, target, capId)
    && (selectedSet.has(capId) || globalSet.has(capId))
  const isSharedGranted = (capId) => {
    if (!parseSharedCapabilityId(capId)) return false
    const meta = rt.sharedCapabilityMeta?.(capId, { targetBot: target })
    return Boolean(meta && !meta.blocked && meta.alreadyReady === true)
  }
  const isStandardChangeSatisfied = (item) => {
    if (item?.key === 'permission') return (target.permission ?? defaultPermission) === item.after
    if (item?.key === 'workDir') return String(target.workDir ?? '') === String(item.after ?? '')
    if (item?.key === 'extraDirs') {
      return JSON.stringify(Array.isArray(target.extraDirs) ? target.extraDirs : [])
        === JSON.stringify(Array.isArray(item.after) ? item.after : [])
    }
    return false
  }
  const restorers = []
  const notifications = []
  for (const [ownerBotId, list] of Object.entries(proposalMapOf(rt.state ?? {}))) {
    for (const proposal of Array.isArray(list) ? list : []) {
      if (!proposal || (proposal.botId ?? ownerBotId) !== botId) continue
      if (isAccessCard(proposal) && isActiveCard(proposal)) {
        const items = Array.isArray(proposal.accessItems) ? proposal.accessItems : []
        const pendingItems = items.filter(item => item?.state === 'pending')
        if (pendingItems.length === 0) continue
        const allPendingGranted = pendingItems.every(item => isDshGranted(item.capability) || isSharedGranted(item.capability))
        if (!allPendingGranted) continue
        const before = snapshotProposal(proposal)
        restorers.push(() => restoreProposal(proposal, before))
        for (const item of pendingItems) item.state = 'approved'
        const approved = items.filter(item => item?.state === 'approved')
        scrubSaveDrafts(items)
        proposal.status = approved.length > 0 ? 'approved' : 'rejected'
        proposal.settledAt = Date.now()
        proposal.revision = revisionOf(target)
        touch(proposal)
        notifications.push(() => notifyRequester(rt, {
          proposal,
          ownerBotId,
          text: buildAnswerText({
            approve: true,
            accepted: approved.map(i => i.capability),
            rejected: items.filter(i => i?.state === 'rejected').map(i => i.capability),
            remaining: [],
            targetName: target.name ?? target.id,
          }),
          remainingCount: 0,
          approve: true,
        }))
      } else if (!isAccessCard(proposal) && proposal.status === 'pending') {
        const changes = Array.isArray(proposal.changes) ? proposal.changes : []
        if (changes.length > 0 && !changes.some(c => c?.key === 'dshAccess') && changes.every(isStandardChangeSatisfied)) {
          const prevStatus = proposal.status
          const hasApplyProgress = Object.hasOwn(proposal, 'applyProgress')
          const prevApplyProgress = proposal.applyProgress
          const hasSettledAt = Object.hasOwn(proposal, 'settledAt')
          const prevSettledAt = proposal.settledAt
          restorers.push(() => {
            proposal.status = prevStatus
            if (hasApplyProgress) proposal.applyProgress = prevApplyProgress
            else delete proposal.applyProgress
            if (hasSettledAt) proposal.settledAt = prevSettledAt
            else delete proposal.settledAt
          })
          proposal.status = 'approved'
          proposal.applyProgress = 'settled'
          proposal.settledAt = Date.now()
          notifications.push(() => notifyRequester(rt, {
            proposal,
            ownerBotId,
            text: `The user approved and applied your proposed config changes (${changes.map(c => c.key).join(', ')}) for ${target.name ?? target.id}. Continue the pending task if you were waiting on this approval.`,
            remainingCount: 0,
            approve: true,
          }))
        }
      }
    }
  }
  return {
    changed: restorers.length > 0,
    rollback: () => { for (const fn of restorers) fn() },
    notify: () => {
      for (const fn of notifications) {
        try { fn() } catch {}
      }
      if (restorers.length > 0) rt.inboxChanged?.()
    },
  }
}

export { fail as approvalError }
export const permissionApprovalInternals = { cardRevision, cardVersion, currentSelected, accessWithSelected, revisionOf, snapshotProposal, restoreProposal }
