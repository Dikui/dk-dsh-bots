// Memory facade skeleton (Batch 0 seam; see docs/plans/2026-12-19-dk-dsh-bots-slimming-plan.md).
//
// In Batch 0 this module performs ZERO behavior change and MUST NOT overwrite `rt.*`
// members currently owned by `src/host/memory.js` (guarded by `scripts/rt-contract.mjs`
// overwrite ratchet). Register `memoryFacade` in `index.js` (`MODULES`) right after
// `memory` and `memoryEngineBridge`.
//
// Batch 6 takeover seam (P0-5):
// - Promote all 16 contract members below directly onto `rt` once `src/host/memory.js`,
//   `memory-review.js`, `memory-tidy.js`, `memory-pending.js`, `memory-search.js`, and
//   `memory-packages.js` are deleted, keeping `src/host/memory-entries.js`,
//   `src/host/memory-copy.js`, and `src/host/memory-legacy-import.js`.
// - Register the `bot-memory` system prompt section with exact name `'bot-memory'`,
//   `order: 10320`, and `interpolate: false` to preserve prompt-prefix caching.
// - Keep the `config.memory === false` disabled-host stub branch (matching `memory.js`).
// - Move real group-vault masking (`projectMemoryForGroup` / `projectGroupMemoryMessage`)
//   into this facade before removing `memory.js` so `secrets.js` never silently skips
//   redaction.
// - Mount `embedded-memory` unconditionally when `config.memory !== false` and migrate
//   `plugins/memory/registry.json` (`active === 'dk-dsh-mem'`) to `.migrated`.
//
// Section 五 Auto-Dream reserved hooks (next phase, built on `embedded-memory`):
// 1. Keep `rt.botShot(bot, system, text, tag, { reviewRoute, signal })` (cacheKey + request tag).
// 2. Keep `rt.learningMemoryLines(botId, budget)` (implemented in `memory-engine-bridge.js`).
// 3. Keep `Capabilities` write entry points (`capabilitySave(..., { ui: false })`,
//    `bot-capability`, `canBotEditCapability` / `validateCapabilityName`).
// 4. Reserve optional adapter guard hooks (`guards.onDreamComplete`, `guards.onProposal`),
//    matching `onMemoryChanged` and `OPTIONAL_GUARD_FUNCTIONS` in `embedded-memory`.
// 5. Preserve `state.prefs.learning` and the Inbox proposal card data shape.
// 6. Preserve `prefs.memoryReviewModel` and `memoryEnabled: true` (`memoryReviewAvailable`).
// 7. Route Dream outputs through `secretGuard` (`looksSecret`), private Bot isolation,
//    group vault masking (`projectMemory*`), and Worker session exclusion (`session-dk-worker-*`).

const MEMORY_OFF_MESSAGE = 'Memory is turned off on this host'

export const MEMORY_CONTRACT_NAMES = Object.freeze([
  'memoryEnabled',
  'memoryEndpoint',
  'memoryEdit',
  'memoryAdd',
  'renewMemory',
  'archiveBotMemory',
  'archiveGroupMemory',
  'memoryNews',
  'memoryReviews',
  'botShot',
  'projectMemoryForGroup',
  'projectGroupMemoryMessage',
  'hasGroupMemory',
  'flushMemoryBeforeCompaction',
  'freshMemoryView',
  'learningMemoryLines',
])

export function createMemoryFacade(rt) {
  return {
    get memoryEnabled() {
      return rt.memoryEnabled === true
    },
    async memoryEndpoint(endpoint, body) {
      if (typeof rt.memoryEndpoint !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.memoryEndpoint(endpoint, body)
    },
    async memoryEdit(body) {
      if (typeof rt.memoryEdit !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.memoryEdit(body)
    },
    async memoryAdd(body) {
      if (typeof rt.memoryAdd !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.memoryAdd(body)
    },
    renewMemory(sessionId) {
      return rt.renewMemory?.(sessionId)
    },
    async archiveBotMemory(botId) {
      if (typeof rt.archiveBotMemory !== 'function') return undefined
      return rt.archiveBotMemory(botId)
    },
    async archiveGroupMemory(room) {
      if (typeof rt.archiveGroupMemory !== 'function') return undefined
      return rt.archiveGroupMemory(room)
    },
    memoryNews() {
      return rt.memoryNews?.() ?? {}
    },
    memoryReviews() {
      return rt.memoryReviews?.() ?? 0
    },
    async botShot(bot, system, text, tag, options) {
      if (typeof rt.botShot !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.botShot(bot, system, text, tag, options)
    },
    // Batch 6 MUST enforce fail-closed group vault redaction directly here (P0-5).
    projectMemoryForGroup(roomId, value) {
      return typeof rt.projectMemoryForGroup === 'function'
        ? rt.projectMemoryForGroup(roomId, value)
        : value
    },
    // Batch 6 MUST enforce fail-closed group vault redaction directly here (P0-5).
    projectGroupMemoryMessage(sessionId, message) {
      return typeof rt.projectGroupMemoryMessage === 'function'
        ? rt.projectGroupMemoryMessage(sessionId, message)
        : message
    },
    hasGroupMemory(roomId) {
      return rt.hasGroupMemory?.(roomId) === true
    },
    async flushMemoryBeforeCompaction(sessionId, opts) {
      if (typeof rt.flushMemoryBeforeCompaction !== 'function') return null
      return rt.flushMemoryBeforeCompaction(sessionId, opts)
    },
    freshMemoryView(sessionId) {
      return rt.freshMemoryView?.(sessionId)
    },
    async learningMemoryLines(botId, budget = 3_000) {
      if (typeof rt.learningMemoryLines !== 'function') return []
      return rt.learningMemoryLines(botId, budget)
    },
  }
}

export function install(rt) {
  // Expose the facade on its own unique key in Batch 0 so `memory.js` remains sole owner
  // of legacy `rt.*` memory members until Batch 6 deletes `memory.js`.
  rt.memoryFacade = createMemoryFacade(rt)
}
