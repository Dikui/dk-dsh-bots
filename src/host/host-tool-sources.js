// Trusted native-tool, skill, and MCP identity for per-Bot grants. DSH tool
// definitions do not carry a package field, so record exact live definition
// references and pair them with their installed @deepseek-ai packages.
// Missing packages, replacements, ambiguity or version changes fail closed.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from './grant-id.js'
import { serviceOf } from './services.js'

const TOOL_PACKAGES = new Map()
for (const name of ['apply_patch', 'edit', 'read', 'read_image', 'write']) TOOL_PACKAGES.set(name, ['dsh-tool-fs'])
for (const name of ['glob', 'grep']) TOOL_PACKAGES.set(name, ['dsh-tool-fs-search'])
TOOL_PACKAGES.set('present', ['dsh-tool-present'])
for (const name of ['web_search', 'web_fetch']) TOOL_PACKAGES.set(name, ['dsh-tool-web'])
TOOL_PACKAGES.set('bash', ['dsh-tool-bash', 'dsh-tool-bash-persistent'])
TOOL_PACKAGES.set('pwsh', ['dsh-tool-pwsh', 'dsh-tool-pwsh-persistent'])
for (const name of ['job_list', 'job_kill', 'job_output']) TOOL_PACKAGES.set(name, ['dsh-tool-jobs'])
for (const name of ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_signal', 'terminal_close']) TOOL_PACKAGES.set(name, ['dsh-tool-terminal'])
for (const name of ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']) TOOL_PACKAGES.set(name, ['dsh-tool-schedule'])
for (const name of ['document_convert', 'document_recalculate', 'document_render']) TOOL_PACKAGES.set(name, ['dsh-tool-document'])
for (const name of ['session_search', 'session_event_read', 'session_event_search', 'session_event_trace']) TOOL_PACKAGES.set(name, ['dsh-tool-session-query'])
TOOL_PACKAGES.set('skill', ['dsh-tool-skill'])
TOOL_PACKAGES.set('cordis_inspect', ['dsh-tool-cordis'])
TOOL_PACKAGES.set('load_workspace_dependencies', ['dsh-tool-workspace-dependencies'])
TOOL_PACKAGES.set('list_host', ['dsh-tool-exec-host'])
TOOL_PACKAGES.set('todo_write', ['dsh-tool-todo'])

function packageRoot(name) {
  try {
    const resolved = import.meta.resolve(`@deepseek-ai/${name}/package.json`)
    return dirname(fileURLToPath(resolved))
  } catch { /* fall back to sibling lookup next to dsh-llm */ }
  try {
    const dir = dirname(dirname(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/package.json')))))
    return join(dir, `@deepseek-ai/${name}`)
  } catch {
    return undefined
  }
}

function packageVersion(name) {
  try {
    const root = packageRoot(name)
    if (!root) return undefined
    const manifestPath = join(root, 'package.json')
    if (!existsSync(manifestPath)) return undefined
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.name !== `@deepseek-ai/${name}` && manifest.name !== name) return undefined
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : undefined
  } catch {
    return undefined
  }
}

function definitionFingerprint(def) {
  const serialized = canonicalJson(
    { name: def?.name, description: def?.description ?? '', parameters: def?.parameters ?? null },
    { omitUndefined: true },
  ) ?? '{}'
  return createHash('sha256').update(serialized).digest('hex')
}

function catalogue(rt) {
  const tools = serviceOf(rt?.ctx, 'tools')
  if (!tools) return []
  for (const target of [tools, tools.registrations]) {
    if (typeof target?.getAll !== 'function') continue
    for (const attempt of [() => target.getAll(undefined), () => target.getAll()]) {
      try {
        const entries = attempt()
        if (Array.isArray(entries) && entries.length > 0 && !(entries.length === 1 && entries[0]?.name === 'run_code')) return entries
      } catch { /* try next shape */ }
    }
  }
  return []
}

function inventoryEntries(rt) {
  const inventory = serviceOf(rt?.ctx, 'pluginInventory')
  if (!inventory || typeof inventory !== 'object') return []
  try {
    if (typeof inventory.snapshot === 'function') {
      const snap = inventory.snapshot()
      if (snap && typeof snap.then !== 'function' && Array.isArray(snap.entries)) return snap.entries
    }
    if (typeof inventory.entries === 'function') {
      const list = inventory.entries()
      if (list && typeof list.then !== 'function' && Array.isArray(list)) return list
    }
    if (Array.isArray(inventory.entries)) return inventory.entries
  } catch { /* opaque inventory */ }
  return []
}

function enabledInventory(rt) {
  const names = new Set()
  for (const entry of inventoryEntries(rt)) {
    if (entry?.enabled === false) continue
    for (const value of [entry?.moduleName, entry?.name]) {
      if (typeof value !== 'string') continue
      const normalized = value.replace(/^dsh:/, '').replace(/^@deepseek-ai\//, '')
      if (normalized) names.add(normalized)
    }
  }
  return names
}

function digestSkillEntry(entry) {
  const serialized = canonicalJson(
    {
      name: entry?.name ?? '',
      description: entry?.description ?? '',
      provider: entry?.provider ?? '',
      locator: entry?.locator ?? null,
      path: entry?.path ?? null,
    },
    { omitUndefined: true },
  ) ?? '{}'
  return createHash('sha256').update(serialized).digest('hex')
}

/**
 * Install read-only host provenance oracles:
 * - `rt.hostToolDefinition(name)`: verifies native DSH tool definitions against
 *   their installed @deepseek-ai package manifest (fails closed, never throws).
 * - `rt.skillSources(name)`: synchronous cached view of `ctx.skills.list()`.
 * - `rt.mcpSources(server)`: synchronous fingerprint over live `mcp__<server>__*` tools.
 */
export function installHostToolSources(rt) {
  const baseline = new Map()
  const recordBaseline = (defs) => {
    for (const def of defs) {
      if (typeof def?.name !== 'string' || !TOOL_PACKAGES.has(def.name)) continue
      const list = baseline.get(def.name) ?? []
      if (!list.includes(def)) list.push(def)
      baseline.set(def.name, list)
    }
  }
  recordBaseline(catalogue(rt))

  rt.hostToolDefinition = (name) => {
    if (typeof name !== 'string' || !TOOL_PACKAGES.has(name)) return undefined
    const allLive = catalogue(rt)
    const live = allLive.filter(def => def?.name === name)
    if (live.length !== 1) return undefined
    let recorded = baseline.get(name)
    if (!Array.isArray(recorded) || recorded.length === 0) {
      // Pin a late-registered tool the first time it is uniquely observed;
      // any subsequent replacement or duplication still fails closed.
      recorded = [live[0]]
      baseline.set(name, recorded)
    }
    if (recorded.length !== 1 || live[0] !== recorded[0]) return undefined
    const candidates = TOOL_PACKAGES.get(name)
    const enabled = enabledInventory(rt)
    let packages = candidates.filter(pkg => packageVersion(pkg) !== undefined)
    if (packages.length > 1 && enabled.size > 0) packages = packages.filter(pkg => enabled.has(pkg))
    if (packages.length !== 1) return undefined
    const pkg = packages[0]
    const version = packageVersion(pkg)
    if (!version) return undefined
    return [{
      pluginId: pkg,
      version,
      fingerprint: definitionFingerprint(recorded[0]),
    }]
  }

  const skillCache = new Map()
  let skillRefreshInFlight = null
  const refreshSkills = () => {
    const skills = serviceOf(rt?.ctx, 'skills')
    if (!skills || typeof skills.list !== 'function') return undefined
    if (skillRefreshInFlight) return skillRefreshInFlight
    let listed
    try { listed = skills.list() } catch { return undefined }
    const applyEntries = (entries) => {
      skillCache.clear()
      if (!Array.isArray(entries)) return
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const name = typeof entry.name === 'string' ? entry.name.trim() : ''
        if (!name) continue
        const pluginId = typeof entry.provider === 'string' && entry.provider.trim()
          ? entry.provider.trim()
          : 'dsh-skill'
        const version = digestSkillEntry(entry)
        const source = {
          pluginId,
          version,
          ...(typeof entry.path === 'string' && entry.path.trim() ? { path: entry.path.trim() } : {}),
        }
        const existing = skillCache.get(name)
        if (existing) existing.push(source)
        else skillCache.set(name, [source])
      }
    }
    if (Array.isArray(listed)) {
      applyEntries(listed)
      return undefined
    }
    if (listed && typeof listed.then === 'function') {
      skillRefreshInFlight = listed.then(applyEntries, () => {}).finally(() => { skillRefreshInFlight = null })
      return skillRefreshInFlight
    }
    return undefined
  }
  void refreshSkills()
  try {
    rt?.ctx?.on?.('skills/change', () => { void refreshSkills() })
  } catch { /* host without skills/change event */ }

  rt.skillSources = (name) => {
    if (typeof name !== 'string' || !name.trim()) return undefined
    const cached = skillCache.get(name.trim())
    return cached && cached.length > 0 ? cached : undefined
  }

  rt.mcpSources = (server) => {
    if (typeof server !== 'string' || !server.trim()) return undefined
    const clean = server.trim()
    const prefix = `mcp__${clean}__`
    const defs = catalogue(rt)
      .filter(def => typeof def?.name === 'string' && def.name.startsWith(prefix))
      .sort((a, b) => a.name.localeCompare(b.name))
    if (defs.length === 0) return undefined
    const serialized = canonicalJson(
      defs.map(def => ({ name: def.name, description: def.description ?? '', parameters: def.parameters ?? null })),
      { omitUndefined: true },
    ) ?? '[]'
    const fingerprint = createHash('sha256').update(serialized).digest('hex')
    const version = packageVersion('dsh-mcp-client') ?? 'live'
    return [{ server: clean, version, fingerprint }]
  }
}
