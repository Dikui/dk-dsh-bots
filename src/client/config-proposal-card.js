// In-chat config change approval card for `propose_bot_config`: renders a before -> after
// diff, risk note, Approve & Apply / Reject actions, loading/error states, and settled badge.
import { createElement as h, useId, useState } from 'react'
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

function SettledConfigProposal({ bot, targetBot, proposal, roster = null }) {
  const [open, setOpen] = useState(false)
  const approved = proposal.status === 'approved'
  const label = approved ? t('Config change approved') : t('Config change rejected')
  const badge = approved
    ? h('span', { className: 'bt-q-check bt-cfgp-check', title: t('Approved') }, h(CheckIcon), ' ', t('Approved'))
    : h('span', { className: 'bt-q-badge bt-cfgp-rejected' }, t('Rejected'))
  const displayBot = targetBot ?? bot
  const riskText = formatRiskNote(proposal)
  return h(DeepView, {
    settled: true,
    wide: true,
    className: 'bt-cfgp bt-cfgp-done',
    ariaLabel: `${label} · ${displayBot?.name ?? proposal.botId}`,
    dataAttrs: { 'data-status': proposal.status },
    icon: h('span', { className: 'bt-cfgp-who' }, h(BotMark, { bot: displayBot, size: 22 })),
    title: `${label} · ${displayBot?.name ?? proposal.botId}`,
    badge,
    expandable: true,
    open,
    onToggle: () => setOpen(!open),
    showBody: open,
  },
  proposal.externalContext ? h(ExternalOriginBadge, { externalContext: proposal.externalContext, botId: proposal.botId, roster, className: 'bt-cfgp-ext' }) : null,
  proposal.reason ? h('div', { className: 'bt-cfgp-reason' }, proposal.reason) : null,
  h(ChangeDiffList, { changes: proposal.changes }),
  riskText ? h('div', { className: 'bt-cfgp-risk', role: 'note' }, h(WarnIcon), h('span', null, riskText)) : null)
}

export function ConfigProposalCard({ sessionId, bot, proposal, roster, actions, inline = false, readOnly = false }) {
  const hold = useDockHold(sessionId, CARD_KIND, proposal.id, actions, inline)
  const noteId = useId()
  const targetBot = roster?.byId?.[proposal.botId] ?? bot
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
  if (proposal.status !== 'pending') {
    return h(SettledConfigProposal, { bot, targetBot, proposal, roster })
  }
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

export function ConfigProposalToolCell({ sessionId, callId, done, content, roster, actions, heldCards = NONE }) {
  const bot = roster?.byId?.[sessionId]
  if (!bot) return h(CellEmpty)
  const proposal = (roster?.configProposals?.[bot.id] ?? []).find(
    entry => entry.callId === callId && (entry.sessionId ?? sessionId) === sessionId,
  )
  if (proposal?.status === 'pending' && heldCards[heldCardKey(CARD_KIND, proposal.id)] > 0) return h(CellEmpty)
  if (proposal) {
    return h('div', { className: 'bt-q-inline' }, h(ConfigProposalCard, {
      key: JSON.stringify([sessionId, proposal.id, proposal.status]),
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
    if (!entry || seenIds.has(entry.id)) continue
    seenIds.add(entry.id)
    candidates.push(entry)
  }
  for (const list of Object.values(roster?.configProposals ?? {})) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!entry || seenIds.has(entry.id)) continue
      if (entry.externalContext?.rootBotId === bot.id) {
        seenIds.add(entry.id)
        candidates.push(entry)
      }
    }
  }
  const waiting = candidates.filter(entry => entry.status === 'pending' && !drawn(entry))
  if (waiting.length === 0) return null
  return waiting.map(proposal => h('div', { key: JSON.stringify([sessionId, proposal.id, proposal.status]), className: 'bt-q-inline' },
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
`
