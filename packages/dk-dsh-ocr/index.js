import { createCredentialResolver, createOcrClient, createOcrTool, formatOcrPages } from './src/ocr.js'

export * from './src/ocr.js'

/** Cordis plugin name for standalone DSH registration. */
export const name = 'dk-dsh-ocr'

/** Required DSH services for plugin registration. */
export const inject = ['tools']

/** Cordis services provided by this plugin. */
export const provide = ['ocr']

/**
 * Mount `dk-dsh-ocr` onto a Cordis / DSH context and register `read_document` on `ctx.tools`.
 */
export function apply(ctx, config = {}) {
  if (config?.enabled === false) {
    return { enabled: false, dispose() {} }
  }
  const tools = typeof ctx?.get === 'function' ? (ctx.get('tools') ?? ctx.tools) : ctx?.tools
  if (typeof tools?.register !== 'function') {
    throw new Error('dk-dsh-ocr requires ctx.tools.register')
  }

  const lifetime = new AbortController()
  const client = createOcrClient({
    ...config,
    ctx,
    signal: lifetime.signal,
  })
  const tool = createOcrTool({
    ...config,
    ctx,
    client,
    signal: lifetime.signal,
  })

  const service = {
    name,
    client,
    tool,
    createOcrClient,
    createOcrTool,
    createCredentialResolver,
    formatOcrPages,
  }
  const disposeService = typeof ctx?.provide === 'function' ? ctx.provide('ocr', service) : undefined
  const disposeTool = tools.register(tool)
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (!lifetime.signal.aborted) {
      lifetime.abort(new Error('dk-dsh-ocr stopped'))
    }
    disposeTool?.()
    if (!ctx.fiber && typeof disposeService === 'function') {
      disposeService()
    }
  }
  ctx.effect?.(() => dispose, 'dk-dsh-ocr: plugin')

  return { enabled: true, tool, client, service, dispose }
}
