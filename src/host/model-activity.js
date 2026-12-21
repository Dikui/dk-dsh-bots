// Select only advertised IDs. Auto never requests an expensive maximum by default.
export function chooseEffort(info, requested, purpose) {
  const ids = new Set(info?.reasoning?.efforts?.map(item => item.id))
  if (requested && ids.has(requested)) return requested
  const order = purpose === 'select' || purpose === 'expand'
    ? ['off', 'none', 'minimal', 'low']
    : purpose === 'dream' || purpose === 'learning'
      ? ['high', 'medium', 'low', 'minimal']
      : ['low', 'minimal', 'medium', 'high']
  return order.find(id => ids.has(id))
}

function tokenCount(usage) {
  if (Number.isFinite(usage?.totalTokens)) return usage.totalTokens
  if (!Number.isFinite(usage?.inputTokens) || !Number.isFinite(usage?.outputTokens)) return null
  return usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

// Bounded, runtime-only aggregates. Never copy prompts, IDs or failure messages into the roster.
export function startActivity(rt, role, { model, effort, purpose, fallback }) {
  const started = Date.now()
  let finished = false
  return ({ status, usage }) => {
    if (finished) return
    finished = true
    const at = Date.now()
    const prior = rt.modelActivity?.[role]
    const tokens = tokenCount(usage)
    const record = {
      model, effort, purpose, status, at, elapsedMs: Math.max(0, at - started),
      count: (prior?.count ?? 0) + 1,
      tokens: tokens === null ? prior?.tokens ?? null : (prior?.tokens ?? 0) + tokens,
      failures: (prior?.failures ?? 0) + Number(status === 'failed'),
      timeouts: (prior?.timeouts ?? 0) + Number(status === 'timeout'),
      fallbacks: (prior?.fallbacks ?? 0) + Number(Boolean(fallback)),
    }
    rt.modelActivity = { ...rt.modelActivity, [role]: record }
  }
}
