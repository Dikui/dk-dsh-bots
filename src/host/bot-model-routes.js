// Only the native agent and its persisted session see the reserved prefix for local-*
// routes. Plain DSH selections remain unprefixed, while legacy dk-bots:* records
// continue decoding transparently.
const prefix = 'dk-bots:'
export const encoded = value => typeof value === 'string' && value.startsWith(prefix)
export const isLocalProvider = value => typeof value === 'string' && value.startsWith('local-')
export const decodeSelection = route => encoded(route?.provider) ? { ...route, provider: route.provider.slice(prefix.length) } : route
export const encodeSelection = (route) => {
  if (!route?.provider || encoded(route.provider)) return route
  return isLocalProvider(route.provider)
    ? { ...route, provider: prefix + route.provider }
    : { ...route }
}

export function botHeader(header) {
  return encoded(header?.config?.provider) ? { ...header, config: decodeSelection(header.config) } : header
}
