// Per-member extension grants for Bot-owned capabilities (MCP tools, capability
// skills and capability packs), separate from the host DSH grant records.
//
// Mounting a capability or loading a pack never grants anything: every member is
// authorized only while its approved snapshot (`bot.extensionGrants`) carries the
// same member key and the same source digest as the member live right now. A
// missing or changed digest (new member, same name from another source, edited
// content, switched transport/command/url/headers) grants nothing. Every check
// reads the current policy and mount state, so a detach, revoke or unload takes
// effect on the very next call even mid-turn.
import { createHash } from 'node:crypto'
import { canonicalJson } from './grant-id.js'

export const EXTENSION_GRANTS_VERSION = 1

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function extensionDigest(value) {
  const text = canonicalJson(value, { omitUndefined: true })
  if (text === undefined) return undefined
  return createHash('sha256').update(text).digest('hex')
}

// One source digest for one Bot-local MCP config (no secrets: hashes key names
// and values of env/headers alongside transport, endpoint identity, account and
// project scope). Exact connection changes (command/url/args/env/headers) or an
// account switch change the digest and stop existing member grants until approved again.
export function mcpSourceOf(item, bot) {
  const endpoint = item.transport === 'stdio'
    ? {
      command: item.command ?? '',
      args: Array.isArray(item.args) ? item.args : [],
      env: Object.entries(item.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    }
    : {
      url: item.url ?? '',
      headers: Object.entries(item.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    }
  return {
    capability: item.name,
    transport: item.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
    endpoint,
    ...(typeof item.account === 'string' && item.account !== '' ? { account: item.account } : {}),
    ...(Array.isArray(item.projects) && item.projects.length > 0 ? { scope: [...new Set(item.projects)].sort() } : {}),
    createdAt: item.createdAt ?? null,
    createdBy: item.createdBy ?? bot.id,
  }
}

export function mcpSourceHash(item, bot) {
  const text = canonicalJson(mcpSourceOf(item, bot))
  return text === undefined ? undefined : createHash('sha256').update(text).digest('hex')
}

export function deniedMcpTools(bot) {
  const keys = bot.extensionGrants?.deniedMcpTools
  return Array.isArray(keys) ? keys : []
}

export function extensionGrantsWithMembers(bot, members, denied = deniedMcpTools(bot)) {
  return { version: EXTENSION_GRANTS_VERSION, members, ...(denied.length ? { deniedMcpTools: denied } : {}) }
}

// Older versions consumed the source approval on first mount. Recover it
// only from a tool whose stored grant proves this exact MCP configuration.
export function migrateMcpSourceApprovals(state) {
  const lib = state.capabilities.items
  for (const bot of Object.values(state.bots)) {
    for (const [key, grant] of Object.entries(bot.extensionGrants?.members ?? {})) {
      const name = grant?.capability
      if (grant?.kind !== 'mcp-tool' || !key.startsWith(`mcp__${name}__`)) continue
      if (!bot.capabilities?.includes(name) || bot.approvedCapabilitySources?.[name]) continue
      const item = Object.hasOwn(lib, name) ? lib[name] : undefined
      if (item?.kind !== 'mcp' || item.name !== name) continue
      const source = mcpSourceOf(item, bot)
      const member = { kind: 'mcp-tool', capability: name, toolName: key, source, account: source.account, scope: source.scope }
      if (decideExtensionMember(bot, member) !== true) continue
      const hash = mcpSourceHash(item, bot)
      if (hash) (bot.approvedCapabilitySources ??= {})[name] = hash
    }
    // Old versions stored revocations and unreviewed discoveries identically.
    // Never treat an existing pending entry as a newly discovered tool.
    const denied = new Set(deniedMcpTools(bot))
    for (const [key, entry] of Object.entries(bot.pendingExtensionGrants ?? {})) {
      const name = entry?.capability
      if (entry?.kind !== 'mcp-tool' || !key.startsWith(`mcp__${name}__`)) continue
      if (bot.capabilities?.includes(name) && lib[name]?.kind === 'mcp') denied.add(key)
    }
    if (denied.size) bot.extensionGrants = extensionGrantsWithMembers(bot, grantsOf(bot) ?? {}, [...denied])
  }
}

/** Member key of one capability member: MCP runtime tool, or skill name. */
export function extensionMemberKey(member) {
  if (!plain(member)) return undefined
  if (member.kind === 'mcp-tool' && typeof member.toolName === 'string' && member.toolName !== '') return member.toolName
  if (member.kind === 'skill' && typeof member.name === 'string' && member.name !== '') return member.name
  return undefined
}

/** Source digest of one live member. */
export function extensionSourceDigest(member) {
  if (!plain(member)) return undefined
  const key = extensionMemberKey(member)
  if (key === undefined) return undefined
  if (member.kind === 'mcp-tool') {
    const source = plain(member.source) ? member.source : undefined
    return extensionDigest({
      v: EXTENSION_GRANTS_VERSION,
      kind: 'mcp-tool',
      capability: member.capability ?? '',
      server: member.server ?? member.capability ?? '',
      toolName: key,
      sourceType: member.sourceType === 'plugin' ? 'plugin' : (member.sourceType === 'connector' ? 'connector' : 'capability'),
      source: source ?? member.source ?? '',
      account: member.account ?? null,
      scope: member.scope ?? null,
    })
  }
  if (member.kind === 'skill') {
    const source = plain(member.source) ? member.source : undefined
    return extensionDigest({
      v: EXTENSION_GRANTS_VERSION,
      kind: 'skill',
      capability: member.capability ?? key,
      name: key,
      description: member.description ?? '',
      content: typeof member.contentDigest === 'string' && /^[0-9a-f]{64}$/.test(member.contentDigest)
        ? member.contentDigest
        : createHash('sha256').update(String(member.content ?? '')).digest('hex'),
      source: source ?? member.source ?? 'custom',
      locator: member.locator ?? null,
      resourceBase: member.resourceBase ?? null,
    })
  }
  return undefined
}

export function extensionMemberDigest(member) {
  // One canonical digest function for both decision and snapshot/approval:
  // reuse the exact shape extensionSourceDigest hashes.
  return extensionSourceDigest(member)
}

function grantsOf(bot) {
  const grants = bot?.extensionGrants
  if (!plain(grants)) return undefined
  return plain(grants.members) ? grants.members : undefined
}

/**
 * Whether the Bot's stored extension grants carry an approved snapshot for `member`
 * whose source digest equals the member live right now.
 */
export function isExtensionMemberGranted(bot, member) {
  const members = grantsOf(bot)
  if (!members) return false
  const key = extensionMemberKey(member)
  if (key === undefined) return false
  const stored = Object.hasOwn(members, key) ? members[key] : undefined
  if (!plain(stored) || stored.kind !== member.kind) return false
  if (stored.capability !== (member.capability ?? '')) return false
  if (typeof stored.digest !== 'string' || stored.digest === '') return false
  const live = extensionSourceDigest(member)
  return live !== undefined && live === stored.digest
}

/** Decide one live member: `true` granted, `false` needs approval, `undefined` when not verifiable. */
export function decideExtensionMember(bot, member, options = {}) {
  if (!plain(member)) return undefined
  const key = extensionMemberKey(member)
  if (key === undefined) return undefined
  const live = extensionSourceDigest(member)
  if (live === undefined) return undefined
  if (typeof options.afterCheck === 'function') options.afterCheck(member)
  const members = grantsOf(bot)
  if (!members || !Object.hasOwn(members, key)) return false
  const stored = members[key]
  if (!plain(stored) || stored.kind !== member.kind) return false
  if (stored.capability !== (member.capability ?? '')) return false
  if (typeof stored.digest !== 'string' || stored.digest === '') return false
  return stored.digest === live
}

function blockedNamesFor(rt) {
  const team = Array.isArray(rt?.state?.capabilities?.disabledNames)
    ? rt.state.capabilities.disabledNames.filter(name => typeof name === 'string' && name !== '')
    : []
  return new Set(team)
}

/**
 * Snapshot the members a Bot is attached to right now, for the user to review and
 * approve. Only exists in state; nothing becomes effective until `approve` runs.
 * Returns `{ members, pending, preview }`: `pending` are current members without a
 * matching approved grant, `preview` includes the exact keys and digests to approve.
 */
export function extensionGrantCandidates(rt, botId) {
  const bot = typeof botId === 'string' && botId !== ''
    ? (rt?.botOf?.(botId) ?? rt?.state?.bots?.[botId])
    : undefined
  if (!bot) return undefined
  const listed = typeof rt?.extensionMembersOf === 'function' ? rt.extensionMembersOf(botId) : []
  const blocked = blockedNamesFor(rt)
  const members = Array.isArray(listed) ? listed.filter(member => member && !blocked.has(member.capability)) : []
  const pending = []
  const current = []
  for (const member of members) {
    if (decideExtensionMember(bot, member) === true) {
      current.push({ key: extensionMemberKey(member), kind: member.kind, capability: member.capability ?? '' })
      continue
    }
    pending.push({
      key: extensionMemberKey(member),
      kind: member.kind,
      capability: member.capability ?? '',
      digest: extensionSourceDigest(member),
      source: member.sourceType === 'plugin' ? 'plugin' : (member.sourceType === 'connector' ? 'connector' : 'capability'),
      sourceType: member.sourceType === 'plugin' || member.sourceType === 'connector' ? member.sourceType : undefined,
      ...(member.kind === 'skill' ? { name: member.name } : { toolName: member.toolName }),
    })
  }
  return { members: current, pending }
}

function extensionPendingRecord(rt, botId) {
  const bot = typeof botId === 'string' && botId !== ''
    ? (rt?.state?.bots?.[botId] ?? rt?.botOf?.(botId))
    : undefined
  const stored = bot?.pendingExtensionGrants
  if (!plain(stored)) return {}
  // Stored directly as a key -> entry map; older/malformed shapes are ignored.
  return Object.fromEntries(Object.entries(stored).filter(([, value]) => plain(value) && typeof value.key === 'string' && value.key !== ''))
}

/**
 * Merge persisted pending discoveries (members seen mounted but not yet decided)
 * into the live candidate snapshot, and return only public, secret-free fields.
 */
export function extensionGrantSummary(rt, botId) {
  const live = extensionGrantCandidates(rt, botId)
  if (!live) return undefined
  const bot = typeof botId === 'string' && botId !== ''
    ? (rt?.botOf?.(botId) ?? rt?.state?.bots?.[botId])
    : undefined
  const approvedMembers = grantsOf(bot)
  const stored = extensionPendingRecord(rt, botId)
  const pending = [...live.pending]
  if (approvedMembers) {
    for (const liveEntry of pending) {
      const prevApproved = Object.hasOwn(approvedMembers, liveEntry.key) ? approvedMembers[liveEntry.key] : undefined
      if (
        plain(prevApproved)
        && prevApproved.kind === liveEntry.kind
        && prevApproved.capability === (liveEntry.capability ?? '')
        && typeof prevApproved.digest === 'string'
        && prevApproved.digest !== ''
        && typeof liveEntry.digest === 'string'
        && prevApproved.digest !== liveEntry.digest
      ) {
        liveEntry.changed = true
      }
    }
  }
  const seenKeys = new Set(pending.map(entry => entry.key))
  for (const [key, entry] of Object.entries(stored)) {
    const clean = sanitizeEntry(entry)
    if (!clean) continue
    if (seenKeys.has(key)) {
      // A stored pending snapshot whose approved digest no longer matches the
      // live member (same key, changed source): keep it reviewable but marked
      // as changed so the UI can ask for a fresh approval.
      const liveEntry = pending.find(candidate => candidate.key === key)
      if (liveEntry && typeof liveEntry.digest === 'string' && clean.digest !== undefined && clean.digest !== liveEntry.digest) liveEntry.changed = true
      continue
    }
    seenKeys.add(key)
    pending.push({
      key,
      kind: clean.kind,
      capability: clean.capability,
      digest: clean.digest,
      ...(clean.kind === 'skill' ? { name: key } : { toolName: key }),
      ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
      missing: true,
    })
  }
  return {
    members: live.members,
    pending: pending.map(entry => ({
      key: entry.key,
      kind: entry.kind,
      capability: entry.capability,
      ...(entry.kind === 'skill' ? { name: entry.name ?? entry.key } : { toolName: entry.toolName ?? entry.key }),
      ...(entry.source ? { source: entry.source } : {}),
      ...(entry.missing ? { missing: true } : {}),
      ...(entry.changed ? { changed: true } : {}),
      ...(typeof entry.digest === 'string' && /^[0-9a-f]{64}$/.test(entry.digest) ? { digest: entry.digest } : {}),
    })),
  }
}

function sanitizeEntry(entry) {
  if (!plain(entry)) return undefined
  if (typeof entry.key !== 'string' || entry.key === '') return undefined
  if (entry.kind !== 'mcp-tool' && entry.kind !== 'skill') return undefined
  // An approval of a persisted pending snapshot must name the exact source
  // digest that was reviewed; a row without a valid digest is not reviewable.
  if (typeof entry.digest !== 'string' || !/^[0-9a-f]{64}$/.test(entry.digest)) return undefined
  return {
    key: entry.key,
    kind: entry.kind,
    capability: typeof entry.capability === 'string' ? entry.capability : '',
    digest: entry.digest,
    ...(typeof entry.source === 'string' && entry.source !== '' ? { source: entry.source } : {}),
    ...(typeof entry.toolName === 'string' && entry.toolName !== '' ? { toolName: entry.toolName } : {}),
    ...(typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name } : {}),
  }
}

/**
 * Build the next `extensionGrants` after the user approves the listed members.
 * An approved entry keeps the digest of the member live at approval time; a member
 * whose digest changed after the approval no longer matches and stays pending.
 * Entries not listed keep their previous approval only while their member is still
 * attached (members that disappeared are dropped, so a later re-add needs approval).
 */
export function applyExtensionGrantDecision(rt, botId, { approve = [], deny = [] } = {}) {
  const bot = typeof botId === 'string' && botId !== ''
    ? (rt?.state?.bots?.[botId] ?? rt?.botOf?.(botId))
    : undefined
  if (!bot) throw Object.assign(new Error(`Bot not found: ${botId}`), { code: 'extension/bot-not-found' })
  const blocked = new Set(Array.isArray(rt?.state?.capabilities?.disabledNames) ? rt.state.capabilities.disabledNames : [])
  const listed = typeof rt?.extensionMembersOf === 'function' ? rt.extensionMembersOf(botId) : []
  const members = (Array.isArray(listed) ? listed : []).filter(member => !member?.capability || !blocked.has(member.capability))
  const byKey = new Map()
  for (const member of members) {
    const key = extensionMemberKey(member)
    if (key === undefined) continue
    byKey.set(key, member)
  }
  const previous = plain(bot.extensionGrants) && plain(bot.extensionGrants.members) ? bot.extensionGrants.members : {}
  const pendingStored = plain(bot?.pendingExtensionGrants) ? bot.pendingExtensionGrants : {}
  const approveList = (Array.isArray(approve) ? approve : [])
    .map((entry) => {
      if (typeof entry === 'string' && entry !== '') {
        const stored = plain(pendingStored[entry]) ? pendingStored[entry] : undefined
        return { ...(stored ?? {}), key: entry }
      }
      if (plain(entry) && typeof entry.key === 'string' && entry.kind === undefined) {
        const stored = plain(pendingStored[entry.key]) ? pendingStored[entry.key] : undefined
        return { ...(stored ?? {}), ...entry }
      }
      return entry
    })
  // An approve entry may name a member by key alone (the UI approves a live
  // row); a digest, when given, is verified against the live member below.
  const decideSet = new Set()
  for (const entry of approveList) {
    if (typeof entry?.key === 'string' && entry.key !== '') decideSet.add(entry.key)
    else {
      const clean = sanitizeEntry(entry)
      if (clean) decideSet.add(clean.key)
    }
  }
  const denySet = new Set()
  for (const entry of Array.isArray(deny) ? deny : []) {
    const clean = sanitizeEntry(entry)
    if (clean) denySet.add(clean.key)
    else if (typeof entry === 'string' && entry !== '') denySet.add(entry)
  }
  const next = {}
  const sourcesMatch = (entry, live) => (entry.kind !== 'mcp-tool'
    || (entry.capability ?? '') === (live.capability ?? ''))
  for (const [key, stored] of Object.entries(previous)) {
    if (denySet.has(key)) continue
    if (!byKey.has(key)) continue
    if (decideSet.has(key)) continue
    const clean = sanitizeEntry(stored)
    if (!clean) continue
    if (clean.key !== key) continue
    const live = byKey.get(key)
    if (!sourcesMatch(clean, live)) continue
    if (extensionSourceDigest(live) !== clean.digest) continue
    next[key] = { ...clean, approvedAt: stored.approvedAt ?? Date.now() }
  }
  for (const rawEntry of approveList) {
    const clean = sanitizeEntry(rawEntry)
    if (!clean) {
      // Only genuine bare-key approvals (a string, or an object specifying only
      // `key`) resolve the live member directly. Malformed objects that supplied
      // kind/capability/digest/server/source must be rejected rather than auto-approved.
      const isBareKey = typeof rawEntry === 'string'
        || (plain(rawEntry)
          && typeof rawEntry.key === 'string'
          && rawEntry.kind === undefined
          && rawEntry.capability === undefined
          && rawEntry.digest === undefined
          && rawEntry.server === undefined
          && rawEntry.source === undefined)
      if (!isBareKey) continue
      const key = typeof rawEntry === 'string' ? rawEntry : rawEntry.key
      if (!key || denySet.has(key)) continue
      const live = byKey.get(key)
      if (!live) continue
      const liveDigest = extensionSourceDigest(live)
      if (liveDigest === undefined) continue
      next[key] = {
        key, kind: live.kind, capability: live.capability ?? '',
        digest: liveDigest, approvedAt: Date.now(),
      }
      continue
    }
    if (denySet.has(clean.key)) continue
    const live = byKey.get(clean.key)
    if (!live) continue
    // A presented row must describe the member live right now: same kind,
    // same capability/server; the member must also carry a verifiable digest.
    if (clean.kind !== live.kind) continue
    if (!sourcesMatch(clean, live)) continue
    const liveDigest = extensionSourceDigest(live)
    if (liveDigest === undefined) continue
    // A reviewer-supplied digest must match the exact snapshot that was shown.
    // A bare key (no stored reviewed snapshot) approves the live member; the
    // digest is recorded, so a later source change still requires new approval.
    if (clean.digest !== undefined && clean.digest !== liveDigest) continue
    const { digest: _presented, ...rest } = clean
    next[clean.key] = { ...rest, digest: liveDigest, approvedAt: Date.now() }
  }
  const denied = new Set(deniedMcpTools(bot))
  for (const key of denySet) {
    const member = byKey.get(key) ?? previous[key] ?? pendingStored[key]
    if (member?.kind === 'mcp-tool' && member.capability && key.startsWith(`mcp__${member.capability}__`)) denied.add(key)
  }
  // Only a successful, source-checked decision can remove an exception.
  for (const key of decideSet) if (next[key]?.kind === 'mcp-tool') denied.delete(key)
  return extensionGrantsWithMembers(bot, next, [...denied])
}

/**
 * Decide whether a Bot-owned extension member named by a tool belongs to this Bot
 * and is granted. Returns `true` (granted), `false` (Bot-owned but not granted),
 * or `undefined` (not a Bot-owned extension tool).
 */
export function botExtensionDecision(rt, sessionId, toolName, options = {}) {
  if (typeof toolName !== 'string' || toolName === '') return undefined
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof rt?.isBotSession === 'function' && !rt.isBotSession(sessionId)) return undefined
  const botId = typeof rt?.selfOf === 'function' ? rt.selfOf(sessionId) : undefined
  if (typeof botId !== 'string' || botId === '') return undefined
  const bot = rt?.state?.bots?.[botId] ?? rt?.botOf?.(botId)
  if (!bot) return undefined
  const member = typeof rt?.botCapabilityToolMember === 'function'
    ? rt.botCapabilityToolMember(sessionId, toolName)
    : undefined
  if (!member) return undefined
  if (typeof options?.afterCheck === 'function') options.afterCheck(member)
  return decideExtensionMember(bot, member) === true
}

/** Whether a Bot-owned capability skill requested by name is granted right now. */
export function botCapabilitySkillDecision(rt, sessionId, skillName) {
  if (typeof skillName !== 'string' || skillName === '') return undefined
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof rt?.isBotSession === 'function' && !rt.isBotSession(sessionId)) return undefined
  const botId = typeof rt?.selfOf === 'function' ? rt.selfOf(sessionId) : undefined
  if (typeof botId !== 'string' || botId === '') return undefined
  const bot = rt?.botOf?.(botId) ?? rt?.state?.bots?.[botId]
  if (!bot) return undefined
  const member = typeof rt?.botCapabilitySkillMember === 'function'
    ? rt.botCapabilitySkillMember(sessionId, skillName)
    : undefined
  if (!member) return undefined
  return decideExtensionMember(bot, member) === true
}
