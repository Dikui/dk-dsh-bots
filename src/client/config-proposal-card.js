// In-chat config change approval card for `propose_bot_config`: renders a before -> after
// diff, risk note, Approve & Apply / Reject actions, loading/error states, and settled badge.
import { createElement as h, useEffect, useId, useState } from 'react'
import { ExternalOriginBadge, externalOriginInfo } from './approval-card.js'
import { CheckIcon, LockIcon, WarnIcon } from './icons.js'
import { BotMark } from './mark.js'
import { contentText, currentPart } from './text.js'
import { t } from './i18n.js'
import { useDockHold } from './card-hold.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, useCardAction } from './ui/deep-view-blocks.js'

const NONE = {}
const CARD_KIND = 'config-proposal'

const RISK_NOTE_KEYS = [
  'Grants broader sandbox or automatic approval access. Review carefully before approving.',
  'Changes approval and sandbox restrictions for this Bot.',
  'Changes the Bot\'s primary working folder and filesystem scope.',
  'Changes additional folders this Bot is allowed to edit without escalation prompts.',
  'Updates DSH tool, skill, and plugin access (inherits non-conflicting DSH tools).',
  'Updates DSH tool, skill, and plugin access restrictions.',
  'Updates shared team capabilities (including local stdio MCP approval and tool grants).',
  'Grants or updates access to saved secrets (values are never shown to the Bot).',
  'Revokes access to saved secrets for this Bot.',
]

export function formatRiskNote(proposal) {
  if (Array.isArray(proposal?.riskKeys) && proposal.riskKeys.length > 0) {
    return proposal.riskKeys.map(key => t(key)).join(' ')
  }
  const raw = typeof proposal?.riskNote === 'string' ? proposal.riskNote : ''
  if (!raw) return ''
  let remaining = raw
  const translated = []
  while (remaining.length > 0) {
    const match = RISK_NOTE_KEYS.find(key => remaining.startsWith(key))
    if (!match) return raw
    translated.push(t(match))
    remaining = remaining.slice(match.length).trimStart()
  }
  return translated.join(' ')
}

function changeLabel(key) {
  switch (key) {
    case 'permission': return t('Permission')
    case 'workDir': return t('Working folder')
    case 'extraDirs': return t('Extra folders')
    case 'dshAccess': return t('DSH access')
    case 'secrets': return t('Secrets')
    default: return String(key ?? '')
  }
}

export function formatConfigValue(key, value) {
  if (key === 'permission') return value == null || value === '' ? t('Default') : String(value)
  if (key === 'workDir') return !value ? t('Team workspace') : String(value)
  if (key === 'extraDirs') return !Array.isArray(value) || value.length === 0 ? t('Default') : value.join(', ')
  if (key === 'dshAccess') {
    if (value === null || value === undefined) return t('Reset to defaults')
    if (typeof value !== 'object') return String(value)
    const parts = [value.mode === 'restrict' ? t('restrict') : t('inherit')]
    if (value.skills === false) parts.push(t('skills: off'))
    if (Array.isArray(value.deny) && value.deny.length > 0) parts.push(`${t('deny')}: ${value.deny.join(', ')}`)
    if (Array.isArray(value.selected)) {
      parts.push(`${t('selected')}: ${value.selected.length > 0 ? value.selected.join(', ') : t('none')}`)
    } else if (Array.isArray(value.allow) && value.allow.length > 0) {
      parts.push(`${t('allow')}: ${value.allow.join(', ')}`)
    }
    return parts.join(' · ')
  }
  if (key === 'secrets') {
    if (!value || typeof value !== 'object') return t('Default')
    const entries = Object.entries(value)
    if (entries.length === 0) return t('Default')
    return entries.map(([name, state]) => `${name}: ${state === 'allowed' ? t('Allowed') : t('Denied')}`).join(', ')
  }
  return value == null ? t('Default') : JSON.stringify(value)
}

function ChangeDiffList({ changes }) {
  const items = Array.isArray(changes) ? changes : []
  if (items.length === 0) return null
  return h('div', { className: 'bt-cfgp-diff' },
    items.map(entry => h('div', { key: entry.key, className: 'bt-cfgp-row', 'data-field': entry.key },
      h('div', { className: 'bt-cfgp-field' }, changeLabel(entry.key)),
      h('div', { className: 'bt-cfgp-values' },
        h('span', { className: 'bt-cfgp-before' }, formatConfigValue(entry.key, entry.before)),
        h('span', { className: 'bt-cfgp-arrow', 'aria-hidden': true }, '→'),
        h('span', { className: 'bt-cfgp-after' }, formatConfigValue(entry.key, entry.after)),
      ))))
}

const ACCESS_ITEM_STATE_LABEL = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
  revoked: 'Revoked',
}

function accessItemStateLabel(state) {
  return t(ACCESS_ITEM_STATE_LABEL[state] ?? String(state ?? ''))
}

/** Draft selected item ids for an access card: every still-pending, approvable item starts checked. */
function defaultItemSelection(proposal) {
  const selected = {}
  for (const item of Array.isArray(proposal?.accessItems) ? proposal.accessItems : []) {
    if (!item || typeof item.id !== 'string') continue
    selected[item.id] = item.state === 'pending' && item.sourceUnavailable !== true
  }
  return selected
}

function AccessItemList({ proposal, selected, onToggle, readOnly = false, busy = false }) {
  const items = Array.isArray(proposal?.accessItems) ? proposal.accessItems : []
  if (items.length === 0) return null
  const active = isProposalActive(proposal)
  return h('ul', { className: 'bt-cfgp-items', 'data-access-items': '' },
    items.map(item => {
      const state = item.state ?? 'pending'
      const pending = state === 'pending' && active
      const unavailable = item.sourceUnavailable === true
      const checked = pending && selected?.[item.id] === true && !unavailable
      const canToggle = pending && !unavailable && !readOnly && !busy && typeof onToggle === 'function'
      return h('li', {
        key: item.id,
        className: 'bt-cfgp-item',
        'data-access-item': item.id,
        'data-item-state': state,
        'data-source-unavailable': unavailable ? 'true' : undefined,
      },
      pending
        ? h('input', {
          type: 'checkbox',
          className: 'bt-cfgp-item-check',
          checked,
          disabled: !canToggle,
          'aria-label': t('Approve {name}', { name: item.label || item.capability || item.id }),
          onChange: event => onToggle?.(item.id, event.target.checked),
        })
        : null,
      h('div', { className: 'bt-cfgp-item-copy' },
        h('div', { className: 'bt-cfgp-item-title' },
          h('span', { className: 'bt-cfgp-item-label' }, item.label || item.capability || item.id),
          item.kind ? h('span', { className: 'bt-tag bt-cfgp-item-kind' }, accessItemKindLabel(item.kind)) : null,
          !pending ? h('span', { className: 'bt-tag bt-cfgp-item-state', 'data-state': state }, accessItemStateLabel(state)) : null),
        h('div', { className: 'bt-cfgp-item-meta' },
          h('code', { className: 'bt-cfgp-item-cap' }, item.capability || item.id),
          item.source ? h('span', { className: 'bt-cfgp-item-scope' }, item.source) : null,
          item.scope ? h('span', { className: 'bt-cfgp-item-scope' }, item.scope) : null),
        unavailable && pending
          ? h('div', { className: 'bt-cfgp-item-note', role: 'note' }, t('This source cannot be verified right now, so it cannot be approved.'))
          : null))
    }))
}

function accessItemKindLabel(kind) {
  if (kind === 'tool') return t('Tool')
  if (kind === 'skill') return t('Skill')
  if (kind === 'mcp') return t('MCP')
  if (kind === 'shared-mcp') return t('Shared MCP')
  if (kind === 'shared-skill') return t('Shared skill')
  if (kind === 'shared-pack') return t('Shared pack')
  if (kind === 'shared-save') return t('Save capability')
  return String(kind)
}

function countPending(items) {
  return (Array.isArray(items) ? items : []).filter(item => item && item.state === 'pending').length
}

function isProposalActive(proposal) {
  if (!proposal) return false
  if (proposal.status === 'pending') return true
  return proposal.kind === 'access' && proposal.status === 'partially_approved' && countPending(proposal.accessItems) > 0
}

function isLegacyDshProposal(proposal) {
  return proposal?.kind === 'legacy'
    && Array.isArray(proposal.changes)
    && proposal.changes.some(change => change?.key === 'dshAccess')
}

function SettledConfigProposal({ bot, targetBot, proposal, roster = null, actions, readOnly = false }) {
  const [open, setOpen] = useState(false)
  const approved = proposal.status === 'approved'
  const access = proposal.kind === 'access'
  const partially = proposal.status === 'partially_approved'
  const cancelled = proposal.status === 'cancelled'
  const expired = proposal.status === 'expired'
  const settledLabel = approved ? t('Config change approved')
    : partially ? t('Some permissions approved')
      : cancelled ? t('Request cancelled')
        : expired ? t('Request expired')
          : t('Config change rejected')
  const label = settledLabel
  const badge = approved
    ? h('span', { className: 'bt-q-check bt-cfgp-check', title: t('Approved') }, h(CheckIcon), ' ', t('Approved'))
    : partially
      ? h('span', { className: 'bt-q-badge bt-cfgp-partial' }, t('Partially approved'))
      : cancelled
        ? h('span', { className: 'bt-q-badge bt-cfgp-rejected' }, t('Cancelled'))
        : h('span', { className: 'bt-q-badge bt-cfgp-rejected' }, expired ? t('Expired') : t('Rejected'))
  const displayBot = targetBot ?? bot
  const riskText = formatRiskNote(proposal)
  const canReopen = access && proposal.canReopen === true && !readOnly && typeof actions?.configProposalReopen === 'function'
  const [reopenBusy, setReopenBusy] = useState(false)
  const [reopenError, setReopenError] = useState('')
  const [reopenNote, setReopenNote] = useState('')
  const reopen = async () => {
    if (reopenBusy || !canReopen) return
    setReopenBusy(true)
    setReopenError('')
    setReopenNote('')
    try {
      const result = await actions.configProposalReopen(proposal.id, proposal.version)
      if (result === false) throw new Error(t('The request could not be reopened.'))
      if (result && typeof result === 'object' && result.reopened === false) {
        setReopenNote(t('Nothing is left to ask for again.'))
        setOpen(true)
      }
    } catch (failure) {
      setReopenError(failure?.message || String(failure))
      setOpen(true)
    } finally {
      setReopenBusy(false)
    }
  }
  return h(DeepView, {
    settled: true,
    wide: true,
    className: 'bt-cfgp bt-cfgp-done',
    ariaLabel: `${label} · ${displayBot?.name ?? proposal.botId}`,
    dataAttrs: { 'data-status': proposal.status, 'data-proposal-kind': proposal.kind ?? 'legacy' },
    icon: h('span', { className: 'bt-cfgp-who' }, h(BotMark, { bot: displayBot, size: 22 })),
    title: `${label} · ${displayBot?.name ?? proposal.botId}`,
    badge,
    expandable: true,
    open,
    onToggle: () => setOpen(!open),
    showBody: open,
    headerAction: canReopen && !open ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: reopenBusy, 'data-proposal-reopen': proposal.id,
      onClick: (event) => { event?.stopPropagation?.(); void reopen() },
    }, reopenBusy ? t('Reopening…') : t('Request again')) : null,
  },
  proposal.externalContext ? h(ExternalOriginBadge, { externalContext: proposal.externalContext, botId: proposal.botId, roster, className: 'bt-cfgp-ext' }) : null,
  proposal.reason ? h('div', { className: 'bt-cfgp-reason' }, proposal.reason) : null,
  access ? h(AccessItemList, { proposal, readOnly: true }) : h(ChangeDiffList, { changes: proposal.changes }),
  riskText ? h('div', { className: 'bt-cfgp-risk', role: 'note' }, h(WarnIcon), h('span', null, riskText)) : null,
  canReopen || reopenError || reopenNote
    ? h('div', { className: 'bt-cfgp-reopen' },
      reopenNote ? h('div', { className: 'bt-cfgp-note', role: 'status' }, reopenNote) : null,
      h(DeepViewActions, {
        className: 'bt-cfgp-foot',
        actions: canReopen ? [{
          key: 'reopen',
          label: reopenBusy ? t('Reopening…') : t('Request again'),
          variant: 'secondary',
          busy: reopenBusy,
          disabled: reopenBusy,
          onClick: () => { void reopen() },
        }] : [],
      }),
      reopenError ? h('div', { className: 'bt-cfgp-error', role: 'alert' }, reopenError) : null)
    : null)
}

/*
 * Permission-v1 access card (`kind: 'access'`): one merged card per Bot and source scope.
 * Each pending item can be decided on its own; approving sends only the selected item ids
 * with the card `version` so a concurrent or stale decision cannot overwrite a newer one.
 */
function AccessProposalCard({ bot, targetBot, proposal, roster, actions, readOnly = false, hold, noteId }) {
  const items = Array.isArray(proposal.accessItems) ? proposal.accessItems : []
  const [selected, setSelected] = useState(() => defaultItemSelection(proposal))
  useEffect(() => {
    setSelected(defaultItemSelection(proposal))
  }, [proposal.id, proposal.version])
  const { busy, error, run } = useCardAction(
    (approve, ids) => {
      hold()
      return actions.configProposalAnswer(proposal.id, approve, { version: proposal.version, ...(ids ? { items: ids } : {}) })
    },
    { readOnly, formatError: raw => String(raw ?? '') },
  )
  const toggle = (id, on) => setSelected(previous => ({ ...previous, [id]: on }))
  const chosen = items.filter(item => item.state === 'pending' && item.sourceUnavailable !== true && selected[item.id] === true).map(item => item.id)
  const canSend = !readOnly && !busy
  // Unchecking marks the items the user does NOT want: the reject action sends those
  // explicitly unchecked pending items. With none unchecked it rejects the whole card.
  const unselected = items.filter(item => item.state === 'pending' && item.sourceUnavailable !== true && selected[item.id] === false).map(item => item.id)
  const rejectIds = unselected.length > 0 ? unselected : undefined
  return h(DeepView, {
    as: 'div',
    wide: true,
    className: 'bt-cfgp bt-cfgp-access',
    ariaDescribedBy: noteId,
    dataAttrs: { 'data-status': proposal.status, 'data-proposal-kind': 'access' },
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    icon: h('span', { className: 'bt-cfgp-who' }, h(BotMark, { bot: targetBot, size: 28 }), h('span', { className: 'bt-cfgp-lock' }, h(LockIcon))),
    title: t('Permissions requested for {name}', { name: targetBot?.name ?? proposal.botId }),
    detail: proposal.reason || null,
    busy,
    error,
    footer: h(DeepViewActions, {
      className: 'bt-cfgp-foot',
      actions: [
        {
          key: 'reject',
          label: rejectIds ? t('Reject {count}', { count: rejectIds.length }) : t('Reject all'),
          variant: 'secondary',
          disabled: !canSend,
          onClick: () => { void run(false, rejectIds) },
        },
        {
          key: 'approve',
          label: chosen.length > 0 ? t('Approve {count}', { count: chosen.length }) : t('Approve selected'),
          icon: h(CheckIcon),
          variant: 'primary',
          disabled: !canSend || chosen.length === 0,
          busy,
          onClick: () => { void run(true, chosen) },
        },
      ],
    }),
  },
  proposal.externalContext ? h(ExternalOriginBadge, { externalContext: proposal.externalContext, botId: proposal.botId, roster, className: 'bt-cfgp-ext' }) : null,
  h('div', { className: 'bt-cfgp-reason', id: noteId }, t('Choose what to approve. Approved items stay active until you revoke them; rejected items are not asked again automatically.')),
  h(AccessItemList, { proposal, selected, onToggle: toggle, readOnly, busy }))
}

function LegacyProposalCard({ bot, targetBot, proposal, roster, actions, readOnly = false, hold, noteId }) {
  const { busy, error, run } = useCardAction(
    approve => {
      hold?.()
      return actions.configProposalAnswer(proposal.id, approve)
    },
    { readOnly, formatError: raw => String(raw ?? '') },
  )
  const riskText = formatRiskNote(proposal)
  return h(DeepView, {
    as: 'div',
    wide: true,
    className: 'bt-cfgp bt-cfgp-legacy',
    ariaDescribedBy: riskText ? noteId : undefined,
    dataAttrs: { 'data-status': proposal.status, 'data-proposal-kind': 'legacy' },
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    icon: h('span', { className: 'bt-cfgp-who' }, h(BotMark, { bot: targetBot, size: 28 }), h('span', { className: 'bt-cfgp-lock' }, h(LockIcon))),
    title: t('Config change requested for {name}', { name: targetBot?.name ?? proposal.botId }),
    detail: proposal.reason || null,
    busy,
    error,
    footer: h(DeepViewActions, {
      className: 'bt-cfgp-foot',
      actions: [
        { key: 'reject', label: t('Reject'), variant: 'secondary', disabled: readOnly || busy, onClick: () => { void run(false) } },
        { key: 'approve', label: t('Approve & Apply'), variant: 'primary', disabled: true, title: t('This card cannot be approved') },
      ],
    }),
  },
  proposal.externalContext ? h(ExternalOriginBadge, { externalContext: proposal.externalContext, botId: proposal.botId, roster, className: 'bt-cfgp-ext' }) : null,
  h(ChangeDiffList, { changes: proposal.changes }),
  h('div', { className: 'bt-cfgp-legacy-note', role: 'note' }, h(WarnIcon), h('span', null, t('This older card changes the whole permission configuration and cannot be approved. The Bot needs to request each specific permission instead.'))),
  riskText ? h('div', { className: 'bt-cfgp-risk', id: noteId, role: 'note' }, h(WarnIcon), h('span', null, riskText)) : null)
}

function StandardConfigProposalCard({ bot, targetBot, proposal, roster, actions, readOnly = false, hold, noteId }) {
  const extOrigin = externalOriginInfo(proposal.externalContext, { botId: proposal.botId, roster })
  const targetName = extOrigin?.isSubDelegation && extOrigin.subBotName
    ? extOrigin.subBotName
    : (targetBot?.name ?? proposal.botId)
  const { busy, error, run } = useCardAction(
    approve => {
      hold()
      return actions.configProposalAnswer(proposal.id, approve)
    },
    { readOnly, formatError: raw => String(raw ?? '') },
  )
  const decide = approve => {
    if (busy || readOnly) return
    void run(approve)
  }
  const riskText = formatRiskNote(proposal)
  return h(DeepView, {
    as: 'div',
    wide: true,
    className: 'bt-cfgp',
    ariaDescribedBy: riskText ? noteId : undefined,
    dataAttrs: { 'data-status': proposal.status },
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    icon: h('span', { className: 'bt-cfgp-who' }, h(BotMark, { bot: targetBot, size: 28 }), h('span', { className: 'bt-cfgp-lock' }, h(LockIcon))),
    title: t('Config change requested for {name}', { name: targetName }),
    detail: proposal.reason || null,
    busy,
    error,
    footer: h(DeepViewActions, {
      className: 'bt-cfgp-foot',
      actions: [
        {
          key: 'reject',
          label: t('Reject'),
          variant: 'secondary',
          disabled: readOnly || busy,
          onClick: () => decide(false),
        },
        {
          key: 'approve',
          label: busy ? t('Applying…') : t('Approve & Apply'),
          icon: h(CheckIcon),
          variant: 'primary',
          disabled: readOnly || busy,
          busy,
          onClick: () => decide(true),
        },
      ],
    }),
  },
  proposal.externalContext ? h(ExternalOriginBadge, { externalContext: proposal.externalContext, botId: proposal.botId, roster, className: 'bt-cfgp-ext' }) : null,
  h(ChangeDiffList, { changes: proposal.changes }),
  riskText
    ? h('div', { className: 'bt-cfgp-risk', id: noteId, role: 'note' }, h(WarnIcon), h('span', null, riskText))
    : null)
}

export function ConfigProposalCard({ sessionId, bot, proposal, roster, actions, inline = false, readOnly = false }) {
  const hold = useDockHold(sessionId, CARD_KIND, proposal.id, actions, inline)
  const noteId = useId()
  const targetBot = roster?.byId?.[proposal.botId] ?? bot
  if (proposal.kind === 'access') {
    if (!isProposalActive(proposal)) return h(SettledConfigProposal, { bot, targetBot, proposal, roster, actions, readOnly })
    return h(AccessProposalCard, { bot, targetBot, proposal, roster, actions, readOnly, hold, noteId })
  }
  if (isLegacyDshProposal(proposal)) {
    if (proposal.status !== 'pending') return h(SettledConfigProposal, { bot, targetBot, proposal, roster, actions, readOnly })
    return h(LegacyProposalCard, { bot, targetBot, proposal, roster, actions, readOnly, hold, noteId })
  }
  if (proposal.status !== 'pending') {
    return h(SettledConfigProposal, { bot, targetBot, proposal, roster, actions, readOnly })
  }
  return h(StandardConfigProposalCard, { bot, targetBot, proposal, roster, actions, readOnly, hold, noteId })
}

export function ConfigProposalToolCell({ sessionId, callId, done, content, roster, actions, heldCards = NONE }) {
  const bot = roster?.byId?.[sessionId]
  if (!bot) return h(CellEmpty)
  const proposal = (roster?.configProposals?.[bot.id] ?? []).find(
    entry => entry.callId === callId && (entry.sessionId ?? sessionId) === sessionId,
  )
  if (isProposalActive(proposal) && heldCards[heldCardKey(CARD_KIND, proposal.id)] > 0) return h(CellEmpty)
  if (proposal) {
    return h('div', { className: 'bt-q-inline' }, h(ConfigProposalCard, {
      key: JSON.stringify([sessionId, proposal.id, proposal.status, proposal.version]),
      sessionId,
      bot,
      proposal,
      roster,
      actions,
      inline: true,
      readOnly: Boolean(roster?.readOnly),
    }))
  }
  if (done && contentText(content).startsWith('No card can be shown now')) {
    return h('div', { className: 'bt-event' },
      h('span', { className: 'bt-cfgp-event' }, h(LockIcon), t('{bot} could not propose config changes: this window can only view the team', { bot: bot.name })))
  }
  return h(CellEmpty)
}

export function isRootExternalThreadProposal(entry) {
  return Boolean(
    entry?.externalContext
    && typeof entry.externalContext === 'object'
    && !entry.externalContext.isSubDelegation
    && typeof entry.externalContext.threadId === 'string'
    && entry.externalContext.threadId.trim() !== '',
  )
}

export function externalThreadConfigProposalsOf(roster, botId, threadId) {
  if (!roster || !botId || !threadId) return []
  return (roster.configProposals?.[botId] ?? []).filter(entry => entry
    && isProposalActive(entry)
    && isRootExternalThreadProposal(entry)
    && entry.externalContext.threadId === threadId)
}

export function ConfigProposalTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const shown = use.cards(state => state[sessionId]) ?? NONE
  const held = use.heldCards(state => state[sessionId]) ?? NONE
  const bot = roster?.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => entry.callId && entry.sessionId === sessionId && shown[entry.callId] > 0 && !(held[heldCardKey(CARD_KIND, entry.id)] > 0)
  const seenIds = new Set()
  const candidates = []
  for (const entry of roster?.configProposals?.[bot.id] ?? []) {
    if (!entry || seenIds.has(entry.id) || isRootExternalThreadProposal(entry)) continue
    seenIds.add(entry.id)
    candidates.push(entry)
  }
  const waiting = candidates.filter(entry => isProposalActive(entry) && !drawn(entry))
  if (waiting.length === 0) return null
  return waiting.map(proposal => h('div', { key: JSON.stringify([sessionId, proposal.id, proposal.status, proposal.version]), className: 'bt-q-inline' },
    h(ConfigProposalCard, {
      sessionId,
      bot,
      proposal,
      roster,
      actions,
      readOnly: Boolean(roster?.readOnly),
    })))
}

export const CONFIG_PROPOSAL_CSS = `
.bt-cfgp-who{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none}
.bt-cfgp-lock{position:absolute;right:-3px;bottom:-2px;width:14px;height:14px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-card);border:.5px solid var(--bt-line-2);color:var(--bt-ink-2)}
.bt-cfgp-lock svg{width:9px;height:9px}
.bt-cfgp-diff{display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-top:.5px solid var(--bt-line)}
.bt-cfgp-row{display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:17px}
.bt-cfgp-field{font-weight:600;color:var(--bt-ink-2)}
.bt-cfgp-values{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;font-family:var(--bt-mono);font-size:11.5px;overflow-wrap:anywhere}
.bt-cfgp-before{color:var(--bt-ink-3);text-decoration:line-through}
.bt-cfgp-arrow{color:var(--bt-ink-3)}
.bt-cfgp-after{color:var(--bt-ink);font-weight:500}
.bt-cfgp-risk{display:flex;align-items:flex-start;gap:7px;margin:0 14px 10px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-star) 12%,transparent);color:var(--bt-warn);font-size:12px;line-height:17px}
.bt-cfgp-risk svg{flex:none;width:14px;height:14px;margin-top:1px}
.bt-cfgp-reason{padding:8px 14px 0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-cfgp-check{display:inline-flex;align-items:center;gap:4px;color:var(--bt-green);font-size:12px;font-weight:500}
.bt-cfgp-rejected{color:var(--bt-ink-2)}
.bt-cfgp-event{display:inline-flex;align-items:center;gap:5px}
.bt-cfgp-foot .bt-q-btn,.bt-cfgp-foot .bt-q-submit{white-space:nowrap}
.bt-cfgp-ext{margin:8px 14px 0}
.bt-cfgp-items{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.bt-cfgp-item{display:flex;align-items:flex-start;gap:10px;padding:8px 14px;border-top:.5px solid var(--bt-line)}
.bt-cfgp-item-check{flex:none;margin-top:3px;accent-color:var(--bt-accent);width:16px;height:16px;cursor:pointer}
.bt-cfgp-item-check:disabled{cursor:default;opacity:.5}
.bt-cfgp-item-copy{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:2px}
.bt-cfgp-item-title{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.bt-cfgp-item-label{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-cfgp-item-kind,.bt-cfgp-item-state{white-space:nowrap}
.bt-cfgp-item-state[data-state="rejected"],.bt-cfgp-item-state[data-state="revoked"]{color:var(--bt-danger)}
.bt-cfgp-item-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11.5px;line-height:16px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-cfgp-item-cap{font-family:var(--bt-mono);font-size:11px;overflow-wrap:anywhere;max-width:100%}
.bt-cfgp-item-scope{overflow-wrap:anywhere}
.bt-cfgp-item-note{font-size:11.5px;line-height:16px;color:var(--bt-warn)}
.bt-cfgp-legacy-note{display:flex;align-items:flex-start;gap:7px;margin:0 14px 10px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger);font-size:12px;line-height:17px}
.bt-cfgp-legacy-note svg{flex:none;width:14px;height:14px;margin-top:1px}
.bt-cfgp-reopen{display:flex;flex-direction:column;gap:6px}
.bt-cfgp-note{padding:8px 14px 0;font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-cfgp-reopen .bt-cfgp-foot{display:flex;justify-content:flex-end;gap:8px;padding:8px 14px 10px}
.bt-cfgp-error{padding:8px 14px 0;font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere}
`
