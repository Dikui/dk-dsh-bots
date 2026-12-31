// DK Bots pilot: compare the actual registered sections with identical synthetic roles.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/prompt.js'

function render({ compact = true, id = 'private', main = false, denied = [], tools } = {}) {
  const sections = {}
  const agent = { id }
  const ctx = {
    effect: run => run(),
    systemPrompt: { section: ({ name, text }) => {
      sections[name] = text({ agent, toolStep: tools && { declarations: tools.map(name => ({ name })) } })
    } },
  }
  install({
    ctx, isCompactBotSession: () => compact, isMainForTurn: () => main,
    selfOf: key => key === 'relay' ? undefined : 'b',
    botOf: key => key === 'b' ? { name: 'Scout', role: 'Analyst', instructions: 'Report facts.' } : undefined,
    roomOf: key => key === 'relay' ? {} : undefined,
    chatOwners: new Map([['private', 'b']]),
    groupOwners: new Map([['group', { botId: 'b', roomId: 'r' }]]),
    externalOwners: new Map([['external', { botId: 'b' }]]),
    botToolAllowed: (key, name) => key === id && !denied.includes(name),
  })
  return { rules: sections['bot-team-rules'], identity: sections['bot-identity'] }
}

test('the pilot trims the shared rules without moving identity or custom instructions into them', () => {
  const standard = render({ compact: false })
  const pilot = render()
  assert.ok(pilot.rules.length <= 6000 && pilot.rules.length < standard.rules.length / 2)
  assert.equal(pilot.identity, standard.identity)
  assert.match(pilot.identity, /Report facts\./)
  assert.doesNotMatch(pilot.rules, /Scout|Report facts|An external conversation|Group members see/)
  assert.match(pilot.rules, /private_worker/)
  assert.match(pilot.rules, /propose_bot_config/)
})

test('missing or denied tools do not suppress incoming work, approval or confidentiality rules', () => {
  const { rules } = render({ tools: ['delegate_work', 'ask_back'], denied: ['delegate_work'] })
  assert.doesNotMatch(rules, /delegate_work|private_worker|show_view|propose_bot_config/)
  assert.match(rules, /ask_back/)
  assert.match(rules, /returns to the caller/)
  assert.match(rules, /approval card/)
  assert.match(rules, /Never ask for a key/)
})

test('only the appropriate sessions get group and external reply constraints', () => {
  const group = render({ id: 'group' }).rules
  const external = render({ id: 'external' }).rules
  assert.match(group, /never allowCustom/)
  assert.doesNotMatch(group, /An external conversation|private_worker/)
  assert.match(external, /external conversation closes/)
  assert.doesNotMatch(external, /Group members see|private_worker/)
  assert.deepEqual(render({ id: 'relay' }), render({ id: 'relay', compact: false }))
})

test('Chief keeps coordinator authority and receives no ordinary access-request workflow', () => {
  const chief = render({ main: true })
  assert.equal(chief.identity, render({ main: true, compact: false }).identity)
  assert.match(chief.identity, /pure coordinator/)
  assert.doesNotMatch(chief.rules, /private_worker|propose_bot_config/)
})

test('ordinary Bot with ask_back is instructed to request missing folders or team capabilities via ask_back in delegated work', () => {
  const standard = render({ compact: false })
  const pilot = render({ tools: ['ask_back', 'propose_bot_config'] })
  assert.ok(pilot.rules.length <= 6000 && pilot.rules.length < standard.rules.length / 2)
  assert.match(pilot.rules, /missing local project folder or team-enabled capability.*ask_back/i)
  assert.match(pilot.rules, /For \[Work #W…\] use ask_back when available/)
})
