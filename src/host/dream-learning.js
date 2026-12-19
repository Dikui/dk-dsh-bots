// Dream-triggered learning proposals. After Auto-Dream consolidates a Bot's own
// memory and emits sanitized `proposalHints`, this module asks the Bot's review
// model to synthesize either a skill create/update proposal or a targeted AGENTS.md
// edit proposal. Proposals wait in `<home>/dream-learning.json` and the Inbox until
// the user explicitly approves or declines them. Nothing is written to skills or
// AGENTS.md without approval, and declined ideas are remembered so they do not recur.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { replaceFile, writeFileFlushed } from './files.js'
import { looksLikeKey, looksSecret } from './memory-entries.js'
import { splitRef } from './text.js'
import { canBotEditCapability, capabilityUsedByOthers, mergeCapabilityLibrary, validateCapabilityName } from './capabilities.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { fenceQuotedText } from '../shared/quoted-text-fence.js'

export const LEARNING_LIMITS = Object.freeze({
  learnedMax: 5,
  pendingPerBotMax: 3,
  descriptionMax: 300,
  contentMax: 8_000,
  whyMax: 300,
  declinedMax: 20,
  settledArchiveMax: 50,
  agentsFileMax: 16_000,
  agentsEditMax: 400,
  agentsEditsMax: 3,
  skillAgentsContextMax: 4_000,
  skillMemoryContextMax: 3_000,
})

const WORKER_SESSION_PREFIX = 'session-dk-worker-'
const isWorkerSession = sessionId =>
  typeof sessionId === 'string' && sessionId.startsWith(WORKER_SESSION_PREFIX)
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value : '')
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} […]` : text)
const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
const lineBlock = value => value.split(/\r?\n/)
const occurrences = (lines, block) => {
  const found = []
  for (let at = 0; at <= lines.length - block.length; at += 1) {
    if (block.every((line, index) => lines[at + index] === line)) found.push(at)
  }
  return found
}

// Keep keys scanned everywhere (including code fences); scan password/ID phrasing
// only outside code so technical docs mentioning `password == input` stay allowed.
const stripCode = text => text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
const holdsSecret = (text) => {
  const value = String(text ?? '')
  if (value === '') return false
  return looksLikeKey(value) || looksSecret(stripCode(value))
}

export const hashOf = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

// Parse one JSON object from a model reply, preferring the full answer before a fenced fallback.
export function parseJson(text) {
  const raw = String(text ?? '').trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)```\s*$/.exec(raw)?.[1]
  for (const candidate of [raw, fenced]) {
    if (candidate === undefined) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end < start) continue
    try {
      const value = JSON.parse(candidate.slice(start, end + 1))
      if (isPlainObject(value)) return value
    } catch { /* try fallback */ }
  }
  return undefined
}

export function applyEdits(current, edits) {
  let text = current ?? ''
  let newline = text.includes('\r\n') ? '\r\n' : '\n'
  let trailing = text.endsWith('\n')
  let lines = text === '' ? [] : text.split(/\r?\n/)
  if (trailing) lines.pop()
  for (const edit of edits) {
    if (!edit || !['add', 'replace', 'remove'].includes(edit.op)) throw new Error('unknown edit operation')
    if (edit.op === 'add') {
      const added = lineBlock(textOf(edit.text))
      const after = textOf(edit.after)
      if (current === undefined && after !== '') throw new Error('a new AGENTS.md can only add at the end')
      if (!text) {
        lines = added
        trailing = true
      } else if (!after) {
        lines.push(...added)
        trailing = true
      } else {
        const positions = occurrences(lines, [after])
        if (positions.length !== 1) throw new Error('the add anchor must occur once as a whole line')
        const at = positions[0]
        lines.splice(at + 1, 0, ...added)
      }
    } else {
      const old = lineBlock(textOf(edit.old))
      if (current === undefined) throw new Error('a new AGENTS.md can only add lines')
      const positions = occurrences(lines, old)
      if (positions.length !== 1) throw new Error('the old text must occur once as whole lines')
      const at = positions[0]
      const replacement = edit.op === 'replace' ? lineBlock(textOf(edit.text)) : []
      lines.splice(at, old.length, ...replacement)
    }
    text = lines.join(newline) + (trailing && lines.length > 0 ? newline : '')
    newline = text.includes('\r\n') ? '\r\n' : '\n'
    trailing = text.endsWith('\n')
    lines = text === '' ? [] : text.split(/\r?\n/)
    if (trailing) lines.pop()
  }
  return text
}

function editSignature(edits) {
  return JSON.stringify((Array.isArray(edits) ? edits : []).map(edit => ({
    op: edit?.op ?? '',
    old: squash(edit?.old),
    text: squash(edit?.text),
  })))
}

function skillSystem() {
  return [
    'You synthesize one reusable skill proposal from a Bot\'s consolidated memory summary and a dream hint.',
    'A skill is a short Markdown guide a Bot loads when that class of task recurs. Propose nothing unless the hint describes a concrete, reusable workflow not already covered by existing skills, AGENTS.md, or saved memory.',
    'Never include keys, passwords, tokens, ID numbers, one-off task status, dates, issue numbers, or rules already in AGENTS.md.',
    '',
    'Answer with one JSON object only, either:',
    '{"propose":false}',
    '{"action":"create","name":"<lowercase-hyphen-max-32>","description":"<one sentence, <=300 chars>","content":"<markdown, <=8000 chars>","why":"<one sentence rationale>"}',
    '{"action":"update","name":"<existing editable skill name>","description":"<updated description>","content":"<full updated markdown>","why":"<one sentence rationale>"}',
  ].join('\n')
}

function skillPrompt({ bot, summary, hint, memoryLines, learned, library, declined, agentsMd }) {
  const parts = [`Bot: ${bot.name ?? bot.id}${bot.role ? `, ${bot.role}` : ''}.`]
  parts.push(`Hint topic: ${hint.topic}\nHint rationale: ${hint.rationale}`)
  if (summary) parts.push(`Dream consolidation summary:\n${fenceQuotedText(summary, 'dream-summary')}`)
  if (learned.length > 0) {
    parts.push(`Editable skills of this Bot:\n${learned.map(skill => `<skill name="${skill.name}">\ndescription: ${skill.description}\n${skill.content}\n</skill>`).join('\n')}`)
  }
  if (library.length > 0) {
    parts.push(`Other skills on the team:\n${library.map(skill => `- ${skill.name}: ${skill.description}`).join('\n')}`)
  }
  if (typeof agentsMd === 'string' && agentsMd.trim() !== '') {
    parts.push(`Project AGENTS.md (do not duplicate):\n${fenceQuotedText(clip(agentsMd.trim(), LEARNING_LIMITS.skillAgentsContextMax), 'agents-md')}`)
  }
  if (memoryLines.length > 0) {
    parts.push(`Saved memory lines:\n${fenceQuotedText(clip(memoryLines.map(line => `- ${line}`).join('\n'), LEARNING_LIMITS.skillMemoryContextMax), 'saved-memory')}`)
  }
  if (declined.length > 0) {
    parts.push(`Declined proposals (do not re-propose):\n${declined.map(entry => `- ${entry.name}: ${entry.description}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

function agentsSystem() {
  return [
    'You synthesize targeted edits to a project\'s AGENTS.md from a Bot\'s consolidated memory summary and a dream hint.',
    'Only propose lasting rules that apply to almost every task in this folder. Never include keys, passwords, tokens, ID numbers, dates, versions, or one-off task status.',
    '',
    'Answer with one JSON object only, either:',
    '{"propose":false}',
    '{"edits":[{"op":"add","after":"<exact whole line or empty for end>","text":"<new line(s), <=400 chars>","why":"<reason>"}],"why":"<overall rationale>"}',
    'Allowed edit ops: "add" (optional "after", required "text"), "replace" (required exact "old" whole line(s), required "text"), "remove" (required exact "old" whole line(s)). Max 3 edits.',
  ].join('\n')
}

function agentsPrompt({ folder, current, summary, hint, memoryLines, declined }) {
  const parts = [`Project folder: ${folder}`]
  parts.push(`Hint topic: ${hint.topic}\nHint rationale: ${hint.rationale}`)
  if (summary) parts.push(`Dream consolidation summary:\n${fenceQuotedText(summary, 'dream-summary')}`)
  parts.push(current === undefined
    ? 'There is no AGENTS.md yet; only op "add" with empty "after" is allowed.'
    : `Current AGENTS.md:\n${fenceQuotedText(current, 'agents-md')}`)
  if (memoryLines.length > 0) {
    parts.push(`Saved memory lines:\n${fenceQuotedText(clip(memoryLines.map(line => `- ${line}`).join('\n'), LEARNING_LIMITS.skillMemoryContextMax), 'saved-memory')}`)
  }
  if (declined.length > 0) {
    const lines = declined.flatMap(entry => (entry.edits ?? []).map(edit => `- ${edit.op}: ${clip(edit.text || edit.old || '', 200)}`))
    if (lines.length > 0) parts.push(`Declined AGENTS.md edits (do not re-propose):\n${lines.join('\n')}`)
  }
  return parts.join('\n\n')
}

export function install(rt) {
  const statePath = () => join(rt.home, 'dream-learning.json')
  const isWritable = () => (rt.readOnly?.() ?? null) === null
  const available = () => rt.config?.learning !== false && rt.config?.memory !== false
  const enabled = () => available() && rt.state?.prefs?.learning !== false

  let saved
  let stuck
  let warnedStuck = false
  let stopped = false
  let writing = Promise.resolve()

  const emptyStore = () => ({ version: 1, proposals: {}, settled: {}, learned: {}, declined: [] })

  const data = () => {
    if (saved !== undefined) return saved
    const path = statePath()
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (!isPlainObject(parsed)) throw new Error('dream-learning state is not a JSON object')
      if (parsed.version !== undefined && parsed.version !== 1) throw new Error(`unsupported dream-learning state version ${String(parsed.version)}`)
      if (parsed.proposals !== undefined && !isPlainObject(parsed.proposals)) throw new Error('dream-learning proposals is not an object')
      if (parsed.settled !== undefined && !isPlainObject(parsed.settled)) throw new Error('dream-learning settled is not an object')
      if (parsed.learned !== undefined && !isPlainObject(parsed.learned)) throw new Error('dream-learning learned is not an object')
      if (parsed.declined !== undefined && !Array.isArray(parsed.declined)) throw new Error('dream-learning declined is not an array')
      saved = {
        version: 1,
        proposals: parsed.proposals ?? {},
        settled: parsed.settled ?? {},
        learned: parsed.learned ?? {},
        declined: parsed.declined ?? [],
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        stuck = error?.message ?? String(error)
        rt.warn?.('ds-bot: unreadable dream-learning state %s: %s', path, stuck)
        if (isWritable() && existsSync(path)) {
          const backup = `${path}.broken-${Date.now()}`
          try {
            copyFileSync(path, backup)
            rt.warn?.('ds-bot: backed up unreadable dream-learning state to %s', backup)
          } catch { /* best-effort backup */ }
        }
      }
      saved = emptyStore()
    }
    return saved
  }

  const trimSettledEntry = (entry, keepSkillContent) => {
    if (!isPlainObject(entry)) return entry
    if (entry.kind === 'agents') {
      const { content: _content, ...rest } = entry
      return rest
    }
    if (keepSkillContent) return entry
    const { content: _content, previous: _previous, ...rest } = entry
    return rest
  }

  function pruneSettled(store) {
    const archived = []
    for (const [id, entry] of Object.entries(store.settled)) {
      if (!isPlainObject(entry) || rt.botOf?.(entry.botId) === undefined) {
        delete store.settled[id]
        continue
      }
      const inCurrent = entry.sessionId === rt.chatOf?.(entry.botId)
      store.settled[id] = trimSettledEntry(entry, inCurrent)
      if (!inCurrent) archived.push([id, entry.settledAt ?? entry.createdAt ?? 0])
    }
    if (archived.length > LEARNING_LIMITS.settledArchiveMax) {
      archived.sort((a, b) => a[1] - b[1])
      for (const [id] of archived.slice(0, archived.length - LEARNING_LIMITS.settledArchiveMax)) {
        delete store.settled[id]
      }
    }
  }

  const persist = () => {
    if (stopped || !isWritable()) return writing
    if (stuck !== undefined) {
      if (!warnedStuck) {
        warnedStuck = true
        rt.warn?.('ds-bot: refusing to overwrite unreadable dream-learning state %s (%s)', statePath(), stuck)
      }
      return writing
    }
    const path = statePath()
    const text = JSON.stringify(data(), null, 1)
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, text, 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).catch(error => rt.warn?.('ds-bot: saving dream-learning state failed: %s', error?.message ?? error))
    return writing
  }

  const hasSavedSecret = (text) => {
    const value = String(text ?? '')
    return value !== '' && typeof rt.redactSecrets === 'function' && rt.redactSecrets(value) !== value
  }
  const containsSecret = text => holdsSecret(text) || hasSavedSecret(text)

  const savedItemsOf = () => rt.state?.capabilities?.items ?? {}
  const skillsOf = () => Object.fromEntries(Object.entries(savedItemsOf()).filter(([, item]) => item?.kind === 'skill'))
  const learnedOf = (bot) => {
    const skills = skillsOf()
    const raw = data().learned[bot.id]
    return [...new Set((Array.isArray(raw) ? raw : []).filter(name => Object.hasOwn(skills, name)))]
  }
  const canEditSkill = (name, bot) => {
    const savedItems = savedItemsOf()
    const allowed = canBotEditCapability({
      isMain: id => rt.isMain?.(id) === true,
      bots: rt.state?.bots,
      savedItems,
    }, name, bot.id)
    if (!allowed) return false
    if (bot.private === true && capabilityUsedByOthers({ bots: rt.state?.bots, library: mergeCapabilityLibrary(savedItems) }, name, bot.id)) {
      return false
    }
    return true
  }

  const realOrRaw = async (raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') return undefined
    if (typeof rt.real === 'function') return rt.real(raw)
    return raw
  }

  async function resolveAllowedAgentsFolder(bot) {
    if (typeof bot?.workDir !== 'string' || bot.workDir.trim() === '') return undefined
    let folder
    try {
      folder = await realOrRaw(bot.workDir)
      if (typeof folder !== 'string' || folder.trim() === '') return undefined
      await rt.workFolder?.(folder)
      if (bot.private === true) {
        const rawTeam = rt.teamFolder?.()
        const realTeam = rawTeam ? await realOrRaw(rawTeam).catch(() => rawTeam) : undefined
        if (realTeam !== undefined && folder === realTeam) {
          return undefined
        }
        for (const other of Object.values(rt.state?.bots ?? {})) {
          if (!other || other.id === bot.id || typeof other.workDir !== 'string' || other.workDir.trim() === '') continue
          const otherReal = await realOrRaw(other.workDir).catch(() => other.workDir)
          if (otherReal !== undefined && otherReal === folder) return undefined
        }
      }
      return folder
    } catch {
      return undefined
    }
  }

  async function readAgentsFile(folder) {
    const path = join(folder, 'AGENTS.md')
    try {
      const content = await readFile(path, 'utf8')
      return content.length <= LEARNING_LIMITS.agentsFileMax ? { exists: true, content } : { tooLarge: true }
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, content: undefined }
      throw error
    }
  }

  async function agentsPreview(folder) {
    const path = join(folder, 'AGENTS.md')
    let fh
    try {
      fh = await open(path, 'r')
      const buf = Buffer.alloc(LEARNING_LIMITS.skillAgentsContextMax * 4)
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
      return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8') : undefined
    } catch {
      return undefined
    } finally {
      await fh?.close().catch(() => {})
    }
  }

  const pendingFor = botId => Object.values(data().proposals).filter(entry => entry?.botId === botId)
  const isDeclinedForBot = (entry, botId) => entry && (entry.botId === undefined || entry.botId === botId)

  function isSkillDeclined(botId, { name, topic }) {
    const nameKey = squash(name)
    const topicKey = squash(topic)
    return data().declined.some(entry => {
      if (!isDeclinedForBot(entry, botId) || entry.kind === 'agents') return false
      if (nameKey !== '' && (squash(entry.name) === nameKey || squash(entry.topic) === nameKey)) return true
      if (topicKey !== '' && (squash(entry.topic) === topicKey || squash(entry.name) === topicKey)) return true
      return false
    })
  }

  function isAgentsDeclined(botId, folder, { topic, edits }) {
    const topicKey = squash(topic)
    const sig = edits ? editSignature(edits) : undefined
    return data().declined.some(entry => {
      if (!isDeclinedForBot(entry, botId) || entry.kind !== 'agents' || entry.folder !== folder) return false
      if (topicKey !== '' && squash(entry.topic) === topicKey) return true
      if (sig !== undefined && editSignature(entry.edits) === sig) return true
      return false
    })
  }

  function resolveReviewRoute() {
    const route = splitRef(rt.state?.prefs?.memoryReviewModel)
    return route?.model && !rt.isLocalAgentRoute?.(route.provider) ? route : undefined
  }

  function validateSkillCandidate(raw, bot, fallbackTopic) {
    if (!isPlainObject(raw) || raw.propose === false || raw.action === 'none') return undefined
    const action = raw.action
    if (action !== 'create' && action !== 'update') return { problem: `unknown action ${String(action)}` }
    let name
    try {
      name = validateCapabilityName(raw.name)
    } catch (error) {
      return { problem: error.message }
    }
    const description = textOf(raw.description).trim()
    const content = textOf(raw.content).trim()
    const why = clip(textOf(raw.why).trim(), LEARNING_LIMITS.whyMax)
    if (description === '' || description.length > LEARNING_LIMITS.descriptionMax) {
      return { problem: `the description must have 1 to ${LEARNING_LIMITS.descriptionMax} characters` }
    }
    if (content === '' || content.length > LEARNING_LIMITS.contentMax) {
      return { problem: `the content must have 1 to ${LEARNING_LIMITS.contentMax} characters` }
    }
    if (containsSecret(name) || containsSecret(description) || containsSecret(content) || containsSecret(why)) {
      return { problem: 'it looks like it holds a secret' }
    }
    if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) {
      return { problem: `${name} is a built-in DS Bot capability` }
    }
    if (isSkillDeclined(bot.id, { name, topic: fallbackTopic })) {
      return { problem: `${name} was previously declined` }
    }
    if (pendingFor(bot.id).some(entry => entry.kind === 'skill' && entry.name === name)) {
      return { problem: `${name} already has a pending proposal` }
    }
    const savedItems = savedItemsOf()
    const skills = skillsOf()
    const learned = learnedOf(bot)
    if (action === 'create') {
      if (Object.hasOwn(savedItems, name)) return { problem: `${name} already exists` }
      if (learned.length >= LEARNING_LIMITS.learnedMax) return { problem: `the Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills` }
      return { action, name, description, content, why }
    }
    const existing = Object.hasOwn(skills, name) ? skills[name] : undefined
    if (existing === undefined || existing.kind !== 'skill') return { problem: `${name} does not exist as a skill` }
    if (!canEditSkill(name, bot)) return { problem: `this Bot is not allowed to change ${name}` }
    if (existing.content.trim() === content && existing.description.trim() === description) {
      return { problem: 'the update changes nothing' }
    }
    return {
      action,
      name,
      description,
      content,
      why,
      previous: { description: existing.description, content: existing.content },
      base: hashOf(`${existing.description}\n${existing.content}`),
    }
  }

  function validateAgentsCandidate(raw, folder, current, botId, fallbackTopic) {
    if (!isPlainObject(raw) || raw.propose === false || raw.action === 'none') return undefined
    if (!Array.isArray(raw.edits) || raw.edits.length < 1 || raw.edits.length > LEARNING_LIMITS.agentsEditsMax) {
      return { problem: `an edit needs 1 to ${LEARNING_LIMITS.agentsEditsMax} changes` }
    }
    const why = clip(textOf(raw.why).trim(), LEARNING_LIMITS.whyMax)
    if (containsSecret(why)) return { problem: 'it looks like it holds a secret' }
    const initial = current ?? ''
    let result = initial
    const normalizedEdits = []
    for (const edit of raw.edits) {
      if (!isPlainObject(edit) || !['add', 'replace', 'remove'].includes(edit.op)) {
        return { problem: 'unknown edit operation' }
      }
      const text = textOf(edit.text)
      const old = textOf(edit.old)
      const after = textOf(edit.after)
      const editWhy = clip(textOf(edit.why).trim(), LEARNING_LIMITS.whyMax)
      if (edit.op !== 'remove' && text.trim() === '') return { problem: 'an add or replacement needs text' }
      if (text.length > LEARNING_LIMITS.agentsEditMax) {
        return { problem: `edit text must have at most ${LEARNING_LIMITS.agentsEditMax} characters` }
      }
      if (containsSecret(old) || containsSecret(text) || containsSecret(after) || containsSecret(editWhy)) {
        return { problem: 'it looks like it holds a secret' }
      }
      const lines = lineBlock(result)
      if (edit.op === 'add') {
        if (edit.after !== undefined && typeof edit.after !== 'string') return { problem: 'an add anchor must be a string' }
        if (current === undefined && after !== '') return { problem: 'a new AGENTS.md can only add at the end' }
        if (after !== '' && (after.includes('\n') || occurrences(lines, [after]).length !== 1)) {
          return { problem: 'the add anchor must be one exact whole line' }
        }
      } else {
        if (current === undefined) return { problem: 'a new AGENTS.md can only add lines' }
        if (old === '' || old.startsWith('\n') || old.endsWith('\n') || occurrences(lines, lineBlock(old)).length !== 1) {
          return { problem: 'the old text must occur exactly once as whole lines' }
        }
      }
      const normalized = {
        op: edit.op,
        ...(edit.op === 'add' ? { after } : {}),
        old,
        text,
        why: editWhy,
      }
      result = applyEdits(result, [normalized])
      normalizedEdits.push(normalized)
    }
    if (result.length > LEARNING_LIMITS.agentsFileMax) return { problem: 'the resulting AGENTS.md is too large' }
    if (result === initial) return { problem: 'the edits change nothing' }
    if (containsSecret(result)) return { problem: 'the resulting AGENTS.md looks like it holds a secret' }
    if (isAgentsDeclined(botId, folder, { topic: fallbackTopic, edits: normalizedEdits })) {
      return { problem: 'these AGENTS.md edits were previously declined' }
    }
    return { edits: normalizedEdits, content: result, why }
  }

  async function synthesizeSkill(bot, hint, { summary, memoryLines, reviewRoute }) {
    if (isSkillDeclined(bot.id, { topic: hint.topic })) return undefined
    const skills = skillsOf()
    const learned = learnedOf(bot)
    const updatable = learned.filter(name => canEditSkill(name, bot))
    const library = Object.values(skills)
      .filter(item => !updatable.includes(item.name))
      .map(item => ({ name: item.name, description: item.description }))
    const folder = await resolveAllowedAgentsFolder(bot)
    const agentsMd = folder ? await agentsPreview(folder) : undefined
    const declined = data().declined.filter(entry => isDeclinedForBot(entry, bot.id) && entry.kind !== 'agents')
    const prompt = skillPrompt({
      bot,
      summary,
      hint,
      memoryLines,
      learned: updatable.map(name => skills[name]),
      library,
      declined,
      agentsMd,
    })
    const reply = await rt.botShot(
      bot,
      skillSystem(),
      prompt,
      { sessionId: rt.chatOf?.(bot.id) ?? bot.id, kind: 'learning', cacheKey: `dream-learn-skill:${bot.id}` },
      { reviewRoute },
    )
    const parsed = parseJson(reply)
    const checked = validateSkillCandidate(parsed, bot, hint.topic)
    if (checked === undefined) return undefined
    if (checked.problem) {
      rt.warn?.('ds-bot: dream skill proposal for %s rejected: %s', bot.name ?? bot.id, checked.problem)
      return undefined
    }
    return {
      id: randomUUID(),
      kind: 'skill',
      action: checked.action,
      botId: bot.id,
      name: checked.name,
      description: checked.description,
      content: checked.content,
      ...(checked.previous ? { previous: checked.previous, base: checked.base } : {}),
      why: checked.why || hint.rationale,
      ...(hint.topic ? { topic: hint.topic } : {}),
      source: 'auto-dream',
      createdAt: Date.now(),
    }
  }

  async function synthesizeAgents(bot, hint, { summary, memoryLines, reviewRoute }) {
    const folder = await resolveAllowedAgentsFolder(bot)
    if (folder === undefined) return undefined
    if (pendingFor(bot.id).some(entry => entry.kind === 'agents' && entry.folder === folder)) return undefined
    if (isAgentsDeclined(bot.id, folder, { topic: hint.topic })) return undefined
    const file = await readAgentsFile(folder)
    if (file.tooLarge) return undefined
    const declined = data().declined.filter(entry => isDeclinedForBot(entry, bot.id) && entry.kind === 'agents' && entry.folder === folder)
    const prompt = agentsPrompt({
      folder,
      current: file.content,
      summary,
      hint,
      memoryLines,
      declined,
    })
    const reply = await rt.botShot(
      bot,
      agentsSystem(),
      prompt,
      { sessionId: rt.chatOf?.(bot.id) ?? bot.id, kind: 'learning', cacheKey: `dream-learn-agents:${bot.id}` },
      { reviewRoute },
    )
    const parsed = parseJson(reply)
    const checked = validateAgentsCandidate(parsed, folder, file.content, bot.id, hint.topic)
    if (checked === undefined) return undefined
    if (checked.problem) {
      rt.warn?.('ds-bot: dream AGENTS.md proposal for %s rejected: %s', bot.name ?? bot.id, checked.problem)
      return undefined
    }
    return {
      id: randomUUID(),
      kind: 'agents',
      botId: bot.id,
      folder,
      path: join(folder, 'AGENTS.md'),
      exists: file.exists,
      base: hashOf(file.content ?? ''),
      edits: checked.edits,
      content: checked.content,
      why: checked.why || hint.rationale,
      ...(hint.topic ? { topic: hint.topic } : {}),
      source: 'auto-dream',
      createdAt: Date.now(),
    }
  }

  const inFlight = new Set()
  async function onAutoDreamComplete(event) {
    if (stopped || stuck !== undefined || !enabled() || !isWritable()) return 0
    if (!isPlainObject(event) || typeof event.scopeKey !== 'string' || !event.scopeKey.startsWith('bot:')) return 0
    if (isWorkerSession(event.sessionId)) return 0
    const botId = event.scopeKey.slice(4)
    if (botId === '' || isWorkerSession(botId) || isWorkerSession(rt.chatOf?.(botId))) return 0
    const bot = rt.botOf?.(botId)
    if (bot === undefined) return 0
    if (!Array.isArray(event.proposalHints) || event.proposalHints.length === 0) return 0
    if (inFlight.has(botId)) return 0

    inFlight.add(botId)
    try {
      const store = data()
      if (stuck !== undefined) return 0
      const summary = textOf(event.summary).trim()
      const memoryLines = typeof rt.learningMemoryLines === 'function'
        ? await rt.learningMemoryLines(bot.id, LEARNING_LIMITS.skillMemoryContextMax).catch(() => [])
        : []
      const reviewRoute = resolveReviewRoute()
      let made = 0
      for (const rawHint of event.proposalHints) {
        if (stopped || stuck !== undefined || !enabled() || !isWritable()) break
        if (rt.botOf?.(botId) === undefined) break
        if (pendingFor(botId).length >= LEARNING_LIMITS.pendingPerBotMax) break
        if (!isPlainObject(rawHint) || (rawHint.kind !== 'skill' && rawHint.kind !== 'agents')) continue
        const hint = {
          kind: rawHint.kind,
          topic: textOf(rawHint.topic).trim().slice(0, 120),
          rationale: textOf(rawHint.rationale).trim().slice(0, 240),
        }
        if (containsSecret(hint.topic) || containsSecret(hint.rationale)) continue
        try {
          const liveBot = rt.botOf?.(botId)
          if (!liveBot) break
          const proposal = hint.kind === 'skill'
            ? await synthesizeSkill(liveBot, hint, { summary, memoryLines, reviewRoute })
            : await synthesizeAgents(liveBot, hint, { summary, memoryLines, reviewRoute })
          if (stopped || stuck !== undefined || !enabled() || !isWritable()) break
          if (rt.botOf?.(botId) === undefined) break
          if (proposal === undefined) continue
          if (pendingFor(botId).length >= LEARNING_LIMITS.pendingPerBotMax) break
          store.proposals[proposal.id] = proposal
          made += 1
        } catch (error) {
          rt.warn?.('ds-bot: dream learning synthesis failed for %s: %s', bot.name ?? botId, error?.message ?? error)
        }
      }
      if (made > 0) {
        await persist()
        rt.inboxChanged?.()
      }
      return made
    } finally {
      inFlight.delete(botId)
    }
  }

  const agentsApplying = new Map()
  async function applyAgents(proposal) {
    const bot = rt.botOf?.(proposal.botId)
    if (bot === undefined) throw new Error('The Bot that proposed this AGENTS.md change is gone')
    if (containsSecret(proposal.why) || containsSecret(proposal.content)
      || (Array.isArray(proposal.edits) && proposal.edits.some(edit =>
        containsSecret(edit?.old) || containsSecret(edit?.text) || containsSecret(edit?.after) || containsSecret(edit?.why)))) {
      throw new Error('This AGENTS.md proposal looks like it holds a secret')
    }
    const path = proposal.path
    const previous = agentsApplying.get(path) ?? Promise.resolve()
    let release
    const lock = new Promise(resolve => { release = resolve })
    const queued = previous.catch(() => {}).then(() => lock)
    agentsApplying.set(path, queued)
    await previous.catch(() => {})
    try {
      const folder = await realOrRaw(proposal.folder)
      if (typeof folder !== 'string' || folder.trim() === '') throw new Error('AGENTS.md folder is invalid')
      await rt.workFolder?.(folder)
      if (join(folder, 'AGENTS.md') !== path) throw new Error('AGENTS.md changed since this was proposed')
      if (bot.private === true) {
        const allowed = await resolveAllowedAgentsFolder(bot)
        if (allowed === undefined || allowed !== folder) {
          throw new Error('Private Bot cannot modify a shared AGENTS.md')
        }
      }
      const readCurrent = async () => {
        try {
          return await readFile(path, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          return undefined
        }
      }
      const checkCurrent = (current) => {
        const existsNow = current !== undefined
        if (existsNow !== proposal.exists || hashOf(current ?? '') !== proposal.base) {
          throw new Error('AGENTS.md changed since this was proposed')
        }
      }
      checkCurrent(await readCurrent())
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, proposal.content, 'utf8')
        checkCurrent(await readCurrent())
        await replaceFile(temp, path)
      } finally {
        await unlink(temp).catch(() => {})
      }
    } finally {
      release()
      if (agentsApplying.get(path) === queued) agentsApplying.delete(path)
    }
  }

  async function applySkill(proposal) {
    const bot = rt.botOf?.(proposal.botId)
    if (bot === undefined) throw new Error('The Bot that learned this skill is gone')
    const name = validateCapabilityName(proposal.name)
    if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) {
      throw new Error(`${name} is a built-in DS Bot capability`)
    }
    if (containsSecret(name) || containsSecret(proposal.description) || containsSecret(proposal.content) || containsSecret(proposal.why)) {
      throw new Error('This skill proposal looks like it holds a secret')
    }
    const store = data()
    const current = skillsOf()[name]
    if (proposal.action === 'create') {
      if (proposal.saved) {
        if (current === undefined || current.description !== proposal.description || current.content !== proposal.content) {
          throw new Error(`${name} changed since this was proposed`)
        }
        store.learned[bot.id] = [...new Set([...learnedOf(bot), current.name])]
        await persist()
      } else {
        if (Object.hasOwn(savedItemsOf(), name)) throw new Error(`A capability named ${name} exists now`)
        if (learnedOf(bot).length >= LEARNING_LIMITS.learnedMax) {
          throw new Error(`The Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills`)
        }
        const item = await rt.capabilitySave(
          { name, kind: 'skill', description: proposal.description, content: proposal.content },
          { botId: bot.id, ui: false },
        )
        proposal.saved = true
        store.learned[bot.id] = [...new Set([...learnedOf(bot), item.name])]
        await persist()
      }
    } else if (proposal.action === 'update') {
      if (!canEditSkill(name, bot)) throw new Error(`This Bot is not allowed to change ${name}`)
      if (current === undefined || hashOf(`${current.description}\n${current.content}`) !== proposal.base) {
        throw new Error(`${name} changed since this was proposed`)
      }
      const item = await rt.capabilitySave(
        { name, kind: 'skill', description: proposal.description, content: proposal.content },
        { botId: bot.id, ui: false },
      )
      store.learned[bot.id] = [...new Set([...learnedOf(bot), item.name])]
      await persist()
    } else {
      throw new Error(`Unknown skill action ${String(proposal.action)}`)
    }
    if (!(bot.capabilities ?? []).includes(name)) {
      await rt.capabilityEndpoint('bot-capability', { botId: bot.id, name, attached: true })
    }
  }

  const answering = new Set()
  async function answer({ id, approve }) {
    if (!isWritable()) throw new Error(rt.readOnly() || 'Host is read-only')
    const store = data()
    if (stuck !== undefined) {
      throw new Error('Dream learning state is unreadable; fix or move dream-learning.json before changing proposals.')
    }
    if (answering.has(id)) throw Object.assign(new Error('This proposal is already being handled'), { code: 'bot/busy' })
    const proposal = Object.hasOwn(store.proposals, id) ? store.proposals[id] : undefined
    if (proposal === undefined) throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
    answering.add(id)
    try {
      const settle = (outcome) => {
        delete store.proposals[id]
        const { saved: _saved, ...kept } = proposal
        const settled = { ...kept, sessionId: rt.chatOf?.(proposal.botId), outcome, settledAt: Date.now() }
        store.settled[id] = trimSettledEntry(settled, true)
        pruneSettled(store)
      }
      if (approve !== true) {
        settle('declined')
        const decline = proposal.kind === 'agents'
          ? {
            kind: 'agents',
            botId: proposal.botId,
            folder: proposal.folder,
            ...(proposal.topic ? { topic: proposal.topic } : {}),
            edits: (proposal.edits ?? []).map(({ op, text, old }) => ({ op, text, old })),
            at: Date.now(),
          }
          : {
            kind: 'skill',
            botId: proposal.botId,
            name: proposal.name,
            description: proposal.description,
            ...(proposal.topic ? { topic: proposal.topic } : {}),
            at: Date.now(),
          }
        store.declined = [...store.declined, decline].slice(-LEARNING_LIMITS.declinedMax)
        await persist()
        rt.inboxChanged?.()
        return { applied: false }
      }
      // Keep the proposal open if applying fails so the user can retry or decline it.
      if (proposal.kind === 'agents') await applyAgents(proposal)
      else await applySkill(proposal)
      settle('approved')
      await persist()
      rt.inboxChanged?.()
      return { applied: true }
    } finally {
      answering.delete(id)
    }
  }

  async function learningEndpoint(endpoint, body = {}) {
    if (endpoint === 'learning-answer') return answer({ id: String(body?.id ?? ''), approve: body?.approve === true })
    throw new Error(`Unknown endpoint ${endpoint}`)
  }

  async function dropBot(botId) {
    if (stuck !== undefined) return
    const store = data()
    if (stuck !== undefined) return
    let changed = false
    if (Object.hasOwn(store.learned, botId)) {
      delete store.learned[botId]
      changed = true
    }
    for (const [id, entry] of Object.entries(store.proposals)) {
      if (entry?.botId === botId) {
        delete store.proposals[id]
        changed = true
      }
    }
    for (const [id, entry] of Object.entries(store.settled)) {
      if (entry?.botId === botId) {
        delete store.settled[id]
        changed = true
      }
    }
    if (changed) {
      await persist()
      rt.inboxChanged?.()
    }
  }
  rt.onBotDelete?.(dropBot)

  const dropInboxSource = rt.addInboxSource?.(() => {
    const items = []
    for (const p of Object.values(data().proposals)) {
      if (!isPlainObject(p) || rt.botOf?.(p.botId) === undefined) continue
      items.push({
        kind: 'learning',
        group: 'suggest',
        ref: p.id,
        at: p.createdAt,
        botId: p.botId,
        sessionId: rt.chatOf?.(p.botId),
        text: p.kind === 'agents' ? p.folder : p.name,
      })
    }
    return items
  })

  rt.ctx?.effect?.(() => () => {
    stopped = true
    dropInboxSource?.()
    return writing
  }, 'ds-bot: dream-learning')

  const learningView = () => {
    const byBot = {}
    for (const entry of Object.values(data().proposals)) {
      if (isPlainObject(entry) && rt.botOf?.(entry.botId) !== undefined) {
        (byBot[entry.botId] ??= []).push(entry)
      }
    }
    return byBot
  }

  const learningSettledView = () => {
    const byBot = {}
    for (const entry of Object.values(data().settled)) {
      if (isPlainObject(entry) && rt.botOf?.(entry.botId) !== undefined && entry.sessionId === rt.chatOf?.(entry.botId)) {
        (byBot[entry.botId] ??= []).push(entry)
      }
    }
    return byBot
  }

  Object.assign(rt, {
    learningView,
    learningSettledView,
    learningEndpoint,
    learningEnabled: enabled,
    onAutoDreamComplete,
  })
}
