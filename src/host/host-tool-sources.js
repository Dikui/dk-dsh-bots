// Trusted native-tool identity for per-Bot grants. DSH tool definitions do not
// carry a package field, so record the exact live definition references when
// this plugin starts and pair them with their installed @deepseek-ai packages.
// A later replacement, ambiguity or version change fails closed.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

function packageRoot(name) {
  const prefix = '@deepseek-ai/'
  const dir = dirname(dirname(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/package.json')))))
  return join(dir, `${prefix}${name}`)
}

function canonical(value, seen = new Set()) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value !== 'object') return 'null'
  if (seen.has(value)) return 'null'
  seen.add(value)
  const out = Array.isArray(value)
    ? `[${value.map(item => canonical(item, seen)).join(',')}]`
    : `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key], seen)}`).join(',')}}`
  seen.delete(value)
  return out
}

function definitionFingerprint(def) {
  return createHash('sha256').update(canonical({ name: def?.name, description: def?.description ?? '', parameters: def?.parameters ?? null })).digest('hex')
}

function catalogue(rt) {
  const tools = serviceOf(rt?.ctx, 'tools')
  if (!tools) return []
  for (const target of [tools, tools.registrations]) {
    if (typeof target?.getAll !== 'function') continue
    try {
      const entries = target.getAll(undefined)
      if (Array.isArray(entries) && entries.length > 0 && !(entries.length === 1 && entries[0]?.name === 'run_code')) return entries
    } catch { /* another shape below */ }
  }
  return []
}

function packageVersion(name) {
  try {
    const manifestPath = join(packageRoot(name), 'package.json')
    if (!existsSync(manifestPath)) return undefined
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.name !== `@deepseek-ai/${name}` && manifest.name !== name) return undefined
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : undefined
  } catch { return undefined }
}

function enabledInventory(rt) {
  const inventory = serviceOf(rt?.ctx, 'pluginInventory')
  const entries = Array.isArray(inventory?.entries) ? inventory.entries : []
  const names = new Set()
  for (const entry of entries) {
    if (entry?.enabled === false) continue
    for (const value of [entry?.moduleName, entry?.name]) {
      if (typeof value !== 'string') continue
      const normalized = value.replace(/^dsh:/, '').replace(/^@deepseek-ai\//, '')
      if (normalized) names.add(normalized)
    }
  }
  return names
}

/**
 * Install a read-only hostToolDefinition(name) oracle. Only definitions present
 * at plugin startup can become native grants. A replaced definition, multiple
 * registrations, unknown tool or changed package version is unverifiable.
 */
export function installHostToolSources(rt) {
  const baseline = new Map()
  for (const def of catalogue(rt)) {
    if (typeof def?.name !== 'string' || !TOOL_PACKAGES.has(def.name)) continue
    const list = baseline.get(def.name) ?? []
    if (!list.includes(def)) list.push(def)
    baseline.set(def.name, list)
  }
  rt.hostToolDefinition = (name) => {
    if (typeof name !== 'string' || !TOOL_PACKAGES.has(name)) return undefined
    const recorded = baseline.get(name)
    if (!Array.isArray(recorded) || recorded.length !== 1) return undefined
    const live = catalogue(rt).filter(def => def?.name === name)
    if (live.length !== 1 || live[0] !== recorded[0]) return undefined
    const candidates = TOOL_PACKAGES.get(name)
    const enabled = enabledInventory(rt)
    let packages = candidates
    if (candidates.length > 1 && enabled.size > 0) packages = candidates.filter(pkg => enabled.has(pkg))
    if (packages.length !== 1) return undefined
    const pkg = packages[0]
    const manifest = JSON.parse(readFileSync(join(packageRoot(pkg), 'package.json'), 'utf8'))
    if (manifest.name !== `@deepseek-ai/${pkg}` || typeof manifest.version !== 'string' || !manifest.version) return undefined
    return [{
      pluginId: pkg,
      version: manifest.version,
      fingerprint: definitionFingerprint(recorded[0]),
    }]
  }
}
