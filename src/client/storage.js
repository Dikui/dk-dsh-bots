// The fork never consumes or removes upstream storage. Schema migration, including
// old browser layouts and theme names, operates inside its own namespace only.
export const STORAGE = Object.freeze({
  unread: 'dk-dsh-bots-fork:ds-bot:unread',
  reactions: 'dk-dsh-bots-fork:ds-bot:reactions',
  seen: 'dk-dsh-bots-fork:ds-bot:seen',
  prefs: 'dk-dsh-bots-fork:ds-bot:prefs',
  surface: 'dk-dsh-bots-fork:ds-bot:surface',
  agentSessions: 'dk-dsh-bots-fork:ds-bot:agent-sessions',
  agentForks: 'dk-dsh-bots-fork:ds-bot:pending-agent-forks',
  browserWidth: 'dk-dsh-bots-fork:ds-bot:browser-width',
  sideApps: 'dk-dsh-bots-fork:ds-bot:side-apps',
  browserImportSource: 'dk-dsh-bots-fork:ds-bot:browser-import-source',
  sidebar: 'dk-dsh-bots-fork:ds-bot:sidebar',
  browsers: 'dk-dsh-bots-fork:ds-bot.browser.v2',
  drafts: 'dk-dsh-bots-fork:ds-bot:drafts',
  rescuedDrafts: 'dk-dsh-bots-fork:ds-bot:rescued-drafts',
  failedSends: 'dk-dsh-bots-fork:ds-bot:failed-sends',
  language: 'dk-dsh-bots-fork:ds-bot:language',
  notify: 'dk-dsh-bots-fork:ds-bot:notify',
  settingsTour: 'dk-dsh-bots-fork:ds-bot:settings-tour-v1',
  shortcuts: 'dk-dsh-bots-fork:ds-bot.shortcuts.v1',
  previewWrap: 'dk-dsh-bots-fork:dsb.preview.wrap',
  previewAutoRefresh: 'dk-dsh-bots-fork:dsb.preview.autoRefresh',
  workspaceTabs: 'dk-dsh-bots-fork:dsb.workspace.tabs.v1',
})

// Session-scoped browser storage keys (window.sessionStorage).
export const SESSION_STORAGE = Object.freeze({
  desktopSession: 'dk-dsh-bots-fork:ds-bot:desktop-session',
  safeAppearance: 'dk-dsh-bots-fork:ds-bot.safe-appearance',
})

// Newest legacy name first: when both exist, the more recent value wins.
const LEGACY_PREFIXES = ['dk-dsh-bots-fork:dsh-bot:', 'dk-dsh-bots-fork:dsh-bot-team:']
// The v1 store kept one page per Bot; v2 keeps a tab strip per Bot.
const LEGACY_BROWSER_KEYS = ['dk-dsh-bots-fork:ds-bot.browser.v1', 'dk-dsh-bots-fork:dsh-bot.browser.v1']
// The saved theme only paints the first frame before the team loads; it follows the
// host's rename of the theme ids.
const LEGACY_THEMES = { grok: 'mono', celadon: 'fei' }

export function legacyKeys(key) {
  if (key === STORAGE.browsers) return LEGACY_BROWSER_KEYS
  if (typeof key !== 'string' || !key.startsWith('dk-dsh-bots-fork:ds-bot:')) return []
  const name = key.slice('dk-dsh-bots-fork:ds-bot:'.length)
  return LEGACY_PREFIXES.map(prefix => `${prefix}${name}`)
}

// One page per Bot becomes one tab per Bot; a v2 store already present wins.
const migrateBrowsers = (storage) => {
  if (storage.getItem(STORAGE.browsers) !== null) {
    for (const key of LEGACY_BROWSER_KEYS) storage.removeItem(key)
    return
  }
  for (const key of LEGACY_BROWSER_KEYS) {
    try {
      const value = storage.getItem(key)
      if (value === null) continue
      const previous = JSON.parse(value) ?? {}
      const tabs = Object.fromEntries(Object.entries(previous)
        .filter(([, page]) => page && typeof page === 'object')
        .map(([botId, page]) => {
          const tab = { id: `v1-${botId}`, url: page.url ?? '', title: page.title ?? '' }
          return [botId, { tabs: [tab], active: tab.id }]
        }))
      storage.setItem(STORAGE.browsers, JSON.stringify(tabs))
      for (const earlier of LEGACY_BROWSER_KEYS) storage.removeItem(earlier)
      return
    } catch { /* unreadable entry: try the older name */ }
  }
}

export function migrateStorage(storage = globalThis.localStorage) {
  for (const key of Object.values(STORAGE)) {
    if (key === STORAGE.browsers) continue
    for (const legacy of legacyKeys(key)) {
      try {
        const value = storage.getItem(legacy)
        if (value !== null && storage.getItem(key) === null) storage.setItem(key, value)
        storage.removeItem(legacy)
      } catch { /* storage unavailable */ }
    }
  }
  try { migrateBrowsers(storage) } catch { /* storage unavailable */ }
  try {
    const prefs = JSON.parse(storage.getItem(STORAGE.prefs) ?? 'null')
    if (prefs && Object.hasOwn(LEGACY_THEMES, prefs.theme ?? '')) {
      storage.setItem(STORAGE.prefs, JSON.stringify({ ...prefs, theme: LEGACY_THEMES[prefs.theme] }))
    }
  } catch { /* storage unavailable or not JSON */ }
}
