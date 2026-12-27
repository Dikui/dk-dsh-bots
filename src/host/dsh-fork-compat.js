// DSH 0.4 exports buildForkSeed from the `@deepseek-ai/dsh-session` package root.
const DSH_FORK_PKG = '@deepseek-ai/dsh-session'

export async function findBuildForkSeed(importOptionalModule) {
  let mod
  try {
    mod = await importOptionalModule(DSH_FORK_PKG)
  } catch {
    return undefined
  }
  return typeof mod?.buildForkSeed === 'function' ? mod.buildForkSeed : undefined
}
