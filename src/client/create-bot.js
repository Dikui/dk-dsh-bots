import { createElement as h, useRef, useState } from 'react'
import { BotMark } from './mark.js'
import { CharacterGrid } from './bot-settings.js'
import { CatalogError, TeamCapabilityDraftPicker, useTeamCatalog } from './team-capabilities.js'
import { PermissionPicker, presetName } from './permission-picker.js'
import { SwitchRow } from './ui/controls.js'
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
  const [isMain, setIsMain] = useState(false)
  const [externalAccess, setExternalAccess] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [permission, setPermission] = useState(undefined)
  const [selection, setSelection] = useState(null)
  const catalog = useTeamCatalog(actions, roster.revision)
  const catalogReady = catalog.standalone || (Boolean(catalog.data) && !catalog.loading)
  const globalToolRows = catalog.data
    ? catalog.rows.filter(row => row.source === 'dsh' && row.kind === 'tool' && row.globalAllowed === true && row.meta?.assignable !== false && row.isolatable !== false)
    : []
  const globalToolIdSet = new Set(globalToolRows.map(row => row.id))
  const effectiveSelection = selection ?? DEFAULT_DSH_ACCESS()
  const dshAccess = catalog.standalone && selection === null ? undefined : effectiveSelection
  const [capabilities, setCapabilities] = useState([])
  const local = isLocalRoute(model)
  const permCatalog = roster.permissions
  const availableCaps = [...(roster.capabilities ?? [])].filter(item => item.kind !== 'pack').sort((a, b) => a.name.localeCompare(b.name))
  const sharedId = item => `${item.builtin ? 'builtin' : 'custom'}:${item.name}`
  const inheritedGlobalIds = globalToolRows
    .filter(row => !(effectiveSelection.deny ?? []).includes(row.name))
    .map(row => row.id)
  const extraSelectedDshIds = (effectiveSelection.selected ?? []).filter(id => !globalToolIdSet.has(id))
  const draftIds = [...inheritedGlobalIds, ...extraSelectedDshIds, ...availableCaps.filter(item => capabilities.includes(item.name)).map(sharedId)]
  const changeDraft = ids => {
    const chosen = new Set(ids)
    const shared = availableCaps.filter(item => chosen.has(sharedId(item)))
    setCapabilities(shared.map(item => item.name))
    const nextSelected = ids.filter(id => id.startsWith('dsh:') && !globalToolIdSet.has(id))
    const nextDeny = globalToolRows.filter(row => !chosen.has(row.id)).map(row => row.name)
    setSelection({ ...DEFAULT_DSH_ACCESS(), selected: nextSelected, deny: nextDeny })
  }
  const selectedCapCount = capabilities.length + inheritedGlobalIds.length + extraSelectedDshIds.length
  const effectivePermission = permCatalog === null ? undefined : permission
  const configSummary = [
    effectivePermission ? presetName(effectivePermission, permCatalog) : '',
    t('{count} capabilities', { count: selectedCapCount }),
  ].filter(Boolean).join(' · ')
  const fallbackName = freshBotName(roster, t('New Bot'))
  const finalName = name.trim() || fallbackName
  const clash = roster.bots.some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const problem = nameProblem(finalName)
  const blocked = busy || clash || Boolean(problem) || !catalogReady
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
      })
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
        catalog.data ? h(TeamCapabilityDraftPicker, { value: draftIds, onChange: changeDraft, roster, catalog, disabled: busy || !catalogReady }) : null) : null),
    h(CatalogError, { error: catalog.error, onRetry: catalog.reload, disabled: busy }),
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
