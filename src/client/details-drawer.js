import { createElement as h, Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { isMainOf } from './sources.js'
import { currentPart, runStatsOf, usageOf } from './text.js'
import { CloseIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, GearIcon, PlusIcon, ShieldIcon } from './icons.js'
import { botPendingOf, dmMarkState, lastTurnFailed, latestTurnOf, useBotApprovals, useBotHandoff, BotMark, BotAvatar } from './mark.js'
import { PanelMenu, menuItemFor, sideAppMenuItems } from './browser-menu.js'
import { sideAppsVersion, subscribeSideApps } from './side-apps.js'
import { drawerMenuKeys } from './side-model.js'
import { BotSettingsForm, InlineText } from './bot-settings.js'
import { GroupSettingsForm, GroupTodos, ROOM_MODES, roomSubtitle, shownMode } from './group-settings.js'
import { MODEL_SOURCES, ModelMenu, modelOf } from './model-menu.js'
import { WorkingFolders } from './folder-menu.js'
import { MemoryRow } from './memory-panel.js'
import { ScheduleSummary } from './schedules.js'
import { useGlide, useMorph, Segmented } from './motion.js'
import { MemberApprovals, MemberState, StopMemberWork, StopRoomWork, useMemberWork, workState } from './member-status.js'
import { canSetGoal, goalView, hasGoalAdmin } from './goal-model.js'
import { PermissionPicker, presetDanger, presetName } from './permission-picker.js'
import { TaskBoard } from './task-board.js'
import { GroupDelegations } from './group-delegations.js'
import { useEscape } from './overlay-hooks.js'
import { isTargetAllowed, normalizeClientDshAccess, toggleTargetAccess } from './bot-dsh-access.js'
import { blankCapability, CapabilityForm } from './capability-settings.js'
import { Choice, Switch } from './ui/controls.js'
import { t } from './i18n.js'

const TAB_LABELS = { details: 'Details', tasks: 'Tasks' }

// The Bot's permission preset, from the presets DeepSeek Harness offers.
function PermissionRow({ bot, roster, actions, run }) {
  const catalog = roster.permissions
  if (!catalog?.options?.length) return null
  return h('div', { className: 'bt-drawer-permission' },
    h('div', { className: 'bt-section-title' }, t('Permissions')),
    // A Bot without its own preset may run on another one set in DSH, so its first pick always applies.
    h(PermissionPicker, { catalog, saved: bot.permission ?? catalog.defaultPreset, repick: bot.permission === undefined, wide: true, onPick: permission => run(actions.updateBot(bot.id, { permission })) }))
}

// The current part's turns, speed, cache hits and context, refreshed when a turn starts or ends.
export function RunStats({ bot, part, running, actions }) {
  const scope = `${bot.id}:${part ?? ''}`
  const [read, setRead] = useState(null)
  useEffect(() => {
    if (!actions.runStats) return undefined
    let current = true
    actions.runStats(bot.id).then(
      (values) => { if (current) setRead({ scope, values }) },
      // The line stays as it was until the next read works.
      () => {},
    )
    return () => { current = false }
  }, [scope, bot.id, running, actions])
  const shown = runStatsOf(read?.scope === scope ? read.values : null)
  if (shown.length === 0) return null
  return h('div', { className: 'bt-run-stats' },
    shown.map((entry, index) => h(Fragment, { key: entry.key },
      index > 0 ? h('span', { className: 'bt-run-sep', 'aria-hidden': true }, '·') : null,
      h('span', { title: entry.title }, entry.text))))
}

// A saved value shows as soon as it is typed and until the host has answered, so the
// old text does not flash back between the blur and the roster update. `save` returns
// the promise of the save.
function useSaved(value, save) {
  const [pending, setPending] = useState(null)
  const commit = (next) => {
    setPending({ next })
    return Promise.resolve(save(next)).then(
      (ok) => { setPending(null); return ok },
      () => { setPending(null); return false },
    )
  }
  return [pending ? pending.next : value, commit]
}

// The Bot's label under its name, a field that reads as plain text until it is hovered.
function BotLabel({ bot, actions, run }) {
  const [role, save] = useSaved(bot.role ?? '', next => run(actions.updateBot(bot.id, { role: next })))
  return h(InlineText, { label: t('Label'), value: role, placeholder: t('Add a label'), maxLength: 24, className: 'bt-drawer-role-input', onSave: save })
}

// About: a Bot's instructions or a group's notice in the overview, folded to five lines.
// With `onSave` the Bot's text is edited in place: a click turns it into a field, and an
// empty one is a field already.
function About({ text, title = 'About', label, placeholder, onSave }) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [shown, save] = useSaved(text, next => onSave(next))
  const long = shown.split('\n').length > 5 || shown.length > 240
  const body = useRef(null)
  useMorph(body, open)
  const field = onSave !== undefined && (editing || shown === '')
  // A click that ends a text selection is a copy, not an edit.
  const edit = () => { if (!window.getSelection?.()?.toString()) setEditing(true) }
  return h('div', null,
    h('div', { className: 'bt-section-title' }, t(title)),
    field
      ? h(InlineText, { label, value: shown, multiline: true, placeholder, autoFocus: editing, className: 'bt-input bt-input-area', onSave: save, onDone: () => setEditing(false) })
      : h('div', {
          ref: body, className: 'bt-about', 'data-open': open || undefined,
          ...(onSave ? { role: 'button', tabIndex: 0, title: t('Edit'), 'data-editable': '', onClick: edit, onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setEditing(true) } } } : {}),
        }, shown),
    field ? h('div', { className: 'bt-equip-prompt-foot' },
      h('button', {
        type: 'button',
        className: 'bt-send bt-soft-sm',
        onClick: () => {
          const el = typeof document !== 'undefined' ? document.activeElement : null
          if (el?.tagName === 'TEXTAREA') el.blur()
        },
      }, t('Save'))) : null,
    long && !field ? h('button', { type: 'button', className: 'bt-more', onClick: () => setOpen(value => !value) }, open ? t('Show less') : t('Show more')) : null)
}

function unwrapEquipmentRpc(res) {
  if (res && typeof res === 'object' && Object.hasOwn(res, 'ok')) {
    if (!res.ok) throw new Error(res.error?.message || t('Could not load DSH access summary.'))
    return res.value
  }
  return res
}

function fallbackSkillsFromRoster(bot, roster) {
  const attached = new Set(bot?.capabilities ?? [])
  const catalog = new Set(bot?.packs ?? [])
  return [...(roster?.capabilities ?? [])]
    .filter(item => item?.kind === 'skill')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(item => ({
      id: item.name,
      name: item.name,
      source: item.builtin ? 'builtin' : 'custom',
      mode: attached.has(item.name) ? 'always' : catalog.has(item.name) ? 'catalog' : 'off',
      effective: attached.has(item.name) || catalog.has(item.name),
    }))
}

function fallbackToolsFromRoster(bot, roster) {
  const attached = new Set(bot?.capabilities ?? [])
  const catalog = new Set(bot?.packs ?? [])
  return [...(roster?.capabilities ?? [])]
    .filter(item => item?.kind === 'mcp')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => {
      const transport = item.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
      return {
        id: item.name,
        name: item.name,
        kind: 'mcp',
        source: 'custom',
        enabled: attached.has(item.name) || catalog.has(item.name),
        approved: transport === 'streamable-http' ? true : item.approved === true,
        transport,
      }
    })
}

// Unified Equipment Panel for the first-level Bot view: Skills, Tools & MCP/Plugins,
// Runtime Summary, and collapsible Security & External details.
export function BotEquipmentPanel({ bot, roster, actions, run, describeData = null }) {
  const botId = bot?.id
  const readOnly = Boolean(roster?.readOnly)
  const isMainBot = isMainOf(roster, botId)
  const dshAccessJson = JSON.stringify(bot?.dshAccess ?? null)
  const [described, setDescribed] = useState(describeData)
  const [optimisticAccess, setOptimisticAccess] = useState(null)
  const [accessBusy, setAccessBusy] = useState(false)
  const [accessError, setAccessError] = useState('')
  const [newCapDraft, setNewCapDraft] = useState(null)
  const [securityOpen, setSecurityOpen] = useState(false)
  const pendingCaps = useRef(new Map())
  const [, redraw] = useState(0)
  const refresh = () => redraw(value => value + 1)
  const exec = promise => (run ? run(promise) : Promise.resolve(promise))

  useEffect(() => {
    setOptimisticAccess(null)
  }, [botId, dshAccessJson])

  useEffect(() => {
    setNewCapDraft(null)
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
        setDescribed(unwrapEquipmentRpc(res) ?? null)
        setAccessError('')
      })
      .catch((err) => {
        if (cancelled) return
        setAccessError(err?.message || t('Could not load DSH access summary.'))
      })
    return () => { cancelled = true }
  }, [actions, botId, roster?.revision, dshAccessJson, describeData])

  if (!bot) return null

  const equipment = described?.equipment ?? null
  const baseAccess = optimisticAccess
    ?? bot.dshAccess
    ?? described?.dshAccess
    ?? (equipment?.dshSkillsInherited === false ? { skills: false } : undefined)
  const access = normalizeClientDshAccess(baseAccess)
  const dshSkillsInherited = access.skills !== false
  const accessLocked = readOnly || accessBusy || typeof actions?.updateBot !== 'function'
  const capLocked = readOnly || typeof actions?.setBotCapability !== 'function'
  const canCreateCap = !readOnly && typeof actions?.saveCapability === 'function'

  const refreshDescribe = () => {
    if (describeData !== null || !botId || typeof actions?.describeBot !== 'function') return
    void Promise.resolve(actions.describeBot(botId))
      .then(res => setDescribed(unwrapEquipmentRpc(res) ?? null))
      .catch(() => {})
  }

  const commitAccess = async (nextAccess) => {
    const normalized = normalizeClientDshAccess(nextAccess)
    setOptimisticAccess(normalized)
    setAccessError('')
    if (typeof actions?.updateBot !== 'function') return
    setAccessBusy(true)
    try {
      const ok = await exec(actions.updateBot(bot.id, { dshAccess: normalized }))
      if (ok === false) throw new Error(t('Could not update DSH access settings.'))
      refreshDescribe()
    } catch (err) {
      setOptimisticAccess(null)
      setAccessError(err?.message || t('Could not update DSH access settings.'))
    } finally {
      setAccessBusy(false)
    }
  }

  const setCapMode = (name, savedMode, nextMode) => {
    if (capLocked) return
    let entry = pendingCaps.current.get(name)
    if ((entry?.desired ?? savedMode) === nextMode) return
    if (entry) {
      entry.desired = nextMode
      refresh()
      return
    }
    entry = { desired: nextMode, saved: savedMode }
    pendingCaps.current.set(name, entry)
    refresh()
    const save = async () => {
      try {
        while (entry.desired !== entry.saved) {
          const next = entry.desired
          await actions.setBotCapability(bot.id, name, next !== 'off', next === 'catalog' ? 'catalog' : 'always')
          entry.saved = next
        }
        refreshDescribe()
      } finally {
        pendingCaps.current.delete(name)
        refresh()
      }
    }
    void exec(save())
  }

  const approveMcp = (name) => {
    if (readOnly || typeof actions?.approveCapability !== 'function') return
    void exec(actions.approveCapability(name)).then((ok) => {
      if (ok !== false) refreshDescribe()
    })
  }

  const skills = Array.isArray(equipment?.skills) ? equipment.skills : fallbackSkillsFromRoster(bot, roster)
  const tools = Array.isArray(equipment?.tools) ? equipment.tools : fallbackToolsFromRoster(bot, roster)
  const governanceTools = Array.isArray(equipment?.governanceTools) ? equipment.governanceTools : []
  const hardConflictTools = Array.isArray(equipment?.hardConflictTools) ? equipment.hardConflictTools : []
  const libraryItems = roster?.capabilities ?? []
  const secretsInScope = (roster?.secrets ?? [])
    .filter(entry => entry?.name && (entry.scope === 'all' || (Array.isArray(entry.scope) && entry.scope.includes(bot.id))))
    .map(entry => entry.name)
  const edgeGrants = Array.isArray(described?.edgeGrants)
    ? described.edgeGrants
    : Array.isArray(bot.edgeGrants)
      ? bot.edgeGrants
      : []

  const toggleNewCap = (kind) => {
    if (!canCreateCap) return
    setNewCapDraft(prev => prev?.kind === kind ? null : blankCapability({ kind, attachToBotId: bot.id, mode: 'always' }))
  }

  const sourceBadge = (source) => source === 'dsh' ? 'DSH' : source === 'builtin' ? t('Built-in') : t('Custom')

  return h('div', { className: 'bt-equip' },
    accessError ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, accessError) : null,

    // 2A. Unified Skills
    h('section', { className: 'bt-equip-section', 'data-equip-section': 'skills' },
      h('div', { className: 'bt-equip-head' },
        h('span', { className: 'bt-section-title' }, t('Skills')),
        h('div', { className: 'bt-equip-head-actions' },
          h('label', { className: 'bt-equip-inline-toggle' },
            h('span', { className: 'bt-equip-inline-label' }, t('Inherit DSH skills')),
            h(Switch, {
              label: t('Inherit DSH skills'),
              on: dshSkillsInherited,
              disabled: accessLocked,
              onChange: skillsOn => void commitAccess({ ...access, skills: skillsOn }),
            })),
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: !canCreateCap,
            onClick: () => toggleNewCap('skill'),
          }, h(PlusIcon), t('New Skill')))),
      newCapDraft?.kind === 'skill' && canCreateCap
        ? h(CapabilityForm, {
            draft: newCapDraft,
            setDraft: setNewCapDraft,
            items: libraryItems,
            actions,
            attachToBotId: bot.id,
            mode: newCapDraft.mode ?? 'always',
            onSaved: refreshDescribe,
            onClose: () => setNewCapDraft(null),
          })
        : null,
      skills.length === 0
        ? h('div', { className: 'bt-set-hint' }, t('No skills reported.'))
        : h('div', { className: 'bt-equip-list', role: 'list' },
            skills.map((skill) => {
              const isDsh = skill.source === 'dsh'
              const dimmed = isDsh && !dshSkillsInherited
              const savedMode = skill.mode === 'always' || skill.mode === 'catalog' ? skill.mode : 'off'
              const currentMode = isDsh
                ? (dimmed ? 'off' : savedMode)
                : (pendingCaps.current.get(skill.name)?.desired ?? savedMode)
              const options = skill.source === 'builtin'
                ? [['catalog', 'In catalog'], ['off', 'Off']]
                : [['always', 'Always on'], ['catalog', 'In catalog'], ['off', 'Off']]
              const rowDisabled = isDsh ? true : capLocked
              const blockedNote = isDsh && dimmed
                ? t('Blocked by DSH skills toggle.')
                : (skill.blockedReason === 'dshAccess.skills is disabled'
                    ? t('Blocked by DSH skills toggle.')
                    : skill.blockedReason)
              return h('div', {
                key: `${skill.source}:${skill.id}`,
                role: 'listitem',
                className: 'bt-equip-row',
                'data-skill-source': skill.source,
                'data-dimmed': dimmed ? 'true' : undefined,
              },
              h('div', { className: 'bt-equip-row-top' },
                h('span', { className: 'bt-equip-name' }, skill.name),
                h('span', { className: 'bt-tag bt-equip-badge', 'data-source': skill.source }, sourceBadge(skill.source))),
              blockedNote ? h('span', { className: 'bt-set-hint' }, blockedNote) : null,
              h(Segmented, { label: skill.name, value: currentMode },
                options.map(([value, label]) => h('button', {
                  key: value,
                  type: 'button',
                  'aria-pressed': currentMode === value,
                  disabled: rowDisabled,
                  onClick: isDsh ? undefined : () => setCapMode(skill.name, savedMode, value),
                }, t(label)))))
            }))),

    // 2B. Unified Tools & MCP / Plugins
    h('section', { className: 'bt-equip-section', 'data-equip-section': 'tools' },
      h('div', { className: 'bt-equip-head' },
        h('span', { className: 'bt-section-title' }, t('Tools & MCP')),
        h('div', { className: 'bt-equip-head-actions' },
          h(Choice, {
            label: t('Access mode'),
            value: access.mode,
            options: [['inherit', t('Inherit')], ['restrict', t('Restrict')]],
            translate: false,
            disabled: accessLocked,
            pick: mode => void commitAccess({ ...access, mode }),
          }),
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: !canCreateCap,
            onClick: () => toggleNewCap('mcp'),
          }, h(PlusIcon), t('New MCP')))),
      newCapDraft?.kind === 'mcp' && canCreateCap
        ? h(CapabilityForm, {
            draft: newCapDraft,
            setDraft: setNewCapDraft,
            items: libraryItems,
            actions,
            attachToBotId: bot.id,
            mode: newCapDraft.mode ?? 'always',
            onSaved: refreshDescribe,
            onClose: () => setNewCapDraft(null),
          })
        : null,
      h('div', { className: 'bt-equip-block', 'data-equip-block': 'governance' },
        h('div', { className: 'bt-equip-subhead' },
          h('span', null, t('Role governance tools')),
          h('span', { className: 'bt-tag' }, isMainBot ? t('Main Bot') : t('Normal Bot'))),
        governanceTools.length > 0
          ? h('div', { className: 'bt-access-inv' },
              governanceTools.map(tool => h('code', { key: tool, className: 'bt-equip-chip' }, tool)))
          : h('span', { className: 'bt-set-hint' }, equipment ? t('No governance tools reported.') : t('Loading…'))),
      tools.length === 0
        ? h('div', { className: 'bt-set-hint' }, t('No tools or MCP servers reported.'))
        : h('div', { className: 'bt-equip-list', 'data-equip-block': 'tools', role: 'list' },
            tools.map((tool) => {
              const isCustom = tool.source === 'custom'
              const isUnapprovedStdio = isCustom && tool.kind === 'mcp' && tool.transport === 'stdio' && tool.approved === false
              const savedMode = tool.enabled ? 'always' : 'off'
              const checked = isCustom
                ? (pendingCaps.current.get(tool.id)?.desired ?? savedMode) !== 'off'
                : (optimisticAccess ? isTargetAllowed(access, tool.id) : tool.enabled === true)
              return h('div', {
                key: `${tool.source}:${tool.id}`,
                role: 'listitem',
                className: 'bt-equip-row bt-equip-tool-row',
                'data-tool-source': tool.source,
                'data-tool-kind': tool.kind,
              },
              h('div', { className: 'bt-equip-tool-info' },
                h('div', { className: 'bt-equip-row-top' },
                  h('span', { className: 'bt-equip-name' }, tool.name),
                  h('span', { className: 'bt-tag' }, tool.kind === 'mcp' ? t('MCP') : t('Plugin')),
                  h('span', { className: 'bt-tag bt-equip-badge', 'data-source': tool.source }, sourceBadge(tool.source))),
                isUnapprovedStdio
                  ? h('span', { className: 'bt-set-hint bt-capability-hint' }, t('Needs approval'))
                  : null),
              h('div', { className: 'bt-equip-tool-controls' },
                isUnapprovedStdio
                  ? h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm',
                      disabled: readOnly || typeof actions?.approveCapability !== 'function',
                      onClick: () => approveMcp(tool.id),
                    }, t('Allow'))
                  : null,
                h(Switch, {
                  label: tool.name,
                  on: checked,
                  disabled: isCustom ? capLocked : accessLocked,
                  onChange: next => isCustom
                    ? setCapMode(tool.id, savedMode, next ? 'always' : 'off')
                    : void commitAccess(toggleTargetAccess(access, tool.id, next)),
                })))
            })),
      hardConflictTools.length > 0
        ? h('div', { className: 'bt-equip-block', 'data-equip-block': 'hard-conflict' },
            h('div', { className: 'bt-equip-subhead' }, h('span', null, t('Blocked hard-conflict tools'))),
            h('div', { className: 'bt-access-inv' },
              hardConflictTools.map(tool => h('code', { key: tool, className: 'bt-equip-chip bt-equip-chip-deny' }, tool))))
        : null),

    // 3. Runtime Summary + Collapsible Security & External
    h('section', { className: 'bt-equip-section', 'data-equip-section': 'runtime' },
      h('div', { className: 'bt-section-title' }, t('Runtime')),
      h('div', { className: 'bt-drawer-model' },
        h('div', { className: 'bt-equip-subhead' }, h('span', null, t('Model'))),
        h(ModelMenu, {
          bot, roster, actions, run: exec, wide: true, inline: true, disabled: readOnly, sources: MODEL_SOURCES,
        }),
        modelOf(bot, roster) ? null : h('div', { className: 'bt-note' }, t('Pick a model and {name} can start.', { name: bot.name }))),
      h(PermissionRow, { bot, roster, actions, run: exec }),
      h('div', { className: 'bt-drawer-model' },
        h('div', { className: 'bt-equip-subhead' }, h('span', null, t('Working folder'))),
        h(WorkingFolders, {
          workDir: bot.workDir,
          extraDirs: bot.extraDirs ?? [],
          multiple: true,
          compact: true,
          wide: true,
          actions,
          run: exec,
          disabled: readOnly,
          onChange: patch => exec(actions.updateBot(bot.id, patch)),
        })),
      h('div', { className: 'bt-equip-sec-wrap' },
        h('button', {
          type: 'button',
          className: 'bt-equip-toggle',
          'aria-expanded': securityOpen,
          onClick: () => setSecurityOpen(value => !value),
        },
        h('span', { className: 'bt-equip-toggle-label' },
          h(ShieldIcon),
          t('Security & External')),
        securityOpen ? h(ChevronDownIcon) : h(ChevronRightIcon)),
        securityOpen
          ? h('div', { className: 'bt-equip-security', 'data-equip-block': 'security' },
              h('div', { className: 'bt-equip-kv' },
                h('span', { className: 'bt-equip-kv-k' }, t('Role identity')),
                h('span', { className: 'bt-tag' }, isMainBot ? t('Main Bot') : t('Normal Bot'))),
              h('div', { className: 'bt-equip-sec-item' },
                h('div', { className: 'bt-equip-kv' },
                  h('span', { className: 'bt-equip-kv-k' }, t('Host Self-Protection')),
                  h('span', { className: 'bt-tag bt-equip-badge', 'data-source': 'builtin' }, t('Always on'))),
                h('span', { className: 'bt-set-hint' }, t('Blocks access to DSH home, state, secrets, and host databases (host-guard.js).'))),
              h('div', { className: 'bt-equip-sec-item' },
                h('span', { className: 'bt-equip-kv-k' }, t('Secrets scope')),
                secretsInScope.length > 0
                  ? h('div', { className: 'bt-access-inv' },
                      secretsInScope.map(name => h('code', { key: name, className: 'bt-equip-chip' }, name)))
                  : h('span', { className: 'bt-set-hint' }, t('No secrets granted'))),
              h('div', { className: 'bt-equip-sec-item' },
                h('span', { className: 'bt-equip-kv-k' }, t('Edge grants')),
                edgeGrants.length > 0
                  ? h('div', { className: 'bt-access-inv' },
                      edgeGrants.map(grant => h('code', { key: String(grant), className: 'bt-equip-chip' }, String(grant))))
                  : h('span', { className: 'bt-set-hint' }, t('No Edge grants configured.'))))
          : null)))
}

// A group's face in its details: its first members side by side, each on a disc that
// cuts into the one before, and how many more there are.
const PILE_MAX = 4
function MemberPile({ room, roster }) {
  const members = room.members.map(id => roster.byId[id]).filter(Boolean)
  const shown = members.length > PILE_MAX ? members.slice(0, PILE_MAX - 1) : members
  const more = members.length - shown.length
  return h('span', { className: 'bt-pile', 'aria-hidden': true },
    shown.map((bot, index) => h('span', { key: bot.id, className: 'bt-pile-face', style: { animationDelay: `${index * 40}ms` } }, h(BotMark, { bot, size: 44, live: true }))),
    more > 0 ? h('span', { key: 'more', className: 'bt-pile-face bt-pile-more', style: { animationDelay: `${shown.length * 40}ms` } }, `+${more}`) : null)
}

const markOf = entry => (entry?.state === 'ask' ? 'alert' : entry?.state === 'work' ? workState(entry.doing) : 'idle')

function MemberRow({ member, entry, room, roster, actions }) {
  const activeHere = entry?.here === true || entry?.approvals.some(item => item.roomId === room.id) || entry?.computerAsks.length > 0
  const activity = activeHere && actions.openGroupActivity
  const label = activity ? t('View {name}’s group activity', { name: member.name }) : t("Open {name}'s chat", { name: member.name })
  return h('div', { role: 'listitem', className: 'bt-member' },
    h('div', { className: 'bt-member-row' },
      h('button', { type: 'button', className: 'bt-member-open', title: label, onClick: () => {
        if (activity) activity(room.id, member.id, entry.doing?.since, entry.doing?.switching === true)
        else actions.openSession(member.id)
      } },
        h(BotMark, { bot: member, size: 32, state: markOf(entry) }),
        h('span', { className: 'bt-member-text' },
          h('span', { className: 'bt-member-line' },
            h('span', { className: 'bt-member-name' }, member.name),
            room.admin === member.id ? h('span', { className: 'bt-tag' }, t('Admin')) : null),
          h(MemberState, { entry, bot: member, room, roster }))),
      h(StopMemberWork, { entry, bot: member, room, actions })),
    h(MemberApprovals, { entry, bot: member, actions, readOnly: Boolean(roster?.readOnly) }))
}

// A group's overview: what members read, who is in it, who answers, and what it
// remembers. Changes are made in its settings.
function GroupOverview({ room, roster, actions, usage, useWork, useComputer, openSettings }) {
  const members = room.members.map(id => roster.byId[id]).filter(Boolean)
  const { entries } = useMemberWork(room, useWork, useComputer)
  return [
    room.notice
      ? h(About, { key: 'notice', title: 'Notice', text: room.notice })
      : h('button', { key: 'notice', type: 'button', className: 'bt-more', onClick: openSettings }, t('Add a notice in group settings')),
    h(GroupTodos, { key: 'todos', room, actions }),
    h('div', { key: 'members' },
      h('div', { className: 'bt-members-head' },
        h('div', { className: 'bt-section-title' }, t('Members · {count}', { count: members.length })),
        h(StopRoomWork, { room, entries, actions })),
      h('div', { className: 'bt-members', role: 'list' }, members.map(member => h(MemberRow, {
        key: member.id, member, entry: entries.find(item => item.id === member.id), room, roster, actions,
      })))),
    h(GroupDelegations, { key: 'delegations', room, roster, actions, useWork }),
    h('div', { key: 'tasks' }, h(TaskBoard, { room, roster, actions })),
    h('div', { key: 'goal' }, h('div', { className: 'bt-section-title' }, t('Goal')),
      h('div', { className: 'bt-kv' },
        room.goal
          ? [h('span', { key: 't' }, room.goal.title, ' ', h('span', { className: 'bt-note' }, goalView(room.goal, { roster })?.barLabel ?? '')),
            h('button', {
              key: 's', type: 'button', className: 'bt-soft bt-soft-sm',
              onClick: () => {
                actions.toggleGoal(room.id)
                // On a narrow layout the panel is a drawer over the header: leave it.
                if (typeof document !== 'undefined' && document.querySelector('[data-rightbar-fullscreen]')) actions.closeOverlay()
              },
            }, t('Show'))]
          : h('button', {
            type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canSetGoal(room, roster),
            title: hasGoalAdmin(room, roster) ? undefined : t('This group has no admin'),
            onClick: () => actions.composeGoal(room.id),
          }, t('Set a goal')))),
    h('div', { key: 'mode' }, h('div', { className: 'bt-section-title' }, t('Who answers')),
      h('div', { className: 'bt-kv' }, h('span', null, t(ROOM_MODES.find(([id]) => id === shownMode(room, roster))?.[1] ?? 'Everyone')))),
    room.permission ? h('div', { key: 'permission' }, h('div', { className: 'bt-section-title' }, t('Permissions')),
      h('div', { className: 'bt-kv' }, h('span', { className: presetDanger(room.permission) ? 'bt-perm-danger' : undefined }, presetName(room.permission, roster.permissions)))) : null,
    roster.memory === false ? null : h(MemoryRow, { key: 'memory', owner: { id: room.id, name: room.name, group: true }, actions }),
    usage ? h('div', { key: 'usage' }, h('div', { className: 'bt-section-title' }, t('Usage')),
      h('div', { className: 'bt-kv' }, h('span', null, room.name), h('span', null, usage))) : null,
  ]
}

export function DetailsDrawer({ sessionId, startRenaming, startTab, hasStrip, extraMenuItems = [], onSelectSideApp = null, describeData = null, roster, actions, useSessions, useSessionStatus, useActivity, useWork, useBrowserHolds, useComputer }) {
  useSyncExternalStore(subscribeSideApps, sideAppsVersion, sideAppsVersion)
  const owner = roster.byId[sessionId]
  const part = owner ? currentPart(owner) : sessionId
  const isMainBot = isMainOf(roster, owner?.id)
  const [tab, setTab] = useState('details')
  const room = roster.roomsById[sessionId]
  // The info pane swaps its overview for the Bot or group settings view in place.
  const [view, setView] = useState(startTab === 'settings' && (owner || room) ? 'settings' : 'overview')
  const [editing, setEditing] = useState(Boolean(startRenaming && (roster.byId[sessionId] || roster.roomsById[sessionId])))
  const [draftName, setDraftName] = useState(roster.byId[sessionId]?.name ?? (roster.roomsById[sessionId]?.named ? roster.roomsById[sessionId].name : ''))
  const cancellingRename = useRef(false)
  const cancelRename = () => { cancellingRename.current = true; setEditing(false) }
  useEscape(cancelRename, editing)
  const [error, setError] = useState('')
  const bot = owner
  const tabs = ['details']
  const activeTab = tabs.includes(tab) ? tab : 'details'
  const glide = useGlide(`${activeTab}:${tabs.join(',')}`, { axis: 'both', syncKey: tabs.map(key => t(TAB_LABELS[key])).join(',') })
  // The settings view comes in from the right and the overview back from the left; a
  // new tab clears from a blur. The first view arrives with the panel.
  const last = useRef({ view, tab: activeTab, move: undefined })
  if (last.current.view !== view) last.current = { view, tab: activeTab, move: view === 'settings' ? 'in' : 'out' }
  else if (last.current.tab !== activeTab) last.current = { view, tab: activeTab, move: 'tab' }
  const move = last.current.move
  const side = move === 'tab' ? undefined : move
  const close = () => actions.closeOverlay()
  const running = useSessionStatus(map => map.get(part)?.running === true)
  const failed = lastTurnFailed(bot, useSessions(list => latestTurnOf(list, part)))
  const doing = useActivity(map => map[bot?.id ?? sessionId])
  const { fgApproval, bgApproval } = useBotApprovals(bot?.id, useWork, useComputer)
  const handoff = useBotHandoff(bot?.id, useBrowserHolds, useComputer)
  const botMarkState = bot ? dmMarkState({
    running,
    doing,
    failed,
    background: false,
    waitingApproval: false,
    fgApproval,
    bgApproval,
    handoff,
    pending: botPendingOf(roster, bot),
  }) : 'idle'
  const usage = useSessions(list => usageOf(list, [part, ...(bot?.parts ?? room?.parts ?? [])]))
  const run = promise => Promise.resolve(promise)
    .then(() => { setError(''); return true })
    .catch(failure => { setError(failure?.message ?? String(failure)); return false })
  const errorLine = error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null
  if ((bot || room) && view === 'settings') {
    return [
      h('div', { key: 'head', className: 'bt-subhead', 'data-move': move, 'data-window-drag': !hasStrip || undefined },
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to details'), onClick: () => setView('overview') }, h(ChevronLeftIcon)),
        h('span', { className: 'bt-subhead-title' }, bot ? t('Settings') : t('Group settings')),
        hasStrip ? null : h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close details'), onClick: close }, h(CloseIcon))),
      h('div', { key: 'set-body', className: 'bt-drawer-body bt-set-body', 'data-move': move }, errorLine,
        bot ? h(BotSettingsForm, { key: bot.id, bot, roster, actions, run, drawer: true }) : h(GroupSettingsForm, { room, roster, actions, run, onDeleted: close })),
    ]
  }
  // The `+` button opens Browser, a new side chat, and workspace tabs; it hides
  // when none of them applies.
  const baseMore = drawerMenuKeys({
    bot: bot !== undefined,
    room: room !== undefined,
    canBrowse: false,
    canTerminal: actions.canOpenTerminal?.() === true,
    canFiles: actions.canOpenFiles?.() === true,
  }).map(key => menuItemFor(key, actions, sessionId))
  const pluginMore = (bot !== undefined || room !== undefined)
    ? sideAppMenuItems(sessionId, actions, id => (onSelectSideApp ? onSelectSideApp(id) : actions.setPanelView?.(id)), extraMenuItems)
    : []
  const more = pluginMore.length > 0
    ? (baseMore.length > 0 ? [...baseMore, { sep: true }, ...pluginMore] : pluginMore)
    : baseMore
  const top = h('div', { className: 'bt-drawer-top', 'data-move': side, 'data-window-drag': !hasStrip || undefined },
    bot || room ? h('button', { type: 'button', className: 'bt-round', 'aria-label': bot ? t('Edit Bot') : t('Group settings'), title: bot ? t('Edit Bot') : t('Group settings'), 'data-info-row': 'settings', onClick: () => setView('settings') }, h(GearIcon)) : null,
    more.length > 0 ? h('span', { 'data-info-row': 'more' }, h(PanelMenu, { items: more, className: 'bt-round', 'aria-label': t('New tab') })) : null,
    hasStrip ? null : h('button', { type: 'button', className: 'bt-round', 'aria-label': t('Close details'), onClick: close }, h(CloseIcon)))
  if (!bot && !room) {
    return [h(Fragment, { key: 'top' }, top),
      h('div', { key: 'body', className: 'bt-drawer-body' }, h('div', { className: 'bt-muted' }, t('This conversation is not part of your Bot team.')))]
  }
  const current = bot?.name ?? room.name
  const saveName = async () => {
    if (cancellingRename.current) { cancellingRename.current = false; return }
    setEditing(false)
    const next = draftName.trim()
    if (next === current || (room && !room.named && next === '')) return
    if (bot && next) await run(actions.updateBot(bot.id, { name: next }))
    // An empty group name goes back to naming the group after its members.
    if (room) await run(actions.updateRoom(room.id, { name: next }))
  }
  const subtitle = bot ? undefined : roomSubtitle(room, roster)
  return [h(Fragment, { key: 'top' }, top),
    h('div', { key: 'id', className: 'bt-drawer-id', 'data-move': side },
      bot ? h(BotAvatar, { bot, size: 64, state: botMarkState, main: isMainBot, badge: false, gaze: true, pokeable: true })
        : h(MemberPile, { room, roster }),
      editing
        ? h('input', {
            className: 'bt-drawer-name-input', autoFocus: true, value: draftName, 'aria-label': bot ? t('Bot name') : t('Group name'),
            placeholder: room ? t('Name after members') : undefined,
            onChange: event => setDraftName(event.target.value), onBlur: saveName,
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !event.nativeEvent?.isComposing && event.keyCode !== 229) void saveName()
              if (event.key === 'Escape' && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
                event.preventDefault?.()
                event.stopPropagation?.()
                event.nativeEvent?.stopPropagation?.()
                cancelRename()
              }
            },
          })
        : h('button', { type: 'button', className: 'bt-drawer-name', 'aria-label': t('Rename {name}', { name: current }), title: t('Rename'), onClick: () => { cancellingRename.current = false; setDraftName(room && !room.named ? '' : current); setEditing(true) } }, current),
      bot
        ? (roster.readOnly
            ? (bot.role ? h('span', { className: 'bt-drawer-role' }, bot.role) : null)
            : h(BotLabel, { key: `role:${bot.id}`, bot, actions, run }))
        : subtitle ? h('span', { className: 'bt-drawer-role' }, subtitle) : null),
    tabs.length > 1 ? h('div', { key: 'tabs', ref: glide.box, className: 'bt-tabs', role: 'tablist', 'data-move': side },
      h('span', { ref: glide.thumb, className: 'bt-thumb', 'aria-hidden': true }),
      tabs.map(key => h('button', { key, type: 'button', role: 'tab', className: 'bt-tab', 'aria-selected': activeTab === key, onClick: () => setTab(key) },
        t(TAB_LABELS[key])))) : null,
    h('div', { key: `body:${activeTab}`, className: 'bt-drawer-body', 'data-move': move },
      errorLine,
      room && activeTab === 'details' ? h(GroupOverview, { room, roster, actions, usage, useWork, useComputer, openSettings: () => setView('settings') }) : null,
      bot && activeTab === 'details' ? [
        h(RunStats, { key: 'stats', bot, part, running, actions }),
        roster.readOnly
          ? (bot.instructions ? h(About, { key: `about:${bot.id}`, title: 'Identity & Prompt', text: bot.instructions }) : null)
          : h(About, {
              key: `about:${bot.id}`, title: 'Identity & Prompt', text: bot.instructions ?? '', label: t('Instructions'), placeholder: t('What this Bot is responsible for…'),
              onSave: instructions => run(actions.updateBot(bot.id, { instructions })),
            }),
        h(BotEquipmentPanel, { key: `equip:${bot.id}`, bot, roster, actions, run, describeData }),
        roster.memory === false ? null : h(MemoryRow, { key: 'memory', owner: { id: bot.id, name: bot.name }, actions }),
        usage ? h('div', { key: 'usage' }, h('div', { className: 'bt-section-title' }, t('Usage')),
          h('div', { className: 'bt-kv' }, h('span', null, bot.name), h('span', null, usage))) : null,
        h(ScheduleSummary, { key: 'routines', bot, actions }),
      ] : null)]
}
