import { createElement as h, useEffect, useRef, useState } from 'react'
import { BotMark } from './mark.js'
import { CharacterGrid } from './bot-settings.js'
import { CapabilityNotice, TeamCapabilityDraftPicker, useCapabilityMode } from './team-capabilities.js'
import { botTemplatesForRoster, savedTemplatesForRoster, suggestTemplateName } from './bot-templates.js'
import { TEMPLATE_NAME_MAX } from '../shared/bot-templates.js'
import { isImeComposing } from './enter-key.js'
import { PermissionPicker, presetName } from './permission-picker.js'
import { Choice, SwitchRow } from './ui/controls.js'
import { AvatarLibraryPanel, avatarImage } from './avatar-library.js'
import { DEFAULT_SHAPES, DEFAULT_COLORS } from './characters.js'
import { ChevronLeftIcon, CloseIcon } from './icons.js'
import { Dialog } from './ui/dialog.js'
import { createPayload, freshBotName, startModel } from './bot-draft.js'
import { FolderMenu } from './folder-menu.js'
import { MODEL_SOURCES, ModelMenu, useAgentModels } from './model-menu.js'
import { agentAvatar, isLocalRoute, modelsFor, routeOf } from './agent-routes.js'
import { hostText, t } from './i18n.js'
import { nameProblem } from '../shared/mentions.js'

const DEFAULT_DSH_ACCESS = () => ({ mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
const cloneDshAccess = raw => ({
  mode: raw?.mode === 'restrict' ? 'restrict' : 'inherit',
  skills: raw?.skills !== false,
  deny: [...(raw?.deny ?? [])],
  allow: [...(raw?.allow ?? [])],
  ...(Array.isArray(raw?.selected) ? { selected: [...raw.selected] } : {}),
})

const ReadingModels = () => h('span', { className: 'bt-loading' },
  h('i', { className: 'bt-loading-spin', 'aria-hidden': true }), t('Reading models…'))

const pick = list => list[Math.floor(Math.random() * list.length)]
const randomLook = (avoid = {}) => {
  const shapes = DEFAULT_SHAPES.filter(shape => shape !== avoid.shape)
  const colors = DEFAULT_COLORS.filter(color => color !== avoid.color)
  return { shape: pick(shapes), color: pick(colors) }
}

// The new-Bot form: look, name and what it runs on. Nothing exists until Create.
// The one model picker holds DeepSeek Harness's models and the local agents on this
// machine, so there is no engine to choose first. `inline` drops the pane's header for
// a form shown inside Settings.
export function CreateBot({ roster, actions, start, brief = '', onBack, canGoBack, onCreated, inline = false }) {
  const [look, setLook] = useState(() => randomLook())
  const [image, setImage] = useState(null)
  const [library, setLibrary] = useState(false)
  const [name, setName] = useState(start?.name ?? '')
  const [model, setModel] = useState(() => startModel(roster))
  const [ownLook, setOwnLook] = useState(false)
  const [effort, setEffort] = useState(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)
  const dialogRef = useRef(null)
  const portalRef = inline ? undefined : dialogRef
  const [reading, readModels] = useAgentModels(actions)
  const [role, setRole] = useState('')
  const [instructions, setInstructions] = useState('')
  const [workDir, setWorkDir] = useState('')
  const [extraDirs, setExtraDirs] = useState([])
  const readOnly = Boolean(roster?.readOnly)
  const templates = botTemplatesForRoster(roster)
  const savedTemplates = savedTemplatesForRoster(roster)
  const [applied, setApplied] = useState(templates[0])
  const [tplOpen, setTplOpen] = useState(false)
  const [tplName, setTplName] = useState('')
  const [tplBusy, setTplBusy] = useState(false)
  const [tplError, setTplError] = useState('')
  const [tplSaved, setTplSaved] = useState(false)
  const tplSavedTimer = useRef(0)
  useEffect(() => () => { if (tplSavedTimer.current) clearTimeout(tplSavedTimer.current) }, [])
  const [isMain, setIsMain] = useState(false)
  const [externalAccess, setExternalAccess] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [permission, setPermission] = useState(undefined)
  const [selection, setSelection] = useState(null)
  const [rules, setRules] = useState(() => cloneDshAccess())
  const mode = useCapabilityMode(actions, roster.revision, null, Boolean(selection && (selection.selected.length > 0 || selection.deny.length > 0)))
  const globalToolRows = mode.catalog.data
    ? mode.catalog.rows.filter(row => row.source === 'dsh' && row.kind === 'tool' && row.globalAllowed === true && row.meta?.assignable !== false && row.isolatable !== false)
    : []
  const globalToolIdSet = new Set(globalToolRows.map(row => row.id))
  const effectiveSelection = selection ?? DEFAULT_DSH_ACCESS()
  const unified = Boolean(mode.catalog.data)
  const dshAccess = mode.legacy ? rules : effectiveSelection
  const useLegacy = () => {
    setRules({ mode: 'restrict', skills: false, deny: [], allow: [] })
    setAdvancedOpen(true)
    void mode.accept()
  }
  const [capabilities, setCapabilities] = useState([])
  const [packs, setPacks] = useState([])
  const local = isLocalRoute(model)
  const permCatalog = roster.permissions
  const availableCaps = [...(roster.capabilities ?? [])].sort((a, b) => a.name.localeCompare(b.name))
  const skillPackItems = availableCaps.filter(item => item.kind === 'skill' || item.kind === 'pack')
  const mcpItems = availableCaps.filter(item => item.kind === 'mcp')
  const capabilityModeOf = (capName) => (capabilities.includes(capName) ? 'always' : packs.includes(capName) ? 'catalog' : 'off')
  const setCapabilityMode = (capName, mode) => {
    setCapabilities(prev => (mode === 'always' ? (prev.includes(capName) ? prev : [...prev, capName]) : prev.filter(entry => entry !== capName)))
    setPacks(prev => (mode === 'catalog' ? (prev.includes(capName) ? prev : [...prev, capName]) : prev.filter(entry => entry !== capName)))
  }
  const applyTemplate = template => {
    if (template.id === applied.id) return
    const edited = role !== applied.role || instructions !== applied.instructions
    if (edited && !window.confirm(t('Replace your edited label and instructions with the selected template?'))) return
    setApplied(template)
    setRole(template.role)
    setInstructions(template.instructions)
    setTplError('')
  }
  const canSaveTemplate = !readOnly && typeof actions?.saveTemplate === 'function'
  const hasTemplateContent = Boolean(role.trim() || instructions.trim())
  const openSaveTemplate = () => {
    if (!canSaveTemplate || !hasTemplateContent || busy || tplBusy) return
    if (tplOpen) { setTplOpen(false); setTplError(''); return }
    setTplName(suggestTemplateName(role.trim() || name.trim(), savedTemplates.map(item => item.name)))
    setTplError('')
    setTplSaved(false)
    setTplOpen(true)
  }
  const closeSaveTemplate = () => {
    setTplOpen(false)
    setTplError('')
  }
  const commitSaveTemplate = async () => {
    if (!canSaveTemplate || tplBusy) return
    const cleanName = tplName.trim()
    const cleanRole = role.trim()
    const cleanInstructions = instructions.trim()
    if (!cleanName) { setTplError(t('Enter a template name')); return }
    if (!cleanRole && !cleanInstructions) { setTplError(t('Enter a label or instructions for the template')); return }
    setTplError('')
    setTplBusy(true)
    try {
      const saved = await actions.saveTemplate({ name: cleanName, role: cleanRole, instructions: cleanInstructions })
      const active = saved && typeof saved === 'object' && saved.id
        ? { id: saved.id, name: saved.name ?? cleanName, role: saved.role ?? cleanRole, instructions: saved.instructions ?? cleanInstructions }
        : { id: cleanName, name: cleanName, role: cleanRole, instructions: cleanInstructions }
      setApplied(active)
      setRole(active.role)
      setInstructions(active.instructions)
      setTplOpen(false)
      setTplName('')
      setTplSaved(true)
      if (tplSavedTimer.current) clearTimeout(tplSavedTimer.current)
      tplSavedTimer.current = setTimeout(() => setTplSaved(false), 2500)
    } catch (failure) {
      setTplError(failure?.message ?? String(failure))
    } finally {
      setTplBusy(false)
    }
  }
  const sharedId = item => `${item.builtin ? 'builtin' : 'custom'}:${item.name}`
  const inheritedGlobalIds = globalToolRows
    .filter(row => !(effectiveSelection.deny ?? []).includes(row.name))
    .map(row => row.id)
  const extraSelectedDshIds = (effectiveSelection.selected ?? []).filter(id => !globalToolIdSet.has(id))
  const draftIds = [...inheritedGlobalIds, ...extraSelectedDshIds, ...availableCaps.filter(item => capabilityModeOf(item.name) !== 'off').map(sharedId)]
  const changeDraft = ids => {
    const chosen = new Set(ids)
    const shared = availableCaps.filter(item => chosen.has(sharedId(item)))
    const onDemand = item => item.builtin || item.kind === 'pack' || packs.includes(item.name)
    setPacks(shared.filter(onDemand).map(item => item.name))
    setCapabilities(shared.filter(item => !onDemand(item)).map(item => item.name))
    const nextSelected = ids.filter(id => id.startsWith('dsh:') && !globalToolIdSet.has(id))
    const nextDeny = globalToolRows.filter(row => !chosen.has(row.id)).map(row => row.name)
    setSelection({ ...DEFAULT_DSH_ACCESS(), selected: nextSelected, deny: nextDeny })
  }
  const selectedCapCount = capabilities.length + packs.length + inheritedGlobalIds.length + extraSelectedDshIds.length
  const effectivePermission = permCatalog === null ? undefined : permission
  const configSummary = [
    effectivePermission ? presetName(effectivePermission, permCatalog) : '',
    !unified && dshAccess.mode === 'restrict' ? t('Restrict') : '',
    dshAccess.skills === false ? t('DSH skills off') : '',
    unified || selectedCapCount > 0 ? t('{count} capabilities', { count: selectedCapCount }) : '',
  ].filter(Boolean).join(' · ')
  const fallbackName = freshBotName(roster, t('New Bot'))
  const finalName = name.trim() || fallbackName
  const clash = roster.bots.some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const problem = nameProblem(finalName)
  const blocked = busy || clash || Boolean(problem) || (!mode.ready && !mode.legacy)
  const runFolder = task => Promise.resolve(task).catch((failure) => {
    setError(failure?.message ?? String(failure))
    return false
  })
  const create = async () => {
    if (blocked) return
    setError('')
    setBusy(true)
    try {
      const payload = createPayload({
        name: finalName,
        look,
        image,
        model,
        effort,
        brief,
        role,
        instructions,
        workDir,
        extraDirs,
        ownLook,
        sectionId: start?.sectionId,
        main: isMain,
        externalAccess: isMain ? false : externalAccess,
        permission: effectivePermission,
        dshAccess,
        capabilities,
        packs,
      })
      // createPayload omits default inheritance; keep the user's explicit legacy choice.
      if (mode.legacy && !mode.catalog.standalone) payload.dshAccess = rules
      const bot = await actions.createBot(payload)
      onCreated(bot)
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      setBusy(false)
    }
  }
  const createOnEnter = (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void create() } }
  const upload = (file) => {
    if (!file) return
    setError('')
    avatarImage(file).then(setImage, failure => setError(failure?.message ?? String(failure)))
  }
  const worn = local && !ownLook ? agentAvatar(routeOf(model))?.image : undefined
  const previewLook = image ? { ...look, image } : worn ? { ...look, image: worn } : look
  const card = h('div', { className: 'bt-create-card' },
    h('div', { className: 'bt-create-preview' },
      // The key remounts the mark, so every new pick plays the pop.
      h('span', { key: `${look.shape}:${look.color}:${previewLook.image ? 'photo' : ''}`, className: 'bt-create-pop' },
        h(BotMark, { look: previewLook, bot: { id: 'new-bot' }, size: 88, live: true, gaze: true, pokeable: true })),
      h('span', { className: 'bt-create-name' }, finalName)),
    h('div', { className: 'bt-create-step' }, t('Look')),
    h('div', { className: 'bt-create-looks' },
      h(CharacterGrid, {
        look, hasPhoto: Boolean(image),
        onShape: (shape) => { setImage(null); setOwnLook(true); setLook(current => ({ ...current, shape })) },
        onColor: (color) => { setImage(null); setOwnLook(true); setLook(current => ({ ...current, color })) },
      }),
      h('div', { className: 'bt-actions bt-create-lookbar' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setImage(null); setOwnLook(true); setLook(current => randomLook(current)) } }, t('Shuffle')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => fileRef.current?.click() }, image ? t('Replace photo') : t('Upload photo')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': library, onClick: () => setLibrary(value => !value) }, t('Library')),
        image ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setImage(null) }, t('Remove photo')) : null,
        h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, onChange: (event) => { const file = event.target.files?.[0]; event.target.value = ''; upload(file) } }))),
    // The library is a block of its own under the look, not a part of the button row.
    library ? h(AvatarLibraryPanel, { actions, onPick: entry => { setImage(entry.image); setLibrary(false) } }) : null,
    h('div', { className: 'bt-create-section' },
      h('div', { className: 'bt-field' },
        h('div', { className: 'bt-bp-head' },
          h('span', { className: 'bt-field-label' }, t('Template')),
          h('div', { className: 'bt-bp-actions' },
            canSaveTemplate ? h('button', {
              type: 'button',
              className: 'bt-bp-link',
              disabled: busy || tplBusy || !hasTemplateContent,
              'aria-expanded': tplOpen,
              onClick: openSaveTemplate,
            }, t('Save as template')) : null,
            typeof actions?.openSettings === 'function' ? h('button', {
              type: 'button',
              className: 'bt-bp-link',
              disabled: busy,
              onClick: () => actions.openSettings('templates'),
            }, t('Manage')) : null)),
        h('div', { className: 'bt-bp-row', role: 'group', 'aria-label': t('Template') },
          templates.map(template => h('button', {
            key: template.id,
            type: 'button',
            className: 'bt-bp-chip',
            'data-template': template.id,
            'aria-pressed': applied.id === template.id,
            disabled: busy,
            onClick: () => applyTemplate(template),
          }, template.name))),
        tplOpen ? h('div', { className: 'bt-bp-save' },
          h('div', { className: 'bt-bp-save-row' },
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
                  closeSaveTemplate()
                }
              },
            }),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: tplBusy, onClick: closeSaveTemplate }, t('Cancel')),
            h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !tplName.trim() || tplBusy, onClick: () => void commitSaveTemplate() }, t('Save'))),
          tplError ? h('span', { className: 'bt-note bt-danger', role: 'alert' }, tplError) : null) : null,
        tplSaved ? h('span', { className: 'bt-note', role: 'status' }, t('Template saved'))
          : h('span', { className: 'bt-note' }, t('Templates fill only the label and instructions. You can edit both before or after creation.'))),
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Name')),
        h('input', {
          className: 'bt-input', autoFocus: !inline, value: name, placeholder: fallbackName, maxLength: 40, 'aria-label': t('Name'),
          onChange: event => setName(event.target.value),
          onKeyDown: createOnEnter,
        }),
        problem ? h('span', { className: 'bt-note bt-danger' }, hostText(problem))
          : clash ? h('span', { className: 'bt-note bt-danger' }, t('A Bot named {name} already exists', { name: finalName })) : null),
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Label')),
        h('input', { className: 'bt-input', value: role, placeholder: t('Research, admin…'), maxLength: 60, 'aria-label': t('Label'), onChange: event => setRole(event.target.value), onKeyDown: createOnEnter })),
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Instructions')),
        h('textarea', { className: 'bt-input bt-input-area bt-create-instructions', value: instructions, placeholder: t('What this Bot is responsible for…'), 'aria-label': t('Instructions'), onChange: event => setInstructions(event.target.value) })),
      h('div', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Working folder')),
        h(FolderMenu, {
          value: workDir || undefined,
          extraDirs,
          multiple: true,
          wide: true,
          portalRef,
          actions,
          run: runFolder,
          onCommit: ({ workDir: nextDir = '', extraDirs: nextExtras = [] }) => { setWorkDir(nextDir); setExtraDirs(nextExtras) },
        }))),
    h('div', { className: 'bt-create-section' },
      h('div', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, local && reading ? h(ReadingModels) : t('Model')),
        h(ModelMenu, {
          bot: { id: 'new-bot', name: finalName, model: model || undefined, effort },
          roster, actions, wide: true, sources: MODEL_SOURCES, portalRef,
          onPick: (ref) => {
            const next = ref ?? ''
            if (next !== model) {
              setModel(next)
              setEffort(undefined)
            }
            if (isLocalRoute(next)) readModels(routeOf(next))
          },
          onPickEffort: picked => setEffort(picked ?? null),
        }),
        !model ? h('span', { className: 'bt-note' }, modelsFor(roster.models).length > 0
          ? t('Pick a model here, or the Bot asks for one in its chat.')
          : t('Add a provider and a model in DeepSeek Harness first, or pick a local agent, or choose one in the Bot\'s chat later.')) : null),
      h(SwitchRow, {
        className: 'bt-create-switch',
        label: t('Main Bot'),
        hint: t('Can create and manage Bots, groups, goals, and team memory.'),
        on: isMain,
        disabled: busy,
        onChange: (next) => {
          setIsMain(next)
          if (next) setExternalAccess(false)
        },
      }),
      h(SwitchRow, {
        className: 'bt-create-switch',
        settingId: 'external-access',
        label: t('Allow external access (parallel sessions)'),
        hint: isMain
          ? t('Main Bots cannot be exposed externally.')
          : t('Allow authorized external members to talk to this Bot in isolated parallel sessions.'),
        on: isMain ? false : externalAccess,
        disabled: busy || isMain,
        onChange: (next) => { if (!isMain) setExternalAccess(Boolean(next)) },
      })),
    h('div', { className: 'bt-create-section bt-create-advanced' },
      h('button', {
        type: 'button',
        className: 'bt-create-expand',
        'aria-expanded': advancedOpen,
        onClick: () => setAdvancedOpen(open => !open),
      },
      h('span', { className: 'bt-field-label' }, t('Capabilities & Permissions')),
      configSummary ? h('span', { className: 'bt-create-summary' }, configSummary) : null),
      advancedOpen ? h('div', { className: 'bt-create-advanced-body' },
        permCatalog?.options?.length > 0 ? h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('Permissions')),
          h(PermissionPicker, {
            catalog: permCatalog,
            saved: effectivePermission ?? permCatalog.defaultPreset,
            wide: true,
            disabled: busy,
            onPick: (value) => { setPermission(value); return true },
          })) : null,
        unified ? h(TeamCapabilityDraftPicker, { value: draftIds, onChange: changeDraft, roster, catalog: mode.catalog, disabled: busy || !mode.ready })
          : !mode.legacy ? null : h('div', { className: 'bt-create-advanced-body' },
        h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('DSH tools & plugins')),
          h(Choice, {
            label: t('DSH tools & plugins'),
            value: dshAccess.mode,
            disabled: busy,
            options: [['inherit', 'Inherit'], ['restrict', 'Restrict']],
            pick: mode => setRules(prev => ({ ...prev, mode })),
          })),
        h(SwitchRow, {
          className: 'bt-create-switch',
          label: t('Inherit DSH skills'),
          on: dshAccess.skills !== false,
          disabled: busy,
          onChange: skills => setRules(prev => ({ ...prev, skills })),
        }),
        skillPackItems.length > 0 ? h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('Skills & packs')),
          h('div', { className: 'bt-create-caps' },
            skillPackItems.map(item => h('div', { key: item.name, className: 'bt-create-cap-row', 'data-cap': item.name },
              h('span', { className: 'bt-create-cap-name' }, item.name),
              h(Choice, {
                label: item.name,
                value: capabilityModeOf(item.name),
                disabled: busy,
                options: item.builtin
                  ? [['off', 'Off'], ['catalog', 'In catalog']]
                  : [['off', 'Off'], ['catalog', 'In catalog'], ['always', 'Always on']],
                pick: mode => setCapabilityMode(item.name, mode),
              }))))) : null,
        mcpItems.length > 0 ? h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('MCP servers')),
          h('div', { className: 'bt-create-caps' },
            mcpItems.map(item => h('div', { key: item.name, className: 'bt-create-cap-row', 'data-cap': item.name },
              h('span', { className: 'bt-create-cap-name' }, item.name),
              h(Choice, {
                label: item.name,
                value: capabilityModeOf(item.name),
                disabled: busy,
                options: [['off', 'Off'], ['catalog', 'In catalog'], ['always', 'Always on']],
                pick: mode => setCapabilityMode(item.name, mode),
              }))))) : null,
        skillPackItems.length === 0 && mcpItems.length === 0
          ? h('span', { className: 'bt-note' }, t('No shared capabilities available yet.'))
          : null)) : null),
    h(CapabilityNotice, { mode, onAccept: useLegacy, disabled: busy }),
    error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
    h('div', { className: 'bt-create-foot' },
      h('button', { type: 'button', className: 'bt-soft', onClick: onBack }, canGoBack ? t('Back') : t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-create-go', disabled: blocked, onClick: () => void create() }, busy ? t('Creating…') : t('Create'))))
  if (inline) return h('div', { className: 'bt-create-inline', role: 'group', 'aria-label': t('Create Bot') }, card)
  return h(Dialog, { variant: 'sheet', ariaModal: true, dismiss: 'none', dialogRef, label: t('Create Bot'), className: 'bt-create' },
    h('div', { className: 'bt-create-head' },
      canGoBack ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to new chat'), onClick: onBack }, h(ChevronLeftIcon)) : h('span', { className: 'bt-create-gap' }),
      h('span', { className: 'bt-create-title' }, t('Create Bot')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: () => actions.closeOverlay() }, h(CloseIcon))),
    h('div', { className: 'bt-create-body' }, card))
}
