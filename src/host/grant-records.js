// Long-lived per-Bot grants for DSH capability selections (`dsh:tool:<name>`,
// `dsh:skill:<name>`, `dsh:mcp:<server>:<runtimeTool>`, `dsh:mcp:<server>`).
//
// `bot.dshAccess.selected` is the independent, explicitly approved list of exact
// IDs and is never widened by legacy `allow` rules or `mode: 'inherit'`.
// Non-conflict selections remain effective across host package updates and
// definition description changes without provenance/fingerprint gating.
import { canonicalJson, isDisallowedDshToolGrantName, parseGrantId } from './grant-id.js'

export { canonicalJson, parseGrantId }

export const GRANT_RECORDS_VERSION = 1
export const LEGACY_SHA256_RE = /^[0-9a-f]{64}$/

export function isValidGlobalToolGrantValue(id, value) {
  return value === true || value === id || (typeof value === 'string' && LEGACY_SHA256_RE.test(value))
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Canonical grant identity for one selected ID. Returns `undefined` for invalid
 * IDs, disallowed host-owned/conflict tools, or `dsh:tool:mcp__*` aliases;
 * otherwise returns the canonical ID string so approvals remain stable across
 * DSH upgrades and description edits.
 */
export function grantIdentity(_rt, id) {
  const parsed = parseGrantId(typeof id === 'string' ? id : id?.id)
  if (!parsed) return undefined
  if (parsed.kind === 'tool' && isDisallowedDshToolGrantName(parsed.name)) {
    return undefined
  }
  return parsed.raw
}

export function liveGrantIdentity(rt, id) {
  return grantIdentity(rt, id)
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

/** Legacy pending IDs are no longer held back behind provenance checks. */
export function pendingLegacyGrantIds() {
  return []
}

/**
 * Effective grant IDs for a Bot: explicit `dshAccess.selected` IDs excluding
 * invalid entries and hard-conflict tools. Legacy `allow` and `mode: 'inherit'`
 * never contribute here.
 */
export function effectiveGrantIds(rt, bot) {
  if (!plain(bot)) return []
  return selectedGrantIds(bot).filter(id => grantIdentity(rt, id) !== undefined)
}

/**
 * Validate and build the next `grantRecords` for an update. Preserves
 * `approvedAt` for already-approved entries and upgrades any legacy pending
 * entries that remain selected.
 */
export function prepareGrantUpdate(rt, bot, nextAccess = {}, { requireVerification = true } = {}) {
  const selected = selectedGrantIds({ dshAccess: nextAccess })
  const prevRecords = Array.isArray(bot?.grantRecords) ? bot.grantRecords.filter(record => record && typeof record.id === 'string') : []
  const records = []
  for (const id of selected) {
    const identity = grantIdentity(rt, id)
    if (identity === undefined) {
      if (requireVerification) {
        throw Object.assign(new Error(`The source or scope of ${id} cannot be verified right now.`), { code: 'grant/unverifiable' })
      }
      continue
    }
    const existing = prevRecords.find(record => record.id === id && typeof record.identity === 'string' && record.pending !== true)
    if (existing) {
      records.push({
        id,
        kind: parseGrantId(id)?.kind,
        identity,
        grantVersion: typeof existing.grantVersion === 'number' ? existing.grantVersion : GRANT_RECORDS_VERSION,
        ...(existing.approvedAt !== undefined ? { approvedAt: existing.approvedAt } : {}),
      })
      continue
    }
    records.push({ id, kind: parseGrantId(id)?.kind, identity, grantVersion: GRANT_RECORDS_VERSION, approvedAt: Date.now() })
  }
  const prevList = Array.isArray(bot?.grantRecords) ? bot.grantRecords : []
  const oldPending = Array.isArray(bot?.pendingLegacyIds) ? bot.pendingLegacyIds.filter(item => typeof item === 'string') : []
  const same = records.length === prevList.length
    && records.every((record, index) => {
      const prev = prevList[index]
      return prev && prev.id === record.id && prev.identity === record.identity
        && prev.pending !== true
        && prev.grantVersion === record.grantVersion && prev.approvedAt === record.approvedAt
    })
  const changed = !same || oldPending.length > 0
  return { records, pendingLegacyIds: [], changed }
}

/** Build one verified record for a grant ID approval. */
export function approveGrantId(rt, id) {
  const parsed = parseGrantId(id)
  if (!parsed || grantIdentity(rt, parsed.raw) === undefined) {
    throw Object.assign(new Error('Invalid grant id'), { code: 'grant/invalid' })
  }
  return { id: parsed.raw, kind: parsed.kind, identity: parsed.raw, grantVersion: GRANT_RECORDS_VERSION, approvedAt: Date.now() }
}

/** Visible grant state for a Bot view. */
export function grantViewOf(rt, bot) {
  return {
    effectiveGrantIds: effectiveGrantIds(rt, bot),
    pendingLegacyIds: [],
  }
}
