// Standalone Cordis DSH plugin for Deep View:
// - Registers lazy rich bundle (`deep-view-rich.js`) & CSP-sandboxed HTML preview frame routes on `ctx.connection`.
// - Provides `ctx.deepView` service API for host & optional consumers.
// - Registers standalone `show_view` tool on `ctx.tools` when `tools` is injected.
import {
  DEEP_VIEW_HTML_FRAME_ROUTE,
  DEEP_VIEW_RICH_FILE,
  DEEP_VIEW_RICH_ROUTE,
  INLINE_SELF_CONTAINED_CSP_POLICY,
  createDeepViewHtmlFrameRoute,
  createDeepViewRichRoute,
  getStaticHtmlFrameDocument,
  installDeepViewAssets,
  staticHtmlFramePayload,
} from './src/assets.js'
import {
  CHART_KINDS,
  VIEW_BYTE_LIMIT,
  asText,
  checkShownView,
  choiceValue,
  inputDefault,
  inputsSummary,
  normalizeView,
  resolve,
  validateViewAnswer,
  viewBytes,
  viewInputs,
  viewScope,
} from './src/core.js'
import {
  DEEP_VIEW_FENCE_LANGUAGES,
  DEEP_VIEW_HTML_FENCE_LANGUAGES,
  isDeepViewFenceLanguage,
  isDeepViewHtmlFenceLanguage,
} from './src/fence-languages.js'
import { compileDeepUi, parseDeepUi } from './src/parser.js'
import {
  readViewReply,
  resolveViewInput,
  viewAnswerText,
  viewCardText,
  viewReply,
  viewReplyText,
  viewSummary,
} from './src/reply.js'
import { createDeepViewStore, createShowViewTool, validateShowViewArgs } from './src/show-view-tool.js'
import { compileToolParametersJsonSchema, showViewDescription, showViewJsonSchema, showViewParameters } from './src/tool-schema.js'
import { compileDeepUiLang, parseDeepUiLang } from './src/lang/index.js'

export const name = 'dk-dsh-deep-view'
export const inject = []
export const provide = ['deepView']

function normalizeRoute(route, fallback) {
  const raw = typeof route === 'string' && route.trim() !== '' ? route.trim() : fallback
  return raw.replace(/^\/+/, '')
}

function toAbsoluteRoute(route) {
  return route.startsWith('/') ? route : `/${route}`
}

function serviceOf(ctx, serviceName) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    const found = ctx.get?.(serviceName)
    if (found !== undefined) return found
  } catch { /* context may reject get() */ }
  try {
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

export function normalizeDeepViewConfig(raw = {}) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const richRoute = normalizeRoute(config.richRoute, DEEP_VIEW_RICH_ROUTE)
  const htmlFrameRoute = normalizeRoute(config.htmlFrameRoute, DEEP_VIEW_HTML_FRAME_ROUTE)
  const maxSnapshots = Number.isInteger(config.maxSnapshots) && config.maxSnapshots > 0 ? config.maxSnapshots : 256
  return {
    registerRoutes: config.registerRoutes !== false,
    registerTool: config.registerTool !== false,
    richRoute,
    htmlFrameRoute,
    richFileUrl: config.richFileUrl ?? DEEP_VIEW_RICH_FILE,
    maxSnapshots,
    where: typeof config.where === 'string' && config.where.trim() !== '' ? config.where.trim() : 'the chat',
    onShow: typeof config.onShow === 'function' ? config.onShow : undefined,
    onAnswer: typeof config.onAnswer === 'function' ? config.onAnswer : undefined,
    onDismiss: typeof config.onDismiss === 'function' ? config.onDismiss : undefined,
  }
}

export function createDeepViewService(rawConfig = {}) {
  const config = normalizeDeepViewConfig(rawConfig)
  const store = createDeepViewStore({
    maxSnapshots: config.maxSnapshots,
    onShow: config.onShow,
    onAnswer: config.onAnswer,
    onDismiss: config.onDismiss,
  })
  const createTool = (overrides = {}) => createShowViewTool({
    store,
    where: overrides.where ?? config.where,
    ...(overrides.description !== undefined ? { description: overrides.description } : {}),
  })

  return {
    name,
    config,
    routes: Object.freeze({
      rich: toAbsoluteRoute(config.richRoute),
      htmlFrame: toAbsoluteRoute(config.htmlFrameRoute),
    }),
    cspPolicy: INLINE_SELF_CONTAINED_CSP_POLICY,
    fenceLanguages: DEEP_VIEW_FENCE_LANGUAGES,
    htmlFenceLanguages: DEEP_VIEW_HTML_FENCE_LANGUAGES,
    CHART_KINDS,
    VIEW_BYTE_LIMIT,
    showViewParameters,
    showViewJsonSchema,
    showViewDescription,
    compileToolParametersJsonSchema,
    asText,
    checkShownView,
    choiceValue,
    inputDefault,
    inputsSummary,
    normalizeView,
    resolve,
    validateViewAnswer,
    viewBytes,
    viewInputs,
    viewScope,
    resolveViewInput,
    viewCardText,
    viewReply,
    viewAnswerText,
    readViewReply,
    viewReplyText,
    viewSummary,
    compileDeepUi,
    parseDeepUi,
    compileDeepUiLang,
    parseDeepUiLang,
    isDeepViewFenceLanguage,
    isDeepViewHtmlFenceLanguage,
    createDeepViewRichRoute,
    createDeepViewHtmlFrameRoute,
    staticHtmlFramePayload,
    getStaticHtmlFrameDocument,
    validateShowViewArgs,
    createShowViewTool: createTool,
    getSnapshot: store.getSnapshot,
    listSnapshots: store.listSnapshots,
    getPending: store.getPending,
    dismiss: store.dismiss,
    clearSession: store.clearSession,
    clearAll: store.clearAll,
    submitAnswer: store.submitAnswer,
  }
}

function registerToolOnContext(ctx, service) {
  const tools = serviceOf(ctx, 'tools')
  if (typeof tools?.register !== 'function') return
  const register = () => tools.register(service.createShowViewTool())
  if (typeof ctx?.effect === 'function') {
    ctx.effect(register, 'dk-dsh-deep-view: show_view tool')
  } else {
    register()
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeDeepViewConfig(rawConfig)
  const service = createDeepViewService(config)

  if (typeof ctx?.provide === 'function') {
    const disposeService = ctx.provide('deepView', service)
    // Non-Cordis test doubles without a fiber won't auto-dispose ctx.provide on teardown.
    if (!ctx.fiber && typeof disposeService === 'function' && typeof ctx?.effect === 'function') {
      ctx.effect(() => disposeService, 'dk-dsh-deep-view: service')
    }
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => service.clearAll(), 'dk-dsh-deep-view: store lifecycle')
  }

  if (config.registerRoutes) {
    const mountRoutes = targetCtx => installDeepViewAssets(targetCtx, {
      richRoute: config.richRoute,
      htmlFrameRoute: config.htmlFrameRoute,
      fileUrl: config.richFileUrl,
    })
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['connection'], mountRoutes)
    } else {
      mountRoutes(ctx)
    }
  }

  if (config.registerTool) {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['tools'], sub => registerToolOnContext(sub, service))
    } else {
      registerToolOnContext(ctx, service)
    }
  }
}

export {
  DEEP_VIEW_HTML_FRAME_ROUTE,
  DEEP_VIEW_RICH_FILE,
  DEEP_VIEW_RICH_ROUTE,
  INLINE_SELF_CONTAINED_CSP_POLICY,
  createDeepViewHtmlFrameRoute,
  createDeepViewRichRoute,
  getStaticHtmlFrameDocument,
  installDeepViewAssets,
  staticHtmlFramePayload,
  createShowViewTool,
  createDeepViewStore,
  validateShowViewArgs,
  showViewDescription,
  showViewJsonSchema,
  showViewParameters,
  compileToolParametersJsonSchema,
}
