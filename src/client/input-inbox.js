// Powerbox desktop file intake: intercepts owner file pick / drop / clipboard-paste
// gestures carrying host-local non-image files (or directories) in Bot/group chats,
// stages external files into the workspace's read-only `.bot-inbox`, keeps in-zone
// paths zero-copy, and falls back to browser attachment uploads when the host path
// is missing on the remote server. Plain-text `@/path` pastes are never intercepted.
import { call } from './api.js'
import { chatOfSession } from './draft-keep.js'
import { t } from './i18n.js'

export const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export const isImageFile = file => IMAGE_MEDIA_TYPES.has(String(file?.type ?? '').toLowerCase())

export function formatInputFileMention(rawPath, isDirectory = false) {
  if (typeof rawPath !== 'string' || rawPath === '') return undefined
  const normalized = isDirectory ? `${rawPath.replace(/[\\/]+$/u, '')}/` : rawPath
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(normalized)) return undefined
  return /\s/u.test(normalized) ? `@"${normalized}"` : `@${normalized}`
}

export function extractTransferEntries(transfer, getHostPath) {
  if (!transfer) return []
  const resolveHostPath = (file) => {
    try {
      const resolved = getHostPath?.(file)
      return typeof resolved === 'string' ? resolved : ''
    } catch {
      return ''
    }
  }
  const entries = []
  const items = transfer.items
  if (items && typeof items.length === 'number' && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (!item || item.kind !== 'file') continue
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null
      if (!file) continue
      const isDirectory = typeof item.webkitGetAsEntry === 'function'
        && item.webkitGetAsEntry()?.isDirectory === true
      entries.push({
        file,
        name: file.name || 'file',
        hostPath: resolveHostPath(file),
        isDirectory,
      })
    }
    return entries
  }
  const files = transfer.files
  if (files && typeof files.length === 'number') {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      if (!file) continue
      entries.push({
        file,
        name: file.name || 'file',
        hostPath: resolveHostPath(file),
        isDirectory: false,
      })
    }
  }
  return entries
}

export function needsBotDesktopStaging(entries) {
  return Array.isArray(entries) && entries.some(entry => entry.hostPath !== '' && (entry.isDirectory || !isImageFile(entry.file)))
}

export function refusalNoticeText(result, translate = t) {
  const name = result?.name || 'file'
  if (result?.code === 'directory-outside-workspace') {
    return translate('Folder "{name}" is outside this Bot\'s workspace. Add individual files, or add the folder in settings.', { name })
  }
  if (result?.code === 'sensitive-path') {
    return translate('Cannot import "{name}" from a protected system or credential path.', { name })
  }
  if (result?.code === 'too-large') {
    return translate('"{name}" exceeds the 100 MB file import limit.', { name })
  }
  return translate('Could not add "{name}".', { name })
}

export async function handleStagedIntake({ ctx, actions, sessionId, entries, stageCall = call, translate = t }) {
  const uploads = []
  const localItems = []
  for (const entry of entries) {
    if (entry.hostPath === '' || (!entry.isDirectory && isImageFile(entry.file))) {
      uploads.push(entry.file)
    } else {
      localItems.push(entry)
    }
  }

  const references = []
  try {
    const staged = localItems.length === 0
      ? { results: [] }
      : await stageCall('stage-input-files', {
        sessionId,
        items: localItems.map(item => ({
          path: item.hostPath,
          name: item.name,
          isDirectory: item.isDirectory,
        })),
      })
    const results = Array.isArray(staged?.results) ? staged.results : []
    for (let idx = 0; idx < results.length; idx += 1) {
      const result = results[idx]
      if (!result) continue
      if (result.status === 'staged' || result.status === 'in-zone') {
        const mention = formatInputFileMention(result.path, result.isDirectory === true)
        if (mention === undefined) {
          actions?.notice?.(refusalNoticeText({ code: 'invalid-path', name: result.name }, translate), { tone: 'warn' })
          continue
        }
        const label = result.isDirectory === true ? `${result.name}/` : result.name
        references.push({
          source: 'reference',
          ref: mention,
          label,
          appearance: result.isDirectory === true ? 'folder' : 'file',
          clipboardText: mention,
        })
      } else if (result.status === 'refused' && result.code === 'missing' && !localItems[idx]?.isDirectory && localItems[idx]?.file) {
        // Remote-host fallback: re-wrap without Electron's host path binding so DSH uploads bytes.
        const raw = localItems[idx].file
        uploads.push(typeof File === 'function'
          ? new File([raw], raw.name, { type: raw.type || 'application/octet-stream', lastModified: raw.lastModified })
          : raw)
      } else if (result.status === 'refused') {
        actions?.notice?.(refusalNoticeText(result, translate), { tone: 'warn' })
      }
    }

    const binding = ctx?.sessions?.binding?.(sessionId)
    const conversation = ctx?.get?.('conversation')
    const sessionInput = binding ? conversation?.input?.for?.(binding.ctx) : undefined
    if (uploads.length > 0 && typeof conversation?.createDrafts === 'function' && typeof sessionInput?.addAttachments === 'function') {
      const ordinary = binding?.session?.getSnapshot?.()?.subagent === null
      const drafts = conversation.createDrafts(sessionId, uploads, ordinary)
      if (!sessionInput.addAttachments(drafts.map(draft => draft.id))) {
        conversation.releaseDraftAttachments?.(drafts)
      }
    }
    if (references.length > 0) {
      if (sessionInput?.addReferences?.(references) === false) {
        actions?.notice?.(refusalNoticeText({ name: references[0].label }, translate), { tone: 'warn' })
      }
    }
  } catch (error) {
    actions?.notice?.(error?.message ?? String(error), { tone: 'warn' })
  }
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
const COMPOSER_SELECTOR = '[data-composer-card][data-composer-session]'
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [aria-modal="true"], dialog[open], [data-menu-popup], [role="menu"]'

export function isBotOrGroupComposerSession(snap, sessionId, isAgentSession) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  if (isAgentSession?.(sessionId) === true) return false
  if (snap?.agentOf?.[sessionId] !== undefined) return false
  if (snap?.agents?.some?.(agent => agent?.sessions?.includes?.(sessionId)) === true) return false
  return chatOfSession(snap, sessionId) != null
}

function resolveActiveComposerCard(event, kind, doc) {
  const target = event?.target
  if (kind === 'change') {
    if (!target || String(target.tagName ?? '').toUpperCase() !== 'INPUT' || target.type !== 'file') return null
    return target.closest?.(COMPOSER_SELECTOR) ?? null
  }
  if (kind === 'drop') {
    return target?.closest?.(COMPOSER_SELECTOR)
      ?? target?.closest?.('[data-conversation-content]')?.querySelector?.(COMPOSER_SELECTOR)
      ?? null
  }
  if (kind === 'paste') {
    if (event.defaultPrevented || !event.clipboardData) return null
    const origin = event.composedPath?.()?.[0] ?? target
    const inside = origin?.closest?.(COMPOSER_SELECTOR) ?? target?.closest?.(COMPOSER_SELECTOR)
    if (inside) return inside
    if (origin?.closest?.(EDITABLE_SELECTOR)) return null
    const candidate = doc?.querySelector?.(`[data-conversation-content] ${COMPOSER_SELECTOR}`) ?? null
    if (!candidate) return null
    if (typeof doc?.querySelectorAll === 'function') {
      const foreground = [...doc.querySelectorAll(MODAL_SELECTOR)].at(-1)
      if (foreground !== undefined && !foreground.contains?.(candidate)) return null
    }
    return candidate
  }
  return null
}

function consumeEvent(event, kind) {
  event.preventDefault?.()
  event.stopPropagation?.()
  event.stopImmediatePropagation?.()
  if (kind === 'change' && event.target) {
    event.target.value = ''
  } else if (kind === 'drop' && event.target && typeof Event === 'function') {
    event.target.dispatchEvent?.(new Event('dragleave', { bubbles: true }))
  }
}

export function installInputInbox({
  ctx,
  roster,
  actions,
  isAgentSession,
  doc = typeof document === 'undefined' ? null : document,
  getHostPath = file => globalThis.__DSH_HOST_PATHS__?.pathFor?.(file) ?? '',
  stageCall = call,
}) {
  if (!doc || typeof doc.addEventListener !== 'function') return () => {}

  const handle = (kind) => (event) => {
    const card = resolveActiveComposerCard(event, kind, doc)
    if (!card) return
    if (card.closest?.('[inert], [hidden]')) return
    const fileInput = card.querySelector?.('input[type=file]')
    if (fileInput?.disabled === true) return
    const sessionId = card.getAttribute?.('data-composer-session')
    if (!sessionId) return
    const snap = roster.getSnapshot()
    if (!isBotOrGroupComposerSession(snap, sessionId, isAgentSession)) return

    const transfer = kind === 'change'
      ? { files: event.target?.files }
      : (kind === 'drop' ? event.dataTransfer : event.clipboardData)
    const entries = extractTransferEntries(transfer, getHostPath)
    if (!needsBotDesktopStaging(entries)) return

    const binding = ctx?.sessions?.binding?.(sessionId)
    const sessionInput = binding ? ctx?.get?.('conversation')?.input?.for?.(binding.ctx) : undefined
    if (typeof sessionInput?.canInsertReferences === 'function' && !sessionInput.canInsertReferences()) return

    consumeEvent(event, kind)
    void handleStagedIntake({ ctx, actions, sessionId, entries, stageCall })
  }

  const onChange = handle('change')
  const onDrop = handle('drop')
  const onPaste = handle('paste')
  doc.addEventListener('change', onChange, true)
  doc.addEventListener('drop', onDrop, true)
  doc.addEventListener('paste', onPaste, true)
  return () => {
    doc.removeEventListener('change', onChange, true)
    doc.removeEventListener('drop', onDrop, true)
    doc.removeEventListener('paste', onPaste, true)
  }
}
