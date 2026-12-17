import { resolveSessionOwnership } from './bot-identity.js'

const LIVE_JOB_SESSION_KINDS = new Set(['chat', 'group', 'relay'])

// DSH 0.3 owner-filtered operations also include *unowned* jobs. Bot controls
// must never include that shared bucket, or infer ownership from a UI selection.
export function ownsRuntimeSession(rt, id) {
  if (typeof id !== 'string' || id === '') return false
  return LIVE_JOB_SESSION_KINDS.has(resolveSessionOwnership(rt, id).kind)
}

export function ownedJob(rt, jobs, owner, id) {
  if (!ownsRuntimeSession(rt, owner) || !id) return undefined
  try {
    const job = jobs?.get?.(id, owner)
    return job?.owner === owner && job.id === id ? job : undefined
  } catch { return undefined }
}

export function ownedJobs(rt, jobs, owner) {
  if (!ownsRuntimeSession(rt, owner)) return []
  const list = jobs.list(owner)
  return Array.isArray(list) ? list.filter(job => job?.owner === owner) : []
}
