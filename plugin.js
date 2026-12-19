// Resolve the host lazily. Activation failures must not affect the native settings shell.
export { name, inject } from './src/host/entry.js'

export async function apply(ctx, config = {}) {
  config = { ...config, home: undefined, workspace: undefined }
  const host = await import('./index.js')
  host.apply(ctx, config)
}
