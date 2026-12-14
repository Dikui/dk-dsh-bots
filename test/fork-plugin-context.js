import { fakeContext } from './fake-ctx.js'

// Fake only the services the plugin asks Cordis to isolate. A mount inherits
// the test loader and fake plugin method, never a global tool registrar.
export function fakePluginContext(options) {
  const ctx = fakeContext(options)
  ctx.isolate = function (name) {
    const scoped = Object.create(this)
    scoped.get = key => key === name ? scoped[name] : this.get(key)
    scoped[name] = undefined
    scoped.provide = (key, service) => {
      scoped[key] = service
      return () => { delete scoped[key] }
    }
    return scoped
  }
  return ctx
}
