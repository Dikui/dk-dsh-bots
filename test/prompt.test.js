import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'
import { install as installBuiltinPacks, BUILTIN_PACKS } from '../src/host/builtin-packs.js'

function start() {
  const ctx = fakeContext()
  const bots = new Map([
    ['main', { name: 'Chief' }],
    ['worker', { name: 'Dev', instructions: 'Check files.' }],
  ])
  install({
    ctx,
    selfOf: id => id === 'group-worker' ? 'worker' : id,
    botOf: id => bots.get(id),
    roomOf: id => id === 'room' ? {} : undefined,
    isMain: id => id === 'main',
  })
  const prompt = id => [
    ctx.sections.get('bot-team-rules').text({ agent: { id } }),
    ctx.sections.get('bot-identity').text({ agent: { id } }),
  ].filter(Boolean).join('\n\n')
  return { ctx, prompt }
}

test('Bots get a scoped progress rule without changing the private/group prompt prefix', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const rules = [
    '- Only for a direct user request in your own chat that needs several steps: write one short sentence of normal reply text before your first tool call, and make that tool call in the same response. Never start such a task with tools alone or end it with a promise. Decide reversible implementation details inside your authorized scope, run relevant checks/tests, and finish the task before replying. On long tasks, give brief factual updates only at meaningful milestones, then keep working.',
    '- For "[Work …]" or "[Reply from …]" messages, do not write plans or progress updates: use tools silently, then reply with the answer (or [PASS] when a completed work needs nothing told to the user). Simple answers do not need progress messages.',
    '- In a group chat, the group sees what you write while you work, not only your final reply. For work that takes more than a quick look, start with one short sentence on what you will do, in the same response as your first tool call. After that, write only when you find something the group should know or finish a part of the work, in a sentence or two, not at every step. End with the result. Simple answers need no updates.',
  ]
  for (const id of ['main', 'worker']) {
    for (const rule of rules) {
      assert.ok(prompt(id).split('\n').includes(rule))
      assert.equal(prompt(id).split(rule).length - 1, 1)
    }
  }
  assert.equal(prompt('group-worker'), prompt('worker'))
})

test('the shared Bot prompt distinguishes user mentions from same-group delegation', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const groupRule = prompt('group-worker').split('\n').find(line => line.startsWith('- Each group has a separate conversation.'))
  assert.match(groupRule, /Group members see your messages as you work/)
  assert.match(groupRule, /The user can address members with @Name/)
  assert.match(groupRule, /Mentions in your replies are for display only/)
  assert.match(groupRule, /Use delegate_work for a concrete task or question/)
  assert.match(groupRule, /Your final answer to a delegated request goes back to its caller automatically/)
  assert.match(groupRule, /use intent "request" and put @Name for each assignee in the tool message/)
  assert.match(groupRule, /A summary of returned results is visible to the group and calls nobody/)
  assert.match(groupRule, /From outside a group use post_to_group/)
})

// 公开#1499: a Bot that is handed a saved path and finds `read` closed to a PDF has to know where to go next.
test('Bots are told how to open a PDF the user attached, once, in the shared prefix', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['main', 'worker']) {
    const rule = prompt(id).split('\n').filter(line => line.startsWith('- A file the user attaches reaches you as a saved path'))
    assert.equal(rule.length, 1)
    assert.match(rule[0], /read tool opens text files only/)
    assert.match(rule[0], /scanned or not/)
    assert.match(rule[0], /office skill/)
    assert.match(rule[0], /office_render/)
    assert.match(rule[0], /never answer only that the file cannot be read/)
  }
  assert.equal(prompt('group-worker'), prompt('worker'))
})

test('the group relay and non-Bot sessions do not get progress instructions', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  assert.match(prompt('room'), /end your turn with an empty reply/)
  assert.doesNotMatch(prompt('room'), /progress|milestone/)
  assert.equal(prompt('outside'), '')
})

test('Main Bot is told to give a new Bot a short role label, not a two-to-four character one', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const main = prompt('main')
  assert.match(main, /Give it a short name, a short role label, and concrete instructions\./)
  assert.doesNotMatch(main, /two-to-four/i)
})

test('Main Bot gets pure coordinator rules without multi-Main or direct-fix escape hatches and no retired tool names', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const main = prompt('main')
  const worker = prompt('worker')
  const groupWorker = prompt('group-worker')
  const rules = [
    '- You are the team\'s single built-in Main Bot (Chief of Staff).',
    '- Keep your main chat lightweight as a pure coordinator: do at most 1–2 quick read-only lookup rounds (files, search, web fetch, or chat history) to confirm context. You do not have file-write, shell, or browser/device tools. Delegate ALL file edits, shell commands, tests, verification, and browser or device operations to ordinary Bots via delegate_work (or a group via post_to_group with intent "request"). If no fitting ordinary Bot exists on the team, create one with create_bot and delegate to it; for one-off chores, reuse an existing general executor ordinary Bot rather than creating duplicates. Inside a group chat, coordinate and delegate execution the same way.',
    '- Never take over another Bot\'s work or run its commands on your own because it is waiting on an approval or its sandbox — that bypasses the permissions the user set. Tell the user which Bot is waiting and what it needs instead; take over yourself only if the user explicitly asks you to.',
    '- If a delegated Bot appears stalled, check its status once with list_bots. If it is waiting on the user (approval, answer, pause, or verification), leave it open and report it to the user; only when the run itself is genuinely stuck and not waiting on the user, cancel that specific work reference with cancel_work (use stop_bot only if it does not stop) before reassigning to another Bot or reporting to the user, rather than redoing the work yourself.',
    '- While delegated work that returns to you, or a group request that reports back, is running, end your turn instead of polling list_bots or read_group_chat in a loop; its result returns automatically (a single status check when a Bot appears stalled is fine).',
  ]
  for (const rule of rules) {
    assert.equal(main.split(rule).length - 1, 1)
    assert.equal(worker.includes(rule), false)
    assert.equal(groupWorker.includes(rule), false)
  }
  assert.doesNotMatch(main, /more than one Main Bot/i)
  assert.doesNotMatch(main, /quick looks, short answers, and small fixes directly/i)
  assert.doesNotMatch(main, /do the work yourself when no fitting Bot exists/i)
  assert.doesNotMatch(main, /\btask_start\b|\bjob_output\b/)
  assert.equal(groupWorker, worker)
})

test('shared team prompt guides passing interchangeable Bots in fallback_to for independent tasks', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const rule = 'For an independent task when multiple Bots share that role, pass interchangeable Bot names in fallback_to so the host automatically routes to an idle one when "to" is busy (omit fallback_to when the task depends on the primary Bot\'s prior chat context).'
  for (const id of ['main', 'worker']) {
    const teamRules = ctx.sections.get('bot-team-rules').text({ agent: { id } })
    assert.equal(teamRules.split(rule).length - 1, 1)
  }
  assert.equal(prompt('group-worker'), prompt('worker'))
})

test('ordinary Bot prompts never direct calls to team-admin tools', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['worker', 'group-worker']) {
    for (const name of BUILTIN_PACKS['team-admin'].tools) assert.ok(!prompt(id).includes(name), name)
    assert.match(prompt(id), /update_bot changes your own settings/)
    assert.match(prompt(id), /change the group with update_group/)
  }
  for (const name of BUILTIN_PACKS['team-admin'].tools) assert.ok(prompt('main').includes(name), name)
})

test('role-dependent prompt guidance stays frozen until the next turn in both directions', (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  let main = false
  const rt = { ctx, selfOf: id => id, botOf: () => ({ name: 'Writer' }), roomOf: () => undefined, isMain: () => main, isBotSession: () => true }
  installBuiltinPacks(rt)
  install(rt)
  const prompt = () => [
    ctx.sections.get('bot-team-rules').text({ agent: { id: 'worker' } }),
    ctx.sections.get('bot-identity').text({ agent: { id: 'worker' } }),
  ].filter(Boolean).join('\n\n')
  const emit = type => ctx.listeners.get('session/event')[0]({ id: 'worker' }, { type })
  for (const initial of [false, true]) {
    main = initial
    emit('turn/start')
    const before = prompt()
    main = !initial
    assert.equal(prompt(), before)
    emit('turn/end')
    emit('turn/start')
    assert.notEqual(prompt(), before)
    assert.equal(prompt().includes('create_bot'), !initial)
    emit('turn/end')
  }
})
