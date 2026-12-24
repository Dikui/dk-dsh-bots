import { createElement as h, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { CloseIcon } from './icons.js'
import { Choice, SettingCard, SettingRow, StatusAlert, Switch } from './ui/controls.js'

function uniqueStrings(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Normalize a `bot.dshAccess` configuration into canonical `{ mode, skills, deny, allow }`.
 * An explicit `selected` list is kept when present; legacy configurations omit it entirely
 * so the host keeps applying the old allow/deny rules.
 */
export function normalizeClientDshAccess(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const normalized = {
    mode: src.mode === 'restrict' ? 'restrict' : 'inherit',
    skills: src.skills !== false,
    deny: uniqueStrings(src.deny),
    allow: uniqueStrings(src.allow),
  }
  if (Array.isArray(src.selected)) normalized.selected = uniqueStrings(src.selected)
  return normalized
}

function canonicalPluginId(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (s.startsWith('npm:')) s = s.slice(4)
  if (s.startsWith('@')) {
    const slash = s.indexOf('/')
    if (slash > 0) s = s.slice(slash + 1)
  }
  return s.replace(/^plugin:/, '')
}

function mcpPrefixPattern(pattern) {
  if (!pattern.startsWith('mcp:')) return ''
  const server = pattern.slice(4).trim()
  return server ? `mcp__${server}__` : ''
}

function matchesPatternRule(candidate, rule) {
  if (candidate === rule) return true
  const mcpPrefix = mcpPrefixPattern(candidate)
  if (!mcpPrefix) return false
  return rule === mcpPrefix || rule === `${mcpPrefix}*`
}

/** Determine whether `pattern` is currently allowed under `dshAccess`. */
export function isTargetAllowed(dshAccess, pattern) {
  const access = normalizeClientDshAccess(dshAccess)
  if (access.deny.some(rule => matchesPatternRule(pattern, rule))) return false
  if (access.mode === 'restrict') return access.allow.some(rule => matchesPatternRule(pattern, rule))
  return true
}

/** Toggle a single `mcp:<server>` or `plugin:<id>` target cleanly inside `dshAccess`. */
export function toggleTargetAccess(dshAccess, pattern, allow) {
  const access = normalizeClientDshAccess(dshAccess)
  const cleanDeny = access.deny.filter(rule => !matchesPatternRule(pattern, rule))
  const cleanAllow = access.allow.filter(rule => !matchesPatternRule(pattern, rule))
  if (allow) {
    return {
      ...access,
      deny: cleanDeny,
      allow: access.mode === 'restrict' ? uniqueStrings([...cleanAllow, pattern]) : cleanAllow,
    }
  }
  return {
    ...access,
    deny: access.mode === 'inherit' ? uniqueStrings([...cleanDeny, pattern]) : cleanDeny,
    allow: cleanAllow,
  }
}

/** Add a custom `deny` or `allow` pattern rule while keeping opposite bucket unambiguous. */
export function addAccessRule(dshAccess, bucket, rawRule) {
  const rule = typeof rawRule === 'string' ? rawRule.trim() : ''
  const access = normalizeClientDshAccess(dshAccess)
  if (!rule) return access
  if (bucket === 'allow') {
    return {
      ...access,
      deny: access.deny.filter(item => item !== rule),
      allow: uniqueStrings([...access.allow, rule]),
    }
  }
  return {
    ...access,
    deny: uniqueStrings([...access.deny, rule]),
    allow: access.allow.filter(item => item !== rule),
  }
}

/** Remove an existing `deny` or `allow` pattern rule. */
export function removeAccessRule(dshAccess, bucket, pattern) {
  const access = normalizeClientDshAccess(dshAccess)
  return {
    ...access,
    deny: bucket === 'deny' ? access.deny.filter(item => item !== pattern) : access.deny,
    allow: bucket === 'allow' ? access.allow.filter(item => item !== pattern) : access.allow,
  }
}

/** Build toggleable DSH MCP server and plugin rows from a `describe-bot` snapshot. */
export function deriveTargetEntries(described) {
  const out = []
  const seen = new Set()
  for (const server of described?.dshMcpServers ?? []) {
    if (typeof server !== 'string' || !server.trim()) continue
    const clean = server.trim()
    const pattern = `mcp:${clean}`
    if (seen.has(pattern)) continue
    seen.add(pattern)
    out.push({ key: pattern, pattern, label: clean, kind: 'mcp', enabled: true })
  }
  const optional = described?.pluginInventory?.optionalPlugins ?? {}
  const entries = Array.isArray(described?.pluginInventory?.entries) ? described.pluginInventory.entries : []
  const entryById = new Map()
  for (const entry of entries) {
    const id = canonicalPluginId(entry?.moduleName || entry?.entryId || entry?.name || '')
    if (id && !entryById.has(id)) entryById.set(id, entry)
  }
  for (const [id, active] of Object.entries(optional)) {
    if (!active) continue
    const pattern = `plugin:${id}`
    if (seen.has(pattern)) continue
    seen.add(pattern)
    const entry = entryById.get(id)
    out.push({
      key: pattern,
      pattern,
      label: entry?.label || entry?.name || id,
      kind: 'plugin',
      enabled: entry ? entry.enabled !== false : true,
    })
  }
  for (const entry of entries) {
    if (entry?.enabled === false) continue
    const id = canonicalPluginId(entry?.moduleName || entry?.entryId || entry?.name || '')
    if (!id) continue
    const pattern = `plugin:${id}`
    if (seen.has(pattern)) continue
    seen.add(pattern)
    out.push({
      key: pattern,
      pattern,
      label: entry.label || entry.name || id,
      kind: 'plugin',
      enabled: true,
    })
  }
  return out
}

function summarizeInventory(described) {
  const items = []
  const seen = new Set()
  const addItem = (id, label, enabled = true) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    items.push({ id, label, enabled })
  }
  const inv = described?.pluginInventory
  for (const entry of Array.isArray(inv?.entries) ? inv.entries : []) {
    const id = canonicalPluginId(entry?.moduleName || entry?.entryId || entry?.name || '') || entry?.label
    addItem(id, entry?.label || entry?.name || id, entry?.enabled !== false)
  }
  for (const [id, active] of Object.entries(inv?.optionalPlugins ?? {})) {
    if (active) addItem(id, id, true)
  }
  for (const server of described?.dshMcpServers ?? []) {
    if (typeof server === 'string' && server.trim()) addItem(`mcp:${server.trim()}`, `mcp:${server.trim()}`, true)
  }
  return items
}

function pluginRestrictionSummary(described) {
  const denied = described?.pluginDenied
  if (!denied) return ''
  const parts = [
    ...(Array.isArray(denied.prefixes) ? denied.prefixes : []),
    ...(Array.isArray(denied.exact) ? denied.exact : []),
    ...(Array.isArray(denied.scopedDenied) ? denied.scopedDenied : []),
  ].filter(Boolean)
  return parts.join(', ')
}

function unwrapRpc(res) {
  if (res && typeof res === 'object' && Object.hasOwn(res, 'ok')) {
    if (!res.ok) throw new Error(res.error?.message || t('Could not load DSH access summary.'))
    return res.value
  }
  return res
}

/** Per-Bot DSH access mode, skills, MCP/tool allow/deny rules, and read-only DSH plugin inventory. */
export function BotDshAccessCard({ bot, roster, actions, run, Card = SettingCard, disabled = false, describeData = null, legacyOnly = false }) {
  const botId = bot?.id
  const propKey = JSON.stringify(bot?.dshAccess ?? null)
  const [described, setDescribed] = useState(describeData)
  const [optimistic, setOptimistic] = useState(null)
  const [ruleBucket, setRuleBucket] = useState('deny')
  const [draftRule, setDraftRule] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setOptimistic(null)
    setError('')
    if (describeData !== null) setDescribed(describeData)
  }, [botId, propKey])

  useEffect(() => {
    if (describeData !== null) return undefined
    setDescribed(null)
  }, [botId])

  useEffect(() => {
    if (describeData !== null) {
      setDescribed(describeData)
      return undefined
    }
    if (!botId || typeof actions?.describeBot !== 'function') return undefined
    let cancelled = false
    Promise.resolve(actions.describeBot(botId))
      .then((res) => {
        if (cancelled) return
        setDescribed(unwrapRpc(res) ?? null)
        setError('')
      })
      .catch((err) => {
        if (cancelled) return
        setError(err?.message || t('Could not load DSH access summary.'))
      })
    return () => { cancelled = true }
  }, [actions, botId, roster?.revision, propKey, describeData])

  if (!bot) return null

  const access = normalizeClientDshAccess(optimistic ?? bot.dshAccess ?? described?.dshAccess)
  const locked = disabled || busy || typeof actions?.updateBot !== 'function'
    || (legacyOnly && (!described?.dshAccess || described.dshAccess.selected !== undefined || access.selected !== undefined))
  const targets = deriveTargetEntries(described)
  const inventoryItems = summarizeInventory(described)
  const restrictedByPlugin = pluginRestrictionSummary(described)

  const commitAccess = async (nextAccess) => {
    if (locked) return
    const normalized = normalizeClientDshAccess(nextAccess)
    setOptimistic(normalized)
    setError('')
    if (typeof actions?.updateBot !== 'function') return
    setBusy(true)
    try {
      // Carry the revision the snapshot was built against so a concurrent grant decision
      // fails with a stale error instead of being overwritten by this legacy editor.
      const revision = Number.isInteger(described?.dshAccessRevision) ? described.dshAccessRevision : undefined
      const patch = revision === undefined ? { dshAccess: normalized } : { dshAccess: normalized, dshAccessExpectedRevision: revision }
      const work = actions.updateBot(bot.id, patch)
      const ok = run ? await run(work) : await work
      if (ok === false) throw new Error(t('Could not update DSH access settings.'))
      if (describeData === null && typeof actions.describeBot === 'function') {
        const res = await actions.describeBot(bot.id).catch(() => null)
        if (res) setDescribed(unwrapRpc(res) ?? null)
      }
    } catch (err) {
      setOptimistic(null)
      setError(err?.message || t('Could not update DSH access settings.'))
    } finally {
      setBusy(false)
    }
  }

  const submitDraftRule = () => {
    const clean = draftRule.trim()
    if (!clean || locked) return
    setDraftRule('')
    void commitAccess(addAccessRule(access, ruleBucket, clean))
  }

  const modeHint = access.mode === 'restrict'
    ? t('Restricted to explicit allow rules and Bot tools.')
    : t('Inherits DSH tools, skills, and plugins unless blocked below.')

  const renderRuleChips = (rules, kind) => rules.map(rule => h('span', {
    key: `${kind}:${rule}`,
    className: 'bt-access-chip',
    'data-kind': kind,
  },
  h('span', { className: 'bt-access-chip-kind' }, kind === 'deny' ? t('Blocked') : t('Allowed')),
  h('code', { className: 'bt-access-chip-code' }, rule),
  h('button', {
    type: 'button',
    className: 'bt-access-chip-x',
    'aria-label': t('Remove rule {rule}', { rule }),
    disabled: locked,
    onClick: () => commitAccess(removeAccessRule(access, kind, rule)),
  }, h(CloseIcon))))

  const inventoryAvailable = Boolean(described?.pluginInventory?.available || inventoryItems.length > 0)

  return h(Card, { title: t('DSH access & permissions') },
    h(SettingRow, { label: t('Access mode'), hint: modeHint },
      h(Choice, {
        label: t('Access mode'),
        value: access.mode,
        options: [['inherit', t('Inherit')], ['restrict', t('Restrict')]],
        translate: false,
        disabled: locked,
        pick: mode => {
          if (mode === 'inherit') {
            // Switching back to inheritance must drop an explicit selection list; keeping
            // `selected` would leave the Bot on the whitelist despite showing "inherit".
            const { selected: _selected, ...legacy } = access
            commitAccess({ ...legacy, mode })
            return
          }
          commitAccess({ ...access, mode })
        },
      })),
    h(SettingRow, { label: t('DSH skills'), hint: t('Allow this Bot to use DSH user skills.') },
      h(Switch, {
        label: t('DSH skills'),
        on: access.skills,
        disabled: locked,
        onChange: skills => commitAccess({ ...access, skills }),
      })),
    ...targets.map(target => h(SettingRow, {
      key: target.key,
      label: h('span', { className: 'bt-access-target' },
        h('span', null, target.label),
        h('span', { className: 'bt-tag' }, target.kind === 'mcp' ? t('MCP') : t('Plugin'))),
    },
    h(Switch, {
      label: target.label,
      on: isTargetAllowed(access, target.pattern),
      disabled: locked,
      onChange: on => commitAccess(toggleTargetAccess(access, target.pattern, on)),
    }))),
    h(SettingRow, {
      label: t('Tool and plugin rules'),
      hint: t('Add exact tool names, mcp:<server>, or plugin:<id> rules.'),
      stack: true,
    },
    h('div', { className: 'bt-access-rules' },
      access.deny.length > 0 || access.allow.length > 0
        ? h('div', { className: 'bt-access-chips' },
            ...renderRuleChips(access.deny, 'deny'),
            ...renderRuleChips(access.allow, 'allow'))
        : null,
      h('div', { className: 'bt-access-add' },
        h(Choice, {
          label: t('Rule pattern'),
          value: ruleBucket,
          options: [['deny', t('Block')], ['allow', t('Allow')]],
          translate: false,
          disabled: locked,
          pick: setRuleBucket,
        }),
        h('input', {
          type: 'text',
          className: 'bt-input bt-access-input',
          value: draftRule,
          placeholder: 'mcp:notion / web_search',
          'aria-label': t('Rule pattern'),
          disabled: locked,
          onChange: event => setDraftRule(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              submitDraftRule()
            }
          },
        }),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: locked || draftRule.trim() === '',
          onClick: submitDraftRule,
        }, t('Add'))))),
    h(SettingRow, { label: t('Inherited from DSH'), stack: true },
      h('div', { className: 'bt-access-summary' },
        inventoryAvailable
          ? inventoryItems.length > 0
            ? h('div', { className: 'bt-access-inv' },
                ...inventoryItems.map(item => h('span', {
                  key: item.id,
                  className: 'bt-tag',
                  'data-disabled': item.enabled ? undefined : 'true',
                }, item.enabled ? item.label : `${item.label} (${t('Off')})`)))
            : h('span', { className: 'bt-set-hint' }, t('No DSH plugins or MCP servers reported.'))
          : h('span', { className: 'bt-set-hint' }, t('Connect to host DSH to inspect live plugin inventory.')),
        restrictedByPlugin
          ? h('span', { className: 'bt-set-hint' }, t('Plugin restrictions: {rules}', { rules: restrictedByPlugin }))
          : null,
        h('span', { className: 'bt-set-hint' }, t('Configure global models, MCP servers, plugins, and web search in DSH Settings.')),
        h(StatusAlert, { error }))))
}
