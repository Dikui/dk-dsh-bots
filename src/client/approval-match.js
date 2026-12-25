// Single-point adapter & deduplication helpers for tool approvals across DSH shell
// interactions, host approval entries, inline transcript cells, tail cards, and DynamicIsland.
//
// Field normalization contract:
//   - Host approval entries (`ds-bot/src/host/approvals.js`) use `tool` (NOT `toolName`).
//   - DSH shell `pendingInteraction` payloads may carry `tool` or `toolName`, and
//     `callId` or `toolCallId`.
//   - All renderers consume `approvalViewOf()` / `interactionApprovalOf()` so field
//     mismatches never silently drop tool labels or break matching.
//
// Fail-open deduplication safety rule:
//   - Inline approval cards report both `approvalCallKey(callId)` and `approvalCardKey(id)`
//     through `actions.noteCards`.
//   - When `callId` is missing on a pending interaction/approval, never assume an inline
//     card drew it — fail open and draw the tail card so an approval is never hidden.

const EMPTY_APPROVALS = Object.freeze([])

const nonEmptyString = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')

export const approvalCallKey = callId => {
  const id = nonEmptyString(callId)
  return id !== '' ? `approval:call:${id}` : ''
}

export const approvalCardKey = id => {
  const key = nonEmptyString(id)
  return key !== '' ? `approval:id:${key}` : ''
}

/**
 * Returns the deduplication keys an inline approval card reports to `actions.noteCards`.
 */
export function approvalNoteKeys(entry) {
  if (!entry || typeof entry !== 'object') return []
  const keys = []
  const byCall = approvalCallKey(entry.callId ?? entry.toolCallId)
  const byId = approvalCardKey(entry.id)
  if (byCall) keys.push(byCall)
  if (byId) keys.push(byId)
  return keys
}

/**
 * Normalizes a host approval entry or DSH interaction approval into the canonical view shape
 * consumed by `ToolApprovalCard`.
 */
export function approvalViewOf(entry) {
  if (!entry || typeof entry !== 'object') return null
  const tool = nonEmptyString(entry.tool) || nonEmptyString(entry.toolName)
  const callId = nonEmptyString(entry.callId ?? entry.toolCallId)
  const rawDetail = entry.detail && typeof entry.detail === 'object' ? entry.detail : {}
  const detail = rawDetail.code || rawDetail.text
    ? rawDetail
    : (nonEmptyString(entry.command) ? { ...rawDetail, code: String(entry.command) } : rawDetail)
  return {
    ...entry,
    id: entry.id ?? entry.key ?? (callId || 'approval'),
    callId: callId || undefined,
    tool,
    reason: typeof entry.reason === 'string' ? entry.reason : (typeof entry.message === 'string' ? entry.message : ''),
    displayReason: entry.displayReason,
    detail,
    alwaysAllow: entry.alwaysAllow,
    review: entry.review,
    answerable: entry.answerable !== false,
  }
}

/**
 * Adapts a DSH shell `pendingInteraction` (blocking approval/permission takeover) into a
 * normalized approval descriptor for `RequestTail` / `ToolApprovalCard`.
 * Returns `null` if `pendingInteraction` is not an approval interaction.
 */
export function interactionApprovalOf(pendingInteraction) {
  if (!pendingInteraction || typeof pendingInteraction !== 'object') return null
  if (pendingInteraction.kind !== 'approval') return null
  const tool = nonEmptyString(pendingInteraction.tool) || nonEmptyString(pendingInteraction.toolName)
  const callId = nonEmptyString(pendingInteraction.callId ?? pendingInteraction.toolCallId)
  const id = nonEmptyString(pendingInteraction.id) || nonEmptyString(pendingInteraction.requestId) || callId || 'interaction-approval'
  const key = nonEmptyString(pendingInteraction.key) || (callId ? `call:${callId}` : `id:${id}`)
  const answer = typeof pendingInteraction.answer === 'function'
    ? (choice) => pendingInteraction.answer(
      choice === 'allow' ? 'allowed-once' : choice === 'reject' ? 'rejected' : choice,
    )
    : (typeof pendingInteraction.resolve === 'function'
      ? (choice) => pendingInteraction.resolve(choice)
      : null)
  const approval = approvalViewOf({
    ...pendingInteraction,
    id,
    callId: callId || undefined,
    tool,
    answerable: answer !== null && pendingInteraction.answerable !== false,
  })
  return {
    key,
    id,
    callId,
    tool,
    reason: approval.reason,
    displayReason: approval.displayReason,
    detail: approval.detail,
    alwaysAllow: approval.alwaysAllow,
    answer,
    approval,
    raw: pendingInteraction,
  }
}

/**
 * Extracts a blocking question interaction from DSH shell `pendingInteraction`, or `null`.
 */
export function interactionQuestionOf(pendingInteraction) {
  if (!pendingInteraction || typeof pendingInteraction !== 'object') return null
  if (pendingInteraction.kind !== 'question') return null
  if (!Array.isArray(pendingInteraction.questions) || pendingInteraction.questions.length === 0) return null
  return pendingInteraction
}

/**
 * Checks whether an approval is already drawn inline in the transcript of `sessionId`.
 * Fail-open: when neither a non-empty `callId` nor `id` matches `shown`, returns `false`.
 * Cross-session safety: `approval:id:<id>` is globally unique per approval request, while
 * `approval:call:<callId>` only matches when `entry.sessionId` is absent or equals `sessionId`,
 * so a parent session's `call_0` never suppresses a subagent's or task's `call_0`.
 */
export function isApprovalDrawnInSession(cardsState, sessionId, entry) {
  if (!cardsState || !sessionId || !entry) return false
  const bucket = cardsState[sessionId]
  if (!bucket) return false
  const byId = approvalCardKey(entry.id)
  if (byId && bucket[byId] > 0) return true
  const entrySession = nonEmptyString(entry.sessionId)
  if (entrySession && entrySession !== sessionId) return false
  const byCall = approvalCallKey(entry.callId ?? entry.toolCallId)
  if (byCall && bucket[byCall] > 0) return true
  return false
}

/**
 * Matches pending foreground tool approvals to the specific tool call that triggered them,
 * requiring exact `sessionId` + `callId` + ownership + optional `callTurn` so inline cards
 * never collide across subagents or historical turns.
 */
export function matchCallApprovals(approvals, { sessionId = null, botId = null, callId = null, turn = undefined } = {}) {
  if (!Array.isArray(approvals) || approvals.length === 0 || !callId || !sessionId) return EMPTY_APPROVALS
  return approvals.filter((entry) => {
    if (!entry || entry.answerable === false || entry.roomId || entry.taskId) return false
    if (entry.callId !== callId) return false
    if (entry.sessionId !== sessionId) return false
    const belongs = botId ? entry.botId === botId : !entry.botId
    if (!belongs) return false
    if (typeof entry.callTurn === 'number' && typeof turn === 'number' && entry.callTurn !== turn) return false
    return true
  })
}

/**
 * Checks whether an approval is drawn inline in any of the given session IDs
 * (current session and Bot parts). Used by DynamicIsland to avoid double-rendering
 * an approval already shown in the active chat transcript.
 */
export function isApprovalDrawnInAny(cardsState, sessionIds, entry) {
  if (!cardsState || !entry || !Array.isArray(sessionIds)) return false
  for (const sid of sessionIds) {
    if (sid && isApprovalDrawnInSession(cardsState, sid, entry)) return true
  }
  return false
}

/**
 * Returns the Bot ID used for display placement of an approval entry. Approvals stay
 * strictly scoped to the executing `entry.botId` (never redirected to `rootBotId`).
 */
export function approvalDisplayBotId(entry) {
  return nonEmptyString(entry?.botId) || undefined
}

/**
 * Checks whether an approval carries external-session origin metadata.
 */
export function isExternalApproval(entry) {
  return Boolean(entry?.externalContext && typeof entry.externalContext === 'object')
}

/**
 * Checks whether an approval was raised directly by an entry Bot's root external
 * thread (not a delegated sub-Bot), so it belongs inside that thread view instead
 * of the Bot's main desktop DM.
 */
export function isRootExternalThreadApproval(entry) {
  return Boolean(
    entry?.externalContext
    && typeof entry.externalContext === 'object'
    && !entry.externalContext.isSubDelegation
    && nonEmptyString(entry.externalContext.threadId),
  )
}

const isAnswerableRootExternalApproval = entry => Boolean(
  entry
  && !entry.roomId
  && entry.answerable !== false
  && isRootExternalThreadApproval(entry),
)

/**
 * Selects pending tool approvals belonging to a specific root external thread of a Bot.
 */
export function externalThreadApprovalsOf(approvals, botId, threadId) {
  const targetThreadId = nonEmptyString(threadId)
  if (!Array.isArray(approvals) || approvals.length === 0 || !botId || !targetThreadId) return EMPTY_APPROVALS
  return approvals.filter(entry => isAnswerableRootExternalApproval(entry)
    && entry.botId === botId
    && nonEmptyString(entry.externalContext.threadId) === targetThreadId)
}

/**
 * Returns sorted, deduplicated root external-thread IDs with pending answerable
 * approvals for one Bot (excluding delegated sub-Bots and rooms).
 */
export function rootExternalApprovalThreadIdsOf(approvals, botId) {
  if (!Array.isArray(approvals) || approvals.length === 0 || !botId) return EMPTY_APPROVALS
  const ids = new Set()
  for (const entry of approvals) {
    if (isAnswerableRootExternalApproval(entry) && entry.botId === botId) {
      const tid = nonEmptyString(entry.externalContext.threadId)
      if (tid) ids.add(tid)
    }
  }
  return ids.size > 0 ? [...ids].sort() : EMPTY_APPROVALS
}

/**
 * Groups sorted, deduplicated root external-thread IDs with pending answerable
 * approvals by Bot ID for the requested Set of Bots, ordered by Bot ID.
 */
export function rootExternalApprovalThreadIdsByBot(approvals, botIds) {
  if (!Array.isArray(approvals) || approvals.length === 0 || !(botIds instanceof Set) || botIds.size === 0) {
    return EMPTY_APPROVALS
  }
  const byBot = new Map()
  for (const entry of approvals) {
    if (!isAnswerableRootExternalApproval(entry) || !botIds.has(entry.botId)) continue
    const tid = nonEmptyString(entry.externalContext.threadId)
    if (!tid) continue
    let set = byBot.get(entry.botId)
    if (!set) { set = new Set(); byBot.set(entry.botId, set) }
    set.add(tid)
  }
  if (byBot.size === 0) return EMPTY_APPROVALS
  return [...byBot.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([botId, set]) => [botId, [...set].sort()])
}

/**
 * Selects pending foreground DM or Classic Agent tool approvals (excludes group,
 * background-task, and root external-thread approvals). Delegated sub-Bot approvals
 * remain strictly attached to the executing sub-Bot's DM.
 */
export function foregroundApprovalsOf(approvals, botId, sessionId = null, subagentSessionId = null) {
  if (!Array.isArray(approvals) || approvals.length === 0) return EMPTY_APPROVALS
  if (botId) {
    return approvals.filter(entry => entry
      && approvalDisplayBotId(entry) === botId
      && !entry.taskId
      && !entry.roomId
      && !isRootExternalThreadApproval(entry)
      && entry.answerable !== false)
  }
  if (sessionId || subagentSessionId) {
    return approvals.filter(entry => entry
      && (
        (sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId))
        || (subagentSessionId && (entry.sessionId === subagentSessionId || entry.ownerSessionId === subagentSessionId))
      )
      && !entry.botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  return EMPTY_APPROVALS
}
