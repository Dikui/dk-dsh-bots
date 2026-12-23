import { mergeCapabilityLibrary } from './capabilities.js'
import { serviceOf } from './services.js'
import { isBotConnectorTool, parseMcpToolServer } from './bot-mcp.js'

// A catalog entry is a read-only projection. Never spread library items, Bot
// records, DSH tool definitions or plugin inventory rows into the response:
// they carry content, config, environment, headers and owner metadata.
const KINDS = ['mcp', 'skill', 'pack']
const KIND_ORDER = new Map([['tool', 0], ['skill', 1], ['mcp', 2], ['plugin', 3], ['pack', 4]])
const SOURCE_ORDER = new Map([['builtin', 0], ['custom', 1], ['dsh', 2]])
const UNOWNED_CONFLICT_TOOLS = ['job_list', 'job_kill', 'job_output']
const UNOWNED_RESTRICTED_TOOLS = ['schedule_create', 'schedule_edit']

const oneLine = (value, max) => {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}
const strings = (value, trim = false) => {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const text = trim ? entry.trim() : entry
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}
const unique = values => [...new Set(values)]
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0)
const compareRows = (a, b) => (KIND_ORDER.get(a.kind) ?? 99) - (KIND_ORDER.get(b.kind) ?? 99)
  || (SOURCE_ORDER.get(a.source) ?? 99) - (SOURCE_ORDER.get(b.source) ?? 99)
  || compare(a.name, b.name) || compare(a.id, b.id)

function sortBots(bots) {
  return bots.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id))
}

function mainBotIdsOf(rt) {
  const ids = new Set()
  if (Array.isArray(rt?.state?.mainBotIds)) {
    for (const id of rt.state.mainBotIds) if (typeof id === 'string' && id) ids.add(id)
  }
  if (typeof rt?.state?.mainBotId === 'string' && rt.state.mainBotId) ids.add(rt.state.mainBotId)
  return ids
}

function rosterOf(rt) {
  const bots = []
  const raw = rt?.state?.bots
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bots
  const mainIds = mainBotIdsOf(rt)
  for (const [key, bot] of Object.entries(raw)) {
    if (!bot || typeof bot !== 'object' || Array.isArray(bot)) continue
    const id = typeof bot.id === 'string' && bot.id.trim() ? bot.id.trim() : key
    if (!id) continue
    let computedMain = false
    try { computedMain = rt?.isMain?.(id) === true } catch { /* optional helper */ }
    bots.push({
      id,
      name: oneLine(bot.name, 80) ?? id,
      isMain: bot.isMain === true || mainIds.has(id) || computedMain,
      record: bot,
    })
  }
  return sortBots(bots)
}

function botPolicy(bot) {
  const raw = bot.dshAccess && typeof bot.dshAccess === 'object' && !Array.isArray(bot.dshAccess) ? bot.dshAccess : {}
  const deny = strings(raw.deny, true)
  const allow = strings(raw.allow, true)
  const selectedPresent = Array.isArray(raw.selected)
  const access = {
    mode: raw.mode === 'restrict' ? 'restrict' : 'inherit',
    skills: raw.skills !== false,
    deny,
    allow,
    ...(selectedPresent ? { selected: strings(raw.selected) } : {}),
  }
  return { access, deny, allow, selectedPresent }
}

function attachmentsOf(bot) {
  return {
    always: strings(bot.capabilities),
    catalog: strings(bot.packs),
    denied: new Set(strings(bot.capabilityDeny)),
  }
}

function relation(bot, mode, blockers = [], extra = {}) {
  const blockedReasons = unique(blockers)
  return {
    id: bot.id,
    name: bot.name,
    isMain: bot.isMain,
    mode,
    effective: blockedReasons.length === 0,
    ...(blockedReasons.length ? { blockedReasons } : {}),
    ...extra,
  }
}

function normalizePluginKey(raw) {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().replace(/^dsh:/, '').replace(/^@deepseek-ai\//, '')
  return key || undefined
}

function localizedTitle(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const title = meta.title
  if (typeof title === 'string') return oneLine(title, 160)
  if (title && typeof title === 'object' && !Array.isArray(title)) {
    const preferred = oneLine(title.en, 160)
    if (preferred) return preferred
    for (const candidate of Object.values(title)) {
      const cleaned = oneLine(candidate, 160)
      if (cleaned) return cleaned
    }
  }
  return undefined
}

function isPtcContainerOnly(listed) {
  return Array.isArray(listed)
    && listed.length === 1
    && listed[0] !== null
    && typeof listed[0] === 'object'
    && listed[0].name === 'run_code'
}

function readHostToolDefs(rt) {
  const tools = serviceOf(rt?.ctx, 'tools')
  if (!tools) return []
  const readFrom = (target) => {
    if (!target || typeof target.getAll !== 'function') return undefined
    for (const attempt of [() => target.getAll(), () => target.getAll(undefined)]) {
      try {
        const listed = attempt()
        if (Array.isArray(listed)) return listed
      } catch { /* try the explicit-argument form once */ }
    }
    return undefined
  }
  const direct = readFrom(tools)
  if (direct !== undefined && !isPtcContainerOnly(direct)) return direct
  const registered = readFrom(tools.registrations)
  if (registered !== undefined) return registered
  return direct ?? []
}

function skillDescription(item) {
  return oneLine(typeof item.description === 'string' ? item.description : undefined, 280)
}

/**
 * Build the team-wide capability catalog.
 *
 * Returns `{ items }`; `team-availability.js` also calls this function to
 * validate that a pause target is a real, independently controlled item.
 * Every call is a read-only snapshot and never changes Bot assignments or
 * team policy. The order is fixed: kind → source → name → id.
 */
export async function buildTeamCapabilities(rt) {
  const state = rt?.state ?? {}
  const team = state.capabilities ?? {}
  const sharedDisabled = new Set(strings(team.disabledNames))
  const teamDisabledTools = new Set(strings(team.disabledTools))
  const teamDisabledSkills = new Set(strings(team.disabledSkills))
  const teamDisabledMcpServers = new Set(strings(team.disabledMcpServers))
  const bots = rosterOf(rt)
  const policies = new Map(bots.map(bot => [bot.id, botPolicy(bot.record)]))
  const attachments = new Map(bots.map(bot => [bot.id, attachmentsOf(bot.record)]))
  const rows = []
  const assignments = new Map()
  const rowById = new Map()
  const addRow = row => {
    rows.push(row)
    rowById.set(row.id, row)
  }
  const remember = (row, rel) => {
    let byBot = assignments.get(row.id)
    if (!byBot) {
      byBot = new Map()
      assignments.set(row.id, byBot)
    }
    const existing = byBot.get(rel.id)
    if (!existing || (rel.effective && !existing.effective)) byBot.set(rel.id, rel)
  }
  const finishAssigned = () => {
    for (const row of rows) {
      const byBot = assignments.get(row.id)
      const assignedBots = bots.filter(bot => byBot?.has(bot.id)).map(bot => byBot.get(bot.id))
      row.assignedBots = assignedBots
      row.assignedBotIds = assignedBots.map(bot => bot.id)
    }
  }

  // ── Shared capability library: built-in and custom tools, skills, MCP, packs.
  const savedItems = team.items && typeof team.items === 'object' && !Array.isArray(team.items) ? team.items : {}
  let view
  try { view = typeof rt?.capabilityLibraryView === 'function' ? rt.capabilityLibraryView() : undefined } catch { view = undefined }
  const rawItems = Array.isArray(view) && view.length > 0
    ? view
    : Object.values(mergeCapabilityLibrary(savedItems))
  const library = new Map()
  for (const item of rawItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    if (typeof item.name !== 'string' || !item.name || !KINDS.includes(item.kind)) continue
    if (library.has(item.name)) continue
    const builtin = item.builtin === true && !Object.hasOwn(savedItems, item.name)
    const source = builtin ? 'builtin' : 'custom'
    const transport = item.kind === 'mcp' ? (item.transport === 'streamable-http' ? 'streamable-http' : 'stdio') : undefined
    const approved = item.kind === 'mcp' ? (transport === 'streamable-http' || item.approved === true) : undefined
    const paused = sharedDisabled.has(item.name) || item.disabled === true
    const members = item.kind === 'pack' ? strings(item.items) : undefined
    library.set(item.name, {
      id: `${source}:${item.name}`,
      name: item.name,
      kind: item.kind,
      source,
      builtin,
      description: skillDescription(item),
      transport,
      approved,
      paused,
      members,
    })
  }
  const memberBlockers = name => {
    const item = library.get(name)
    const blockers = []
    if (!item) return ['member-unavailable']
    if (item.paused) blockers.push('team-disabled')
    if (item.kind === 'mcp' && !item.approved) blockers.push('not-approved')
    return blockers
  }
  for (const item of library.values()) {
    const reasons = memberBlockers(item.name)
    const blockedMembers = item.kind === 'pack'
      ? (item.members ?? []).filter(name => memberBlockers(name).length > 0)
      : undefined
    const status = item.kind === 'mcp' && item.approved === false
      ? (item.paused ? 'blocked' : 'pending')
      : (item.paused ? 'blocked' : 'active')
    addRow({
      id: item.id,
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
      kind: item.kind,
      source: item.source,
      scope: 'team',
      status,
      readOnly: item.builtin,
      isolatable: true,
      teamDisabled: item.paused,
      assignedBotIds: [],
      assignedBots: [],
      meta: {
        assignable: true,
        equipmentId: item.name,
        ...(item.transport ? { transport: item.transport, approved: item.approved } : {}),
        ...(item.kind === 'pack' ? { members: [...(item.members ?? [])], blockedMembers } : {}),
        reasons,
      },
      ...(item.kind === 'skill' || item.kind === 'mcp' || item.kind === 'pack' ? { teamKind: 'shared', teamName: item.name } : {}),
    })
  }

  const isBuiltinOnlySkill = name => {
    const item = library.get(name)
    return item?.kind === 'skill' && item.source === 'builtin'
  }
  // Per-Bot shared assignments. A denied/paused pack is an isolated node: its
  // own state is recorded, but its members are not credited to that pack.
  for (const bot of bots) {
    const att = attachments.get(bot.id)
    const checkMemberBlocked = name => {
      const item = library.get(name)
      if (!item) return true
      if (item.paused || att.denied.has(name)) return true
      if (item.kind === 'mcp' && !item.approved) return true
      if (item.kind === 'pack') return (item.members ?? []).some(checkMemberBlocked)
      return false
    }
    const visit = (name, tier, fromPack, stack) => {
      const item = library.get(name)
      if (!item || stack.has(name)) return
      const botDenied = att.denied.has(name)
      const blockers = []
      if (item.paused) blockers.push('team-disabled')
      if (botDenied) blockers.push('bot-denied')
      if (item.kind === 'mcp' && !item.approved) blockers.push('not-approved')
      if (item.kind === 'pack') {
        if (blockers.length > 0) {
          remember(item, relation(bot, botDenied ? 'denied' : tier, blockers))
          return
        }
        const blockedMembers = (item.members ?? []).filter(checkMemberBlocked)
        remember(item, relation(bot, tier, [], blockedMembers.length ? { blockedMembers } : undefined))
        const nextStack = new Set(stack)
        nextStack.add(name)
        for (const childName of item.members ?? []) {
          const child = library.get(childName)
          if (!child) continue
          const childTier = tier === 'always' && isBuiltinOnlySkill(childName) ? 'catalog' : tier
          visit(childName, childTier, true, nextStack)
        }
        return
      }
      if (!fromPack && tier === 'always' && isBuiltinOnlySkill(name)) blockers.push('catalog-only')
      remember(item, relation(bot, botDenied ? 'denied' : tier, blockers))
    }
    for (const name of att.always) visit(name, 'always', false, new Set())
    for (const name of att.catalog) visit(name, 'catalog', false, new Set())
  }

  // ── DSH host inventory. Loaded dynamically: policy imports/describes DSH
  // items too, and it may import this catalog for validation helpers later.
  let policy
  try { policy = await import('./bot-access-policy.js') } catch { policy = undefined }
  if (policy) {
    const [inventory, dshSkillsRaw] = await Promise.all([
      policy.readPluginInventory(rt).catch(() => ({ entries: [], optionalPlugins: {}, available: false })),
      policy.readDshGlobalSkills(rt).catch(() => []),
    ])
    const patch = typeof policy.sanitizeInlineText === 'function' ? policy.sanitizeInlineText : oneLine
    const text = (value, max) => patch(value, max)

    // DSH tools: MCP-backed definitions become server rows; workspace, conflict
    // and internal team/skill-loader tools are not independently isolatable.
    const mcpTools = new Map()
    const hostTools = new Map()
    // Team tools are mounted by role/session, not by individual assignment.
    const teamToolNames = new Set()
    for (const def of Array.isArray(rt?.teamTools) ? rt.teamTools : []) {
      const name = def?.name
      if (typeof name !== 'string' || !name || teamToolNames.has(name)) continue
      teamToolNames.add(name)
      addRow({
        id: `builtin:tool:${name}`, name, description: text(def.description, 280),
        kind: 'tool', source: 'builtin', scope: 'team', status: 'active',
        readOnly: true, isolatable: false, teamDisabled: false,
        assignedBots: [], assignedBotIds: [],
        meta: { assignable: false, equipmentId: name, reasons: ['session-managed'] },
      })
    }
    for (const def of readHostToolDefs(rt)) {
      if (typeof def?.name !== 'string' || !def.name) continue
      const server = parseMcpToolServer(def.name)
      if (server) {
        if (isBotConnectorTool(rt, def.name, { server, toolDef: def })) continue
        let list = mcpTools.get(server)
        if (!list) {
          list = []
          mcpTools.set(server, list)
        }
        if (!list.includes(def.name)) list.push(def.name)
      } else if (def.name !== 'skill' && !teamToolNames.has(def.name)) {
        hostTools.set(def.name, text(def.description, 280))
      }
    }

    const conflicts = new Set([...policy.HARD_CONFLICT_TOOLS, ...UNOWNED_CONFLICT_TOOLS])
    const workspace = new Set(policy.WORKSPACE_TOOLS)
    const matchesPattern = (name, pattern) => policy.matchesToolPattern(name, pattern)
    const botDenies = (bp, name) => bp.deny.some(pattern => matchesPattern(name, pattern))
    const botAllows = (bp, name) => bp.allow.some(pattern => matchesPattern(name, pattern))
    for (const name of [...hostTools.keys()].sort(compare)) {
      const isConflict = conflicts.has(name) || name.startsWith('subagent')
      const isWorkspace = workspace.has(name)
      const pausable = !isConflict && !isWorkspace
      const paused = pausable && teamDisabledTools.has(name)
      const reasons = [...(isConflict ? ['hard-conflict'] : isWorkspace ? ['always-available'] : []), ...(paused ? ['team-disabled'] : [])]
      const row = {
        id: `dsh:tool:${name}`,
        name,
        ...(hostTools.get(name) ? { description: hostTools.get(name) } : {}),
        kind: 'tool',
        source: 'dsh',
        scope: 'host',
        status: isConflict ? 'disabled' : paused ? 'blocked' : 'active',
        readOnly: true,
        isolatable: pausable,
        teamDisabled: paused,
        assignedBotIds: [],
        assignedBots: [],
        meta: {
          assignable: pausable,
          revocable: pausable,
          equipmentId: name,
          reasons,
        },
        ...(pausable ? { teamKind: 'tool', teamName: name } : {}),
      }
      addRow(row)
      if (!pausable) continue
      for (const bot of bots) {
        const bp = policies.get(bot.id)
        if (bp.selectedPresent) {
          const selected = policy.selectedToolNamesOf(bp.access)
          if (!selected.has(name)) continue
          const blockers = []
          if (paused) blockers.push('team-disabled')
          if (botDenies(bp, name)) blockers.push('bot-denied')
          remember(row, relation(bot, 'selected', blockers, { selectedIds: [row.id] }))
        } else {
          if (botDenies(bp, name)) continue
          const restrictedLegacy = UNOWNED_RESTRICTED_TOOLS.includes(name)
          const granted = botAllows(bp, name) || (bp.access.mode === 'inherit' && !restrictedLegacy)
          if (!granted) continue
          remember(row, relation(bot, 'inherit', paused ? ['team-disabled'] : [], { selectedIds: [row.id] }))
        }
      }
    }

    // DSH skills are loaded through the single `skill` host tool; each row is
    // one independently selectable/pausable skill. Saved capabilities shadow a
    // built-in of the same name, but never a DSH skill with its own identity.
    const dshSkills = new Map()
    for (const raw of Array.isArray(dshSkillsRaw) ? dshSkillsRaw : []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      if (raw.invocation?.modelInvocable === false) continue
      if (typeof raw.name !== 'string' || !raw.name.trim()) continue
      const name = raw.name.trim()
      if (!dshSkills.has(name)) dshSkills.set(name, raw)
    }
    const ownedSkillNames = new Set([...library.values()].filter(item => item.kind === 'skill').map(item => item.name))
    for (const name of [...dshSkills.keys()].sort(compare)) {
      const raw = dshSkills.get(name)
      const paused = teamDisabledSkills.has(name)
      const row = {
        id: `dsh:skill:${name}`,
        name,
        ...(text(raw.description, 280) ? { description: text(raw.description, 280) } : {}),
        kind: 'skill',
        source: 'dsh',
        scope: 'host',
        status: paused ? 'blocked' : 'active',
        readOnly: true,
        isolatable: true,
        teamDisabled: paused,
        teamKind: 'skill',
        teamName: name,
        assignedBotIds: [],
        assignedBots: [],
        meta: {
          assignable: true,
          revocable: true,
          equipmentId: ownedSkillNames.has(name) ? `dsh:${name}` : name,
          reasons: paused ? ['team-disabled'] : [],
        },
      }
      addRow(row)
      for (const bot of bots) {
        const bp = policies.get(bot.id)
        if (bp.selectedPresent) {
          const selected = policy.selectedSkillNamesOf(bp.access)
          if (!selected.has(name)) continue
          const blockers = []
          if (paused) blockers.push('team-disabled')
          if (bp.access.skills === false) blockers.push('skills-disabled')
          if (botDenies(bp, 'skill')) blockers.push('bot-denied')
          remember(row, relation(bot, 'selected', blockers, { selectedIds: [row.id] }))
        } else {
          if (bp.access.skills === false || bp.access.mode !== 'inherit') continue
          if (botDenies(bp, 'skill') || teamDisabledTools.has('skill')) continue
          remember(row, relation(bot, 'inherit', paused ? ['team-disabled'] : [], { selectedIds: [row.id] }))
        }
      }
    }

    // DSH MCP servers are isolatable host items. Selection grants individual
    // runtime tools from the snapshot; this row is assigned when any of this
    // server's current tools is selected and usable (or selected but blocked).
    for (const server of [...mcpTools.keys()].sort(compare)) {
      const runtime = mcpTools.get(server)
      const paused = teamDisabledMcpServers.has(server)
      const row = {
        id: `dsh:mcp:${server}`,
        name: server,
        kind: 'mcp',
        source: 'dsh',
        scope: 'host',
        status: paused ? 'blocked' : 'active',
        readOnly: true,
        isolatable: true,
        teamDisabled: paused,
        teamKind: 'mcp',
        teamName: server,
        assignedBotIds: [],
        assignedBots: [],
        meta: {
          assignable: true,
          revocable: true,
          equipmentId: `mcp:${server}`,
          members: [...runtime].sort(compare),
          reasons: paused ? ['team-disabled'] : [],
        },
      }
      addRow(row)
      for (const bot of bots) {
        const bp = policies.get(bot.id)
        if (bp.selectedPresent) {
          const selectedTools = policy.selectedMcpToolNamesOf(bp.access)
          if (![...selectedTools].some(tool => tool.startsWith(`mcp__${server}__`))) continue
          const chosen = runtime.filter(tool => selectedTools.has(tool)).sort(compare)
          const selectedIds = chosen.map(tool => `dsh:mcp:${server}:${tool}`)
          const usable = chosen.filter(tool => !teamDisabledTools.has(tool) && !botDenies(bp, tool))
          const blockers = paused ? ['team-disabled'] : usable.length > 0 ? [] : chosen.length === 0
            ? ['no-selected-runtime-tool']
            : unique(chosen.flatMap(tool => [
                ...(teamDisabledTools.has(tool) ? ['team-disabled'] : []),
                ...(botDenies(bp, tool) ? ['bot-denied'] : []),
              ]))
          remember(row, relation(bot, 'selected', blockers, { selectedIds }))
        } else {
          const inherited = bp.access.mode === 'inherit'
          const candidates = runtime.filter(tool => !botDenies(bp, tool) && (inherited || botAllows(bp, tool))).sort(compare)
          if (candidates.length === 0) continue
          const usable = !paused && candidates.some(tool => !teamDisabledTools.has(tool))
          const selectedIds = candidates.map(tool => `dsh:mcp:${server}:${tool}`)
          remember(row, relation(bot, 'inherit', usable ? [] : ['team-disabled'], { selectedIds }))
        }
      }
    }

    // DSH plugins: read-only inventory, never selectable or assignable.
    const plugins = new Map()
    for (const raw of Array.isArray(inventory?.entries) ? inventory.entries : []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const entryId = text(raw.entryId, 160)
      const moduleName = text(raw.moduleName, 160)
      const rawName = text(raw.name, 160)
      const label = text(raw.label, 160) ?? localizedTitle(raw.meta)
      if (!entryId && !moduleName && !rawName && !label) continue
      const pluginId = entryId ?? moduleName ?? rawName
      if (!pluginId || plugins.has(pluginId)) continue
      const enabled = raw.enabled !== false
      plugins.set(pluginId, {
        pluginId,
        label: label ?? pluginId,
        enabled,
        reasons: ['plugin-not-isolatable', ...(enabled ? [] : ['source-disabled'])],
      })
    }
    for (const [rawId, enabled] of Object.entries(inventory?.optionalPlugins ?? {})) {
      const key = normalizePluginKey(rawId)
      if (!key) continue
      const pluginId = text(key, 160)
      if (!pluginId || plugins.has(pluginId)) continue
      plugins.set(pluginId, {
        pluginId,
        label: pluginId,
        enabled: enabled === true,
        reasons: ['plugin-not-isolatable', ...(enabled === true ? [] : ['source-disabled'])],
      })
    }
    for (const pluginId of [...plugins.keys()].sort(compare)) {
      const plugin = plugins.get(pluginId)
      addRow({
        id: `dsh:plugin:${pluginId}`,
        name: pluginId,
        label: plugin.label,
        kind: 'plugin',
        source: 'dsh',
        scope: 'host',
        status: plugin.enabled ? 'active' : 'disabled',
        readOnly: true,
        isolatable: false,
        teamDisabled: false,
        assignedBotIds: [],
        assignedBots: [],
        meta: {
          assignable: false,
          revocable: false,
          equipmentId: `plugin:${pluginId}`,
          reasons: plugin.reasons,
        },
      })
    }

    // Missing references: an explicit selection can outlive a removed tool,
    // skill, MCP server or one of its runtime tools. Show a read-only
    // placeholder carrying the exact persisted selection ids so UI can revoke
    // it; meta.assignable=false keeps it from being offered for new grants.
    const missing = new Map()
    const addMissing = (bot, id, base, selectedId) => {
      let entry = missing.get(id)
      if (!entry) {
        entry = { ...base, selectedIdsByBot: new Map() }
        missing.set(id, entry)
      }
      let ids = entry.selectedIdsByBot.get(bot.id)
      if (!ids) {
        ids = new Set()
        entry.selectedIdsByBot.set(bot.id, ids)
      }
      ids.add(selectedId)
    }
    for (const bot of bots) {
      const bp = policies.get(bot.id)
      if (!bp.selectedPresent) continue
      for (const name of policy.selectedToolNamesOf(bp.access)) {
        const id = `dsh:tool:${name}`
        if (!rowById.has(id)) addMissing(bot, id, { name, kind: 'tool' }, id)
      }
      for (const name of policy.selectedSkillNamesOf(bp.access)) {
        const id = `dsh:skill:${name}`
        if (!rowById.has(id)) addMissing(bot, id, { name, kind: 'skill' }, id)
      }
      for (const tool of policy.selectedMcpToolNamesOf(bp.access)) {
        const server = parseMcpToolServer(tool)
        if (!server) continue
        const selectedId = `dsh:mcp:${server}:${tool}`
        if (!mcpTools.has(server)) {
          addMissing(bot, `dsh:mcp:${server}`, { name: server, kind: 'mcp' }, selectedId)
        } else if (!mcpTools.get(server).includes(tool)) {
          addMissing(bot, selectedId, {
            name: tool,
            label: `${server}:${tool}`,
            kind: 'mcp',
            runtimeToolName: tool,
            server,
          }, selectedId)
        }
      }
    }
    for (const [id, entry] of missing) {
      const row = {
        id,
        name: entry.name,
        ...(entry.label ? { label: entry.label } : {}),
        kind: entry.kind,
        source: 'dsh',
        scope: 'host',
        status: 'missing',
        readOnly: true,
        isolatable: true,
        teamDisabled: false,
        assignedBotIds: [],
        assignedBots: [],
        meta: {
          assignable: false,
          revocable: true,
          missing: true,
          equipmentId: entry.server ? `mcp:${entry.server}` : id,
          reasons: ['selected-item-missing'],
          ...(entry.server ? { server: entry.server } : {}),
          ...(entry.runtimeToolName ? { runtimeToolName: entry.runtimeToolName } : {}),
        },
      }
      addRow(row)
      for (const bot of bots) {
        const ids = entry.selectedIdsByBot.get(bot.id)
        if (!ids) continue
        remember(row, relation(bot, 'selected', ['missing'], { selectedIds: [...ids].sort(compare) }))
      }
    }
  }

  finishAssigned()
  rows.sort(compareRows)
  return { items: rows }
}
