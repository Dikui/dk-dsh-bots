// Bots-only DeepSeek document recognition (`read_document`) backed by `src/host/ocr.js`.
// Registered exclusively on `rt.teamTools` so it mounts inside Bot `agent.ctx` scopes
// via `shareBotTools` and is never exposed to native DSH sessions (`ctx.tools`).
import { resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { within } from './folders.js'
import { createOcrClient, createOcrTool } from './ocr.js'
import { serviceOf } from './services.js'

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function buildCredentialOptions(rt, ocrConfig) {
  const hasExplicit = typeof ocrConfig.resolveKey === 'function'
    || typeof ocrConfig.describeKey === 'function'
    || ocrConfig.credentials !== undefined
    || typeof ocrConfig.getCredentials === 'function'
  if (hasExplicit) {
    return {}
  }

  const store = rt.botModelServices?.ocrCredentials ?? rt.botModelServices?.credentials ?? serviceOf(rt.ctx, 'credentials')

  return {
    describeKey: async (keyRef) => {
      if (!store) return { configured: false, reason: 'This DSH has no credential store.' }
      const info = typeof store.describe === 'function'
        ? await store.describe(keyRef).catch(() => undefined)
        : (typeof store.resolve === 'function' ? { configured: true } : undefined)
      return {
        configured: info?.configured === true,
        ...(typeof info?.reason === 'string' && info.reason !== '' ? { reason: info.reason } : {}),
      }
    },
    resolveKey: async ({ ref }) => {
      if (!store || typeof store.resolve !== 'function') {
        return undefined
      }
      return store.resolve(ref)
    },
  }
}

export function install(rt) {
  if (rt.config?.ocr === false) return

  const ocrConfig = isPlainObject(rt.config?.ocr) ? rt.config.ocr : {}
  const lifetime = new AbortController()
  const credOpts = buildCredentialOptions(rt, ocrConfig)

  const client = createOcrClient({
    ...ocrConfig,
    ctx: rt.ctx,
    ...credOpts,
    signal: lifetime.signal,
  })

  const canonical = async (targetPath) => {
    const abs = resolve(targetPath)
    return (await rt.realBeyond?.(abs)) ?? (await rt.real?.(abs)) ?? abs
  }
  const checkInData = async (targetPath) => {
    if (typeof rt.inData !== 'function') return false
    const resolved = await canonical(targetPath)
    return (await rt.inData(resolved)) || (resolved !== targetPath && await rt.inData(targetPath))
  }

  const tool = createOcrTool({
    ...ocrConfig,
    defineTool,
    ctx: rt.ctx,
    client,
    signal: lifetime.signal,
    inData: checkInData,
    allowPath: async (targetPath, { exec, cwd }) => {
      const realTarget = await canonical(targetPath)
      if (await checkInData(realTarget)) return false
      const sid = exec?.agent?.session?.id ?? exec?.agent?.id
      const botId = sid ? rt.selfOf?.(sid) : undefined
      const roomId = sid ? (rt.groupOwners?.get?.(sid)?.roomId ?? rt.taskOwners?.get?.(sid)?.roomId) : undefined
      const rawRoots = [
        cwd,
        exec?.agent?.session ? rt.sessionFolder?.(exec.agent.session) : undefined,
        botId || roomId ? rt.workDirOf?.({ botId, roomId }) : undefined,
        rt.teamFolder?.(),
        ...(sid && typeof rt.extraDirsOfSession === 'function' ? (rt.extraDirsOfSession(sid) ?? []) : []),
        ...(botId && typeof rt.extraDirsOf === 'function' ? (rt.extraDirsOf({ botId, roomId }) ?? []) : []),
      ].filter(dir => typeof dir === 'string' && dir.trim() !== '')
      if (rawRoots.length === 0) return false
      const realRoots = [...new Set(await Promise.all(rawRoots.map(canonical)))]
      return realRoots.some(root => within(realTarget, root))
    },
    redactText: (_sessionId, text) => rt.redactSecrets?.(text) ?? text,
    redactName: (_sessionId, name) => rt.redactSecrets?.(name) ?? name,
    warn: (...args) => (rt.warn ?? rt.ctx?.logger?.warn)?.(...args),
    resolveSpillPolicy: (exec) => {
      const sid = exec?.agent?.session?.id ?? exec?.agent?.id
      const botId = sid ? rt.selfOf?.(sid) : undefined
      const bot = botId ? rt.botOf?.(botId) : undefined
      const roomId = sid ? (rt.groupOwners?.get?.(sid)?.roomId ?? rt.taskOwners?.get?.(sid)?.roomId) : undefined
      return bot ? { isPrivate: false, ownerId: bot.id, workDir: rt.workDirOf?.({ botId: bot.id, roomId }) ?? rt.teamFolder?.() } : undefined
    },
  })

  rt.teamTools.push(tool)
  rt.ctx.effect?.(() => () => {
    if (!lifetime.signal.aborted) lifetime.abort(new Error('dk-dsh-bots ocr stopped'))
  }, 'ds-bot: ocr')
}
