// Local-agent route predicates and DSH model filtering helpers (pure, zero
// React and zero agent-logos.js dependency).
import { INKS } from '../shared/inks.js'

const PREFIX = 'local-'
const CUSTOM_PREFIX = `${PREFIX}acp-`
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

// CLI name -> [glyph, ink name] for legacy route detection and monogram avatars.
export const AGENT_BADGES = {
  'devin-cli': ['DV', 'violet'],
  'claude-code': ['CC', 'tangerine'],
  'codex-cli': ['CX', 'green'],
  'cursor-cli': ['CU', 'magenta'],
  'copilot-cli': ['GH', 'graphite'],
  'gemini-cli': ['GM', 'yellow'],
  'antigravity': ['AG', 'sky'],
  'opencode': ['OC', 'blue'],
  'cline': ['CL', 'cyan'],
  'kilo': ['KL', 'yellow'],
  'goose': ['GS', 'brown'],
  'grok-cli': ['GX', 'graphite'],
  'kimi-cli': ['KM', 'charcoal'],
  'qwen-code': ['QW', 'cobalt'],
  'codebuddy': ['CB', 'blue'],
  'qoder': ['QD', 'green'],
  'minimax-code': ['MM', 'rose'],
  'glm-cli': ['GL', 'cobalt'],
  'kiro-cli': ['KR', 'violet'],
  'factory-droid': ['DR', 'orange'],
  'auggie': ['AU', 'violet'],
  'mistral-vibe': ['MV', 'orange'],
  'junie': ['JN', 'green'],
  'iflow': ['IF', 'cyan'],
}
const CUSTOM = ['AC', 'rose']

export function splitProfileRoute(route) {
  if (typeof route !== 'string') return null
  const at = route.indexOf('@')
  if (at <= 0 || route.indexOf('@', at + 1) !== -1) return null
  const baseRoute = route.slice(0, at)
  const profileId = route.slice(at + 1)
  if (!baseRoute.startsWith(PREFIX) || baseRoute.startsWith(CUSTOM_PREFIX)) return null
  const cli = baseRoute.slice(PREFIX.length)
  if (!Object.hasOwn(AGENT_BADGES, cli) || !PROFILE_ID_RE.test(profileId)) return null
  return { baseRoute, profileId }
}

const cliOf = (route) => {
  if (typeof route !== 'string' || !route.startsWith(PREFIX)) return undefined
  const split = splitProfileRoute(route)
  const base = split ? split.baseRoute : route
  return base.slice(PREFIX.length)
}

export const logoOf = () => undefined

export const badgeOf = (engine) => {
  if (typeof engine !== 'string') return undefined
  if (engine.startsWith(CUSTOM_PREFIX)) return CUSTOM
  const cli = cliOf(engine)
  return cli !== undefined && Object.hasOwn(AGENT_BADGES, cli) ? AGENT_BADGES[cli] : undefined
}

export const isLocalRoute = ref => badgeOf(String(ref ?? '').split('/')[0]) !== undefined

export const routeOf = ref => String(ref ?? '').split('/')[0]

export const engineOfRef = ref => (isLocalRoute(ref) ? routeOf(ref) : undefined)

export function botEngineOf(bot) {
  if (typeof bot?.engine === 'string' && bot.engine !== '' && bot.engine !== 'dsh') return bot.engine
  return engineOfRef(bot?.model ?? bot?.appliedModel)
}

export function isEngineSwitch(bot, targetRef) {
  if (!targetRef) return false
  return botEngineOf(bot) !== engineOfRef(targetRef)
}

export function modelsFor(models, ref) {
  const list = models ?? []
  return isLocalRoute(ref)
    ? list.filter(model => routeOf(model.ref) === routeOf(ref))
    : list.filter(model => !isLocalRoute(model.ref))
}

export function agentAvatar(engine) {
  const badge = badgeOf(engine)
  if (badge === undefined) return undefined
  const [glyph, ink] = badge
  const mark = `<rect width="64" height="64" rx="16" fill="${INKS[ink][0]}"/><text x="32" y="41" text-anchor="middle" font-size="26" font-weight="700" fill="${INKS.black[1]}" font-family="system-ui,sans-serif">${glyph}</text>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${mark}</svg>`
  return { image: `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}` }
}
