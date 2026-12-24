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
import { HARD_CONFLICT_TOOLS, normalizeDshAccess } from './bot-access-policy.js'

const PREFIXES = Object.freeze([
  ['dsh:tool:', 'tool'],
  ['dsh:skill:', 'skill'],
  ['dsh:mcp:', 'mcp'],
])

/** Parse one canonical selected id into `{ raw, kind, name, tool }` or undefined. */
export function parseGrantId(raw) {
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  if (id === '') return undefined
  for (const [prefix, kind] of PREFIXES) {
    if (!id.startsWith(prefix)) continue
    const rest = id.slice(prefix.length)
    if (rest === '' || /\s/.test(rest)) return undefined
    if (kind === 'mcp') {
      const sep = rest.indexOf(':')
      if (sep === -1) return { raw: id, kind: 'mcp', name: rest }
      const server = rest.slice(0, sep)
      const tool = rest.slice(sep + 1)
      if (server === '' || tool === '' || !tool.startsWith(`mcp__${server}__`)) return undefined
      return { raw: id, kind: 'mcp', name: server, tool }
    }
    return { raw: id, kind, name: rest }
  }
  return undefined
}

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
    if (out.size >= max) return undefined
  }
  return [...out].sort()
}

/** Deterministic JSON with sorted object keys; undefined when not JSON-safe. */
export function canonicalJson(value) {
  const seen = new Set()
  const walk = (item) => {
    if (item === null) return 'null'
    const type = typeof item
    if (type === 'string' || type === 'boolean') return JSON.stringify(item)
    if (type === 'number') return Number.isFinite(item) ? JSON.stringify(item) : undefined
    if (type !== 'object') return undefined
    if (seen.has(item)) return undefined
    seen.add(item)
    let out
    if (Array.isArray(item)) {
      const parts = []
      for (const child of item) {
        const text = walk(child)
        if (text === undefined) { seen.delete(item); return undefined }
        parts.push(text)
      }
      out = `[${parts.join(',')}]`
    } else {
      const parts = []
      for (const key of Object.keys(item).sort()) {
        const text = walk(item[key])
        if (text === undefined) { seen.delete(item); return undefined }
        parts.push(`${JSON.stringify(key)}:${text}`)
      }
      out = `{${parts.join(',')}}`
    }
    seen.delete(item)
    return out
  }
  return walk(value)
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

function service(rt, name) {
  try {
    const found = rt?.ctx?.get?.(name)
    if (found !== undefined) return found
  } catch { /* disposed context */ }
  try {
    return rt?.ctx?.[name]
  } catch {
    return undefined
  }
}

function sanitizeToolDefs(rt) {
  const tools = service(rt, 'tools')
  if (!tools) return undefined
  const readFrom = (target) => {
    if (!target || typeof target.getAll !== 'function') return undefined
    for (const attempt of [() => target.getAll(), () => target.getAll(undefined)]) {
      try {
        const listed = attempt()
        if (Array.isArray(listed)) return listed
      } catch { /* try explicit-argument form */ }
    }
    return undefined
  }
  const direct = readFrom(tools)
  if (direct !== undefined && !(direct.length === 1 && direct[0]?.name === 'run_code')) return direct
  const registered = readFrom(tools.registrations)
  return registered ?? direct
}

function hostToolSources(rt, name) {
  if (typeof rt?.toolSources === 'function') {
    const listed = rt.toolSources(name)
    if (Array.isArray(listed)) return listed
    if (listed === undefined) return undefined
    if (listed === null) return []
    return [listed]
  }
  if (typeof rt?.grantToolSource === 'function') {
    const one = rt.grantToolSource(name)
    if (one === undefined || one === null) return undefined
    return [one]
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
  if (!Array.isArray(listed) || listed.length === 0) return undefined
  if (listed.length !== 1) return undefined
  const clean = listed.map(item => cleanSource(typeof item === 'string' ? { pluginId: 'host', kind: item } : item))
  if (clean.some(item => item === undefined)) return undefined
  const scopes = listed.map(item => cleanScope(item?.scope))
  if (scopes.some(scope => scope === undefined)) return undefined
  if (clean.length === 1) {
    const source = { tool: name, ...clean[0] }
    if (!singleSource(source, 'pluginId') || !sourceVerifiable(source)) return undefined
    return { source, scope: scopes[0] }
  }
  // More than one live registration for the same name cannot be pinned to one
  // trusted source: refuse (a dynamic same-name swap would otherwise pass).
  return undefined
}

function skillSources(rt, name) {
  if (typeof rt?.skillSources === 'function') {
    const listed = rt.skillSources(name)
    if (Array.isArray(listed)) return listed
    if (listed === undefined) return undefined
    return [listed]
  }
  if (typeof rt?.grantSkillSource === 'function') {
    const one = rt.grantSkillSource(name)
    if (one === undefined || one === null) return undefined
    return [one]
  }
  const lists = [rt?.catalogSkills?.(), rt?.globalSkills, rt?.state?.plugins?.skills]
  try { lists.push(service(rt, 'skills')?.list?.()) } catch { /* optional */ }
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    const matches = list.filter(item => (typeof item === 'string' ? item === name : item?.name === name || item?.id === name || item?.skill === name))
    if (matches.length > 0) return matches
  }
  return undefined
}

function skillSnapshot(rt, name) {
  const listed = skillSources(rt, name)
  if (!Array.isArray(listed) || listed.length !== 1) return undefined
  const clean = listed.map(item => cleanSource(typeof item === 'string' ? { package: 'host', skill: item } : { ...item, skill: item?.name ?? item?.id ?? name }))
  if (clean.some(item => item === undefined)) return undefined
  const scopes = listed.map(item => cleanScope(item?.scope))
  if (scopes.some(scope => scope === undefined)) return undefined
  if (clean.length === 1) {
    const source = { ...clean[0], skill: name }
    if (!source.pluginId && source.package) source.pluginId = source.package
    if (!singleSource(source, 'pluginId') || !sourceVerifiable(source)) return undefined
    return { source, scope: scopes[0] }
  }
  return undefined
}

function mcpSources(rt, server) {
  if (typeof rt?.mcpSources === 'function') {
    const listed = rt.mcpSources(server)
    if (Array.isArray(listed)) return listed
    if (listed === undefined) return undefined
    return [listed]
  }
  if (typeof rt?.grantMcpSource === 'function') {
    const one = rt.grantMcpSource(server)
    if (one === undefined || one === null) return undefined
    return [one]
  }
  const collect = (list) => {
    if (Array.isArray(list)) return list.filter(item => item?.server === server || item?.name === server || item?.id === server)
    if (plain(list)) return list[server] === undefined ? undefined : [list[server]]
    return undefined
  }
  const lists = [rt?.mcpServers, rt?.state?.plugins?.mcp]
  try { lists.push(service(rt, 'mcpServers')) } catch { /* optional */ }
  for (const list of lists) {
    const found = collect(list)
    if (found !== undefined) return found
  }
  return undefined
}

function mcpSnapshot(rt, server) {
  const listed = mcpSources(rt, server)
  if (!Array.isArray(listed) || listed.length !== 1) return undefined
  const clean = listed.map(item => cleanSource(typeof item === 'string' ? { server, origin: item } : { ...item, server: item?.server ?? server }))
  if (clean.some(item => item === undefined)) return undefined
  const scopes = listed.map(item => cleanScope(item?.scope))
  if (scopes.some(scope => scope === undefined)) return undefined
  if (clean.length === 1) {
    const source = { ...clean[0], server }
    if (!singleSource(source, 'server') || !sourceVerifiable(source)) return undefined
    return { source, scope: scopes[0] }
  }
  return undefined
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
    if (HARD_CONFLICT_TOOLS.has(parsed.name)) return undefined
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
    const identity = grantIdentity(rt, id)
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
  const identity = grantIdentity(rt, parsed.raw)
  if (identity === undefined) {
    throw Object.assign(new Error(`The source or scope of ${parsed.raw} cannot be verified right now.`), { code: 'grant/unverifiable' })
  }
  return { id: parsed.raw, kind: parsed.kind, identity, grantVersion: 1, approvedAt: Date.now() }
}

/** Normalize access for storage while keeping selected IDs exact. */
export function accessWithSelection(access) {
  return normalizeDshAccess(access)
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
