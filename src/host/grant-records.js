// Long-lived per-Bot grants for DSH capability selections (`dsh:tool:<name>`,
// `dsh:skill:<name>`, `dsh:mcp:<server>:<runtimeTool>`, `dsh:mcp:<server>`).
//
// `bot.dshAccess.selected` stays the independent, explicitly approved list of exact
// IDs and is never widened by legacy `allow` rules. `bot.grantRecords` is the storage
// credential: one entry per selected ID with the non-sensitive digest of the trusted
// source and scope the user approved. `effectiveGrantIds` only returns IDs whose live
// `grantIdentity` still equals the stored one; anything that cannot be verified (the
// provider is gone, its source changed, its scope grew) grants nothing until the user
// approves it again. `bot.pendingLegacyIds` lists legacy selected IDs awaiting a human
// decision; they grant nothing and are not re-signed automatically.
import { createHash } from 'node:crypto'
import { HARD_CONFLICT_TOOLS, canonicalJson, isSubagentConflict, parseGrantId } from './grant-id.js'

export { canonicalJson, parseGrantId }

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value, max = 512) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function cleanStringList(value, max = 256) {
  if (!Array.isArray(value)) return undefined
  const out = new Set()
  for (const item of value) {
    const clean = cleanString(item, 512)
    if (clean === undefined) return undefined
    out.add(clean)
    if (out.size > max) return undefined
  }
  return [...out].sort()
}

function digest(value) {
  const text = canonicalJson(value)
  if (text === undefined) return undefined
  return createHash('sha256').update(text).digest('hex')
}

function cleanRange(range) {
  if (range === undefined || range === null) return undefined
  if (!plain(range)) return undefined
  const out = {}
  for (const field of ['min', 'max']) {
    if (range[field] === undefined) continue
    if (typeof range[field] !== 'number' || !Number.isFinite(range[field])) return undefined
    out[field] = range[field]
  }
  for (const field of ['enum', 'oneOf', 'within']) {
    if (range[field] === undefined) continue
    const list = cleanStringList(range[field])
    if (list === undefined) return undefined
    out[field] = list
  }
  for (const field of ['pattern', 'prefix', 'suffix', 'domain']) {
    if (range[field] === undefined) continue
    const text = cleanString(range[field], 256)
    if (text === undefined) return undefined
    out[field] = text
  }
  if (range.items !== undefined) {
    if (typeof range.items === 'string') out.items = range.items
    else if (Array.isArray(range.items) && range.items.every(v => typeof v === 'string')) out.items = cleanStringList(range.items)
    else return undefined
  }
  if (Object.keys(out).length === 0) return undefined
  return out
}

function cleanScope(scope) {
  if (scope === undefined || scope === null) return {}
  if (!plain(scope)) return undefined
  const out = {}
  for (const field of ['accounts', 'resources', 'actions', 'projects', 'tenants', 'orgs', 'repos', 'channels']) {
    if (scope[field] === undefined) continue
    const list = cleanStringList(scope[field], Infinity)
    if (list === undefined) return undefined
    out[field] = list
  }
  if (scope.range !== undefined) {
    const range = cleanRange(scope.range)
    if (range === undefined) return undefined
    out.range = range
  }
  if (scope.readOnly !== undefined) {
    if (typeof scope.readOnly !== 'boolean') return undefined
    out.readOnly = scope.readOnly
  }
  if (scope.write !== undefined) {
    if (typeof scope.write !== 'boolean') return undefined
    out.write = scope.write
  }
  if (scope.fullAccess === true) out.fullAccess = true
  return out
}

export function cleanSource(source) {
  if (!plain(source)) return undefined
  const out = {}
  for (const field of ['provider', 'pluginId', 'server', 'package', 'path', 'version', 'url', 'origin', 'fingerprint', 'account', 'workspaceId', 'tool', 'skill', 'runtimeToolName']) {
    if (source[field] === undefined) continue
    const text = cleanString(source[field], 512)
    if (text === undefined) return undefined
    out[field] = text
  }
  return out
}

export // Only a pinned fingerprint (version, content fingerprint, or local path) counts as
// a source identity; a free-form origin/URL string alone is not enough.
function sourceVerifiable(source) {
  if (!plain(source)) return false
  const provider = source.pluginId ?? source.server
  if (typeof provider !== 'string' || provider === '') return false
  return ['version', 'fingerprint', 'path'].some(field => typeof source[field] === 'string' && source[field] !== '')
}

// A single source object must name its provider and one verified fingerprint;
// extra fields (path, url) are kept but never truncated.
function singleSource(source, providerField) {
  const provider = source?.[providerField]
  if (typeof provider !== 'string' || provider === '') return undefined
  if (!['version', 'fingerprint', 'path'].some(field => typeof source[field] === 'string' && source[field] !== '')) return undefined
  return source
}

function hostToolSources(rt, name) {
  if (typeof rt?.toolSources === 'function') {
    const listed = rt.toolSources(name)
    if (Array.isArray(listed)) return listed
    if (listed === undefined) return trustedHostDefSource(rt, name)
    if (listed === null) return []
    return [listed]
  }
  return trustedHostDefSource(rt, name)
}

// A host-native tool definition can be verified only by its trusted definition
// reference: one registered definition carrying its own source/plugin metadata.
function trustedHostDefSource(rt, name) {
  if (typeof rt?.hostToolDefinition !== 'function') return undefined
  const def = rt.hostToolDefinition(name)
  if (!Array.isArray(def) || def.length === 0) return undefined
  return def
}

function hostToolSnapshot(rt, name) {
  const listed = hostToolSources(rt, name)
  if (!Array.isArray(listed) || listed.length !== 1) return undefined
  const item = listed[0]
  if (!plain(item)) return undefined
  const source = cleanSource({ tool: name, ...item })
  const scope = cleanScope(item.scope)
  if (!source || scope === undefined || !singleSource(source, 'pluginId') || !sourceVerifiable(source)) return undefined
  return { source, scope }
}

function skillSources(rt, name) {
  if (typeof rt?.skillSources === 'function') {
    const listed = rt.skillSources(name)
    if (Array.isArray(listed)) return listed
    if (listed === undefined) return undefined
    return [listed]
  }
  const list = rt?.state?.plugins?.skills
  if (Array.isArray(list)) {
    const matches = list.filter(item => item && typeof item === 'object' && (item.name === name || item.id === name || item.skill === name))
    if (matches.length > 0) return matches
  }
  return undefined
}

function skillSnapshot(rt, name) {
  const listed = skillSources(rt, name)
  if (!Array.isArray(listed) || listed.length !== 1) return undefined
  const item = listed[0]
  if (!plain(item)) return undefined
  const source = cleanSource({ ...item, skill: item.name ?? item.id ?? name })
  const scope = cleanScope(item.scope)
  if (!source || scope === undefined) return undefined
  source.skill = name
  if (!source.pluginId && source.package) source.pluginId = source.package
  if (!singleSource(source, 'pluginId') || !sourceVerifiable(source)) return undefined
  return { source, scope }
}

function mcpSources(rt, server) {
  if (typeof rt?.mcpSources === 'function') {
    const listed = rt.mcpSources(server)
    if (Array.isArray(listed)) return listed
    if (listed === undefined) return undefined
    return [listed]
  }
  const list = rt?.state?.plugins?.mcp
  if (Array.isArray(list)) return list.filter(item => item?.server === server || item?.name === server || item?.id === server)
  if (plain(list) && list[server] !== undefined) return [list[server]]
  return undefined
}

function mcpSnapshot(rt, server) {
  const listed = mcpSources(rt, server)
  if (!Array.isArray(listed) || listed.length !== 1) return undefined
  const item = listed[0]
  if (!plain(item)) return undefined
  const source = cleanSource({ ...item, server: item.server ?? server })
  const scope = cleanScope(item.scope)
  if (!source || scope === undefined) return undefined
  source.server = server
  if (!singleSource(source, 'server') || !sourceVerifiable(source)) return undefined
  return { source, scope }
}

/**
 * Live identity used for verification, honoring a host-injected `rt.grantIdentity`
 * hook (tests simulate a source change there) before computing it from sources.
 */
export function liveGrantIdentity(rt, id) {
  if (typeof rt?.grantIdentity === 'function') {
    const injected = rt.grantIdentity(id)
    if (injected !== undefined) return injected
  }
  return grantIdentity(rt, id)
}

/**
 * Stable, non-sensitive digest of the trusted source and scope of one selected ID as
 * seen live right now. A grant stays effective only while this value is unchanged;
 * when the provider is missing, its source changed, or its scope cannot be verified,
 * this returns undefined and the ID grants nothing until the user approves it again.
 */
export function grantIdentity(rt, id) {
  const parsed = parseGrantId(typeof id === 'string' ? id : id?.id)
  if (!parsed || !rt) return undefined
  let snapshot
  if (parsed.kind === 'tool') {
    if (HARD_CONFLICT_TOOLS.has(parsed.name) || isSubagentConflict(parsed.name)) return undefined
    snapshot = hostToolSnapshot(rt, parsed.name)
  } else if (parsed.kind === 'skill') {
    snapshot = skillSnapshot(rt, parsed.name)
  } else {
    snapshot = mcpSnapshot(rt, parsed.name)
    if (snapshot && parsed.tool !== undefined) {
      snapshot = { ...snapshot, source: { ...snapshot.source, runtimeToolName: parsed.tool } }
    }
  }
  if (!snapshot) return undefined
  const source = cleanSource(snapshot.source)
  const scope = cleanScope(snapshot.scope)
  if (!source || !scope) return undefined
  return digest({ v: 1, id: parsed.raw, kind: parsed.kind, name: parsed.name, source, scope })
}

/** Selected IDs as canonical strings, in order, deduplicated. */
export function selectedGrantIds(bot) {
  const selected = bot?.dshAccess?.selected
  if (!Array.isArray(selected)) return []
  const out = []
  const seen = new Set()
  for (const item of selected) {
    const parsed = parseGrantId(item)
    if (!parsed || seen.has(parsed.raw)) continue
    seen.add(parsed.raw)
    out.push(parsed.raw)
  }
  return out
}

function recordOf(bot, id) {
  const records = bot?.grantRecords
  if (!Array.isArray(records)) return undefined
  return records.find(record => record?.id === id)
}

/** Pending legacy IDs that are still selected and were never explicitly approved. */
export function pendingLegacyGrantIds(bot) {
  const selected = selectedGrantIds(bot)
  const raw = Array.isArray(bot?.pendingLegacyIds) ? bot.pendingLegacyIds : []
  const pending = new Set()
  for (const item of raw) {
    const parsed = parseGrantId(item)
    if (parsed) pending.add(parsed.raw)
  }
  const records = Array.isArray(bot?.grantRecords) ? bot.grantRecords : []
  for (const record of records) {
    if (record && record.identity === null && typeof record.id === 'string') pending.add(record.id)
  }
  return selected.filter(id => pending.has(id) && !(recordOf(bot, id) && typeof recordOf(bot, id).identity === 'string'))
}

/**
 * Independently effective grant IDs for a Bot: explicit `dshAccess.selected` IDs
 * whose stored source/scope digest equals the live `grantIdentity`. Legacy `allow`
 * rules never contribute, and `selected` alone is never trusted: a Bot without
 * `grantRecords` (a read-only reader, a pre-migration start, or any synthetic
 * fixture) gets nothing from `selected`.
 */
export function effectiveGrantIds(rt, bot) {
  if (!plain(bot)) return []
  const out = []
  const pending = new Set(pendingLegacyGrantIds(bot))
  const records = Array.isArray(bot.grantRecords) ? bot.grantRecords : []
  for (const id of selectedGrantIds(bot)) {
    if (pending.has(id)) continue
    const record = records.find(item => item?.id === id)
    if (!record || typeof record.identity !== 'string') continue
    const live = liveGrantIdentity(rt, id)
    if (live !== undefined && live === record.identity) out.push(id)
  }
  return out
}

/**
 * Validate and build the next `grantRecords` and `dshAccess` for an update.
 * Approved items that stay selected and whose stored digest is unchanged are kept
 * without silent re-signing; new or replaced IDs must have a live verifiable
 * identity right now (otherwise throws `code: 'grant/unverifiable'`). Returns
 * `{ pass, reject }` maps for callers that need partial decisions.
 */
export function prepareGrantUpdate(rt, bot, nextAccess = {}, { requireVerification = true } = {}) {
  const selected = selectedGrantIds({ dshAccess: nextAccess })
  const prevRecords = Array.isArray(bot?.grantRecords) ? bot.grantRecords.filter(record => record && typeof record.id === 'string') : []
  // IDs the user kept from a pending legacy list are not approved by a save.
  const prevPending = new Set(pendingLegacyGrantIds(bot))
  const listedPending = Array.isArray(bot?.pendingLegacyIds)
    ? bot.pendingLegacyIds.map(item => parseGrantId(item)?.raw).filter(Boolean)
    : []
  const records = []
  const pendingKept = []
  let changed = false
  for (const id of selected) {
    const existing = prevRecords.find(record => record.id === id)
    if (existing && typeof existing.identity === 'string') {
      records.push(structuredClone(existing))
      continue
    }
    if (listedPending.includes(id)) {
      records.push({ id, kind: parseGrantId(id)?.kind, identity: null, pending: true })
      pendingKept.push(id)
      if (!prevPending.has(id)) changed = true
      continue
    }
    const identity = liveGrantIdentity(rt, id)
    if (identity === undefined) {
      if (requireVerification) {
        throw Object.assign(new Error(`The source or scope of ${id} cannot be verified right now.`), { code: 'grant/unverifiable' })
      }
      records.push({ id, kind: parseGrantId(id)?.kind, identity: null, pending: true })
      changed = true
      continue
    }
    records.push({ id, kind: parseGrantId(id)?.kind, identity, grantVersion: 1, approvedAt: Date.now() })
    changed = true
  }
  for (const record of prevRecords) {
    if (selected.includes(record.id)) continue
    changed = true
  }
  const pendingIds = selected.filter(id => pendingKept.includes(id) || (prevPending.has(id) && !records.some(record => record.id === id)))
  const oldPending = Array.isArray(bot?.pendingLegacyIds) ? bot.pendingLegacyIds.filter(item => typeof item === 'string') : []
  if (JSON.stringify(oldPending) !== JSON.stringify(pendingIds)) changed = true
  // Compare against the records the Bot had before this update: an approval that
  // replaces a pending record is always a change, even when the prepared list then
  // matches the prepared base.
  const prevList = Array.isArray(bot?.grantRecords) ? bot.grantRecords : []
  const same = records.length === prevList.length
    && records.every((record, index) => {
      const prev = prevList[index]
      return prev && prev.id === record.id && prev.identity === record.identity
        && prev.grantVersion === record.grantVersion && prev.approvedAt === record.approvedAt
    })
  if (!same) changed = true
  return { records, pendingLegacyIds: pendingIds, changed }
}

/** Build one verified record for a pending legacy ID approval. */
export function approveGrantId(rt, id) {
  const parsed = parseGrantId(id)
  if (!parsed) throw Object.assign(new Error('Invalid grant id'), { code: 'grant/invalid' })
  const identity = liveGrantIdentity(rt, parsed.raw)
  if (identity === undefined) {
    throw Object.assign(new Error(`The source or scope of ${parsed.raw} cannot be verified right now.`), { code: 'grant/unverifiable' })
  }
  return { id: parsed.raw, kind: parsed.kind, identity, grantVersion: 1, approvedAt: Date.now() }
}

/**
 * Visible grant state for a Bot view: only IDs needing a user decision and which
 * selected IDs are currently effective. Storage credentials never leave the host.
 */
export function grantViewOf(rt, bot) {
  return {
    effectiveGrantIds: effectiveGrantIds(rt, bot),
    pendingLegacyIds: pendingLegacyGrantIds(bot),
  }
}

export const GRANT_RECORDS_VERSION = 1
