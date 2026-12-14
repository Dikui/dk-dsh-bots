// Only the native agent and its persisted session see the reserved prefix.
// Keep private adapters, UI, pricing and CLI comparisons on their original IDs.
const prefix = 'dk-bots:'
export const encoded = value => typeof value === 'string' && value.startsWith(prefix)
export const decodeSelection = route => encoded(route?.provider) ? { ...route, provider: route.provider.slice(prefix.length) } : route
export const encodeSelection = route => !route?.provider || encoded(route.provider) ? route : { ...route, provider: prefix + route.provider }

export function botHeader(header) {
  return encoded(header?.config?.provider) ? { ...header, config: decodeSelection(header.config) } : header
}
