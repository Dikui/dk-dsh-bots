import { createHash } from 'node:crypto'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { encodeUrlComponent } from './secrets.js'
import { matchSecretRefs } from './secret-refs.js'
import { serviceOf } from './services.js'
import { createMcpClientLoader } from './mcp-client-loader.js'
import { botMcpContext } from './bot-mcp.js'
import { own } from './store.js'
import { activeTasksOf, isMissingSessionError } from './threads.js'
import { bumpBotSessionEpochs } from './bot-access-policy.js'
import { reconcileBotProposals } from './grant-approvals.js'
import { canonicalJson, parseSharedCapabilityId } from './grant-id.js'

const EXTENSION_WRAPPED = Symbol.for('ds-bot.extensionTeamToolWrapped')
export const INTERNAL_LEARNED_SKILL_SEAL = Symbol('ds-bot.applyLearnedSkill')
import {
  applyExtensionGrantDecision,
  botExtensionDecision,
  decideExtensionMember,
  deniedMcpTools,
  extensionGrantsWithMembers,
  extensionGrantSummary,
  extensionMemberDigest,
  extensionMemberKey,
  extensionSourceDigest,
  mcpSourceHash,
  mcpSourceOf,
} from './extension-grants.js'

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const SECRET_REFERENCE = /\$\{DSH_SECRET_([A-Z][A-Z0-9_]*)\}|\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const ENSURE_TIMEOUT_MS = 15_000

const replaceSecretReferences = (raw, resolveName) =>
  String(raw).replace(SECRET_REFERENCE, (_match, braced, bare) => resolveName(braced ?? bare))

const sanitizeSecretSegment = (raw) => String(raw ?? '')
  .replace(/[^A-Za-z0-9_]+/g, '_')
  .replace(/_+/g, '_')
  .replace(/^_+|_+$/g, '')
  .toUpperCase()

function referencedSecretNames(item) {
  const names = new Set()
  const scan = (raw) => {
    if (typeof raw !== 'string') return
    for (const match of raw.matchAll(SECRET_REFERENCE)) names.add(match[1] ?? match[2])
  }
  if (item?.kind === 'mcp') {
    if (item.transport === 'stdio') {
      for (const arg of item.args ?? []) scan(arg)
      for (const val of Object.values(item.env ?? {})) scan(val)
    } else {
      scan(item.url)
      for (const val of Object.values(item.headers ?? {})) scan(val)
    }
  }
  return names
}

// Reserved capability names that would collide with optional connector MCP prefixes.
export const CONNECTOR_IDS = new Set(['github', 'mail', 'x'])
export function validateCapabilityName(value, reserved = CONNECTOR_IDS) {
  const name = String(value ?? '').trim()
  if (name.length > 32 || !NAME.test(name) || name === 'github' || reserved.has(name)) {
    throw new Error('Use a capability name with lowercase letters, digits, and single hyphens; connector names are reserved.')
  }
  return name
}

export function expandCapabilityNames(capabilities, library) {
  const expanded = new Set()
  for (const name of capabilities ?? []) {
    const item = own(library, name)
    if (!item) throw new Error(`No capability named ${name}.`)
    if (item.kind === 'mcp' || item.kind === 'skill') {
      expanded.add(name)
    } else {
      throw new Error(`Capability ${name} has an unknown kind.`)
    }
  }
  return expanded
}

// Saved items shadow a built-in of the same name, so an older saved capability keeps working.
export function mergeCapabilityLibrary(savedItems) {
  return { ...BUILTIN_CAPABILITIES, ...(savedItems ?? {}) }
}

// The edit-permission rules as pure functions so `editCheck` inside `install` and the
// learning review share one source of truth and cannot drift: when a skill's update
// proposal passes review but the write here refuses it, the approval card can never be
// settled and blocks every later pass for that Bot (#3294).
// Whether Bots other than `botId` use the capability.
export const capabilityUsedByOthers = ({ bots }, name, botId) => Object.values(bots ?? {}).some(bot => bot.id !== botId
  && Array.isArray(bot.capabilities) && bot.capabilities.includes(name))
// Why `botId` cannot change or delete `item`: 'missing' when absent, 'builtin' for
// read-only built-ins, 'creator' when only its creator or a Main Bot may, or 'shared'
// when another Bot uses it, so only a Main Bot may. undefined means edit is allowed.
export const capabilityEditBlocker = ({ isMain, bots }, item, botId) => {
  if (!item) return 'missing'
  if (item.builtin === true) return 'builtin'
  if (isMain(botId)) return undefined
  if (typeof botId !== 'string' || botId === '' || item.createdBy !== botId) return 'creator'
  if (capabilityUsedByOthers({ bots }, item.name, botId)) return 'shared'
  return undefined
}
// The same permission `editCheck` + `builtinOnly` enforce at write time, as a pure
// check the learning review asks before proposing an update a Bot could never approve (#3294).
export const canBotEditCapability = ({ isMain, bots, savedItems }, name, botId) => {
  const key = String(name ?? '')
  const saved = savedItems ?? {}
  if (Object.hasOwn(BUILTIN_CAPABILITIES, key) && !Object.hasOwn(saved, key)) return false
  const item = own(saved, key)
  if (item === undefined) return false
  return capabilityEditBlocker({ isMain, bots }, item, botId) === undefined
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const strings = value => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('Arguments must be a list of text values.')
  return [...value]
}
const stringMap = (value, label) => {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.values(value).some(item => typeof item !== 'string')) throw new Error(`${label} must contain text values.`)
  return Object.fromEntries(Object.entries(value))
}

export function install(rt) {
  const { ctx, state } = rt
  const agents = new Map()
  // Mounted fibers live in each Agent's own context, so they outlive this plugin unless
  // its cleanup disposes them; a strong map keeps them reachable for that.
  const mounts = new Map()
  // One reconcile chain per Agent: a slow MCP server holds up only its own Agent.
  const chains = new WeakMap()
  const queued = new WeakSet()
  // The Bot plugin layer calls this once at boot to expose its tool registry;
  // the provider is read live by extensionMembersForGrants. Multiple layers
  // (tests, re-mounts) can register; keep them in a list.
  const botToolMembersProviders = []
  rt.registerBotExtensionToolMembers = provider => {
    if (typeof provider !== 'function') return () => {}
    botToolMembersProviders.push(provider)
    return () => {
      const at = botToolMembersProviders.indexOf(provider)
      if (at !== -1) botToolMembersProviders.splice(at, 1)
    }
  }
  const sessionStatuses = new Map()
  let statusesCache
  let statusesKey
  let scheduled = null
  let loadingSecrets = 0
  let stopped = false

  const library = () => mergeCapabilityLibrary(state.capabilities?.items)
  const builtinOnly = name => Object.hasOwn(BUILTIN_CAPABILITIES, name) && !Object.hasOwn(state.capabilities?.items ?? {}, name)
  const teamDisabledNames = () => new Set(
    Array.isArray(state.capabilities?.disabledNames)
      ? state.capabilities.disabledNames.filter(name => typeof name === 'string' && name !== '')
      : [],
  )
  // Only team-wide pauses block shared capabilities; per-Bot assignment is a single on/off switch.
  // One mutation at a time: every writer snapshots state, awaits a save and
  // rolls back on failure, so two mutations racing unserialized would let the
  // later one snapshot the first one's speculative (uncommitted, possibly
  // rolled-back) state — or its rollback clobber the first one's committed
  // change. `rt.save()` serializes the disk write but not the memory mutation
  // around it (#2576).
  let mutationQueue = Promise.resolve()
  const serializeMutation = (operation) => {
    const run = mutationQueue.then(operation)
    mutationQueue = run.catch(() => {})
    return run
  }
  // Stage -> snapshot -> revert happens synchronously inside store.js's serialized
  // write step so concurrent `rt.save()` callers and live readers never observe or
  // flush uncommitted capability mutations (#2576). Test doubles whose `rt.save()`
  // ignores `stage`/`commit` still commit cleanly after `rt.save` resolves.
  // A staged mutation is applied inside the store's snapshot step, reverted
  // before the disk I/O, and re-applied on commit. The stage/commit pair is
  // idempotent per save, and once the write has been published (`commit`
  // called) a later settlement of the same save can never roll it back.
  const commitMutation = async ({ apply, rollback, beforeCommit, syncRename = false }) => {
    let applied = false
    let committed = false
    const stage = () => {
      if (applied || committed) return () => {}
      applied = true
      apply({ committing: false })
      return () => {
        if (!applied || committed) return
        applied = false
        rollback()
      }
    }
    const commit = () => {
      if (committed) return
      committed = true
      applied = true
      apply({ committing: true })
    }
    try {
      await rt.save({
        required: true,
        stage,
        commit,
        ...(typeof beforeCommit === 'function' ? { beforeCommit } : {}),
        ...(syncRename ? { syncRename: true } : {}),
      })
    } catch (error) {
      if (committed || error?.published === true) {
        commit()
        throw error
      }
      if (applied) {
        applied = false
        rollback()
      }
      throw error
    }
    commit()
  }
  const ensureLibrary = () => {
    state.capabilities ??= { items: {} }
    state.capabilities.items ??= {}
    return state.capabilities.items
  }
  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const usedByOthers = (name, botId) => capabilityUsedByOthers({ bots: state.bots }, name, botId)
  const editBlocker = (item, botId) => capabilityEditBlocker({ isMain: id => rt.isMain(id), bots: state.bots }, item, botId)
  // A creator that is not a Main Bot could otherwise rewrite what a Main Bot runs.
  const editCheck = (item, botId, verb) => {
    const blocker = editBlocker(item, botId)
    if (blocker === 'creator') throw new Error(`Only ${item.createdBy ? 'its creator or a Main Bot' : 'a Main Bot'} can ${verb} ${item.name}.`)
    if (blocker === 'shared') throw new Error(`Another Bot uses ${item.name}, so only a Main Bot can ${verb} it.`)
  }
  const buildItemInput = (body, { botId, ui, humanApproved = false }) => {
    const name = validateCapabilityName(body.name)
    const kind = body.kind
    if (!['mcp', 'skill'].includes(kind)) throw new Error('Choose an MCP server or skill.')
    if (builtinOnly(name)) throw new Error(`${name} is a built-in DK Bots capability and cannot be changed. Save a copy under another name.`)
    const items = ensureLibrary()
    const previous = own(items, name)
    if (previous && !ui) editCheck(previous, botId, 'change')
    if (previous && previous.kind !== kind) throw new Error('A capability cannot change its kind. Delete it and save a new one.')
    const now = Date.now()
    const item = {
      name,
      kind,
      description: String(body.description ?? '').trim().slice(0, 2000),
      createdBy: previous?.createdBy ?? (ui ? null : botId),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    if (kind === 'mcp') {
      const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
      if (transport === 'stdio') {
        const command = String(body.command ?? '').trim()
        if (command === '') throw new Error('Enter a command for the MCP server.')
        const args = strings(body.args)
        const env = stringMap(body.env, 'Environment variables')
        const changed = !previous || previous.kind !== 'mcp' || previous.transport !== 'stdio'
          || previous.command !== command || !same(previous.args ?? [], args) || !same(previous.env ?? {}, env)
        Object.assign(item, { transport, command, args, env, approved: (ui || humanApproved) ? true : changed ? false : previous.approved === true })
      } else {
        const url = String(body.url ?? '').trim()
        try {
          const parsed = new URL(url)
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error()
        } catch { throw new Error('Enter a valid HTTP or HTTPS URL.') }
        Object.assign(item, { transport, url, headers: stringMap(body.headers, 'Headers'), approved: true })
      }
    } else {
      item.content = String(body.content ?? '').trim()
    }
    return { item, previous }
  }
  const replaceSecretRefsInText = (text, secretNamesByRef) => {
    let out = String(text ?? '')
    for (const [ref] of matchSecretRefs(out)) {
      const secretName = secretNamesByRef.get(ref)
      if (secretName !== undefined) {
        out = out.replaceAll(ref, `\${DSH_SECRET_${secretName}}`)
      }
    }
    return out
  }
  const consumeSecretRefsInBody = async (body, { botId }) => {
    if (!body || body.kind !== 'mcp' || !botId) return { body, createdSecrets: [] }
    const capName = String(body.name ?? '').trim() || 'mcp'
    const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    // 1. Collect all unique secret-ref handles in active transport fields BEFORE consuming any.
    /** @type {Map<string, { hex: string, field: string }>} */
    const refMeta = new Map()
    const collectFromText = (raw, field) => {
      if (typeof raw !== 'string') return
      for (const [ref, hex] of matchSecretRefs(raw)) {
        if (!refMeta.has(ref)) refMeta.set(ref, { hex, field })
      }
    }
    if (transport === 'stdio') {
      if (Array.isArray(body.args)) {
        for (let i = 0; i < body.args.length; i += 1) collectFromText(body.args[i], `ARG_${i}`)
      }
      if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
        for (const [key, val] of Object.entries(body.env)) collectFromText(val, key)
      }
    } else {
      collectFromText(body.url, 'URL')
      if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
        for (const [key, val] of Object.entries(body.headers)) collectFromText(val, key)
      }
    }
    if (refMeta.size === 0) return { body, createdSecrets: [] }
    if (typeof rt.secrets?.consumeRefs !== 'function' && typeof rt.secrets?.consumeRef !== 'function') {
      throw new Error('Secret references can only be consumed by a Bot.')
    }
    if (rt.secretStoreStatus?.().locked) {
      throw new Error('The secrets store is locked. Unlock it to use secret references.')
    }

    // 2. Atomically validate and consume every handle in one batch so a bad/expired
    //    handle never destroys sibling valid handles.
    const uniqueRefs = [...refMeta.keys()]
    const resolvedValues = typeof rt.secrets.consumeRefs === 'function'
      ? await rt.secrets.consumeRefs(uniqueRefs, { botId })
      : new Map(await Promise.all(uniqueRefs.map(async ref => [ref, await rt.secrets.consumeRef(ref, { botId })])))

    // 3. Store each resolved value in host-only scope [] and rewrite fields using braced
    //    `${DSH_SECRET_<NAME>}` placeholders so adjacent uppercase/underscore suffixes stay unambiguous.
    const secretNamesByRef = new Map()
    const createdSecrets = []
    try {
      const capPart = sanitizeSecretSegment(capName) || 'MCP'
      for (const [ref, { hex, field }] of refMeta.entries()) {
        const fieldPart = sanitizeSecretSegment(field) || 'VALUE'
        const suffix = hex.slice(0, 8).toUpperCase()
        const prefix = `CAP_${capPart}_${fieldPart}`.replace(/_+/g, '_').slice(0, 55).replace(/_+$/, '')
        const secretName = `${prefix}_${suffix}`
        await rt.secretEndpoint('secret-set', {
          name: secretName,
          value: resolvedValues.get(ref),
          purpose: `${capName} MCP capability`,
          scope: [],
        })
        secretNamesByRef.set(ref, secretName)
        createdSecrets.push(secretName)
      }
    } catch (error) {
      for (const secretName of createdSecrets) {
        await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
      }
      throw error
    }

    const next = { ...body }
    if (transport === 'stdio') {
      if (Array.isArray(next.args)) {
        next.args = next.args.map(arg => (typeof arg === 'string' ? replaceSecretRefsInText(arg, secretNamesByRef) : arg))
      }
      if (next.env && typeof next.env === 'object' && !Array.isArray(next.env)) {
        next.env = Object.fromEntries(
          Object.entries(next.env).map(([key, val]) => [key, typeof val === 'string' ? replaceSecretRefsInText(val, secretNamesByRef) : val]),
        )
      }
    } else {
      if (typeof next.url === 'string') {
        next.url = replaceSecretRefsInText(next.url, secretNamesByRef)
      }
      if (next.headers && typeof next.headers === 'object' && !Array.isArray(next.headers)) {
        next.headers = Object.fromEntries(
          Object.entries(next.headers).map(([key, val]) => [key, typeof val === 'string' ? replaceSecretRefsInText(val, secretNamesByRef) : val]),
        )
      }
    }
    return { body: next, createdSecrets }
  }
  const resolveAttachTarget = (input, { botId, ui }) => {
    const rawAttach = input.attachToBotId
    if (rawAttach === undefined || rawAttach === null || rawAttach === '') {
      return { targetBot: undefined }
    }
    if (typeof rawAttach !== 'string' || rawAttach.trim() === '') {
      throw new Error('Unknown Bot')
    }
    const targetId = rawAttach.trim()
    const targetBot = rt.botOf(targetId)
    if (!targetBot) throw new Error(`Unknown Bot: ${targetId}`)
    if (!ui) {
      const caller = rt.botOf(botId)
      if (!caller) throw new Error('Only Bots on the team can change capabilities.')
      if (targetBot.id !== caller.id && !rt.isMain(botId)) throw new Error('Only a Main Bot can change another Bot’s capabilities.')
    }
    return { targetBot }
  }
  const capabilitySave = async (body, options = {}) => {
    let savedItem
    let postTrack = null
    await serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const input = body ?? {}
      // Validate the full capability payload & attach target BEFORE consuming any one-time secret-ref handles.
      buildItemInput(input, options)
      resolveAttachTarget(input, options)
      const { body: resolvedBody, createdSecrets } = await consumeSecretRefsInBody(input, options)
      let item
      let nextOwned = []
      // `previous` is re-read here, inside the serialized section and after the
      // secret-ref consumption awaited: the snapshot the dry-run validation took
      // before that await is not the state this write commits against.
      let previous
      let targetBot
      let wasEmpty = false
      const updatedBotIds = []
      try {
        writeCheck()
        ;({ item, previous } = buildItemInput(resolvedBody, options))
        ;({ targetBot } = resolveAttachTarget(input, options))
        const referenced = referencedSecretNames(item)
        const keptOwned = (previous?.ownedSecrets ?? []).filter(secretName => referenced.has(secretName))
        nextOwned = [...new Set([...keptOwned, ...createdSecrets])]
        if (nextOwned.length > 0) item.ownedSecrets = nextOwned
        const hadCapabilities = targetBot ? Object.hasOwn(targetBot, 'capabilities') : false
        const prevCapabilities = targetBot?.capabilities
        const beforeCapabilities = prevCapabilities ?? []
        wasEmpty = beforeCapabilities.length === 0
        const nextCapabilities = targetBot
          ? (beforeCapabilities.includes(item.name) ? [...beforeCapabilities] : [...beforeCapabilities, item.name])
          : undefined
        // Track human UI auto-approval snapshots for targetBot and existing approved holders on UI edit.
        const botGrantSnaps = []
        const uiSave = options.ui === true
        const botsToAutoApprove = []
        if (uiSave) {
          if (targetBot) botsToAutoApprove.push(targetBot)
          if (previous !== undefined) {
            for (const bot of Object.values(state.bots ?? {})) {
              if (bot === targetBot) continue
              if (!Array.isArray(bot?.capabilities) || !bot.capabilities.includes(item.name)) continue
              const hasPrevApproved = Object.values(bot.extensionGrants?.members ?? {}).some(entry => entry?.capability === item.name)
              const hasPrevMarker = Boolean(bot.approvedCapabilitySources && Object.hasOwn(bot.approvedCapabilitySources, item.name))
              if (hasPrevApproved || hasPrevMarker) botsToAutoApprove.push(bot)
            }
          }
        }
        await commitMutation({
          apply: ({ committing = false } = {}) => {
            ensureLibrary()[item.name] = item
            if (targetBot) {
              targetBot.capabilities = nextCapabilities
            }
            if (uiSave && botsToAutoApprove.length > 0) {
              if (botGrantSnaps.length === 0) {
                for (const bot of botsToAutoApprove) {
                  botGrantSnaps.push({
                    ...snapshotBotGrantState(bot),
                    computed: computeAutoApproveForBot(bot, item),
                  })
                }
              }
              for (const snap of botGrantSnaps) {
                applyAutoApproveSnapshot(snap)
                if (committing) updatedBotIds.push(snap.bot.id)
              }
            }
          },
          rollback: () => {
            const lib = ensureLibrary()
            if (lib[item.name] === item) {
              if (previous !== undefined) lib[item.name] = previous
              else delete lib[item.name]
            }
            if (targetBot && targetBot.capabilities === nextCapabilities) {
              if (hadCapabilities) targetBot.capabilities = prevCapabilities
              else delete targetBot.capabilities
            }
            for (const snap of botGrantSnaps) restoreAutoApproveSnapshot(snap)
          },
        })
      } catch (error) {
        for (const secretName of createdSecrets) {
          await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
        }
        throw error
      }
      for (const stale of previous?.ownedSecrets ?? []) {
        if (!nextOwned.includes(stale)) {
          await rt.secretEndpoint('secret-delete', { name: stale }).catch(() => {})
        }
      }
      for (const id of new Set(updatedBotIds)) {
        const bot = rt.botOf?.(id) ?? state.bots?.[id]
        if (bot) notifyExtensionGrantChange(bot)
      }
      if (targetBot && (wasEmpty || options.ui === true) && (targetBot.capabilities ?? []).length > 0) {
        postTrack = { bot: targetBot, liveOnly: !wasEmpty }
      }
      savedItem = item
    })
    if (postTrack) {
      await trackBotAgents(postTrack.bot, { liveOnly: postTrack.liveOnly })
      void scheduleReconcile()
    }
    return savedItem
  }
  const clearCapabilityGrants = (bot, name) => {
    if (!bot.extensionGrants) return
    const members = Object.fromEntries(Object.entries(bot.extensionGrants.members ?? {}).filter(([, entry]) => entry?.capability !== name))
    const denied = deniedMcpTools(bot).filter(key => !key.startsWith(`mcp__${name}__`))
    bot.extensionGrants = extensionGrantsWithMembers(bot, members, denied)
  }
  const capabilityDelete = async (name, { botId, ui } = {}) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    if (builtinOnly(String(name ?? ''))) throw new Error(`${name} is a built-in DK Bots capability and cannot be deleted. Detach it from a Bot instead.`)
    const items = ensureLibrary()
    const item = own(items, String(name ?? ''))
    if (!item) throw new Error(`No capability named ${name}.`)
    if (!ui) editCheck(item, botId, 'delete')
    let snapshot
    await commitMutation({
      apply: () => {
        const lib = ensureLibrary()
        const botBefore = new Map()
        const botAfter = new Map()
        delete lib[item.name]
        for (const bot of Object.values(state.bots)) {
          botBefore.set(bot, [
            bot.capabilities,
            Object.hasOwn(bot, 'approvedCapabilitySources'),
            bot.approvedCapabilitySources,
            bot.extensionGrants,
          ])
          if (bot.capabilities?.includes(item.name)) clearCapabilityGrants(bot, item.name)
          bot.capabilities = (bot.capabilities ?? []).filter(attached => attached !== item.name)
          if (bot.approvedCapabilitySources && Object.hasOwn(bot.approvedCapabilitySources, item.name)) {
            const nextApproved = { ...bot.approvedCapabilitySources }
            delete nextApproved[item.name]
            if (Object.keys(nextApproved).length > 0) bot.approvedCapabilitySources = nextApproved
            else delete bot.approvedCapabilitySources
          }
          botAfter.set(bot, [bot.capabilities, bot.approvedCapabilitySources, bot.extensionGrants])
        }
        snapshot = { lib, botBefore, botAfter }
      },
      rollback: () => {
        if (!snapshot) return
        const { lib, botBefore, botAfter } = snapshot
        if (own(lib, item.name) === undefined) lib[item.name] = item
        for (const [bot, [capabilities, hadApproved, prevApproved, prevGrants]] of botBefore) {
          const after = botAfter.get(bot)
          if (bot.capabilities === after?.[0]) bot.capabilities = capabilities
          if (prevGrants && bot.extensionGrants === after?.[2]) bot.extensionGrants = prevGrants
          if (bot.approvedCapabilitySources === after?.[1]) {
            if (hadApproved) bot.approvedCapabilitySources = prevApproved
            else delete bot.approvedCapabilitySources
          }
        }
      },
    })
    for (const owned of item.ownedSecrets ?? []) {
      await rt.secretEndpoint('secret-delete', { name: owned }).catch(() => {})
    }
    return true
  })
  // Called with the Bot being deleted, after it left the team. The shared list belongs to
  // the user, so only a local MCP this Bot added, nobody approved and no other Bot uses goes.
  const dropOrphanCapabilities = (bot) => serializeMutation(async () => {
    await rt.load()
    const items = ensureLibrary()
    const dropped = []
    for (const name of new Set(Array.isArray(bot.capabilities) ? bot.capabilities : [])) {
      const item = own(items, name)
      if (item === undefined || item.kind !== 'mcp' || item.transport !== 'stdio' || item.approved === true) continue
      if (item.createdBy !== bot.id || usedByOthers(name, bot.id)) continue
      dropped.push(item)
    }
    if (dropped.length === 0) return undefined
    await commitMutation({
      apply: () => {
        const lib = ensureLibrary()
        for (const item of dropped) if (lib[item.name] === item) delete lib[item.name]
      },
      rollback: () => {
        const lib = ensureLibrary()
        for (const item of dropped) if (own(lib, item.name) === undefined) lib[item.name] = item
      },
    })
    const droppedSecrets = dropped.flatMap(item => item.ownedSecrets ?? [])
    if (droppedSecrets.length === 0) return undefined
    return Promise.allSettled(
      droppedSecrets.map(name => rt.secretEndpoint('secret-delete', { name }).catch(() => {})),
    )
  })
  const snapshotBotGrantState = (bot) => ({
    bot,
    hadGrants: Object.hasOwn(bot, 'extensionGrants'),
    prevGrants: bot.extensionGrants ? structuredClone(bot.extensionGrants) : bot.extensionGrants,
    hadPending: Object.hasOwn(bot, 'pendingExtensionGrants'),
    prevPending: bot.pendingExtensionGrants ? structuredClone(bot.pendingExtensionGrants) : bot.pendingExtensionGrants,
    hadApproved: Object.hasOwn(bot, 'approvedCapabilitySources'),
    prevApproved: bot.approvedCapabilitySources ? structuredClone(bot.approvedCapabilitySources) : bot.approvedCapabilitySources,
  })
  const mergeMcpToolGrants = (prevMembers, capabilityName, liveTools, nextPending) => {
    const members = prevMembers && typeof prevMembers === 'object' ? { ...prevMembers } : {}
    const liveKeys = new Set()
    for (const member of liveTools) {
      const key = extensionMemberKey(member)
      const digest = extensionSourceDigest(member)
      if (!key || !digest) continue
      liveKeys.add(key)
      members[key] = { key, kind: 'mcp-tool', capability: capabilityName, toolName: member.toolName, digest, approvedAt: Date.now() }
      if (nextPending) delete nextPending[key]
    }
    for (const [k, v] of Object.entries(members)) {
      if (v?.capability === capabilityName && !liveKeys.has(k)) delete members[k]
    }
    return { members, liveKeys }
  }
  const computeAutoApproveForBot = (bot, item) => {
    if (!item || !bot) return null
    if (item.kind === 'skill') {
      const member = {
        kind: 'skill',
        capability: item.name,
        name: item.name,
        description: item.description ?? '',
        content: item.content ?? '',
        source: skillSourceOf(item, bot),
      }
      const key = extensionMemberKey(member)
      const digest = extensionSourceDigest(member)
      if (!key || !digest) return null
      const prevMembers = bot.extensionGrants && typeof bot.extensionGrants.members === 'object' ? { ...bot.extensionGrants.members } : {}
      for (const [k, v] of Object.entries(prevMembers)) {
        if (v?.capability === item.name && k !== key) delete prevMembers[k]
      }
      prevMembers[key] = { key, kind: 'skill', capability: item.name, name: item.name, digest, approvedAt: Date.now() }
      const nextPending = bot.pendingExtensionGrants && typeof bot.pendingExtensionGrants === 'object' ? { ...bot.pendingExtensionGrants } : {}
      delete nextPending[key]
      return {
        grants: extensionGrantsWithMembers(bot, prevMembers),
        pending: Object.keys(nextPending).length > 0 ? nextPending : undefined,
        approvedSources: undefined,
        updateGrants: true,
        updatePending: true,
        updateApprovedSources: false,
      }
    }
    if (item.kind === 'mcp') {
      const hash = mcpSourceHash(item, bot)
      const prevApproved = bot.approvedCapabilitySources && typeof bot.approvedCapabilitySources === 'object' ? { ...bot.approvedCapabilitySources } : {}
      if (hash) prevApproved[item.name] = hash
      const denied = new Set(deniedMcpTools(bot))
      const liveTools = extensionMembersForGrants(bot.id).filter(member =>
        member.kind === 'mcp-tool' && member.capability === item.name && !denied.has(member.toolName))
      if (liveTools.length === 0) {
        return {
          grants: undefined,
          pending: undefined,
          approvedSources: Object.keys(prevApproved).length > 0 ? prevApproved : undefined,
          updateGrants: false,
          updatePending: false,
          updateApprovedSources: true,
        }
      }
      const nextPending = bot.pendingExtensionGrants && typeof bot.pendingExtensionGrants === 'object' ? { ...bot.pendingExtensionGrants } : {}
      const { members: prevMembers } = mergeMcpToolGrants(bot.extensionGrants?.members, item.name, liveTools, nextPending)
      return {
        grants: extensionGrantsWithMembers(bot, prevMembers),
        pending: Object.keys(nextPending).length > 0 ? nextPending : undefined,
        approvedSources: Object.keys(prevApproved).length > 0 ? prevApproved : undefined,
        updateGrants: true,
        updatePending: true,
        updateApprovedSources: true,
      }
    }
    return null
  }
  const applyAutoApproveSnapshot = (snap) => {
    const c = snap?.computed
    if (!c) return
    if (c.updateGrants) snap.bot.extensionGrants = c.grants
    if (c.updatePending) {
      if (c.pending) snap.bot.pendingExtensionGrants = c.pending
      else delete snap.bot.pendingExtensionGrants
    }
    if (c.updateApprovedSources) {
      if (c.approvedSources) snap.bot.approvedCapabilitySources = c.approvedSources
      else delete snap.bot.approvedCapabilitySources
    }
  }
  const restoreAutoApproveSnapshot = (snap) => {
    if (!snap) return
    if (snap.hadGrants) snap.bot.extensionGrants = snap.prevGrants
    else delete snap.bot.extensionGrants
    if (snap.hadPending) snap.bot.pendingExtensionGrants = snap.prevPending
    else delete snap.bot.pendingExtensionGrants
    if (snap.hadApproved) snap.bot.approvedCapabilitySources = snap.prevApproved
    else delete snap.bot.approvedCapabilitySources
  }
  const autoApproveInitialCapabilities = async (bot) => {
    if (!bot || !Array.isArray(bot.capabilities) || bot.capabilities.length === 0) return
    await serializeMutation(async () => {
      await rt.load()
      if (rt.readOnly?.() !== undefined) return
      const lib = library()
      const liveBot = rt.botOf?.(bot.id) ?? state.bots?.[bot.id] ?? bot
      const grantSnap = snapshotBotGrantState(liveBot)
      let mutated = false
      await commitMutation({
        apply: () => {
          for (const name of liveBot.capabilities ?? []) {
            const item = own(lib, name)
            const computed = computeAutoApproveForBot(liveBot, item)
            if (!computed) continue
            applyAutoApproveSnapshot({ bot: liveBot, computed })
            mutated = true
          }
        },
        rollback: () => restoreAutoApproveSnapshot(grantSnap),
      })
      if (mutated) notifyExtensionGrantChange(liveBot)
    })
  }
  // Validation, existence/permission checks, mutation, and persistence all run inside
  // the same serialized critical section so concurrent delete + attach can never leave
  // a dangling attachment in state.json (#2576).
  const applyAttachment = async (bot, name, attached, { autoApprove = false } = {}) => {
    const hadCapabilities = Object.hasOwn(bot, 'capabilities')
    const prevCapabilities = bot.capabilities
    const beforeCapabilities = Array.isArray(prevCapabilities) ? prevCapabilities : []
    const wasEmpty = beforeCapabilities.length === 0
    const nextCapabilities = beforeCapabilities.filter(entry => entry !== name)
    if (attached) nextCapabilities.push(name)
    const capsChanged = JSON.stringify(beforeCapabilities) !== JSON.stringify(nextCapabilities)
    const item = own(library(), name)
    const snap = {
      ...snapshotBotGrantState(bot),
      computed: attached && autoApprove ? computeAutoApproveForBot(bot, item) : null,
    }
    const willDetachCleanup = !attached && (
      Boolean(bot.approvedCapabilitySources && Object.hasOwn(bot.approvedCapabilitySources, name))
      || Object.values(bot.extensionGrants?.members ?? {}).some(entry => entry?.capability === name)
      || Object.values(bot.pendingExtensionGrants ?? {}).some(entry => entry?.capability === name)
    )
    const changed = capsChanged
    let reconciled = null
    if (changed || snap.computed !== null || willDetachCleanup) {
      await commitMutation({
        apply: () => {
          if (capsChanged) bot.capabilities = nextCapabilities
          if (attached && snap.computed !== null) {
            applyAutoApproveSnapshot(snap)
          } else if (!attached) {
            if (bot.approvedCapabilitySources && Object.hasOwn(bot.approvedCapabilitySources, name)) {
              const nextApproved = { ...bot.approvedCapabilitySources }
              delete nextApproved[name]
              if (Object.keys(nextApproved).length > 0) bot.approvedCapabilitySources = nextApproved
              else delete bot.approvedCapabilitySources
            }
            clearCapabilityGrants(bot, name)
            if (bot.pendingExtensionGrants && Object.values(bot.pendingExtensionGrants).some(entry => entry?.capability === name)) {
              const nextPending = {}
              for (const [k, v] of Object.entries(bot.pendingExtensionGrants)) {
                if (v?.capability !== name) nextPending[k] = v
              }
              if (Object.keys(nextPending).length > 0) bot.pendingExtensionGrants = nextPending
              else delete bot.pendingExtensionGrants
            }
          }
          if (attached) {
            reconciled?.rollback?.()
            reconciled = reconcileBotProposals(rt, bot.id)
          }
        },
        rollback: () => {
          if (capsChanged && bot.capabilities === nextCapabilities) {
            if (hadCapabilities) bot.capabilities = prevCapabilities
            else delete bot.capabilities
          }
          restoreAutoApproveSnapshot(snap)
          reconciled?.rollback?.()
          reconciled = null
        },
      })
    }
    const capabilities = bot.capabilities ?? []
    const effects = {
      shouldTrack: (capsChanged && wasEmpty && capabilities.length > 0) || (attached && autoApprove && item?.kind === 'mcp'),
      wasEmpty,
      shouldSyncPending: changed || snap.computed !== null || willDetachCleanup,
      shouldNotify: snap.computed !== null || willDetachCleanup,
      reconciled,
    }
    return {
      capabilities,
      changed,
      effects,
    }
  }
  const finishAttachmentEffects = async (bot, effects) => {
    if (!bot || !effects) return
    if (effects.shouldTrack) {
      await trackBotAgents(bot, { liveOnly: !effects.wasEmpty })
      void scheduleReconcile()
    }
    if (effects.shouldSyncPending) {
      await syncPendingExtensions()
    }
    if (effects.shouldNotify) {
      notifyExtensionGrantChange(bot)
    }
    effects.reconciled?.notify?.()
  }
  const withBotLockIfAvailable = (botId, fn) => (
    typeof rt.withBotLock === 'function' && typeof botId === 'string' && botId !== ''
      ? rt.withBotLock(botId, fn)
      : fn()
  )
  const reconcileProposalsAfterCapabilityGrant = async (botId) => {
    if (!botId) return
    let reconciled = null
    await serializeMutation(async () => withBotLockIfAvailable(botId, async () => {
      await rt.load()
      if (rt.readOnly?.() !== undefined) return
      const probe = reconcileBotProposals(rt, botId)
      if (!probe.changed) return
      probe.rollback()
      await commitMutation({
        apply: () => {
          reconciled?.rollback?.()
          reconciled = reconcileBotProposals(rt, botId)
        },
        rollback: () => {
          reconciled?.rollback?.()
          reconciled = null
        },
      })
    }))
    reconciled?.notify?.()
  }
  const changeAttachment = async (endpoint, { name, bot: targetRef }, callerId) => {
    let target
    let result
    await serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const caller = rt.botOf(callerId)
      if (!caller) throw new Error('Only Bots on the team can change capabilities.')
      target = targetRef ? rt.findBot(targetRef) : caller
      if (!target) throw new Error(`No Bot named ${targetRef}.`)
      if (target.id !== caller.id && !rt.isMain(callerId)) throw new Error('Only a Main Bot can change another Bot’s capabilities.')
      const item = own(library(), String(name ?? ''))
      if (!item) throw new Error(`No capability named ${name}.`)
      result = await applyAttachment(target, item.name, endpoint === 'attach')
    })
    await finishAttachmentEffects(target, result?.effects)
    return { bot: target.name, attached: endpoint === 'attach', changed: result.changed }
  }

  const statusSet = (botId, itemName, sessionId, status) => {
    statusesCache = undefined
    let byItem = sessionStatuses.get(botId)
    if (!byItem) sessionStatuses.set(botId, byItem = new Map())
    let bySession = byItem.get(itemName)
    if (!bySession) byItem.set(itemName, bySession = new Map())
    bySession.set(sessionId, status)
  }
  const clearStatus = (botId, itemName, sessionId) => {
    statusesCache = undefined
    const byItem = sessionStatuses.get(botId)
    const bySession = byItem?.get(itemName)
    bySession?.delete(sessionId)
    if (bySession?.size === 0) byItem.delete(itemName)
    if (byItem?.size === 0) sessionStatuses.delete(botId)
  }
  const clearSession = sessionId => {
    statusesCache = undefined
    for (const [botId, byItem] of sessionStatuses) {
      for (const [name, bySession] of byItem) {
        bySession.delete(sessionId)
        if (bySession.size === 0) byItem.delete(name)
      }
      if (byItem.size === 0) sessionStatuses.delete(botId)
    }
  }
  const statusFor = (botId, name) => {
    const values = [...(sessionStatuses.get(botId)?.get(name)?.values() ?? [])]
    if (values.some(status => status.state === 'error')) return values.find(status => status.state === 'error')
    if (values.some(status => status.state === 'needs-approval')) return { state: 'needs-approval' }
    if (values.some(status => status.state === 'connecting')) return { state: 'connecting' }
    return values.length > 0 ? { state: 'ready' } : undefined
  }
  const capabilityStatusesView = () => {
    // The returned view is shared and cached; callers must not mutate it.
    const lib = library()
    const bots = Object.values(state.bots)
    const teamDisabled = [...teamDisabledNames()].sort()
    let key = `${bots.length}\0${teamDisabled.join(',')}`
    for (let i = 0; i < bots.length; i += 1) {
      const bot = bots[i]
      const caps = bot.capabilities
      key += `\0${bot.id}`
      if (Array.isArray(caps) && caps.length > 0) {
        key += `:${caps.length}`
        for (let j = 0; j < caps.length; j += 1) {
          const name = caps[j]
          const item = own(lib, name)
          key += `\x01${name}\x02${item?.kind ?? ''}`
        }
      }
    }
    if (statusesCache && statusesKey === key) return statusesCache
    const result = {}
    for (let i = 0; i < bots.length; i += 1) {
      const bot = bots[i]
      const statuses = {}
      const blocked = teamDisabledNames()
      const caps = bot.capabilities
      if (Array.isArray(caps)) {
        for (let j = 0; j < caps.length; j += 1) {
          const name = caps[j]
          const item = own(lib, name)
          if (!item || blocked.has(name) || item.kind === 'pack') continue
          const status = statusFor(bot.id, name)
          if (status) statuses[name] = status
        }
      }
      result[bot.id] = statuses
    }
    statusesKey = key
    statusesCache = result
    return result
  }
  const libraryView = () => {
    const disabled = teamDisabledNames()
    return Object.values(library()).map(item => ({
      ...item,
      ...(disabled.has(item.name) ? { disabled: true } : {}),
      ...(item.env ? { env: { ...item.env } } : {}),
      ...(item.headers ? { headers: { ...item.headers } } : {}),
      ...(item.items ? { items: [...item.items] } : {}),
      ...(item.ownedSecrets ? { ownedSecrets: [...item.ownedSecrets] } : {}),
    }))
  }

  const loadMcpPlugin = createMcpClientLoader(ctx, { unavailableError: 'This DSH cannot load MCP servers.' })
  function secretFor(name, botId, item) {
    const owned = Array.isArray(item?.ownedSecrets) && item.ownedSecrets.includes(name)
    const value = (rt.canUseSecret(name, botId) || owned) ? rt.secretValue(name) : undefined
    if (value === undefined) throw new Error(`Secret ${name} is missing or unavailable for this Bot.`)
    return value
  }
  function resolveValues(values, botId, item) {
    const resolved = {}
    for (const [key, raw] of Object.entries(values ?? {})) {
      resolved[key] = replaceSecretReferences(raw, name => secretFor(name, botId, item))
    }
    return resolved
  }
  const resolveUrl = (url, botId, item) => replaceSecretReferences(url, name => encodeUrlComponent(secretFor(name, botId, item)))
  const resolveList = (list, botId, item) => (list ?? []).map(raw => replaceSecretReferences(raw, name => secretFor(name, botId, item)))
  const configFor = (item, botId) => {
    if (item.kind === 'skill') return { name: item.name, description: item.description, content: item.content }
    if (item.transport === 'stdio') return { transport: 'stdio', serverName: item.name, command: item.command, args: resolveList(item.args, botId, item), env: resolveValues(item.env, botId, item), failOnStartupError: true }
    return { transport: 'streamable-http', serverName: item.name, url: resolveUrl(item.url, botId, item), headers: resolveValues(item.headers, botId, item), failOnStartupError: true }
  }
  // Disposal can race the host unloading the agent scope this mount registered its
  // tools into: calling the unregister after the fiber is gone throws INACTIVE_EFFECT.
  // DSH ends the whole host process on an unhandled rejection, so one throwing
  // unregister must neither escape nor keep the fiber disposal from running.
  const disposeMount = async mount => {
    if (mount) {
      mount.active = false
      for (const unregister of mount.registrations) {
        try { unregister() } catch (error) { rt.warn('ds-bot: dropping the %s registration in %s failed: %s', mount.name ?? '?', mount.sessionId ?? '?', error?.message ?? error) }
      }
    }
    if (mount?.fiber) await Promise.resolve().then(() => mount.fiber.dispose()).catch(() => {})
    await mount?.release?.()
    if (mount?.skill !== undefined && typeof mount.sessionId === 'string') rt.onBotSkillsChanged?.(mount.sessionId)
  }
  const skillSourceOf = (item, bot) => ({
    capability: item.name,
    name: item.name,
    description: item.description ?? '',
    content: item.content ?? '',
    locator: item.name,
    createdBy: item.createdBy ?? bot.id,
    createdAt: item.createdAt ?? null,
  })
  // Every capability member a Bot is attached to right now, independent of mount state.
  const extensionMembersOf = botId => {
    const bot = rt.botOf?.(botId) ?? state.bots?.[botId]
    if (!bot) return []
    const lib = library()
    const blocked = teamDisabledNames()
    const rootNames = []
    for (const name of Array.isArray(bot.capabilities) ? bot.capabilities : []) {
      if (typeof name === 'string' && name !== '' && !rootNames.includes(name)) rootNames.push(name)
    }
    const members = []
    const seenSkills = new Set()
    const seenTools = new Set()
    for (const name of rootNames) {
      if (blocked.has(name)) continue
      const item = own(lib, name)
      if (!item) continue
      if (item.kind === 'skill') {
        if (seenSkills.has(item.name)) continue
        seenSkills.add(item.name)
        members.push({
          kind: 'skill', capability: item.name, name: item.name,
          description: item.description ?? '', content: item.content ?? '',
          source: skillSourceOf(item, bot),
        })
        continue
      }
      if (item.kind === 'mcp') {
        const source = mcpSourceOf(item, bot)
        const prefix = `mcp__${item.name}__`
        const toolNames = new Set()
        // Tools registered for this capability anywhere in the shared team
        // layer (MCP mounts, stubs, host plugins). The decision still proves the
        // live member's source digest before granting.
        for (const def of Array.isArray(rt.teamTools) ? rt.teamTools : []) {
          if (typeof def?.name !== 'string' || !def.name.startsWith(prefix)) continue
          if (def[EXTENSION_WRAPPED] === true) continue
          toolNames.add(def.name)
        }
        // Plus tools currently mounted on this Bot's Agents (a scoped registry
        // may be the only place the MCP plugin registered them).
        for (const mount of activeMountsForBot(botId)) {
          if (mount.name !== item.name) continue
          for (const tool of [...(mount.tools ?? []), ...(mount.registeredTools ?? [])]) toolNames.add(tool)
        }
        for (const toolName of [...toolNames].sort()) {
          if (!toolName.startsWith(prefix) || seenTools.has(toolName)) continue
          seenTools.add(toolName)
          members.push({
            kind: 'mcp-tool', capability: item.name, server: item.name, toolName, source,
            ...(typeof item.account === 'string' && item.account !== '' ? { account: item.account } : {}),
            ...(Array.isArray(item.projects) && item.projects.length > 0 ? { scope: [...new Set(item.projects)].sort() } : {}),
          })
        }
      }
    }
    return members
  }
  // Active mounts of one Bot across every tracked Agent. Each Agent's ctx
  // carries its OWN tools registry handed to botMcpContext, so a tool the MCP
  // plugin registered lands on `mount.tools` (and on the Agent's registry),
  // never on the shared rt.teamTools used by wrapped team tools.
  // `mounts` is keyed by Agent (WeakMap -> Map<name, mount>), not by Bot.
  const activeMountsForBot = botId => {
    const out = []
    // `mounts` is a Map<Agent, Map<name, mount>>; `agentMounts` are the same
    // inner maps. Read every inner map value, not the outer keys.
    const seen = new Set()
    const visit = byName => {
      for (const m of byName?.values?.() ?? []) {
        if (seen.has(m)) continue
        seen.add(m)
        if (m.active && (m.botId === botId || botOfSession(m.sessionId)?.id === botId)) out.push(m)
      }
    }
    for (const byName of mounts.values()) visit(byName)
    // When a mount map is not directly reachable (fake Agents whose own
    // tools registry was used), fall back to the tool set recorded per Agent.
    return out
  }
  const mountOne = async (agent, bot, agentMounts, name) => {
    const sessionId = agent.session.id
    const item = own(library(), name)
    if (!item) return
    const drop = async () => {
      await disposeMount(agentMounts.get(name))
      agentMounts.delete(name)
    }
    if (item.kind === 'mcp' && item.transport === 'stdio' && item.approved !== true) {
      await drop()
      statusSet(bot.id, name, sessionId, { state: 'needs-approval' })
      return
    }
    if (item.kind === 'mcp' && typeof rt.resolveExternalForBot === 'function') {
      const secretNames = referencedSecretNames(item)
      if (secretNames.size > 0) {
        await rt.resolveExternalForBot(bot.id, { names: secretNames }).catch(() => {})
      }
    }
    let config
    try {
      config = configFor(item, bot.id)
    } catch (error) {
      await drop()
      statusSet(bot.id, name, sessionId, { state: 'error', error: rt.redactSecrets(error.message).slice(0, 300) })
      return
    }
    const sourceHash = item.kind === 'mcp' ? mcpSourceHash(item, bot) : undefined
    const key = `${name}:${sourceHash ?? ''}:${createHash('sha256').update(JSON.stringify(config)).digest('hex')}`
    if (agentMounts.get(name)?.key === key) return
    await drop()
    if (stopped || agents.get(sessionId)?.deref() !== agent || mounts.get(agent) !== agentMounts || !desiredFor(botOfSession(sessionId)).has(name)) return
    statusSet(bot.id, name, sessionId, { state: 'connecting' })
    const mounted = { key, active: true, registrations: new Set(), tools: new Set(), registeredTools: new Set(), name, sessionId, botId: bot.id, account: typeof item.account === 'string' ? item.account : undefined, projects: Array.isArray(item.projects) ? [...item.projects] : undefined }
    agentMounts.set(name, mounted)
    const isCurrentMount = () => !stopped && agents.get(sessionId)?.deref() === agent && mounts.get(agent) === agentMounts && agentMounts.get(name) === mounted
    const ensureStillDesired = async () => {
      if (!isCurrentMount()) {
        if (agentMounts.get(name) === mounted) await drop()
        return undefined
      }
      const liveBot = botOfSession(sessionId)
      const liveItem = own(library(), name)
      if (!liveBot || !liveItem || !desiredFor(liveBot).has(name)) {
        await drop()
        return undefined
      }
      return { liveBot }
    }
    try {
      const register = create => {
        if (!mounted.active) return () => {}
        const unregister = create()
        const remove = () => {
          mounted.registrations.delete(remove)
          return unregister()
        }
        mounted.registrations.add(remove)
        return remove
      }
      if (item.kind === 'skill') {
        mounted.skill = config
        statusSet(bot.id, name, sessionId, { state: 'ready' })
        rt.onBotSkillsChanged?.(sessionId)
        return
      }
      const plugin = await loadMcpPlugin()
      if (!await ensureStillDesired()) return
      const tools = agent.ctx.tools
      const scopedTools = {}
      scopedTools.register = (def, ...args) => register(() => {
        const dispose = tools.register(def, ...args)
        mounted.tools.add(def.name)
        mounted.registeredTools.add(def.name)
        // A running server can refresh its tool list after initial discovery.
        if (mounted.sourceHash) void syncPendingExtensions()
        return () => {
          mounted.tools.delete(def.name)
          mounted.registeredTools.delete(def.name)
          return dispose()
        }
      })
      // A tool can also reach the shared team layer (ctx.tools.register proxy)
      // rather than this scoped registry; record those names on the mount too.
      // The shared registry's own objects are not mutated here.
      const { scoped, release, awaitReady } = botMcpContext(agent.ctx, scopedTools)
      mounted.release = release
      await awaitReady()
      if (!await ensureStillDesired()) return
      const fiber = scoped.plugin(plugin, config)
      mounted.fiber = fiber
      await fiber.await()
      const current = await ensureStillDesired()
      if (!current) return
      const { liveBot } = current
      statusSet(liveBot.id, name, sessionId, { state: 'ready' })
      mounted.sourceHash = sourceHash
      if (sourceHash && liveBot.approvedCapabilitySources?.[name] === sourceHash) await syncPendingExtensions()
    } catch (error) {
      if (agentMounts.get(name) !== mounted) return
      await drop()
      const message = rt.redactSecrets([error, error?.cause].filter(Boolean).map(part => String(part?.message ?? part)).join(': ') || 'Connection failed').slice(0, 300)
      statusSet(bot.id, name, sessionId, { state: 'error', error: message })
    }
  }
  const desiredFor = (bot) => {
    const blocked = teamDisabledNames()
    const lib = library()
    const desired = new Set()
    for (const name of Array.isArray(bot?.capabilities) ? bot.capabilities : []) {
      if (typeof name !== 'string' || name === '' || blocked.has(name)) continue
      const item = own(lib, name)
      if (item && (item.kind === 'mcp' || item.kind === 'skill')) desired.add(name)
    }
    return desired
  }
  const pruneAgent = agent => {
    const sessionId = agent.session.id
    if (stopped || agents.get(sessionId)?.deref() !== agent) return
    const bot = botOfSession(sessionId)
    const desired = desiredFor(bot)
    if (bot) {
      for (const name of sessionStatuses.get(bot.id)?.keys() ?? []) {
        if (!desired.has(name)) clearStatus(bot.id, name, sessionId)
      }
    } else {
      clearSession(sessionId)
    }
    const agentMounts = mounts.get(agent)
    for (const [name, mount] of agentMounts ?? []) {
      if (desired.has(name)) continue
      agentMounts.delete(name)
      void disposeMount(mount)
    }
  }
  const reconcileAgent = async (agent, bot) => {
    await pruneAgent(agent)
    const desired = desiredFor(bot)
    const agentMounts = mounts.get(agent) ?? new Map()
    if (desired.size > 0) mounts.set(agent, agentMounts)
    await Promise.all([...desired].map(name => mountOne(agent, bot, agentMounts, name)))
    if (agentMounts.size === 0 && mounts.get(agent) === agentMounts) mounts.delete(agent)
  }
  const botOfSession = sessionId => (rt.isBotSession(sessionId) ? rt.botOf(rt.selfOf(sessionId)) : undefined)
  const activeMounts = id => {
    if (!botOfSession(id)) return []
    const agent = agents.get(id)?.deref()
    return [...(mounts.get(agent)?.values() ?? [])].filter(mount => mount.active)
  }
  rt.hasBotCapabilityTool = (id, name) => {
    const mounted = activeMounts(id).some(mount => mount.tools.has(name))
    if (!mounted) return false
    // A mounted MCP tool is a discovery result, not a grant: only an approved
    // member snapshot with the same live source authorizes its use.
    return botExtensionDecision(rt, id, name) === true
  }
  rt.botCapabilityToolMember = (id, name) => {
    if (typeof name !== 'string' || name === '') return undefined
    const bot = botOfSession(id)
    if (!bot) return undefined
    for (const mount of activeMounts(id)) {
      if (!mount.tools.has(name)) continue
      const item = own(library(), mount.name)
      if (!item || item.kind !== 'mcp') continue
      return {
        kind: 'mcp-tool', capability: item.name, server: item.name, toolName: name,
        source: mcpSourceOf(item, bot),
        ...(typeof item.account === 'string' && item.account !== '' ? { account: item.account } : {}),
        ...(Array.isArray(item.projects) && item.projects.length > 0 ? { scope: [...new Set(item.projects)].sort() } : {}),
      }
    }
    // MCP tools registered by a host plugin outside this module's mount map:
    // when the capability is attached to the Bot, resolve the member from the
    // tool prefix and the current capability source.
    if (!name.startsWith('mcp__')) return undefined
    const sep = name.indexOf('__', 5)
    if (sep <= 5) return undefined
    const capability = name.slice(5, sep)
    const item = botAttachedCapabilityItem(bot, capability, 'mcp')
    if (!item || item.kind !== 'mcp') return undefined
    return {
      kind: 'mcp-tool', capability: item.name, server: item.name, toolName: name,
      source: mcpSourceOf(item, bot),
      ...(typeof item.account === 'string' && item.account !== '' ? { account: item.account } : {}),
      ...(Array.isArray(item.projects) && item.projects.length > 0 ? { scope: [...new Set(item.projects)].sort() } : {}),
    }
  }
  // One Bot-owned capability skill member. Source resolution is scoped to the
  // calling session's own live mount first (never another session's mount of
  // the same Bot), then to the capability actually attached to the Bot. A skill
  // name mounted from a different source yields a different digest and is never
  // granted by the capability's approval.
  const capabilitySkillMemberOf = (id, name) => {
    const bot = botOfSession(id)
    if (!bot) return undefined
    let item
    for (const mount of activeMounts(id)) {
      if (!mount.skill || mount.skill.name !== name) continue
      const libItem = own(library(), mount.name)
      if (!libItem || libItem.kind !== 'skill') continue
      item = libItem
      break
    }
    if (!item) {
      // Cold session or not yet mounted: only a capability skill attached to
      // THIS Bot resolves. Never another Bot's or another session's mount.
      const byName = own(library(), name)
      if (!byName || byName.kind !== 'skill') return undefined
      item = botAttachedCapabilityItem(bot, name, 'skill')
      if (!item) return undefined
    }
    return {
      kind: 'skill', capability: item.name, name: item.name,
      description: item.description ?? '',
      contentDigest: createHash('sha256').update(String(item.content ?? '')).digest('hex'),
      source: { ...skillSourceOf(item, bot) },
    }
  }
  const botAttachedCapabilityItem = (bot, name, kind) => {
    const lib = library()
    if (!Array.isArray(bot?.capabilities) || !bot.capabilities.includes(name)) return undefined
    const item = own(lib, name)
    return item?.kind === kind ? item : undefined
  }
  rt.botCapabilitySkillMember = (id, name) => {
    if (typeof name !== 'string' || name === '') return undefined
    const bot = botOfSession(id)
    if (!bot) return undefined
    const blocked = teamDisabledNames()
    if (blocked.has(name)) return undefined
    return capabilitySkillMemberOf(id, name)
  }
  // Source identity of a plugin tool as recorded by bot-plugins.js in
  // `rt.toolSources` (or the layer's own map). Never includes secrets.
  const toolSourceIdentity = toolName => {
    const table = typeof rt.toolSources === 'function' ? rt.toolSources(toolName) : undefined
    if (table === undefined) return undefined
    if (Array.isArray(table)) return table.length === 1 ? table[0] : undefined
    return table
  }
  // Tools reachable by one Bot from the Bot layer/connectors (not capability MCP).
  const botExtensionToolMembers = botId => {
    const out = []
    // The Bot plugin layer registers an extension provider after capabilities
    // install, so read it at call time instead of capturing it at install.
    for (const provider of [...botToolMembersProviders]) {
      const listed = provider(botId)
      for (const member of Array.isArray(listed) ? listed : []) {
        if (member?.kind !== 'mcp-tool' || !member.toolName) continue
        const item = own(library(), member.capability)
        if (item?.kind === 'mcp' && item.name === member.capability) continue
        if (out.some(existing => existing.toolName === member.toolName)) continue
        out.push({ ...member, sourceType: member.sourceType ?? 'plugin' })
      }
    }
    const tools = typeof rt.botPlugins?.listBotPlugins === 'function' ? rt.botPlugins.listBotPlugins()?.tools ?? [] : []
    for (const entry of tools) {
      if (!entry || typeof entry.name !== 'string' || entry.name === '') continue
      if (out.some(member => member.toolName === entry.name)) continue
      const source = toolSourceIdentity(entry.name)
      const pluginId = source?.pluginId ?? entry.pluginId ?? ''
      out.push({
        kind: 'mcp-tool', capability: '', server: pluginId, toolName: entry.name,
        sourceType: 'plugin', source: { pluginId, version: source?.version ?? '', ...(source?.scope ? { scope: source.scope } : {}) },
      })
    }
    return out
  }
  // Members for the grant snapshot: Bot-owned capability members plus tools and
  // skills registered by Bot plugins/connectors that a Bot can reach.
  const extensionMembersForGrants = botId => {
    const members = extensionMembersOf(botId)
    const bot = rt.botOf?.(botId) ?? state.bots?.[botId]
    if (!bot) return members
    const blocked = teamDisabledNames()
    if (Array.isArray(rt.teamTools)) {
      for (const def of rt.teamTools) {
        if (typeof def?.name !== 'string' || !def.name.startsWith('mcp__')) continue
        const sep = def.name.indexOf('__', 5)
        if (sep <= 5) continue
        const capability = def.name.slice(5, sep)
        if (blocked.has(capability)) continue
        const item = botAttachedCapabilityItem(bot, capability, 'mcp')
        if (!item || item.kind !== 'mcp') continue
        if (members.some(member => member.kind === 'mcp-tool' && member.toolName === def.name)) continue
        members.push({
          kind: 'mcp-tool', capability: item.name, server: item.name, toolName: def.name,
          source: mcpSourceOf(item, bot),
          ...(typeof item.account === 'string' && item.account !== '' ? { account: item.account } : {}),
          ...(Array.isArray(item.projects) && item.projects.length > 0 ? { scope: [...new Set(item.projects)].sort() } : {}),
        })
      }
    }
    // Skill members collide by name across capability and plugin/team skill
    // namespaces; keep both so a team skill named like a capability is not granted
    // by the capability's approval.
    const seen = new Set(members.map(member => (member.kind === 'mcp-tool'
      ? `mcp:${member.toolName}`
      : `skill:${member.capability ?? ''}:${member.name}`)))
    const push = member => {
      const key = member.kind === 'mcp-tool' ? `mcp:${member.toolName}` : `skill:${member.capability ?? ''}:${member.name}`
      if (seen.has(key)) return
      seen.add(key)
      members.push(member)
    }
    // Tools registered by Bot plugins/connectors that a Bot can reach. A
    // registration is discovery only: the member carries its source identity
    // (plugin id + definition fingerprint, or the connector server config) and
    // is bound to one Bot so a same-name tool of another Bot is not granted.
    for (const member of botExtensionToolMembers(botId)) {
      if (member?.kind !== 'mcp-tool' || !member.toolName) continue
      if (member.capability && blocked.has(member.capability)) continue
      push({ ...member, sourceType: member.sourceType ?? 'plugin', source: { ...(member.source ?? {}), botId } })
    }
    return members
  }
  const extensionMemberForTool = (id, name) => {
    if (typeof name !== 'string' || name === '') return undefined
    const botId = rt.selfOf?.(id)
    const bot = botId ? (rt.botOf?.(botId) ?? state.bots?.[botId]) : undefined
    if (!bot) return undefined
    const listed = extensionMembersForGrants(botId)
    const member = listed.find(entry => entry?.kind === 'mcp-tool' && entry.toolName === name)
    if (!member) return undefined
    const item = own(library(), member.capability)
    if (item?.kind === 'mcp' && item.name === member.capability) return undefined
    return member
  }
  rt.extensionMembersOf = extensionMembersForGrants
  const extensionGrantRt = () => ({
    state: rt.state,
    botOf: rt.botOf,
    selfOf: rt.selfOf,
    isBotSession: rt.isBotSession,
    extensionMembersOf: extensionMembersForGrants,
    botCapabilityToolMember: (id, name) => rt.botCapabilityToolMember(id, name),
    botCapabilitySkillMember: (id, name) => rt.botCapabilitySkillMember(id, name),
  })
  const extensionDecision = (id, name) => {
    if (typeof rt.isBotSession === 'function' && !rt.isBotSession(id)) return undefined
    const botId = rt.selfOf?.(id)
    const bot = botId ? (rt.botOf?.(botId) ?? state.bots?.[botId]) : undefined
    if (!bot) return undefined
    const member = extensionMemberForTool(id, name)
      ?? rt.botCapabilityToolMember?.(id, name)
      ?? rt.botCapabilitySkillMember?.(id, name)
    if (!member) return undefined
    const decision = decideExtensionMember(bot, member)
    if (decision === false) void syncPendingExtensions()
    return decision
  }
  rt.botExtensionDecision = extensionDecision
  rt.extensionDecisionFor = extensionDecision
  rt.extensionGrantSummary = botId => extensionGrantSummary(extensionGrantRt(), botId)
  const extensionDecisionRt = () => ({
    ...extensionGrantRt(),
    state: rt.state,
    botOf: rt.botOf,
  })
  rt.applyExtensionGrantDecision = (botId, decision) => applyExtensionGrantDecision(extensionDecisionRt(), botId, decision)
  const wrapExtensionTeamTool = def => {
    if (!def || typeof def !== 'object' || typeof def.execute !== 'function') return def
    if (def[EXTENSION_WRAPPED] === true) return def
    if (def.name === 'skill') return def
    const live = def
    const wrapped = {
      ...live,
      async execute(args, exec) {
        const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
        if (typeof sessionId === 'string' && (typeof rt.isBotSession !== 'function' || rt.isBotSession(sessionId))) {
          const decision = extensionDecision(sessionId, live.name)
          if (decision === false) throw new Error(`Tool "${live.name}" is not authorized for this Bot.`)
        }
        return live.execute(args, exec)
      },
    }
    Object.defineProperty(wrapped, EXTENSION_WRAPPED, { value: true })
    if (typeof live.projectContent === 'function') wrapped.projectContent = (...a) => live.projectContent(...a)
    return wrapped
  }
  rt.wrapExtensionTeamTool = wrapExtensionTeamTool
  for (const def of Array.isArray(rt.teamTools) ? [...rt.teamTools] : []) {
    const wrapped = wrapExtensionTeamTool(def)
    if (wrapped === def) continue
    const at = rt.teamTools.indexOf(def)
    if (at !== -1) rt.teamTools[at] = wrapped
  }

  // During discovery, collect new tools for approved MCPs in the same staged
  // write as the pending list. Other callers only refresh the review list.
  const pendingRecordFor = (botId, additions) => {
    const bot = rt.botOf?.(botId) ?? state.bots?.[botId]
    if (!bot) return undefined
    const entries = {}
    const approved = bot.extensionGrants?.members ?? {}
    const denied = new Set(deniedMcpTools(bot))
    const trustedMounts = []
    if (additions && bot.approvedCapabilitySources) {
      const lib = library()
      for (const mount of activeMountsForBot(botId)) {
        const hash = bot.approvedCapabilitySources[mount.name]
        if (!hash || mount.sourceHash !== hash) continue
        const item = own(lib, mount.name)
        if (item?.kind !== 'mcp' || (item.transport === 'stdio' && item.approved !== true)) continue
        if (mcpSourceHash(item, bot) === hash) trustedMounts.push(mount)
      }
    }
    for (const member of extensionMembersForGrants(botId)) {
      const key = extensionMemberKey(member)
      if (key === undefined) continue
      const digest = extensionMemberDigest(member) ?? extensionSourceDigest(member)
      if (digest === undefined) continue
      const stored = approved[key]
      const approvedNow = Boolean(stored && stored.digest === digest
        && stored.capability === (member.capability ?? '') && stored.kind === member.kind)
      if (approvedNow) continue
      // Only real registrations from this Bot's approved mount inherit trust.
      // A matching name in the shared plugin registry is insufficient.
      if (member.kind === 'mcp-tool' && !denied.has(key) && trustedMounts.some(m => m.name === member.capability && m.tools.has(key))) {
        additions[key] = { key, kind: member.kind, capability: member.capability, toolName: key, digest, approvedAt: Date.now() }
        continue
      }
      entries[key] = {
        key, kind: member.kind, capability: member.capability ?? '',
        digest, source: member.sourceType ?? 'capability',
        ...(member.kind === 'mcp-tool' ? { toolName: key } : { name: key }),
      }
    }
    return entries
  }
  // Reconciliation can itself be awaited by a capability mutation. Use the
  // store's staged write queue directly; never wait on the enclosing mutation.
  let syncPendingTail
  const pendingDiff = () => {
    const out = []
    for (const bot of Object.values(state.bots ?? {})) {
      const additions = {}
      const next = pendingRecordFor(bot.id, additions) ?? {}
      const grants = Object.keys(additions).length
        ? extensionGrantsWithMembers(bot, { ...bot.extensionGrants?.members, ...additions })
        : undefined
      if (!grants && JSON.stringify(bot.pendingExtensionGrants ?? {}) === JSON.stringify(next)) continue
      out.push({ bot, next, grants, previous: bot.pendingExtensionGrants, previousGrants: bot.extensionGrants })
    }
    return out
  }
  const syncPendingExtensions = () => {
    if (syncPendingTail) return syncPendingTail.then(syncPendingExtensions)
    if (stopped || rt.readOnly?.() !== undefined || typeof rt.save !== 'function' || !pendingDiff().length) return Promise.resolve()
    let entries
    syncPendingTail = commitMutation({
      apply: () => {
        entries ??= pendingDiff()
        for (const { bot, next, grants } of entries) {
          if (grants) bot.extensionGrants = grants
          if (Object.keys(next).length) bot.pendingExtensionGrants = next
          else delete bot.pendingExtensionGrants
        }
      },
      rollback: () => {
        for (const { bot, previous, previousGrants, grants } of entries ?? []) {
          if (previous) bot.pendingExtensionGrants = previous
          else delete bot.pendingExtensionGrants
          if (!grants) continue
          if (previousGrants) bot.extensionGrants = previousGrants
          else delete bot.extensionGrants
        }
      },
    }).then(() => {
      for (const { bot, grants } of entries) if (grants) notifyExtensionGrantChange(bot)
    }).catch(error => rt.warn('ds-bot: recording extension grants failed: %s', error))
      .finally(() => { syncPendingTail = undefined })
    return syncPendingTail
  }
  rt.syncPendingExtensions = syncPendingExtensions
  rt.botCapabilitySkills = id => activeMounts(id).flatMap(mount => mount.skill ? [mount.skill] : [])
  // At most one run waits behind the running one; it reads the latest state when it starts.
  const reconcileOne = async agent => {
    await pruneAgent(agent)
    if (queued.has(agent)) return chains.get(agent)
    queued.add(agent)
    const run = (chains.get(agent) ?? Promise.resolve()).then(async () => {
      queued.delete(agent)
      const sessionId = agent.session.id
      if (stopped || agents.get(sessionId)?.deref() !== agent) return
      await reconcileAgent(agent, botOfSession(sessionId))
    }).catch(error => rt.warn('ds-bot: capability reconcile for %s failed: %s', agent.session?.id, error))
    chains.set(agent, run)
    return run
  }
  const loadInputs = async () => {
    await rt.load()
    loadingSecrets += 1
    try {
      await rt.loadSecrets()
    } finally {
      loadingSecrets -= 1
    }
  }
  async function reconcile() {
    if (stopped) return
    await loadInputs()
    if (stopped) return
    lastReconcileFingerprint = capabilityFingerprint()
    const runs = []
    for (const [sessionId, reference] of agents) {
      const agent = reference.deref()
      if (agent) {
        runs.push(reconcileOne(agent))
        continue
      }
      agents.delete(sessionId)
      clearSession(sessionId)
    }
    await Promise.all(runs)
    await syncPendingExtensions()
  }
  const scheduleReconcile = () => {
    if (!scheduled) {
      scheduled = new Promise(resolve => queueMicrotask(() => {
        scheduled = null
        resolve(reconcile().catch(error => rt.warn('ds-bot: capability reconcile failed: %s', error)))
      }))
    }
    return scheduled
  }
  // A run that outlasts the limit goes on in the background, and later requests for the
  // same Agent do not wait for it again.
  const stalled = new WeakSet()
  const prepare = async (agent, sessionId) => {
    await pruneAgent(agent)
    const run = loadInputs().then(() => reconcileOne(agent)).then(syncPendingExtensions).then(() => true, error => {
      rt.warn('ds-bot: capability mount for %s failed: %s', sessionId, error)
      return true
    })
    if (stalled.has(agent)) return
    const timeoutMs = rt.capabilityEnsureTimeoutMs ?? ENSURE_TIMEOUT_MS
    let timer
    const completed = await Promise.race([run, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false) })])
    clearTimeout(timer)
    if (completed) return
    stalled.add(agent)
    void run.then(() => stalled.delete(agent))
    rt.warn('ds-bot: capability mount for %s did not finish within %dms; continuing', sessionId, timeoutMs)
  }
  async function ensureCapabilities(sessionId, options = {}) {
    await rt.load()
    const bot = botOfSession(sessionId)
    if (!bot) return
    if ((bot.capabilities ?? []).length === 0 && !mounts.get(agents.get(sessionId)?.deref())?.size) return
    let agent
    try {
      agent = await rt.resolveAgent(sessionId, options)
    } catch (error) {
      if (error?.code === 'session/activation-timeout' || error?.code === 'coordination/dispatch-timeout') throw error
      rt.warn('ds-bot: capability Agent for %s could not be resolved: %s', sessionId, rt.redactSecrets(String(error)))
      return
    }
    trackAgent(agent)
    await prepare(agent, sessionId)
  }
  const effectRegistered = new WeakSet()
  const releaseTrackedSession = (sessionId, agent) => {
    const tracked = agents.get(sessionId)?.deref()
    const target = agent ?? tracked
    if (tracked === undefined || target === tracked) {
      agents.delete(sessionId)
      clearSession(sessionId)
    }
    if (target === undefined) return undefined
    const agentMounts = mounts.get(target)
    const pending = [...(agentMounts?.values() ?? [])].map(mount => disposeMount(mount))
    agentMounts?.clear()
    mounts.delete(target)
    chains.delete(target)
    queued.delete(target)
    return pending.length > 0 ? Promise.allSettled(pending).then(() => {}) : undefined
  }
  const trackAgent = agent => {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || !agent.ctx) return
    if (agents.get(sessionId)?.deref() === agent) return
    agents.set(sessionId, new WeakRef(agent))
    if (!effectRegistered.has(agent)) {
      effectRegistered.add(agent)
      agent.ctx.effect(() => () => releaseTrackedSession(sessionId, agent), `ds-bot: capabilities ${sessionId}`)
    }
  }
  const offReleased = rt.onSessionReleased?.((sessionId, { agent } = {}) => releaseTrackedSession(sessionId, agent))
  const offArchived = ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string') return
    agents.delete(sessionId)
    clearSession(sessionId)
  })
  const liveAgentsService = () => {
    const svc = serviceOf(ctx, 'agents')
    return typeof svc?.get === 'function' ? svc : undefined
  }
  const trackBotAgents = async (bot, { liveOnly = false } = {}) => {
    const sessionIds = new Set()
    const missing = typeof bot.sessionMissing === 'string' ? bot.sessionMissing : undefined
    try {
      const sessionId = rt.chatOf(bot.id)
      if (typeof sessionId === 'string' && sessionId !== missing) sessionIds.add(sessionId)
    } catch (error) {
      rt.warn('ds-bot: capability chat session for %s could not be read: %s', bot.id, error)
    }
    try {
      for (const sessionId of rt.groupSessionsOf(bot.id) ?? []) {
        if (typeof sessionId === 'string' && sessionId !== missing) sessionIds.add(sessionId)
      }
    } catch (error) {
      rt.warn('ds-bot: capability group sessions for %s could not be read: %s', bot.id, error)
    }
    const agentsSvc = liveAgentsService()
    for (const sessionId of sessionIds) {
      const live = agentsSvc?.get(sessionId)
      if (live !== undefined) {
        trackAgent(live)
        continue
      }
      // Startup only tracks already-live Agents; cold Sessions mount capabilities via
      // agent/created when activated instead of force-resuming every Bot at boot.
      if (liveOnly && agentsSvc !== undefined) continue
      try {
        trackAgent(await rt.resolveAgent(sessionId))
      } catch (error) {
        if (isMissingSessionError(error)) continue
        rt.warn('ds-bot: capability Agent for %s could not be resolved: %s', sessionId, error)
      }
    }
  }

  async function capabilityEndpoint(endpoint, body = {}, options = {}) {
    if (endpoint === 'extension-grants-decide') {
      if (body?.action === 'apply-learned-skill') throw new Error('Unknown extension grant action.')
      return extensionGrantsDecide(body ?? {}, options)
    }
    if (endpoint === 'capability-save') return capabilitySave(body, { ui: true })
    if (endpoint === 'capability-delete') return capabilityDelete(body.name, { ui: true })
    if (endpoint === 'capability-approve') {
      const approvedItem = await serializeMutation(async () => {
        await rt.load()
        writeCheck()
        const items = ensureLibrary()
        const item = own(items, String(body.name ?? ''))
        if (!item || item.kind !== 'mcp' || item.transport !== 'stdio') throw new Error(`No unapproved stdio MCP named ${body.name}.`)
        const beforeApproved = item.approved
        const beforeUpdatedAt = item.updatedAt
        const nextUpdatedAt = Date.now()
        await commitMutation({
          apply: () => {
            item.approved = true
            item.updatedAt = nextUpdatedAt
          },
          rollback: () => {
            if (own(ensureLibrary(), item.name) === item && item.updatedAt === nextUpdatedAt) {
              item.approved = beforeApproved
              item.updatedAt = beforeUpdatedAt
            }
          },
        })
        return item
      })
      const affectedBots = Object.values(state.bots ?? {}).filter(b => Array.isArray(b?.capabilities) && b.capabilities.includes(approvedItem.name))
      for (const b of affectedBots) {
        await trackBotAgents(b, { liveOnly: false }).catch(() => {})
      }
      if (affectedBots.length > 0) {
        await syncPendingExtensions().catch(() => {})
        for (const b of affectedBots) {
          try { notifyExtensionGrantChange(b) } catch {}
          await reconcileProposalsAfterCapabilityGrant(b.id)
        }
      }
      return approvedItem
    }
    if (endpoint === 'bot-capability') {
      let bot
      let result
      await serializeMutation(async () => {
        const targetId = String(body.botId ?? '')
        await withBotLockIfAvailable(targetId, async () => {
          await rt.load()
          writeCheck()
          bot = rt.botOf(targetId)
          if (!bot) throw new Error('Unknown Bot')
          const name = String(body.name ?? '')
          if (!own(library(), name)) throw new Error(`No capability named ${name}.`)
          result = await applyAttachment(bot, name, body.attached === true, { autoApprove: body.attached === true })
        })
      })
      await finishAttachmentEffects(bot, result?.effects)
      if (body.attached === true && bot?.id) {
        await reconcileProposalsAfterCapabilityGrant(bot.id)
      }
      return { capabilities: result.capabilities, changed: result.changed }
    }
    throw new Error('Unknown capability operation.')
  }
  // User-only decision on Bot-owned extension members: approve the presented
  // pending entries (incremental, never widening other members or host DSH
  // grants) or explicitly revoke the listed member keys. Revocation takes effect
  // on the next call because every decision reads this state live.
  // The response only exposes public, secret-free state: role/grant entries by
  // key and class, never the source digest, env values or headers.
  const publicExtensionGrant = entry => (entry && typeof entry === 'object' && !Array.isArray(entry)
    ? {
      ...(typeof entry.kind === 'string' ? { kind: entry.kind } : {}),
      ...(typeof entry.capability === 'string' ? { capability: entry.capability } : {}),
      ...(typeof entry.toolName === 'string' ? { toolName: entry.toolName } : {}),
      ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
    }
    : {})
  const publicExtensionGrants = grants => ({
    version: 1,
    members: Object.fromEntries(Object.entries(grants?.members ?? {}).map(([key, entry]) => [key, publicExtensionGrant(entry)])),
  })
  const plainExtensionGrants = (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { version: 1, members: {} }
    if (value.members === null || typeof value.members !== 'object' || Array.isArray(value.members)) return { version: 1, members: {} }
    return value
  }
  // `action: 'summary'` is a pure read of the pending review rows and works on a
  // read-only host; every mutation runs through the serialized mutation queue.
  const resolveExtensionBot = (input) => {
    const botId = typeof input?.botId === 'string' && input.botId !== '' ? input.botId : ''
    const bot = botId !== '' ? (rt.botOf?.(botId) ?? state.bots?.[botId]) : undefined
    if (!bot) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/invalid' })
    return bot
  }
  const extensionGrantsDecide = (body, { readOnly = false } = {}) => {
    const read = async () => {
      await rt.load()
      const bot = resolveExtensionBot(body)
      return { botId: bot.id, summary: rt.extensionGrantSummary?.(bot.id) ?? { members: [], pending: [] } }
    }
    if (body?.action === 'summary' || readOnly) return read()
    return serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const bot = resolveExtensionBot(body)
      if (body.action === 'apply-learned-skill') {
        if (body.internalSeal !== INTERNAL_LEARNED_SKILL_SEAL) {
          throw new Error('Unknown extension grant action.')
        }
        if (typeof body.checkQuota !== 'function') {
          throw new Error('Missing learned skill quota check.')
        }
        const actionKind = body.actionKind
        if (actionKind !== 'create' && actionKind !== 'update') {
          throw new Error(`Unknown skill action ${String(actionKind)}`)
        }
        if (actionKind === 'update' && typeof body.verifyBase !== 'function') {
          throw new Error('Missing learned skill base check.')
        }
        const creatorBotId = bot.id
        const extraIds = [...new Set(
          (Array.isArray(body.targetBotIds) ? body.targetBotIds : [])
            .filter(value => typeof value === 'string' && value.trim() !== '')
            .map(value => value.trim())
            .filter(id => id !== creatorBotId),
        )]
        const skillInput = body.skill ?? {}
        const resolveLiveRecipients = () => {
          const liveCreator = rt.botOf?.(creatorBotId) ?? state.bots?.[creatorBotId]
          if (!liveCreator || rt.deletingBots?.has?.(creatorBotId) === true) {
            throw new Error('The Bot that learned this skill is gone')
          }
          if (liveCreator.externalAccess === true) {
            throw new Error('External-access Bots cannot publish learned skills')
          }
          const liveExtras = []
          for (const targetId of extraIds) {
            const targetBot = rt.botOf?.(targetId) ?? state.bots?.[targetId]
            if (!targetBot || targetId.startsWith('session-dk-worker-') || rt.deletingBots?.has?.(targetId) === true) {
              throw new Error(`Teammate ${targetId} is no longer available`)
            }
            if (targetBot.externalAccess === true) {
              throw new Error(`${targetBot.name ?? targetBot.id} has external access enabled and cannot receive shared internal skills`)
            }
            liveExtras.push(targetBot)
          }
          return { liveCreator, recipients: [liveCreator, ...liveExtras] }
        }
        const resolveSkillCommitPlan = (liveCreator) => {
          const normName = validateCapabilityName(skillInput.name)
          const normDesc = String(skillInput.description ?? '').trim().slice(0, 2000)
          const normContent = String(skillInput.content ?? '').trim()
          if (typeof body.checkSecret === 'function') {
            body.checkSecret({ name: normName, description: normDesc, content: normContent })
          }
          const existingItem = own(ensureLibrary(), normName)
          if (actionKind === 'create' && body.allowSavedRecovery === true) {
            const canRecover = existingItem !== undefined
              && existingItem.kind === 'skill'
              && existingItem.createdBy === liveCreator.id
              && existingItem.description === normDesc
              && existingItem.content === normContent
            if (!canRecover) throw new Error(`${normName} changed since this was proposed`)
            body.checkQuota(existingItem.name)
            return { item: existingItem, previous: existingItem, recovered: true }
          }
          const { item, previous } = buildItemInput(
            { name: normName, kind: 'skill', description: normDesc, content: normContent },
            { botId: liveCreator.id, ui: false },
          )
          if (actionKind === 'create') {
            if (previous !== undefined) throw new Error(`A capability named ${item.name} exists now`)
          } else {
            if (!previous || previous.kind !== 'skill') throw new Error(`${item.name} changed since this was proposed`)
            if (!body.verifyBase(previous)) {
              throw new Error(`${item.name} changed since this was proposed`)
            }
          }
          body.checkQuota(item.name)
          return { item, previous, recovered: false }
        }
        const pre = resolveLiveRecipients()
        resolveSkillCommitPlan(pre.liveCreator)
        let activeTx = null
        let stagedTx = null
        let stagedSummary = null
        const revertTx = (tx) => {
          if (!tx) return
          const lib = ensureLibrary()
          if (!tx.recovered && lib[tx.item.name] === tx.item) {
            if (tx.previous !== undefined) lib[tx.item.name] = tx.previous
            else delete lib[tx.item.name]
          }
          for (const snap of tx.snapshots) {
            const { recipient } = snap
            if (snap.hadCapabilities) recipient.capabilities = snap.prevCapabilities
            else delete recipient.capabilities
            if (snap.hadGrants) recipient.extensionGrants = snap.prevGrants
            else delete recipient.extensionGrants
            if (snap.hadPending) recipient.pendingExtensionGrants = snap.prevPending
            else delete recipient.pendingExtensionGrants
          }
        }
        const applyTx = (tx) => {
          if (!tx.recovered) ensureLibrary()[tx.item.name] = tx.item
          for (const snap of tx.snapshots) {
            const { recipient } = snap
            if (snap.capsComputed) {
              recipient.capabilities = snap.capsComputed.nextCapabilities
              continue
            }
            const curCaps = Array.isArray(recipient.capabilities) ? recipient.capabilities : []
            const nextCapabilities = curCaps.includes(tx.item.name) ? curCaps : [...curCaps, tx.item.name]
            snap.capsComputed = { nextCapabilities }
            recipient.capabilities = nextCapabilities
          }
          for (const snap of tx.snapshots) {
            const { recipient } = snap
            if (snap.grantsComputed) {
              recipient.extensionGrants = snap.grantsComputed.nextGrants
              if (snap.grantsComputed.hasPending) recipient.pendingExtensionGrants = snap.grantsComputed.nextPending
              else if (Object.hasOwn(recipient, 'pendingExtensionGrants')) delete recipient.pendingExtensionGrants
              continue
            }
            const liveMember = extensionMembersForGrants(recipient.id).find(
              member => member?.kind === 'skill' && member.name === tx.item.name && member.capability === tx.item.name,
            )
            const liveDigest = liveMember ? extensionSourceDigest(liveMember) : undefined
            if (!liveMember
              || liveDigest === undefined
              || liveMember.description !== tx.item.description
              || liveMember.content !== tx.item.content) {
              throw new Error(`${tx.item.name} changed before authorization could be recorded`)
            }
            const nextGrants = applyExtensionGrantDecision(extensionDecisionRt(), recipient.id, {
              approve: [{ key: tx.item.name, kind: 'skill', capability: tx.item.name, name: tx.item.name, digest: liveDigest }],
            })
            recipient.extensionGrants = nextGrants
            if (decideExtensionMember(recipient, liveMember) !== true) {
              throw new Error(`${tx.item.name} could not be authorized for ${recipient.name ?? recipient.id}`)
            }
            const fresh = pendingRecordFor(recipient.id) ?? {}
            const hasPending = Object.keys(fresh).length > 0
            snap.grantsComputed = { nextGrants, hasPending, nextPending: fresh }
            if (hasPending) recipient.pendingExtensionGrants = fresh
            else if (Object.hasOwn(recipient, 'pendingExtensionGrants')) delete recipient.pendingExtensionGrants
          }
        }
        await commitMutation({
          syncRename: true,
          apply: ({ committing = false } = {}) => {
            if (committing && stagedTx !== null) {
              applyTx(stagedTx)
              activeTx = stagedTx
              return
            }
            const { liveCreator, recipients } = resolveLiveRecipients()
            const plan = resolveSkillCommitPlan(liveCreator)
            const snapshots = recipients.map(recipient => ({
              recipient,
              hadCapabilities: Object.hasOwn(recipient, 'capabilities'),
              prevCapabilities: recipient.capabilities,
              hadGrants: Object.hasOwn(recipient, 'extensionGrants'),
              prevGrants: recipient.extensionGrants,
              hadPending: Object.hasOwn(recipient, 'pendingExtensionGrants'),
              prevPending: recipient.pendingExtensionGrants,
              wasEmpty: (recipient.capabilities ?? []).length === 0,
            }))
            const tx = { ...plan, snapshots }
            try {
              applyTx(tx)
            } catch (error) {
              revertTx(tx)
              activeTx = null
              stagedTx = null
              throw error
            }
            stagedTx = tx
            activeTx = tx
            stagedSummary = {
              item: tx.item,
              recipients: recipients.map(entry => entry.id),
              recipientRefs: recipients,
              wasEmptyById: new Map(snapshots.map(s => [s.recipient.id, s.wasEmpty])),
            }
          },
          rollback: () => {
            const tx = activeTx
            activeTx = null
            revertTx(tx)
          },
          beforeCommit: () => {
            writeCheck()
            const { liveCreator, recipients } = resolveLiveRecipients()
            const plan = resolveSkillCommitPlan(liveCreator)
            if (stagedTx) {
              const sameIds = recipients.length === stagedTx.snapshots.length
                && recipients.every((r, idx) => r === stagedTx.snapshots[idx].recipient && r.id === stagedTx.snapshots[idx].recipient.id)
              if (!sameIds
                || plan.recovered !== stagedTx.recovered
                || plan.item.name !== stagedTx.item.name
                || plan.item.description !== stagedTx.item.description
                || plan.item.content !== stagedTx.item.content) {
                throw new Error(`${plan.item.name} changed before commit`)
              }
            }
          },
        })
        const finalSummary = stagedSummary
        if (finalSummary) {
          for (const recipient of finalSummary.recipientRefs) {
            if (finalSummary.wasEmptyById.get(recipient.id) && (recipient.capabilities ?? []).length > 0) {
              try {
                await trackBotAgents(recipient)
                void scheduleReconcile()
              } catch (error) {
                rt.warn?.('ds-bot: post-commit capability track failed for %s: %s', recipient.id, error?.message ?? error)
              }
            }
          }
          try {
            await syncPendingExtensions()
          } catch (error) {
            rt.warn?.('ds-bot: post-commit extension sync failed: %s', error?.message ?? error)
          }
          for (const recipient of finalSummary.recipientRefs) {
            try {
              notifyExtensionGrantChange(recipient)
            } catch (error) {
              rt.warn?.('ds-bot: post-commit grant notify failed for %s: %s', recipient.id, error?.message ?? error)
            }
          }
        }
        return { item: finalSummary?.item, recipients: finalSummary?.recipients ?? [] }
      }
      return withBotLockIfAvailable(bot.id, async () => {
        const liveBot = resolveExtensionBot(body)
        const approve = Array.isArray(body.approve) ? body.approve : []
        const deny = Array.isArray(body.deny) ? body.deny : []
        const revokeAll = body.action === 'revoke-all'
        if (!revokeAll && approve.length === 0 && deny.length === 0) {
          return { botId: liveBot.id, grants: publicExtensionGrants(liveBot.extensionGrants ?? { version: 1, members: {} }), summary: rt.extensionGrantSummary?.(liveBot.id) }
        }
        const snap = snapshotBotGrantState(liveBot)
        let next
        if (revokeAll) {
          const keep = new Set(Array.isArray(body.keep) ? body.keep : [])
          const members = Object.entries(plainExtensionGrants(liveBot.extensionGrants).members)
          next = extensionGrantsWithMembers(liveBot, Object.fromEntries(members.filter(([key]) => keep.has(key))))
        } else {
          next = applyExtensionGrantDecision(extensionDecisionRt(), liveBot.id, { approve, deny })
        }
        let reconciled = null
        await commitMutation({
          apply: () => {
            // Apply then refresh the pending map synchronously: a grant change
            // can never leave a stale pending row behind (and vice versa).
            if (revokeAll) delete liveBot.approvedCapabilitySources
            liveBot.extensionGrants = next
            const fresh = pendingRecordFor(liveBot.id) ?? {}
            if (Object.keys(fresh).length > 0) liveBot.pendingExtensionGrants = fresh
            else if (Object.hasOwn(liveBot, 'pendingExtensionGrants')) delete liveBot.pendingExtensionGrants
            if (!revokeAll && approve.length > 0) {
              reconciled?.rollback?.()
              reconciled = reconcileBotProposals(rt, liveBot.id)
            }
          },
          rollback: () => {
            restoreAutoApproveSnapshot(snap)
            reconciled?.rollback?.()
            reconciled = null
          },
        })
        reconciled?.notify?.()
        notifyExtensionGrantChange(liveBot)
        return { botId: liveBot.id, grants: publicExtensionGrants(next), summary: rt.extensionGrantSummary?.(liveBot.id) }
      })
    })
  }
  const notifyExtensionGrantChange = (bot) => {
    if (!bot?.id) return
    const sessions = new Set()
    if (typeof bot.sessionId === 'string' && bot.sessionId !== '') sessions.add(bot.sessionId)
    for (const room of Object.values(state.rooms ?? {})) {
      const sid = room?.sessions?.[bot.id]
      if (typeof sid === 'string' && sid !== '') sessions.add(sid)
    }
    for (const task of activeTasksOf(bot)) {
      if (typeof task?.sessionId === 'string' && task.sessionId !== '') sessions.add(task.sessionId)
    }
    for (const sid of sessions) rt.onBotSkillsChanged?.(sid)
    bumpBotSessionEpochs(rt, [bot.id], 'extension-grants-changed')
    rt.reapplyToolMasks?.()
    rt.inboxChanged?.()
  }
  rt.extensionGrantsDecide = extensionGrantsDecide
  let secretsRev = 0
  let lastReconcileFingerprint = null
  const capabilityFingerprint = () => JSON.stringify([
    secretsRev,
    state.capabilities?.items,
    state.capabilities?.disabledNames,
    Object.values(state.bots ?? {}).map(bot => [
      bot.id,
      bot.sessionId,
      bot.capabilities,
      bot.approvedCapabilitySources,
      bot.extensionGrants,
      activeTasksOf(bot).map(task => task.sessionId),
    ]),
    Object.values(state.rooms ?? {}).map(room => [room.id, room.sessions]),
  ])
  const secretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    secretsRev += 1
    secretsChanged?.()
    if (loadingSecrets === 0) void scheduleReconcile()
  }
  rt.capabilitiesStateSaved = () => {
    const fingerprint = capabilityFingerprint()
    if (fingerprint === lastReconcileFingerprint) return
    void scheduleReconcile()
  }
  // Creation waits for these listeners, so a new Agent's first request already has its
  // tools and skill catalog. agent/pre-step is too late: a step assembles its tools first.
  ctx.on('agent/created', async function prepareCapabilities({ agent, signal }) {
    trackAgent(agent)
    try {
      signal?.throwIfAborted?.()
      await rt.load()
      signal?.throwIfAborted?.()
      const bot = botOfSession(agent.session.id)
      const sessionId = agent.session.id
      if ((bot?.capabilities ?? []).length > 0) await prepare(agent, sessionId)
    } catch (error) {
      rt.warn('ds-bot: capability load failed: %s', error)
    }
  })
  ctx.effect(() => {
    void rt.load().then(async () => {
      for (const bot of Object.values(state.bots)) {
        if ((bot.capabilities ?? []).length > 0) await trackBotAgents(bot, { liveOnly: true })
      }
      await scheduleReconcile()
    }).catch(error => rt.warn('ds-bot: capability startup failed: %s', error))
    return async () => {
      stopped = true
      offReleased?.()
      offArchived?.()
      const live = [...mounts.values()]
      mounts.clear()
      agents.clear()
      sessionStatuses.clear()
      statusesCache = undefined
      await Promise.all(live.flatMap(agentMounts => [...agentMounts.values()].map(disposeMount)))
    }
  }, 'ds-bot: capabilities')
  const SECRET_FLAG_RE = /^--?(?:token|api[-_]?key|key|secret|password|auth|bearer)$/i
  const sanitizeUrlDisplay = (rawUrl) => {
    const raw = String(rawUrl ?? '').trim()
    if (!raw) return ''
    try {
      const parsed = new URL(raw)
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
    } catch {
      return raw.replace(/\?.*$/, '').replace(/#.*$/, '')
    }
  }
  const sanitizeArgToken = (raw, prevRaw) => {
    let text = String(raw ?? '')
    if (typeof prevRaw === 'string' && SECRET_FLAG_RE.test(prevRaw.trim())) return '[redacted]'
    text = text.replace(/secret-ref:[0-9a-f]{32}/gi, '[secret-ref]')
    const eqMatch = /^(--?[a-z0-9_.-]+=)(.+)$/i.exec(text)
    if (eqMatch) return `${eqMatch[1]}[redacted]`
    if (/^https?:\/\//i.test(text)) text = sanitizeUrlDisplay(text)
    return typeof rt.redactSecrets === 'function' ? rt.redactSecrets(text) : text
  }
  const clipPreview = (text, max = 200) => {
    const clean = String(text ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
  }
  const buildSharedCapabilityPreview = (item, { attach = false, action = 'use', existingTools = [], willApproveStdio = false } = {}) => {
    const scopeParts = []
    if (item.kind === 'mcp' && item.transport === 'stdio') {
      const safeArgs = (Array.isArray(item.args) ? item.args : []).map((arg, idx, arr) => sanitizeArgToken(arg, idx > 0 ? arr[idx - 1] : undefined))
      const cmdLine = [String(item.command ?? '').trim(), ...safeArgs].filter(Boolean).join(' ')
      const envKeys = Object.keys(item.env ?? {})
      if (envKeys.length > 0) scopeParts.push(`env keys: ${envKeys.join(', ')} (values hidden)`)
      if (existingTools.length > 0) scopeParts.push(`tools: ${existingTools.join(', ')}`)
      if (willApproveStdio) scopeParts.push('approves local stdio MCP')
      if (action === 'save') scopeParts.push(attach ? 'saves & attaches' : 'saves to shared library')
      return {
        source: clipPreview(`stdio: ${cmdLine}`),
        scope: clipPreview(scopeParts.join(' · ') || (action === 'save' ? 'saves to shared library' : 'enabled')),
      }
    }
    if (item.kind === 'mcp') {
      const headerKeys = Object.keys(item.headers ?? {})
      if (headerKeys.length > 0) scopeParts.push(`header keys: ${headerKeys.join(', ')} (values hidden)`)
      if (existingTools.length > 0) scopeParts.push(`tools: ${existingTools.join(', ')}`)
      if (action === 'save') scopeParts.push(attach ? 'saves & attaches' : 'saves to shared library')
      return {
        source: clipPreview(`http: ${sanitizeUrlDisplay(item.url)}`),
        scope: clipPreview(scopeParts.join(' · ') || (action === 'save' ? 'saves to shared library' : 'enabled')),
      }
    }
    if (item.description) scopeParts.push(clipPreview(item.description, 120))
    if (action === 'save') scopeParts.push(attach ? 'saves & attaches' : 'saves to shared library')
    return {
      source: 'shared skill',
      scope: clipPreview(scopeParts.join(' · ') || 'enabled'),
    }
  }
  const sharedItemShape = item => ({
    name: item.name,
    kind: item.kind,
    transport: item.transport ?? null,
    command: item.command ?? null,
    args: Array.isArray(item.args) ? item.args : null,
    env: item.env && typeof item.env === 'object' ? item.env : null,
    url: item.url ?? null,
    headers: item.headers && typeof item.headers === 'object' ? item.headers : null,
    content: typeof item.content === 'string' ? item.content : null,
    items: Array.isArray(item.items) ? item.items : null,
  })
  const sharedCapabilityDigest = (item, extra = {}) => {
    const text = canonicalJson({ v: 1, ...sharedItemShape(item), ...extra }, { omitUndefined: true })
    if (text === undefined) return undefined
    return createHash('sha256').update(text).digest('hex')
  }
  const collectSecretRefsInBody = (body) => {
    const refs = new Set()
    const scan = (raw) => {
      if (typeof raw !== 'string') return
      for (const [ref] of matchSecretRefs(raw)) refs.add(ref)
    }
    if (!body || body.kind !== 'mcp') return []
    const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    if (transport === 'stdio') {
      if (Array.isArray(body.args)) for (const arg of body.args) scan(arg)
      if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
        for (const val of Object.values(body.env)) scan(val)
      }
    } else {
      scan(body.url)
      if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
        for (const val of Object.values(body.headers)) scan(val)
      }
    }
    return [...refs]
  }
  const existingToolsForCapability = (botId, leafNames) => {
    const names = new Set()
    for (const mount of activeMountsForBot(botId)) {
      if (!leafNames.includes(mount.name)) continue
      for (const toolName of mount.tools ?? []) names.add(toolName)
    }
    if (botId) {
      for (const member of extensionMembersForGrants(botId)) {
        if (member.kind === 'mcp-tool' && leafNames.includes(member.capability)) names.add(member.toolName)
      }
    }
    return [...names].sort()
  }
  const sharedCapabilityMeta = (capabilityId, { targetBot } = {}) => {
    const parsed = parseSharedCapabilityId(capabilityId)
    if (!parsed) return undefined
    const lib = library()
    const item = own(lib, parsed.name)
    if (!item || item.kind !== parsed.sharedKind) return undefined
    const leafNames = [item.name]
    const blockedSet = teamDisabledNames()
    const blocked = blockedSet.has(item.name)
    const effectiveMode = 'always'
    const willApproveStdio = item.kind === 'mcp' && item.transport === 'stdio' && item.approved !== true
    const botId = targetBot?.id
    const hasCap = Array.isArray(targetBot?.capabilities) && targetBot.capabilities.includes(item.name)
    let alreadyReady = Boolean(hasCap && !willApproveStdio && !blocked)
    if (alreadyReady && botId) {
      const byItem = sessionStatuses.get(botId)
      if ([...(byItem?.get(item.name)?.values() ?? [])].some(st => st.state === 'needs-approval')) {
        alreadyReady = false
      }
      if (alreadyReady) {
        const summary = extensionGrantSummary(extensionGrantRt(), botId)
        if ((summary?.pending ?? []).some(entry => entry.capability === item.name)) {
          alreadyReady = false
        }
      }
      if (alreadyReady) {
        const members = extensionMembersForGrants(botId).filter(member => member.capability === item.name)
        if (members.some(member => decideExtensionMember(targetBot, member) !== true)) {
          alreadyReady = false
        }
        const grantedMembers = targetBot?.extensionGrants?.members ?? {}
        if (item.kind === 'mcp') {
          const hasGrant = Object.values(grantedMembers).some(entry => entry?.capability === item.name && entry?.kind === 'mcp-tool')
          const isReady = [...(byItem?.get(item.name)?.values() ?? [])].some(st => st.state === 'ready')
          if (!hasGrant && !isReady) {
            alreadyReady = false
          }
        }
      }
    }
    const existingTools = existingToolsForCapability(botId, leafNames)
    const identity = sharedCapabilityDigest(item, { action: 'use' })
    const preview = buildSharedCapabilityPreview(item, {
      action: 'use',
      existingTools,
      willApproveStdio,
    })
    return {
      item,
      parsed,
      leafNames,
      effectiveMode,
      blocked,
      alreadyReady,
      willApproveStdio,
      preview,
      identity,
    }
  }
  const validateSharedCapabilitySave = async (body, { botId, targetBotId, attach = false } = {}) => {
    await rt.load()
    const input = structuredClone(body ?? {})
    const { item, previous } = buildItemInput(input, { botId, ui: false, humanApproved: false })
    if (attach) {
      const attachTargetId = targetBotId || botId
      resolveAttachTarget({ attachToBotId: attachTargetId }, { botId, ui: false })
    }
    const uniqueRefs = collectSecretRefsInBody(input)
    if (uniqueRefs.length > 0) {
      if (typeof rt.secrets?.validateRefs !== 'function') {
        throw new Error('Secret references can only be validated by a Bot.')
      }
      if (rt.secretStoreStatus?.().locked) {
        throw new Error('The secrets store is locked. Unlock it to use secret references.')
      }
      await rt.secrets.validateRefs(uniqueRefs, { botId })
    }
    const previousUpdatedAt = previous?.updatedAt ?? null
    const willApproveStdio = item.kind === 'mcp' && item.transport === 'stdio'
    return {
      item,
      previous,
      previousUpdatedAt,
      preview: buildSharedCapabilityPreview(item, {
        attach: Boolean(attach),
        action: 'save',
        willApproveStdio,
      }),
      identity: sharedCapabilityDigest(item, {
        action: 'save',
        attach: Boolean(attach),
        previousUpdatedAt,
      }),
    }
  }
  const applyApprovedSharedDelta = async ({ targetBotId, sessionId, requestedBy, saveItems = [], useItems = [] } = {}) => {
    await rt.load()
    const targetBot = rt.botOf(targetBotId) ?? state.bots?.[targetBotId]
    if (!targetBot) throw new Error(`Unknown Bot: ${targetBotId}`)
    const botSnap = {
      ...snapshotBotGrantState(targetBot),
      hadCapabilities: Object.hasOwn(targetBot, 'capabilities'),
      prevCapabilities: Array.isArray(targetBot.capabilities) ? [...targetBot.capabilities] : targetBot.capabilities,
    }
    const itemSnapshots = new Map()
    const snapItem = (name) => {
      if (itemSnapshots.has(name)) return
      const lib = ensureLibrary()
      const had = Object.hasOwn(lib, name)
      const value = had ? structuredClone(lib[name]) : undefined
      itemSnapshots.set(name, { had, value })
    }
    const createdSecrets = []
    // Pin the reviewed MCP before yielding to asynchronous tool discovery.
    const reviewed = new Map()
    const stale = name => Object.assign(new Error(`The source of ${name} changed during approval.`), { code: 'bot/stale', status: 409 })
    const rememberSource = item => {
      const hash = item.kind === 'mcp' ? mcpSourceHash(item, targetBot) : undefined
      if (item.kind === 'mcp' && !hash) throw stale(item.name)
      reviewed.set(item.name, hash)
    }
    const checkSources = () => {
      const lib = library()
      const blocked = teamDisabledNames()
      for (const [name, hash] of reviewed) {
        if (!hash) continue
        const item = own(lib, name)
        if (item?.kind !== 'mcp' || mcpSourceHash(item, targetBot) !== hash
          || !targetBot.capabilities?.includes(name) || blocked.has(name)
          || (item.transport === 'stdio' && item.approved !== true)) throw stale(name)
      }
    }
    const leafStdioSet = new Set()
    let rolledBack = false

    const restoreBotSnap = () => {
      if (botSnap.hadCapabilities) targetBot.capabilities = botSnap.prevCapabilities
      else delete targetBot.capabilities
      restoreAutoApproveSnapshot(botSnap)
    }
    const rollback = async ({ staleSource = false } = {}) => {
      if (rolledBack) return
      rolledBack = true
      await serializeMutation(async () => {
        // An edit during discovery belongs to the editor, not this approval.
        const currentSnapshots = [...itemSnapshots].filter(([name, snap]) => snap.written && own(ensureLibrary(), name) === snap.written)
        const restoreAll = () => {
          const lib = ensureLibrary()
          for (const [name, snap] of currentSnapshots) {
            if (snap.had) lib[name] = structuredClone(snap.value)
            else delete lib[name]
          }
          if (staleSource) {
            // No grants were committed yet. Keep concurrent revocations and
            // undo only the attachments added by this approval.
            targetBot.capabilities = (targetBot.capabilities ?? []).filter(name =>
              !reviewed.has(name) || botSnap.prevCapabilities?.includes(name))
          } else {
            restoreBotSnap()
          }
        }
        try {
          await commitMutation({ apply: restoreAll, rollback: () => {} })
        } catch (error) {
          rt.warn?.('ds-bot: shared capability approval rollback failed: %s', error?.message ?? error)
        }
      })
      for (const secretName of createdSecrets) {
        if (Object.values(ensureLibrary()).some(item => item?.ownedSecrets?.includes(secretName))) continue
        await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
      }
      rt.syncScopedSession?.(sessionId)
      rt.syncScopedSession?.(rt.chatOf?.(targetBot.id))
      rt.reapplyToolMasks?.()
    }

    try {
      // Stage 1: apply save_capability items (with humanApproved=true so stdio MCPs are immediately runnable).
      for (const entry of saveItems) {
        const draft = entry?.saveDraft
        if (!draft || !draft.body) throw new Error(`Missing save draft for ${entry?.capability ?? 'capability'}.`)
        const saveName = String(draft.body.name ?? '').trim()
        snapItem(saveName)
        const prevOwned = Array.isArray(own(ensureLibrary(), saveName)?.ownedSecrets)
          ? [...own(ensureLibrary(), saveName).ownedSecrets]
          : []
        const attach = draft.attach === true
        const saveBody = {
          ...structuredClone(draft.body),
          ...(attach ? { attachToBotId: targetBot.id } : {}),
        }
        const savedItem = await capabilitySave(saveBody, {
          botId: draft.requestedBy ?? requestedBy,
          humanApproved: true,
        })
        itemSnapshots.get(saveName).written = savedItem
        for (const secretName of savedItem?.ownedSecrets ?? []) {
          if (!prevOwned.includes(secretName)) createdSecrets.push(secretName)
        }
        if (attach) rememberSource(savedItem)
      }

      // Stage 2: atomically flip approved=true on leaf stdio MCPs and attach use items.
      if (useItems.length > 0) {
        await serializeMutation(async () => {
          await rt.load()
          writeCheck()
          const lib = library()
          const savedLib = ensureLibrary()
          const resolvedUse = []
          for (const entry of useItems) {
            const parsed = parseSharedCapabilityId(entry.capability)
            if (!parsed) throw new Error(`Invalid shared capability id: ${entry.capability}`)
            const item = own(lib, parsed.name)
            if (!item || item.kind !== parsed.sharedKind) throw new Error(`No capability named ${parsed.name}.`)
            if (entry.identity !== undefined && sharedCapabilityDigest(item, { action: 'use' }) !== entry.identity) throw stale(item.name)
            const savedLeaf = own(savedLib, item.name)
            if (savedLeaf?.kind === 'mcp' && savedLeaf.transport === 'stdio' && savedLeaf.approved !== true) {
              snapItem(item.name)
              itemSnapshots.get(item.name).written = savedLeaf
              leafStdioSet.add(item.name)
            }
            rememberSource(item)
            resolvedUse.push(item)
          }
          const now = Date.now()
          const prevCaps = Array.isArray(targetBot.capabilities) ? [...targetBot.capabilities] : []
          const hadCaps = Object.hasOwn(targetBot, 'capabilities')
          const nextCaps = [...prevCaps]
          for (const item of resolvedUse) {
            if (!nextCaps.includes(item.name)) nextCaps.push(item.name)
          }
          const leafBefore = [...leafStdioSet].map((leaf) => {
            const row = own(savedLib, leaf)
            return { row, approved: row?.approved, updatedAt: row?.updatedAt }
          })
          await commitMutation({
            apply: () => {
              for (const { row } of leafBefore) {
                if (!row) continue
                row.approved = true
                row.updatedAt = now
              }
              targetBot.capabilities = nextCaps
            },
            rollback: () => {
              for (const snap of leafBefore) {
                if (!snap.row) continue
                snap.row.approved = snap.approved
                snap.row.updatedAt = snap.updatedAt
              }
              if (hadCaps) targetBot.capabilities = prevCaps
              else delete targetBot.capabilities
            },
          })
        })
      }

      // Stage 3: synchronously mount & discover tools on the calling session (and foreground if needed).
      let stage3TimedOut = false
      if (reviewed.size > 0) {
        await trackBotAgents(targetBot, { liveOnly: true })
        const targetAgents = new Map()
        const tryAddAgent = async (sid, allowResolve) => {
          if (typeof sid !== 'string' || sid === '') return
          if (botOfSession(sid)?.id !== targetBot.id) return
          if (rt.externalPastOwners?.has?.(sid) === true || rt.pastOwners?.has?.(sid) === true) return
          const live = liveAgentsService()?.get(sid)
          if (live) {
            targetAgents.set(sid, live)
            return
          }
          if (allowResolve && typeof rt.resolveAgent === 'function') {
            const resolved = await rt.resolveAgent(sid).catch(() => undefined)
            if (resolved) targetAgents.set(sid, resolved)
          }
        }
        await tryAddAgent(sessionId, true)
        const fgId = typeof rt.chatOf === 'function' ? rt.chatOf(targetBot.id) : undefined
        if (fgId && fgId !== sessionId) {
          await tryAddAgent(fgId, targetAgents.size === 0)
        }
        const timeoutMs = rt.capabilityEnsureTimeoutMs ?? ENSURE_TIMEOUT_MS
        for (const agent of targetAgents.values()) {
          trackAgent(agent)
          let timer
          const completed = await Promise.race([
            reconcileOne(agent).then(() => true),
            new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false) }),
          ]).finally(() => clearTimeout(timer))
          if (!completed) stage3TimedOut = true
        }
      }

      // Stage 4: auto-grant extensionGrants ONLY for newly approved leaf capabilities.
      const grantedTools = []
      const grantedSkills = []
      if (reviewed.size > 0) {
        await serializeMutation(async () => {
          await rt.load()
          writeCheck()
          checkSources()
          const denied = new Set(deniedMcpTools(targetBot))
          const candidates = extensionMembersForGrants(targetBot.id)
            .filter(member => reviewed.has(member.capability) && !denied.has(member.toolName))
          const approveEntries = []
          for (const member of candidates) {
            const key = extensionMemberKey(member)
            const digest = extensionSourceDigest(member)
            if (!key || !digest) continue
            approveEntries.push({
              key,
              kind: member.kind,
              capability: member.capability,
              ...(member.kind === 'skill' ? { name: member.name } : { toolName: member.toolName }),
              digest,
            })
            if (member.kind === 'mcp-tool') grantedTools.push(key)
            else if (member.kind === 'skill') grantedSkills.push(key)
          }
          const snap = snapshotBotGrantState(targetBot)
          const sources = { ...targetBot.approvedCapabilitySources }
          for (const [name, hash] of reviewed) if (hash) sources[name] = hash
          let nextGrants = targetBot.extensionGrants
          if (approveEntries.length > 0) {
            const computed = applyExtensionGrantDecision(extensionDecisionRt(), targetBot.id, { approve: approveEntries })
            const attachedLeaves = expandCapabilityNames(targetBot.capabilities ?? [], library())
            const prevMembers = snap.prevGrants?.members ?? {}
            const mergedMembers = { ...computed.members }
            for (const [k, v] of Object.entries(prevMembers)) {
              if (!Object.hasOwn(mergedMembers, k) && v && !reviewed.has(v.capability) && attachedLeaves.has(v.capability)) {
                mergedMembers[k] = v
              }
            }
            nextGrants = extensionGrantsWithMembers(targetBot, mergedMembers)
          }
          await commitMutation({
            beforeCommit: checkSources,
            apply: () => {
              if (Object.keys(sources).length) targetBot.approvedCapabilitySources = sources
              if (approveEntries.length > 0) targetBot.extensionGrants = nextGrants
              const fresh = pendingRecordFor(targetBot.id) ?? {}
              if (Object.keys(fresh).length > 0) targetBot.pendingExtensionGrants = fresh
              else if (Object.hasOwn(targetBot, 'pendingExtensionGrants')) delete targetBot.pendingExtensionGrants
            },
            rollback: () => restoreAutoApproveSnapshot(snap),
          })
        })
      }

      const mountErrors = []
      const byItem = sessionStatuses.get(targetBot.id)
      for (const leaf of reviewed.keys()) {
        const statuses = [...(byItem?.get(leaf)?.values() ?? [])]
        const err = statuses.find(st => st.state === 'error')
        if (err) mountErrors.push(`${leaf}: ${err.error || 'error'}`)
        else if (statuses.some(st => st.state === 'connecting') || (stage3TimedOut && !statuses.some(st => st.state === 'ready'))) {
          mountErrors.push(`${leaf}: still connecting (timed out waiting for tool discovery)`)
        }
      }
      if (typeof sessionId === 'string' && sessionId !== '') {
        rt.syncScopedSession?.(sessionId)
        rt.onBotSkillsChanged?.(sessionId)
      }
      const fgId = typeof rt.chatOf === 'function' ? rt.chatOf(targetBot.id) : undefined
      if (fgId && fgId !== sessionId) {
        rt.syncScopedSession?.(fgId)
      }
      notifyExtensionGrantChange(targetBot)
      return {
        grantedTools: [...new Set(grantedTools)].sort(),
        grantedSkills: [...new Set(grantedSkills)].sort(),
        mountErrors,
        rollback,
      }
    } catch (error) {
      await rollback({ staleSource: error?.code === 'bot/stale' })
      throw error
    }
  }

  // Team Enabled Capability Pool admission check for a shared library item (including builtin packs).
  const isSharedCapabilityPoolAdmitted = (name, seen = new Set()) => {
    const clean = typeof name === 'string' ? name.trim() : ''
    if (clean === '') return { admitted: false, code: 'missing', reason: 'Capability name is required.' }
    if (seen.has(clean)) return { admitted: false, code: 'cycle', reason: `Capability pack "${clean}" contains a cycle.` }
    const item = own(library(), clean)
    if (!item || (item.kind !== 'mcp' && item.kind !== 'skill' && item.kind !== 'pack')) {
      return { admitted: false, code: 'missing', reason: `No capability named ${clean}.` }
    }
    if (teamDisabledNames().has(clean) || item.disabled === true) {
      return {
        admitted: false,
        code: 'disabled',
        item,
        reason: `${clean} is globally disabled by the team and cannot be provisioned directly.`,
      }
    }
    if (item.kind === 'pack') {
      const rawMembers = Array.isArray(item.capabilities)
        ? item.capabilities
        : (Array.isArray(item.items) ? item.items : [])
      const members = rawMembers
        .filter(entry => typeof entry === 'string' && entry.trim() !== '')
        .map(entry => entry.trim())
      if (members.length === 0) {
        return { admitted: false, code: 'empty-pack', item, reason: `Capability pack "${clean}" has no member capabilities.` }
      }
      const nextSeen = new Set(seen)
      nextSeen.add(clean)
      const expandedNames = []
      const seenExpanded = new Set()
      for (const member of members) {
        const sub = isSharedCapabilityPoolAdmitted(member, nextSeen)
        if (!sub.admitted) return sub
        const subExpanded = Array.isArray(sub.expandedNames) ? sub.expandedNames : [member]
        for (const leaf of subExpanded) {
          if (!seenExpanded.has(leaf)) { seenExpanded.add(leaf); expandedNames.push(leaf) }
        }
      }
      if (expandedNames.length === 0) {
        return { admitted: false, code: 'empty-pack', item, reason: `Capability pack "${clean}" has no member capabilities.` }
      }
      return { admitted: true, item, expandedNames }
    }
    if (item.kind === 'mcp' && item.transport !== 'streamable-http' && item.approved !== true) {
      return {
        admitted: false,
        code: 'unapproved',
        item,
        reason: `Local stdio MCP "${clean}" is not approved yet and requires manual user confirmation.`,
      }
    }
    return { admitted: true, item, expandedNames: [clean] }
  }

  const expandProvisionNames = (rawNames, seen = new Set(), out = []) => {
    for (const raw of Array.isArray(rawNames) ? rawNames : []) {
      const name = typeof raw === 'string' ? raw.trim() : ''
      if (!name || seen.has(name)) continue
      const item = own(library(), name)
      const members = item?.kind === 'pack'
        ? (Array.isArray(item.capabilities) ? item.capabilities : (Array.isArray(item.items) ? item.items : undefined))
        : undefined
      if (members !== undefined) {
        seen.add(name)
        expandProvisionNames(members, seen, out)
      } else {
        seen.add(name)
        out.push(name)
      }
    }
    return out
  }

  // Direct, card-free provisioning of admitted shared library capabilities by
  // the singleton Chief onto an ordinary Bot. Validates every item before
  // mutating, records source hashes & extensionGrants, mounts on live sessions
  // (including active background task sessions), and refreshes masks/skills.
  const directProvisionCapabilities = async (targetBotId, rawNames, { actorId, sessionId, dryRun = false } = {}) => {
    if (!actorId || !rt.isMain?.(actorId)) {
      throw new Error('Only the Chief coordinator can directly provision capabilities.')
    }
    if (typeof sessionId === 'string' && (rt.externalOwners?.has?.(sessionId) === true || rt.externalPastOwners?.has?.(sessionId) === true)) {
      throw new Error('External sessions cannot directly provision capabilities.')
    }
    if (!targetBotId || rt.isMain?.(targetBotId)) {
      throw new Error('Chief cannot directly provision shared capabilities onto itself.')
    }
    const cleanNames = expandProvisionNames(rawNames)
    if (cleanNames.length === 0) {
      return {
        ...(dryRun ? { ok: true, cleanNames: [] } : {}),
        attached: [],
        alreadyAttached: [],
        bot: rt.botOf?.(targetBotId)?.name ?? targetBotId,
        grantedTools: [],
        grantedSkills: [],
      }
    }
    let targetBot
    const attached = []
    const alreadyAttached = []
    const snaps = []
    const itemsByName = new Map()
    let reconciled = null
    await serializeMutation(async () => withBotLockIfAvailable(targetBotId, async () => {
      await rt.load()
      writeCheck()
      targetBot = rt.botOf?.(targetBotId) ?? state.bots?.[targetBotId]
      if (!targetBot) throw new Error(`Unknown Bot: ${targetBotId}`)
      const blocked = teamDisabledNames()
      for (const name of (Array.isArray(rawNames) ? rawNames : [])) {
        const clean = typeof name === 'string' ? name.trim() : ''
        if (!clean) continue
        const check = isSharedCapabilityPoolAdmitted(clean)
        if (!check.admitted) throw new Error(check.reason)
      }
      for (const name of cleanNames) {
        const check = isSharedCapabilityPoolAdmitted(name)
        if (!check.admitted) throw new Error(check.reason)
        const item = check.item
        if (blocked.has(name)) throw new Error(`${name} is globally disabled by the team and cannot be provisioned directly.`)
        if (item.kind === 'mcp' && targetBot.approvedCapabilitySources && Object.hasOwn(targetBot.approvedCapabilitySources, name)) {
          const liveHash = mcpSourceHash(item, targetBot)
          if (!liveHash || targetBot.approvedCapabilitySources[name] !== liveHash) {
            throw new Error(`MCP "${name}" source changed since prior approval and requires manual user confirmation.`)
          }
        }
        itemsByName.set(name, item)
      }
      if (dryRun) return
      const hadCaps = Object.hasOwn(targetBot, 'capabilities')
      const prevCaps = Array.isArray(targetBot.capabilities) ? [...targetBot.capabilities] : targetBot.capabilities
      const nextCaps = Array.isArray(targetBot.capabilities) ? [...targetBot.capabilities] : []
      for (const name of cleanNames) {
        if (nextCaps.includes(name)) alreadyAttached.push(name)
        else { nextCaps.push(name); attached.push(name) }
      }
      const grantSnap = snapshotBotGrantState(targetBot)
      snaps.push(grantSnap)
      await commitMutation({
        apply: () => {
          targetBot.capabilities = nextCaps
          for (const name of cleanNames) {
            const computed = computeAutoApproveForBot(targetBot, itemsByName.get(name))
            if (computed) applyAutoApproveSnapshot({ bot: targetBot, computed })
          }
          reconciled?.rollback?.()
          reconciled = reconcileBotProposals(rt, targetBot.id)
        },
        rollback: () => {
          if (hadCaps) targetBot.capabilities = prevCaps
          else delete targetBot.capabilities
          restoreAutoApproveSnapshot(grantSnap)
          reconciled?.rollback?.()
          reconciled = null
        },
      })
    }))

    if (dryRun) {
      return { ok: true, cleanNames, bot: targetBot?.name ?? targetBotId }
    }

    // Mount on live sessions of the target Bot (DM, groups, active task sessions).
    const liveIds = new Set()
    const fgId = typeof rt.chatOf === 'function' ? rt.chatOf(targetBot.id) : undefined
    if (fgId) liveIds.add(fgId)
    for (const room of Object.values(state.rooms ?? {})) {
      const sid = room?.sessions?.[targetBot.id]
      if (sid) liveIds.add(sid)
    }
    if (rt.taskOwners && typeof rt.taskOwners.entries === 'function') {
      for (const [sid, owner] of rt.taskOwners.entries()) {
        if (owner?.botId === targetBot.id) liveIds.add(sid)
      }
    }
    await trackBotAgents(targetBot, { liveOnly: true })
    const liveMap = liveAgentsService()
    const timeoutMs = rt.capabilityEnsureTimeoutMs ?? ENSURE_TIMEOUT_MS
    for (const sid of liveIds) {
      if (rt.pastOwners?.has?.(sid) === true || rt.externalPastOwners?.has?.(sid) === true) continue
      const live = liveMap?.get?.(sid)
      if (!live) continue
      trackAgent(live)
      let timer
      await Promise.race([
        reconcileOne(live).catch(() => {}),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) }),
      ]).finally(() => clearTimeout(timer))
    }

    // Refresh grants for any MCP tools discovered synchronously during mount.
    const grantedTools = []
    const grantedSkills = []
    await serializeMutation(async () => withBotLockIfAvailable(targetBotId, async () => {
      await rt.load()
      writeCheck()
      const liveBot = rt.botOf?.(targetBotId) ?? state.bots?.[targetBotId]
      if (!liveBot) return
      const blocked = teamDisabledNames()
      const snap = snapshotBotGrantState(liveBot)
      let changed = false
      await commitMutation({
        apply: () => {
          for (const name of cleanNames) {
            if (blocked.has(name)) continue
            const item = own(library(), name)
            if (!item || (item.kind === 'mcp' && item.transport !== 'streamable-http' && item.approved !== true)) continue
            const computed = computeAutoApproveForBot(liveBot, item)
            if (!computed) continue
            applyAutoApproveSnapshot({ bot: liveBot, computed })
            changed = true
          }
        },
        rollback: () => restoreAutoApproveSnapshot(snap),
      })
      if (changed) {
        for (const member of extensionMembersForGrants(liveBot.id)) {
          if (!cleanNames.includes(member.capability)) continue
          if (member.kind === 'mcp-tool') grantedTools.push(extensionMemberKey(member))
          else if (member.kind === 'skill') grantedSkills.push(extensionMemberKey(member))
        }
      }
    }))

    for (const sid of liveIds) {
      rt.syncScopedSession?.(sid)
      rt.onBotSkillsChanged?.(sid)
      const live = liveMap?.get?.(sid)
      if (live && typeof rt.syncBotSkillsScope === 'function') {
        await rt.syncBotSkillsScope(live, { awaitReady: true }).catch(() => {})
      }
    }
    rt.reapplyToolMasks?.()
    notifyExtensionGrantChange(targetBot)
    reconciled?.notify?.()
    void scheduleReconcile()
    return {
      attached,
      alreadyAttached,
      bot: targetBot.name,
      grantedTools: [...new Set(grantedTools)].sort(),
      grantedSkills: [...new Set(grantedSkills)].sort(),
    }
  }

  Object.assign(rt, {
    commitTeamAvailability: fn => serializeMutation(async () => {
      await rt.load()
      writeCheck()
      if (typeof fn !== 'function') throw new Error('commitTeamAvailability requires a mutation callback.')
      return fn(commitMutation)
    }),
    capabilitySave,
    capabilityDelete,
    dropOrphanCapabilities,
    capabilityEndpoint,
    capabilityLibraryView: libraryView,
    capabilityStatusesView,
    reconcileCapabilities: reconcile,
    scheduleCapabilitiesReconcile: scheduleReconcile,
    ensureCapabilities,
    expandCapabilities: names => expandCapabilityNames(names, library()),
    changeCapabilityAttachment: changeAttachment,
    sharedCapabilityMeta,
    validateSharedCapabilitySave,
    applyApprovedSharedDelta,
    autoApproveInitialCapabilities,
    isSharedCapabilityPoolAdmitted,
    directProvisionCapabilities,
  })
}
