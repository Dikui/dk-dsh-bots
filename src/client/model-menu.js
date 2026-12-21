import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { currentPart } from './text.js'
import { CheckIcon, SearchIcon, SlidersIcon } from './icons.js'
import { BotMark } from './mark.js'
import { SPRING_POP, SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, spring, stepMenuFocus, useLinger } from './motion.js'
import { t } from './i18n.js'
import { engineSwitchPatch } from './bot-draft.js'
import { isEngineSwitch, isLocalRoute, modelsFor } from './agent-routes.js'
import { lruGet, lruSet } from './memo.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewOptions } from './ui/deep-view-blocks.js'
import { Collapse, useAnchoredMenu, useInlineMenu } from './ui/popover.js'

export { Collapse, useAnchoredMenu, useInlineMenu }

const MAX_EFFORT_CACHE = 200

// What a picker lists. A Bot's model, and any setting that names what a Bot runs on,
// take both DeepSeek Harness models and the local agents found on this machine; a
// setting only a DSH model can serve takes the DSH models alone.
export const MODEL_SOURCES = { dsh: true, localAgents: true }
export const DSH_MODELS_ONLY = { dsh: true, localAgents: false }

// -------------------------------------------------------------------------
// A Bot's model: the picker in its details panel and settings, and the message its
// chat opens on while it has none. Models come from DeepSeek Harness, grouped by provider.

export function groupModels(models) {
  const groups = new Map()
  for (const model of models ?? []) {
    const provider = model.provider ?? model.providerName ?? model.ref.split('/')[0]
    if (!groups.has(provider)) groups.set(provider, [])
    groups.get(provider).push(model)
  }
  const names = new Map()
  for (const [provider, list] of groups) {
    const name = list[0].providerName ?? provider
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return [...groups].map(([provider, list]) => {
    const name = list[0].providerName ?? provider
    return [names.get(name) > 1 ? `${name} (${provider})` : name, list]
  })
}

const servedOf = (roster, ref) => (roster.models ?? []).find(model => model.ref === ref)
const nameOf = model => (model.id === 'default' && isLocalRoute(model.ref) ? t('CLI default') : model.name)

// What a Bot runs on, for display: the chosen model, else the one it last ran on.
export function modelOf(bot, roster) {
  const ref = bot.model ?? bot.appliedModel
  if (!ref) return undefined
  const served = servedOf(roster, ref)
  const [provider, ...rest] = ref.split('/')
  return { ref, name: served === undefined ? rest.join('/') : nameOf(served), provider: served?.providerName ?? provider, served: served !== undefined }
}

// The thinking levels of one model, `{efforts, defaultEffort?}` or undefined when it
// has none. The catalog carries them for models Bots use; any other ref asks the host.
export const effortCache = new Map()
function useEfforts(served, ref, actions, version = 0) {
  const [fetched, setFetched] = useState(undefined)
  useEffect(() => {
    if (ref === undefined || served?.reasoning !== undefined || actions?.efforts === undefined) {
      setFetched(undefined)
      return undefined
    }
    let live = true
    if (effortCache.has(ref)) setFetched(lruGet(effortCache, ref))
    else void Promise.resolve(actions.efforts(ref)).then((value) => {
      const reasoning = value?.efforts ? value : null
      lruSet(effortCache, ref, reasoning, MAX_EFFORT_CACHE)
      if (live) setFetched(reasoning)
    }).catch(() => {
      if (live) setFetched(null)
    })
    return () => { live = false }
  }, [ref, served?.reasoning !== undefined, actions, version])
  return served?.reasoning ?? fetched
}

const EFFORT_RANK = new Map(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((id, rank) => [id, rank]))

function orderedEfforts(efforts) {
  if (efforts.length < 2) return efforts
  const rankOf = effort => EFFORT_RANK.get(String(effort?.id ?? '').trim().toLowerCase())
  if (!efforts.some(effort => rankOf(effort) !== undefined)) return efforts
  return efforts
    .map((effort, index) => ({ effort, index, rank: rankOf(effort) }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank || a.index - b.index
      if (a.rank !== undefined) return -1
      if (b.rank !== undefined) return 1
      return a.index - b.index
    })
    .map(entry => entry.effort)
}

// The stops along the thinking-level selector: when the model names its default level,
// the stops are the levels themselves and the reset action clears back to Default;
// otherwise the default label sits at the first stop.
export function effortStops(reasoning, defaultLabel = t('Default')) {
  const efforts = orderedEfforts(reasoning?.efforts ?? [])
  if (efforts.length === 0) return []
  const hasDefault = efforts.some(effort => effort.id === reasoning.defaultEffort)
  return hasDefault
    ? efforts.map(effort => ({ effort: effort.id, label: effort.name }))
    : [{ effort: undefined, label: defaultLabel }, ...efforts.map(effort => ({ effort: effort.id, label: effort.name }))]
}

export function EffortBar({ reasoning, current, onPick, defaultLabel = t('Default') }) {
  const stops = effortStops(reasoning, defaultLabel)
  const [picked, setPicked] = useState(current)
  // One write at a time. A pick that lands while a write is out replaces the single
  // pending target and follows it, so an older save cannot land last and pull the selection
  // off the level the user chose. The control keeps that level until the queue finishes,
  // and a failed save falls back to the roster.
  const queue = useRef({ busy: false, hasPending: false, pending: undefined })
  const chosen = useRef(undefined)
  const latest = useRef(current)
  const pick = useRef(onPick)
  latest.current = current
  pick.current = onPick
  const same = (a, b) => (a ?? null) === (b ?? null)
  useEffect(() => {
    if (queue.current.busy || queue.current.hasPending) return
    if (chosen.current !== undefined && !same(current, chosen.current)) return
    chosen.current = undefined
    setPicked(current)
  }, [current])
  if (stops.length === 0) return null
  const hasDefault = (reasoning?.efforts ?? []).some(effort => effort.id === reasoning?.defaultEffort)
  const activeEffort = picked ?? (hasDefault ? reasoning.defaultEffort : undefined)
  const activeIndex = Math.max(0, stops.findIndex(stop => (stop.effort ?? null) === (activeEffort ?? null)))
  const drain = async () => {
    const state = queue.current
    if (state.busy) return
    state.busy = true
    let written
    let didWrite = false
    let failed = false
    try {
      while (state.hasPending) {
        const effort = state.pending
        state.hasPending = false
        if (didWrite && same(effort, written)) continue
        let saving
        try { saving = pick.current(effort) }
        catch { failed = true; break }
        if (typeof saving?.then === 'function') {
          let ok = true
          try { ok = await saving }
          catch { ok = false }
          if (ok === false) {
            if (state.hasPending && !same(state.pending, effort)) continue
            failed = true
            break
          }
        }
        written = effort
        didWrite = true
      }
    } finally {
      state.busy = false
    }
    if (failed) {
      state.hasPending = false
      chosen.current = undefined
      setPicked(latest.current)
      return
    }
    if (didWrite) chosen.current = written
    if (state.hasPending) void drain()
    else if (chosen.current !== undefined && same(latest.current, chosen.current)) chosen.current = undefined
  }
  const commit = (effort) => {
    setPicked(effort)
    const state = queue.current
    const shown = chosen.current !== undefined ? chosen.current : latest.current
    if (!state.busy && !state.hasPending && same(effort, shown)) return
    state.pending = effort
    state.hasPending = true
    if (!state.busy) void drain()
  }
  const label = t('Thinking level')
  const navigate = event => {
    const next = { ArrowLeft: activeIndex - 1, ArrowRight: activeIndex + 1,
      ArrowUp: activeIndex - 1, ArrowDown: activeIndex + 1, Home: 0, End: stops.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    if (!stops[next]) return
    event.currentTarget.children[next].focus()
    commit(stops[next].effort)
  }
  return h('div', { className: 'bt-effort-bar' },
    h('div', { className: 'bt-effort-head' },
      h('span', { className: 'bt-effort-label' }, label),
      hasDefault ? h('button', {
        type: 'button', className: 'bt-effort-reset', disabled: picked === undefined,
        onClick: () => commit(undefined),
      }, picked === undefined ? t('Default') : t('Reset')) : null),
    h('div', { className: 'bt-levels', role: 'radiogroup', 'aria-label': label, onKeyDown: navigate },
      stops.map((stop, index) => h('button', {
        key: stop.effort ?? '', type: 'button', role: 'radio', 'aria-checked': index === activeIndex,
        tabIndex: index === activeIndex ? 0 : -1, onClick: () => commit(stop.effort),
      }, stop.label))))
}

// The stable id of a provider group: the models' provider, never the display name,
// which repeats when two providers carry the same name.
const groupIdOf = list => list[0]?.provider ?? (typeof list[0]?.ref === 'string' ? list[0].ref.split('/')[0] : '')

// The group that holds the Bot's model, by that id; undefined when the model is no
// longer served, or the Bot has none.
function currentGroupId(groups, current) {
  if (current === undefined || current === null) return undefined
  const found = groups.find(([, list]) => list.some(model => model.ref === current))
  return found === undefined ? undefined : groupIdOf(found[1])
}

// Browsing is scoped to a single opening. Search temporarily shows every matching provider.
export function ModelGroupList({ groups, current, defaultModel, onPick, providerId, onProvider, filtering = false }) {
  const rows = list => list.map(model => h('button', {
    key: model.ref, type: 'button', role: 'menuitemradio', 'aria-checked': model.ref === current,
    'aria-description': model.ref, onClick: () => onPick(model.ref),
  },
  h('span', { className: 'bt-menu-label' }, nameOf(model)),
  model.needsKey ? h('span', { className: 'bt-menu-hint' }, t('Needs an API key')) : null,
  model.ref === defaultModel ? h('span', { className: 'bt-menu-hint' }, t('Default')) : null,
  h('span', { className: 'bt-model-tick', 'aria-hidden': true }, model.ref === current ? h(CheckIcon) : null)))
  if (filtering) return groups.map(([provider, list]) => h(Fragment, { key: groupIdOf(list) },
    h('div', { className: 'bt-model-group', role: 'presentation' }, provider), rows(list)))
  const byId = id => groups.find(([, list]) => groupIdOf(list) === id)
  const currentId = currentGroupId(groups, current)
  const [label, models] = byId(providerId) ?? byId(currentId) ?? groups[0]
  const active = groupIdOf(models)
  return h('div', { className: 'bt-model-split' },
    h('div', { className: 'bt-providers', role: 'group', 'aria-label': t('DSH Models') },
      groups.map(([provider, list]) => {
        const id = groupIdOf(list)
        return h('button', {
          key: id, type: 'button', role: 'menuitemradio', 'aria-checked': id === active, 'aria-current': id === currentId || undefined,
          onClick: () => onProvider(id),
        }, h('span', { className: 'bt-menu-label' }, provider),
        id === currentId ? h('span', { className: 'bt-current-dot', 'aria-hidden': true }) : null)
      })),
    h('div', { key: active, className: 'bt-provider-models', role: 'group', 'aria-label': label }, rows(models)))
}

// A free-text query over the model list. Every token must match part of the
// name, ref, provider id or provider display name; groups left empty are dropped
// so the menu never shows a bare provider heading. Exported for the tests.
export function filterModelGroups(models, query) {
  const tokens = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : []
  const groups = groupModels(models)
  if (tokens.length === 0) return groups
  return groups.map(([provider, list]) => [provider, list.filter((model) => {
    // nameOf carries the display label, including a translated CLI default;
    // the catalog fields keep the raw searchable values behind it.
    const hay = `${model.name ?? ''} ${nameOf(model) ?? ''} ${model.ref ?? ''} ${model.provider ?? ''} ${model.providerName ?? ''}`.toLowerCase()
    return tokens.every(token => hay.includes(token))
  })]).filter(([, list]) => list.length > 0)
}

export function ModelRows({ roster, current, onPick, query = '', filtering = false, opening = 0 }) {
  const trimmed = typeof query === 'string' ? query.trim() : ''
  const groups = filterModelGroups(roster.models, trimmed)
  const [selection, setSelection] = useState({})
  if (groups.length === 0) return h('div', { className: 'bt-model-none', role: 'status' },
    trimmed || filtering ? t('No matching models.') : t('No models are set up in DeepSeek Harness yet.'))
  return h(ModelGroupList, {
    groups, current, defaultModel: roster.defaultModel, onPick, filtering: filtering || trimmed.length > 0,
    providerId: selection.opening === opening ? selection.id : undefined,
    onProvider: id => setSelection({ opening, id }),
  })
}

export const Caret = () => h('svg', { className: 'bt-model-caret', width: 12, height: 12, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M5.5 8l4.5 4.5L14.5 8' }))

// A local agent's list comes from its CLI, which only its own menu asks: the menu opens
// at once and fills in when the CLI has answered.
export function useAgentModels(actions) {
  const [readingRoute, setReadingRoute] = useState('')
  const reading = readingRoute !== ''
  const read = (route) => {
    if (!route || actions?.agentModels === undefined) return
    setReadingRoute(route)
    void Promise.resolve(actions.agentModels(route)).finally(() => {
      setReadingRoute(current => (current === route ? '' : current))
    })
  }
  return [reading, read, readingRoute]
}

// What the model picker reads from the Bot and the roster; the popup and the inline
// form share it. One list holds both: DeepSeek Harness's own models and the local
// agents found on this machine sit under their headings, and a pick writes the model
// it names. A Bot that moves between them sends the change as one edit, the same way
// as any other model pick.
function useModelPicker({ bot, roster, actions, run, onPick, onPickEffort, withEfforts, fallbackModel, effortModel, autoEffort = false, sources = DSH_MODELS_ONLY }) {
  const [reading, readModels, readingRoute] = useAgentModels(actions)
  const inherited = !bot.model && !bot.appliedModel && (roster.models ?? []).some(model => model.ref === fallbackModel && !model.needsKey && !isLocalRoute(model.ref))
  const current = bot.model ?? bot.appliedModel ?? (inherited ? fallbackModel : undefined)
  const shown = modelOf({ ...bot, model: current }, roster)
  const local = isLocalRoute(current)
  const served = servedOf(roster, current)
  // The slider may describe an inherited setting whose model is chosen by the host.
  const effortRef = effortModel ?? current
  const effortServed = effortRef === current ? served : servedOf(roster, effortRef)
  const [opening, setOpening] = useState(0)
  const [query, setQuery] = useState('')
  const effortsInfo = useEfforts(effortServed, withEfforts ? effortRef : undefined, actions, opening)
  // Settings that follow the Bot's model offer an Automatic level chosen by the
  // host for the actual request, never the provider's own default level.
  const reasoning = autoEffort && effortsInfo?.defaultEffort !== undefined
    ? { ...effortsInfo, defaultEffort: undefined }
    : effortsInfo
  // The level the Bot runs on: its pick when the model serves it, else the model's own.
  const picked = reasoning?.efforts?.some(effort => effort.id === bot.effort) ? bot.effort : undefined
  const currentEffort = picked ?? reasoning?.defaultEffort
  const effortLabel = currentEffort === undefined
    ? (reasoning?.efforts?.length > 0 ? (autoEffort ? t('Auto') : t('Default')) : undefined)
    : reasoning.efforts.find(effort => effort.id === currentEffort)?.name ?? currentEffort
  const models = modelsFor(roster.models)
  return {
    bot, roster, actions, shown, current, inherited, local, reasoning, picked, effortLabel, models, opening, query, setQuery,
    reading, readingRoute, readModels, withEfforts, sources,
    manage: manageModels(actions),
    hasEfforts: withEfforts && effortStops(reasoning).length > 0,
    opened: () => {
      effortCache.clear()
      void actions?.refreshModels?.()
      setQuery('')
      setOpening(count => count + 1)
    },
    choose: (ref) => {
      if (onPick) onPick(ref)
      else if (ref !== current || !bot.model) void run(actions.updateBot(bot.id, isEngineSwitch(bot, ref) ? engineSwitchPatch(bot, ref) : { model: ref }))
    },
    // Hands the save back, so the selector can tell when the Bot has caught up with its pick.
    chooseEffort: effort => (onPickEffort ? onPickEffort(effort) : run(actions.updateBot(bot.id, { effort: effort ?? null }))),
  }
}

const modelTrigger = (picker, { wide, compact, disabled, button, isOpen, onClick, unsetLabel }) => {
  const { shown, models, withEfforts, effortLabel, inherited, local, current } = picker
  const emptyLabel = unsetLabel ?? t('Choose a model')
  const accessibleName = unsetLabel !== undefined ? `${picker.bot.name}: ${shown?.name ?? unsetLabel}` : t('Model: {model}', { model: shown?.name ?? t('none') })
  if (compact) {
    const sub = withEfforts && effortLabel !== undefined ? effortLabel : null
    return h('button', {
      ref: button, type: 'button', className: 'bt-model-trigger bt-model-trigger-compact',
      disabled,
      'aria-haspopup': 'menu', 'aria-expanded': isOpen,
      'aria-label': accessibleName,
      title: shown ? (sub ? `${shown.name} · ${sub}` : shown.name) : emptyLabel,
      'data-missing': shown !== undefined && !shown.served && models.length > 0 ? '' : undefined,
      'data-empty': !shown || undefined,
      onClick,
    },
    h('span', { className: 'bt-model-name' }, shown?.name ?? emptyLabel),
    sub ? h('span', { className: 'bt-model-compact-effort' }, sub) : null,
    h(Caret))
  }
  const hasCatalog = local ? modelsFor(picker.roster?.models, current).length > 0 : models.length > 0
  return h('button', {
    ref: button, type: 'button', className: 'bt-model-trigger', 'data-wide': wide || undefined,
    disabled,
    'aria-haspopup': 'menu', 'aria-expanded': isOpen, 'aria-label': accessibleName,
    'data-missing': shown !== undefined && !shown.served && hasCatalog ? '' : undefined, onClick,
    'data-empty': !shown || undefined,
  },
  h('span', { className: 'bt-model-copy' },
    h(wide ? 'span' : Fragment, wide ? { className: 'bt-model-label' } : null,
    h('span', { className: 'bt-model-name' }, shown?.name ?? emptyLabel),
    shown ? h('span', { className: 'bt-model-provider' }, shown.served || !hasCatalog
      ? shown.provider
      : t('{provider} · not available', { provider: shown.provider })) : null),
    inherited ? h('span', { className: 'bt-model-default' }, t('Default')) : null),
  shown && withEfforts && effortLabel !== undefined ? h('span', { className: 'bt-level-badge' }, effortLabel) : null,
  h(Caret))
}

// The query box sits inside the menu and takes focus on open, so the arrow keys are
// handed from it to the rows. The input stands in for the trigger in stepMenuFocus: on
// the input the step starts from before the first row and lands on the first (or, going
// up, the last) menuitemradio, matching how the trigger behaves. Escape is left to
// bubble so the menu's window handler closes it from the input too.
const modelSearch = ({ models, query, setQuery }, menu) => {
  const anyModels = models.length > 0
  const label = t('Search models')
  return anyModels ? h('div', { className: 'bt-model-search', role: 'presentation' },
    h(SearchIcon),
    h('input', {
      type: 'search', className: 'bt-input bt-model-search-input',
      placeholder: `${label}…`,
      'aria-label': label,
      value: query, autoFocus: true, autoComplete: 'off', spellCheck: false,
      onChange: event => setQuery(event.target.value),
      onKeyDown: event => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) stepMenuFocus(menu.current, event, event.currentTarget)
      },
    })) : null
}

const modelScroll = (picker, pick, unsetLabel) => {
  const { roster, models, current, query, opening } = picker
  return h('div', { className: 'bt-model-scroll bt-model-browser' },
    unsetLabel !== undefined ? h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': current === undefined, onClick: () => pick(null) },
      h('span', { className: 'bt-menu-label' }, unsetLabel),
      h('span', { className: 'bt-model-tick', 'aria-hidden': true }, current === undefined ? h(CheckIcon) : null)) : null,
    h(ModelRows, { roster: { models, defaultModel: roster.defaultModel }, current, query, opening, onPick: pick }))
}

const manageButton = (manage, close) => h('button', { type: 'button', role: 'menuitem', onClick: () => { close(); manage() } },
  h(SlidersIcon),
  h('span', { className: 'bt-menu-label' }, t('Models and providers…')))

const modelMenuLabel = bot => t('Model for {name}', { name: bot.name })

// The model picker. It opens as a menu under its trigger; `inline` opens it in the flow
// instead and keeps the Thinking selector under it, for a place with room for both.
// `onPick`/`onPickEffort` replace saving to the Bot, for a Bot that does not exist yet.
// `withEfforts: false` keeps the Thinking level out, for a pick that has no level of its own.
// A change to an existing Bot’s engine requires confirmation before handoff.
export function ModelMenu(props) {
  return props.inline ? h(InlineModelMenu, props) : h(PopupModelMenu, props)
}

// A Thinking section at the foot of the menu lists the levels of the shown model when it has them.
function PopupModelMenu({ bot, roster, actions, run, wide = false, compact = false, disabled = false, align = 'right', onPick, onPickEffort, withEfforts = true, sources, fallbackModel, effortModel, autoEffort = false, unsetLabel, portalRef, openRef }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu(460, align)
  const picker = useModelPicker({ bot, roster, actions, run, onPick, onPickEffort, withEfforts, fallbackModel, effortModel, autoEffort, sources, isOpen })
  const { manage, hasEfforts } = picker
  const hasModels = picker.models.length > 0
  useEffect(() => {
    if (!openRef) return undefined
    openRef.current = () => {
      if (disabled) return
      button.current?.focus?.()
      if (!isOpen) {
        picker.opened()
        open()
      }
    }
    return () => { openRef.current = undefined }
  }, [openRef, disabled, isOpen, picker, open, button])
  useLayoutEffect(() => {
    if (!wide || typeof ResizeObserver !== 'function') return
    const provider = button.current?.querySelector('.bt-model-provider')
    if (!provider) return
    const update = () => provider.toggleAttribute('data-squeezed', provider.clientWidth < Math.min(48, provider.scrollWidth))
    const observer = new ResizeObserver(update)
    observer.observe(provider)
    update()
    return () => observer.disconnect()
  }, [wide, button, picker.shown?.provider, picker.shown?.served, picker.effortLabel, withEfforts, hasModels])
  const toggle = () => {
    if (disabled) return
    if (isOpen) { close(); return }
    picker.opened()
    open()
  }
  const pick = (ref) => {
    close()
    if (disabled) return
    picker.choose(ref)
  }
  return h(Fragment, null,
    modelTrigger(picker, { wide, compact, disabled, button, isOpen, onClick: toggle, unsetLabel }),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`, 'data-wide': wide || undefined, role: 'menu', 'aria-label': modelMenuLabel(bot), style: shownPlace, 'data-leaving': leaving || undefined },
      modelSearch(picker, menu),
      modelScroll(picker, pick, unsetLabel),
      hasEfforts || manage ? h('div', { className: 'bt-model-foot' },
        hasEfforts ? h(EffortBar, { key: picker.current, reasoning: picker.reasoning, current: picker.picked, onPick: picker.chooseEffort, defaultLabel: autoEffort ? t('Auto') : t('Default') }) : null,
        hasEfforts && manage ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
        manage ? manageButton(manage, close) : null) : null), portalRef?.current ?? document.body) : null)
}

// The list opens under the trigger and pushes what follows it down; the Thinking selector
// stays under the trigger, or under the list while it is open.
function InlineModelMenu({ bot, roster, actions, run, wide = false, disabled = false, onPick, onPickEffort, withEfforts = true, sources, effortModel, autoEffort = false }) {
  const { isOpen, root, button, menu, open, close } = useInlineMenu()
  const picker = useModelPicker({ bot, roster, actions, run, onPick, onPickEffort, withEfforts, fallbackModel: undefined, effortModel, autoEffort, sources, isOpen })
  const { manage, hasEfforts } = picker
  const toggle = () => {
    if (disabled) return
    if (isOpen) { close(); return }
    picker.opened()
    open()
  }
  const pick = (ref) => {
    close()
    button.current?.focus()
    if (disabled) return
    picker.choose(ref)
  }
  return h('div', { ref: root, className: 'bt-model-inline' },
    modelTrigger(picker, { wide, disabled, button, isOpen, onClick: toggle }),
    h(Collapse, { open: isOpen },
      h('div', { ref: menu, className: 'bt-menu bt-model-menu bt-model-inline-menu', role: 'menu', 'aria-label': modelMenuLabel(bot) },
        modelSearch(picker, menu),
        modelScroll(picker, pick),
        manage ? h('div', { className: 'bt-model-foot' }, manageButton(manage, close)) : null)),
    h(Collapse, { open: hasEfforts },
      hasEfforts ? h('div', { className: 'bt-model-effort' }, h(EffortBar, { key: picker.current, reasoning: picker.reasoning, current: picker.picked, onPick: picker.chooseEffort, defaultLabel: autoEffort ? t('Auto') : t('Default') })) : null))
}

// The card a Bot's chat opens on while the Bot has no model, or has one that is no
// longer served. The first Main Bot greets the user only after a pick.
export function ModelChoiceTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const bot = roster.byId?.[sessionId]
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const shown = Boolean(bot) && currentPart(bot) === sessionId && roster.ready
  useEffect(() => { if (shown) void actions.refreshModels?.() }, [shown, sessionId])
  if (!bot || currentPart(bot) !== sessionId || !roster.ready) return null
  // A local agent that is gone gets the repair card; picking a model here would change what it runs on.
  if (isLocalRoute(bot.model)) return null
  const models = modelsFor(roster.models)
  // A model whose provider has no API key fails every turn, so it is no choice.
  const usable = models.filter(model => !model.needsKey)
  const lost = bot.model ? !models.some(model => model.ref === bot.model) : false
  // An unknown catalog (none listed) cannot tell a lost model from a slow provider.
  if (bot.model && (!lost || models.length === 0)) return null
  const manage = manageModels(actions)
  const pick = (ref) => {
    setBusy(ref)
    setError('')
    void Promise.resolve(actions.updateBot(bot.id, { model: ref }))
      .catch((failure) => { setError(failure?.message ?? String(failure)); void actions.refreshModels?.() })
      .finally(() => setBusy(''))
  }
  const text = lost
    ? t('{model} is not available anymore. Pick another model for me.', { model: bot.model.split('/').slice(1).join('/') })
    : usable.length === 0
      ? t("Hi, I'm {name}. I don't have a model yet. How do you want to set one up?", { name: bot.name })
      : t("Hi, I'm {name}. Pick a model for me first. You can change it later in my details.", { name: bot.name })

  const body = usable.length === 0
    ? h(DeepViewOptions, {
        keys: false,
        ariaLabel: t('Choose a model'),
        options: setupChoices(actions).map(([label, run]) => ({ key: label, label, run })),
        onPick: (_val, option) => option.run?.(),
      })
    : h('div', { className: 'bt-model-choice-groups' },
        h(DeepViewOptions, {
          keys: false,
          ariaLabel: t('Choose a model'),
          groups: groupModels(usable).map(([provider, list]) => ({
            key: list[0].provider ?? provider,
            label: provider,
            options: list.map(model => ({
              key: model.ref,
              value: model.ref,
              label: model.name,
              ariaLabel: `${model.name} · ${provider}`,
              title: model.ref === roster.defaultModel ? `${model.ref} · ${t('Harness default')}` : model.ref,
              disabled: busy !== '',
              busy: busy === model.ref,
              trailing: busy === model.ref
                ? h('span', { className: 'bt-model-spin', 'aria-label': t('Saving…') })
                : model.ref === roster.defaultModel
                  ? h('span', { className: 'bt-q-badge' }, t('Default'))
                  : null,
            })),
          })),
          onPick: ref => pick(ref),
          trailingRow: manage
            ? h('button', { type: 'button', className: 'bt-q-opt bt-model-manage-opt', onClick: manage },
                h('span', { className: 'bt-q-opt-ico', 'aria-hidden': true }, h(SlidersIcon)),
                h('span', { className: 'bt-q-body' }, h('span', { className: 'bt-q-label' }, t('Manage models'))))
            : null,
        }))

  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      wide: true,
      className: 'bt-model-choice',
      icon: h(BotMark, { bot, size: 22 }),
      title: text,
      busy: busy !== '',
      error,
    }, body))
}

// Where the providers are set up: the Models page of Settings.
export const manageModels = actions => actions.openModels ?? (actions.openSettings ? () => actions.openSettings('models') : undefined)

// Ways to get a first model. The DeepSeek sign-in exists only where the shell carries
// its account plugin; the API key uses the shell's own editor.
function setupChoices(actions) {
  const custom = manageModels(actions)
  return [
    actions.canSignIn?.() ? [t('Sign in to DeepSeek'), () => actions.signIn()] : null,
    actions.openHarnessOnboarding ? [t('Enter a DeepSeek API key'), () => actions.openHarnessOnboarding('deepseek-official')] : null,
    custom ? [t('Open settings to set up a custom model'), () => custom()] : null,
  ].filter(Boolean)
}

// The shell's own DeepSeek sign-in dialog, borrowed from its account plugin: the
// plugin's model sign-in entry renders here with the plugin's own operations.
export function DeepSeekSignIn({ useUi, actions }) {
  const open = useUi(state => state.signIn)
  const [shown, leaving] = useLinger(open, 160)
  const entry = shown ? actions.signInEntry?.() : null
  if (!entry) return null
  return h(SignInHost, { key: shown, entry, actions, leaving })
}

function makeSourceHook(source) {
  return function useBoundSource(selector) {
    return useSyncExternalStore(source.subscribe, () => selector(source.getSnapshot()))
  }
}

function SignInHost({ entry, actions, leaving = false }) {
  const [ops] = useState(() => entry.inject?.() ?? {})
  const close = () => actions.closeSignIn()
  const [hooks] = useState(() => ({ useAccount: makeSourceHook(ops.hooks.account), useTheme: makeSourceHook(ops.hooks.theme) }))
  return h(entry.component, {
    ...ops,
    ...hooks,
    leaving,
    t: actions.accountT(),
    complete: close,
    useApiKey: () => {
      close()
      if (typeof actions.openHarnessOnboarding === 'function') actions.openHarnessOnboarding('deepseek-official')
      else actions.openModels?.()
    },
  })
}

export const MODEL_CSS = `
.bt-model-trigger{display:inline-flex;align-items:center;gap:8px;box-sizing:border-box;max-width:100%;min-width:0;height:auto;min-height:32px;padding:4px 8px 4px 10px;border:0;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-model-trigger:hover,.bt-model-trigger[aria-expanded=true]{background:var(--bt-active)}
.bt-model-trigger:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-model-trigger[data-missing] .bt-model-provider{color:var(--bt-danger)}
.bt-model-trigger[data-wide]{display:flex;flex:0 1 auto;width:auto;min-width:min(200px,100%);max-width:min(340px,100%);height:auto;min-height:46px;box-sizing:border-box;padding:0 10px 0 12px;justify-content:space-between;border-radius:8px;border:.5px solid var(--bt-line-2);background:var(--bt-hover);font-size:13px;font-weight:450;outline:none}
:is(.bt-drawer-model,.bt-field) .bt-model-trigger[data-wide]{width:100%;max-width:100%}
.bt-model-trigger[data-wide]:hover,.bt-model-trigger[data-wide][aria-expanded=true]{background:var(--bt-active)}
.bt-model-trigger[data-wide]:focus-visible{outline:none;border-color:var(--bt-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-model-trigger[data-wide] .bt-model-copy{flex-direction:row;align-items:center;gap:6px;flex:1}
.bt-model-trigger[data-wide] .bt-model-name{font-weight:600}
.bt-model-trigger[data-wide] .bt-model-provider{flex-shrink:2}
.bt-model-label{display:flex;flex-direction:column;flex:1;min-width:0}
.bt-level-badge{flex:0 1 auto;max-width:32%;background:var(--bt-card);padding:3px 7px;border-radius:6px;font-size:11px;color:var(--bt-ink-2);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.bt-create-section .bt-model-trigger[data-wide]:not([data-empty]){height:auto;min-height:48px}
@media (min-width:641px){
  .bt-model-trigger[data-wide] .bt-model-name{flex-shrink:0;max-width:100%}
  .bt-model-trigger[data-wide] .bt-model-provider[data-squeezed]{visibility:hidden}
}
.bt-model-trigger[data-wide][data-empty] .bt-model-name{color:var(--bt-ink-3)}
.bt-model-trigger[data-wide] .bt-model-caret{background:var(--bt-select-arrow) center/12px 12px no-repeat}
.bt-model-trigger[data-wide] .bt-model-caret path{display:none}
.bt-model-default,.bt-model-menu[data-wide] .bt-menu-hint{flex:none;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:10.5px;line-height:14px;border-radius:4px;padding:1px 5px}
.bt-model-menu[data-wide] .bt-model-search-input:focus-visible{outline:none;border-color:transparent;box-shadow:0 0 0 1px color-mix(in srgb,var(--bt-accent) 40%,transparent)}
.bt-model-copy{display:flex;flex:1 1 auto;flex-direction:column;min-width:0}
.bt-model-name{font-size:13px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-provider{font-size:11px;line-height:14px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-caret{flex:none;color:var(--bt-ink-3);transition:${spring(SPRING_SHAPE, 'transform')}}
.bt-model-trigger[aria-expanded=true] .bt-model-caret{transform:rotate(180deg)}
.bt-model-menu{overflow-y:auto;scrollbar-width:thin}
.bt-model-menu:not(.bt-folder-menu){padding:0;overflow:hidden;display:flex;flex-direction:column;gap:0}
.bt-model-cli-logo{flex:none;width:16px;height:16px;border-radius:4px;box-shadow:0 0 0 .5px var(--bt-line-2);object-fit:cover;font-size:8px}
.bt-model-menu:has(.bt-model-browser){overflow-y:auto;border-radius:14px}
.bt-model-search{flex:none;display:flex;align-items:center;position:relative;padding:10px 10px 4px;color:var(--bt-ink-3)}
.bt-model-search>svg{position:absolute;left:21px;width:16px;height:16px;pointer-events:none}
.bt-model-search .bt-model-search-input{flex:1;min-width:0;width:100%;box-sizing:border-box;height:36px;padding:4px 9px 4px 34px;border:0;border-radius:9px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;outline:0}
.bt-model-menu .bt-model-search-input:focus-visible{outline:none;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--bt-accent) 40%,transparent)}
.bt-model-search-input::placeholder{color:var(--bt-ink-3)}
.bt-model-search-input::-webkit-search-cancel-button{cursor:pointer}
.bt-model-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-width:thin;overscroll-behavior:contain;padding:6px;display:flex;flex-direction:column;gap:2px}
.bt-model-scroll.bt-model-browser{min-height:92px;max-height:min(320px,45dvh);padding:8px;box-sizing:border-box}
.bt-model-browser>button{flex:none}
.bt-model-split{display:grid;grid-template-columns:32% minmax(0,1fr);grid-template-rows:minmax(0,1fr);height:clamp(154px,30dvh,270px);min-height:72px;flex-shrink:1}
.bt-providers,.bt-provider-models{overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
.bt-providers{border-right:1px solid var(--bt-line);padding-right:7px}
.bt-provider-models{padding-left:7px}
.bt-model-browser button{min-height:36px;border-radius:8px;flex-wrap:wrap;gap:5px;padding:8px}
.bt-model-browser .bt-menu-label{white-space:normal;overflow-wrap:anywhere;min-width:min(80%,68px)}
.bt-model-browser .bt-menu-hint{max-width:100%;white-space:normal;overflow-wrap:anywhere;box-sizing:border-box}
.bt-current-dot{flex:none;width:5px;height:5px;background:var(--bt-accent);border-radius:50%}
.bt-model-browser button[aria-checked=true]{background:color-mix(in srgb,var(--bt-accent) 10%,transparent);color:var(--bt-accent);font-weight:600}
.bt-model-browser .bt-model-tick{color:inherit;margin-left:auto}
.bt-model-browser .bt-model-tick:empty{display:none}
.bt-model-foot .bt-levels,.bt-model-effort .bt-levels{display:flex;flex-wrap:wrap;background:var(--bt-hover);padding:3px;border-radius:10px;gap:2px}
.bt-effort-bar .bt-levels button,.bt-effort-head button.bt-effort-reset{display:flex;justify-content:center;align-items:center;min-width:0;min-height:30px;width:auto;flex:1 0 auto;border:0;padding:5px 8px;border-radius:7px;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;cursor:pointer;background:none;max-width:100%;overflow-wrap:anywhere;box-sizing:border-box}
.bt-effort-bar .bt-levels button:hover{background:var(--bt-hover)}
.bt-effort-bar .bt-levels button[aria-checked=true]{background:var(--bt-card);color:var(--bt-accent);font-weight:600;box-shadow:0 1px 3px var(--bt-line-2)}
.bt-effort-bar button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-effort-head button.bt-effort-reset{flex:none;color:var(--bt-accent);font-size:11px;min-height:24px;padding:2px 4px}
.bt-effort-head button.bt-effort-reset:disabled{color:var(--bt-ink-3);cursor:default;background:none}
.bt-effort-bar:has(.bt-levels) .bt-effort-label{color:var(--bt-ink-2);font-size:12px}
.bt-effort-bar:has(.bt-levels) .bt-effort-head{height:auto}
.bt-model-foot{flex:none;display:flex;flex-direction:column;gap:2px;padding:4px 6px 6px;border-top:.5px solid var(--bt-line-2)}
.bt-model-inline{display:flex;flex-direction:column;min-width:0}
/* The inline list is a menu in the flow: the popup's float, glass and entrance give way to a card the width of its trigger. */
.bt-menu.bt-model-inline-menu{position:static;z-index:auto;min-width:0;margin-top:4px;background:var(--bt-card);-webkit-backdrop-filter:none;backdrop-filter:none;border:0;box-shadow:inset 0 0 0 1px var(--bt-line);animation:none}
.bt-model-inline-menu .bt-model-scroll{max-height:min(280px,45vh)}
.bt-collapse{display:grid;grid-template-rows:0fr;transition:${spring(SPRING_SLIDE, 'grid-template-rows')}}
.bt-collapse[data-open]{grid-template-rows:1fr}
.bt-collapse:not([data-open]){pointer-events:none}
.bt-collapse-in{min-height:0;overflow:hidden}
/* The collapse clips at its box: the extra 3px keeps the selector's focus ring inside it. */
.bt-model-effort{padding:2px 0 3px}
.bt-model-effort .bt-effort-bar{padding:4px 12px 5px}
.bt-effort-bar{display:flex;flex-direction:column;gap:6px;padding:4px 6px 5px}
.bt-effort-head{display:flex;align-items:center;justify-content:space-between;gap:8px;height:18px;padding:0 2px}
.bt-effort-label{font-size:11px;line-height:14px;font-weight:500;color:var(--bt-ink-3)}
.bt-effort-meta{display:inline-flex;align-items:center;gap:5px;min-width:0}
.bt-effort-tag{font-size:11px;line-height:14px;color:var(--bt-ink-3)}
.bt-effort-val{font-size:12px;line-height:16px;font-weight:600;color:var(--bt-accent);white-space:nowrap}
.bt-effort-track{position:relative;height:28px;margin:-3px 0;border-radius:999px;cursor:pointer;user-select:none;touch-action:none}
.bt-effort-track::before{content:"";position:absolute;left:0;right:0;top:3px;bottom:3px;border-radius:999px;background:var(--bt-hover);box-shadow:inset 0 0 0 .5px var(--bt-line)}
.bt-effort-track:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-effort-fill{position:absolute;left:0;top:3px;bottom:3px;width:calc(22px + (100% - 22px) * var(--bt-effort-p,0));border-radius:999px;background:linear-gradient(90deg,color-mix(in srgb,var(--bt-accent) 76%,var(--bt-main)),var(--bt-accent));transition:${spring(SPRING_TAP, 'width')}}
.bt-effort-dot{position:absolute;top:50%;left:calc(11px + (100% - 22px) * var(--bt-dot-p,0));width:4px;height:4px;margin:-2px 0 0 -2px;border-radius:50%;background:color-mix(in srgb,var(--bt-ink-3) 45%,transparent);pointer-events:none;transition:background-color .12s ease}
.bt-effort-dot[data-filled]{background:color-mix(in srgb,var(--bt-accent-ink) 65%,transparent)}
.bt-effort-knob{position:absolute;top:5px;left:calc(11px + (100% - 22px) * var(--bt-effort-p,0) - 9px);width:18px;height:18px;border-radius:50%;background:var(--bt-accent-ink);box-shadow:0 1px 3px rgba(0,0,0,.2),0 0 0 .5px rgba(0,0,0,.06);pointer-events:none;transition:${spring(SPRING_TAP, 'left')},${spring(SPRING_TAP, 'scale')}}
.bt-effort-track[data-dragging] .bt-effort-fill,.bt-effort-track[data-dragging] .bt-effort-knob{transition:none}
.bt-effort-track:hover .bt-effort-knob,.bt-effort-track[data-dragging] .bt-effort-knob{scale:1.08}
.bt-model-group{flex:none;padding:8px 8px 2px;font-size:11px;line-height:14px;font-weight:500;color:var(--bt-ink-3);text-transform:none}
.bt-model-group:first-child{padding-top:2px}
.bt-model-tick{flex:none;width:16px;height:16px;display:inline-flex;color:var(--bt-ink-2)}
.bt-model-tick svg{animation:bt-check-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} 60ms backwards}
.bt-model-none{padding:8px;font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-model-choice-groups{max-height:min(280px,38dvh);overflow-y:auto;scrollbar-width:thin;padding:0 8px;margin:0 -8px}
.bt-model-manage-opt .bt-q-label{color:var(--bt-ink-2)}
.bt-q.bt-model-key{gap:10px}
.bt-model-key .bt-card-icon svg{width:16px;height:16px}
.bt-model-key .bt-q-foot{margin-top:2px}
.bt-model-key-help{display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-model-key-link{align-self:flex-start;color:var(--bt-ink);text-decoration:underline;text-decoration-color:var(--bt-line-2);text-underline-offset:2px}
.bt-model-key-link:hover{text-decoration-color:currentColor}
.bt-model-key-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px;border-radius:4px}
.bt-model-spin{flex:none;width:14px;height:14px;border-radius:50%;border:1.5px solid var(--bt-line-2);border-top-color:var(--bt-ink-2);animation:bt-model-spin .7s linear infinite}
@keyframes bt-model-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.bt-collapse{transition:none}.bt-model-spin{animation-duration:2s}.bt-model-caret,.bt-effort-fill,.bt-effort-knob{transition:none}.bt-model-tick svg{animation:none}}
`
