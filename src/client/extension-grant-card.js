// Extension grant review card and Dynamic Island pod for pending/changed local Skill & MCP snapshots.
import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { CheckIcon } from './icons.js'
import { unwrapDescribe } from './capability-catalog-model.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions } from './ui/deep-view-blocks.js'
import { IslandPanel, IslandPod } from './ui/island.js'

const NONE = Object.freeze([])
const DIGEST_RE = /^[0-9a-f]{64}$/

export function actionableExtensionGrantsOf(roster, botId) {
  if (!botId) return NONE
  const pending = roster?.extensionGrants?.[botId]?.pending
  if (!Array.isArray(pending) || pending.length === 0) return NONE
  const actionable = pending.filter(entry =>
    entry
    && !entry.missing
    && typeof entry.digest === 'string'
    && DIGEST_RE.test(entry.digest))
  return actionable.length > 0 ? actionable : NONE
}

export function extensionGrantCapabilityCount(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  return Math.max(1, new Set(entries.map(entry => entry?.capability || entry?.key).filter(Boolean)).size)
}

function extKindLabel(kind) {
  return kind === 'mcp-tool' ? t('Tool') : kind === 'skill' ? t('Skill') : String(kind ?? '')
}

export function ExtensionGrantReviewCard({ bot, entries, actions, readOnly = false, onOpenCapabilities = null }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const actionable = (Array.isArray(entries) ? entries : NONE).filter(entry =>
    entry
    && !entry.missing
    && typeof entry.digest === 'string'
    && DIGEST_RE.test(entry.digest))
  if (!bot || actionable.length === 0) return null

  const capCount = extensionGrantCapabilityCount(actionable)
  const anyChanged = actionable.some(entry => entry.changed === true)
  const title = anyChanged
    ? t('{count} capabilities changed and need re-approval', { count: capCount })
    : t('{count} capabilities need approval', { count: capCount })
  const detail = anyChanged
    ? t('Source changed; re-approve to keep using it.')
    : t('Needs approval before this Bot can use it.')
  const primaryLabel = actionable.length > 1
    ? (anyChanged ? t('Re-approve all') : t('Approve all'))
    : (anyChanged ? t('Re-approve') : t('Approve'))
  const canDecide = typeof actions?.approveExtensionGrants === 'function' || typeof actions?.decideExtensionGrant === 'function'

  const handleApprove = async () => {
    if (busy || readOnly || !canDecide || !bot?.id || actionable.length === 0) return
    setBusy(true)
    setError('')
    try {
      let lastResult = null
      if (typeof actions?.approveExtensionGrants === 'function') {
        lastResult = unwrapDescribe(await actions.approveExtensionGrants(bot.id, actionable))
      } else {
        for (const entry of actionable) {
          lastResult = unwrapDescribe(await actions.decideExtensionGrant(bot.id, entry, true))
        }
      }
      if (lastResult?.botId === bot.id && lastResult?.summary) {
        const approvedKeys = new Set((lastResult.summary.members ?? []).map(member => member.key))
        if (actionable.some(entry => !approvedKeys.has(entry.key))) {
          setError(t('The source changed. Review the current version before approving.'))
        }
      }
    } catch (failure) {
      setError(failure?.message || String(failure))
    } finally {
      setBusy(false)
    }
  }

  const footerActions = [
    ...(typeof onOpenCapabilities === 'function'
      ? [{
          key: 'review',
          label: t('Review extensions'),
          variant: 'secondary',
          className: 'bt-ext-grant-review',
          disabled: busy,
          onClick: onOpenCapabilities,
        }]
      : []),
    {
      key: 'approve',
      label: primaryLabel,
      icon: h(CheckIcon),
      variant: 'primary',
      className: 'bt-ext-grant-approve',
      disabled: readOnly || busy || !canDecide,
      onClick: () => void handleApprove(),
    },
  ]

  return h(DeepView, {
    className: 'bt-ext-grant-card',
    dataAttrs: { 'data-ext-grant-card': bot.id },
    dotTone: 'warn',
    title,
    detail,
    busy,
    error,
    footer: h(DeepViewActions, { actions: footerActions }),
  },
  h('div', { className: 'bt-ext-grant-list' },
    actionable.map((entry) => {
      const displayName = entry.name || entry.toolName || entry.key
      const kindText = extKindLabel(entry.kind)
      const capSuffix = entry.capability && entry.capability !== displayName ? ` · ${entry.capability}` : ''
      return h('div', {
        key: entry.key,
        className: 'bt-ext-grant-row',
        'data-ext-key': entry.key,
      },
      h('span', { className: 'bt-ext-grant-meta' },
        h('span', { className: 'bt-ext-grant-kind' }, `${kindText}${capSuffix}`),
        h('code', { className: 'bt-ext-grant-name' }, displayName)),
      h('span', { className: 'bt-tag bt-tc-badge' }, entry.changed ? t('Needs re-approval') : t('Needs approval')))
    })))
}

export function ExtensionGrantIslandPod({ bot, entries, open, onToggle, onOpenCapabilities = null, actions, readOnly = false }) {
  if (!bot || !Array.isArray(entries) || entries.length === 0) return null
  const capCount = extensionGrantCapabilityCount(entries)
  const anyChanged = entries.some(entry => entry.changed === true)
  const label = anyChanged
    ? t('{count} capabilities changed and need re-approval', { count: capCount })
    : t('{count} capabilities need approval', { count: capCount })
  return h(IslandPod, {
    dotTone: 'warn',
    label,
    open,
    onClick: onToggle,
    barClassName: 'bt-ext-grant-island-bar',
    barAttrs: { 'data-island-ext-grants': bot.id },
    panel: h(IslandPanel, { label: t('Extension permissions'), className: 'bt-ext-grant-island-panel' },
      h(ExtensionGrantReviewCard, {
        bot,
        entries,
        actions,
        readOnly,
        onOpenCapabilities,
      })),
  })
}
