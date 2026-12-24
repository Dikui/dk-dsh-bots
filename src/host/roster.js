// Roster: creating, changing, and deleting Bots and group chats, the Main Bot role, and
// the first Main Bot of a new team.
import { foregroundAddress, isMissingSessionError, openSessions } from './threads.js'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { agentAvatar } from '../shared/agent-routes.js'
import { cleanAvatarImage } from './avatar.js'
import { BOT_AGENT_PRESET, ROOM_MAX_MEMBERS, ROOM_MODES, ROOM_NAME_MAX, ROOM_NOTICE_MAX, ROOM_TODO_MAX, ROOM_TODO_TEXT_MAX, ROLE_MAX, SECTION_COLORS, SECTION_NAME_MAX } from './constants.js'
import { currentColor, isColor, normalize, unquote } from './text.js'
import { comparePinOrder, reorderIdList } from '../shared/conversation-order.js'
import { nameProblem } from '../shared/mentions.js'
import { bumpBotSessionEpochs, defaultNewBotDshAccess, normalizeDshAccess, validateDshAccessInput } from './bot-access-policy.js'
import { liveGrantIdentity, parseGrantId, prepareGrantUpdate } from './grant-records.js'
import { expandCapabilityNames, mergeCapabilityLibrary } from './capabilities.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'

const TERMINAL_COORD_STATUSES = new Set(['done', 'failed', 'stopped'])

const OWN_RULES = 'Where your instructions say otherwise, follow them.'
const writeIn = language => `Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`
// The first Main Bot's greeting when the user wrote before it had a model that works.
const AFTER_USER = 'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team.'

const ROUTING_FIELD_MAX = 300

function cleanRouting(raw) {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('routing must be an object or null')
  const out = {}
  for (const key of ['handles', 'excludes']) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') throw new Error(`routing.${key} must be a string`)
    const trimmed = value.trim().slice(0, ROUTING_FIELD_MAX)
    if (trimmed !== '') out[key] = trimmed
  }
  return Object.keys(out).length === 0 ? null : out
}

function cleanRoomAvatar(input) {
  if (input === undefined || input === null) return input
  return { image: cleanAvatarImage(input.image) }
}

export function install(rt) {
  const { ctx, defaults, state } = rt

  let bootstrapping = null
  const botLocks = new Map()
  function withBotLock(id, fn) {
    if (typeof id !== 'string' || id === '') return Promise.resolve().then(fn)
    const prev = botLocks.get(id) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => { if (botLocks.get(id) === tail) botLocks.delete(id) },
      () => { if (botLocks.get(id) === tail) botLocks.delete(id) },
    )
    botLocks.set(id, tail)
    return run
  }
  const externalCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb)
  async function cancelExternalWorksForBot(botId, { rootsOnly = false, reason = 'External access was revoked.' } = {}) {
    const db = externalCoordDb()
    if (!db || db.readonly || db.isClosed?.()) return []
    const rows = typeof db.listExternalWorksByBot === 'function' ? db.listExternalWorksByBot(botId) : []
    const roots = new Map()
    for (const row of Array.isArray(rows) ? rows : []) {
      const originKind = row?.originKind ?? row?.origin_kind
      if (originKind !== 'external') continue
      const workId = row?.workId ?? row?.work_id
      const runId = row?.externalRunId ?? row?.external_run_id
      const rootWorkId = row?.rootWorkId ?? row?.root_work_id ?? (runId ? workId : undefined)
      const isRoot = Boolean(runId && (!rootWorkId || rootWorkId === workId))
      if (rootsOnly && !isRoot) continue
      if (isRoot) {
        roots.set(workId, { runId, rootWorkId: workId })
      } else if (rootWorkId) {
        const rootRow = db.getWork?.(rootWorkId)
        const rootRunId = rootRow?.externalRunId ?? rootRow?.external_run_id ?? runId
        roots.set(rootWorkId, { runId: rootRunId ?? undefined, rootWorkId })
      }
    }
    const cancelled = []
    for (const entry of roots.values()) {
      if (typeof rt.cancelExternalRun === 'function') {
        try {
          await rt.cancelExternalRun({ runId: entry.runId, rootWorkId: entry.rootWorkId, reason })
          cancelled.push(entry.rootWorkId)
        } catch (error) {
          rt.warn?.('ds-bot: failed to cancel external work %s for %s: %s', entry.rootWorkId, botId, error?.message ?? error)
        }
      }
    }
    return cancelled
  }

  // Atomically stops all active coordination-db works/calls/waits for a deleted Bot,
  // deleted group, or removed group member, notifies/wakes upstream callers, and aborts
  // any live DSH execution BEFORE sessions are archived.
  async function stopCoordWorks({ botId, botIds, roomId, reason, by, deletingBotId } = {}) {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!db || db.readonly || db.isClosed?.()) return { stoppedWorkIds: [], wokenWorkIds: [] }
    const targetBots = botIds !== undefined ? new Set(botIds) : (botId !== undefined ? new Set([botId]) : undefined)
    const stoppedWorkIds = new Set()
    const wokenWorkIds = new Set()
    const settledEvents = []
    try {
      db.transaction(() => {
        const candidateIds = new Set()
        if (targetBots !== undefined && roomId !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, roomId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId !== roomId) continue
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              const parent = db.getWork(call.parentWorkId)
              if (parent && parent.roomId === roomId) candidateIds.add(parent.workId)
            }
          }
        } else if (targetBots !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              candidateIds.add(call.parentWorkId)
              candidateIds.add(call.childWorkId)
            }
          }
        } else if (roomId !== undefined) {
          for (const work of db.listWorks({ roomId, activeOnly: true, limit: 1000 })) {
            candidateIds.add(work.workId)
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId === roomId) candidateIds.add(call.childWorkId)
          }
        }

        for (const workId of candidateIds) {
          const current = db.getWork(workId)
          if (!current || TERMINAL_COORD_STATUSES.has(current.status)) continue
          const senderName = rt.botOf?.(current.botId)?.name ?? 'The other Bot'
          const tag = current.workRef ? ` #${current.workRef}` : ''
          const summaryText = reason || `${senderName} was stopped.`
          const { executionSnapshots, ...res } = db.stopWork(workId, {
            reason: summaryText,
            by,
            cascadeChildren: true,
            captureExecution: true,
            ...(deletingBotId !== undefined ? { deletingBotId } : {}),
            summary: summaryText,
            resultMeta: {
              role: 'reply',
              replyTo: current.workId,
              ...(current.workRef ? { workRef: current.workRef } : {}),
              senderName,
              renderedText: `[Work${tag} stopped · ${senderName}]\n${summaryText}`,
              source: {
                replyTo: current.workId,
                ...(current.workRef ? { workRef: current.workRef } : {}),
                senderName,
              },
            },
          })
          if (res.settled) {
            stoppedWorkIds.add(workId)
            settledEvents.push({ res, executionSnapshots })
            for (const childId of res.stoppedChildren ?? []) stoppedWorkIds.add(childId)
            for (const parentId of res.wokenParents ?? []) wokenWorkIds.add(parentId)
            for (const askerId of res.wokenAskers ?? []) wokenWorkIds.add(askerId)
          }
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: stopping coordination works failed: %s', error?.message ?? error)
      return { stoppedWorkIds: [], wokenWorkIds: [] }
    }

    for (const { res } of settledEvents) {
      rt.emitWorkSettled?.({ outcome: 'stopped', ...res })
    }

    if (typeof rt.abortWorkExecution === 'function') {
      await Promise.allSettled(settledEvents.map(({ executionSnapshots }) =>
        rt.abortWorkExecution({ executionSnapshots }, { reason, by })))
    }
    if (wokenWorkIds.size > 0) {
      void Promise.resolve(rt.kickScheduler?.()).catch(() => {})
    }
    return { stoppedWorkIds: [...stoppedWorkIds], wokenWorkIds: [...wokenWorkIds] }
  }

  // The team folder is DS Bot's own: deleted, it is made again before a Session needs it.
  async function keepTeamFolder() {
    const team = rt.teamFolder()
    if (team !== undefined) await mkdir(team, { recursive: true }).catch(error => rt.warn('ds-bot: team folder %s not made again: %s', team, error))
    return team
  }

  async function ensureWorkspace() {
    if (rt.isolatedHost) {
      const path = rt.teamFolder() ?? rt.defaultTeamFolder()
      await mkdir(path, { recursive: true })
      if (state.teamWorkDir === undefined) {
        state.teamWorkDir = path
        await rt.save()
      }
      return undefined
    }
    if (state.workspaceId && ctx.workspaceRegistry.get(state.workspaceId)) {
      await keepTeamFolder()
      return state.workspaceId
    }
    const path = rt.defaultTeamFolder()
    await mkdir(path, { recursive: true })
    const workspace = await ctx.workspaceRegistry.resolveByPath(path) ?? await ctx.workspaceRegistry.create(path, 'DK Bots')
    state.workspaceId = workspace.id
    await rt.save()
    return workspace.id
  }

  const standardPreset = { id: BOT_AGENT_PRESET, name: 'Standard' }
  // Keep the legacy catalog endpoint read-only. Never probe unrelated presets.
  async function agentPresetRows({ fit = false } = {}) {
    const presets = ctx.get?.('agentPresets')
    if (!presets) return []
    const row = (await presets.list()).find(entry => entry?.id === standardPreset.id)
    if (!row) return []
    const entry = { ...standardPreset }
    if (typeof row.name === 'string' && row.name) entry.name = row.name
    if (typeof row.description === 'string' && row.description) entry.description = row.description
    if (row.broken !== undefined) entry.broken = String(row.broken)
    else if (fit) {
      const check = await presetFits(standardPreset.id)
      if (!check.fits) entry.broken = check.reason
    }
    return [entry]
  }

  // A custom composition registered as Standard must still keep Bot identity.
  const BOT_IDENTITY_SECTION = 'bot-identity'
  async function presetFits(id) {
    const presets = ctx.get?.('agentPresets')
    const prompt = ctx.get?.('systemPrompt')
    if (typeof presets?.acquireScope !== 'function' || typeof prompt?.assemble !== 'function') return { fits: true, unverified: true }
    let lease
    try {
      lease = await presets.acquireScope(id)
      const assembly = await prompt.assemble({ scope: lease.key })
      return (assembly?.sections ?? []).some(section => section?.name === BOT_IDENTITY_SECTION)
        ? { fits: true }
        : { fits: false, reason: 'DS Bot needs the Bot\'s own prompt, which this preset replaces' }
    } catch (error) {
      // The probe exists but failed: the preset cannot be verified, so it is refused
      // rather than offered and possibly replacing the Bot's own prompt.
      rt.warn('ds-bot: the agent preset "%s" could not be checked for a Bot: %s', id, error?.message ?? error)
      return { fits: false, reason: 'DS Bot could not verify that it keeps the Bot\'s own prompt' }
    } finally {
      try {
        await lease?.[Symbol.asyncDispose]?.()
      } catch (error) {
        rt.warn('ds-bot: the agent preset scope of "%s" was not released: %s', id, error?.message ?? error)
      }
    }
  }
  async function agentPresetCatalog() {
    const presets = await agentPresetRows({ fit: true })
    const row = presets[0]
    const effective = row ? { ...row, usable: row.broken === undefined } : null
    return { presets, dsBotDefault: { ...standardPreset, effective } }
  }

  // Hosts without a preset service have only their native execution path.
  // On hosts with presets, never silently substitute the profile default.
  async function requireStandardPreset() {
    if (!ctx.get?.('agentPresets')) return undefined
    const [row] = await agentPresetRows({ fit: true })
    if (!row) throw new Error('The agent preset "standard" is not available in this DeepSeek Harness.')
    if (row.broken !== undefined) throw new Error(`The agent preset "standard" cannot run: ${row.broken}`)
    return standardPreset.id
  }

  function botPresetOf(bot) {
    if (rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true) return undefined
    return { id: standardPreset.id, usable: true }
  }

  async function resolveOwnedPreset(sessionId) {
    if (rt.isTeamSession?.(sessionId)) return requireStandardPreset()
  }

  // An isolated Bot uses only cwd, even when the same path is a native project.
  async function createSession(title, { dir } = {}) {
    // A Bot's tools run here too; while another dsh holds the team, a new Session would
    // belong to no saved Bot.
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
    const id = await requireStandardPreset()
    const preset = id === undefined ? {} : { agentPreset: id }
    const usable = dir !== undefined && await rt.isFolder(dir)
    if (dir !== undefined && !usable) rt.warn('ds-bot: the working folder %s is gone; %s starts in the team workspace', dir, title)
    const workspaceId = usable
      ? rt.isolatedHost ? undefined : (await ctx.workspaceRegistry.resolveByPath(dir))?.id
      : await ensureWorkspace()
    const place = workspaceId === undefined ? { cwd: usable ? dir : rt.teamFolder() } : { workspaceId }
    const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({ ...place, ...preset })
    try {
      await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
        const agent = await rt.resolveAgent(sessionId)
        await ctx.sessionTitle.rename(agent.session, title)
      })
    } catch (error) {
      // The Session is already on disk, but this create never returns its id, so the
      // callers' failure cleanup (buildBot/buildRoom archive when the build fails after
      // the id is known) cannot see it. Archive it here instead of leaving an orphan:
      // a session directory with nothing but a header that no Bot, room, or sidebar
      // entry ever knows about (#1095).
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        .catch(archiveError => rt.warn('ds-bot: archiving the half-made Session for %s failed: %s', title, archiveError))
      throw error
    }
    return sessionId
  }

  function cleanAvatar(input, { previousImage, engine } = {}) {
    if (input === null || typeof input !== 'object') return undefined
    const avatar = {}
    if (typeof input.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(input.shape)) avatar.shape = input.shape
    if (input.image != null) {
      // Existing photos may predate raster validation. Keeping the same image isn't an upload.
      const unchanged = typeof input.image === 'string' && input.image === previousImage
      // Compare with the client's fixed badge, not a caller-supplied SVG template.
      const badge = engine !== undefined && typeof input.image === 'string' && input.image.startsWith('data:image/svg+xml;base64,')
        && input.image === agentAvatar(engine)?.image
      avatar.image = unchanged || badge ? input.image : cleanAvatarImage(input.image)
    }
    return Object.keys(avatar).length > 0 ? avatar : undefined
  }

  // A new Bot or group is written only after its Session is made, several awaits after
  // its name was checked. The name is held from the check until the create ends, so a
  // create or rename that runs meanwhile cannot take it too.
  const held = { bot: new Set(), room: new Set() }
  // deleteBot waits for the Bot's memory archive and running turns before removing it
  // from state.bots; while it is on its way out, no group or Bot change treats it as
  // alive, and a second deleteBot does not start.
  const deleting = new Set()
  // Rooms on their way out of state.rooms. While a room is here, store.js's
  // restoreCurrent() must not un-archive its Sessions: deleteRoom archives them BEFORE
  // the room record leaves the state, and a concurrent save() — which re-indexes the
  // still-present room — would otherwise resurrect them mid-deletion. The post-delete
  // re-archive pass below finishes the job once restoreCurrent() can no longer fire.
  const deletingRooms = new Set()
  const botDeleteHooks = []
  const roomDeleteHooks = []
  const liveBot = id => (deleting.has(id) ? undefined : rt.botOf(id))
  const isHeld = (kind, name) => held[kind].has(normalize(name))
  async function holdName(kind, name, work) {
    const key = normalize(name)
    if (key === '') return work()
    held[kind].add(key)
    try {
      return await work()
    } finally {
      held[kind].delete(key)
    }
  }
  const botNameTaken = name => rt.findBot(name) !== undefined || isHeld('bot', name)

  const freshName = (base) => {
    const stem = base.slice(0, 34)
    if (!botNameTaken(stem)) return stem
    let index = 2
    while (botNameTaken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  function cleanSectionName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX)
    if (next === '') throw new Error('Enter a section name')
    if ((state.sections ?? []).some(sec => sec.id !== selfId && normalize(sec.name) === normalize(next))) {
      throw new Error(`Another section is already called "${next}"`)
    }
    return next
  }

  function freshSectionName(base = 'New section') {
    const stem = unquote(base).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX - 4) || 'New section'
    const taken = name => (state.sections ?? []).some(sec => normalize(sec.name) === normalize(name))
    if (!taken(stem)) return stem
    let index = 2
    while (taken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  // Resolves a section by id (`sectionId`) or by name/id (`section`, creating one when
  // a new name is given); `null` or an empty string clears the entry's section.
  function resolveSectionInput({ section, sectionId }, { allowCreate = true } = {}) {
    if (section === undefined && sectionId === undefined) return undefined
    const raw = section !== undefined ? section : sectionId
    if (raw === null || raw === '' || /^(none|null|无|未分组)$/i.test(String(raw).trim())) return null
    const list = (state.sections ??= [])
    const byId = list.find(sec => sec.id === raw)
    if (byId !== undefined) return byId.id
    if (section === undefined) throw new Error('Unknown section')
    const byName = list.find(sec => normalize(sec.name) === normalize(raw))
    if (byName !== undefined) return byName.id
    const clean = cleanSectionName(raw)
    if (!allowCreate) return clean
    const created = { id: `sec-${randomUUID().slice(0, 8)}`, name: clean }
    list.push(created)
    return created.id
  }

  // `pickModel` leaves the model to the user: the chat opens on a model card, and the
  // greeting waits until a model is chosen. So does a Bot made when no model it can
  // run on is served.
  async function createBot(options) {
    const cleanName = String(options.name ?? '').trim().slice(0, 40)
    const problem = nameProblem(cleanName)
    if (problem !== undefined) throw new Error(problem)
    if (botNameTaken(cleanName)) throw new Error(`A Bot named ${cleanName} already exists`)
    return holdName('bot', cleanName, () => buildBot(cleanName, options))
  }

  function cleanCapabilitySelections(capabilities, packs) {
    const parseList = (raw, label) => {
      if (raw === undefined) return []
      if (!Array.isArray(raw)) throw new Error(`${label} must be an array of capability names`)
      const out = []
      const seen = new Set()
      for (const entry of raw) {
        if (typeof entry !== 'string') throw new Error(`${label} must contain capability name strings`)
        const clean = entry.trim()
        if (clean === '') throw new Error(`${label} must not contain blank capability names`)
        if (seen.has(clean)) continue
        seen.add(clean)
        out.push(clean)
      }
      return out
    }
    const cleanCaps = parseList(capabilities, 'capabilities')
    const cleanPacks = parseList(packs, 'packs').filter(name => !cleanCaps.includes(name))
    if (cleanCaps.length === 0 && cleanPacks.length === 0) return { capabilities: [], packs: [] }
    const savedItems = state.capabilities?.items ?? {}
    const lib = mergeCapabilityLibrary(savedItems)
    const isBuiltinOnly = name => Object.hasOwn(BUILTIN_CAPABILITIES, name) && !Object.hasOwn(savedItems, name)
    for (const name of cleanCaps) {
      const expanded = expandCapabilityNames([name], lib)
      if (isBuiltinOnly(name)) {
        throw new Error(`${name} is a built-in Catalog capability: attach it with mode catalog, and the Bot loads it with use_pack when a task needs it.`)
      }
      const builtins = [...expanded].filter(isBuiltinOnly)
      if (builtins.length > 0) {
        throw new Error(`${name} includes the built-in Catalog skill ${builtins.join(', ')}: attach it with mode catalog, and the Bot loads it with use_pack when a task needs it.`)
      }
    }
    expandCapabilityNames(cleanPacks, lib)
    return { capabilities: cleanCaps, packs: cleanPacks }
  }

  async function buildBot(cleanName, { role = '', instructions = '', color, brief = '', createdBy, main, isMain, externalAccess, routing, avatar, model, effort, workDir, extraDirs, copyOf, pickModel = false, section, sectionId, fallbackModels, permission, capabilities, packs, dshAccess }) {
    if (main !== undefined && typeof main !== 'boolean') throw new Error('main must be a boolean')
    if (isMain !== undefined && typeof isMain !== 'boolean') throw new Error('isMain must be a boolean')
    if (main !== undefined && isMain !== undefined && main !== isMain) throw new Error('main and isMain must match when both are provided')
    if (externalAccess !== undefined && typeof externalAccess !== 'boolean') throw new Error('externalAccess must be a boolean')
    const asMain = main ?? isMain ?? false
    const asExternal = externalAccess === true
    if (asMain && asExternal) throw new Error('A Main Bot cannot enable externalAccess')
    const initialRouting = cleanRouting(routing)
    const normalizedDshAccess = dshAccess === undefined || dshAccess === null
      ? defaultNewBotDshAccess(rt)
      : validateDshAccessInput(dshAccess, { rt })
    // New selections are grants: each selected ID must have a live, verifiable
    // source and scope before it can be stored as approved.
    const initialGrants = prepareGrantUpdate(rt, { grantRecords: [], pendingLegacyIds: [] }, normalizedDshAccess, { requireVerification: true })
    let validatedPermission
    if (permission !== undefined && permission !== null && permission !== '') {
      if (typeof permission !== 'string') throw new Error('permission must be a string preset name')
      if (rt.cleanBotPermission === undefined) throw new Error('Permissions are not available in this DeepSeek Harness')
      validatedPermission = rt.cleanBotPermission(permission) ?? undefined
    }
    const initialCapabilities = cleanCapabilitySelections(capabilities, packs)
    async function cleanFolders() {
      const dir = workDir === undefined || workDir === null ? undefined : await rt.cleanWorkDir(workDir)
      const extras = extraDirs === undefined ? [] : await rt.cleanExtraDirs(extraDirs)
      return { dir, extras }
    }
    const { dir, extras } = await cleanFolders()
    async function prepareFolderRecheck() {
      const checked = await cleanFolders()
      if (checked.dir !== dir || checked.extras.length !== extras.length || extras.some((path, i) => path !== checked.extras[i])) {
        throw new Error(`The working folders for ${cleanName} changed while creating the Bot. Try again.`)
      }
      return () => {}
    }
    if (!asMain && (section !== undefined || sectionId !== undefined)) resolveSectionInput({ section, sectionId }, { allowCreate: false })

    let id
    try {
      if (!model && fallbackModels !== undefined) {
        const served = new Set((await rt.catalog()).filter(entry => entry.needsKey !== true && rt.isLocalAgentRef?.(entry.ref) !== true).map(entry => entry.ref))
        model = fallbackModels.find(ref => ref && served.has(ref))
      }
      const modelScope = { cwd: dir, prepareListingCheck: prepareFolderRecheck }
      // The model is fixed at creation, so a later change of the DSH default leaves it alone.
      const modelRef = model ? await rt.resolveModel(model, modelScope) : pickModel ? undefined : await rt.defaultBotModel()
      const cleanAvatarValue = cleanAvatar(avatar, { engine: model ? rt.localAgentBadge?.(modelRef) : undefined })
      // A thinking level needs a model to resolve against; with none it would be dropped
      // silently, so the create fails before a Session is made.
      if (effort && modelRef === undefined) throw new Error('Pick a model before choosing a thinking level')
      // An explicit level is stored as the Bot's own pick; an explicit Default
      // (null) stores no pick. An untouched pick also stores no pick, so it keeps
      // following the team default while the model serves that level.
      const effortId = modelRef === undefined ? undefined
        : effort === null || effort === '' ? undefined
        : await rt.resolveEffort(modelRef, effort, modelScope)
      id = await createSession(cleanName, { dir })
      ;(await prepareFolderRecheck())()
      // The record enters the state only after the folder recheck: a
      // creation that fails on the way cleans up instead of half-registering.
      const resolvedSecId = !asMain ? resolveSectionInput({ section, sectionId }) : undefined
      state.bots[id] = {
        id,
        name: cleanName,
        role: String(role).trim().slice(0, ROLE_MAX),
        // A color is only stored when the user picks one; otherwise the id picks it.
        ...(isColor(currentColor(color)) ? { color: currentColor(color) } : {}),
        ...(cleanAvatarValue ? { avatar: cleanAvatarValue } : {}),
        agentPreset: standardPreset.id,
        ...(modelRef ? { model: modelRef } : {}),
        ...(effortId ? { effort: effortId } : {}),
        ...(dir ? { workDir: dir } : {}),
        ...(extras.length > 0 ? { extraDirs: extras } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        ...(validatedPermission !== undefined ? { permission: validatedPermission } : {}),
        ...(normalizedDshAccess !== undefined ? { dshAccess: normalizedDshAccess } : {}),
        ...(normalizedDshAccess !== undefined ? { grantRecords: initialGrants.records } : {}),
        dshAccessRevision: 0,
        ...(externalAccess !== undefined ? { externalAccess: asExternal } : {}),
        ...(initialRouting && typeof initialRouting === 'object' ? { routing: initialRouting } : {}),
        instructions: String(instructions).trim(),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
        capabilities: initialCapabilities.capabilities,
        packs: initialCapabilities.packs,
      }
      if (asMain && !state.mainBotIds.includes(id)) state.mainBotIds.push(id)
      const creator = rt.botOf(createdBy)
      const original = rt.botOf(copyOf)
      const language = rt.uiLanguage?.()
      // The kickoff arrives as a user message, so it outranks the Bot's instructions
      // unless it gives way to them, and it names no tool those instructions may rule out.
      const kickoff = asMain
        ? `You were just set up as the user's Main Bot. Greet the user in one or two short messages: say you will run their Bot team and that they can come to you for anything that needs a decision. Then ask in one short question what they want the team to help with first. ${writeIn(language)}`
        : original
          ? `The user just made you as a copy of ${original.name}: same job, fresh memory. Greet the user in one short message, then ask in one short question what this copy should focus on.`
          : creator
            ? `${creator.name} just created you for the user.${brief ? ` Why you exist: ${brief}` : ''}\nGreet the user in one short message, then ask in one short question where to start. Keep it brief.`
            : brief
              ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
              : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
      const opener = `${kickoff}\n${OWN_RULES}`
      const text = !asMain && language ? `${opener}\nWrite in ${language}.` : opener
      const bot = state.bots[id]
      const greeting = { text, from: createdBy ?? null, ...(asMain ? { main: true } : {}) }
      // The Bot is saved by now; a failure here must not archive it in the catch below.
      const scopeTools = () => (rt.resolveLiveAgent !== undefined
        ? rt.resolveLiveAgent(id).then(agent => { if (agent !== undefined) rt.hideBotUnusedTools?.(agent) })
        : rt.resolveAgent(id))
        .catch(error => rt.warn('ds-bot: scoped tools for %s not applied: %s', cleanName, error))
      const applyInitialPolicy = async () => {
        if (validatedPermission !== undefined && rt.applyPermission !== undefined) {
          await rt.applyPermission(bot, id)
        }
        await scopeTools()
        if (initialCapabilities.capabilities.length > 0 && rt.ensureCapabilities !== undefined) {
          await rt.ensureCapabilities(id)
        }
        if (normalizedDshAccess !== undefined) {
          rt.reapplyToolMasks?.()
        }
      }
      if (modelRef === undefined) {
        bot.kickoff = greeting
        await rt.save()
        // The Session was resolved before the Bot existed, so its initial policy and scoped tools land now.
        await applyInitialPolicy()
        return bot
      }
      await rt.save()
      await applyInitialPolicy()
      // The greeting runs on the Bot's own model, once its provider is registered.
      // Reading the model catalog can throw: the greeting then goes out on the model
      // the Bot has, as a released greeting does. Nothing awaits this chain, so an
      // uncaught rejection here would end the host.
      void rt.waitForModel(bot)
        .then(
          () => rt.applyModel(bot).catch(error => rt.warn('ds-bot: model for %s not applied: %s', cleanName, error)),
          error => rt.warn('ds-bot: model for %s not ready, greeting on its current model: %s', cleanName, error),
        )
        .then(() => sendKickoff(bot, greeting))
        .catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', cleanName, error))
      return bot
    } catch (error) {
      if (id === undefined) {
        // Model errors can include the probed folder's catalog.
        ;(await prepareFolderRecheck())()
        throw error
      }
      // The Bot's Session was already made: archive it instead of leaving an orphan.
      delete state.bots[id]
      state.mainBotIds = state.mainBotIds.filter(other => other !== id)
      rt.chatOwners.delete(id)
      // A save that another change queued meanwhile still carries this Bot; a later
      // one writes the team without it.
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', cleanName, archiveError))
      throw error
    }
  }

  // Greetings sent, by Bot: one whose turn a key, a sign-in or a balance stops is held
  // again (turns.js), to go out once the user has fixed that.
  const sentKickoffs = new Map()
  function sendKickoff(bot, greeting) {
    // A greeting waiting for its model may still be waiting when the host goes away.
    if (rt.hostClosing?.() === true) return
    if (bot.sessionMissing === rt.chatOf(bot.id)) {
      sentKickoffs.set(bot.id, greeting)
      holdKickoffAgain(bot.id)
      return
    }
    sentKickoffs.set(bot.id, greeting)
    const text = greeting.afterUser ? `${AFTER_USER} ${writeIn(rt.uiLanguage?.())}\n${OWN_RULES}` : greeting.text
    void rt.deliver({ fromId: greeting.from ?? undefined, toId: bot.id, text, role: 'kickoff' })
      .catch((error) => {
        if (isMissingSessionError(error)) {
          const missingId = rt.chatOf(bot.id)
          if (missingId !== undefined && bot.sessionMissing !== missingId) bot.sessionMissing = missingId
          holdKickoffAgain(bot.id)
        }
        rt.warn('ds-bot: kickoff failed: %s', error)
      })
  }

  // A held greeting goes out once its Bot has a model, on that model once its provider
  // is registered. False while the Bot has none or its current Session is missing.
  const releasing = new Set()
  async function releaseKickoff(bot) {
    const greeting = bot.kickoff
    if (greeting === undefined || !bot.model) return false
    if (bot.sessionMissing === rt.chatOf(bot.id)) return false
    delete bot.kickoff
    releasing.add(bot.id)
    await rt.save().catch((error) => { releasing.delete(bot.id); throw error })
    const send = () => { releasing.delete(bot.id); sendKickoff(bot, greeting) }
    void rt.waitForModel(bot).then(send, send)
    return true
  }

  // A greeting on its way to a Bot: released and waiting for its model, or sent to its
  // chat and not yet taken up by a turn there (resume.js notes what no turn took up).
  const greetingOut = botId => releasing.has(botId)
    || (rt.unreadOf?.(rt.chatOf(botId)) ?? []).some(args => args.role === 'kickoff')

  function holdKickoffAgain(botId) {
    const bot = rt.botOf(botId)
    const greeting = sentKickoffs.get(botId)
    sentKickoffs.delete(botId)
    if (bot === undefined || greeting === undefined || bot.kickoff !== undefined) return
    // "You are the Main Bot" must not go out after a demotion.
    if (greeting.main && !rt.isMain(botId)) return
    bot.kickoff = greeting
    void rt.save().catch(() => {})
  }

  function clearSentKickoff(botId) {
    sentKickoffs.delete(botId)
  }

  // The user wrote in a Bot's own chat, so a held greeting would only interrupt. The
  // first Main Bot's stays while that Bot has no model it can run on, and a Bot that a
  // key, a sign-in or a balance blocks has none: once it has one, it answers the message
  // first, unless a turn answered it meanwhile (userAnswered). Read from the catalog as
  // last listed, so it is marked before that turn can end.
  function userWrote(botId) {
    const bot = rt.botOf(botId)
    const greeting = bot?.kickoff
    if (greeting === undefined || greeting.afterUser) return
    if (greeting.main && (bot.blocked != null || !rt.isUsable(bot.model))) greeting.afterUser = true
    else delete bot.kickoff
    void rt.save().catch(() => {})
  }

  // A turn that answered the user in a Bot's own chat leaves nothing for a greeting held
  // for that message to answer.
  function userAnswered(botId) {
    sentKickoffs.delete(botId)
    const bot = rt.botOf(botId)
    if (bot?.kickoff?.afterUser !== true) return
    delete bot.kickoff
    void rt.save().catch(() => {})
  }

  async function duplicateBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    const served = (await rt.catalog()).some(entry => entry.ref === bot.model)
    const model = served ? bot.model : undefined
    // A folder that went away since leaves the copy in the team workspace.
    const workDir = bot.workDir !== undefined && await rt.isFolder(bot.workDir) ? bot.workDir : undefined
    const extraDirs = (await Promise.all((bot.extraDirs ?? []).map(async dir => (await rt.isFolder(dir) ? dir : undefined)))).filter(Boolean)
    let avatar
    try {
      avatar = cleanAvatar(bot.avatar, { engine: rt.localAgentBadge?.(model) })
    } catch {
      // A legacy photo can stay on its original Bot but can't be added to a new one.
      avatar = { shape: bot.avatar?.shape }
    }
    // No await from here to createBot's check, so two copies at once get different names.
    return createBot({
      name: freshName(`${bot.name} copy`),
      role: bot.role,
      instructions: bot.instructions,
      color: bot.color,
      avatar,
      model,
      // A copy of a Bot on the model's own default stays on it (null marks the
      // explicit Default pick); else the create would inherit the profile level.
      effort: served ? (bot.effort ?? null) : undefined,
      workDir,
      extraDirs,
      sectionId: bot.sectionId,
      externalAccess: false,
      copyOf: bot.id,
    })
  }

  async function updateBotUnlockedWithNoLock(id, patch, actorId, fromSessionId) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    const checkAccess = () => {}
    if (patch.permission !== undefined && actorId !== undefined) throw new Error('Only the user can change approval and sandbox settings')
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    if (patch.externalAccess !== undefined) {
      if (actorId !== undefined) throw new Error('Only the user can change externalAccess settings')
      if (typeof patch.externalAccess !== 'boolean') throw new Error('externalAccess must be a boolean')
      if (patch.externalAccess === true && rt.isMain(id)) throw new Error('A Main Bot cannot enable externalAccess')
    }
    if (patch.routing !== undefined && actorId !== undefined && actorId !== id && !rt.isMain(actorId)) {
      throw new Error('Only the user, a Main Bot, or the Bot itself can change routing settings')
    }
    const nextRouting = cleanRouting(patch.routing)
    if (patch.dshAccess !== undefined && actorId !== undefined) {
      throw new Error('Only the user can change DSH tool and plugin access settings')
    }
    if (patch.dshAccess !== undefined && patch.dshAccess !== null && (typeof patch.dshAccess !== 'object' || Array.isArray(patch.dshAccess))) {
      throw new Error('dshAccess must be an object or null')
    }
    if (patch.dshAccessExpectedRevision !== undefined
      && !(typeof patch.dshAccessExpectedRevision === 'number' && Number.isInteger(patch.dshAccessExpectedRevision) && patch.dshAccessExpectedRevision >= 0)) {
      throw new Error('dshAccessExpectedRevision must be a non-negative integer')
    }
    const rawDshAccess = patch.dshAccess === undefined || patch.dshAccess === null
      ? patch.dshAccess
      : (patch.dshAccess.selected === undefined && Array.isArray(bot.dshAccess?.selected)
        ? { ...patch.dshAccess, selected: [...bot.dshAccess.selected] }
        : patch.dshAccess)
    const dshAccessPick = rawDshAccess === undefined ? undefined
      : rawDshAccess === null ? null
        : normalizeDshAccess(rawDshAccess, { rt })
    const currentDshRevision = () => (Number.isInteger(bot.dshAccessRevision) && bot.dshAccessRevision >= 0 ? bot.dshAccessRevision : 0)
    const revisionConflict = () => Object.assign(
      new Error('DSH access changed since it was loaded; reload and try again'),
      { code: 'bot/conflict', status: 409 },
    )
    const checkDshAccessRevision = () => {
      if (patch.dshAccessExpectedRevision !== undefined && currentDshRevision() !== patch.dshAccessExpectedRevision) {
        throw revisionConflict()
      }
    }
    checkDshAccessRevision()
    // Guard tool calls from older clients; user-supplied legacy picks are ignored.
    if (patch.agentPreset !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can choose the agent preset of ${bot.name}`)
    }
    checkAccess()
    if ((patch.section !== undefined || patch.sectionId !== undefined) && actorId !== undefined && !rt.isMain(actorId)) {
      throw new Error(`Only the user or a Main Bot can move ${bot.name} between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // Checked first, so a folder, model or level that does not pass leaves the rest
    // unchanged too.
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    async function prepareLookupAccess() {
      return () => {
        checkAccess()
      }
    }
    async function checkLookup(lookup) {
      try {
        return await lookup()
      } catch (error) {
        // A failed probe can include models or levels the folder now keeps private.
        ;(await prepareLookupAccess())()
        throw error
      }
    }
    const folderScope = { cwd: moving ? workDir ?? rt.teamFolder?.() : bot.workDir }
    const modelScope = moving ? folderScope
      : await rt.sessionModelScope?.(rt.chatOf(id), folderScope, patch.model || bot.model || bot.appliedModel) ?? folderScope
    const lookupScope = { ...modelScope, prepareListingCheck: prepareLookupAccess }
    const modelRef = patch.model === undefined ? undefined
      : patch.model === null || patch.model === '' ? null
      : await checkLookup(() => rt.resolveModel(patch.model, lookupScope))
    // What a Bot runs on changes only from its settings, after the user confirmed: every
    // conversation of the Bot starts a new part for it. A Bot without a model runs on the
    // one it last ran on, and one that never ran runs on DS Bot's models.
    const engineBefore = rt.engineOf === undefined ? undefined : rt.engineOfBot(bot) ?? 'model'
    if (modelRef === null && engineBefore !== undefined && engineBefore !== 'model') throw new Error(`${bot.name} runs on a local agent and keeps a model of it`)
    const engineChanged = !!modelRef && engineBefore !== undefined && rt.engineOf(modelRef) !== engineBefore
    if (engineChanged && actorId !== undefined) throw new Error(`Only the user can change what ${bot.name} runs on, in the Bot's settings`)
    if (engineChanged && patch.changeEngine !== true) throw new Error(`Changing what ${bot.name} runs on needs a confirmation in the Bot's settings`)
    const avatar = cleanAvatar(patch.avatar, {
      previousImage: bot.avatar?.image,
      engine: engineChanged ? rt.localAgentBadge?.(modelRef) : undefined,
    })
    // A new level resolves against the model the Bot will run on: the new one, the
    // model it keeps, or — the model cleared — the one it last ran on.
    const effortRef = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
    let effortId
    if (patch.effort !== undefined) {
      if (patch.effort === null || patch.effort === '') effortId = null
      else {
        if (effortRef === undefined) throw new Error('Pick a model before choosing a thinking level')
        effortId = await checkLookup(() => rt.resolveEffort(effortRef, patch.effort, lookupScope))
      }
    }
    const nextName = patch.name === undefined ? undefined : String(patch.name).trim().slice(0, 40)
    function checkName() {
      if (nextName === undefined) return
      const clash = rt.findBot(nextName)
      const pending = isHeld('bot', nextName) && normalize(nextName) !== normalize(bot.name)
      if (nextName === '' || (clash && clash.id !== id) || pending) throw new Error(`Name ${nextName} is not available`)
      // A name saved before the rule stays usable until it changes.
      const problem = nextName === bot.name ? undefined : nameProblem(nextName)
      if (problem !== undefined) throw new Error(problem)
    }
    checkName()
    let renamedSession
    let permission
    let permissionApplied
    let botPermissionBefore
    try {
      try {
        if (nextName !== undefined) {
          const agent = await rt.resolveAgent(rt.chatOf(id))
          await ctx.sessionTitle.rename(agent.session, nextName)
          renamedSession = agent.session
        }
        permission = patch.permission === undefined ? undefined : await rt.prepareBotPermission(bot, patch.permission)
        do {
          if (permission !== undefined) await permission.refresh()
          if (liveBot(id) !== bot) throw new Error('Unknown Bot')
          checkAccess()
          checkName()
          if ((patch.section !== undefined || patch.sectionId !== undefined) && id !== state.mainBotIds[0]) {
            resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
          }
          if (permission !== undefined) {
            botPermissionBefore = Object.hasOwn(bot, 'permission')
              ? { present: true, value: bot.permission }
              : { present: false }
          }
          permissionApplied = permission?.apply()
        } while (permission !== undefined && permissionApplied === undefined)
      } catch (error) {
        if (renamedSession !== undefined && liveBot(id)) {
          try {
            await ctx.sessionTitle.rename(renamedSession, bot.name)
          } catch (restoreError) {
            rt.warn('ds-bot: title for %s not restored: %s', bot.name, restoreError)
          }
        }
        throw error
      }
      const snapshotKeys = [
        'name', 'mentionNames', 'role', 'instructions', 'color', 'avatar',
        'permission', 'model', 'appliedModel', 'effort', 'sectionId',
        'workDir', 'extraDirs', 'dshAccess', 'grantRecords', 'pendingLegacyIds', 'dshAccessRevision',
        'externalAccess', 'routing', 'pinned', 'pinOrder', 'blocked',
      ]
      const botSnapshot = {}
      const writtenSnapshot = {}
      for (const key of snapshotKeys) {
        botSnapshot[key] = Object.hasOwn(bot, key)
          ? { present: true, value: structuredClone(bot[key]) }
          : { present: false }
      }
      if (botPermissionBefore !== undefined) botSnapshot.permission = botPermissionBefore
      const roleBefore = bot.role
      const instructionsBefore = bot.instructions
      const externalAccessBefore = bot.externalAccess === true
      const fromExternalAtStart = typeof fromSessionId === 'string'
        && (rt.externalOwners?.has?.(fromSessionId) === true || rt.externalPastOwners?.has?.(fromSessionId) === true)
      let modelChanged = false
      let moved = false
      let dshAccessChanged = false
      let grantStateChanged = false
      let externalAccessClosed = false
      let renamedRooms = []
      let roomNamesBefore = []
      try {
        if (nextName !== undefined) {
          if (nextName !== bot.name) bot.mentionNames = [...(bot.mentionNames ?? []), { name: bot.name, until: Date.now() }]
          bot.name = nextName
        }
        if (patch.role !== undefined) bot.role = String(patch.role).trim().slice(0, ROLE_MAX)
        if (patch.instructions !== undefined) bot.instructions = String(patch.instructions).trim()
        if (patch.color !== undefined) {
          if (patch.color === null) delete bot.color
          else if (isColor(currentColor(patch.color))) bot.color = currentColor(patch.color)
        }
        if (patch.avatar !== undefined) {
          if (avatar) bot.avatar = avatar
          else delete bot.avatar
        }
        if (patch.model !== undefined) {
          // A failure that blocked the Bot was its old model's (turns.js).
          if ((modelRef ?? undefined) !== bot.model) delete bot.blocked
          if (modelRef === null) delete bot.model
          else bot.model = modelRef
          modelChanged = true
        }
        if (patch.effort !== undefined) {
          if (effortId === null) delete bot.effort
          else bot.effort = effortId
          modelChanged = true
          if (effortRef !== undefined) rt.noteUserEffortEdit?.(effortRef)
        }
        if (patch.section !== undefined || patch.sectionId !== undefined) {
          const prevSec = bot.sectionId ?? null
          const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
          const nextSec = nextSecId ?? null
          if (nextSec === null) delete bot.sectionId
          else bot.sectionId = nextSec
          if (prevSec !== nextSec && bot.pinned === true) placePinnedInSection(bot, nextSec)
        }
        moved = moving && workDir !== bot.workDir
        if (moving) {
          if (workDir === undefined) delete bot.workDir
          else bot.workDir = workDir
        }
        // A Session keeps its folder, so new extra folders hold from the Bot's next step on.
        if (extraDirs !== undefined) {
          if (extraDirs.length === 0) delete bot.extraDirs
          else bot.extraDirs = extraDirs
        }
        if (dshAccessPick !== undefined) {
          const prevDshAccess = bot.dshAccess === undefined ? undefined : JSON.stringify(normalizeDshAccess(bot.dshAccess))
          const nextDshAccess = dshAccessPick === null ? undefined : JSON.stringify(dshAccessPick)
          dshAccessChanged = prevDshAccess !== nextDshAccess
          // Verify new grants against live sources right before writing; unchanged
          // approved items are kept without re-signing.
          let grants
          if (dshAccessPick === null) {
            grants = { records: [], pendingLegacyIds: [], changed: true }
          } else {
            try {
              const approved = Array.isArray(patch.dshAccessApprovedGrants)
                ? patch.dshAccessApprovedGrants
                : []
              const approvedById = new Map()
              for (const record of approved) {
                if (!record || typeof record !== 'object' || typeof record.id !== 'string' || typeof record.identity !== 'string') {
                  throw Object.assign(new Error('Approved grants must carry an id and identity.'), { code: 'grant/invalid' })
                }
                approvedById.set(record.id, record)
              }
              // Approval records are only valid when they are not already stored;
              // an approval replaces a pending record (a real change).
              const existingRecords = Array.isArray(bot.grantRecords) ? bot.grantRecords : []
              const base = approved.length > 0
                ? { ...bot, grantRecords: existingRecords.map(record => ({ ...record })) }
                : bot
              if (approved.length > 0) {
                for (const [id, record] of approvedById) {
                  // An approval is valid only for an ID that is being selected and
                  // whose identity matches the live source/scope right now.
                  if (!Array.isArray(dshAccessPick.selected) || !dshAccessPick.selected.includes(id)) {
                    throw Object.assign(new Error(`Approved grant ${id} is not selected.`), { code: 'grant/invalid' })
                  }
                  const live = liveGrantIdentity(rt, id)
                  if (live === undefined || live !== record.identity) {
                    throw Object.assign(new Error(`The source or scope of ${id} cannot be verified right now.`), { code: 'bot/refused' })
                  }
                  const idx = base.grantRecords.findIndex(item => item?.id === id)
                  const next = {
                    id,
                    kind: parseGrantId(id)?.kind,
                    identity: record.identity,
                    grantVersion: typeof record.grantVersion === 'number' ? record.grantVersion : 1,
                    approvedAt: typeof record.approvedAt === 'number' ? record.approvedAt : Date.now(),
                  }
                  if (idx >= 0) base.grantRecords[idx] = next
                  else base.grantRecords.push(next)
                }
                base.pendingLegacyIds = (Array.isArray(bot.pendingLegacyIds) ? bot.pendingLegacyIds : []).filter(id => !approvedById.has(id))
              }
              const prepared = prepareGrantUpdate(rt, base, dshAccessPick, { requireVerification: true })
              const approvalChanged = approved.length > 0 && approvedById.size > 0
              grants = approvalChanged ? { ...prepared, changed: true } : prepared
            } catch (error) {
              if (error?.code === 'grant/unverifiable') error.code = 'bot/refused'
              throw error
            }
          }
          // Final revision check right before the write, so a stale card or a
          // concurrent update cannot overwrite a later decision.
          checkDshAccessRevision()
          if (dshAccessPick === null) {
            delete bot.dshAccess
          } else {
            bot.dshAccess = dshAccessPick
          }
          bot.grantRecords = grants.records
          if (grants.pendingLegacyIds.length > 0) bot.pendingLegacyIds = grants.pendingLegacyIds
          else delete bot.pendingLegacyIds
          if (dshAccessChanged || grants.changed) {
            bot.dshAccessRevision = currentDshRevision() + 1
            grantStateChanged = true
          }
        }
        if (patch.externalAccess !== undefined) {
          if (patch.externalAccess === true && rt.isMain(id)) throw new Error('A Main Bot cannot enable externalAccess')
          bot.externalAccess = patch.externalAccess
          externalAccessClosed = externalAccessBefore && patch.externalAccess === false
        }
        if (nextRouting !== undefined) {
          if (nextRouting === null) delete bot.routing
          else bot.routing = nextRouting
        }
        if (nextName !== undefined) {
          const memberRooms = Object.values(state.rooms).filter(room => room.members.includes(id))
          roomNamesBefore = memberRooms.map(room => [room, room.name])
          renamedRooms = [...updateMemberNames(memberRooms)]
        }
        for (const key of snapshotKeys) {
          writtenSnapshot[key] = Object.hasOwn(bot, key)
            ? { present: true, value: JSON.stringify(bot[key]) }
            : { present: false }
        }
        await rt.save()
      } catch (error) {
        const rollbackHandledPermission = typeof permission?.rollback === 'function'
        if (rollbackHandledPermission) permission.rollback()
        if (liveBot(id) === bot) {
          for (const key of snapshotKeys) {
            if (key === 'permission' && rollbackHandledPermission) continue
            const written = writtenSnapshot[key]
            if (written !== undefined) {
              const curPresent = Object.hasOwn(bot, key)
              const curVal = curPresent ? JSON.stringify(bot[key]) : undefined
              if (curPresent !== written.present || curVal !== written.value) continue
            }
            const saved = botSnapshot[key]
            if (saved.present) bot[key] = structuredClone(saved.value)
            else delete bot[key]
          }
        }
        for (const [room, prevName] of roomNamesBefore) {
          if (nextName !== undefined && room.name !== prevName) room.name = prevName
        }
        if (renamedSession !== undefined && liveBot(id)) {
          try {
            await ctx.sessionTitle.rename(renamedSession, bot.name)
          } catch (restoreError) {
            rt.warn('ds-bot: title for %s not restored: %s', bot.name, restoreError)
          }
        }
        throw error
      }
      if (externalAccessClosed) {
        // Gate (bot.externalAccess = false) is already persisted above before enumerating roots.
        await cancelExternalWorksForBot(id, {
          rootsOnly: true,
          reason: `External access was turned off for ${bot.name}.`,
        })
      }
      if (dshAccessChanged || grantStateChanged) {
        bumpBotSessionEpochs(rt, [id], 'dsh-access-changed')
        rt.reapplyToolMasks?.()
        if (typeof rt.syncBotSkillsScope === 'function' && typeof rt.resolveLiveAgent === 'function') {
          const liveIds = [...new Set([
            rt.chatOf?.(id),
            ...Object.values(state.rooms ?? {}).map(room => room?.sessions?.[id]),
            ...(rt.liveExternalSessionIds?.(id) ?? []),
          ].filter(Boolean))]
          await Promise.all(liveIds.map(async (sessionId) => {
            const liveAgent = await rt.resolveLiveAgent(sessionId).catch(() => undefined)
            if (liveAgent !== undefined) {
              await rt.syncBotSkillsScope(liveAgent, { awaitReady: true }).catch(() => {})
            }
          }))
        }
      }
      await permission?.finish?.()
      for (const room of renamedRooms) await retitleRoom(room)
      // The system prompt reads the live profile every turn, but a Session with
      // several rounds behind it follows the old kickoff's pull until a message
      // lands; notify the Bot's chat so the next turn honors the new profile.
      const notes = []
      if (bot.role !== roleBefore) notes.push(`Your role is now "${bot.role || '(none)'}"`)
      if (bot.instructions !== instructionsBefore) notes.push(`Your instructions now read:\n${bot.instructions || '(none)'}`)
      // A held greeting already reads the new profile when the model is picked.
      // A Bot editing itself in its own chat sees the change in the tool result.
      // An edit from a group Session still leaves a note in the own chat.
      // External sessions must never leak profile-edit notes into the desktop foreground chat.
      const selfEditInChat = actorId === bot.id && fromSessionId === rt.chatOf(bot.id)
      const fromExternalSession = fromExternalAtStart || (typeof fromSessionId === 'string'
        && (rt.externalOwners?.has?.(fromSessionId) === true || rt.externalPastOwners?.has?.(fromSessionId) === true))
      if (notes.length > 0 && bot.kickoff === undefined && !selfEditInChat && !fromExternalSession) {
        void rt.deliver({ toId: bot.id, text: notes.join('\n'), role: 'update', wake: false, logicalAddress: foregroundAddress(bot.id) })
          .catch(error => rt.warn('ds-bot: profile update for %s not delivered: %s', bot.name, error?.message ?? error))
      }
      // A workspace-only model belongs on the new part, not on a Session that
      // cannot run it in its old workspace.
      if (modelChanged) await rt.applyModel(bot, { force: true, modelScope, movingFolder: moved })
      if (engineChanged) void rt.followEngine(bot.id)
      if (moved) void rt.followFolder({ botId: bot.id })
      // A new model lifted what blocked the Bot; a new thinking level alone fixes nothing.
      // releaseKickoff itself leaves when the Bot still lacks a model or holds no greeting.
      if (modelChanged && bot.blocked == null) await releaseKickoff(bot)
      return bot
    } finally {
      permission?.dispose()
    }
  }

  function updateBot(id, patch, actorId, fromSessionId) {
    return withBotLock(id, () => updateBotUnlocked(id, patch, actorId, fromSessionId))
  }
  // Same as updateBot, without taking the Bot lock: approval flows that already hold
  // it commit their delta atomically with the revision check.
  function updateBotUnlocked(id, patch, actorId, fromSessionId) {
    return updateBotUnlockedWithNoLock(id, patch, actorId, fromSessionId)
  }

  // Serialize all sidebar layout mutations (flags, sections, section-order, pin-order)
  // so concurrent requests never interleave read/compute/save and revert a sibling write
  // or resurrect a deleted section.
  let sidebarLock = Promise.resolve()
  const withSidebarLock = (fn) => {
    const run = sidebarLock.then(fn, fn)
    sidebarLock = run.catch(() => {})
    return run
  }

  const liveRoom = (id) => {
    const room = rt.roomOf(id)
    return room !== undefined && !deletingRooms.has(room.id) ? room : undefined
  }

  const allSidebarEntries = () => [
    ...Object.values(state.bots),
    ...Object.values(state.rooms).filter(room => !deletingRooms.has(room.id)),
    ...Object.values(state.agents),
  ]

  function placePinnedInSection(entry, targetSec, { at = 'top' } = {}) {
    if (entry.pinned !== true || entry.id === state.mainBotIds[0]) {
      delete entry.pinOrder
      return
    }
    const peerOrders = allSidebarEntries()
      .filter(other => other.id !== entry.id && other.id !== state.mainBotIds[0] && other.pinned === true && (other.sectionId ?? null) === targetSec && typeof other.pinOrder === 'number' && Number.isFinite(other.pinOrder))
      .map(other => other.pinOrder)
    if (peerOrders.length === 0) {
      delete entry.pinOrder
    } else {
      entry.pinOrder = at === 'bottom' ? Math.max(...peerOrders) + 1 : Math.min(...peerOrders) - 1
    }
  }

  const setFlags = (id, flags) => withSidebarLock(async () => {
    const { pinned, hidden, sectionId } = flags
    const entry = rt.botOf(id) ?? liveRoom(id) ?? rt.own(state.agents, id)
    if (entry === undefined) throw new Error('Unknown conversation')
    let nextSec
    if (sectionId !== undefined) {
      if (sectionId === null || sectionId === '' || id === state.mainBotIds[0]) nextSec = null
      else if (typeof sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === sectionId)) nextSec = sectionId
      else throw new Error('Unknown section')
    }
    const wasPinned = entry.pinned === true
    const prevSec = entry.sectionId ?? null
    if (typeof pinned === 'boolean') entry.pinned = pinned
    if (typeof hidden === 'boolean') entry.hidden = hidden
    if (nextSec !== undefined) {
      if (nextSec === null) delete entry.sectionId
      else entry.sectionId = nextSec
    }
    const currentSec = entry.sectionId ?? null
    if (entry.pinned !== true) {
      delete entry.pinOrder
    } else if (!wasPinned || currentSec !== prevSec) {
      placePinnedInSection(entry, currentSec)
    }
    await rt.save()
    return entry
  })

  const saveSection = (options = {}) => withSidebarLock(async () => {
    const { id, name, collapsed, color, items, add, remove } = options
    if (color !== undefined && color !== null && color !== '' && !SECTION_COLORS.includes(color)) {
      throw new Error('Unknown section color')
    }
    const list = (state.sections ??= [])
    let sec
    if (id !== undefined && id !== null && id !== '') {
      sec = list.find(entry => entry.id === id)
      if (sec === undefined) throw new Error('Unknown section')
      if (name !== undefined) sec.name = cleanSectionName(name, sec.id)
      if (typeof collapsed === 'boolean') {
        if (collapsed) sec.collapsed = true
        else delete sec.collapsed
      }
      if (color !== undefined) {
        if (color === null || color === '') delete sec.color
        else sec.color = color
      }
    } else {
      const clean = name !== undefined && String(name).trim() !== '' ? cleanSectionName(name) : freshSectionName()
      sec = {
        id: `sec-${randomUUID().slice(0, 8)}`,
        name: clean,
        ...(collapsed === true ? { collapsed: true } : {}),
        ...(SECTION_COLORS.includes(color) ? { color } : {}),
      }
      list.push(sec)
    }
    const entryOf = entryId => (entryId === state.mainBotIds[0] ? undefined : rt.botOf(entryId) ?? liveRoom(entryId) ?? rt.own(state.agents, entryId))
    const moveEntry = (entry, nextSec) => {
      const prevSec = entry.sectionId ?? null
      if (prevSec === nextSec) return
      if (nextSec === null) delete entry.sectionId
      else entry.sectionId = nextSec
      if (entry.pinned === true) placePinnedInSection(entry, nextSec)
    }
    if (Array.isArray(items)) {
      const keep = new Set(items)
      for (const entry of allSidebarEntries()) {
        if (entry.sectionId === sec.id && !keep.has(entry.id)) moveEntry(entry, null)
      }
      for (const itemId of keep) {
        const entry = entryOf(itemId)
        if (entry !== undefined) moveEntry(entry, sec.id)
      }
    }
    for (const itemId of add ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined) moveEntry(entry, sec.id)
    }
    for (const itemId of remove ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined && entry.sectionId === sec.id) moveEntry(entry, null)
    }
    await rt.save()
    return sec
  })

  const orderSectionList = (list, ids) => {
    const byId = new Map(list.map(sec => [sec.id, sec]))
    const next = []
    for (const id of ids) {
      const sec = byId.get(id)
      if (sec !== undefined) {
        next.push(sec)
        byId.delete(id)
      }
    }
    for (const sec of byId.values()) next.push(sec)
    return next
  }

  const reorderSections = ids => withSidebarLock(async () => {
    if (!Array.isArray(ids)) throw new Error('Section order must be an array of section ids')
    await rt.save({
      required: true,
      stage: () => {
        const prev = (state.sections ??= [])
        state.sections = orderSectionList(prev, ids)
        return () => { state.sections = prev }
      },
      commit: () => {
        state.sections = orderSectionList(state.sections ?? [], ids)
      },
    })
    return state.sections
  })

  const reorderPinned = input => withSidebarLock(async () => {
    const req = Array.isArray(input) ? { ids: input } : (input && typeof input === 'object' ? input : null)
    if (!req) throw new Error('Pinned order request must specify moveId/targetId/position or ids')
    const isMove = req.moveId !== undefined || req.targetId !== undefined || req.position !== undefined
    if (isMove) {
      if (typeof req.moveId !== 'string' || req.moveId === '' || typeof req.targetId !== 'string' || req.targetId === '') {
        throw new Error('Pinned move requires moveId and targetId')
      }
      if (req.position !== 'before' && req.position !== 'after') {
        throw new Error('Pinned move position must be "before" or "after"')
      }
    } else if (!Array.isArray(req.ids)) {
      throw new Error('Pinned order must specify moveId/targetId/position or an ids array')
    }
    let expectedSec
    if (req.sectionId !== undefined) {
      if (req.sectionId === null || req.sectionId === '') expectedSec = null
      else if (typeof req.sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === req.sectionId)) expectedSec = req.sectionId
      else throw new Error('Unknown section')
    }
    const entryOf = id => (typeof id === 'string' && id !== '' && id !== state.mainBotIds[0]
      ? (rt.botOf(id) ?? liveRoom(id) ?? rt.own(state.agents, id))
      : undefined)
    const baseIndex = Array.isArray(req.baseOrder)
      ? new Map(req.baseOrder.filter(id => typeof id === 'string').map((id, index) => [id, index]))
      : null
    const compareBaseOrder = (aId, bId) => {
      if (!baseIndex) return 0
      const aHas = baseIndex.has(aId)
      const bHas = baseIndex.has(bId)
      if (aHas && bHas) return baseIndex.get(aId) - baseIndex.get(bId)
      if (aHas) return -1
      if (bHas) return 1
      return 0
    }
    const pinnedIn = secId => allSidebarEntries()
      .filter(entry => entry.id !== state.mainBotIds[0] && entry.pinned === true && (entry.sectionId ?? null) === secId)
      .sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || compareBaseOrder(a.id, b.id) || (b.createdAt ?? 0) - (a.createdAt ?? 0))

    // Recompute against live state inside stage and commit so concurrent updateBot/updateRoom
    // section moves never have their new sectionId or pinOrder overwritten with stale values.
    const computePlan = (expectedMoverSec) => {
      let targetSec
      let ordered
      let movingEntry = null
      if (isMove) {
        const mover = entryOf(req.moveId)
        const anchor = entryOf(req.targetId)
        if (mover === undefined || mover.pinned !== true || anchor === undefined || anchor.pinned !== true) return null
        if (expectedMoverSec !== undefined && (mover.sectionId ?? null) !== expectedMoverSec) return null
        targetSec = anchor.sectionId ?? null
        if (expectedSec !== undefined && targetSec !== expectedSec) return null
        const live = pinnedIn(targetSec)
        const nextIds = reorderIdList(live.map(entry => entry.id), mover.id, anchor.id, req.position)
        if (!nextIds) return { ordered: live, targetSec, movingEntry: null, noop: true }
        const byId = new Map(live.map(entry => [entry.id, entry]))
        byId.set(mover.id, mover)
        ordered = nextIds.map(id => byId.get(id)).filter(Boolean)
        movingEntry = mover
      } else {
        targetSec = expectedSec ?? null
        const live = pinnedIn(targetSec)
        const byId = new Map(live.map(entry => [entry.id, entry]))
        const seen = new Set()
        ordered = []
        for (const id of req.ids) {
          if (typeof id !== 'string' || seen.has(id)) continue
          const entry = byId.get(id)
          if (entry === undefined) continue
          seen.add(id)
          ordered.push(entry)
        }
        for (const entry of live) {
          if (!seen.has(entry.id)) ordered.push(entry)
        }
      }
      return { ordered, targetSec, movingEntry, noop: false }
    }

    const initial = computePlan()
    if (!initial) return []
    if (initial.noop) return initial.ordered
    const stagedMoverSec = initial.movingEntry ? (initial.movingEntry.sectionId ?? null) : undefined

    const applyPlan = (plan) => {
      if (!plan || plan.noop) return () => {}
      const snapshots = plan.ordered.map((entry, index) => ({
        entry,
        moveSection: entry === plan.movingEntry,
        prevSectionId: entry.sectionId,
        prevPinOrder: entry.pinOrder,
        nextSectionId: plan.targetSec === null ? undefined : plan.targetSec,
        nextPinOrder: index,
      }))
      for (const step of snapshots) {
        if (step.moveSection) {
          if (step.nextSectionId === undefined) delete step.entry.sectionId
          else step.entry.sectionId = step.nextSectionId
        }
        step.entry.pinOrder = step.nextPinOrder
      }
      return () => {
        for (const step of snapshots) {
          if (step.moveSection) {
            if (step.prevSectionId === undefined) delete step.entry.sectionId
            else step.entry.sectionId = step.prevSectionId
          }
          if (step.prevPinOrder === undefined) delete step.entry.pinOrder
          else step.entry.pinOrder = step.prevPinOrder
        }
      }
    }

    let finalOrdered = initial.ordered
    await rt.save({
      required: true,
      stage: () => applyPlan(computePlan(stagedMoverSec)),
      commit: () => {
        const livePlan = computePlan(stagedMoverSec)
        if (livePlan) {
          applyPlan(livePlan)
          finalOrdered = livePlan.ordered
        } else {
          finalOrdered = []
        }
      },
    })
    return finalOrdered
  })

  const deleteSection = id => withSidebarLock(async () => {
    const list = (state.sections ??= [])
    if (!list.some(sec => sec.id === id)) throw new Error('Unknown section')
    state.sections = list.filter(sec => sec.id !== id)
    const existingUngrouped = allSidebarEntries()
      .filter(entry => entry.id !== state.mainBotIds[0] && entry.pinned === true && !entry.sectionId)
      .sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const movedPinned = []
    for (const entry of allSidebarEntries()) {
      if (entry.sectionId === id) {
        delete entry.sectionId
        if (entry.pinned === true) movedPinned.push(entry)
      }
    }
    movedPinned.sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const hasManualOrder = [...existingUngrouped, ...movedPinned]
      .some(entry => typeof entry.pinOrder === 'number' && Number.isFinite(entry.pinOrder))
    if (hasManualOrder) {
      const merged = [...existingUngrouped, ...movedPinned]
      merged.forEach((entry, index) => { entry.pinOrder = index })
    }
    await rt.save()
  })

  // ---------------------------------------------------------------------------
  // Group chat settings. The user and every Main Bot may change any group; a group's
  // admin may change its own group but not delete it. Only a member can be admin.

  const roomBusy = id => [...rt.roomProgress.values()].some(round => round.roomId === id)
  const autoRoomName = members => ['You', ...members.map(id => rt.botOf(id)?.name).filter(Boolean)].join(', ')
  // A notice past the limit is refused rather than silently cut (#710).
  const cleanNotice = (text) => {
    const notice = String(text ?? '').trim()
    if (notice.length > ROOM_NOTICE_MAX) throw new Error(`A group's notice can hold at most ${ROOM_NOTICE_MAX} characters; this one has ${notice.length}`)
    return notice
  }

  function cleanRoomName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, ROOM_NAME_MAX)
    if (next !== '' && (rt.findRooms(next).some(room => room.id !== selfId) || isHeld('room', next))) throw new Error(`Another group chat is already called "${next}"`)
    return next
  }

  async function retitleRoom(room) {
    try {
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      await ctx.sessionTitle.rename(agent.session, room.name)
    } catch (error) {
      rt.warn('ds-bot: group title for %s not updated: %s', room.name, error)
    }
  }

  // Groups without a chosen name are named after their members, so they follow renames.
  function* updateMemberNames(rooms) {
    for (const room of rooms) {
      if (room.named) continue
      const next = autoRoomName(room.members)
      if (next === room.name) continue
      room.name = next
      yield room
    }
  }

  async function followMemberNames(rooms) {
    for (const room of updateMemberNames(rooms)) await retitleRoom(room)
  }

  function checkMembers(members) {
    if (members.length < 2) throw new Error('A group chat needs at least two Bots')
    if (members.length > ROOM_MAX_MEMBERS) throw new Error(`A group chat holds at most ${ROOM_MAX_MEMBERS} Bots`)
  }

  // A Main Bot leads the groups it makes; a group the user makes is led by a Main Bot
  // member when it has one.
  const defaultAdmin = (members, createdBy) => (members.includes(createdBy) ? createdBy : members.find(rt.isMain) ?? null)

  async function createRoom({ members: memberIds = [], name: roomName, avatar, notice, mode, admin, createdBy, section, sectionId } = {}) {
    const members = [...new Set(memberIds)].filter(id => liveBot(id))
    checkMembers(members)
    const custom = cleanRoomName(roomName ?? '')
    const adminId = admin !== undefined ? admin : defaultAdmin(members, createdBy)
    if (adminId !== null && !members.includes(adminId)) throw new Error('The admin must be a member of the group')
    if (mode !== undefined && !ROOM_MODES.includes(mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    if (section !== undefined || sectionId !== undefined) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    const photo = cleanRoomAvatar(avatar)
    return holdName('room', custom, () => buildRoom({ members, custom, avatar: photo, notice, mode, adminId, createdBy, section, sectionId }))
  }

  async function buildRoom({ members, custom, avatar, notice, mode, adminId, createdBy, section, sectionId }) {
    const title = custom || autoRoomName(members)
    // The group's own Session only relays; like a member's it moves to a fresh part
    // in the group's folder once the group has one (parts.js).
    const id = await createSession(title)
    try {
      // A member deleted while the Session was made stays out, and the group is checked
      // again as it is written.
      const live = members.filter(member => liveBot(member))
      checkMembers(live)
      const lead = adminId === null || live.includes(adminId) ? adminId : defaultAdmin(live, createdBy)
      const name = custom || autoRoomName(live)
      const resolvedSecId = resolveSectionInput({ section, sectionId })
      const room = {
        id,
        name,
        ...(custom ? { named: true } : {}),
        ...(avatar ? { avatar } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        members: live,
        admin: lead,
        mode: mode ?? 'admin',
        notice: cleanNotice(notice),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
      }
      state.rooms[id] = room
      await rt.save()
      // A new Session starts on DSH's default, which may be a model no longer served.
      await rt.selectRoomSession(id)
      // The Session was resolved before the group owned it, so its relay tool lands now.
      const roomAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(id)
      if (roomAgent !== undefined) rt.hideBotUnusedTools?.(roomAgent)
      if (name !== title) await retitleRoom(room)
      return room
    } catch (error) {
      // The group's Session was already made: archive it instead of leaving an orphan.
      delete state.rooms[id]
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', title, archiveError))
      throw error
    }
  }

  // What a change would write to the group as it is now, or why it cannot be made. It
  // reads only the team, so updateRoom runs it to fail fast and again after its last
  // await: another change or a deleted Bot may have come in meanwhile, and `add` and
  // `remove` apply to the members the group has then.
  function planRoomChange(room, patch, actorId) {
    const byMain = actorId === undefined || rt.isMain(actorId)
    const byAdmin = !byMain && rt.isAdminOf(room, actorId)
    if (!byMain && !byAdmin) throw new Error(`Only the user, a Main Bot, or the admin of "${room.name}" can change it`)
    let members = Array.isArray(patch.members) ? [...new Set(patch.members)] : [...room.members]
    for (const member of patch.add ?? []) if (!members.includes(member)) members.push(member)
    members = members.filter(member => !(patch.remove ?? []).includes(member) && liveBot(member))
    // A group left with one Bot by a deletion can still change its other settings.
    const current = room.members.filter(member => liveBot(member))
    if (members.length !== current.length || members.some(member => !current.includes(member))) checkMembers(members)
    let admin = room.admin ?? null
    if (patch.admin !== undefined) {
      admin = patch.admin || null
      if (admin === null && byAdmin) throw new Error('Hand the admin role to another member instead of leaving the group without one')
      if (admin !== null && !members.includes(admin)) throw new Error(`${rt.botOf(admin)?.name ?? 'That Bot'} must be a member to be the admin`)
    }
    if (admin !== null && !members.includes(admin)) {
      if (byAdmin && admin === actorId) throw new Error('Hand the admin role to another member before leaving the group')
      admin = null
    }
    if (patch.mode !== undefined && !ROOM_MODES.includes(patch.mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    const notice = patch.notice === undefined ? undefined : cleanNotice(patch.notice)
    if ((patch.workDir !== undefined || patch.extraDirs !== undefined) && byAdmin) throw new Error(`Only the user or a Main Bot can set the folder of "${room.name}"`)
    if ((patch.section !== undefined || patch.sectionId !== undefined) && byAdmin) {
      throw new Error(`Only the user or a Main Bot can move "${room.name}" between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // A Bot's own permissions are the user's to set, so a group's are too.
    if (patch.permission !== undefined && actorId !== undefined) throw new Error(`Only the user can set the permissions of "${room.name}"`)
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    const permission = patch.permission === undefined ? undefined : rt.cleanRoomPermission(patch.permission)
    // The second run is the last check before the change is written, so no other change
    // can take the name in between.
    const name = patch.name === undefined ? undefined : cleanRoomName(patch.name, room.id)
    return { members, admin, name, notice, permission }
  }

  // `actorId` is the Bot asking, or undefined for the user. Returns what changed, in words.
  async function updateRoom(id, patch, actorId) {
    const asked = liveRoom(id)
    if (asked === undefined) throw new Error('Unknown group chat')
    planRoomChange(asked, patch, actorId)
    const avatar = cleanRoomAvatar(patch.avatar)
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const { members, admin, name, notice, permission } = planRoomChange(room, patch, actorId)

    const changes = []
    const names = ids => ids.map(member => liveBot(member)?.name).filter(Boolean).join(', ')
    const added = members.filter(member => !room.members.includes(member))
    const removed = room.members.filter(member => !members.includes(member))
    if (added.length > 0) changes.push(`added ${names(added)}`)
    // A deleted Bot still listed goes without a word.
    if (names(removed) !== '') changes.push(`removed ${names(removed)}`)
    // Atomically stop coordination works/calls/waits for removed members and notify upstream
    // BEFORE dropping their group sessions.
    const coordStopPromise = removed.length > 0
      ? stopCoordWorks({
          botIds: removed,
          roomId: room.id,
          reason: 'Member was removed from the group',
          by: typeof actorId === 'string' ? actorId : 'user',
        })
      : undefined
    // A member who leaves and comes back starts from a fresh look at the log.
    const noteCleanups = []
    for (const member of removed) {
      const bot = rt.botOf(member)
      if (bot?.blocked?.roomId === room.id) delete bot.blocked
      if (room.seen) delete room.seen[member]
      rt.forgetSessionChanges?.(room.sessions?.[member])
      for (const segment of room.segments?.[member] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
      noteCleanups.push(rt.dropGroupSession(room, member))
      rt.cancelMemberTasks?.(room, member, 'Member was removed from the group')
      rt.goalMemberRemoved?.(room, member)
    }
    const prevAdmin = room.admin ?? null
    room.members = members
    if (admin !== prevAdmin) changes.push(admin ? `made ${rt.botOf(admin).name} the admin` : 'removed the admin')
    room.admin = admin
    if (prevAdmin !== null && admin === null) rt.goalAdminCleared?.(room, 'no admin is assigned')
    if (patch.mode !== undefined && patch.mode !== room.mode) {
      room.mode = patch.mode
      changes.push(patch.mode === 'admin' ? 'plain messages now go to the admin first' : 'every member now replies in turn')
    }
    if (notice !== undefined && notice !== (room.notice ?? '')) {
      room.notice = notice
      changes.push(notice ? 'updated the notice' : 'cleared the notice')
    }
    if (avatar !== undefined && avatar?.image !== room.avatar?.image) {
      if (avatar === null) delete room.avatar
      else room.avatar = avatar
      changes.push(avatar === null ? 'removed the avatar' : 'updated the avatar')
    }
    // Members' group conversations move on to the folder at their next turn there;
    // the group's own Session moves the same way, now when it is idle.
    if (moving && workDir !== room.workDir) {
      delete room.folderNotice
      if (workDir === undefined) delete room.workDir
      else room.workDir = workDir
      // A member's own pick for this group gives way to the group's folder, and a
      // cleared one does not bring it back.
      delete room.memberDirs
      changes.push(workDir ? `every member now works in ${workDir} here` : 'every member works in its own folder again')
      void rt.followFolder({ roomId: room.id })
    }
    if (extraDirs !== undefined && extraDirs.join('\n') !== (room.extraDirs ?? []).join('\n')) {
      if (extraDirs.length === 0) delete room.extraDirs
      else room.extraDirs = extraDirs
      changes.push(extraDirs.length > 0 ? `every member also works in ${extraDirs.join(', ')} here` : 'removed the extra folders')
    }
    const before = room.name
    if (name !== undefined) {
      if (name !== '') {
        room.named = true
        room.name = name
      } else {
        delete room.named
      }
    }
    if (!room.named) room.name = autoRoomName(room.members)
    const title = room.name !== before ? room.name : undefined
    let sectionChange
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      if ((nextSecId ?? undefined) !== room.sectionId) {
        if (nextSecId === null || nextSecId === undefined) {
          delete room.sectionId
          sectionChange = 'removed it from its sidebar section'
        } else {
          room.sectionId = nextSecId
          const secName = (state.sections ?? []).find(sec => sec.id === nextSecId)?.name ?? nextSecId
          sectionChange = `moved it to section "${secName}"`
        }
        if (room.pinned === true) placePinnedInSection(room, room.sectionId ?? null)
      }
    }
    // The preset is written before its first await; the members' Sessions follow it.
    const settingPermission = permission === undefined ? undefined : rt.setRoomPermission(room, permission)
    const [changedPermission] = await Promise.all([settingPermission, rt.save()])
    if (changedPermission) {
      changes.push(permission ? `every member now works with the ${permission} permissions here` : 'every member uses its own permissions again')
    }
    if (title !== undefined) {
      changes.push(`renamed it "${title}"`)
      await retitleRoom(room)
    }
    if (sectionChange !== undefined) changes.push(sectionChange)
    if (coordStopPromise !== undefined) await coordStopPromise.catch(() => {})
    if (noteCleanups.length > 0) await Promise.allSettled(noteCleanups)
    for (const member of removed) {
      await rt.stopMemberRoomTasks?.(room.id, member, 'removed from group')
        .catch(error => rt.warn('ds-bot: stopping group tasks for removed member %s in %s failed: %s', member, room.name, error))
      await rt.reconcileStoppedRoomTask?.(room.id, member)
        .catch(error => rt.warn('ds-bot: reconciling group batch for removed member %s in %s failed: %s', member, room.name, error))
    }
    if (added.length > 0 || removed.length > 0) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
    return { room, changes }
  }

  async function deleteRoom(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    if (deletingRooms.has(room.id)) throw new Error('Unknown group chat')
    deletingRooms.add(room.id)
    try {
      rt.syncScopedTools?.()
      return await deleteRoomInner(room)
    } finally {
      deletingRooms.delete(room.id)
      if (rt.roomOf(room.id) !== undefined) rt.syncScopedTools?.()
    }
  }

  // Tracks Session ids discovered for a room across failed/retried `deleteRoom` attempts
  // (e.g. a historical member segment removed from `room.segments` by a concurrent
  // `deleteBot` while the first `deleteRoom` failed on an archive EIO). Cleared only
  // once `deleteRoom` durably commits and finishes archiving every Session.
  const pendingDeleteRoomSessions = new Map()
  const rememberDeleteRoomSessions = (roomId, sids) => {
    let remembered = pendingDeleteRoomSessions.get(roomId)
    if (remembered === undefined) {
      remembered = new Set()
      pendingDeleteRoomSessions.set(roomId, remembered)
    }
    for (const sid of sids) {
      if (typeof sid === 'string' && sid !== '') remembered.add(sid)
    }
    return remembered
  }

  async function deleteRoomInner(room) {
    // Fence the deletion with the current team write lease up front: a read-only host
    // or one that lost the state lock must fail before archiving any Session or
    // touching durable state.
    let writeLease
    if (rt.hasLoaded?.() === true && typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function') {
      writeLease = rt.teamWriteLease()
      rt.assertTeamWriteLease(writeLease)
    }
    // Snapshot every Session the room currently names synchronously BEFORE the first
    // `await`, and persist it in `pendingDeleteRoomSessions` across retries: a concurrent
    // `deleteBot` can run `dropGroupSession(room, botId)` while `forgetRoomReports`
    // awaits and strip `room.segments[botId]`; if the first `deleteRoom` then hits an
    // archive EIO, the retry still knows about and archives every historical segment.
    const collectCurrentRoomSessionIds = () => [
      rt.sessionOfRoom(room),
      ...(room.parts ?? []).map(segment => segment?.sessionId),
      ...Object.values(room.sessions ?? {}),
      ...Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId),
      ...(Array.isArray(room.pendingArchiveSessions) ? room.pendingArchiveSessions : []),
    ].filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
    const rememberedSids = rememberDeleteRoomSessions(room.id, collectCurrentRoomSessionIds())
    const collectRoomSessionIds = () => {
      for (const sid of collectCurrentRoomSessionIds()) rememberedSids.add(sid)
      return new Set(rememberedSids)
    }
    // Settle pending roomReports with their rich deletion notice BEFORE sweeping remaining
    // coordination works so `forgetRoomReports` still finds every open report.
    await rt.forgetRoomReports?.(room).catch(error => rt.warn('ds-bot: settling reports of deleted group %s failed: %s', room.name, error))
    // Atomically stop all coordination works/calls/waits tied to this group and notify upstream.
    await stopCoordWorks({ roomId: room.id, reason: `Group "${room.name}" was deleted before it finished.`, by: 'roster:deleteRoom' })
    await rt.stopRoomTasks?.(room.id, 'group deleted')
      .catch(error => rt.warn('ds-bot: stopping tasks of deleted group %s failed: %s', room.name, error))
    // Archive every Session of the group BEFORE anything is deleted from the state,
    // looping to a fixed point: a concurrent part switch or segment move publishes new
    // Sessions onto the room record while an archive awaits, and a snapshot taken once
    // would commit the deletion without ever archiving them. Archiving with
    // stopActivity drops the armed scheduled tasks a part move can leave on an old
    // Session; doing it only after the room record is gone (or worse, swallowing its
    // failure) orphans those tasks forever: they keep firing into a group nothing can
    // delete anymore, because a retried deleteRoom would report the group unknown. A
    // Session already gone from DSH resolves as archived (the delete stays idempotent);
    // every other failure rejects the deletion here, while the room record is still
    // whole — and its memory still live — so the caller can retry safely. The loop
    // converges: every pass either archives at least one new Session or ends it.
    const archiveIds = new Set()
    const sessionStateMaps = () => [
      state.switching,
      state.questions,
      state.views,
      state.resolvedViews,
      state.closedCards,
      state.closedCardSeqs,
      state.exchangeTurns,
    ].filter(Boolean)
    let committedSids = new Set()
    const removeRoomFromState = (sids = committedSids) => {
      // The canonical id keys the room everywhere: `roomOf` also resolves the group's
      // current Session id, so the raw argument can be a Session id whose `delete` and
      // ledger drop would silently miss the room.
      delete state.rooms[room.id]
      for (const bot of Object.values(state.bots)) {
        if (bot.blocked?.roomId === room.id) delete bot.blocked
      }
      for (const map of sessionStateMaps()) {
        for (const sid of sids) delete map[sid]
      }
    }
    const stageDelete = (currentSids) => {
      committedSids = currentSids
      const savedRoom = Object.hasOwn(state.rooms, room.id) ? state.rooms[room.id] : undefined
      const savedBlocks = Object.values(state.bots).filter(bot => bot.blocked?.roomId === room.id).map(bot => [bot, bot.blocked])
      const savedEntries = []
      for (const map of sessionStateMaps()) {
        for (const sid of committedSids) {
          if (Object.hasOwn(map, sid)) savedEntries.push([map, sid, map[sid]])
        }
      }
      const savedRequests = []
      const now = Date.now()
      for (const requests of Object.values(state.secretRequests ?? {})) {
        if (!Array.isArray(requests)) continue
        for (const request of requests) {
          if (request?.roomId !== room.id || !committedSids.has(request.sessionId)
            || (request.status !== 'pending' && request.answerPending !== true)) continue
          savedRequests.push([
            request,
            request.status,
            request.settledAt,
            Object.hasOwn(request, 'answerPending'),
            request.answerPending,
          ])
          request.status = 'canceled'
          request.settledAt = now
          delete request.answerPending
        }
      }
      removeRoomFromState(committedSids)
      return () => {
        if (savedRoom !== undefined) state.rooms[room.id] = savedRoom
        for (const [bot, blocked] of savedBlocks) {
          if (bot.blocked === undefined) bot.blocked = blocked
        }
        for (const [map, sid, value] of savedEntries) map[sid] = value
        for (const [request, status, settledAt, hadAnswerPending, answerPending] of savedRequests) {
          request.status = status
          if (settledAt === undefined) delete request.settledAt
          else request.settledAt = settledAt
          if (hadAnswerPending) request.answerPending = answerPending
          else delete request.answerPending
        }
      }
    }
    const retryStageError = Object.assign(new Error('New room session appeared before deletion commit'), { retryStage: true })
    let committed = false
    // Combined fixed-point archive + transactional state commit loop:
    // 1. Archive every Session currently named by `room` (rejecting on any archive I/O
    //    error while the room is still intact in memory and on disk).
    // 2. Enter `store.js`'s serialized `writing` queue under `lease: writeLease`. Right
    //    inside `stage` — synchronously at the head of `writing`, AFTER any earlier
    //    queued part-switch commit and BEFORE any disk write — re-verify that every
    //    Session on `room` is already in `archiveIds`. If a concurrent part switch
    //    published a fresh Session while we awaited `writing`, abort the write before
    //    touching disk and loop back to archive the new Session first.
    for (;;) {
      let archiveFailure
      for (;;) {
        const pending = [...collectRoomSessionIds()].filter(sessionId => !archiveIds.has(sessionId))
        if (pending.length === 0) break
        for (const sid of pending) {
          if (writeLease !== undefined) rt.assertTeamWriteLease(writeLease)
          archiveIds.add(sid)
          try {
            await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true })
          } catch (error) {
            if (error?.name === 'WorkspaceUnknownSessionError') continue
            archiveFailure ??= error
          }
        }
      }
      if (archiveFailure !== undefined) throw archiveFailure
      if (writeLease !== undefined) rt.assertTeamWriteLease(writeLease)
      committedSids = collectRoomSessionIds()
      try {
        const assertNoUnarchivedRoomSessions = () => {
          const currentSids = collectRoomSessionIds()
          for (const sid of currentSids) {
            if (!archiveIds.has(sid)) throw retryStageError
          }
          return currentSids
        }
        await rt.save({
          required: true,
          lease: writeLease,
          beforeCommit: assertNoUnarchivedRoomSessions,
          stage: () => stageDelete(assertNoUnarchivedRoomSessions()),
          commit: () => {
            committed = true
            removeRoomFromState(committedSids)
          },
        })
        break
      } catch (error) {
        if (error === retryStageError) continue
        throw error
      }
    }
    if (!committed) removeRoomFromState(committedSids)

    // The room removal is now durable on disk and committed in memory. Capture what
    // `archiveGroupMemory` needs before `dropGroupSession` empties `room.sessions` and
    // `room.segments`, then tear down runtime state and archive live group memory.
    const allSessionIds = new Set([...committedSids, ...collectRoomSessionIds()])
    const roomForMemory = {
      ...room,
      parts: [...(room.parts ?? [])],
      sessions: { ...room.sessions },
      segments: Object.fromEntries(Object.entries(room.segments ?? {}).map(([botId, segments]) => [botId, [...(segments ?? [])]])),
    }
    const memberSegments = Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId).filter(Boolean)
    const partIds = (room.parts ?? []).map(segment => segment?.sessionId).filter(Boolean)
    const roomSessions = new Set([rt.sessionOfRoom(room), ...partIds].filter(Boolean))
    const noteCleanups = []
    for (const botId of new Set([...Object.keys(room.sessions ?? {}), ...Object.keys(room.segments ?? {})])) {
      rt.forgetSessionChanges?.(room.sessions?.[botId])
      for (const segment of room.segments?.[botId] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
      noteCleanups.push(rt.dropGroupSession(room, botId))
    }
    if (partIds.length > 0) noteCleanups.push(rt.deleteSegmentNotes?.(partIds))
    const releaseRetains = [...roomSessions].map(sid => rt.retainLocalAgentSession?.(sid))
    try {
      for (const sid of roomSessions) {
        rt.forgetSessionParts?.(sid, { keepLocalAgentBinding: true })
        rt.forgetSessionTurn?.(sid)
        rt.forgetHeldSteps?.(sid)
        rt.forgetSessionModel?.(sid)
      }
      rt.roomInbox.delete(room.id)
      rt.dropGroupLines(room.id)
      for (const entry of [...roomDeleteHooks]) noteCleanups.push(Promise.resolve().then(() => entry.hook(room.id)))
      await Promise.allSettled(noteCleanups)
      await rt.purgeRemovedRoomTombstones?.().catch(error => rt.warn('ds-bot: could not purge room vault history: %s', error?.code ?? error?.name))
      await rt.archiveGroupMemory(roomForMemory)
      // Drain any `restoreCurrent()` batch that was already in flight before
      // `deleteRoom()` marked the room deleting, so an already-dispatched
      // `unarchiveSession` on a serial registry finishes BEFORE our final re-archive.
      await rt.waitForRestore?.()
      // While the pre-delete archives above awaited, a concurrent save() may have run
      // restoreCurrent() and un-archived one of these Sessions — the room record was
      // still in the state, so it looked current. With the record gone and any prior
      // restore batch drained, this idempotent pass finishes what the race undid.
      for (const sid of allSessionIds) {
        await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true }).catch((error) => {
          if (error?.name !== 'WorkspaceUnknownSessionError') {
            rt.warn('ds-bot: group chat %s Session %s not re-archived: %s', room.name, sid, error)
          }
        })
      }
      for (const sid of new Set([...roomSessions, ...memberSegments])) {
        rt.releaseSession?.(sid, { reason: 'room-deleted' })
      }
      pendingDeleteRoomSessions.delete(room.id)
    } finally {
      for (const release of releaseRetains) release?.()
    }
  }

  // The shared to-do list of a group lives on the room, so every member reads the same
  // list and deleting the group deletes it with the rest of the room.
  async function addRoomTodo(id, text, by) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (clean === '') throw new Error('Write the to-do first.')
    if (clean.length > ROOM_TODO_TEXT_MAX) throw new Error(`Keep a to-do under ${ROOM_TODO_TEXT_MAX} characters.`)
    const todos = room.todos ??= []
    if (todos.length >= ROOM_TODO_MAX) throw new Error(`The shared to-do list is full (${ROOM_TODO_MAX}). Remove one or clear the completed items.`)
    const item = { id: randomUUID(), text: clean, done: false, createdAt: Date.now(), ...(by ? { createdBy: by } : {}) }
    todos.push(item)
    await rt.save()
    return item
  }

  // Without `done` the item flips; ticking twice is not an error, so two members can
  // act on the same row without a race.
  async function setRoomTodoDone(id, todoId, done, by) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const item = (room.todos ?? []).find(entry => entry.id === todoId)
    if (item === undefined) throw new Error('That to-do is no longer on the list.')
    const next = done === undefined ? item.done !== true : done === true
    if (item.done !== next) {
      item.done = next
      if (next) {
        item.doneAt = Date.now()
        if (by) item.doneBy = by
      } else {
        delete item.doneAt
        delete item.doneBy
      }
      await rt.save()
    }
    return item
  }

  async function removeRoomTodo(id, todoId) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const index = todos.findIndex(entry => entry.id === todoId)
    if (index === -1) throw new Error('That to-do is no longer on the list.')
    const [item] = todos.splice(index, 1)
    await rt.save()
    return item
  }

  // Open rows stay. A full list is unblocked by dropping the completed ones, or by
  // removing a single row, and nothing is discarded on its own.
  async function clearDoneRoomTodos(id) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const removed = []
    let index = 0
    while (index < todos.length) {
      if (todos[index].done === true) removed.push(todos.splice(index, 1)[0])
      else index += 1
    }
    if (removed.length > 0) await rt.save()
    return removed
  }

  // The first Main Bot is the sidebar tile. `replace` gives a Main Bot's place to
  // another Bot in one step, so the team never has none; `primary` moves a Bot to the
  // front and keeps the others.
  async function setMain(id, main, { primary = false, replace } = {}) {
    return withBotLock(id, async () => {
      const bot = liveBot(id)
      if (bot === undefined) throw new Error('Unknown Bot')
      const others = state.mainBotIds.filter(other => other !== id)
      let next
      if (!main) {
        if (!rt.isMain(id)) return
        if (others.length === 0) throw new Error('The team needs at least one Main Bot')
        next = others
      } else if (replace !== undefined && replace !== id) {
        const at = others.indexOf(replace)
        if (at === -1) throw new Error('Only a Main Bot can be replaced')
        next = others.with(at, id)
      } else if (primary) {
        next = [id, ...others]
      } else {
        next = rt.isMain(id) ? state.mainBotIds : [...others, id]
      }
      const prevMainBotIds = [...state.mainBotIds]
      const prevHidden = Object.hasOwn(bot, 'hidden') ? { present: true, value: bot.hidden } : { present: false }
      const prevExternalAccess = Object.hasOwn(bot, 'externalAccess') ? { present: true, value: bot.externalAccess } : { present: false }
      const prevSectionId = Object.hasOwn(bot, 'sectionId') ? { present: true, value: bot.sectionId } : { present: false }
      const prevPinOrder = Object.hasOwn(bot, 'pinOrder') ? { present: true, value: bot.pinOrder } : { present: false }
      const demotedKickoffs = []
      // The sidebar shows every Main Bot, so a hidden Bot would vanish again once demoted.
      if (main) {
        delete bot.hidden
        // Close external participation gate FIRST inside the Bot lock before enumerating trees.
        bot.externalAccess = false
      }
      // A held setup greeting says "you are the Main Bot"; it must not go out after demotion.
      for (const other of state.mainBotIds.filter(other => !next.includes(other))) {
        const otherBot = rt.botOf(other)
        if (otherBot?.kickoff?.main) {
          demotedKickoffs.push([otherBot, otherBot.kickoff])
          delete otherBot.kickoff
        }
      }
      state.mainBotIds = next
      if (next[0] && state.bots[next[0]]) {
        delete state.bots[next[0]].sectionId
        delete state.bots[next[0]].pinOrder
      }
      try {
        await rt.save()
      } catch (error) {
        if (JSON.stringify(state.mainBotIds) === JSON.stringify(next)) state.mainBotIds = prevMainBotIds
        if (liveBot(id) === bot) {
          if (main && bot.externalAccess === false) {
            if (prevExternalAccess.present) bot.externalAccess = prevExternalAccess.value
            else delete bot.externalAccess
          }
          if (main && !Object.hasOwn(bot, 'hidden') && prevHidden.present) bot.hidden = prevHidden.value
          if (next[0] === id) {
            if (!Object.hasOwn(bot, 'sectionId') && prevSectionId.present) bot.sectionId = prevSectionId.value
            if (!Object.hasOwn(bot, 'pinOrder') && prevPinOrder.present) bot.pinOrder = prevPinOrder.value
          }
        }
        for (const [otherBot, kickoff] of demotedKickoffs) {
          if (otherBot.kickoff === undefined) otherBot.kickoff = kickoff
        }
        throw error
      }
      if (main) {
        await cancelExternalWorksForBot(id, {
          rootsOnly: false,
          reason: `${bot.name} was promoted to Main Bot and cannot participate in external runs.`,
        })
      }
    })
  }

  async function deleteBot(id) {
    return withBotLock(id, async () => {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (rt.isMain(id)) throw new Error('A Main Bot cannot be deleted; remove its Main Bot role first')
    deleting.add(id)
    bot.externalAccess = false
    try {
      sentKickoffs.delete(id)
      // Close external participation gate FIRST inside the Bot lock, then cancel all participating external works.
      await cancelExternalWorksForBot(id, {
        rootsOnly: false,
        reason: `${bot.name} was deleted from the team before it could finish.`,
      })
      for (const entry of [...botDeleteHooks]) await entry.hook(id)
      // Atomically stop all coordination works/calls/waits for this Bot and notify upstream
      // BEFORE releasing turns, dropping state, or archiving Sessions.
      await stopCoordWorks({ botId: id, reason: `${bot.name} was deleted from the team before it could finish.`, by: 'roster:deleteBot', deletingBotId: id })
      rt.forgetBotTasks?.(bot)
      rt.forgetBotPermissions?.(id)
      // Before the Bot and its group Sessions leave the state, which the archive reads.
      const archived = rt.archiveBotMemory(id)
      const current = rt.chatOf(id)
      const extEntries = state.externalSessions && typeof state.externalSessions === 'object' && !Array.isArray(state.externalSessions)
        ? Object.entries(state.externalSessions).filter(([, rec]) => rec && rec.botId === id)
        : []
      const extParts = []
      for (const [, rec] of extEntries) {
        if (typeof rec.sessionId === 'string' && rec.sessionId !== '') extParts.push(rec.sessionId)
        for (const segment of Array.isArray(rec.segments) ? rec.segments : []) {
          if (typeof segment?.sessionId === 'string' && segment.sessionId !== '') extParts.push(segment.sessionId)
        }
      }
      // Questions and exchange turns are kept per Session, so every part of the chat is cleared.
      const parts = new Set([id, current, ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot), ...extParts])
      await rt.releaseBot(id, [...parts, ...rt.groupSessionsOf(id)])
      const releaseRetains = [...parts].map(part => rt.retainLocalAgentSession?.(part))
      try {
        delete state.bots[id]
        for (const [threadId] of extEntries) delete state.externalSessions[threadId]
        for (const extSid of extParts) {
          rt.externalOwners?.delete?.(extSid)
          rt.externalPastOwners?.delete?.(extSid)
        }
        rt.forgetBotRequests?.(id)
        rt.dropBotLedgers?.(id)
        const noteCleanups = [rt.deleteSegmentNotes?.([...parts])]
        // The shared capability list is the user's and keeps its items; only a
        // still-unapproved local MCP this Bot alone asked for leaves with it.
        const orphanCleanup = rt.dropOrphanCapabilities?.(bot)
        if (orphanCleanup !== undefined) noteCleanups.push(orphanCleanup)
        for (const part of parts) {
          delete state.questions[part]
          if (state.views !== undefined) delete state.views[part]
          if (state.resolvedViews !== undefined) delete state.resolvedViews[part]
          if (state.closedCards !== undefined) delete state.closedCards[part]
          if (state.closedCardSeqs !== undefined) delete state.closedCardSeqs[part]
          delete state.exchangeTurns[part]
          delete state.switching[part]
          rt.forgetSessionChanges?.(part)
          rt.forgetSessionParts?.(part, { keepLocalAgentBinding: true })
          rt.forgetSessionTurn?.(part)
          rt.forgetHeldSteps?.(part)
          rt.forgetSessionModel?.(part)
        }
        const touched = []
        for (const room of Object.values(state.rooms)) {
          const rememberIfDeleting = () => {
            if (!deletingRooms.has(room.id)) return
            const droppedSids = [
              room.sessions?.[id],
              ...(room.segments?.[id] ?? []).map(segment => segment?.sessionId),
            ].filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
            if (droppedSids.length === 0) return
            rememberDeleteRoomSessions(room.id, droppedSids)
            // Persist alongside `deleteBot`'s state.json commit so even a host restart
            // before `deleteRoom` retries still archives every stripped member segment.
            room.pendingArchiveSessions = [...new Set([
              ...(Array.isArray(room.pendingArchiveSessions) ? room.pendingArchiveSessions : []),
              ...droppedSids,
            ])]
          }
          if (!room.members.includes(id)) {
            if (room.sessions?.[id] !== undefined || room.segments?.[id] !== undefined) {
              rememberIfDeleting()
              noteCleanups.push(rt.dropGroupSession(room, id))
            }
            continue
          }
          const wasAdmin = room.admin === id
          room.members = room.members.filter(member => member !== id)
          if (wasAdmin) {
            room.admin = null
            rt.goalAdminCleared?.(room, 'the admin was deleted')
          }
          rt.goalMemberRemoved?.(room, id)
          rt.cancelMemberTasks?.(room, id, 'Bot was deleted')
          rt.forgetSessionChanges?.(room.sessions?.[id])
          for (const segment of room.segments?.[id] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
          rememberIfDeleting()
          noteCleanups.push(rt.dropGroupSession(room, id))
          touched.push(room)
        }
        await Promise.allSettled(noteCleanups)
        await rt.forgetBotRoomReports?.(id, touched)
          .catch(error => rt.warn('ds-bot: cleaning group reports for deleted Bot %s failed: %s', bot.name, error))
        await followMemberNames(touched)
        await rt.forgetBotSecrets(id)
        await archived
        const failed = await saveForDelete()
        for (const room of touched) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
        // Same as deleteRoom: stopActivity removes the Session's armed scheduled tasks.
        // Past parts are archived too: a part move can leave tasks on the old Session,
        // which otherwise stays armed and invisible. Already-archived ids are a no-op.
        for (const part of parts) {
          await ctx.workspaceRegistry.archiveSession(part, { stopActivity: true })
            .catch(error => rt.warn('ds-bot: Bot %s not archived: %s', bot.name, error))
          rt.releaseSession?.(part, { reason: 'bot-deleted' })
        }
        if (failed !== undefined) throw failed
      } finally {
        for (const release of releaseRetains) release?.()
      }
    } finally {
      deleting.delete(id)
    }
    })
  }

  // A deletion whose save fails stays in memory, and the next save writes it, so its
  // Sessions are stopped anyway: left armed, their scheduled tasks would keep running
  // with nothing in the team to show or delete them. Only a host that lost the team
  // to another dsh keeps them, since the other host's copy still has them.
  async function saveForDelete() {
    try {
      await rt.save({ required: true })
      return undefined
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || rt.readOnly() !== undefined) throw error
      return error
    }
  }

  async function bootstrap() {
    await rt.load()
    void rt.syncModels()
    if (state.mainBotIds.some(id => rt.botOf(id))) return
    // Only the team's first Main Bot is stored as DK Pebble; other Bots get a
    // look from their id, and a Bot made Main Bot later keeps its own.
    bootstrapping ??= createBot({ name: defaults.mainName, role: defaults.mainRole, main: true, color: 'deepseek', avatar: { shape: 'dk-pebble' }, pickModel: true })
      .finally(() => { bootstrapping = null })
    await bootstrapping
  }

  Object.assign(rt, {
    agentPresetCatalog,
    // Reverse install order (side before BTW) matches the old delete wrappers.
    onBotDelete: (hook) => {
      const entry = { hook }
      botDeleteHooks.unshift(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = botDeleteHooks.indexOf(entry)
        if (idx >= 0) botDeleteHooks.splice(idx, 1)
      }
    },
    onRoomDelete: (hook) => {
      const entry = { hook }
      roomDeleteHooks.unshift(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = roomDeleteHooks.indexOf(entry)
        if (idx >= 0) roomDeleteHooks.splice(idx, 1)
      }
    },
    ensureWorkspace, keepTeamFolder, createSession, createBot, duplicateBot, updateBot, updateBotUnlocked, withBotLock, setFlags,
    agentPresetRows, agentPresetFits: presetFits, botPresetOf, resolveOwnedPreset,
    saveSection, reorderSections, reorderPinned, deleteSection,
    roomBusy, autoRoomName, retitleRoom, createRoom, updateRoom, deleteRoom, deletingBots: deleting, deletingRooms,
    addRoomTodo, setRoomTodoDone, removeRoomTodo, clearDoneRoomTodos,
    setMain, deleteBot, bootstrap, releaseKickoff, greetingOut, holdKickoffAgain, clearSentKickoff, userWrote, userAnswered,
  })
}
