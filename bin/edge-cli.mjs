#!/usr/bin/env node
// Local administration CLI for the built-in dk-dsh-bots edge gateway.
// Manages enable/disable toggle, users, Bearer tokens, Bot grants, push targets, and status.
import { randomUUID } from 'node:crypto'
import { generateToken } from '../src/edge/auth.js'
import { createPushDispatcher } from '../src/edge/push.js'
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

const print = text => process.stdout.write(`${text}\n`)

function printUsage() {
  print(`Usage: dk-dsh-edge-cli [--db <path>] [--config <path>] <command>
Commands:
  enable [--port <17900>] [--host <127.0.0.1>]
  disable
  user add --id <id> --name <name> [--rate <n>] [--daily <n>] [--concurrent <n>]
  user list
  user enable --id <id>
  user disable --id <id>
  token create --user <userId> [--label <label>]
  token list [--user <userId>]
  token revoke --id <tokenId>
  grant add --user <userId> --bot <botId> [--shared]
  grant list [--user <userId>]
  grant revoke --user <userId> --bot <botId>
  push set --user <userId> --url <https://...> [--driver bark|webhook] [--privacy preview|minimal] [--secret <key>] [--shortcut <name>] [--web-url <https://...>]
  push test --user <userId>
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
    print(JSON.stringify({ ok: true, configPath, ...next }, null, 2))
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
        const webBaseUrl = typeof flags['web-url'] === 'string' && flags['web-url'].trim() !== ''
          ? flags['web-url'].trim().replace(/\/+$/, '')
          : null
        const target = store.setPushTarget({
          userId,
          driver: flags.driver === 'webhook' ? 'webhook' : 'bark',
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
        const dispatcher = createPushDispatcher({ store })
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
