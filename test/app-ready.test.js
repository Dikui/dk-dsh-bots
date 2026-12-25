import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The sidebar imports the browser's React; bundle it with a minimal stand-in, as the
// sidebar tests do: components run as plain functions, and each mounted one keeps its
// refs and runs an effect after a render when the effect's dependencies changed.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { BotReturn, BrandName, TeamSidebar, landingPlan } from './src/client/sidebar.js'\nexport { clientErrors } from './src/client/diagnostics.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let hooks
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useRef: initial => hooks.ref(initial), useEffect: (run, deps) => hooks.effect(run, deps), useLayoutEffect() {},
  useMemo: make => make(), useCallback: fn => fn, useState: initial => [initial, () => {}], useId: () => 'id',
  // The bundled Deep View widgets make a React context when their module loads.
  createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value,
}

function mount(component) {
  const slots = []
  return (props) => {
    let at = 0
    const effects = []
    hooks = {
      ref: initial => (slots[at++] ??= { current: initial }),
      effect: (run, deps) => {
        const i = at++
        if (slots[i] !== undefined && deps.every((value, index) => value === slots[i][index])) return
        slots[i] = deps
        effects.push(run)
      },
    }
    const tree = component(props)
    hooks = undefined
    for (const run of effects) run()
    return tree
  }
}

// One page load: a fresh copy of the client modules, under the app bridge it was given.
function page(dsBotApp, documentStub = {}, globals = {}) {
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => (name === 'react' ? react : {}),
    window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, querySelector: () => null, documentElement: { setAttribute() {}, removeAttribute() {} }, ...documentStub },
    setTimeout: () => 0, clearTimeout() {},
    ...(dsBotApp === undefined ? {} : { dsBotApp }),
    ...globals,
  })
  return module.exports
}

const BEFORE_STATE = { ready: false, mainBotId: null, bots: [], rooms: [], agents: [], byId: {}, roomsById: {}, agentOf: {} }
const main = { id: 'main', name: 'DeepSeek', createdAt: 1 }
const TEAM = { ...BEFORE_STATE, ready: true, revision: 1, mainBotId: 'main', mainBotIds: ['main'], bots: [main], byId: { main } }

const returnProps = (mode, roster) => ({ wide: true, actions: {}, useSurface: pick => pick({ mode }), useRoster: pick => pick(roster) })

function readyCalls() {
  const calls = []
  return { calls, app: { ready: (...args) => { calls.push(args) } } }
}

test('the return button is the Main Bot avatar alone, and a click goes back to the Bot surface', () => {
  const { app } = readyCalls()
  const { BotReturn } = page(app)
  const text = node => (typeof node === 'string' ? node : [node?.props?.children].flat().filter(Boolean).map(text).join(''))
  const modes = []
  const wide = mount(BotReturn)({ ...returnProps('agent', TEAM), actions: { setSurface: mode => modes.push(mode) } })
  assert.equal(wide.props['aria-label'], 'Back to DK Bots')
  assert.equal(wide.props.title, 'Back to DK Bots')
  assert.equal(text(wide), '', 'no label text: the avatar is the whole button')
  const avatar = wide.props.children[0]
  assert.equal(avatar.props.bot, TEAM.byId.main, 'the button draws the Main Bot, not a fixed look')
  assert.equal(avatar.props.size, 24, 'at the account avatar size')
  wide.props.onClick()
  assert.deepEqual(modes, ['bot'])
  // A narrow footer draws the same avatar: the name stays in the label and tooltip.
  const narrow = mount(BotReturn)({ ...returnProps('agent', TEAM), wide: false })
  assert.equal(narrow.props['aria-label'], 'Back to DK Bots')
  assert.equal(narrow.props.title, 'Back to DK Bots')
  assert.equal(text(narrow), '')
})

test('DSH footer counts each unread Bot or room once and clears on read', () => {
  const render = mount(page().BotReturn)
  const team = { ...TEAM, rooms: [{ id: 'room', sessionId: 'latest' }] }
  const statuses = new Map([['latest', { completionUnread: true }], ['dsh', { completionUnread: true }]])
  const props = {
    ...returnProps('agent', team), useSwitchStatus: pick => pick(statuses),
    useUi: pick => pick({ unread: { main: true } }), useBotCompletions: pick => pick({ main: true }),
  }
  const button = render(props)
  assert.equal(button.props.children[1].props.className, 'bt-return-dot')
  assert.equal(button.props.children[1].props.children.length, 0)
  assert.equal(button.props.title, 'Back to DK Bots · Unread activity: 2')
  assert.equal(button.props['aria-label'], button.props.title)
  statuses.delete('latest')
  assert.match(render(props).props.title, /: 1$/)
  assert.equal(render({ ...props, useUi: pick => pick({ unread: {} }), useBotCompletions: pick => pick({}) }).props.children[1], null)
})

test('Bots switch shows one dot and keeps the live classic session count in its label', () => {
  const { TeamSidebar } = page()
  const ids = ['oldBotPart', 'room', 'archived', ...Array.from({ length: 101 }, (_, i) => `classic-${i}`)]
  const byId = Object.fromEntries(ids.map(id => [id, { id, archived: id === 'archived' }]))
  const statuses = new Map(ids.map(id => [id, { completionUnread: true }]))
  const archivedSessionIds = []
  const roster = { ready: true, bots: [], rooms: [], agents: [], byId: { oldBotPart: {} }, roomsById: { room: {} }, agentOf: {} }
  const render = pref => {
    const tree = mount(TeamSidebar)({
      wide: true, actions: { setSurface() {} }, useSidebarPref: pick => pick(pref),
      useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids, byId }), useSwitchStatus: pick => pick(statuses), useUpdate: () => ({}),
      useWorkspaces: pick => pick({ archivedSessionIds }),
    })
    const find = node => node?.props?.className === 'bt-return bt-return-agent' ? node : node?.props?.children?.flat(Infinity).map(find).find(Boolean)
    return find(tree)
  }
  for (const pref of ['open', 'rail']) {
    const button = render(pref)
    assert.equal(button.props.children[1].props.className, 'bt-return-dot')
    assert.equal(button.props.children[1].props.children.length, 0)
    assert.match(button.props['aria-label'], /101$/)
  }
  statuses.clear()
  assert.equal(render('open').props.children[1], null)
  statuses.set('classic-0', { completionUnread: true })
  assert.equal(render('open').props.children[1].props.className, 'bt-return-dot')
  archivedSessionIds.push('classic-0')
  assert.equal(render('open').props.children[1], null, 'workspace archives suppress unread reminders')
  archivedSessionIds.pop()
  for (const hidden of [{ origin: 'subagent' }, { origin: 'side' }, { blank: true }]) {
    byId['classic-0'] = { id: 'classic-0', ...hidden }
    assert.equal(render('rail').props.children[1], null, JSON.stringify(hidden))
  }
  byId['classic-0'] = { id: 'classic-0' }
  assert.equal(render('rail').props.children[1].props.className, 'bt-return-dot')
})

test('BrandName renders DK Bots', () => {
  const { BrandName } = page()
  const node = BrandName()
  assert.deepEqual(node.props.children, ['DK Bots'])
})

test('landingPlan keeps a stable key across unrelated roster updates and tracks room part switches', () => {
  const { landingPlan } = page()
  const chief = { id: 'chief', name: 'Chief', sessionId: 'p2', parts: ['p1'] }
  const ops = { id: 'room-1', name: 'Ops', sessionId: 'r2', ownParts: ['r1'] }
  const roster1 = {
    ready: true, revision: 1, mainBotId: 'chief',
    byId: { chief, p1: chief, p2: chief },
    roomsById: { 'room-1': ops, r1: ops, r2: ops },
    agentOf: {},
  }
  const roster2 = { ...roster1, revision: 2 }
  // Following a Bot part switch produces the same key across unrelated roster updates.
  const follow1 = landingPlan({ mainView: 'p1|0', roster: roster1, last: null })
  const follow2 = landingPlan({ mainView: 'p1|0', roster: roster2, last: follow1.nextLast })
  assert.equal(follow1.kind, 'follow-bot')
  assert.equal(follow1.key, follow2.key)
  // After an archived part clears mainView, the home recovery key stays stable for the same target.
  const home1 = landingPlan({ mainView: '', roster: roster1, last: follow1.nextLast })
  const home2 = landingPlan({ mainView: '', roster: roster2, last: home1.nextLast })
  assert.equal(home1.kind, 'home')
  assert.equal(home1.delay, 0)
  assert.equal(home1.key, home2.key)
  // A group chat moving to a fresh part also keeps lastChat so archiving its old part follows it.
  const roomPlan = landingPlan({ mainView: 'r1|0', roster: roster1, last: null })
  assert.equal(roomPlan.kind, 'follow-room')
  assert.deepEqual({ ...roomPlan.nextLast }, { kind: 'room', id: 'room-1', roomId: 'room-1', sessionId: 'r1' })
  const roomHome = landingPlan({ mainView: '', roster: roster1, last: roomPlan.nextLast })
  assert.equal(roomHome.kind, 'home')
  assert.equal(roomHome.delay, 0)
  assert.equal(roomHome.last.id, 'room-1')
  // An unindexed non-blank session that later appears in roster as a Bot or Room changes plan.key so lastChat updates.
  const unindexed = { ready: true, mainBotId: 'chief', byId: { chief: { id: 'chief', sessionId: 'chief' } }, roomsById: {}, agentOf: {} }
  const beforeBot = landingPlan({ mainView: 'p2|0', roster: unindexed, last: null })
  const afterBot = landingPlan({ mainView: 'p2|0', roster: roster1, last: beforeBot.nextLast })
  assert.equal(beforeBot.kind, 'stay')
  assert.equal(afterBot.kind, 'stay')
  assert.equal(beforeBot.nextLast, null)
  assert.equal(afterBot.nextLast.id, 'chief')
  assert.notEqual(beforeBot.key, afterBot.key)
  // Moving between two non-current parts updates key so lastChat.sessionId stays accurate.
  const multiPartRoster = {
    ready: true, mainBotId: 'chief',
    byId: { chief: { id: 'chief', sessionId: 'p3' }, p1: { id: 'chief', sessionId: 'p3' }, p2: { id: 'chief', sessionId: 'p3' }, p3: { id: 'chief', sessionId: 'p3' } },
    roomsById: {}, agentOf: {},
  }
  const followP1 = landingPlan({ mainView: 'p1|0', roster: multiPartRoster, last: null })
  const followP2 = landingPlan({ mainView: 'p2|0', roster: multiPartRoster, last: followP1.nextLast })
  assert.notEqual(followP1.key, followP2.key)
  assert.equal(followP2.nextLast.sessionId, 'p2')
})
