import { createElement as h } from 'react'
import { TextIcon } from './icons.js'
import { t } from './i18n.js'
import { visibleCharCount } from '../shared/text-count.js'

// -------------------------------------------------------------------------
// A long paste lands in the box as a card, not as a wall of text (#256). The text
// travels as the composer's own file attachment, so a send carries it whole whether
// the card is opened or not; the card's buttons only put the text back into the box
// or drop the paste.
// Shared pure helpers, PasteCard, and PASTE_CSS live here; plugin-only DSH DOM
// wiring (PasteGuard, PasteDock, handOffPaste) lives in `paste-card-dsh.js`.

// Longer than this and the paste folds. It is where the transcript starts folding a
// message, so "long" means the same in the box and in the chat.
export const PASTE_LIMIT = 1500
// Folded pastes whose combined submitted text fits within this cap are inlined
// back into the outgoing TextBlock on submit so Bots answer in a single turn
// without needing a read tool call, while keeping token metering exact.
export const PASTE_INLINE_MAX = 10_000

// The kept text of a paste that is long enough to fold, else null.
export const foldPastedText = text => (typeof text === 'string' && text.length > PASTE_LIMIT ? text : null)

// The file a fold becomes: the shell's attachment path carries it whole, and this name
// is what both the card and the sent message show.
export const pastedName = text => `Pasted text (${text.length} characters).txt`

// A card still backed by an attachment, or still waiting for one.
export const blockLives = (block, ids) => block.attachmentId === null || ids.includes(block.attachmentId)

// Waiting cards bind strictly by File reference when draft file metadata is available.
// A rail that has not caught up has a different count; pairing it early would claim
// a file the user added while the card was waiting. Without File metadata (legacy DOM
// callers), name fallback only binds when the rail count is unambiguous.
export function pasteLinks(blocks, ids, labels, draftFiles) {
  if (labels.length !== ids.length) return []
  const taken = new Set()
  for (const block of blocks) if (block.attachmentId !== null) taken.add(block.attachmentId)
  const hasDraftFiles = Array.isArray(draftFiles)
  const fileById = hasDraftFiles ? new Map() : null
  if (hasDraftFiles) {
    for (let i = 0; i < draftFiles.length; i += 1) {
      const entry = draftFiles[i]
      if (!entry || entry.file == null) continue
      const entryId = entry.id !== undefined ? entry.id : (draftFiles.length === ids.length ? ids[i] : undefined)
      if (entryId !== undefined) fileById.set(entryId, entry.file)
    }
  }
  const waiting = blocks.filter(block => block.attachmentId === null && block.name)
  const links = []
  const linkedBlocks = new Set()
  // Pass 1: exact File object identity match.
  if (hasDraftFiles) {
    for (const block of waiting) {
      if (block.file == null) continue
      const index = ids.findIndex((id, i) => !taken.has(id)
        && fileById.get(id) === block.file
        && (labels[i] === '' || labels[i] === block.name))
      if (index === -1) continue
      taken.add(ids[index])
      linkedBlocks.add(block.id)
      links.push({ blockId: block.id, attachmentId: ids[index] })
    }
  }
  // Pass 2: name fallback only for legacy callers without draftFiles, requiring an
  // exact count match so ambiguous same-name cards/files never bind by guesswork.
  if (!hasDraftFiles) {
    const fallbackWaiting = waiting.filter(block => !linkedBlocks.has(block.id))
    const remainingByName = new Map()
    for (const block of fallbackWaiting) remainingByName.set(block.name, (remainingByName.get(block.name) ?? 0) + 1)
    for (const block of fallbackWaiting) {
      const waitingCount = remainingByName.get(block.name) ?? 0
      const matchingIndices = []
      for (let i = 0; i < labels.length; i += 1) {
        if (labels[i] === block.name && !taken.has(ids[i])) matchingIndices.push(i)
      }
      if (matchingIndices.length === 0 || matchingIndices.length !== waitingCount) continue
      taken.add(ids[matchingIndices[0]])
      remainingByName.set(block.name, waitingCount - 1)
      links.push({ blockId: block.id, attachmentId: ids[matchingIndices[0]] })
    }
  }
  return links
}

// Put a card's text back at the caret. A draft that moved under the caret falls back
// to setting the whole draft, so the text is never lost.
export function putBackText({ block, inputActions, draft = '' }) {
  const text = block?.text ?? ''
  if (text === '' || !inputActions) return false
  if (block.attachmentId && typeof inputActions.removeAttachment === 'function') inputActions.removeAttachment(block.attachmentId)
  if (typeof inputActions.insertText === 'function' && inputActions.insertText(text, inputActions.captureInsertion())) return true
  inputActions.setDraft?.(`${draft}${text}`)
  return true
}

export function planPasteInline({ text = '', attachmentIds = [], pasteBlocks = [], attachmentFiles = null, inlineMax = PASTE_INLINE_MAX } = {}) {
  if (!Array.isArray(attachmentIds) || attachmentIds.length === 0 || !Array.isArray(pasteBlocks) || pasteBlocks.length === 0) {
    return null
  }
  const takenBlocks = new Set()
  const matched = []
  for (const id of attachmentIds) {
    let block = pasteBlocks.find(item => item && !takenBlocks.has(item.id) && item.attachmentId === id)
    if (block === undefined && typeof attachmentFiles?.get === 'function') {
      const file = attachmentFiles.get(id)
      if (file != null) {
        block = pasteBlocks.find(item => item && !takenBlocks.has(item.id) && item.attachmentId === null && item.file != null && item.file === file)
      }
    }
    if (block !== undefined) {
      takenBlocks.add(block.id)
      matched.push({ id, block })
    }
  }
  const inlinedTexts = []
  const inlinedAttachmentIds = []
  const inlinedBlockIds = []
  const tail = typeof text === 'string' && text !== '' ? [text] : []
  for (const { id, block } of matched) {
    if (typeof block?.text !== 'string' || block.text === '') continue
    const candidateText = [...inlinedTexts, block.text, ...tail].join('\n\n')
    if (candidateText.length > inlineMax) continue
    inlinedTexts.push(block.text)
    inlinedAttachmentIds.push(id)
    inlinedBlockIds.push(block.id)
  }
  if (inlinedAttachmentIds.length === 0) return null
  const inlinedSet = new Set(inlinedAttachmentIds)
  return {
    text: [...inlinedTexts, ...tail].join('\n\n'),
    remainingAttachmentIds: attachmentIds.filter(id => !inlinedSet.has(id)),
    inlinedAttachmentIds,
    inlinedBlockIds,
  }
}

// One pasted text: how long it is, and the two things the user can do with it.
export function PasteCard({ text, onPutBack, onRemove }) {
  return h('div', { className: 'bt-paste-card' },
    h('span', { className: 'bt-paste-icon', 'aria-hidden': true }, h(TextIcon)),
    h('span', { className: 'bt-paste-label' }, t('Pasted text · {count} characters', { count: visibleCharCount(text).toLocaleString() })),
    onPutBack === undefined ? null : h('button', {
      type: 'button', className: 'bt-paste-put', title: t('Put back into the box'), onClick: onPutBack,
    }, t('Put back')),
    h('button', {
      type: 'button', className: 'bt-paste-x', 'aria-label': t('Remove pasted text'), title: t('Remove pasted text'), onClick: onRemove,
    }, '×'))
}

export const PASTE_CSS = `
.bt-paste-guard{display:none}
.bt-paste-host{display:contents}
.bt-paste-list{display:flex;flex-direction:column;gap:6px;width:100%;box-sizing:border-box;padding:8px 10px 0}
.bt-nc-card .bt-paste-list{flex:0 0 100%;padding:4px 4px 2px}
.bt-paste-card{box-sizing:border-box;display:flex;align-items:center;gap:8px;min-height:36px;padding:4px 5px 4px 10px;border:.5px solid var(--bt-line-2);border-radius:12px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px}
.bt-paste-icon{flex:none;display:inline-flex;width:16px;height:16px;color:var(--bt-ink-3)}
.bt-paste-label{min-width:0;flex:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-paste-put{flex:none;border:0;border-radius:8px;background:none;color:var(--bt-accent);font:inherit;font-size:13px;line-height:18px;padding:4px 6px;cursor:pointer}
.bt-paste-put:hover{background:color-mix(in srgb,var(--bt-accent) 10%,transparent)}
.bt-paste-x{position:relative;flex:none;display:grid;place-items:center;width:24px;height:24px;border:0;border-radius:8px;background:none;color:var(--bt-ink-3);font:inherit;font-size:15px;line-height:1;cursor:pointer}
.bt-paste-x::after{content:"";position:absolute;inset:-4px}
.bt-paste-x:hover{background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink)}
`
