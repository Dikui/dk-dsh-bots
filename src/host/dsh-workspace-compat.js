// Workspace helpers for DSH 0.4.x.
//
// 0.4 keeps an environment record and exposes its main directory through the
// registry's `environments.mainDirectory`; the Workspace entity has no `.path`.
// 0.4 also returns every Workspace that starts in one directory from
// `findByMainDirectory`. A path shared by several Workspaces is ambiguous unless
// a recorded preferred id still starts there: refuse that choice instead of
// attaching to an arbitrary Workspace or creating another duplicate.

export class AmbiguousWorkspacePathError extends Error {
  constructor(path, workspaces) {
    const ids = workspaces.map(workspace => workspace?.id).filter(id => typeof id === 'string')
    super(`ds-bot: more than one workspace starts in ${path}${ids.length ? ` (${ids.join(', ')})` : ''}; refusing to choose one`)
    this.name = 'AmbiguousWorkspacePathError'
    this.code = 'DSH_WORKSPACE_PATH_AMBIGUOUS'
    this.path = path
    this.workspaceIds = ids
  }
}

export function workspaceMainDirectory(registry, workspace) {
  if (workspace === undefined || workspace === null) return undefined
  const environments = registry?.environments
  const envId = workspace.defaultEnvironmentId
  if (typeof environments?.mainDirectory !== 'function' || typeof envId !== 'string' || envId === '') return undefined
  try {
    const path = environments.mainDirectory(envId)
    return typeof path === 'string' && path !== '' ? path : undefined
  } catch {
    // The environment is missing or unreadable: this Workspace has no known directory.
    return undefined
  }
}

function chooseWorkspace(path, matches, preferredId) {
  if (matches.length === 0) return undefined
  if (typeof preferredId === 'string' && preferredId !== '') {
    const preferred = matches.find(workspace => workspace?.id === preferredId)
    if (preferred !== undefined) return preferred
  }
  if (matches.length === 1) return matches[0]
  throw new AmbiguousWorkspacePathError(path, matches)
}

/**
 * Resolve the Workspace whose main directory is `path`. A preferred Workspace id
 * recorded by the team wins when it is one of the candidates; one candidate is
 * returned directly. Several candidates without a matching preferred id throw
 * AmbiguousWorkspacePathError so callers never attach to or create a duplicate
 * for an arbitrary Workspace. Returns undefined when no Workspace starts there
 * or the registry does not expose `findByMainDirectory`.
 */
export async function resolveWorkspaceByPath(registry, path, { preferredId } = {}) {
  if (registry === undefined || registry === null || typeof path !== 'string' || path === '') return undefined
  if (typeof registry.findByMainDirectory !== 'function') return undefined
  const found = await registry.findByMainDirectory(path)
  const matches = Array.isArray(found) ? found : found === undefined || found === null ? [] : [found]
  return chooseWorkspace(path, matches, preferredId)
}
