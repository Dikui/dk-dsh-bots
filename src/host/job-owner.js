// DSH 0.3 owner-filtered operations also include *unowned* jobs. Bot controls
// must never include that shared bucket, or infer ownership from a UI selection.
export function ownsRuntimeSession(rt, id) {
  return typeof id === 'string' && id !== '' && (rt.chatOwners?.has(id) === true
    || rt.groupOwners?.has(id) === true || rt.roomOwners?.has(id) === true)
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
