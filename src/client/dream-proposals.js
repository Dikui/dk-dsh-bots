// Dream learning proposals: diff helpers, ProposalCard, and LearningIslandPod.
import { createElement as h, useId, useMemo, useState } from 'react'
import { t } from './i18n.js'
import { CheckIcon, MemoryIcon, PencilIcon } from './icons.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewDiff, useCardAction } from './ui/deep-view-blocks.js'
import { IslandPanel, IslandPod } from './ui/island.js'

const DIFF_CELLS = 250_000

function fileLines(text) {
  const body = String(text ?? '').replace(/\n+$/, '')
  return body === '' ? [] : body.split('\n')
}

function editLines(text) {
  return typeof text === 'string' ? text.split(/\r?\n/) : []
}

export function agentEditRows(edit) {
  return [
    ...(edit?.op === 'add' ? [] : editLines(edit?.old)).map(line => ({ kind: 'removed', line })),
    ...(edit?.op === 'remove' ? [] : editLines(edit?.text)).map(line => ({ kind: 'added', line })),
  ]
}

export function lineDiff(before, after) {
  const a = fileLines(before)
  const b = fileLines(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let tail = 0
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const midA = a.slice(start, a.length - tail)
  const midB = b.slice(start, b.length - tail)
  const rows = b.slice(0, start).map((line, index) => ({ kind: 'same', line, number: index + 1 }))
  const added = j => ({ kind: 'added', line: midB[j], number: start + j + 1 })
  if (midA.length * midB.length > DIFF_CELLS) {
    rows.push(...midA.map(line => ({ kind: 'removed', line })), ...midB.map((_, j) => added(j)))
  } else {
    const keep = Array.from({ length: midA.length + 1 }, () => new Array(midB.length + 1).fill(0))
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        keep[i][j] = midA[i] === midB[j] ? keep[i + 1][j + 1] + 1 : Math.max(keep[i + 1][j], keep[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        rows.push({ kind: 'same', line: midB[j], number: start + j + 1 })
        i++
        j++
      } else if (i < midA.length && (j === midB.length || keep[i + 1][j] >= keep[i][j + 1])) {
        rows.push({ kind: 'removed', line: midA[i] })
        i++
      } else {
        rows.push(added(j))
        j++
      }
    }
  }
  const offset = b.length - tail
  rows.push(...b.slice(offset).map((line, index) => ({ kind: 'same', line, number: offset + index + 1 })))
  return rows
}

// `proposal.outcome` set: a settled card, read-only and folded to one row; clicking opens the diff.
export function ProposalCard({ proposal, roster, actions, inline = false, readOnly = false }) {
  const outcome = proposal.outcome
  const [open, setOpen] = useState(false)
  const [selectedBots, setSelectedBots] = useState([])
  const titleId = useId()
  const update = proposal.action === 'update'
  const agents = proposal.kind === 'agents'
  const teamMemory = proposal.kind === 'team-memory'
  const shareCandidates = useMemo(() => {
    if (outcome || agents || teamMemory) return []
    const source = Array.isArray(roster?.bots)
      ? roster.bots
      : (Array.isArray(proposal.shareCandidates) ? proposal.shareCandidates : [])
    return source.filter(candidate =>
      candidate
      && typeof candidate.id === 'string'
      && candidate.id !== proposal.botId
      && candidate.externalAccess !== true)
  }, [outcome, agents, teamMemory, roster?.bots, proposal.shareCandidates, proposal.botId])
  const activeTargets = useMemo(
    () => selectedBots.filter(id => shareCandidates.some(candidate => candidate.id === id)),
    [selectedBots, shareCandidates],
  )
  const toggleTarget = (botId) => {
    setSelectedBots(prev => (prev.includes(botId) ? prev.filter(id => id !== botId) : [...prev, botId]))
  }
  const { busy, error, run: runAnswer } = useCardAction(
    (approve, targetBotIds) => (
      approve && Array.isArray(targetBotIds) && targetBotIds.length > 0
        ? actions.learningAnswer(proposal.id, approve, { targetBotIds })
        : actions.learningAnswer(proposal.id, approve)
    ),
    { readOnly },
  )
  const edits = Array.isArray(proposal.edits) ? proposal.edits : []
  const editWhys = edits.map(edit => edit?.why).filter(Boolean)
  const rows = useMemo(
    () => lineDiff(update ? proposal.previous?.content : '', proposal.content),
    [update, proposal.previous?.content, proposal.content],
  )
  const diffFiles = agents
    ? [{
        key: 'agents',
        name: 'AGENTS.md',
        path: proposal.folder,
        state: proposal.exists === false ? 'Added' : 'Modified',
        blocks: edits.map(agentEditRows),
        why: editWhys.length > 0 ? editWhys : (proposal.why || null),
      }]
    : teamMemory
      ? [{
          key: 'team-memory',
          name: proposal.file || 'MEMORY.md',
          path: `team/${proposal.file || proposal.name}`,
          state: update ? 'Updated' : 'Added',
          blocks: [rows],
          why: proposal.why || null,
        }]
      : [{
          key: 'skill',
          name: 'SKILL.md',
          path: `skills/${proposal.name}`,
          state: update ? 'Updated' : 'Added',
          blocks: [rows],
          why: proposal.why || null,
        }]
  const change = h(DeepViewDiff, { files: diffFiles })
  const kind = t(agents ? 'AGENTS.md update' : teamMemory ? (update ? 'Team memory update' : 'Team memory') : (update ? 'Skill update' : 'New skill'))
  const cardClass = inline ? 'bt-learning-card bt-learning-inline' : 'bt-learning-card'
  if (outcome) {
    const what = agents ? proposal.folder : (teamMemory ? (proposal.file || proposal.name) : proposal.name)
    return h(DeepView, {
      settled: true,
      wide: true,
      className: `${cardClass} bt-learning-settled`,
      ariaLabel: `${kind} · ${what}`,
      dataAttrs: { 'data-outcome': outcome },
      title: h('span', { className: 'bt-learning-kind' }, kind),
      icon: h('span', { className: 'bt-learning-icon', 'aria-hidden': true }, h(agents ? PencilIcon : MemoryIcon)),
      badge: h('span', { className: 'bt-learning-sum' }, `${t(outcome === 'approved' ? 'Approved' : 'Declined')} · ${what}`),
      expandable: true,
      open,
      onToggle: () => setOpen(!open),
      showBody: open,
    }, change)
  }
  const oldDetail = update && typeof proposal.previous?.description === 'string' && proposal.previous.description !== proposal.description
    ? proposal.previous.description
    : undefined
  const evidenceBotNames = teamMemory && Array.isArray(proposal.evidenceBots)
    ? proposal.evidenceBots.map(entry => entry?.name || entry?.id).filter(Boolean)
    : []
  const sharePicker = !agents && !teamMemory && shareCandidates.length > 0
    ? h('div', { className: 'bt-learning-share' },
        h('div', { className: 'bt-learning-share-label' }, t('Also enable for teammates')),
        h('div', { className: 'bt-learning-share-list' },
          shareCandidates.map(candidate => h('label', { key: candidate.id, className: 'bt-learning-share-option' },
            h('input', {
              type: 'checkbox',
              checked: activeTargets.includes(candidate.id),
              disabled: readOnly || busy,
              onChange: () => toggleTarget(candidate.id),
            }),
            h('span', null, candidate.name || candidate.id),
          ))))
    : null
  return h(DeepView, {
    wide: true,
    className: cardClass,
    titleId,
    busy,
    error,
    icon: h('span', { className: 'bt-learning-icon', 'aria-hidden': true }, h(agents ? PencilIcon : MemoryIcon)),
    title: agents ? kind : proposal.name,
    detail: agents ? null : kind,
    headMeta: agents ? null : [
      oldDetail ? h('p', { key: 'old', className: 'bt-learning-description bt-learning-old' }, h('del', null, oldDetail)) : null,
      proposal.description ? h('p', { key: 'desc', className: 'bt-learning-description' }, proposal.description) : null,
      evidenceBotNames.length > 0
        ? h('p', { key: 'bots', className: 'bt-learning-corroborated' }, t('Corroborated across {bots}', { bots: evidenceBotNames.join(', ') }))
        : null,
    ],
    badge: h('span', { className: 'bt-q-badge bt-learning-status' }, h('span', { className: 'bt-learning-dot', 'aria-hidden': true }), t('Awaiting approval')),
    footer: h(DeepViewActions, {
      actions: [
        { key: 'decline', label: t('Decline'), variant: 'secondary', className: 'bt-learning-decline', disabled: readOnly || busy, onClick: () => void runAnswer(false) },
        { key: 'approve', label: t('Approve'), icon: h(CheckIcon), variant: 'primary', className: 'bt-learning-approve', disabled: readOnly || busy, onClick: () => void runAnswer(true, activeTargets) },
      ],
    }),
  }, change, sharePicker)
}

// Learning proposals rendered as a native pod + panel inside DynamicIsland.
export function LearningIslandPod({ proposals, roster, open, onToggle, actions, readOnly = false }) {
  if (!proposals || proposals.length === 0) return null
  return h(IslandPod, {
    dotTone: 'star',
    label: t('Awaiting approval'),
    count: proposals.length,
    open,
    onClick: onToggle,
    barClassName: 'bt-learning-island-bar',
    panel: h(IslandPanel, { label: t('Awaiting approval'), className: 'bt-learning-island-panel' },
      proposals.map(proposal => h(ProposalCard, {
        key: proposal.id,
        proposal,
        roster,
        actions,
        readOnly,
      }))),
  })
}
