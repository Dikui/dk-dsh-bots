// Internal-only live Bot Capability Card builder, formatter, delegation
// visibility filter, and task query ranker. Never expose these cards to the
// external MCP gateway (`packages/dk-dsh-edge-gateway/src/mcp.js`).
import {
  effectiveDshAccess,
  matchesDshDeny,
  matchesToolPattern,
  teamDisabledMcpServersOf,
  teamDisabledSkillsOf,
  teamDisabledToolsOf,
} from './bot-access-policy.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { isDisallowedDshToolGrantName } from './grant-id.js'
import { parseGrantId } from './grant-records.js'
import { isExternalWork, isolatedCallContext } from './sharing-policy.js'

const HEADER_INSTRUCTION_SLICE = 120
const INSTRUCTIONS_SUMMARY_MAX = 240
const ROUTING_FIELD_MAX = 300
const CAPABILITY_DESC_MAX = 100
const CARD_DESC_INLINE_MAX = 48
const CARD_TOOLS_DISPLAY_MAX = 12
const CARD_MCP_TOOLS_DISPLAY_MAX = 4
const DEFAULT_RANK_LIMIT = 8
const AFFINITY_BOOST = 2
const RECENT_CALLS_USE_LIMIT = 200

const LATIN_STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'it', 'me', 'my', 'of', 'on', 'or', 'our', 'that', 'the', 'this', 'to', 'we',
  'with', 'you', 'your',
])

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function cleanInline(value, max) {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return ''
  if (typeof max === 'number' && max > 0 && cleaned.length > max) {
    return `${cleaned.slice(0, max - 1)}…`
  }
  return cleaned
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function dshDenied(rt, access, id, toolName) {
  if (toolName !== undefined && matchesDshDeny(rt, toolName, access)) return true
  return (Array.isArray(access?.deny) ? access.deny : []).some((pattern) => {
    const clean = typeof pattern === 'string' ? pattern.trim() : ''
    return clean.startsWith('dsh:') && matchesToolPattern(id, clean)
  })
}

function shortMcpToolName(server, runtimeToolName) {
  const prefix = `mcp__${server}__`
  return typeof runtimeToolName === 'string' && runtimeToolName.startsWith(prefix)
    ? runtimeToolName.slice(prefix.length)
    : runtimeToolName
}

function libraryItemOf(savedItems, name) {
  if (typeof name !== 'string' || name === '') return undefined
  if (plain(savedItems) && Object.hasOwn(savedItems, name)) return savedItems[name]
  if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) return BUILTIN_CAPABILITIES[name]
  return undefined
}

function extractSharedItems(rt, bot, field) {
  const rawList = Array.isArray(bot?.[field]) ? bot[field] : []
  if (rawList.length === 0) return []
  const disabledNames = new Set(
    Array.isArray(rt?.state?.capabilities?.disabledNames) ? rt.state.capabilities.disabledNames : [],
  )
  const capDeny = new Set(Array.isArray(bot?.capabilityDeny) ? bot.capabilityDeny : [])
  const savedItems = plain(rt?.state?.capabilities?.items) ? rt.state.capabilities.items : {}
  const seen = new Set()
  const out = []
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    if (name === '' || seen.has(name) || disabledNames.has(name) || capDeny.has(name)) continue
    seen.add(name)
    const item = libraryItemOf(savedItems, name)
    out.push({
      name,
      kind: typeof item?.kind === 'string' ? item.kind : (field === 'packs' ? 'pack' : 'capability'),
      description: cleanInline(item?.description, CAPABILITY_DESC_MAX),
    })
  }
  return out
}

function expandPackSearchTexts(rt, bot) {
  const savedItems = plain(rt?.state?.capabilities?.items) ? rt.state.capabilities.items : {}
  const disabledNames = new Set(
    Array.isArray(rt?.state?.capabilities?.disabledNames) ? rt.state.capabilities.disabledNames : [],
  )
  const capDeny = new Set(Array.isArray(bot?.capabilityDeny) ? bot.capabilityDeny : [])
  const seen = new Set()
  const names = []
  const descriptions = []
  const visit = (rawName, depth) => {
    if (depth > 4 || typeof rawName !== 'string') return
    const name = rawName.trim()
    if (name === '' || seen.has(name) || disabledNames.has(name) || capDeny.has(name)) return
    seen.add(name)
    const item = libraryItemOf(savedItems, name)
    if (!item) return
    if (depth > 0) {
      names.push(name)
      const desc = cleanInline(item.description, 200)
      if (desc) descriptions.push(desc)
    }
    if (item.kind === 'pack' && Array.isArray(item.items)) {
      const savedHasPack = plain(savedItems) && Object.hasOwn(savedItems, name)
      for (const child of item.items) {
        if (savedHasPack || !plain(savedItems) || !Object.hasOwn(savedItems, child)) {
          visit(child, depth + 1)
        }
      }
    }
  }
  for (const root of [
    ...(Array.isArray(bot?.capabilities) ? bot.capabilities : []),
    ...(Array.isArray(bot?.packs) ? bot.packs : []),
  ]) {
    visit(root, 0)
  }
  return { names, descriptions }
}

/**
 * Hard visibility filter for internal `list_bots`: keeps self visible for `(you)`
 * display, hides deleting or non-isolated Bots, and hides Main Bots from external
 * sessions.
 */
export function isDelegationCandidateVisible(rt, callerId, targetBot, extCtx) {
  if (!plain(targetBot) || typeof targetBot.id !== 'string' || targetBot.id === '') return false
  if (targetBot.id === callerId) return true
  if (rt?.deletingBots?.has?.(targetBot.id) === true) return false
  if (extCtx?.isExternal === true && rt?.isMain?.(targetBot.id) === true) return false
  if (typeof callerId === 'string' && callerId !== '' && rt?.state?.bots && Object.hasOwn(rt.state.bots, callerId)) {
    if (!isolatedCallContext(rt, callerId, targetBot.id)) return false
  }
  return true
}

/**
 * Build an internal live capability card from current runtime grants, shared
 * capabilities/packs, explicit permission preset, folders, optional routing
 * hints, multi-line instructions fallback, and thread affinity.
 */
export function buildBotCapabilityCard(rt, bot, { selfId, isExternal, externalRootWorkId, threadBotIds } = {}) {
  const access = effectiveDshAccess(rt, bot)
  const disabledTools = teamDisabledToolsOf(rt)
  const disabledSkills = teamDisabledSkillsOf(rt)
  const disabledMcpServers = teamDisabledMcpServersOf(rt)

  const tools = new Set()
  const skills = new Set()
  const mcpServers = new Map()

  for (const raw of Array.isArray(access.selected) ? access.selected : []) {
    const parsed = parseGrantId(raw)
    if (!parsed) continue
    if (parsed.kind === 'tool') {
      if (isDisallowedDshToolGrantName(parsed.name) || parsed.name.startsWith('schedule_')) continue
      if (disabledTools.has(parsed.name)) continue
      if (dshDenied(rt, access, parsed.raw, parsed.name)) continue
      tools.add(parsed.name)
    } else if (parsed.kind === 'skill') {
      if (access.skills === false) continue
      if (disabledSkills.has(parsed.name)) continue
      if (dshDenied(rt, access, parsed.raw, 'skill')) continue
      skills.add(parsed.name)
    } else if (parsed.kind === 'mcp') {
      if (disabledMcpServers.has(parsed.name)) continue
      if (dshDenied(rt, access, parsed.raw, parsed.tool ?? `mcp__${parsed.name}__`)) continue
      let entry = mcpServers.get(parsed.name)
      if (!entry) {
        entry = { server: parsed.name, tools: new Set() }
        mcpServers.set(parsed.name, entry)
      }
      if (parsed.tool !== undefined) entry.tools.add(shortMcpToolName(parsed.name, parsed.tool))
    }
  }

  const capabilities = extractSharedItems(rt, bot, 'capabilities')
  const packs = extractSharedItems(rt, bot, 'packs')
  const permission = typeof bot?.permission === 'string' && bot.permission.trim() !== ''
    ? bot.permission.trim()
    : undefined
  const workDir = typeof bot?.workDir === 'string' && bot.workDir.trim() !== ''
    ? bot.workDir.trim()
    : undefined
  const extraDirs = Array.isArray(bot?.extraDirs)
    ? bot.extraDirs.filter(dir => typeof dir === 'string' && dir.trim() !== '').map(dir => dir.trim())
    : []

  const handles = plain(bot?.routing) ? cleanInline(bot.routing.handles, ROUTING_FIELD_MAX) : ''
  const excludes = plain(bot?.routing) ? cleanInline(bot.routing.excludes, ROUTING_FIELD_MAX) : ''

  const rawInstructions = typeof bot?.instructions === 'string' ? bot.instructions : ''
  const firstLine = rawInstructions.split('\n')[0] ?? ''
  const restText = rawInstructions.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim()
  const hasExtraInstructions = firstLine.length > HEADER_INSTRUCTION_SLICE || restText.length > 0
  const instructionsSummary = !handles && hasExtraInstructions
    ? cleanInline(rawInstructions, INSTRUCTIONS_SUMMARY_MAX)
    : ''

  const affinity = Boolean(bot?.id && bot.id !== selfId && threadBotIds?.has?.(bot.id))

  return {
    id: bot?.id,
    name: bot?.name,
    role: typeof bot?.role === 'string' ? bot.role.trim() : '',
    isExternal: isExternal === true,
    externalRootWorkId,
    permission,
    tools: [...tools],
    skills: [...skills],
    mcp: [...mcpServers.values()].map(entry => ({
      server: entry.server,
      tools: [...entry.tools],
    })),
    capabilities,
    packs,
    workDir,
    extraDirs,
    handles: handles || undefined,
    excludes: excludes || undefined,
    instructionsSummary: instructionsSummary || undefined,
    affinity,
  }
}

function formatNamedItems(items) {
  return items.map((item) => {
    const desc = cleanInline(item.description, CARD_DESC_INLINE_MAX)
    return desc ? `${item.name} (${desc})` : item.name
  })
}

/**
 * Format indented capability card lines placed right before `  now: ...`.
 * Emits zero lines for bare Bots so legacy `list_bots` output stays identical.
 */
export function formatBotCardLines(card) {
  if (!plain(card)) return []
  const lines = []
  const capParts = []
  if (card.permission) capParts.push(`permission ${card.permission}`)
  if (Array.isArray(card.tools) && card.tools.length > 0) {
    const shown = card.tools.length <= CARD_TOOLS_DISPLAY_MAX
      ? card.tools.join(', ')
      : `${card.tools.slice(0, CARD_TOOLS_DISPLAY_MAX).join(', ')}, +${card.tools.length - CARD_TOOLS_DISPLAY_MAX}`
    capParts.push(`tools: ${shown}`)
  }
  if (Array.isArray(card.mcp) && card.mcp.length > 0) {
    const formattedMcp = card.mcp.map((entry) => {
      const list = Array.isArray(entry.tools) ? entry.tools : []
      if (list.length === 0) return `mcp:${entry.server}`
      if (list.length <= CARD_MCP_TOOLS_DISPLAY_MAX) return `mcp:${entry.server}(${list.join(', ')})`
      return `mcp:${entry.server}(${list.slice(0, CARD_MCP_TOOLS_DISPLAY_MAX).join(', ')}, +${list.length - CARD_MCP_TOOLS_DISPLAY_MAX})`
    })
    capParts.push(formattedMcp.join(', '))
  }
  if (Array.isArray(card.skills) && card.skills.length > 0) {
    capParts.push(`skills: ${card.skills.join(', ')}`)
  }
  if (Array.isArray(card.capabilities) && card.capabilities.length > 0) {
    capParts.push(`shared: ${formatNamedItems(card.capabilities).join(', ')}`)
  }
  if (Array.isArray(card.packs) && card.packs.length > 0) {
    capParts.push(`packs: ${formatNamedItems(card.packs).join(', ')}`)
  }
  if (capParts.length > 0) lines.push(`  capabilities: ${capParts.join('; ')}`)
  const handlesLine = card.handles || card.instructionsSummary
  if (handlesLine) lines.push(`  handles: ${handlesLine}`)
  if (card.excludes) lines.push(`  excludes: ${card.excludes}`)
  if (card.affinity) lines.push('  affinity: previously handled work in this thread')
  return lines
}

export function renderBotCardDetails(rt, bot, opts = {}) {
  return formatBotCardLines(buildBotCapabilityCard(rt, bot, opts)).join('\n')
}

function tokenizeQuery(rawQuery) {
  const normalized = String(rawQuery ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  if (normalized === '') return { normalized: '', primary: [], secondary: [], cjkRuns: [] }

  const primarySet = new Set()
  const secondarySet = new Set()
  const rawLatin = normalized.match(/[a-z0-9][a-z0-9_.:/-]*/g) ?? []
  const filteredLatin = rawLatin.filter(token => !LATIN_STOP_WORDS.has(token))
  const useLatin = filteredLatin.length > 0 ? filteredLatin : rawLatin
  for (const token of useLatin) {
    if (token.length >= 2) primarySet.add(token)
    else if (rawLatin.length === 1 && !/[\u4e00-\u9fff\u3400-\u4dbf]/.test(normalized)) primarySet.add(token)
    const parts = token.split(/[_.:/-]+/).filter(Boolean)
    if (parts.length > 1) {
      for (const part of parts) {
        if (part.length >= 2 && !LATIN_STOP_WORDS.has(part) && !primarySet.has(part)) {
          secondarySet.add(part)
        }
      }
    }
  }

  const cjkRuns = []
  for (const run of normalized.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g) ?? []) {
    cjkRuns.push(run)
    if (run.length === 1) {
      primarySet.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        primarySet.add(run.slice(i, i + 2))
      }
    }
  }

  return {
    normalized,
    primary: [...primarySet],
    secondary: [...secondarySet],
    cjkRuns,
  }
}

function isCjk(token) {
  return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(token)
}

function tokenMatchStrength(haystack, token) {
  if (!haystack || !token) return 0
  if (isCjk(token)) return haystack.includes(token) ? 1 : 0
  const boundaryRe = new RegExp(`(^|[^a-z0-9])${escapeRegExp(token)}([^a-z0-9]|$)`)
  if (boundaryRe.test(haystack)) return 1
  if (token.length >= 4 && haystack.includes(token)) return 0.5
  return 0
}

function scoreField(rawText, query, weight) {
  const haystack = typeof rawText === 'string' ? rawText.toLowerCase() : ''
  if (haystack === '') return 0
  let score = 0
  for (const token of query.primary) {
    const strength = tokenMatchStrength(haystack, token)
    if (strength > 0) score += weight * strength
  }
  for (const token of query.secondary) {
    const strength = tokenMatchStrength(haystack, token)
    if (strength > 0) score += weight * 0.6 * strength
  }
  if (query.normalized.length >= 2 && haystack.includes(query.normalized)) {
    score += weight
  } else {
    for (const run of query.cjkRuns) {
      if (run.length >= 3 && haystack.includes(run)) score += weight * 0.75
    }
  }
  return score
}

export function scopedDeliveredCalls(rt, {
  selfId,
  isExternal,
  externalRootWorkId,
  roomId,
  sessionId,
  currentWorkId,
  strictThread = false,
  limit = RECENT_CALLS_USE_LIMIT,
} = {}) {
  const db = typeof rt?.existingCoordDb === 'function' ? rt.existingCoordDb() : rt?.coordDb
  if (!db || db.isClosed?.() || typeof db.listCalls !== 'function') return []
  const effectiveRoomId = isExternal === true
    ? undefined
    : ((typeof roomId === 'string' && roomId !== '')
        ? roomId
        : (typeof sessionId === 'string' && sessionId !== '' ? rt?.groupOwners?.get?.(sessionId)?.roomId : undefined))
  const hasGetWork = typeof db.getWork === 'function'
  let calls
  try {
    if (isExternal === true) {
      if (!externalRootWorkId) return []
      calls = db.listCalls({
        status: 'done',
        deliveryStatus: 'delivered',
        rootWorkId: externalRootWorkId,
        roomId: null,
        order: 'desc',
        limit,
      }) ?? []
    } else if (effectiveRoomId !== undefined) {
      if (typeof selfId !== 'string' || selfId === '') return []
      calls = db.listCalls({
        status: 'done',
        deliveryStatus: 'delivered',
        callerBotId: selfId,
        roomId: effectiveRoomId,
        rootWorkId: null,
        order: 'desc',
        limit,
      }) ?? []
    } else {
      if (typeof selfId !== 'string' || selfId === '') return []
      if (strictThread === true && !currentWorkId) return []
      calls = db.listCalls({
        status: 'done',
        deliveryStatus: 'delivered',
        callerBotId: selfId,
        roomId: null,
        rootWorkId: null,
        ...(strictThread === true ? { parentWorkId: currentWorkId } : {}),
        order: 'desc',
        limit,
      }) ?? []
    }
  } catch {
    return []
  }

  return calls
    .filter((call) => {
      if (!call || typeof call.calleeBotId !== 'string' || call.calleeBotId === '') return false
      if (call.status !== 'done' || call.deliveryStatus !== 'delivered') return false
      if (isExternal === true) {
        return call.rootWorkId === externalRootWorkId && !call.roomId
      }
      if (call.callerBotId !== selfId || call.rootWorkId) return false
      if (effectiveRoomId !== undefined) {
        if (call.roomId !== effectiveRoomId) return false
        if (hasGetWork) {
          if (call.parentWorkId) {
            const parentWork = db.getWork(call.parentWorkId)
            if (!parentWork || isExternalWork(rt, parentWork)) return false
            if (parentWork.roomId && parentWork.roomId !== effectiveRoomId) return false
          }
          if (call.childWorkId) {
            const childWork = db.getWork(call.childWorkId)
            if (isExternalWork(rt, childWork)) return false
          }
        }
        return true
      }
      if (call.roomId) return false
      if (strictThread === true && call.parentWorkId !== currentWorkId) return false
      if (hasGetWork) {
        if (typeof call.parentWorkId !== 'string' || call.parentWorkId === '') return false
        const parentWork = db.getWork(call.parentWorkId)
        if (!parentWork || parentWork.roomId || isExternalWork(rt, parentWork)) return false
        if (call.childWorkId) {
          const childWork = db.getWork(call.childWorkId)
          if (childWork?.roomId || isExternalWork(rt, childWork)) return false
        }
      }
      return true
    })
    .sort((a, b) => ((b.settledAt ?? b.createdAt ?? 0) - (a.settledAt ?? a.createdAt ?? 0)))
    .slice(0, limit)
}

function recentGoalTextsByBot(rt, opts = {}) {
  const byBot = new Map()
  const db = typeof rt?.existingCoordDb === 'function' ? rt.existingCoordDb() : rt?.coordDb
  if (!db || db.isClosed?.() || typeof db.listCalls !== 'function') return byBot
  // Strictly scope history to delivered goals in the caller's own context.
  // Never index result summaries (even redacted ones) to avoid side-channel leaks.
  const filtered = scopedDeliveredCalls(rt, { ...opts, strictThread: false, limit: RECENT_CALLS_USE_LIMIT })

  for (const call of filtered) {
    const work = call.childWorkId && typeof db.getWork === 'function'
      ? db.getWork(call.childWorkId)
      : undefined
    const snippet = [
      work?.title,
      work?.meta?.goal,
      call.meta?.goal,
    ].filter(part => typeof part === 'string' && part.trim() !== '').join(' ')
    if (snippet === '') continue
    let list = byBot.get(call.calleeBotId)
    if (!list) {
      list = []
      byBot.set(call.calleeBotId, list)
    }
    list.push(snippet)
  }
  return byBot
}

/**
 * Rank eligible candidate Bots for a task query (Latin identifiers/words and
 * CJK bigrams/phrases), penalizing matches in `routing.excludes` and boosting
 * Bots with thread affinity when they already match the query.
 */
export function rankBotsForQuery(rt, candidates, rawQuery, opts = {}) {
  const query = tokenizeQuery(rawQuery)
  if (!query.normalized || !Array.isArray(candidates) || candidates.length === 0) return []
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : DEFAULT_RANK_LIMIT
  const recentGoals = recentGoalTextsByBot(rt, opts)

  const scored = []
  for (const bot of candidates) {
    if (!plain(bot)) continue
    const card = buildBotCapabilityCard(rt, bot, opts)
    const expanded = expandPackSearchTexts(rt, bot)

    const dshNames = [
      ...card.tools,
      ...card.skills,
      ...card.mcp.flatMap(entry => [entry.server, `mcp:${entry.server}`, ...entry.tools]),
    ].join(' ')
    const sharedNames = [
      ...card.capabilities.map(item => item.name),
      ...card.packs.map(item => item.name),
      ...expanded.names,
    ].join(' ')
    const sharedDescs = [
      ...card.capabilities.map(item => item.description),
      ...card.packs.map(item => item.description),
      ...expanded.descriptions,
    ].filter(Boolean).join(' ')
    const folders = [card.workDir, ...card.extraDirs].filter(Boolean).join(' ')
    const goalText = (recentGoals.get(bot.id) ?? []).join(' ')

    const baseScore = scoreField(card.name, query, 6)
      + scoreField(card.handles, query, 5)
      + scoreField(card.role, query, 4)
      + scoreField(dshNames, query, 5)
      + scoreField(sharedNames, query, 4)
      + scoreField(sharedDescs, query, 3)
      + scoreField(typeof bot.instructions === 'string' ? bot.instructions : '', query, 2.5)
      + scoreField(folders, query, 2)
      + scoreField(goalText, query, 2.5)

    const excludePenalty = card.excludes ? scoreField(card.excludes, query, 4) : 0
    const fullQueryExcluded = Boolean(
      card.excludes
      && query.normalized.length >= 2
      && card.excludes.toLowerCase().includes(query.normalized),
    )
    let score = baseScore - excludePenalty - (fullQueryExcluded ? 12 : 0)
    if (baseScore > 0 && score > 0 && card.affinity) {
      score += AFFINITY_BOOST
    }
    if (score > 0) {
      scored.push({ bot, score, affinity: card.affinity })
    }
  }

  scored.sort((a, b) => (
    b.score - a.score
    || Number(b.affinity) - Number(a.affinity)
    || String(a.bot.name ?? '').localeCompare(String(b.bot.name ?? ''))
  ))
  return scored.slice(0, limit).map(entry => entry.bot)
}
