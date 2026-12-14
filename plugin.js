// Resolve the host lazily. Activation failures must not affect the native settings shell.
export { name, inject } from './src/host/entry.js'

export async function apply(ctx, config = {}) {
  config = { ...config, home: undefined, workspace: undefined }
  const host = await import('./index.js')
  const explicitEnabled = config.codeMode?.enabled === true
  let codeMode
  let installBotCodeMode
  if (explicitEnabled) {
    ;[codeMode, { installBotCodeMode }] = await Promise.all([
      import('./code-mode.js'),
      import('./src/host/bot-code-mode.js'),
    ])
  } else {
    // Allow per-Bot `bot.codeMode` opt-in on compatible DSH hosts without failing older hosts.
    try {
      ;[codeMode, { installBotCodeMode }] = await Promise.all([
        import('./code-mode.js'),
        import('./src/host/bot-code-mode.js'),
      ])
    } catch {
      codeMode = undefined
    }
  }
  if (codeMode !== undefined && typeof ctx.plugin === 'function') {
    const { enabled: _enabled, ...options } = config.codeMode ?? {}
    const codeConfig = codeMode.Config(options)
    const rt = host.apply(ctx, config)
    const pending = ctx.plugin({
      name: 'ds-bot-code-mode-scopes',
      inject: codeMode.inject,
      apply(child) {
        installBotCodeMode(rt, {
          ctx: child,
          plugin: codeMode,
          config: codeConfig,
          defaultEnabled: explicitEnabled,
        })
      },
    })
    await pending
    return
  }
  host.apply(ctx, config)
}
