#!/usr/bin/env node
// Local administration CLI for the optional dk-dsh-bots edge-gateway addon.
// Manages addon install/uninstall, enable/disable toggle, users, Bearer tokens,
// Bot grants, push targets, and status.
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { generateToken } from '../src/auth.js'
import {
  createPushDispatcher,
  isAllowedPushUrl,
  normalizeFeishuConfig,
  parseFeishuRecipient,
} from '../src/push.js'
import {
  createGatewayStore,
  defaultGatewayAddonDir,
  defaultGatewayConfigPath,
  defaultGatewayDbPath,
  readGatewayConfig,
  writeGatewayConfig,
} from '../src/store.js'

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true
    } else {
      flags[key] = next
      i += 1
    }
  }
  return { positionals, flags }
}

function required(flags, key) {
  const value = flags[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing required option --${key}`)
  }
  return value.trim()
}

function parseNonNegativeInt(raw, flagName) {
  const str = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid --${flagName} "${raw}" (expected a non-negative integer; 0 = unlimited)`)
  }
  const parsed = Number(str)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid --${flagName} "${raw}" (expected a non-negative integer; 0 = unlimited)`)
  }
  return parsed
}

function parseBotIdList(raw) {
  if (typeof raw !== 'string') return []
  const seen = new Set()
  const out = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function parsePushPrivacyFlag(raw, flagName = 'push-privacy') {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value !== 'minimal' && value !== 'preview') {
    throw new Error(`Invalid --${flagName} "${raw}" (expected minimal or preview)`)
  }
  return value
}

async function readStdinTrimmed() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function resolveFeishuSecretInput(flags) {
  if (flags['app-secret-stdin'] === true) {
    const val = await readStdinTrimmed()
    if (val === '') throw new Error('Empty value received on stdin for --app-secret-stdin')
    return val
  }
  if (typeof flags['app-secret'] === 'string' && flags['app-secret'].trim() !== '') {
    return flags['app-secret'].trim()
  }
  const fromEnv = process.env.DK_EDGE_FEISHU_APP_SECRET
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return fromEnv.trim()
  }
  throw new Error('Missing required option --app-secret (or pass --app-secret-stdin / DK_EDGE_FEISHU_APP_SECRET)')
}

function redactFeishuForOutput(rawFeishu) {
  const cfg = normalizeFeishuConfig(rawFeishu)
  if (!cfg) return null
  return {
    appId: cfg.appId,
    apiBaseUrl: cfg.apiBaseUrl,
    authorizeBaseUrl: cfg.authorizeBaseUrl,
    linkMode: cfg.linkMode,
    webBaseUrl: cfg.webBaseUrl,
    authOnly: cfg.authOnly,
    autoProvision: cfg.autoProvision,
    defaultBotIds: cfg.defaultBotIds,
    defaultRateLimitPerMin: cfg.defaultRateLimitPerMin,
    defaultDailyQuota: cfg.defaultDailyQuota,
    defaultMaxConcurrentRuns: cfg.defaultMaxConcurrentRuns,
    defaultPushPrivacy: cfg.defaultPushPrivacy,
    hasSecret: true,
  }
}

const print = text => process.stdout.write(`${text}\n`)

function printUsage() {
  print(`Usage: dk-dsh-edge-cli [--db <path>] [--config <path>] <command>
Commands:
  install [--addon-dir <path>] [--port <17900>] [--host <127.0.0.1>] [--no-enable]
  uninstall [--addon-dir <path>] [--keep-config]
  enable [--port <17900>] [--host <127.0.0.1>]
  disable
  feishu set --app-id <cli_xxx> (--app-secret <secret>|--app-secret-stdin) [--api-base <https://...>] [--authorize-base <https://...>] [--link-mode web_app|web_url] [--web-url <https://...>] [--auth-only|--allow-token] [--auto-provision|--no-auto-provision] [--default-bots <id1,id2>] [--default-rate <n>] [--default-daily <n>] [--default-concurrent <n>] [--default-push-privacy minimal|preview] [--allow-loopback]
  feishu auto-provision [--enable|--disable] [--bots <id1,id2>] [--rate <n>] [--daily <n>] [--concurrent <n>] [--push-privacy minimal|preview]
  feishu status
  feishu clear
  user add --id <id> --name <name> [--rate <n>] [--daily <n>] [--concurrent <n>]   (0 = unlimited)
  user quota --id <id> [--rate <n>] [--daily <n>] [--concurrent <n>]              (0 = unlimited)
  user list
  user enable --id <id>
  user disable --id <id>
  user admin --id <id> [--enable|--disable]
  user bind-feishu --id <id> --open-id <ou_...>
  user unbind-feishu --id <id>
  session revoke --user <userId>
  token create --user <userId> [--label <label>]
  token list [--user <userId>]
  token revoke --id <tokenId>
  grant add --user <userId> --bot <botId> [--shared]
  grant list [--user <userId>]
  grant revoke --user <userId> --bot <botId>
  push set --user <userId> --url <https://...> [--driver bark|webhook] [--privacy preview|minimal] [--secret <key>] [--shortcut <name>] [--web-url <https://...>]
  push set --user <userId> --driver feishu --open-id <ou_...> [--receive-id-type open_id|chat_id|union_id|user_id] [--privacy minimal|preview] [--web-url <https://...>]
  push test --user <userId> [--allow-loopback]
  status`)
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const [group, action] = positionals
  if (!group || group === 'help' || flags.help) {
    printUsage()
    return
  }

  const configPath = typeof flags.config === 'string' && flags.config.trim() !== ''
    ? flags.config.trim()
    : defaultGatewayConfigPath()
  const addonDir = typeof flags['addon-dir'] === 'string' && flags['addon-dir'].trim() !== ''
    ? resolve(flags['addon-dir'].trim())
    : (typeof flags.config === 'string' && flags.config.trim() !== ''
        ? join(dirname(resolve(configPath)), 'addon')
        : defaultGatewayAddonDir())

  if (group === 'install') {
    const srcRoot = resolve(import.meta.dirname, '..')
    const entries = ['package.json', 'index.js', 'src', 'bin', 'README.md']
    if (resolve(srcRoot) !== resolve(addonDir)) {
      mkdirSync(dirname(addonDir), { recursive: true, mode: 0o700 })
      const stagingDir = join(dirname(addonDir), `.addon-staging-${process.pid}-${Date.now()}`)
      try {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 })
        for (const entry of entries) {
          const from = join(srcRoot, entry)
          if (!existsSync(from)) continue
          cpSync(from, join(stagingDir, entry), { recursive: true, dereference: true })
        }
        let addonVersion = 'unknown'
        let addonName = 'dk-dsh-edge-gateway'
        try {
          const pkg = JSON.parse(readFileSync(join(stagingDir, 'package.json'), 'utf8'))
          if (typeof pkg?.version === 'string') addonVersion = pkg.version
          if (typeof pkg?.name === 'string') addonName = pkg.name
        } catch { /* ignore unreadable package.json */ }
        writeFileSync(join(stagingDir, '.installed.json'), `${JSON.stringify({
          name: addonName,
          version: addonVersion,
          source: 'local',
          installedAt: Date.now(),
        }, null, 2)}\n`, { mode: 0o600 })
        rmSync(addonDir, { recursive: true, force: true })
        renameSync(stagingDir, addonDir)
      } catch (err) {
        rmSync(stagingDir, { recursive: true, force: true })
        throw err
      }
    }
    let nextCfg = readGatewayConfig(configPath)
    if (flags['no-enable'] !== true) {
      const patch = { enabled: true }
      if (flags.port !== undefined) {
        const port = Number(flags.port)
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port: ${flags.port}`)
        }
        patch.port = port
      }
      if (typeof flags.host === 'string' && flags.host.trim() !== '') {
        patch.host = flags.host.trim()
      }
      nextCfg = writeGatewayConfig(configPath, patch)
    }
    const { feishu: rawFeishu, ...safeNext } = nextCfg
    const redactedFeishu = redactFeishuForOutput(rawFeishu)
    print(JSON.stringify({
      ok: true,
      installed: true,
      addonDir,
      configPath,
      ...safeNext,
      ...(redactedFeishu ? { feishu: redactedFeishu } : {}),
    }, null, 2))
    return
  }

  if (group === 'uninstall') {
    const existed = existsSync(addonDir)
    rmSync(addonDir, { recursive: true, force: true })
    if (flags['keep-config'] !== true && existsSync(configPath)) {
      writeGatewayConfig(configPath, { enabled: false })
    }
    print(JSON.stringify({
      ok: true,
      installed: false,
      removed: existed,
      addonDir,
      configPath,
    }, null, 2))
    return
  }

  if (group === 'enable' || group === 'disable') {
    const patch = { enabled: group === 'enable' }
    if (group === 'enable' && flags.port !== undefined) {
      const port = Number(flags.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${flags.port}`)
      }
      patch.port = port
    }
    if (group === 'enable' && typeof flags.host === 'string' && flags.host.trim() !== '') {
      patch.host = flags.host.trim()
    }
    const next = writeGatewayConfig(configPath, patch)
    const { feishu: rawFeishu, ...safeNext } = next
    const redactedFeishu = redactFeishuForOutput(rawFeishu)
    print(JSON.stringify({
      ok: true,
      configPath,
      ...safeNext,
      ...(redactedFeishu ? { feishu: redactedFeishu } : {}),
    }, null, 2))
    return
  }

  if (group === 'feishu') {
    const allowLoopback = flags['allow-loopback'] === true
    if (action === 'set') {
      const appId = required(flags, 'app-id')
      const appSecret = await resolveFeishuSecretInput(flags)
      const rawLinkMode = flags['link-mode']
      if (rawLinkMode !== undefined && rawLinkMode !== 'web_app' && rawLinkMode !== 'web_url') {
        throw new Error(`Invalid --link-mode "${rawLinkMode}" (expected web_app or web_url)`)
      }
      const rawApiBase = typeof flags['api-base'] === 'string' && flags['api-base'].trim() !== ''
        ? flags['api-base'].trim().replace(/\/+$/, '')
        : undefined
      if (rawApiBase !== undefined && !isAllowedPushUrl(rawApiBase, { allowInsecureLoopback: allowLoopback })) {
        throw new Error('Feishu --api-base must use HTTPS')
      }
      const rawAuthorizeBase = typeof flags['authorize-base'] === 'string' && flags['authorize-base'].trim() !== ''
        ? flags['authorize-base'].trim().replace(/\/+$/, '')
        : undefined
      if (rawAuthorizeBase !== undefined && !isAllowedPushUrl(rawAuthorizeBase, { allowInsecureLoopback: allowLoopback })) {
        throw new Error('Feishu --authorize-base must use HTTPS')
      }
      const rawWebUrl = typeof flags['web-url'] === 'string' && flags['web-url'].trim() !== ''
        ? flags['web-url'].trim().replace(/\/+$/, '')
        : undefined
      if (rawWebUrl !== undefined && !isAllowedPushUrl(rawWebUrl, { allowInsecureLoopback: allowLoopback })) {
        throw new Error('Feishu --web-url must use HTTPS')
      }
      const authOnly = flags['allow-token'] !== true
      if (flags['auto-provision'] === true && flags['no-auto-provision'] === true) {
        throw new Error('Cannot specify both --auto-provision and --no-auto-provision')
      }
      const existingFeishu = normalizeFeishuConfig(readGatewayConfig(configPath).feishu)
      const autoProvision = flags['auto-provision'] === true
        ? true
        : flags['no-auto-provision'] === true
          ? false
          : Boolean(existingFeishu?.autoProvision)
      const defaultBotIds = flags['default-bots'] !== undefined
        ? parseBotIdList(String(flags['default-bots']))
        : (existingFeishu?.defaultBotIds ?? [])
      if (autoProvision && defaultBotIds.length === 0) {
        throw new Error('Enabling auto-provision requires --default-bots <botId1,botId2>')
      }
      const defaultRateLimitPerMin = flags['default-rate'] !== undefined
        ? parseNonNegativeInt(flags['default-rate'], 'default-rate')
        : (existingFeishu?.defaultRateLimitPerMin ?? 0)
      const defaultDailyQuota = flags['default-daily'] !== undefined
        ? parseNonNegativeInt(flags['default-daily'], 'default-daily')
        : (existingFeishu?.defaultDailyQuota ?? 0)
      const defaultMaxConcurrentRuns = flags['default-concurrent'] !== undefined
        ? parseNonNegativeInt(flags['default-concurrent'], 'default-concurrent')
        : (existingFeishu?.defaultMaxConcurrentRuns ?? 0)
      const defaultPushPrivacy = flags['default-push-privacy'] !== undefined
        ? parsePushPrivacyFlag(flags['default-push-privacy'], 'default-push-privacy')
        : (existingFeishu?.defaultPushPrivacy ?? 'minimal')
      const normalized = normalizeFeishuConfig({
        appId,
        appSecret,
        ...(rawApiBase !== undefined ? { apiBaseUrl: rawApiBase } : {}),
        ...(rawAuthorizeBase !== undefined ? { authorizeBaseUrl: rawAuthorizeBase } : {}),
        ...(rawLinkMode !== undefined ? { linkMode: rawLinkMode } : {}),
        ...(rawWebUrl !== undefined ? { webBaseUrl: rawWebUrl } : {}),
        authOnly,
        autoProvision,
        defaultBotIds,
        defaultRateLimitPerMin,
        defaultDailyQuota,
        defaultMaxConcurrentRuns,
        defaultPushPrivacy,
      })
      if (!normalized) throw new Error('Invalid Feishu configuration')
      writeGatewayConfig(configPath, { feishu: normalized })
      print(JSON.stringify({
        ok: true,
        configPath,
        feishu: redactFeishuForOutput(normalized),
      }, null, 2))
      return
    }
    if (action === 'auto-provision') {
      const existing = normalizeFeishuConfig(readGatewayConfig(configPath).feishu)
      if (!existing) {
        throw new Error('Feishu app credentials must be configured first via "feishu set"')
      }
      if (flags.enable === true && flags.disable === true) {
        throw new Error('Cannot specify both --enable and --disable')
      }
      const nextAutoProvision = flags.enable === true
        ? true
        : flags.disable === true
          ? false
          : existing.autoProvision
      const nextBots = flags.bots !== undefined
        ? parseBotIdList(String(flags.bots))
        : existing.defaultBotIds
      if (nextAutoProvision && nextBots.length === 0) {
        throw new Error('Enabling auto-provision requires --bots <botId1,botId2>')
      }
      const nextRate = flags.rate !== undefined
        ? parseNonNegativeInt(flags.rate, 'rate')
        : existing.defaultRateLimitPerMin
      const nextDaily = flags.daily !== undefined
        ? parseNonNegativeInt(flags.daily, 'daily')
        : existing.defaultDailyQuota
      const nextConcurrent = flags.concurrent !== undefined
        ? parseNonNegativeInt(flags.concurrent, 'concurrent')
        : existing.defaultMaxConcurrentRuns
      const nextPrivacy = flags['push-privacy'] !== undefined
        ? parsePushPrivacyFlag(flags['push-privacy'], 'push-privacy')
        : existing.defaultPushPrivacy
      const normalized = normalizeFeishuConfig({
        ...existing,
        autoProvision: nextAutoProvision,
        defaultBotIds: nextBots,
        defaultRateLimitPerMin: nextRate,
        defaultDailyQuota: nextDaily,
        defaultMaxConcurrentRuns: nextConcurrent,
        defaultPushPrivacy: nextPrivacy,
      })
      if (!normalized) throw new Error('Invalid Feishu configuration')
      writeGatewayConfig(configPath, { feishu: normalized })
      print(JSON.stringify({
        ok: true,
        configPath,
        feishu: redactFeishuForOutput(normalized),
      }, null, 2))
      return
    }
    if (action === 'status') {
      const redacted = redactFeishuForOutput(readGatewayConfig(configPath).feishu)
      print(JSON.stringify(redacted ? {
        configured: true,
        ...redacted,
      } : {
        configured: false,
        appId: null,
        apiBaseUrl: null,
        authorizeBaseUrl: null,
        linkMode: null,
        webBaseUrl: null,
        authOnly: false,
        autoProvision: false,
        defaultBotIds: [],
        hasSecret: false,
      }, null, 2))
      return
    }
    if (action === 'clear') {
      writeGatewayConfig(configPath, { feishu: null })
      print(JSON.stringify({ ok: true, configPath, configured: false }, null, 2))
      return
    }
    printUsage()
    process.exitCode = 1
    return
  }

  const dbPath = typeof flags.db === 'string' && flags.db.trim() !== '' ? flags.db.trim() : defaultGatewayDbPath()
  const store = createGatewayStore(dbPath)
  try {
    if (group === 'status') {
      const config = readGatewayConfig(configPath)
      print(JSON.stringify({
        dbPath,
        configPath,
        addonDir,
        installed: existsSync(join(addonDir, 'index.js')),
        enabled: config.enabled === true,
        feishuConfigured: Boolean(normalizeFeishuConfig(config.feishu)),
        ...store.stats(),
      }, null, 2))
      return
    }

    if (group === 'user') {
      if (action === 'add') {
        const user = store.createUser({
          id: required(flags, 'id'),
          name: required(flags, 'name'),
          ...(flags.rate !== undefined ? { rateLimitPerMin: parseNonNegativeInt(flags.rate, 'rate') } : {}),
          ...(flags.daily !== undefined ? { dailyQuota: parseNonNegativeInt(flags.daily, 'daily') } : {}),
          ...(flags.concurrent !== undefined ? { maxConcurrentRuns: parseNonNegativeInt(flags.concurrent, 'concurrent') } : {}),
        })
        print(JSON.stringify(user, null, 2))
        return
      }
      if (action === 'quota') {
        const userId = required(flags, 'id')
        if (flags.rate === undefined && flags.daily === undefined && flags.concurrent === undefined) {
          throw new Error('Specify at least one of --rate, --daily, or --concurrent (0 = unlimited)')
        }
        const patch = {
          ...(flags.rate !== undefined ? { rateLimitPerMin: parseNonNegativeInt(flags.rate, 'rate') } : {}),
          ...(flags.daily !== undefined ? { dailyQuota: parseNonNegativeInt(flags.daily, 'daily') } : {}),
          ...(flags.concurrent !== undefined ? { maxConcurrentRuns: parseNonNegativeInt(flags.concurrent, 'concurrent') } : {}),
        }
        const updated = store.updateUserQuotas(userId, patch)
        if (!updated) throw new Error('User not found')
        print(JSON.stringify(updated, null, 2))
        return
      }
      if (action === 'list') {
        print(JSON.stringify(store.listUsers(), null, 2))
        return
      }
      if (action === 'enable' || action === 'disable') {
        const ok = store.setUserEnabled(required(flags, 'id'), action === 'enable')
        if (!ok) throw new Error('User not found')
        print(JSON.stringify({ ok: true, id: flags.id, enabled: action === 'enable' }))
        return
      }
      if (action === 'admin') {
        const userId = required(flags, 'id')
        if (flags.enable === true && flags.disable === true) {
          throw new Error('Cannot specify both --enable and --disable')
        }
        const current = store.getUser(userId)
        if (!current) throw new Error('User not found')
        const admin = flags.enable === true
          ? true
          : flags.disable === true
            ? false
            : current.admin === true
        const ok = store.setAdmin(userId, admin)
        if (!ok) throw new Error('User not found')
        print(JSON.stringify({ ok: true, id: userId, admin }))
        return
      }
      if (action === 'bind-feishu') {
        const userId = required(flags, 'id')
        const rawOpenId = required(flags, 'open-id')
        const recipient = parseFeishuRecipient(rawOpenId, 'open_id')
        if (!recipient || !recipient.receiveId.startsWith('ou_')) {
          throw new Error('Invalid Feishu open_id (expected ou_...)')
        }
        const ok = store.setUserFeishuOpenId(userId, recipient.receiveId)
        if (!ok) throw new Error('User not found')
        print(JSON.stringify({ ok: true, id: userId, feishuOpenId: recipient.receiveId }))
        return
      }
      if (action === 'unbind-feishu') {
        const userId = required(flags, 'id')
        const ok = store.setUserFeishuOpenId(userId, null)
        if (!ok) throw new Error('User not found')
        print(JSON.stringify({ ok: true, id: userId, feishuOpenId: null }))
        return
      }
    }

    if (group === 'session' && action === 'revoke') {
      const userId = required(flags, 'user')
      const count = store.revokeWebSessionsByUser(userId)
      print(JSON.stringify({ ok: true, userId, revoked: count }))
      return
    }

    if (group === 'token') {
      if (action === 'create') {
        const userId = required(flags, 'user')
        if (!store.getUser(userId)) throw new Error(`Unknown user: ${userId}`)
        const { raw, tokenHash, tokenPrefix } = generateToken()
        const rec = store.createToken({
          id: `tok_${randomUUID().slice(0, 8)}`,
          userId,
          label: typeof flags.label === 'string' ? flags.label : '',
          tokenHash,
          tokenPrefix,
        })
        print(JSON.stringify({ ...rec, token: raw }, null, 2))
        return
      }
      if (action === 'list') {
        const userId = typeof flags.user === 'string' ? flags.user : undefined
        print(JSON.stringify(store.listTokens(userId), null, 2))
        return
      }
      if (action === 'revoke') {
        const ok = store.revokeToken(required(flags, 'id'))
        if (!ok) throw new Error('Active token not found')
        print(JSON.stringify({ ok: true, id: flags.id }))
        return
      }
    }

    if (group === 'grant') {
      if (action === 'add') {
        const userId = required(flags, 'user')
        const user = store.getUser(userId)
        if (!user) throw new Error(`Unknown user: ${userId}`)
        if (!user.enabled) throw new Error(`User is disabled: ${userId}`)
        const botId = required(flags, 'bot')
        const ok = store.grantBot({ userId, botId, shared: flags.shared === true })
        if (!ok) throw new Error(`Cannot grant bot to user: ${userId}`)
        print(JSON.stringify({ ok: true, userId, botId, shared: flags.shared === true }))
        return
      }
      if (action === 'list') {
        const all = store.listAllGrants()
        const out = typeof flags.user === 'string' ? all.filter(g => g.userId === flags.user) : all
        print(JSON.stringify(out, null, 2))
        return
      }
      if (action === 'revoke') {
        const userId = required(flags, 'user')
        const botId = required(flags, 'bot')
        if (store.ownerOf(botId) === userId) throw new Error('Cannot revoke bot owner')
        const ok = store.revokeGrant(userId, botId)
        if (!ok) throw new Error('Grant not found')
        print(JSON.stringify({ ok: true, userId, botId }))
        return
      }
    }

    if (group === 'push') {
      if (action === 'set') {
        const userId = required(flags, 'user')
        if (!store.getUser(userId)) throw new Error(`Unknown user: ${userId}`)
        const rawDriver = flags.driver === undefined ? 'bark' : String(flags.driver).trim().toLowerCase()
        if (rawDriver !== 'bark' && rawDriver !== 'webhook' && rawDriver !== 'feishu') {
          throw new Error(`Unsupported --driver "${rawDriver}" (expected bark, webhook, or feishu)`)
        }
        const allowLoopback = flags['allow-loopback'] === true
        const webBaseUrl = typeof flags['web-url'] === 'string' && flags['web-url'].trim() !== ''
          ? flags['web-url'].trim().replace(/\/+$/, '')
          : null
        if (webBaseUrl !== null && !isAllowedPushUrl(webBaseUrl, { allowInsecureLoopback: allowLoopback })) {
          throw new Error('--web-url must use HTTPS')
        }
        if (rawDriver === 'feishu') {
          const rawRecipient = flags['open-id'] ?? flags['receive-id'] ?? flags.url
          const recipient = parseFeishuRecipient(
            typeof rawRecipient === 'string' ? rawRecipient : '',
            typeof flags['receive-id-type'] === 'string' ? flags['receive-id-type'] : undefined,
          )
          if (!recipient) {
            throw new Error('Missing or invalid Feishu recipient (--open-id ou_... or feishu://open_id/...)')
          }
          const privacyMode = flags.privacy === 'preview' ? 'preview' : 'minimal'
          const existingUser = store.getUser(userId)
          if (recipient.receiveIdType === 'open_id' && !existingUser.feishuOpenId) {
            store.setUserFeishuOpenId(userId, recipient.receiveId)
          }
          const target = store.setPushTarget({
            userId,
            driver: 'feishu',
            endpointUrl: recipient.endpointUrl,
            privacyMode,
            secret: null,
            shortcutName: '看Bot结果',
            webBaseUrl,
            enabled: true,
          })
          const feishuConfigured = Boolean(normalizeFeishuConfig(readGatewayConfig(configPath).feishu))
          print(JSON.stringify({
            ok: true,
            userId: target.userId,
            driver: target.driver,
            receiveId: recipient.receiveId,
            receiveIdType: recipient.receiveIdType,
            privacyMode: target.privacyMode,
            webBaseUrl: target.webBaseUrl,
            enabled: target.enabled,
            feishuConfigured,
          }))
          return
        }
        const target = store.setPushTarget({
          userId,
          driver: rawDriver,
          endpointUrl: required(flags, 'url'),
          privacyMode: flags.privacy === 'minimal' ? 'minimal' : 'preview',
          secret: typeof flags.secret === 'string' ? flags.secret : null,
          shortcutName: typeof flags.shortcut === 'string' ? flags.shortcut : '看Bot结果',
          webBaseUrl,
          enabled: true,
        })
        print(JSON.stringify({
          ok: true,
          userId: target.userId,
          driver: target.driver,
          privacyMode: target.privacyMode,
          webBaseUrl: target.webBaseUrl,
          enabled: target.enabled,
        }))
        return
      }
      if (action === 'test') {
        const userId = required(flags, 'user')
        const config = readGatewayConfig(configPath)
        const dispatcher = createPushDispatcher({
          store,
          feishu: config.feishu,
          allowInsecureLoopbackPush: flags['allow-loopback'] === true,
        })
        const res = await dispatcher.sendTestPush(userId)
        if (!res.ok) throw res.error ?? new Error('Push test failed')
        print(JSON.stringify({ ok: true, status: res.status }))
        return
      }
    }

    printUsage()
    process.exitCode = 1
  } finally {
    store.close()
  }
}

main().catch((err) => {
  console.error(`Error: ${err?.message ?? err}`)
  process.exit(1)
})
