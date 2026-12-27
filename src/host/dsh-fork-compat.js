// Older DSH exposed buildForkSeed through the `/fork` subpath; 0.3.0-rc.5 and
// 0.4.0-rc.1 export it from the package root and no longer export that subpath.
const DSH_FORK_PKGS = ['@deepseek-ai/dsh-session/fork', '@deepseek-ai/dsh-session']

export async function findBuildForkSeed(importOptionalModule) {
  for (const specifier of DSH_FORK_PKGS) {
    let mod
    try {
      mod = await importOptionalModule(specifier)
    } catch {
      continue
    }
    if (typeof mod?.buildForkSeed === 'function') return mod.buildForkSeed
  }
  return undefined
}
