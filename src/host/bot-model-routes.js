// Only the native agent and its persisted session see the reserved prefix for local-*
// routes. Plain DSH selections remain unprefixed, while legacy dk-bots:* non-local
// records decode cleanly and re-encode back to unprefixed DSH routes.
const prefix = 'dk-bots:'
export const encoded = value => typeof value === 'string' && value.startsWith(prefix)
export const isLocalProvider = value => typeof value === 'string' && value.startsWith('local-')
export const decodeSelection = route => encoded(route?.provider) ? { ...route, provider: route.provider.slice(prefix.length) } : route
export const encodeSelection = (route, shouldPrefix = isLocalProvider) => {
  if (!route?.provider) return route
  const plain = decodeSelection(route)
  if (!plain?.provider) return route
  return shouldPrefix(plain.provider)
    ? { ...plain, provider: prefix + plain.provider }
    : { ...plain }
}

export function botHeader(header) {
  return encoded(header?.config?.provider) ? { ...header, config: decodeSelection(header.config) } : header
}
