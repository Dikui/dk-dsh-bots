// Workspace compatibility across DSH 0.3.x and 0.4.x.
//
// 0.3 Workspace records carry their directory in `workspace.path`. 0.4 keeps an
// environment record and exposes its main directory through the registry's
// `environments.mainDirectory`; the Workspace entity has no `.path`. 0.4 also
// returns every Workspace that starts in one directory from
// `findByMainDirectory`, while `resolveByPath` picks only the first. A path
// shared by several Workspaces is ambiguous unless a recorded preferred id
// still starts there: refuse that choice instead of attaching to an arbitrary
// Workspace or creating another duplicate.
import { realpath } from 'node:fs/promises'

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
  // 0.4 Workspaces have `defaultEnvironmentId` and no directory of their own;
  // only the registry's public `environments.mainDirectory` may report it.
  if (workspace.defaultEnvironmentId !== undefined) {
    const environments = registry?.environments
    if (typeof environments?.mainDirectory !== 'function' || workspace.defaultEnvironmentId === null || workspace.defaultEnvironmentId === '') return undefined
    try {
      const path = environments.mainDirectory(workspace.defaultEnvironmentId)
      return typeof path === 'string' && path !== '' ? path : undefined
    } catch {
      // The environment is missing or unreadable: this Workspace has no known directory.
      return undefined
    }
  }
  // 0.3 Workspace records carry their directory in `workspace.path`.
  return typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : undefined
}

async function sameDirectory(left, right) {
  if (left === right) return true
  try {
    return await realpath(left) === await realpath(right)
  } catch {
    return false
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
 * for an arbitrary Workspace. Returns undefined only when no Workspace starts
 * there (or on a legacy registry without the lookup methods).
 */
export async function resolveWorkspaceByPath(registry, path, { preferredId } = {}) {
  if (registry === undefined || registry === null || typeof path !== 'string' || path === '') return undefined
  if (typeof registry.findByMainDirectory === 'function') {
    const found = await registry.findByMainDirectory(path)
    const matches = Array.isArray(found) ? found : found === undefined || found === null ? [] : [found]
    return chooseWorkspace(path, matches, preferredId)
  }
  // 0.3: only a single-result lookup exists. Keep its first-match behavior, but
  // keep the team's own recorded Workspace when it still points at this directory.
  if (typeof registry.resolveByPath !== 'function') return undefined
  const found = await registry.resolveByPath(path)
  if (typeof preferredId === 'string' && preferredId !== '' && typeof registry.get === 'function') {
    let preferred
    try {
      preferred = registry.get(preferredId)
    } catch {
      preferred = undefined
    }
    if (preferred !== undefined && (found === undefined || (found !== preferred && found?.id !== preferred.id))) {
      const preferredDirectory = workspaceMainDirectory(registry, preferred)
      if (preferredDirectory !== undefined && await sameDirectory(preferredDirectory, path)) return preferred
    }
  }
  return found
}
