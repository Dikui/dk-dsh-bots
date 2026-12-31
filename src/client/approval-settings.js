import { createElement as h } from 'react'
import { t } from './i18n.js'

const LABELS = { allow: 'Approved once', reject: 'Rejected', manual: 'Manual review', cancelled: 'Cancelled' }
const REASON_LABELS = {
  'chief-inherited-allow': 'Inherited allow',
  'chief-direct-provision': 'Chief provisioned',
  'chief-dm-approved': 'Chief approved',
  'hard-denied': 'Hard denied',
}
export const reviewBadgeLabel = (entry) => {
  const code = entry?.reasonCode
  if (typeof code === 'string' && Object.hasOwn(REASON_LABELS, code)) return t(REASON_LABELS[code])
  if (typeof code === 'string' && code.startsWith('red-line-')) return t('Red line manual')
  return t(LABELS[entry?.outcome] ?? 'Manual review')
}
export const reviewsFor = (entries, id, group) => (entries ?? []).filter(entry => group ? entry.roomId === id : entry.botId === id && !entry.roomId).slice(-20).reverse()

export function ApprovalSettings({ target, group = false, roster, Card }) {
  const entries = reviewsFor(roster.approvalReviews, target.id, group)
  return h(Card, { title: t('Approvals') },
    h('details', { className: 'bt-set-row bt-bs-stack', open: true, style: { alignItems: 'stretch', textAlign: 'left' } },
      h('summary', { style: { textAlign: 'left' } }, t('Recent approval reviews')),
      entries.length === 0
        ? h('span', { className: 'bt-set-hint', style: { textAlign: 'left' } }, t('No approval reviews yet.'))
        : entries.map(entry => h('div', { key: entry.id, className: 'bt-set-row bt-bs-stack', 'data-reason-code': entry.reasonCode ?? undefined, style: { minWidth: 0, alignItems: 'flex-start', textAlign: 'left', overflowWrap: 'anywhere' } },
          h('span', { className: 'bt-bs-label', style: { overflowWrap: 'anywhere' } }, entry.tool, ' · ', reviewBadgeLabel(entry)),
          entry.reason ? h('span', { className: 'bt-set-hint', style: { overflowWrap: 'anywhere' } }, entry.reason) : null,
          h('span', { className: 'bt-set-hint', style: { overflowWrap: 'anywhere' } }, new Date(entry.at).toLocaleString(), entry.model ? ' · ' + entry.model : '')))))
}
