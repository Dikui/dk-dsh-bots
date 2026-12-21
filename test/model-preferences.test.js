import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { privateSchedule } from './fork-schedule-context.js'

// Enough of DSH's model and Session services for preference saves, model
// selections, and roster/live state. No real provider is called.
function start(team, { home: existingHome, keepHome = false, models = [], reasoning = {}, config = {} } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-model-preferences-'))
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  ctx.logger.warn = () => {}
  const workspaces = new Map()
  const selected = []
  const routes = new Map()
  let sessions = 0
  const inboxOf = sessionId => {
    const inbox = routes.get(`inbox:${sessionId}`) ?? { nextStep: [], nextTurn: [] }
    routes.set(`inbox:${sessionId}`, inbox)
    return inbox
  }
  Object.assign(ctx, {
    llm: {
      listProviders: () => (models.length > 0 ? [{ id: 'deepseek', name: 'DeepSeek' }] : []),
      listModels: async () => models.map(id => ({ id })),
      resolveModelInfo: async (provider, model) => reasoning[`${provider}/${model}`] ?? {},
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({
        agent: {
          model: {
            current: () => routes.get(sessionId),
            select: (route) => {
              routes.set(sessionId, route)
              selected.push({ sessionId, ...rt.botModelServices.decodeSelection(route) })
            },
          },
          session: { id: sessionId },
          inbox: inboxOf(sessionId),
          followup: () => {},
          inject: () => {},
        },
      }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let handler
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    handler = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, ...config }, undefined, privateSchedule(ctx))
  const scope = rt.botModelServices
  Object.assign(scope.llm, ctx.llm, { resolveCallConfig: async route => route })
  const emit = ctx.emit
  ctx.emit = (event, ...args) => {
    if (!scope.listeners.has(event)) return emit(event, ...args)
    for (const listener of scope.listeners.get(event)) listener(...args)
  }
  const call = async (endpoint, payload) => {
    const response = await handler.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    if (!keepHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, stop, home, rt, selected, ctx }
}

async function waitForModel(rt, bot) {
  const deadline = Date.now() + 5000
  while (rt.botOf(bot.id)?.appliedModel !== bot.model) {
    if (Date.now() >= deadline) assert.fail(`Model not applied for ${bot.id}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const levels = ['off', 'low', 'high'].map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) }))
const reasoning = {
  'deepseek/deepseek-v4-flash': { reasoning: { efforts: levels, defaultEffort: 'high' } },
  'deepseek/deepseek-v4-pro': { reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'high' } },
  'deepseek/deepseek-plain': {},
}
const models = ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-plain']
const savedPrefs = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).prefs

test('default Bot thinking level saves, inherits only without an own pick, and follows model compatibility', async (t) => {
  const { call, stop, home, selected, rt } = start(undefined, { models, reasoning })
  t.after(stop)
  await call('state', {})

  let answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash', defaultBotEffort: 'High' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-flash')
  // A named level is stored by its canonical id; off is a real level, not a clear.
  assert.equal(answer.value.defaultBotEffort, 'high')
  assert.equal(savedPrefs(home).defaultBotEffort, 'high')
  const flashBot = { effort: undefined, workDir: undefined }
  assert.equal(await rt.desiredEffort(flashBot, 'deepseek/deepseek-v4-flash'), 'high')
  assert.equal(await rt.desiredEffort({ ...flashBot, effort: 'low' }, 'deepseek/deepseek-v4-flash'), 'low')
  assert.equal(await rt.desiredEffort({ ...flashBot, effort: 'max' }, 'deepseek/deepseek-v4-flash'), undefined, 'an incompatible own pick does not fall back to the team default')
  assert.equal(await rt.desiredEffort(flashBot, 'deepseek/deepseek-v4-pro'), 'high', 'another model serving the team default also inherits it')
  assert.equal(await rt.desiredEffort(flashBot, 'deepseek/deepseek-plain'), undefined, 'the team default is used only on models that serve it')

  const inherited = (await call('create-bot', { name: 'Inherited' })).value
  await waitForModel(rt, inherited)
  assert.equal(inherited.effort, undefined, 'an untouched Bot stores no own pick')
  let state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === inherited.id).appliedEffort, 'high')
  assert.equal(selected.at(-1).reasoningEffort, 'high')

  const own = (await call('create-bot', { name: 'Own', effort: 'low' })).value
  await waitForModel(rt, own)
  assert.equal(own.effort, 'low')
  state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === own.id).appliedEffort, 'low')
  assert.equal(selected.at(-1).reasoningEffort, 'low')

  // Saving the team default reapplies Bots without an own pick; an own pick stays.
  answer = await call('set-prefs', { defaultBotEffort: 'off' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotEffort, 'off')
  state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === inherited.id).appliedEffort, 'off')
  assert.equal(state.bots.find(bot => bot.id === own.id).appliedEffort, 'low')
  assert.equal(selected.filter(entry => entry.sessionId === inherited.id).at(-1).reasoningEffort, 'off')
  assert.equal(selected.filter(entry => entry.sessionId === own.id).at(-1).reasoningEffort, 'low')

  // Moving the team default to a model that cannot serve the saved level clears it
  // and removes it from running Bots; the Bot's own pick is untouched.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-pro')
  assert.equal(Object.hasOwn(answer.value, 'defaultBotEffort'), false)
  assert.equal(Object.hasOwn(savedPrefs(home), 'defaultBotEffort'), false)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === inherited.id).appliedEffort, undefined)
  assert.equal(state.bots.find(bot => bot.id === own.id).appliedEffort, 'low')

  // A compatible level survives a model switch and is used by new Bots.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro', defaultBotEffort: 'high' })
  assert.equal(answer.ok, true)
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotEffort, 'high')
  const switched = (await call('create-bot', { name: 'Switched' })).value
  await waitForModel(rt, switched)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === switched.id).model, 'deepseek/deepseek-v4-flash')
  assert.equal(state.bots.find(bot => bot.id === switched.id).appliedEffort, 'high')
  assert.equal(selected.filter(entry => entry.sessionId === switched.id).at(-1).reasoningEffort, 'high')

  // A Bot created on a model without a level gets none; the default is unchanged.
  const plain = (await call('create-bot', { name: 'Plain', model: 'deepseek/deepseek-plain' })).value
  await waitForModel(rt, plain)
  assert.equal(plain.effort, undefined)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === plain.id).appliedEffort, undefined)
  assert.equal(state.prefs.defaultBotEffort, 'high')

  // Clearing with null removes the saved key and stops inheriting.
  answer = await call('set-prefs', { defaultBotEffort: null })
  assert.equal(answer.ok, true)
  assert.equal(Object.hasOwn(answer.value, 'defaultBotEffort'), false)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === inherited.id).appliedEffort, undefined)
  assert.equal(state.bots.find(bot => bot.id === own.id).appliedEffort, 'low')
  assert.equal(selected.filter(entry => entry.sessionId === inherited.id).at(-1).reasoningEffort, undefined)

  // An empty level clears like null; a saved non-empty level round-trips through state.json.
  assert.equal((await call('set-prefs', { defaultBotEffort: 'low' })).ok, true)
  assert.equal((await call('set-prefs', { defaultBotEffort: '' })).ok, true)
  assert.equal(Object.hasOwn(savedPrefs(home), 'defaultBotEffort'), false)
})

test('invalid levels refuse the whole preference change without altering saved state', async (t) => {
  const { call, stop, home } = start(undefined, { models, reasoning })
  t.after(stop)
  await call('state', {})
  let answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash', defaultBotEffort: 'high', approvalModel: 'deepseek/deepseek-v4-flash', memoryReviewModel: 'deepseek/deepseek-v4-flash', autoDreamEnabled: false, accent: '#112233' })
  assert.equal(answer.ok, true)
  const before = structuredClone(answer.value)

  for (const body of [
    { defaultBotEffort: 'max', accent: '#445566', theme: 'midnight' },
    { defaultBotEffort: 2, accent: '#445566' },
    { approvalEffort: 'max', accent: '#445566' },
    { approvalEffort: true, accent: '#445566' },
    { memoryReviewEffort: 'max', accent: '#445566' },
    { memoryReviewEffort: [], accent: '#445566' },
    { autoDreamEnabled: 'false', accent: '#445566' },
    { autoDreamEnabled: 0, accent: '#445566' },
  ]) {
    answer = await call('set-prefs', body)
    assert.equal(answer.ok, false, JSON.stringify(body))
    assert.ok(answer.error, 'refused with an error')
    const state = (await call('state', {})).value
    assert.deepEqual(state.prefs, before, 'nothing from the refused request was saved')
    assert.deepEqual(savedPrefs(home), before)
  }

  // Each role rejects a level its effective model does not serve, with the
  // regular thinking-level error, while off and named levels are accepted.
  for (const key of ['defaultBotEffort', 'approvalEffort', 'memoryReviewEffort']) {
    answer = await call('set-prefs', { [key]: 'max' })
    assert.equal(answer.ok, false, key)
    assert.match(answer.error.message, /not available|no thinking levels/)
  }
  for (const key of ['defaultBotEffort', 'approvalEffort', 'memoryReviewEffort']) {
    answer = await call('set-prefs', { [key]: 'Off' })
    assert.equal(answer.ok, true, key)
    assert.equal(answer.value[key], 'off', key)
  }
})

test('role levels validate against a same-request model and clear automatically only when incompatible', async (t) => {
  const { call, stop } = start(undefined, { models, reasoning })
  t.after(stop)
  await call('state', {})

  let answer = await call('set-prefs', {
    defaultBotModel: 'deepseek/deepseek-v4-flash', defaultBotEffort: 'high',
    approvalModel: 'deepseek/deepseek-v4-flash', approvalEffort: 'High',
    memoryReviewModel: 'deepseek/deepseek-v4-flash', memoryReviewEffort: 'High',
  })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotEffort, 'high')
  assert.equal(answer.value.approvalEffort, 'high')
  assert.equal(answer.value.memoryReviewEffort, 'high')

  // Same-request model and effort are resolved against the new model.
  answer = await call('set-prefs', {
    defaultBotModel: 'deepseek/deepseek-v4-pro', defaultBotEffort: 'max',
    approvalModel: 'deepseek/deepseek-v4-pro', approvalEffort: 'Max',
    memoryReviewModel: 'deepseek/deepseek-v4-pro', memoryReviewEffort: 'Max',
  })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-pro')
  assert.equal(answer.value.defaultBotEffort, 'max')
  assert.equal(answer.value.approvalModel, 'deepseek/deepseek-v4-pro')
  assert.equal(answer.value.approvalEffort, 'max')
  assert.equal(answer.value.memoryReviewModel, 'deepseek/deepseek-v4-pro')
  assert.equal(answer.value.memoryReviewEffort, 'max')

  // A level unsupported by a newly supplied model refuses the request.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash', defaultBotEffort: 'max' })
  assert.equal(answer.ok, false)

  // Moving to a model with the same level keeps it; moving to one without clears it.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash', defaultBotEffort: 'high', approvalModel: 'deepseek/deepseek-v4-flash', approvalEffort: 'high', memoryReviewModel: 'deepseek/deepseek-v4-flash', memoryReviewEffort: 'high' })
  assert.equal(answer.ok, true)
  answer = await call('set-prefs', { approvalModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.approvalModel, 'deepseek/deepseek-v4-pro')
  assert.equal(answer.value.approvalEffort, 'high')
  assert.equal(answer.value.memoryReviewEffort, 'high')
  assert.equal(answer.value.defaultBotEffort, 'high')

  answer = await call('set-prefs', { approvalModel: 'deepseek/deepseek-plain' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.approvalModel, 'deepseek/deepseek-plain')
  assert.equal(Object.hasOwn(answer.value, 'approvalEffort'), false)
  assert.equal(answer.value.memoryReviewEffort, 'high')

  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.memoryReviewModel, 'deepseek/deepseek-v4-pro')
  assert.equal(answer.value.memoryReviewEffort, 'high', 'pro also serves high')

  // Explicit effort in the same request is checked against the new model.
  answer = await call('set-prefs', { memoryReviewEffort: 'max', memoryReviewModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.memoryReviewEffort, 'max')
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-v4-flash' })
  assert.equal(answer.ok, true)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false, 'max is not served by flash')
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-plain' })
  assert.equal(answer.ok, true)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false)

  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-plain' })
  assert.equal(answer.ok, true)
  assert.equal(Object.hasOwn(answer.value, 'defaultBotEffort'), false)
  for (const key of ['defaultBotEffort', 'approvalEffort', 'memoryReviewEffort']) {
    const cleared = await call('set-prefs', { [key]: null })
    assert.equal(cleared.ok, true, `${key} can clear without a saved value`)
  }
})

test('a role level needs an effective model when no model is configured', async (t) => {
  const { call, stop } = start(undefined, { models: [] })
  t.after(stop)
  await call('state', {})
  for (const key of ['defaultBotEffort', 'approvalEffort', 'memoryReviewEffort']) {
    const answer = await call('set-prefs', { [key]: 'high' })
    assert.equal(answer.ok, false, key)
    assert.match(answer.error.message, /Pick a model/)
    // Clearing never needs a model.
    assert.equal((await call('set-prefs', { [key]: null })).ok, true, key)
  }
})

test('only fresh approval model or level requests cancel old approvals; memory settings are independent', async (t) => {
  const { call, stop, rt } = start(undefined, { models, reasoning })
  t.after(stop)
  await call('state', {})
  const originalCancel = rt.cancelApprovalReviews
  const cancellations = []
  rt.cancelApprovalReviews = (filter) => {
    cancellations.push(filter)
    return originalCancel(filter)
  }

  let answer = await call('set-prefs', { approvalModel: 'deepseek/deepseek-v4-flash' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 1)
  answer = await call('set-prefs', { approvalEffort: 'high' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 2)
  assert.equal(answer.value.approvalEffort, 'high')

  // Rewriting the same approval model or level still cancels, as the approval
  // model key always has; clearing cancels too.
  for (const [body, expected] of [
    [{ approvalModel: 'deepseek/deepseek-v4-flash' }, 3],
    [{ approvalEffort: 'high' }, 4],
    [{ approvalModel: null, approvalEffort: null }, 5],
  ]) {
    answer = await call('set-prefs', body)
    assert.equal(answer.ok, true, JSON.stringify(body))
    assert.equal(cancellations.length, expected, JSON.stringify(body))
  }
  assert.equal((await call('state', {})).value.prefs.approvalModel, undefined)
  assert.equal((await call('state', {})).value.prefs.approvalEffort, undefined)

  // Memory and auto-dream changes never touch approvals.
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-v4-flash', memoryReviewEffort: 'low', memoryReview: false, autoDreamEnabled: false })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(answer.value.memoryReviewModel, 'deepseek/deepseek-v4-flash')
  assert.equal(answer.value.memoryReviewEffort, 'low')
  assert.equal(answer.value.memoryReview, false)
  assert.equal(answer.value.autoDreamEnabled, false)
  assert.equal(Object.hasOwn(answer.value, 'approvalModel'), false)
  assert.equal(Object.hasOwn(answer.value, 'approvalEffort'), false)
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false, 'pro does not serve low')
  assert.equal(answer.value.memoryReview, false)
  assert.equal(answer.value.autoDreamEnabled, false)
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-v4-flash', memoryReviewEffort: 'high' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(answer.value.memoryReviewEffort, 'high', 'a model still serving the level keeps it')
  answer = await call('set-prefs', { memoryReviewModel: 'deepseek/deepseek-plain' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false)
  assert.equal(answer.value.memoryReview, false)
  assert.equal(answer.value.autoDreamEnabled, false)

  // Auto-dream is a plain persisted boolean, independent of memoryReview and its model/level.
  answer = await call('set-prefs', { autoDreamEnabled: true })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(answer.value.autoDreamEnabled, true)
  assert.equal(answer.value.memoryReview, false)
  assert.equal(answer.value.memoryReviewModel, 'deepseek/deepseek-plain')
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false)
  answer = await call('set-prefs', { autoDreamEnabled: false })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.autoDreamEnabled, false)
  assert.equal(answer.value.memoryReview, false)

  // Memory model/level changes also leave the auto-extraction toggles alone.
  answer = await call('set-prefs', { memoryReview: true, memoryReviewModel: 'deepseek/deepseek-v4-flash', memoryReviewEffort: 'low' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(answer.value.memoryReview, undefined, 'true is stored as the default, absent')
  assert.equal(answer.value.autoDreamEnabled, false)
  assert.equal(answer.value.memoryReviewModel, 'deepseek/deepseek-v4-flash')
  assert.equal(answer.value.memoryReviewEffort, 'low')

  // Clearing the memory model clears its incompatible level without touching
  // approvals, the memory toggle, or auto-dream.
  answer = await call('set-prefs', { memoryReviewModel: null })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 5)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewModel'), false)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false)
  assert.equal(answer.value.autoDreamEnabled, false)

  // Changing the team default model cancels approvals only when approval falls
  // back to it; an explicit approval model is independent.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 6)
  answer = await call('set-prefs', { approvalModel: 'deepseek/deepseek-v4-flash' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 7)
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(cancellations.length, 7)
})

test('roster reports autoDreamAvailable from the memory configuration', async () => {
  for (const [config, expected] of [
    [{}, true],
    [{ autoDreamEnabled: true }, true],
    [{ autoDreamEnabled: false }, false],
    [{ memoryReview: false }, false],
    [{ memoryReview: false, autoDreamEnabled: false }, false],
    [{ memory: false }, false],
    [{ memory: false, autoDreamEnabled: true }, false],
  ]) {
    const { call, stop } = start(undefined, { config })
    try {
      const state = (await call('state', {})).value
      assert.equal(state.autoDreamAvailable, expected, JSON.stringify(config))
    } finally {
      await stop()
    }
  }
})

test('model activity rides on the live answer and moves liveKey without a roster revision', async (t) => {
  const { call, stop, rt } = start(undefined, { models, reasoning })
  t.after(stop)
  const first = (await call('state', {})).value
  assert.deepEqual(first.modelActivity, {})
  const firstActivity = {
    memory: { purpose: 'extract', model: 'deepseek/deepseek-v4-flash', effort: 'low', status: 'ok', tokens: 12, count: 1, failures: 0, timeouts: 0, fallbacks: 0 },
  }
  rt.modelActivity = firstActivity
  const changed = (await call('state', { since: first.revision, models: first.modelsKey, live: first.liveKey })).value
  assert.equal(changed.unchanged, true)
  assert.equal(changed.revision, first.revision)
  assert.notEqual(changed.liveKey, first.liveKey)
  assert.deepEqual(changed.modelActivity, firstActivity)

  const nextActivity = {
    ...firstActivity,
    memory: { ...firstActivity.memory, status: 'failed', tokens: 20, count: 2, failures: 1 },
  }
  rt.modelActivity = nextActivity
  const changedAgain = (await call('state', { since: first.revision, models: first.modelsKey, live: changed.liveKey })).value
  assert.equal(changedAgain.unchanged, true)
  assert.notEqual(changedAgain.liveKey, changed.liveKey)
  assert.deepEqual(changedAgain.modelActivity, nextActivity)

  const quiet = (await call('state', { since: first.revision, models: first.modelsKey, live: changedAgain.liveKey })).value
  assert.equal(quiet.unchanged, true)
  assert.equal(quiet.modelActivity, undefined)
})

test('a level save that inherited a model cannot land after a newer model choice', async (t) => {
  const { call, stop, rt, home } = start(undefined, { models, reasoning })
  t.after(stop)
  let answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)

  const original = rt.resolveEffort
  let releaseHeld
  let markHeld
  const held = new Promise(resolve => { releaseHeld = resolve })
  const entered = new Promise(resolve => { markHeld = resolve })
  let gated = false
  rt.resolveEffort = async (ref, text, scope) => {
    if (!gated && ref === 'deepseek/deepseek-v4-pro') {
      gated = true
      markHeld()
      await held
    }
    return original(ref, text, scope)
  }

  const older = call('set-prefs', { defaultBotEffort: 'max' })
  await entered
  try {
    const newer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })
    assert.equal(newer.ok, true)
  } finally {
    releaseHeld()
  }
  answer = await older
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-flash')
  assert.equal(Object.hasOwn(answer.value, 'defaultBotEffort'), false)
  assert.equal(Object.hasOwn(savedPrefs(home), 'defaultBotEffort'), false)

  const state = (await call('state', {})).value
  assert.equal(state.prefs.defaultBotModel, 'deepseek/deepseek-v4-flash')
  assert.equal(state.prefs.defaultBotEffort, undefined)
})

test('switching the default model drops a newer incompatible level and keeps a newer compatible one', async (t) => {
  const { call, stop, rt, home } = start(undefined, { models, reasoning })
  t.after(stop)
  let answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro', defaultBotEffort: 'high' })
  assert.equal(answer.ok, true)

  const original = rt.reasoningOf
  let releaseHeld
  let markHeld
  let held = new Promise(resolve => { releaseHeld = resolve })
  let entered = new Promise(resolve => { markHeld = resolve })
  rt.reasoningOf = async (ref, scope) => {
    if (ref === 'deepseek/deepseek-v4-flash') {
      markHeld()
      await held
    }
    return original(ref, scope)
  }

  // While the switch is being checked, another save picks Max on the old model.
  let switching = call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })
  await entered
  let newer = await call('set-prefs', { defaultBotEffort: 'max' })
  assert.equal(newer.ok, true)
  assert.equal(newer.value.defaultBotEffort, 'max')
  releaseHeld()
  answer = await switching
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-flash')
  assert.equal(Object.hasOwn(answer.value, 'defaultBotEffort'), false, 'Flash does not serve Max')
  assert.equal(Object.hasOwn(savedPrefs(home), 'defaultBotEffort'), false)

  // A compatible pick made while a switch is in flight survives the switch.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro', defaultBotEffort: 'max' })
  assert.equal(answer.ok, true)
  held = new Promise(resolve => { releaseHeld = resolve })
  entered = new Promise(resolve => { markHeld = resolve })
  switching = call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })
  await entered
  try {
    newer = await call('set-prefs', { defaultBotEffort: 'high' })
    assert.equal(newer.ok, true)
    assert.equal(newer.value.defaultBotEffort, 'high')
  } finally {
    releaseHeld()
  }
  answer = await switching
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotEffort, 'high')
  assert.equal(savedPrefs(home).defaultBotEffort, 'high')
})

test('inherited approval and memory levels use the new default model in a combo request and drop when it changes', async (t) => {
  const { call, stop, rt } = start(undefined, { models, reasoning })
  t.after(stop)
  await call('state', {})
  const originalCancel = rt.cancelApprovalReviews
  const cancellations = []
  rt.cancelApprovalReviews = (filter) => {
    cancellations.push(filter)
    return originalCancel(filter)
  }

  let answer = await call('set-prefs', {
    defaultBotModel: 'deepseek/deepseek-v4-flash',
    approvalEffort: 'low',
    memoryReviewEffort: 'off',
  })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-flash')
  assert.equal(Object.hasOwn(answer.value, 'approvalModel'), false)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewModel'), false)
  assert.equal(answer.value.approvalEffort, 'low')
  assert.equal(answer.value.memoryReviewEffort, 'off')
  assert.equal(cancellations.length, 2, 'the fresh default model and approval level each cancel old approvals')

  // Pro serves neither Low nor Off; both inherited levels are cleared and the
  // approval cancellation covers the default model that those reviews followed.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.defaultBotModel, 'deepseek/deepseek-v4-pro')
  assert.equal(Object.hasOwn(answer.value, 'approvalEffort'), false)
  assert.equal(Object.hasOwn(answer.value, 'memoryReviewEffort'), false)
  assert.equal(cancellations.length, 3)

  // Moving to Plain with an inherited Low level is refused as a whole: the
  // default model cannot serve it, so the earlier saved model stays in place.
  answer = await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-plain', approvalEffort: 'low' })
  assert.equal(answer.ok, false)
  const state = (await call('state', {})).value
  assert.equal(state.prefs.defaultBotModel, 'deepseek/deepseek-v4-pro')
  assert.equal(Object.hasOwn(state.prefs, 'approvalEffort'), false)
  assert.equal(cancellations.length, 3, 'a refused change cancels nothing')
})
