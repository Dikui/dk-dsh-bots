// DSH plugin conversation-tail adapter.
//
// Assembles all DSH-visible request kinds via `defineRequestKinds` and renders them
// inside `IntoTranscript` (unmount-free persistent DOM portal host into `[data-bt-flow]`),
// so `conversation.input.dock` shrinks to 2 entries (`bot-tail`, `queue`)
// and `conversation.composer` never mounts business UI above the composer.
import { createElement as h, useLayoutEffect } from 'react'
import { ToolApprovalCard } from './approval-card.js'
import {
  approvalCardKey,
  foregroundApprovalsOf,
  interactionApprovalOf,
  interactionQuestionOf,
  isApprovalDrawnInSession,
} from './approval-match.js'
import { HandoffTail } from './handoff-card.js'
import { ModelChoiceTail } from './model-menu.js'
import { blockingQuestionId } from './question-draft.js'
import { QuestionCard, QuestionTail } from './questions.js'
import {
  TAIL_ORDER,
  defineRequestKinds,
  makeTailContext,
} from './request-registry.js'
import { SecretTail } from './secret-card.js'
import { ConfigProposalTail } from './config-proposal-card.js'
import { ExtensionRequestTail } from './extension-requests.js'
import { IntoTranscript, RequestTail } from './transcript-tail.js'
import { ViewTail } from './widget-cell.js'

/**
 * Renders DSH's blocking `pendingInteraction` (question or tool approval) directly in
 * the conversation tail, reading from `useSessionStatus` with `ctx.use.cards` available
 * so inline-drawn approvals never double-render (and fail open when `callId` is absent).
 */
export function InteractionTail({ ctx }) {
  const raw = ctx.use.sessionStatus(map => map?.get?.(ctx.sessionId)?.pendingInteraction)
    ?? ctx.pendingInteraction
  const apv = interactionApprovalOf(raw)
  const drawn = ctx.use.cards(state => (apv ? isApprovalDrawnInSession(state, ctx.sessionId, apv) : false))
  const botName = ctx.use.roster(r => (ctx.botId ? (r?.byId?.[ctx.botId]?.name ?? r?.byId?.[ctx.sessionId]?.name ?? '') : ''))
  const question = interactionQuestionOf(raw)
  if (question) {
    return h(QuestionCard, {
      key: raw?.key ?? blockingQuestionId(question),
      sessionId: ctx.sessionId,
      matched: question,
      actions: ctx.actions,
    })
  }
  if (apv && !drawn) {
    return h('div', { className: 'bt-q-inline' },
      h(ToolApprovalCard, {
        key: apv.key,
        approval: apv.approval,
        botName,
        onAnswer: apv.answer ?? undefined,
        actions: ctx.actions,
        readOnly: ctx.readOnly,
        shortcuts: true,
      }))
  }
  return null
}

export function DelegatedApprovalTail({ ctx }) {
  const approvals = ctx.use.work(w => w?.approvals)
  const raw = ctx.use.sessionStatus(map => map?.get?.(ctx.sessionId)?.pendingInteraction)
    ?? ctx.pendingInteraction
  const tailApv = interactionApprovalOf(raw)
  const roster = ctx.use.roster(r => r)
  const botName = ctx.botId ? (roster?.byId?.[ctx.botId]?.name ?? roster?.byId?.[ctx.sessionId]?.name ?? '') : ''
  const matched = ctx.botId
    ? foregroundApprovalsOf(approvals, ctx.botId, ctx.sessionId).filter((entry) => {
        if (!entry) return false
        if (tailApv?.id && entry.id === tailApv.id) return false
        if (!entry.sessionId || entry.sessionId === ctx.sessionId) return false
        return true
      })
    : []
  const noteKeysKey = [...new Set(matched.map(entry => approvalCardKey(entry.id)).filter(Boolean))].join('\0')
  useLayoutEffect(() => {
    if (!ctx.sessionId || !noteKeysKey || typeof ctx.actions?.noteCards !== 'function') return undefined
    const keys = noteKeysKey.split('\0').filter(Boolean)
    if (keys.length === 0) return undefined
    ctx.actions.noteCards(ctx.sessionId, keys, 1)
    return () => { ctx.actions.noteCards(ctx.sessionId, keys, -1) }
  }, [ctx.actions, ctx.sessionId, noteKeysKey])
  if (matched.length === 0) return null
  return matched.map(entry => h('div', { key: entry.id, className: 'bt-q-inline' },
    h(ToolApprovalCard, {
      approval: entry,
      botName,
      roster,
      actions: ctx.actions,
      readOnly: ctx.readOnly,
      shortcuts: !ctx.readOnly,
    })))
}

export const PLUGIN_REQUEST_KINDS = defineRequestKinds([
  {
    kind: 'model-choice',
    order: TAIL_ORDER.MODEL_CHOICE,
    scope: 'any',
    render: ctx => h(ModelChoiceTail, { ctx }),
  },
  {
    kind: 'interaction',
    order: TAIL_ORDER.INTERACTION,
    scope: 'any',
    render: ctx => h(InteractionTail, { ctx }),
  },
  {
    kind: 'ask_user',
    order: TAIL_ORDER.ASK_USER,
    scope: 'any',
    render: ctx => h(QuestionTail, { ctx }),
  },
  {
    kind: 'show_view',
    order: TAIL_ORDER.SHOW_VIEW,
    scope: 'dm',
    render: ctx => h(ViewTail, { ctx }),
  },
  {
    kind: 'request_secret',
    order: TAIL_ORDER.REQUEST_SECRET,
    scope: 'dm',
    render: ctx => h(SecretTail, { ctx }),
  },
  {
    kind: 'propose_bot_config',
    order: TAIL_ORDER.CONFIG_PROPOSAL,
    scope: 'dm',
    render: ctx => h(ConfigProposalTail, { ctx }),
  },
  {
    kind: 'extension-request',
    order: TAIL_ORDER.EXTENSION_REQUEST,
    scope: 'any',
    render: ctx => h(ExtensionRequestTail, { ctx }),
  },
  {
    kind: 'browser_handoff',
    order: TAIL_ORDER.BROWSER_HANDOFF,
    scope: 'dm',
    render: ctx => h(HandoffTail, { ctx }),
  },
  {
    kind: 'delegated-approval',
    order: TAIL_ORDER.APPROVAL,
    scope: 'dm',
    render: ctx => h(DelegatedApprovalTail, { ctx }),
  },
])

const DSH_COLUMN_SELECTORS = Object.freeze({
  center: '[data-bt-center], [data-conversation-content], [class*="_centerCol"], .dshDesktopConversationSurface',
  flow: '[data-bt-flow], [data-chat-flow]',
  seat: '[data-composer-seat]',
})

export function PluginTail({
  sessionId,
  actions,
  useRoster,
  useCards,
  useHeldCards,
  useComputer,
  useBrowserHolds,
  useBrowserTabs,
  useBrowserPages,
  useWork,
  useUi,
  useSessionStatus,
  useSessions,
  pendingInteraction = null,
}) {
  const isRoom = useRoster?.(value => value.roomsById?.[sessionId] !== undefined) === true
  const readOnly = useRoster?.(value => Boolean(value.readOnly)) === true
  const botId = useRoster?.(value => value.byId?.[sessionId]?.id)
  const ctx = makeTailContext({
    sessionId,
    botId,
    isRoom,
    readOnly,
    actions,
    pendingInteraction,
    hooks: {
      useRoster,
      useCards,
      useHeldCards,
      useComputer,
      useBrowserHolds,
      useBrowserTabs,
      useBrowserPages,
      useWork,
      useUi,
      useSessionStatus,
      useSessions,
    },
  })
  return h(IntoTranscript, { key: sessionId, blank: true, selectors: DSH_COLUMN_SELECTORS },
    h(RequestTail, { ctx, entries: PLUGIN_REQUEST_KINDS }))
}
