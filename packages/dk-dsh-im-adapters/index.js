// Standalone DSH Cordis plugin & exports for 6 IM platforms: weixin, dingtalk, wecom, telegram, discord, slack.
import { z } from './src/core-bridge.js'
import WeixinAdapter, { createWeixinPlatform, weixinPlatform, WeixinConfig, WeixinOptions } from './src/adapters/weixin.js'
import DingtalkAdapter, { createDingtalkPlatform, dingtalkPlatform, DingtalkConfig, DingtalkOptions } from './src/adapters/dingtalk.js'
import WecomAdapter, { createWecomPlatform, wecomPlatform, WecomConfig, WecomOptions } from './src/adapters/wecom.js'
import TelegramAdapter, { createTelegramPlatform, telegramPlatform, TelegramConfig, TelegramOptions } from './src/adapters/telegram.js'
import DiscordAdapter, { createDiscordPlatform, discordPlatform, DiscordConfig, DiscordOptions } from './src/adapters/discord.js'
import SlackAdapter, { createSlackPlatform, slackPlatform, SlackConfig, SlackOptions } from './src/adapters/slack.js'

export const name = 'dk-dsh-im-adapters'
export const inject = []
export const provide = ['imAdapters']

export const PLATFORM_IDS = Object.freeze([
  'weixin',
  'dingtalk',
  'wecom',
  'telegram',
  'discord',
  'slack',
])

export const Config = z.object({
  platforms: z.any().default([...PLATFORM_IDS]),
  bots: z.any().default([]),
  fetch: z.any(),
  WebSocket: z.any(),
})

export const ADAPTER_CLASSES = Object.freeze({
  weixin: WeixinAdapter,
  dingtalk: DingtalkAdapter,
  wecom: WecomAdapter,
  telegram: TelegramAdapter,
  discord: DiscordAdapter,
  slack: SlackAdapter,
})

export const PLATFORM_FACTORIES = Object.freeze({
  weixin: createWeixinPlatform,
  dingtalk: createDingtalkPlatform,
  wecom: createWecomPlatform,
  telegram: createTelegramPlatform,
  discord: createDiscordPlatform,
  slack: createSlackPlatform,
})

export const PLATFORMS = Object.freeze({
  weixin: weixinPlatform,
  dingtalk: dingtalkPlatform,
  wecom: wecomPlatform,
  telegram: telegramPlatform,
  discord: discordPlatform,
  slack: slackPlatform,
})

export const PLATFORM_METADATA = Object.freeze({
  weixin: {
    id: 'weixin',
    label: 'WeChat (iLink)',
    transport: 'http-poll',
    modes: ['text'],
    capabilities: { edit: false, delete: false, buttons: false, mediaUpload: true, qrProvision: true },
    secretField: 'token',
  },
  dingtalk: {
    id: 'dingtalk',
    label: 'DingTalk',
    transport: 'stream-ws',
    modes: ['markdown', 'text'],
    capabilities: { edit: false, delete: false, buttons: false, mediaUpload: true, qrProvision: false },
    appIdField: 'appId',
    secretField: 'clientSecret',
  },
  wecom: {
    id: 'wecom',
    label: 'WeCom',
    transport: 'ws',
    modes: ['markdown', 'text'],
    capabilities: { edit: false, delete: false, buttons: true, mediaUpload: false, qrProvision: false },
    appIdField: 'botId',
    secretField: 'secret',
  },
  telegram: {
    id: 'telegram',
    label: 'Telegram',
    transport: 'http-poll',
    modes: ['html', 'text'],
    capabilities: { edit: true, delete: true, buttons: true, mediaUpload: true, qrProvision: false },
    secretField: 'token',
  },
  discord: {
    id: 'discord',
    label: 'Discord',
    transport: 'gateway-ws',
    modes: ['markdown', 'text'],
    capabilities: { edit: true, delete: true, buttons: true, mediaUpload: true, qrProvision: false },
    secretField: 'token',
  },
  slack: {
    id: 'slack',
    label: 'Slack',
    transport: 'socket-mode-ws',
    modes: ['mrkdwn', 'text'],
    capabilities: { edit: true, delete: true, buttons: true, mediaUpload: true, qrProvision: false },
    secretField: 'botToken',
  },
})

export function createPlatforms(deps = {}) {
  return {
    weixin: createWeixinPlatform(deps),
    dingtalk: createDingtalkPlatform(deps),
    wecom: createWecomPlatform(deps),
    telegram: createTelegramPlatform(deps),
    discord: createDiscordPlatform(deps),
    slack: createSlackPlatform(deps),
  }
}

export function getPlatformDescriptor(id, deps) {
  const factory = PLATFORM_FACTORIES[id]
  if (!factory) return undefined
  return deps && (deps.fetch || deps.WebSocket) ? factory(deps) : PLATFORMS[id]
}

export function getAdapterClass(id) {
  return ADAPTER_CLASSES[id]
}

function resolveEnabledPlatformIds(config) {
  const requested = Array.isArray(config?.platforms) ? config.platforms : PLATFORM_IDS
  return requested.filter(id => id in PLATFORM_FACTORIES)
}

function registerOnConnector(ctx, targetService, descriptors) {
  if (!targetService || typeof targetService.registerPlatform !== 'function') return () => {}
  const disposers = []
  for (const descriptor of descriptors) {
    disposers.push(targetService.registerPlatform(descriptor))
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      if (typeof dispose === 'function') dispose()
      else if (typeof dispose?.dispose === 'function') dispose.dispose()
    }
  }
}

/**
 * Cordis plugin entrypoint. Registers enabled `ImConnectorPlatform` descriptors with `ctx.imConnector`
 * (or compatible `ctx.im.registerPlatform` when provided) and optionally mounts static `config.bots`.
 */
export function apply(ctx, rawConfig = {}) {
  const config = Config(rawConfig)
  const deps = {
    ...(typeof config.fetch === 'function' ? { fetch: config.fetch } : {}),
    ...(config.WebSocket ? { WebSocket: config.WebSocket } : {}),
  }
  const enabledIds = resolveEnabledPlatformIds(config)
  const platformMap = createPlatforms(deps)
  const descriptors = enabledIds.map(id => platformMap[id])

  const service = {
    name,
    platforms: Object.freeze([...enabledIds]),
    allPlatforms: PLATFORM_IDS,
    descriptors: Object.freeze({ ...platformMap }),
    metadata: PLATFORM_METADATA,
    adapters: ADAPTER_CLASSES,
    getPlatformDescriptor: (id, overrideDeps) => getPlatformDescriptor(id, overrideDeps ?? deps),
    getAdapterClass,
    createPlatforms,
  }

  if (typeof ctx?.provide === 'function') {
    const disposeService = ctx.provide('imAdapters', service)
    if (!ctx.fiber && typeof disposeService === 'function' && typeof ctx?.effect === 'function') {
      ctx.effect(() => disposeService, 'dk-dsh-im-adapters: service')
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['imConnector'], (connectorCtx) => {
      const target = connectorCtx.get?.('imConnector') ?? connectorCtx.imConnector
      if (typeof connectorCtx.effect === 'function') {
        connectorCtx.effect(
          () => registerOnConnector(connectorCtx, target, descriptors),
          'imConnector.registerPlatform(dk-dsh-im-adapters)',
        )
      } else {
        const dispose = registerOnConnector(connectorCtx, target, descriptors)
        if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
      }
    })

    ctx.inject(['im'], (imCtx) => {
      const target = imCtx.get?.('im') ?? imCtx.im
      if (typeof target?.registerPlatform !== 'function') return
      if (typeof imCtx.effect === 'function') {
        imCtx.effect(
          () => registerOnConnector(imCtx, target, descriptors),
          'im.registerPlatform(dk-dsh-im-adapters)',
        )
      }
    })

    const staticBots = Array.isArray(config.bots) ? config.bots : []
    if (staticBots.length > 0 && typeof ctx.plugin === 'function') {
      ctx.inject(['satori'], (satoriCtx) => {
        for (const entry of staticBots) {
          if (!entry || typeof entry !== 'object') continue
          const AdapterClass = ADAPTER_CLASSES[entry.platform]
          if (!AdapterClass) continue
          const adapterConfig = { ...deps, ...entry }
          delete adapterConfig.platform
          satoriCtx.plugin(AdapterClass, adapterConfig)
        }
      })
    }
  }

  return service
}

export {
  WeixinAdapter,
  DingtalkAdapter,
  WecomAdapter,
  TelegramAdapter,
  DiscordAdapter,
  SlackAdapter,
  WeixinConfig,
  WeixinOptions,
  DingtalkConfig,
  DingtalkOptions,
  WecomConfig,
  WecomOptions,
  TelegramConfig,
  TelegramOptions,
  DiscordConfig,
  DiscordOptions,
  SlackConfig,
  SlackOptions,
  createWeixinPlatform,
  createDingtalkPlatform,
  createWecomPlatform,
  createTelegramPlatform,
  createDiscordPlatform,
  createSlackPlatform,
  weixinPlatform,
  dingtalkPlatform,
  wecomPlatform,
  telegramPlatform,
  discordPlatform,
  slackPlatform,
}

export default {
  name,
  inject,
  Config,
  apply,
  PLATFORM_IDS,
  ADAPTER_CLASSES,
  PLATFORMS,
  PLATFORM_METADATA,
  createPlatforms,
}
