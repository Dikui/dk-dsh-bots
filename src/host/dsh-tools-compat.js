// Tool execution lookup helpers for DSH 0.2.3+ / 0.3.x.
// DSH snapshots each model step's tool definitions onto `exec.definition` and
// revalidates at dispatch start that the live registry still offers that exact object:
// top-level calls (`exec.parent === undefined`, even though `rootCallId` is set on every
// execution) resolve against the selected root via `ctx.tools.get(name, agent)`. Nested
// PTC calls (`exec.parent !== undefined`) resolve against `ctx.tools.registered(name, agent)`
// when runtime-visible (note: `registered` is currently a private `ToolsService` helper,
// not part of the public `ToolRegistry` surface; if absent, falling back to `get()` yields
// `undefined` and safely defers to `next()`).
// Callers bypassing `next()` must neither fall back to live lookups when `exec.definition`
// is absent nor run a stale `exec.definition` after replacement/unload.

// DSH 0.3.0 execution-host wrappers attach `.origin` pointing to the underlying
// ToolDefinition. Follow `.origin` (bounded against cycles) when matching live vs captured.
export function unwrapToolOrigin(def) {
  let current = def
  for (let depth = 0; depth < 8 && current && typeof current === 'object' && current.origin && typeof current.origin === 'object'; depth += 1) {
    if (current.origin === current) break
    current = current.origin
  }
  return current
}

export function sameToolDefinition(a, b) {
  if (a === undefined || b === undefined) return false
  return a === b || unwrapToolOrigin(a) === unwrapToolOrigin(b)
}

export function resolveExecutionDefinition(tools, exec) {
  const captured = exec?.definition
  if (captured === undefined) return undefined
  const name = exec?.name
  if (typeof name === 'string' && name !== '') {
    const isNested = exec.parent !== undefined
    const lookup = isNested && typeof tools?.registered === 'function'
      ? () => tools.registered(name, exec.agent)
      : typeof tools?.get === 'function'
        ? () => tools.get(name, exec.agent)
        : undefined
    if (lookup !== undefined) {
      let live
      try {
        live = lookup()
      } catch {
        return undefined
      }
      if (!sameToolDefinition(live, captured)) return undefined
    }
  }
  return captured
}

// Check whether a named tool is currently executable for `exec.agent` on DSH >= 0.2.3:
// - Direct calls (`exec.parent === undefined`) check the selected root via `tools.get(name, agent)`
//   AND honor `exec.toolStep.declares(live)` when a `ToolStep` snapshot is attached, so tools added
//   or replaced after step capture are not admitted in the same step.
// - Nested PTC calls (`exec.parent !== undefined`) have no public `ToolStep` API for pinned program
//   bindings yet; they fall back to the runtime-visible private `tools.registered(name, agent)` when
//   present and fail closed (`undefined`) otherwise.
// Registry or snapshot lookup errors fail closed (`undefined`).
export function lookupExecutableTool(tools, name, exec) {
  if (typeof name !== 'string' || name === '') return undefined
  if (exec?.parent !== undefined) {
    if (typeof tools?.registered !== 'function') return undefined
    try {
      return tools.registered(name, exec?.agent)
    } catch {
      return undefined
    }
  }
  if (typeof tools?.get !== 'function') return undefined
  let live
  try {
    live = tools.get(name, exec?.agent)
  } catch {
    return undefined
  }
  if (live === undefined) return undefined
  const step = exec?.toolStep
  if (step !== undefined) {
    if (typeof step?.declares !== 'function') return undefined
    try {
      if (!step.declares(live)) return undefined
    } catch {
      return undefined
    }
  }
  return live
}

// Read definitions contributed by one internal ToolLayer (own registrations +
// unscoped reads of included registries such as AgentToolRegistry).
function readLayerToolDefs(layer) {
  const out = []
  if (!layer || typeof layer !== 'object') return out
  if (typeof layer.tools?.values === 'function') {
    try {
      for (const def of layer.tools.values()) {
        if (def && typeof def === 'object' && typeof def.name === 'string' && def.name !== '' && def.name !== 'run_code') {
          out.push(def)
        }
      }
    } catch { /* ignore opaque tool layer */ }
  }
  if (typeof layer.includes?.values === 'function') {
    let sources
    try { sources = [...layer.includes.values()] } catch { sources = [] }
    for (const source of sources) {
      if (typeof source?.getAll !== 'function') continue
      let listed
      for (const attempt of [() => source.getAll(), () => source.getAll(undefined)]) {
        try {
          const result = attempt()
          if (Array.isArray(result)) {
            listed = result
            break
          }
        } catch { /* try the explicit-argument form once */ }
      }
      if (!Array.isArray(listed)) continue
      for (const def of listed) {
        if (def && typeof def === 'object' && typeof def.name === 'string' && def.name !== '' && def.name !== 'run_code') {
          out.push(def)
        }
      }
    }
  }
  return out
}

// DSH 0.3 has no public preset-catalog API that lists AgentToolRegistry entries
// (e.g. `web_search`, `web_fetch` registered inside the `standard` preset) before
// an Agent instance activates them. This helper supplements a primary `base` read
// using private `ToolsService`/`ToolLayer` internals (`tools.layers`, `layers.global`,
// `layers.chainLayers`, `layers.peek`, `layer.tools.values()`, `layer.includes.values()`,
// `layer.admits()`, `tools.read()`) while mirroring `ToolsService.visible(scope)`:
// inherited layers are filtered by `chain.every(admits)`, and `own` overlays exempt
// from ancestor restrictions. If `tools.layers` is unavailable, fallback only appends
// `own`-layer names (`known \ restrictable`) from `tools.names(scope)` so restricted
// inherited tools are never resurrected (fail-closed when `restrictable` is not a Set).
export function readScopedIncludedToolDefs(tools, scope, base) {
  const seen = new Set(
    base.map(def => def?.name).filter(name => typeof name === 'string' && name !== ''),
  )
  const extras = []
  const layers = tools?.layers
  if (
    layers
    && layers.global !== undefined
    && typeof layers.chainLayers === 'function'
    && typeof layers.peek === 'function'
  ) {
    const collect = () => {
      const chain = layers.chainLayers(scope) ?? []
      const own = layers.peek(scope)
      const inheritedDefs = new Map()
      for (const layer of [layers.global, ...chain.filter(entry => entry !== own)]) {
        for (const def of readLayerToolDefs(layer)) inheritedDefs.set(def.name, def)
      }
      const visibleDefs = new Map()
      for (const [name, def] of inheritedDefs) {
        if (chain.every(layer => typeof layer?.admits !== 'function' || layer.admits(name))) {
          visibleDefs.set(name, def)
        }
      }
      for (const def of readLayerToolDefs(own)) visibleDefs.set(def.name, def)
      for (const [name, def] of visibleDefs) {
        if (seen.has(name)) continue
        seen.add(name)
        extras.push(def)
      }
    }
    try {
      if (typeof tools.read === 'function') tools.read(collect)
      else collect()
    } catch { /* keep primary tool listing when internal layers cannot be read */ }
  } else if (!layers && typeof tools?.names === 'function') {
    try {
      const info = tools.names(scope)
      const known = info?.known
      const restrictable = info?.restrictable
      if (restrictable instanceof Set) {
        for (const name of known ?? []) {
          if (typeof name !== 'string' || name === '' || name === 'run_code' || restrictable.has(name) || seen.has(name)) continue
          seen.add(name)
          extras.push({ name })
        }
      }
    } catch { /* keep primary tool listing */ }
  }
  return extras.length > 0 ? [...base, ...extras] : base
}
