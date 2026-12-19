import { createElement as h } from 'react'
import { BotAvatar } from './mark.js'
import { ChevronRightIcon, PlusIcon, SearchIcon } from './icons.js'
import { KeyIcon } from './secret-card.js'
import { modelLine } from './bot-models-page.js'
import { modelRefOf } from './bot-model-batch.js'
import { nextText, useSchedules } from './schedules.js'
import { effectsOf, layoutOf, themesOf } from './themes.js'
import { isLocalRoute } from './agent-routes.js'
import { t } from './i18n.js'

// Settings → Overview: what needs the user first, the team, and one card per area.
// Each card opens its page; credentials are managed by DSH.

const TEAM_SLOTS = 6

const needsKey = (bot, roster) => {
  const ref = modelRefOf(bot)
  return Boolean(ref) && (roster.models ?? []).some(entry => entry.ref === ref && entry.needsKey === true)
}

// Group key warnings from the same catalog the picker displays.
function missingKeys(roster) {
  const groups = new Map()
  for (const model of roster.models ?? []) {
    if (!model.needsKey || isLocalRoute(model.ref)) continue
    const id = model.provider ?? model.ref.split('/')[0]
    const users = roster.bots.filter(bot => modelRefOf(bot) === model.ref)
    if (!users.length) continue
    if (!groups.has(id)) groups.set(id, { provider: { id, name: model.providerName ?? id }, users: [] })
    groups.get(id).users.push(...users)
  }
  return [...groups.values()]
}

function Attention({ roster, actions, missing, needsModel, onNavigate }) {
  const navigate = onNavigate ?? actions.openSettings
  const keyed = new Set(missing.flatMap(entry => entry.users).map(bot => bot.id))
  const stuck = (roster.bots ?? []).filter(bot => bot.blocked !== undefined && !keyed.has(bot.id))
  const canOpen = typeof actions.openSession === 'function'
  if (missing.length === 0 && !needsModel && stuck.length === 0) return null
  return h('section', { className: 'bt-ov-attention', 'aria-label': t('Needs your attention') },
    missing.map(({ provider, users }) => h('div', { key: provider.id, className: 'bt-ov-alert' },
      h('span', { className: 'bt-ov-alert-icon', 'aria-hidden': true }, h(KeyIcon)),
      h('span', { className: 'bt-ov-alert-copy' },
        h('span', { className: 'bt-ov-alert-title' }, t('{provider} needs an API key', { provider: provider.name })),
        h('span', { className: 'bt-ov-alert-meta' }, t('Used by {names}', { names: users.map(bot => bot.name).join(t(', ')) }))),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => navigate('models') }, t('Open')))),
    // Close Settings before opening the conversation that reported the failure.
    stuck.map(bot => h('div', { key: `blocked:${bot.id}`, className: 'bt-ov-alert' },
      h(BotAvatar, { bot, size: 32, main: (roster.mainBotIds ?? []).includes(bot.id), live: false }),
      h('span', { className: 'bt-ov-alert-copy' },
        h('span', { className: 'bt-ov-alert-title' }, bot.name),
        h('span', { className: 'bt-ov-alert-meta' }, bot.blocked.status !== undefined
          ? t('The model failed ({code} {status})', { code: bot.blocked.code, status: bot.blocked.status })
          : t('The model failed ({code})', { code: bot.blocked.code }))),
      canOpen ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { actions.closeSettings?.(); actions.openSession(bot.blocked.roomId ?? bot.id) } }, t('Open chat')) : null)),
    missing.length === 0 && needsModel ? h('div', { className: 'bt-ov-alert' },
      h('span', { className: 'bt-ov-alert-icon', 'aria-hidden': true }, h(KeyIcon)),
      h('span', { className: 'bt-ov-alert-copy' }, h('span', { className: 'bt-ov-alert-title' }, t('Manage models and API keys in DSH Settings.'))),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: () => navigate('models') }, t('Open'))) : null)
}

function Team({ roster, actions, onNavigate }) {
  const readOnly = Boolean(roster?.readOnly)
  const navigate = onNavigate ?? actions.openSettings
  const bots = roster.bots ?? []
  const room = bots.length + 1 > TEAM_SLOTS
  const shown = room ? bots.slice(0, TEAM_SLOTS - 2) : bots
  const main = new Set(roster.mainBotIds ?? [])
  return h('section', { className: 'bt-ov-section' },
    h('div', { className: 'bt-ov-head' },
      h('h3', null, t('Team')),
      h('button', { type: 'button', className: 'bt-ov-link', onClick: () => navigate('bots') },
        h('span', null, t('Bots · {count}', { count: bots.length })),
        h('span', null, t('Group chats · {count}', { count: (roster.rooms ?? []).length })))),
    h('div', { className: 'bt-ov-team' },
      shown.map(bot => h('button', { key: bot.id, type: 'button', className: 'bt-ov-bot', onClick: () => navigate('bots', bot.id) },
        h('span', { className: 'bt-ov-face' },
          h(BotAvatar, { bot, size: 40, main: main.has(bot.id), live: false }),
          needsKey(bot, roster) ? h('span', { className: 'bt-ov-face-dot', role: 'img', 'aria-label': t('Needs an API key') }) : null),
        h('span', { className: 'bt-ov-bot-name' }, bot.name),
        h('span', { className: 'bt-ov-bot-model' }, modelLine(bot, roster)))),
      room ? h('button', { type: 'button', className: 'bt-ov-bot bt-ov-more', onClick: () => navigate('bots') },
        h('span', { className: 'bt-ov-more-count' }, `+${bots.length - shown.length}`),
        h('span', { className: 'bt-ov-bot-name' }, t('All Bots'))) : null,
      h('button', { type: 'button', className: 'bt-ov-bot bt-ov-new', disabled: readOnly, onClick: () => { if (!readOnly) navigate('bots', 'new') } },
        h(PlusIcon), h('span', { className: 'bt-ov-bot-name' }, t('New Bot')))))
}

function Chip({ tone, children }) {
  return h('span', { className: 'bt-ov-chip', 'data-tone': tone || undefined }, tone === 'ok' ? h('span', { className: 'bt-ov-chip-dot', 'aria-hidden': true }) : null, children)
}

function Tile({ icon: Icon, title, onOpen, value, unit, children, extra = null }) {
  return h('button', { type: 'button', className: 'bt-ov-tile', onClick: onOpen },
    h('span', { className: 'bt-ov-tile-head' }, h(Icon), h('span', { className: 'bt-ov-tile-title' }, title), h(ChevronRightIcon)),
    h('span', { className: 'bt-ov-tile-body' },
      h('span', { className: 'bt-ov-value' }, value, unit ? h('span', { className: 'bt-ov-unit' }, unit) : null),
      extra),
    h('span', { className: 'bt-ov-tile-foot' }, children))
}

const uniq = list => [...new Set(list.filter(Boolean))]

function Tiles({ roster, actions, icons, missing, onNavigate }) {
  const navigate = onNavigate ?? actions.openSettings
  const schedules = useSchedules(actions)
  const prefs = roster.prefs ?? {}
  const models = roster.models ?? []
  const usable = models.filter(entry => entry.needsKey !== true && !isLocalRoute(entry.ref))
  const keyless = missing.map(entry => entry.provider.name)
  const providers = uniq(usable.map(entry => entry.providerName ?? entry.ref.split('/')[0])).filter(name => !keyless.includes(name))

  const capabilities = roster.capabilities ?? []
  const secrets = roster.secrets ?? []

  const tasks = (schedules?.tasks ?? []).filter(task => task.status === 'active')
  const soonest = [...tasks].sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt))[0]

  const themes = themesOf(prefs)
  const theme = themes[prefs.theme] ?? themes.deepseek

  return h('section', { className: 'bt-ov-tiles', 'aria-label': t('Overview') },
    h(Tile, { icon: icons.models, title: t('Models'), onOpen: () => navigate('models'), value: usable.length, unit: t('models') },
      providers.slice(0, 3).map(name => h(Chip, { key: name }, name)),
      keyless.map(name => h(Chip, { key: `k:${name}`, tone: 'warn' }, name))),
    h(Tile, { icon: icons.capabilities, title: t('Tools'), onOpen: () => navigate('capabilities'), value: capabilities.length, unit: t('capabilities') },
      secrets.length > 0 ? h(Chip, null, t('Secrets {count}', { count: secrets.length })) : null),
    h(Tile, { icon: icons.schedules, title: t('Scheduled tasks'), onOpen: () => navigate('schedules'), value: tasks.length, unit: t('active') },
      soonest ? h('span', { className: 'bt-ov-meta' }, nextText(soonest)) : null),
    h(Tile, {
      icon: icons.appearance, title: t('Appearance'), onOpen: () => navigate('appearance'),
      value: theme.own ? theme.label : t(theme.label),
      extra: h('span', { className: 'bt-ov-swatch', 'aria-hidden': true },
        h('span', { style: { background: theme.light.bg } }, h('i', { style: { background: theme.light.accent } })),
        h('span', { style: { background: theme.dark.bg } }, h('i', { style: { background: theme.dark.accent } }))),
    }, h('span', { className: 'bt-ov-meta' }, [layoutOf(prefs) === 'flat' ? t('Flat') : t('Bubble'), effectsOf(prefs) === 'full' ? null : effectsOf(prefs) === 'reduced' ? t('Reduced') : t('None')].filter(Boolean).join(' · '))))
}

// Phone width: the page list, as rows under the team.
function HomeList({ groups, icons, status, onOpen }) {
  return h('nav', { className: 'bt-ov-list', 'aria-label': t('Settings pages') },
    groups.map(list => h('div', { key: list.key, className: 'bt-ov-list-card' },
      list.items.map(item => h('button', { key: item.key, type: 'button', className: 'bt-ov-list-row', onClick: () => onOpen(item) },
        h('span', { className: 'bt-ov-list-icon', 'data-group': item.key }, item.icon ?? h(icons[item.iconKey] ?? icons.general)),
        h('span', { className: 'bt-ov-list-label' }, item.label),
        status(item.key),
        h(ChevronRightIcon))))))
}

export function OverviewPage({ roster, actions, icons, needsModel, homeGroups, homeStatus, onHomeOpen, onNavigate, onSearch }) {
  const missing = missingKeys(roster)
  return [
    h('button', { key: 'search', type: 'button', className: 'bt-ov-search', 'data-tour': 'search', onClick: onSearch }, h(SearchIcon), h('span', null, t('Search'))),
    h(Attention, { key: 'attention', roster, actions, missing, needsModel, onNavigate }),
    h(Team, { key: 'team', roster, actions, onNavigate }),
    h(Tiles, { key: 'tiles', roster, actions, icons, missing, onNavigate }),
    h(HomeList, { key: 'home', groups: homeGroups, icons, status: homeStatus, onOpen: onHomeOpen }),
  ]
}
