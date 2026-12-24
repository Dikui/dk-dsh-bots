import { createElement as h, Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { paintCss } from './inks.js'
import { CHARACTERS, PICKER_SHAPES, CHARACTER_COLORS, SHAPES, hasShape, shapeOf, bodyOf, maskBox, holes, nextMarkSerial } from './characters.js'
import { isMainOf } from './sources.js'
import { PencilIcon, ChevronRightIcon } from './icons.js'
import { lookOf, BotMark } from './mark.js'
import { MODEL_SOURCES, ModelMenu, modelOf } from './model-menu.js'
import { botEngineOf } from './agent-routes.js'
import { WorkingFolders } from './folder-menu.js'
import { BotSchedules } from './schedules.js'
import { BotCapabilitiesCard } from './capability-settings.js'
import { BotDshAccessCard } from './bot-dsh-access.js'
import { CapabilityNotice, TeamCapabilityPicker, isRowAssignedToBot, isRowDeniedForBot, useCapabilityMode } from './team-capabilities.js'
import { AvatarLibraryPanel, avatarImage } from './avatar-library.js'
import { useMemoryCount } from './memory-panel.js'
import { SPRING_SHAPE, SPRING_TAP, spring, useGlide, useLinger } from './motion.js'
import { t } from './i18n.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { ApprovalSettings } from './approval-settings.js'
import { InlineText, SettingCard as Card, SettingRow, Switch, SwitchRow } from './ui/controls.js'
import { savedTemplatesForRoster, suggestTemplateName } from './bot-templates.js'
import { TEMPLATE_NAME_MAX } from '../shared/bot-templates.js'
import { isImeComposing } from './enter-key.js'

export { Card, InlineText, Switch, SwitchRow }

const capitalize = word => word[0].toUpperCase() + word.slice(1)

// One labelled card row with its control on the right, or below when `stack`.
export function Row({ label, hint, stack = false, children }) {
  return h(SettingRow, { label, hint, stack, asLabel: true }, children)
}

function modelHint(bot, roster) {
  const shown = modelOf(bot, roster)
  if (shown === undefined) return t('Pick the model this Bot runs on.')
  if (!shown.served && (roster.models ?? []).length > 0) return t('This model is not available now. Pick another one.')
  if (bot.appliedModel && bot.appliedModel === bot.model) return ''
  return t('Applies from the next message.')
}

// The Model & local-agent card in Bot settings. The one picker holds DeepSeek Harness
// models and local agents; a pick that keeps the Bot on what it runs on saves at once,
// and one that moves it to the other, or from one local agent to another, asks first.
// The confirmation is the picker's own inline view, so it never becomes a second picker.
export function RunModeCard({ bot, roster, actions, run, Card: CardBox = Card, disabled = false, hint, drawer = false }) {
  const readOnly = Boolean(roster.readOnly)
  const blocked = disabled || readOnly
  const currentEngine = botEngineOf(bot)
  const engineName = currentEngine === undefined
    ? t('Built-in engine')
    : ((roster?.models ?? []).find(model => model.provider === currentEngine)?.providerName ?? currentEngine)
  const modelMenu = h(ModelMenu, {
    bot, roster, actions, run, inline: true, disabled: blocked, sources: MODEL_SOURCES,
  })
  return h(CardBox, { title: t('Model') },
    drawer
      ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-runmode-drawer-row' },
          modelMenu,
          hint ? h('span', { className: 'bt-set-hint bt-runmode-drawer-hint' }, hint) : null)
      : h('div', { className: 'bt-set-row bt-bs-row' },
          h('span', { className: 'bt-set-copy' },
            h('span', { className: 'bt-bs-label' }, engineName),
            hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
          modelMenu))
}

// The selection ring of a picker cell follows the shape: a 1px line 3px outside it.
function ShapeRing({ shape, size }) {
  const maskId = useRef('')
  if (maskId.current === '') maskId.current = `bt-ring-${nextMarkSerial()}`
  const def = shapeOf(shape)
  const unit = def.size / size
  const markup = `<defs><mask id="${maskId.current}" ${maskBox(def.size)}>${holes(def, `<g stroke="#000" stroke-width="${6 * unit}" stroke-linejoin="round">${bodyOf(def, '#000', true)}</g>`)}</mask></defs><g mask="url(#${maskId.current})" stroke="currentColor" stroke-width="${8 * unit}" stroke-linejoin="round">${bodyOf(def, 'currentColor', true)}</g>`
  return h('svg', { className: 'bt-ring', viewBox: `0 0 ${def.size} ${def.size}`, 'aria-hidden': true, dangerouslySetInnerHTML: { __html: markup } })
}

// Every character shape, five to a row (four on narrow screens), then the color swatches.
export function CharacterGrid({ look, hasPhoto = false, onShape, onColor }) {
  const builtIn = new Set(PICKER_SHAPES)
  const shapes = [...PICKER_SHAPES, ...Object.keys(SHAPES).filter(id => !builtIn.has(id) && (!Object.hasOwn(CHARACTERS, id) || typeof SHAPES[id]?.body === 'function'))]
  return h(Fragment, null,
    h('div', { className: 'bt-shapes', role: 'group', 'aria-label': t('Character shape') }, shapes.map(id => h('button', {
      key: id, type: 'button', className: 'bt-shape', 'aria-label': t(shapeOf(id).label), title: t(shapeOf(id).label), 'aria-pressed': !hasPhoto && look.shape === id,
      onClick: () => onShape(id),
    }, h(ShapeRing, { shape: id, size: 36 }), h(BotMark, { look: { shape: id, color: look.color }, size: 36 })))),
    h('div', { className: 'bt-colors', role: 'group', 'aria-label': t('Character color') }, CHARACTER_COLORS.map(color => h('button', {
      key: color, type: 'button', className: 'bt-color', 'aria-label': t(capitalize(color)), title: t(capitalize(color)), 'aria-pressed': look.color === color,
      onClick: () => onColor(color),
    }, h('span', { style: { background: paintCss(color) } })))))
}

// The avatar editor: the Bot tab picks a character (every click saves), the
// Upload tab takes a photo, the Library tab picks one the user imported before, and
// Reset returns to the look the Bot id gives.
export function AvatarEditor({ bot, room, actions, run, onClose, leaving = false }) {
  const look = room ? { image: room.avatar?.image } : lookOf(bot)
  const [tab, setTab] = useState(room || look.image ? 'upload' : 'bot')
  const [over, setOver] = useState(false)
  const ref = useRef(null)
  const fileRef = useRef(null)
  const savePhoto = image => room
    ? actions.updateRoom(room.id, { avatar: { image } })
    : actions.updateBot(bot.id, { avatar: { ...(bot.avatar ?? {}), image } })
  const reset = () => room
    ? actions.updateRoom(room.id, { avatar: null })
    : actions.updateBot(bot.id, { avatar: null, color: null })
  const upload = (file) => {
    if (file) void run(avatarImage(file).then(savePhoto))
  }
  useEffect(() => {
    const onDown = (event) => {
      if (!(event.target instanceof Element) || ref.current?.contains(event.target) || event.target.closest('.bt-avatar-trigger')) return
      onClose()
    }
    window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('mousedown', onDown) }
  }, [onClose])
  useEscape(onClose, true, { priority: ESCAPE_PRIORITY.MENU })
  useEffect(() => {
    if (tab !== 'upload') return undefined
    const onPaste = (event) => {
      const file = [...(event.clipboardData?.files ?? [])].find(item => item.type.startsWith('image/'))
      if (file) { event.preventDefault(); upload(file) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [tab, bot, room])
  const hasPhoto = Boolean(look.image)
  const glide = useGlide(tab, { syncKey: `${t('Bot')}:${t('Upload')}:${t('Library')}` })
  return h(Dialog, { variant: 'anchored', dismiss: 'none', dialogRef: ref, leaving, label: t('Avatar editor'), className: 'bt-avedit' },
    h('div', { className: 'bt-avedit-top' },
      h('div', { ref: glide.box, role: 'tablist', 'aria-label': t('Avatar source'), className: 'bt-avedit-tabs' },
        h('span', { ref: glide.thumb, className: 'bt-thumb', 'aria-hidden': true }),
        [...(room ? [] : [['bot', 'Bot']]), ['upload', 'Upload'], ['library', 'Library']].map(([id, label]) => h('button', { key: id, type: 'button', role: 'tab', className: 'bt-avedit-tab', 'aria-selected': tab === id, onClick: () => setTab(id) }, t(label)))),
      h('button', {
        type: 'button', className: 'bt-avedit-tab bt-avedit-reset', title: room ? t('Remove photo') : t('Reset character to default'),
        onClick: () => run(reset()),
      }, t('Reset'))),
    tab === 'bot' ? h(CharacterGrid, {
      look, hasPhoto,
      onShape: shape => run(actions.updateBot(bot.id, { avatar: { shape } })),
      onColor: color => run(actions.updateBot(bot.id, { color })),
    }) : null,
    tab === 'upload' ? h('div', {
      className: 'bt-dropzone', 'data-over': over || undefined,
      onDragOver: (event) => { event.preventDefault(); setOver(true) },
      onDragLeave: () => setOver(false),
      onDrop: (event) => { event.preventDefault(); setOver(false); upload(event.dataTransfer.files?.[0]) },
    },
    hasPhoto ? h('img', { src: look.image, alt: '' }) : null,
    h('div', null, t('Drag, drop, or paste an image')),
    h('div', { className: 'bt-actions', style: { justifyContent: 'center' } },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => fileRef.current?.click() }, hasPhoto ? t('Replace') : t('Browse files')),
      hasPhoto ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => run(room ? reset() : actions.updateBot(bot.id, { avatar: hasShape(bot.avatar?.shape) ? { shape: bot.avatar.shape } : null })) }, t('Remove photo')) : null),
    h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, onChange: (event) => { const file = event.target.files?.[0]; event.target.value = ''; upload(file) } })) : null,
    // A photo from the library is the same photo the user uploaded before: the Bot
    // keeps its own copy, and the library keeps its entry.
    tab === 'library' ? h(AvatarLibraryPanel, {
      actions,
      onPick: entry => run(savePhoto(entry.image)),
    }) : null)
}

function ExternalAccessCard({ bot, actions, save, isMainBot, readOnly }) {
  const enabled = !isMainBot && bot.externalAccess === true
  const canQuery = enabled && typeof actions?.edgeAdminStatus === 'function'
  const [gateway, setGateway] = useState(null)
  const [users, setUsers] = useState([])
  const [grantedIds, setGrantedIds] = useState(() => new Set())
  const [grantBusy, setGrantBusy] = useState('')
  const [grantError, setGrantError] = useState('')

  useEffect(() => {
    if (!canQuery) {
      setGateway(null)
      setUsers([])
      setGrantedIds(new Set())
      setGrantError('')
      return undefined
    }
    let alive = true
    const load = async () => {
      try {
        const status = await actions.edgeAdminStatus()
        if (!alive) return
        if (!status || status.available === false) {
          setGateway({ available: false, reason: status?.reason || 'unavailable' })
          return
        }
        setGateway({ available: true, ...status })
        const [usersRes, grantsRes] = await Promise.all([
          actions.edgeAdminUsersList?.() ?? [],
          actions.edgeAdminGrantsList?.({ botId: bot.id }) ?? [],
        ])
        if (!alive) return
        const userList = Array.isArray(usersRes) ? usersRes : (usersRes?.users ?? [])
        const grantList = Array.isArray(grantsRes) ? grantsRes : (grantsRes?.grants ?? [])
        setUsers(userList)
        setGrantedIds(new Set(grantList
          .filter(entry => (entry?.botId ?? entry?.bot_id) === bot.id)
          .map(entry => entry?.userId ?? entry?.user_id)
          .filter(Boolean)))
        setGrantError('')
      } catch (failure) {
        if (!alive) return
        setGateway({ available: false, reason: failure?.code || failure?.message || 'unavailable' })
      }
    }
    void load()
    return () => { alive = false }
  }, [canQuery, bot.id, actions])

  const toggleGrant = async (userId, nextGranted) => {
    if (readOnly || !enabled || grantBusy || typeof actions?.edgeAdminGrantSet !== 'function') return
    setGrantBusy(userId)
    setGrantError('')
    try {
      await actions.edgeAdminGrantSet({ userId, botId: bot.id, granted: nextGranted })
      setGrantedIds((prev) => {
        const next = new Set(prev)
        if (nextGranted) next.add(userId)
        else next.delete(userId)
        return next
      })
    } catch (failure) {
      setGrantError(failure?.message ?? String(failure))
    } finally {
      setGrantBusy('')
    }
  }

  return h(Card, { title: t('External access') },
    h(SwitchRow, {
      settingId: 'external-access',
      label: t('Allow external access (parallel sessions)'),
      hint: isMainBot
        ? t('Main Bots cannot be exposed externally.')
        : t('Allow authorized external members to talk to this Bot in isolated parallel sessions.'),
      on: enabled,
      disabled: readOnly || isMainBot,
      onChange: on => save({ externalAccess: Boolean(on) }),
    }),
    enabled && gateway?.available === false
      ? h('div', { className: 'bt-set-row bt-bs-row', 'data-external-unavailable': '' },
          h('span', { className: 'bt-set-hint' },
            t('External access gateway is unavailable or read-only ({reason}).', { reason: gateway.reason || 'unavailable' })))
      : null,
    enabled && gateway?.available === true && users.length > 0
      ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack', 'data-external-grants': '' },
          h('span', { className: 'bt-bs-label' }, t('Member access')),
          h('div', { className: 'bt-ea-checks' },
            users.map((user) => {
              const uid = user.id
              const checked = grantedIds.has(uid)
              return h('label', { key: uid, className: 'bt-ea-check' },
                h('input', {
                  type: 'checkbox',
                  checked,
                  disabled: readOnly || grantBusy === uid,
                  onChange: event => void toggleGrant(uid, event.target.checked),
                }),
                h('span', null, user.name || uid),
                user.enabled === false || user.enabled === 0
                  ? h('span', { className: 'bt-tag' }, t('Disabled'))
                  : null)
            })),
          grantError ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, grantError) : null)
      : null,
    typeof actions?.openSettings === 'function'
      ? h('button', {
          type: 'button',
          className: 'bt-set-row bt-bs-row',
          onClick: () => actions.openSettings('external-access'),
        },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, t('Manage external access')),
          h('span', { className: 'bt-set-hint' }, t('Configure members, Tokens, bot grants, and active threads.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))
      : null)
}

function nextRouting(bot, field, rawValue) {
  const merged = { ...(bot.routing ?? {}), [field]: String(rawValue ?? '').trim() }
  const handles = String(merged.handles ?? '').trim()
  const excludes = String(merged.excludes ?? '').trim()
  if (!handles) delete merged.handles
  else merged.handles = handles
  if (!excludes) delete merged.excludes
  else merged.excludes = excludes
  return handles || excludes ? merged : null
}

function RoutingCard({ bot, save, readOnly }) {
  return h(Card, { title: t('Routing') },
    h(Row, { label: t('Handles'), stack: true },
      h(InlineText, {
        label: t('Handles'),
        value: bot.routing?.handles ?? '',
        multiline: true,
        maxLength: 300,
        className: 'bt-bs-input bt-bs-area bt-bs-area-sm',
        disabled: readOnly,
        placeholder: t('Tasks this Bot handles well…'),
        onSave: handles => save({ routing: nextRouting(bot, 'handles', handles) }),
      })),
    h(Row, { label: t('Excludes'), stack: true },
      h(InlineText, {
        label: t('Excludes'),
        value: bot.routing?.excludes ?? '',
        multiline: true,
        maxLength: 300,
        className: 'bt-bs-input bt-bs-area bt-bs-area-sm',
        disabled: readOnly,
        placeholder: t('Tasks this Bot should not handle…'),
        onSave: excludes => save({ routing: nextRouting(bot, 'excludes', excludes) }),
      })))
}

function MemoryCard({ bot, actions }) {
  const count = useMemoryCount(bot.id, actions)
  const empty = count === null || count === 0
  const label = count === null ? t('Loading…') : count === 0 ? t('Nothing saved yet') : count === 1 ? t('1 entry') : t('{count} entries', { count })
  return h(Card, { title: t('Memory') },
    h('button', { type: 'button', className: 'bt-set-row bt-bs-row', 'aria-label': t("Manage {name}'s memory", { name: bot.name }), onClick: () => actions.openMemory(bot.id) },
      h('span', { className: 'bt-set-copy' }, h('span', { className: empty ? 'bt-set-hint' : 'bt-bs-label' }, label)),
      h('span', { className: 'bt-mem-row-go' }, t('Manage'), h(ChevronRightIcon))))
}

// What deleting the Bot also does, as sentences; empty when nothing beyond the
// archive happens. The host clears the admin only of groups the Bot is in.
export function deleteConsequences(bot, roster) {
  const orphaned = (roster?.rooms ?? []).filter(room => room.admin === bot.id && room.members?.includes(bot.id))
  if (orphaned.length === 0) return []
  return [t('{names} will have no admin.', { names: orphaned.map(room => room.name).join(', ') })]
}

// A Bot's settings as grouped cards: who it is (avatar, name, label), what it runs on
// (model), what it does (instructions), its memory and tasks, its Main Bot role, its
// sidebar place, and copies.
export function BotSettingsForm({ bot, roster, actions, run, drawer = false, onOpenCapabilities }) {
  const readOnly = Boolean(roster?.readOnly)
  const [editing, setEditing] = useState(false)
  const [editorShown, editorLeaving] = useLinger(editing && !readOnly, 120)
  const [confirming, setConfirming] = useState(false)
  const [tplOpen, setTplOpen] = useState(false)
  const [tplName, setTplName] = useState('')
  const [tplBusy, setTplBusy] = useState(false)
  const [tplError, setTplError] = useState('')
  const [tplSaved, setTplSaved] = useState(false)
  const tplSavedTimer = useRef(0)
  const closeEditor = useCallback(() => setEditing(false), [])
  useEffect(() => {
    setTplOpen(false)
    setTplName('')
    setTplBusy(false)
    setTplError('')
    setTplSaved(false)
    if (tplSavedTimer.current) { clearTimeout(tplSavedTimer.current); tplSavedTimer.current = 0 }
  }, [bot.id])
  useEffect(() => () => { if (tplSavedTimer.current) clearTimeout(tplSavedTimer.current) }, [])
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const isMainBot = isMainOf(roster, bot.id)
  const onlyMain = isMainBot && (roster.mainBotIds ?? []).length === 1
  const isTile = roster.mainBotId === bot.id
  const save = patch => (readOnly ? undefined : run(actions.updateBot(bot.id, patch)))
  const duplicate = () => (readOnly ? undefined : run(actions.duplicateBot(bot.id).then(copy => actions.openSession(copy.id))))
  const hasTemplateContent = Boolean((bot.role ?? '').trim() || (bot.instructions ?? '').trim())
  const toggleSaveTemplate = () => {
    if (readOnly || !hasTemplateContent) return
    if (tplOpen) { setTplOpen(false); setTplError(''); return }
    const existing = savedTemplatesForRoster(roster).map(item => item.name)
    setTplName(suggestTemplateName((bot.role ?? '').trim() || (bot.name ?? '').trim(), existing))
    setTplError('')
    setTplSaved(false)
    setTplOpen(true)
  }
  const commitSaveTemplate = async () => {
    if (readOnly || tplBusy) return
    const cleanName = tplName.trim()
    const cleanRole = (bot.role ?? '').trim()
    const cleanInstructions = (bot.instructions ?? '').trim()
    if (!cleanName) { setTplError(t('Enter a template name')); return }
    if (!cleanRole && !cleanInstructions) { setTplError(t('Enter a label or instructions for the template')); return }
    setTplError('')
    setTplBusy(true)
    try {
      await actions.saveTemplate({ name: cleanName, role: cleanRole, instructions: cleanInstructions })
      setTplOpen(false)
      setTplName('')
      setTplSaved(true)
      if (tplSavedTimer.current) clearTimeout(tplSavedTimer.current)
      tplSavedTimer.current = setTimeout(() => setTplSaved(false), 3000)
    } catch (failure) {
      setTplError(failure?.message ?? String(failure))
    } finally {
      setTplBusy(false)
    }
  }
  const remove = () => { if (readOnly) return; if (confirming) void run(actions.deleteBot(bot.id)); else setConfirming(true) }
  const modelNote = modelHint(bot, roster)
  const mode = useCapabilityMode(actions, roster.revision, bot)
  const assigned = onOpenCapabilities && mode.ready
    ? mode.catalog.rows.filter(row => !row.teamDisabled && !isRowDeniedForBot(row, bot.id) && isRowAssignedToBot(row, bot.id)).length
    : null
  // DSH settings can change the model list at any time; the hint should match it.
  useEffect(() => { void actions.refreshModels?.() }, [bot.id])
  return h('div', { className: 'bt-bs' },
    h('div', { className: 'bt-bs-hero' },
      h('div', { className: 'bt-avatar-anchor' },
        h('button', { type: 'button', className: 'bt-avatar-trigger', disabled: readOnly, 'aria-label': t('Edit Bot avatar'), 'aria-expanded': editing && !readOnly, onClick: () => { if (!readOnly) setEditing(value => !value) } },
          h(BotMark, { bot, size: 64, live: true }),
          h('span', { className: 'bt-avatar-pencil', 'aria-hidden': true }, h(PencilIcon))),
        editorShown ? h(AvatarEditor, { bot, actions, run, onClose: closeEditor, leaving: editorLeaving }) : null),
      h('div', { className: 'bt-bs-who' },
        h('span', { className: 'bt-bs-name' }, bot.name),
        h('span', { className: 'bt-bs-sub' }, [bot.role, isMainBot ? t('Main Bot') : '', !isMainBot && bot.externalAccess === true ? t('External') : ''].filter(Boolean).join(' · ') || t('Bot')))),
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name') }, h(InlineText, { label: t('Name'), value: bot.name, placeholder: 'Bob', required: true, maxLength: 40, disabled: readOnly, onSave: name => save({ name }) })),
      h(Row, { label: t('Label') }, h(InlineText, { label: t('Label'), value: bot.role, placeholder: t('Research, admin…'), maxLength: 60, disabled: readOnly, onSave: role => save({ role }) })),
      h(Row, { label: t('Instructions'), stack: true },
        h(InlineText, { label: t('Instructions'), value: bot.instructions, multiline: true, disabled: readOnly, placeholder: t('What this Bot is responsible for…'), onSave: instructions => save({ instructions }) }))),
    h(RunModeCard, { bot, roster, actions, run, Card, disabled: readOnly, hint: modelNote, drawer }),
    h(Card, { title: t('Working folder') },
      h(WorkingFolders, {
        workDir: bot.workDir,
        extraDirs: bot.extraDirs,
        multiple: true,
        actions,
        run,
        disabled: readOnly,
        onChange: patch => save(patch),
      })),
    h(ApprovalSettings, { target: bot, roster, Card }),
    h(CapabilityNotice, { mode }),
    onOpenCapabilities ? h(Card, null,
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row', onClick: onOpenCapabilities },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Capabilities')),
          assigned === null ? null : h('span', { className: 'bt-set-hint' }, `${t('Assigned')} (${assigned})`)),
        h('span', { className: 'bt-mem-row-go' }, readOnly ? null : t('Manage'), h(ChevronRightIcon))))
      : mode.catalog.data
        ? h(TeamCapabilityPicker, { bot, roster, actions, run, disabled: readOnly || !mode.ready, drawer, catalog: mode.catalog })
        : mode.legacy ? h(BotCapabilitiesCard, { bot, roster, actions, run, Card, disabled: readOnly, drawer }) : null,
    mode.catalog.data && !onOpenCapabilities
      ? h('details', { className: 'bt-tc-advanced', 'data-advanced': 'dsh-compat' },
          h('summary', { className: 'bt-tc-advanced-summary' }, t('Advanced DSH compatibility')),
          h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Original DSH access mode, allow/deny rule editor, skill toggle and plugin inventory. Switching back to inheritance here clears an explicit DSH selection.'))),
          h(BotDshAccessCard, { bot, roster, actions, run, Card, disabled: readOnly || !mode.ready }))
      : mode.legacy ? h(BotDshAccessCard, { bot, roster, actions, run, Card, disabled: readOnly, legacyOnly: !mode.catalog.standalone }) : null,
    roster.memory === false ? null : h(MemoryCard, { bot, actions }),
    h(BotSchedules, { bot, roster, actions }),
    h(Card, null,
      onlyMain
        ? h('div', { className: 'bt-set-row bt-bs-row' },
            h('span', { className: 'bt-set-copy' },
              h('span', { className: 'bt-bs-label' }, t('Main Bot')),
              h('span', { className: 'bt-set-hint' }, t('The only Main Bot. To hand the role to another Bot, use Main Bot on the Bots page.'))),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('bots') }, t('Change')))
        : h(SwitchRow, {
          label: t('Main Bot'),
          hint: t('Can create and change Bots, and runs every group chat.'),
          on: isMainBot,
          disabled: readOnly,
          onChange: on => run(actions.setMain(bot.id, on)),
        })),
    h(ExternalAccessCard, { bot, actions, save, isMainBot, readOnly }),
    h(RoutingCard, { bot, save, readOnly }),
    // The Main Bot tile is always first and always shown, like in the context menu.
    isTile ? null : h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), on: bot.pinned === true, disabled: readOnly, onChange: pinned => run(actions.setFlags(bot.id, { pinned })) }),
      isMainBot ? null : h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: bot.hidden === true, disabled: readOnly, onChange: hidden => run(actions.setFlags(bot.id, { hidden })) })),
    h(Card, { title: t('Manage') },
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row', disabled: readOnly, onClick: duplicate },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Duplicate')), h('span', { className: 'bt-set-hint' }, t('A copy with the same job and model, and fresh memory.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon))),
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row', disabled: readOnly || !hasTemplateContent, 'aria-expanded': tplOpen && !readOnly, onClick: toggleSaveTemplate },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, t('Save as template')),
          h('span', { className: 'bt-set-hint' }, tplSaved ? t('Template saved') : !hasTemplateContent ? t('Add a label or instructions first.') : t('Save this Bot’s label and instructions as a reusable template.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon))),
      tplOpen && !readOnly ? h('div', { className: 'bt-bs-tpl-form' },
        h('div', { className: 'bt-bs-tpl-row' },
          h('input', {
            className: 'bt-input',
            value: tplName,
            maxLength: TEMPLATE_NAME_MAX,
            disabled: tplBusy,
            placeholder: t('Template name'),
            'aria-label': t('Template name'),
            onChange: event => setTplName(event.target.value),
            onKeyDown: (event) => {
              if (isImeComposing(event)) return
              if (event.key === 'Enter') {
                event.preventDefault?.()
                event.stopPropagation?.()
                event.nativeEvent?.stopPropagation?.()
                void commitSaveTemplate()
              } else if (event.key === 'Escape') {
                event.preventDefault?.()
                event.stopPropagation?.()
                event.nativeEvent?.stopPropagation?.()
                setTplOpen(false)
                setTplError('')
              }
            },
          }),
          h('div', { className: 'bt-bs-tpl-actions' },
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: tplBusy, onClick: () => { setTplOpen(false); setTplError('') } }, t('Cancel')),
            h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !tplName.trim() || tplBusy, onClick: () => void commitSaveTemplate() }, t('Save template')))),
        tplError ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, tplError) : null) : null,
      isMainBot ? null : h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', disabled: readOnly, 'data-confirm': confirming || undefined, onClick: remove },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, confirming ? t('Delete {name}?', { name: bot.name }) : t('Delete Bot')),
          confirming ? h('span', { className: 'bt-set-hint' }, [t('Click again to delete. Its chats are archived.'), ...deleteConsequences(bot, roster)].join(' ')) : null),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))))
}

export const BOT_SETTINGS_CSS = `
.bt-bs{display:flex;flex-direction:column;gap:22px;container-type:inline-size}
.bt-bs-hero{display:flex;align-items:center;gap:14px;padding:2px 4px}
.bt-bs-who{display:flex;flex-direction:column;min-width:0;gap:2px}
.bt-bs-name{font-size:17px;line-height:24px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-bs-sub{font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-bs .bt-avedit{left:-4px;transform:none;width:min(304px,100cqi,calc(100vw - 32px))}
.bt-bs-row{min-height:48px}
label.bt-bs-row{cursor:text}
.bt-bs-row>.bt-set-copy{flex:1 1 auto;min-width:0}
.bt-bs-label{font-size:13px;line-height:18px;font-weight:500}
.bt-bs-row>.bt-model-trigger{flex:0 1 auto;min-width:0;max-width:58%}
.bt-bs-row>.bt-model-inline{flex:none;width:min(340px,58%)}
.bt-bs-row>.bt-model-inline>.bt-model-trigger{width:100%;justify-content:space-between}
.bt-bs-row .bt-sel{flex:0 1 auto;min-width:0;max-width:58%}
.bt-bs-input{flex:0 1 220px;width:0;min-width:96px;max-width:58%;height:30px;box-sizing:border-box;margin:-4px -6px -4px 0;padding:0 8px;border:.5px solid transparent;border-radius:8px;background:none;color:var(--bt-ink);font:inherit;font-size:13px;text-align:right;outline:none;transition:background-color .14s ease,border-color .14s ease,box-shadow .14s ease}
.bt-bs-input:hover{background:var(--bt-hover)}
.bt-bs-input:focus{background:var(--bt-main);border-color:var(--bt-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent);text-align:left}
.bt-bs-input::placeholder{color:var(--bt-ink-3)}
.bt-bs-stack{flex-direction:column;align-items:stretch;gap:8px}
.bt-bs-row.bt-runmode-drawer-row{gap:6px}
.bt-bs-row.bt-runmode-drawer-row>.bt-model-trigger{flex:none;width:100%;min-width:0;max-width:100%;box-sizing:border-box;justify-content:space-between;padding:6px 10px 6px 12px}
.bt-bs-row.bt-runmode-drawer-row>.bt-model-inline,.bt-bs-row.bt-runmode-drawer-row>.bt-model-inline>.bt-model-trigger{width:100%;max-width:100%;box-sizing:border-box}
.bt-runmode{display:flex;flex-direction:column;gap:12px;padding:0 12px 12px}
.bt-runmode-confirm{display:flex;flex-direction:column;align-items:stretch;gap:8px;padding:12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-hover)}
.bt-runmode-head{display:flex;align-items:center;gap:8px;min-width:0}
.bt-runmode-logo{flex:none;width:22px;height:22px;border-radius:6px;box-shadow:0 0 0 .5px var(--bt-line-2);object-fit:cover;font-size:10px}
.bt-runmode-heading{display:flex;flex-direction:column;min-width:0;gap:1px}
.bt-runmode-title{font-size:13px;line-height:18px;font-weight:600;color:var(--bt-ink)}
.bt-runmode-target{font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-runmode-notes{display:flex;flex-direction:column;gap:4px;margin:0;padding:0 0 0 16px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-runmode-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:2px}
.bt-runmode-go{height:28px;min-width:0;padding:0 12px;font-size:12px;font-weight:500}
.bt-runmode.bt-runmode-drawer{gap:0;padding:0}
.bt-runmode-drawer>.bt-runmode-confirm{gap:10px;padding:14px 16px 16px;border:0;border-radius:0;background:color-mix(in srgb,var(--bt-hover) 55%,transparent)}
.bt-runmode-drawer .bt-runmode-head{flex-direction:column;align-items:stretch;gap:5px}
.bt-runmode-drawer .bt-runmode-logo{width:16px;height:16px;border-radius:4px;font-size:8px}
.bt-runmode-drawer .bt-runmode-title{line-height:19px;text-wrap:pretty}
.bt-runmode-drawer .bt-runmode-target{display:flex;align-items:center;gap:6px;font-weight:500;overflow:visible;white-space:normal}
.bt-runmode-drawer .bt-runmode-target-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-runmode-drawer .bt-runmode-notes{gap:5px;padding-left:14px;line-height:18px;text-wrap:pretty}
.bt-runmode-drawer .bt-runmode-notes li::marker{color:var(--bt-ink-3)}
.bt-runmode-drawer-hint{padding:0 2px}
.bt-bs-area{flex:none;width:100%;min-width:0;max-width:100%;min-height:112px;height:auto;margin:0;padding:8px 11px;border:.5px solid var(--bt-line-2);background:var(--bt-card);line-height:19px;text-align:left;resize:vertical}
.bt-bs-area:hover:not(:focus){background:var(--bt-card);border-color:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
.bt-bs-danger .bt-bs-label{color:var(--bt-danger)}
.bt-bs-danger[data-confirm]{background:color-mix(in srgb,var(--bt-danger) 8%,transparent)}
.bt-bs-danger[data-confirm]:hover{background:color-mix(in srgb,var(--bt-danger) 12%,transparent)}
.bt-bs-tpl-form{display:flex;flex-direction:column;gap:8px;padding:10px 16px 12px;border-top:.5px solid var(--bt-line);background:var(--bt-hover)}
.bt-bs-tpl-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-bs-tpl-row>.bt-input{flex:1 1 160px;min-width:0;height:30px}
.bt-bs-tpl-actions{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.bt-ea-checks{display:flex;flex-wrap:wrap;gap:8px 14px}
.bt-ea-check{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:18px;color:var(--bt-ink);cursor:pointer}
.bt-ea-check input{accent-color:var(--bt-accent)}
.bt-bs-area-sm{min-height:60px}
.bt-switch{position:relative;flex:none;width:36px;height:20px;padding:0;border:0;border-radius:999px;background:var(--bt-line-2);cursor:pointer;transition:background-color .2s ease}
.bt-switch[aria-checked=true]{background:var(--bt-accent)}
.bt-switch:disabled{opacity:.45;cursor:default}
.bt-switch:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:var(--bt-knob);box-shadow:0 1px 2px rgba(0,0,0,.2);transition:${spring(SPRING_SHAPE, 'transform')},${spring(SPRING_TAP, 'width')}}
.bt-switch[aria-checked=true] .bt-switch-knob{transform:translateX(16px)}
.bt-switch:active:not(:disabled) .bt-switch-knob{width:21px}
.bt-switch[aria-checked=true]:active:not(:disabled) .bt-switch-knob{transform:translateX(11px)}
.bt-avedit :is(.bt-shapes,.bt-colors,.bt-dropzone){animation:bt-veil-in .18s ease-out}
/* Narrow cards (320px right details panel and phones): stack field rows so inputs and
   pickers never squeeze labels or hints into single-character vertical columns. */
@container (max-width:440px){
  .bt-bs-row:has(>.bt-bs-input:not(.bt-bs-area),>.bt-model-trigger,>.bt-model-inline,>.bt-sel,>.bt-select){flex-direction:column;align-items:stretch;gap:8px}
  .bt-bs-row:has(>.bt-bs-input:not(.bt-bs-area),>.bt-model-trigger,>.bt-model-inline,>.bt-sel,>.bt-select)>.bt-set-copy{width:100%;flex:none}
  .bt-bs-row>.bt-bs-input:not(.bt-bs-area){flex:none;width:100%;min-width:0;max-width:100%;height:34px;margin:0;padding:0 10px;text-align:left}
  .bt-bs-row>.bt-bs-input:not(.bt-bs-area):not(:focus){border:.5px solid var(--bt-line-2);background:var(--bt-card)}
  .bt-bs-row>.bt-bs-input:not(.bt-bs-area):hover:not(:focus){background:var(--bt-card);border-color:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
  .bt-bs-row>:is(.bt-model-trigger,.bt-model-inline,.bt-sel,.bt-select){flex:none;width:100%;min-width:0;max-width:100%;box-sizing:border-box;justify-content:space-between}
}
@media (max-width:768px){
  .bt-bs-row:has(>.bt-bs-input:not(.bt-bs-area),>.bt-model-trigger,>.bt-model-inline,>.bt-sel,>.bt-select){flex-direction:column;align-items:stretch;gap:8px}
  .bt-bs-row:has(>.bt-bs-input:not(.bt-bs-area),>.bt-model-trigger,>.bt-model-inline,>.bt-sel,>.bt-select)>.bt-set-copy{width:100%;flex:none}
  .bt-bs-row>.bt-bs-input:not(.bt-bs-area){flex:none;width:100%;min-width:0;max-width:100%;height:34px;margin:0;padding:0 10px;text-align:left}
  .bt-bs-row>.bt-bs-input:not(.bt-bs-area):not(:focus){border:.5px solid var(--bt-line-2);background:var(--bt-card)}
  .bt-bs-row>.bt-bs-input:not(.bt-bs-area):hover:not(:focus){background:var(--bt-card);border-color:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
  .bt-bs-row>:is(.bt-model-trigger,.bt-model-inline,.bt-sel,.bt-select){flex:none;width:100%;min-width:0;max-width:100%;box-sizing:border-box;justify-content:space-between}
}
@media (prefers-reduced-motion:reduce){.bt-switch,.bt-switch-knob{transition:none}.bt-avedit :is(.bt-shapes,.bt-colors,.bt-dropzone){animation:none}}
`
