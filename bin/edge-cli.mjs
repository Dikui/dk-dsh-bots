#!/usr/bin/env node
// Local administration CLI for the built-in dk-dsh-bots edge gateway.
// Manages enable/disable toggle, users, Bearer tokens, Bot grants, push targets, and status.
import { randomUUID } from 'node:crypto'
import { generateToken } from '../src/edge/auth.js'
import {
  createPushDispatcher,
  isAllowedPushUrl,
  normalizeFeishuConfig,
  parseFeishuRecipient,
} from '../src/edge/push.js'
import {
  createGatewayStore,
  defaultGatewayConfigPath,
  defaultGatewayDbPath,
  readGatewayConfig,
  writeGatewayConfig,
} from '../src/edge/store.js'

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
    hasSecret: true,
  }
}

const print = text => process.stdout.write(`${text}\n`)

function printUsage() {
  print(`Usage: dk-dsh-edge-cli [--db <path>] [--config <path>] <command>
Commands:
  enable [--port <17900>] [--host <127.0.0.1>]
  disable
  feishu set --app-id <cli_xxx> --app-secret <secret> [--api-base <https://...>] [--authorize-base <https://...>] [--link-mode web_app|web_url] [--web-url <https://...>] [--auth-only|--allow-token] [--allow-loopback]
  feishu status
  feishu clear
  user add --id <id> --name <name> [--rate <n>] [--daily <n>] [--concurrent <n>]
  user list
  user enable --id <id>
  user disable --id <id>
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
      const appSecret = required(flags, 'app-secret')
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
      const normalized = normalizeFeishuConfig({
        appId,
        appSecret,
        ...(rawApiBase !== undefined ? { apiBaseUrl: rawApiBase } : {}),
        ...(rawAuthorizeBase !== undefined ? { authorizeBaseUrl: rawAuthorizeBase } : {}),
        ...(rawLinkMode !== undefined ? { linkMode: rawLinkMode } : {}),
        ...(rawWebUrl !== undefined ? { webBaseUrl: rawWebUrl } : {}),
        authOnly,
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
          ...(flags.rate ? { rateLimitPerMin: Number(flags.rate) } : {}),
          ...(flags.daily ? { dailyQuota: Number(flags.daily) } : {}),
          ...(flags.concurrent ? { maxConcurrentRuns: Number(flags.concurrent) } : {}),
        })
        print(JSON.stringify(user, null, 2))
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
        if (!store.getUser(userId)) throw new Error(`Unknown user: ${userId}`)
        const botId = required(flags, 'bot')
        store.grantBot({ userId, botId, shared: flags.shared === true })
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
        const ok = store.revokeGrant(required(flags, 'user'), required(flags, 'bot'))
        if (!ok) throw new Error('Grant not found')
        print(JSON.stringify({ ok: true, userId: flags.user, botId: flags.bot }))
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
