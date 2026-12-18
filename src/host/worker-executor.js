// Runs one Private Worker run inside its own managed DSH Session. A Worker never
// shares a Bot's chat Session: read/write tools are narrowed by worker-guard and
// every run must keep an active runtime identity until its turn has settled.
import { isAbsolute } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { splitRef, textOf } from './text.js'
import { assertWorkerCanRun } from './worker-guard.js'
import { buildWorkerPrompt } from './worker-context.js'

const WORKER_PREFIX = 'session-dk-worker-'
const ENCODED_ROUTE_PREFIX = 'dk-bots:'

function failure(message, code = 'worker/invalid', cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function abortReason(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'Worker run aborted' : `Worker run aborted: ${String(reason)}`)
  error.name = 'AbortError'
  error.code = 'worker/aborted'
  if (reason !== undefined) error.cause = reason
  return error
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortReason(signal)
}

function invalid(message, code) {
  throw failure(message, code ?? 'worker/invalid')
}

// The runtime entry is the authority on which Worker owns a live Session. The
// executor compares all identity fields again, and worker-guard separately checks
// ownership and directory access, so a mismatched or revoked run never executes.
function checkIdentity(rt, sessionId, worker) {
  if (typeof rt.workerOf !== 'function') throw failure('Worker identity registry is unavailable', 'worker/unavailable')
  const record = rt.workerOf(sessionId)
  if (record === undefined || record === null) throw failure('Worker identity is not active', 'worker/identity')
  if (record.id !== worker.id || record.botId !== worker.botId || record.cwd !== worker.cwd
    || record.mode !== worker.mode || record.sessionId !== sessionId) {
    throw failure('Worker identity does not match this Session', 'worker/identity')
  }
}

function decodedProvider(provider) {
  return typeof provider !== 'string' ? provider
    : provider.startsWith(ENCODED_ROUTE_PREFIX) ? provider.slice(ENCODED_ROUTE_PREFIX.length) : provider
}

function isLocalModelRoute(rt, ref, route) {
  const decoded = `${decodedProvider(route.provider)}/${route.model}`
  if (decodedProvider(route.provider).startsWith('local-')) return true
  if (typeof rt.isLocalAgentRef === 'function') {
    try {
      if (rt.isLocalAgentRef(ref) === true || rt.isLocalAgentRef(decoded) === true) return true
    } catch { /* fall through to the other explicit engines */ }
  }
  if (typeof rt.isLocalAgentRoute === 'function') {
    try {
      if (rt.isLocalAgentRoute(route.provider) === true || rt.isLocalAgentRoute(decodedProvider(route.provider)) === true) return true
    } catch { /* fall through */ }
  }
  if (typeof rt.localAgentBadge === 'function') {
    try {
      if (rt.localAgentBadge(ref) !== undefined || rt.localAgentBadge(decoded) !== undefined) return true
    } catch { /* fall through */ }
  }
  return false
}

async function applyWorkerModel(rt, { sessionId, worker, bot }) {
  if (worker.model !== undefined && worker.model !== null) {
    if (typeof worker.model !== 'string' || worker.model.trim() === '') {
      throw failure('Worker model override must be a model reference string', 'worker/model-unsupported')
    }
  }
  const override = worker.model === null || worker.model === undefined ? undefined : worker.model.trim()
  let ref
  if (override !== undefined) {
    if (typeof rt.resolveModel !== 'function') {
      throw failure('Model override resolution is unavailable', 'worker/model-unavailable')
    }
    try {
      ref = await rt.resolveModel(override, { cwd: worker.cwd })
    } catch (error) {
      throw failure(`Worker model override "${override}" is not available: ${error?.message ?? String(error)}`, 'worker/model-unsupported', error)
    }
  } else if (typeof rt.desiredModel === 'function') {
    ref = await rt.desiredModel(bot)
  } else if (typeof bot.model === 'string') {
    ref = bot.model
  }
  // A Bot without a configured model leaves the Session on DSH's own default.
  if (ref === undefined || ref === null) return undefined
  const route = typeof ref === 'string' ? splitRef(ref) : undefined
  if (route === undefined) throw failure('Worker model reference is invalid', 'worker/model-unsupported')
  if (isLocalModelRoute(rt, ref, route)) {
    throw failure('Local agent models cannot run a Private Worker Session', 'worker/model-unsupported')
  }
  if (typeof rt.selectSessionModel !== 'function') {
    throw failure('Model selection is unavailable', 'worker/model-unavailable')
  }
  const base = { cwd: worker.cwd }
  const modelScope = typeof rt.sessionModelScope === 'function'
    ? (await rt.sessionModelScope(sessionId, base, ref) ?? base)
    : base
  let effort
  if (typeof rt.desiredEffort === 'function') effort = await rt.desiredEffort(bot, ref, modelScope)
  const selection = { ...route, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
  let outcome
  try {
    outcome = await rt.selectSessionModel(sessionId, selection, {
      modelScope,
      ...(override === undefined ? {} : { force: true }),
    })
  } catch (error) {
    throw failure(`Worker model "${ref}" could not be selected: ${error?.message ?? String(error)}`, 'worker/model-failed', error)
  }
  // A read-only/disposed model service resolves without applying anything.
  // A Worker must know which model route its Session actually selected.
  const selected = outcome?.selected
  if (selected === null || typeof selected !== 'object') {
    throw failure(`Worker model "${ref}" was not selected`, 'worker/model-unavailable')
  }
  if (typeof selected.provider !== 'string' || typeof selected.model !== 'string'
    || decodedProvider(selected.provider) !== decodedProvider(route.provider) || selected.model !== route.model) {
    throw failure(`Worker model selection for "${ref}" returned an incompatible route`, 'worker/model-failed')
  }
  return ref
}

function turnFailure(reason) {
  const kind = reason?.kind
  if (kind === 'error') {
    const detail = reason.error
    const message = typeof detail?.message === 'string' && detail.message !== ''
      ? detail.message
      : 'Worker turn failed'
    const code = typeof detail?.code === 'string' && detail.code !== ''
      ? detail.code
      : 'worker/turn-failed'
    const error = failure(message, code)
    error.turnReason = reason
    return error
  }
  if (kind === 'blocked') return failure('Worker turn was blocked', 'worker/blocked')
  if (kind === 'aborted') return failure('Worker turn was aborted', 'worker/aborted')
  if (kind === 'interrupted') return failure('Worker turn was interrupted', 'worker/interrupted')
  if (kind === 'max-tokens') return failure('Worker turn reached its output limit before completing', 'worker/max-tokens')
  if (kind === 'completed') return undefined
  return failure(`Worker turn ended without completing${kind === undefined ? '' : ` (${String(kind)})`}`, 'worker/turn-failed')
}

export async function executeWorker(rt, { worker, run, signal, bind } = {}) {
  if (rt === null || typeof rt !== 'object') invalid('Worker runtime is unavailable')
  if (worker === null || typeof worker !== 'object') invalid('Worker record is missing')
  if (run === null || typeof run !== 'object') invalid('Worker run is missing')
  if (typeof worker.id !== 'string' || worker.id === '') invalid('Worker id is missing')
  if (typeof worker.botId !== 'string' || worker.botId === '') invalid('Worker owner is missing')
  if (typeof worker.cwd !== 'string' || !isAbsolute(worker.cwd)) invalid('Worker cwd must be an absolute path')
  if (worker.mode !== 'read' && worker.mode !== 'write') invalid('Worker mode must be read or write')
  if (worker.model !== undefined && worker.model !== null && (typeof worker.model !== 'string' || worker.model.trim() === '')) {
    throw failure('Worker model override must be a model reference string', 'worker/model-unsupported')
  }
  if (typeof run.id !== 'string' || run.id === '') invalid('Worker run id is missing')
  if (typeof run.prompt !== 'string' || run.prompt.trim() === '') invalid('Worker run prompt is missing')
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) {
    invalid('Worker signal is invalid')
  }
  checkAbort(signal)
  if (typeof rt.canOwnAgents !== 'function') {
    throw failure('Worker Sessions require a runtime that owns its agents', 'worker/unavailable')
  }
  let ownsAgents = false
  try { ownsAgents = rt.canOwnAgents() === true } catch { ownsAgents = false }
  if (!ownsAgents) throw failure('Worker Sessions require a runtime that owns its agents', 'worker/unavailable')
  // The backend tool guard must be installed and ready before a Session is
  // created; no Worker may start on a host whose tool boundary is unavailable.
  if (rt.workerGuard === null || typeof rt.workerGuard !== 'object' || rt.workerGuard.ready !== true) {
    throw failure('Private Worker access denied: the Worker guard is not ready', 'worker-guard/denied')
  }

  if (typeof rt.botOf !== 'function') throw failure('Bot lookup is unavailable', 'worker/unavailable')
  const bot = rt.botOf(worker.botId)
  if (bot === undefined || bot === null || bot.id !== worker.botId) {
    throw failure('Worker owner Bot does not exist', 'worker/owner')
  }
  if (rt.ctx === undefined || rt.ctx === null || typeof rt.ctx.on !== 'function') {
    throw failure('Worker Session events are unavailable', 'worker/unavailable')
  }

  const supplied = worker.sessionId
  if (supplied !== undefined && supplied !== null && supplied !== '' && typeof supplied !== 'string') {
    invalid('Worker session id is invalid')
  }
  let sessionId = typeof supplied === 'string' && supplied !== '' ? supplied : undefined
  if (sessionId !== undefined && !sessionId.startsWith(WORKER_PREFIX)) {
    invalid('Worker session id is not a private Worker Session')
  }

  let current
  if (sessionId === undefined) {
    if (typeof bind !== 'function') invalid('Worker creation requires a binding callback')
    if (typeof rt.createManagedSession !== 'function') {
      throw failure('Managed Session creation is unavailable', 'worker/unavailable')
    }
    let bindingStarted = false
    let boundId
    const beforeWorkerCreate = async id => {
      if (bindingStarted) throw failure('Worker binding was requested twice', 'worker/binding')
      if (typeof id !== 'string' || !id.startsWith(WORKER_PREFIX)) {
        throw failure('Worker Session id is invalid', 'worker/binding')
      }
      bindingStarted = true
      await bind(id)
      boundId = id
    }
    const created = await rt.createManagedSession({ cwd: worker.cwd, workerId: worker.id, beforeWorkerCreate })
    checkAbort(signal)
    if (created === null || typeof created !== 'object' || typeof created.sessionId !== 'string' || !created.sessionId.startsWith(WORKER_PREFIX)) {
      throw failure('Managed Session creation did not return a Worker Session', 'worker/binding')
    }
    if (!bindingStarted || boundId !== created.sessionId) {
      throw failure('Worker Session was not bound before creation finished', 'worker/binding')
    }
    sessionId = created.sessionId
    current = { ...worker, sessionId }
  } else {
    current = { ...worker }
  }

  checkIdentity(rt, sessionId, current)
  await assertWorkerCanRun(rt, sessionId, current)
  checkAbort(signal)

  if (typeof rt.resolveAgent !== 'function') throw failure('Agent resolution is unavailable', 'worker/unavailable')
  const agent = await rt.resolveAgent(sessionId)
  checkAbort(signal)
  if (agent === null || typeof agent !== 'object' || typeof agent.followup !== 'function') {
    throw failure('Resolved Worker agent is unavailable', 'worker/agent')
  }
  if (agent.session?.id !== sessionId || (typeof agent.id === 'string' && agent.id !== sessionId)) {
    throw failure('Resolved Worker agent does not match its Session', 'worker/identity')
  }
  await assertWorkerCanRun(rt, sessionId, current)
  checkAbort(signal)

  await applyWorkerModel(rt, { sessionId, worker: current, bot })
  checkAbort(signal)
  // Re-check after the model await: a stop or revocation may have happened while
  // the model catalog was resolving, before any prompt was delivered.
  checkIdentity(rt, sessionId, current)
  await assertWorkerCanRun(rt, sessionId, current)
  checkAbort(signal)

  const makePrompt = typeof rt.buildWorkerPrompt === 'function' ? rt.buildWorkerPrompt : buildWorkerPrompt
  const promptText = makePrompt({ worker: current, run, bot })
  if (typeof promptText !== 'string' || promptText.trim() === '') {
    throw failure('Worker prompt builder returned no instruction', 'worker/prompt')
  }
  checkAbort(signal)

  const message = createUserMessage({ content: [{ type: 'text', text: promptText }], source: { kind: 'user' } })
  const baseline = Number.isInteger(agent.session?.seq) ? agent.session.seq : undefined
  let lastText = ''
  let startedTurn
  let finished = false
  let cancelled = false
  let offEvent
  let resolveDone
  let rejectDone
  const completion = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // A turn can fail before an awaited Session flush settles. Attach the
  // rejection observer immediately, then await it before surfacing the original.
  const settled = completion.then(() => {}, () => {})

  const cleanup = () => {
    if (offEvent !== undefined) {
      const off = offEvent
      offEvent = undefined
      try { off() } catch { /* a disposed listener is already detached */ }
    }
    if (signal !== undefined && typeof signal.removeEventListener === 'function') {
      try { signal.removeEventListener('abort', onAbort) } catch { /* already gone */ }
    }
  }
  const finish = (settle, value) => {
    if (finished) return
    finished = true
    cleanup()
    settle(value)
  }
  const onAbort = () => {
    if (finished) return
    cancelled = true
    finish(rejectDone, abortReason(signal))
    try { agent.cancel?.({ kind: 'user' }) } catch { /* cancellation is best effort after refusal */ }
  }
  const onEvent = (eventSession, event) => {
    if (finished || eventSession?.id !== sessionId || event === null || typeof event !== 'object') return
    if (baseline !== undefined && Number.isInteger(event.seq) && event.seq < baseline) return
    if (event.type === 'turn/start') {
      if (startedTurn === undefined) startedTurn = event.data?.turn
      return
    }
    if (event.type === 'assistant/message') {
      if (startedTurn !== undefined && event.data?.turn !== undefined && event.data.turn !== startedTurn) return
      lastText = textOf(event.data?.message?.content)
      return
    }
    if (event.type !== 'turn/end') return
    // Without a sequence baseline an unfiltered turn/end can only be trusted after
    // its own turn opened; real Sessions always carry both.
    if (startedTurn === undefined && baseline !== undefined) return
    if (startedTurn !== undefined && event.data?.turn !== undefined && event.data.turn !== startedTurn) return
    const reason = event.data?.reason
    const error = turnFailure(reason)
    if (error !== undefined) return finish(rejectDone, error)
    const result = lastText.trim()
    if (result === '') return finish(rejectDone, failure('Worker turn completed without a text result', 'worker/empty-result'))
    finish(resolveDone, result)
  }

  try {
    offEvent = rt.ctx.on('session/event', onEvent)
  } catch (error) {
    throw failure('Could not observe the Worker Session', 'worker/observer', error)
  }
  if (typeof signal?.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  if (finished) return await completion

  let delivered = false
  try {
    await agent.followup(message)
    delivered = true
  } catch (error) {
    if (!finished) finish(rejectDone, error)
  }
  if (delivered && !cancelled) {
    const sessions = rt.ctx.sessions
    if (typeof sessions?.flush === 'function') {
      try {
        await sessions.flush(agent.session)
      } catch (error) {
        if (!finished) {
          finish(rejectDone, error)
          try { agent.cancel?.({ kind: 'user' }) } catch { /* the run failed before delivery settled */ }
        } else {
          rt.warn?.('ds-bot: Worker Session flush failed: %s', error?.message ?? String(error))
        }
      }
    }
  }
  await settled
  return await completion
}
