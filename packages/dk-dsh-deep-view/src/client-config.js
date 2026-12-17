// Client-side asset route & global factory configuration for Deep View.
const DEFAULT_CONFIG = Object.freeze({
  richRoute: 'api/deep-view/deep-view-rich.js',
  htmlFramePath: '/api/deep-view/deep-view-html-frame.html',
  richFactoryKey: '__dkDshDeepViewRich__',
})

let clientConfig = { ...DEFAULT_CONFIG }

export function getDeepViewClientConfig() {
  const override = globalThis?.__dkDshDeepViewConfig__
  return override !== null && typeof override === 'object' && !Array.isArray(override)
    ? { ...clientConfig, ...override }
    : clientConfig
}

export function setDeepViewClientConfig(patch) {
  if (patch !== null && typeof patch === 'object' && !Array.isArray(patch)) {
    clientConfig = { ...clientConfig, ...patch }
  }
  return clientConfig
}
