// Non-destructive scanner and importer migrating legacy `dk-dsh-bots` Markdown
// memory (`MEMORY.md` + topic `.md` files) into `dsh-memory-engine/v1` `engine/`
// storage without modifying or deleting any original files.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { MAIN, isExpired, isPinned, parseMemory, squash } from './memory-entries.js'

const REFERENCE_RE = /https?:\/\/|\bdocs\/|\b(?:slack|linear|jira|notion|confluence|figma)\b/i
const FEEDBACK_RE = /^(?:always|never|do not|don't|prefer|avoid|reply|respond|use\s)|不要|禁止|务必|始终|一律|回复|请用/i
const USER_RE = /\b(?:i am|i'm|user is|my name|role|timezone|drinks?|likes?)\b|我是|我的|偏好|习惯|时区/i

function inferMemoryType(text) {
  if (REFERENCE_RE.test(text)) return 'reference'
  if (FEEDBACK_RE.test(text)) return 'feedback'
  if (USER_RE.test(text)) return 'user'
  return 'project'
}

function buildTargetFile(topic, entry) {
  const topicSlug = topic
    ? topic
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24)
    : ''
  const hashSeed = `${topic ?? 'main'}:${entry.meta?.id ?? squash(entry.text)}`
  const hash8 = createHash('sha256').update(hashSeed).digest('hex').slice(0, 8)
  return `legacy_${topicSlug ? `${topicSlug}_` : ''}${hash8}.md`
}

/**
 * Scan one legacy memory directory (`MEMORY.md` + topic `.md` files) without mutating disk.
 * @param {string} dir
 * @param {{ today?: string }} [options]
 */
export function scanLegacyScope(dir, { today } = {}) {
  if (!dir || !existsSync(dir)) return []
  const files = []
  const mainPath = join(dir, MAIN)
  try {
    if (existsSync(mainPath) && statSync(mainPath).isFile()) {
      files.push({ topic: null, sourceFile: MAIN, path: mainPath })
    }
  } catch {
    // Ignore unreadable main file
  }

  let dirents = []
  try {
    dirents = readdirSync(dir, { withFileTypes: true })
  } catch {
    dirents = []
  }
  const topicNames = dirents
    .filter(d => d.isFile() && d.name.endsWith('.md') && !d.name.startsWith('.') && d.name !== MAIN)
    .map(d => d.name)
    .sort()
  for (const name of topicNames) {
    files.push({ topic: basename(name, '.md'), sourceFile: name, path: join(dir, name) })
  }

  const day = today ?? new Date().toISOString().slice(0, 10)
  const items = []
  for (const fileInfo of files) {
    let raw
    try {
      raw = readFileSync(fileInfo.path, 'utf8')
    } catch {
      continue
    }
    const parsed = parseMemory(raw)
    for (const entry of parsed.entries) {
      if (isExpired(entry, day)) continue
      const cleanText = String(entry.text ?? '').trim()
      if (!cleanText) continue
      const targetFile = buildTargetFile(fileInfo.topic, entry)
      const type = inferMemoryType(cleanText)
      const name = fileInfo.topic ? `${fileInfo.topic}: ${cleanText.slice(0, 36)}` : cleanText.slice(0, 48)
      const description = cleanText.replace(/\s+/g, ' ').slice(0, 110)
      items.push({
        topic: fileInfo.topic,
        sourceFile: fileInfo.sourceFile,
        text: cleanText,
        id: entry.meta?.id ?? null,
        added: entry.meta?.added ?? null,
        by: entry.meta?.by ?? null,
        pinned: isPinned(entry),
        targetFile,
        type,
        name,
        description,
      })
    }
  }
  return items
}

/**
 * Compare legacy entries against existing engine memories to compute idempotent import plan.
 */
export function inspectLegacyScope(dir, existingMemories = [], { today, secretGuard } = {}) {
  const scanned = scanLegacyScope(dir, { today })
  const seenFiles = new Set((existingMemories ?? []).map(m => m.file).filter(Boolean))
  const seenTexts = new Set((existingMemories ?? []).map(m => squash(m.content)).filter(Boolean))
  const pending = []
  let skippedExisting = 0
  let skippedSecret = 0

  for (const item of scanned) {
    if (secretGuard?.(item.text)) {
      skippedSecret += 1
      continue
    }
    const textKey = squash(item.text)
    if (seenFiles.has(item.targetFile) || seenTexts.has(textKey)) {
      skippedExisting += 1
      continue
    }
    seenFiles.add(item.targetFile)
    seenTexts.add(textKey)
    pending.push(item)
  }

  return {
    total: scanned.length,
    pendingCount: pending.length,
    skippedExisting,
    skippedSecret,
    pending,
  }
}

/**
 * Non-destructively import all pending legacy entries of a single scope into `hostHandle`.
 */
export async function importLegacyScope({ dir, scopeDesc, hostHandle, today, secretGuard, dryRun = false }) {
  const listed = await hostHandle.list(scopeDesc)
  const inspected = inspectLegacyScope(dir, listed?.memories ?? [], { today, secretGuard })
  const files = []
  const items = []
  let imported = 0

  if (dryRun) {
    for (const item of inspected.pending) {
      files.push(item.targetFile)
    }
  } else {
    for (const item of inspected.pending) {
      const written = await hostHandle.write(
        scopeDesc,
        {
          file: item.targetFile,
          name: item.name,
          type: item.type,
          description: item.description,
          content: item.text,
          pinned: item.pinned,
        },
        { source: 'legacy import' },
      )
      const file = written?.file ?? item.targetFile
      files.push(file)
      items.push({ ...item, file })
      imported += 1
    }
  }

  const { total, pendingCount, skippedExisting, skippedSecret } = inspected
  return {
    scopeKey: scopeDesc.scopeKey,
    total,
    pendingCount,
    imported,
    skipped: skippedExisting,
    skippedSecret,
    files,
    items,
  }
}
