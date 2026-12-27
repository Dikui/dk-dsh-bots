#!/usr/bin/env node
// Local administration CLI for the pure Remote MCP dk-dsh-edge-gateway addon.
// Shares gateway.sqlite v2 (protected by SQLite BEGIN IMMEDIATE migration locking)
// and config.json with the desktop edge-admin UI.
// Commands: user, token, grant, thread, connect-info, status, enable, disable.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { generateToken, hashMemberPin, validateMemberPin } from '../src/auth.js'
import { buildConnectInfo } from '../src/connect-templates.js'
import { generatePasscode } from '../src/oauth.js'
import { buildShortcutFile } from '../src/shortcut.js'
import {
  createGatewayStore,
  defaultGatewayAddonDir,
  defaultGatewayConfigPath,
  defaultGatewayDbPath,
  readGatewayConfig,
  validateAccessPasscode,
  validateHttpsPublicBaseUrl,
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

function isAddonInstalled(addonDir) {
  if (!existsSync(addonDir)) return false
  try {
    if (lstatSync(addonDir).isSymbolicLink()) return false
    const currentPath = join(addonDir, 'current.json')
    if (existsSync(currentPath)) {
      if (lstatSync(currentPath).isSymbolicLink()) return false
      const current = JSON.parse(readFileSync(currentPath, 'utf8'))
      if (typeof current?.release !== 'string' || current.release === '') return false
      const entryPath = join(addonDir, current.release, 'index.js')
      if (!existsSync(entryPath) || lstatSync(entryPath).isSymbolicLink()) return false
      const realAddon = realpathSync(addonDir)
      const realEntry = realpathSync(entryPath)
      return realEntry.startsWith(realAddon + sep)
    }
    const flatEntry = join(addonDir, 'index.js')
    return existsSync(flatEntry) && !lstatSync(flatEntry).isSymbolicLink()
  } catch {
    return false
  }
}

const print = text => process.stdout.write(`${text}\n`)

function printUsage() {
  print(`Usage: dk-dsh-edge-cli [--db <path>] [--config <path>] <command>
Commands:
  enable [--port <17900>] [--host <127.0.0.1>] [--url <https://...>] [--trusted-proxy]
  disable
  status
  user add --id <id> --name <name> [--rate <n>] [--daily <n>] [--concurrent <n>]   (0 = unlimited)
  user quota --id <id> [--rate <n>] [--daily <n>] [--concurrent <n>]              (0 = unlimited)
  user pin --id <id> (--pin <pin> | --clear)
  user list
  user enable --id <id>
  user disable --id <id>
  token create --user <userId> [--label <label>]
  token list [--user <userId>]
  token revoke --id <tokenId>
  grant add --user <userId> --bot <botId>
  grant list [--user <userId>] [--bot <botId>]
  grant revoke --user <userId> --bot <botId>
  thread list [--user <userId>] [--bot <botId>]
  passcode <show|set <code>|set --random|clear>
  request list
  request approve --id <reqId> --bot <botId[,botId2]> [--user <id>] [--name <name>] [--rate <n>] [--daily <n>] [--concurrent <n>]
  request deny --id <reqId> [--reason <text>]
  shortcut --out <path> [--generic | --url <https://...>] [--unsigned]
  connect-info --user <userId> [--url <https://...>] [--lang <zh|en>] [--format <json|prompt|skill>]`)
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const [group, action] = positionals
  if (!group || group === 'help' || flags.help) {
    printUsage()
    return
  }

  const configPath = typeof flags.config === 'string' && flags.config.trim() !== ''
    ? resolve(flags.config.trim())
    : defaultGatewayConfigPath()
  const addonDir = typeof flags['addon-dir'] === 'string' && flags['addon-dir'].trim() !== ''
    ? resolve(flags['addon-dir'].trim())
    : (typeof flags.config === 'string' && flags.config.trim() !== ''
        ? join(dirname(configPath), 'addon')
        : defaultGatewayAddonDir())

  if (group === 'enable' || group === 'disable') {
    const patch = { enabled: group === 'enable' }
    if (group === 'enable') {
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
      if (flags.url !== undefined) {
        patch.publicBaseUrl = validateHttpsPublicBaseUrl(flags.url === true ? '' : String(flags.url))
      }
      if (flags['trusted-proxy'] === true) {
        patch.trustedProxy = true
      } else if (flags['no-trusted-proxy'] === true) {
        patch.trustedProxy = false
      }
    }
    const next = writeGatewayConfig(configPath, patch)
    print(JSON.stringify({ ok: true, configPath, ...next }, null, 2))
    return
  }

  if (group === 'passcode') {
    if (action === 'show') {
      const cfg = readGatewayConfig(configPath)
      print(JSON.stringify({ ok: true, accessPasscode: cfg.accessPasscode ?? null, enabled: Boolean(cfg.accessPasscode) }, null, 2))
      return
    }
    if (action === 'clear') {
      const next = writeGatewayConfig(configPath, { accessPasscode: null })
      print(JSON.stringify({ ok: true, accessPasscode: next.accessPasscode ?? null, enabled: false }, null, 2))
      return
    }
    if (action === 'set') {
      const rawCode = flags.random === true ? generatePasscode(6) : positionals[2]
      if (!rawCode) throw new Error('Specify a passcode (4-32 chars) or pass --random')
      const validated = validateAccessPasscode(String(rawCode))
      const next = writeGatewayConfig(configPath, { accessPasscode: validated })
      print(JSON.stringify({ ok: true, accessPasscode: next.accessPasscode ?? null, enabled: true }, null, 2))
      return
    }
    printUsage()
    process.exitCode = 1
    return
  }

  if (group === 'shortcut') {
    const outPath = resolve(required(flags, 'out'))
    const generic = flags.generic === true
    if (flags.generic !== undefined && (!generic || flags.url !== undefined)) {
      throw new Error('Use --generic without a value or --url.')
    }
    let publicBaseUrl
    if (!generic) {
      publicBaseUrl = flags.url !== undefined
        ? validateHttpsPublicBaseUrl(flags.url === true ? '' : String(flags.url))
        : readGatewayConfig(configPath).publicBaseUrl
    }
    const built = buildShortcutFile({ publicBaseUrl, generic, sign: flags.unsigned !== true })
    writeFileSync(outPath, built.bytes, { mode: 0o600 })
    print(JSON.stringify({
      ok: true,
      outPath,
      filename: built.filename,
      signed: built.signed,
      actionCount: built.actionCount,
      bytes: built.bytes.length,
      publicBaseUrl: built.publicBaseUrl,
    }, null, 2))
    return
  }

  const dbPath = typeof flags.db === 'string' && flags.db.trim() !== ''
    ? resolve(flags.db.trim())
    : defaultGatewayDbPath()
  const store = createGatewayStore(dbPath)
  try {
    if (group === 'status') {
      const config = readGatewayConfig(configPath)
      print(JSON.stringify({
        dbPath,
        configPath,
        addonDir,
        installed: isAddonInstalled(addonDir),
        enabled: config.enabled === true,
        host: config.host ?? '127.0.0.1',
        port: config.port ?? 17900,
        publicBaseUrl: config.publicBaseUrl ?? null,
        trustedProxy: config.trustedProxy === true,
        hasAccessPasscode: Boolean(config.accessPasscode),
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
        const updated = store.updateUserQuotas(userId, {
          ...(flags.rate !== undefined ? { rateLimitPerMin: parseNonNegativeInt(flags.rate, 'rate') } : {}),
          ...(flags.daily !== undefined ? { dailyQuota: parseNonNegativeInt(flags.daily, 'daily') } : {}),
          ...(flags.concurrent !== undefined ? { maxConcurrentRuns: parseNonNegativeInt(flags.concurrent, 'concurrent') } : {}),
        })
        if (!updated) throw new Error('User not found')
        print(JSON.stringify(updated, null, 2))
        return
      }
      if (action === 'list') {
        print(JSON.stringify(store.listUsers(), null, 2))
        return
      }
      if (action === 'enable' || action === 'disable') {
        const id = required(flags, 'id')
        const ok = store.setUserEnabled(id, action === 'enable')
        if (!ok) throw new Error('User not found')
        print(JSON.stringify({ ok: true, id, enabled: action === 'enable' }))
        return
      }
      if (action === 'pin') {
        const id = required(flags, 'id')
        if (!store.getUser(id)) throw new Error(`Unknown user: ${id}`)
        if (flags.clear === true) {
          store.setUserPin(id, { pinSalt: null, pinHash: null })
          print(JSON.stringify({ ok: true, id, hasPin: false }))
          return
        }
        const cleanPin = validateMemberPin(required(flags, 'pin'))
        const { pinSalt, pinHash } = hashMemberPin(cleanPin)
        store.setUserPin(id, { pinSalt, pinHash })
        print(JSON.stringify({ ok: true, id, hasPin: true }))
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
        const id = required(flags, 'id')
        const ok = store.revokeToken(id)
        if (!ok) throw new Error('Active token not found')
        print(JSON.stringify({ ok: true, id }))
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
        const ok = store.grantBot({ userId, botId })
        if (!ok) throw new Error(`Cannot grant bot to user: ${userId}`)
        print(JSON.stringify({ ok: true, userId, botId }))
        return
      }
      if (action === 'list') {
        const userId = typeof flags.user === 'string' ? flags.user : undefined
        const botId = typeof flags.bot === 'string' ? flags.bot : undefined
        print(JSON.stringify(store.listAllGrants({ userId, botId }), null, 2))
        return
      }
      if (action === 'revoke') {
        const userId = required(flags, 'user')
        const botId = required(flags, 'bot')
        const ok = store.revokeGrant(userId, botId)
        if (!ok) throw new Error('Grant not found')
        print(JSON.stringify({ ok: true, userId, botId }))
        return
      }
    }

    if (group === 'thread' && action === 'list') {
      const userId = typeof flags.user === 'string' ? flags.user : undefined
      const botId = typeof flags.bot === 'string' ? flags.bot : undefined
      const threads = store.listThreads({ userId, botId }).map((thr) => {
        const latestRun = store.getLatestRunByThread(thr.threadId)
        return {
          ...thr,
          activeRun: latestRun ? {
            runId: latestRun.runId,
            rootWorkId: latestRun.rootWorkId,
            status: latestRun.status,
            stateVersion: latestRun.stateVersion,
            updatedAt: latestRun.updatedAt,
          } : null,
        }
      })
      print(JSON.stringify(threads, null, 2))
      return
    }

    if (group === 'request') {
      if (action === 'list') {
        print(JSON.stringify(store.listOAuthRequests(), null, 2))
        return
      }
      if (action === 'approve') {
        const requestId = required(flags, 'id')
        const rawBots = required(flags, 'bot')
        const botIds = [...new Set(rawBots.split(',').map(s => s.trim()).filter(Boolean))]
        if (botIds.length === 0) throw new Error('Specify at least one --bot <botId>')
        const req = store.getOAuthRequest(requestId)
        if (!req) throw new Error(`Unknown request: ${requestId}`)
        if (req.status !== 'pending') throw new Error(`Request is already ${req.status}`)
        const explicitUserId = typeof flags.user === 'string' && flags.user.trim() !== '' ? flags.user.trim() : ''
        let user = explicitUserId ? store.getUser(explicitUserId) : null
        if (user && !user.enabled) throw new Error(`User is disabled: ${explicitUserId}`)
        if (!user) {
          const displayName = (typeof flags.name === 'string' && flags.name.trim() !== '' ? flags.name.trim() : req.applicantName).slice(0, 60)
          const slug = displayName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
          const baseId = explicitUserId || slug || `member_${randomBytes(3).toString('hex')}`
          let uniqueId = baseId
          if (!explicitUserId) {
            let suffix = 2
            while (store.getUser(uniqueId)) {
              uniqueId = `${baseId}-${suffix}`
              suffix += 1
            }
          }
          user = store.saveUser({
            id: uniqueId,
            name: displayName,
            ...(flags.rate !== undefined ? { rateLimitPerMin: parseNonNegativeInt(flags.rate, 'rate') } : {}),
            ...(flags.daily !== undefined ? { dailyQuota: parseNonNegativeInt(flags.daily, 'daily') } : {}),
            ...(flags.concurrent !== undefined ? { maxConcurrentRuns: parseNonNegativeInt(flags.concurrent, 'concurrent') } : {}),
          })
        }
        for (const botId of botIds) {
          store.grantBot({ userId: user.id, botId })
        }
        const approved = store.approveOAuthRequest({ requestId, userId: user.id, botIds })
        if (!approved.ok) throw new Error(approved.message)
        print(JSON.stringify({ ok: true, request: approved.request, user, botIds }, null, 2))
        return
      }
      if (action === 'deny') {
        const requestId = required(flags, 'id')
        const reason = typeof flags.reason === 'string' ? flags.reason : ''
        const denied = store.denyOAuthRequest({ requestId, reason })
        if (!denied.ok) throw new Error(denied.message)
        print(JSON.stringify({ ok: true, request: denied.request }, null, 2))
        return
      }
    }

    if (group === 'connect-info') {
      const userId = required(flags, 'user')
      if (!store.getUser(userId)) throw new Error(`Unknown user: ${userId}`)
      const config = readGatewayConfig(configPath)
      const overrideUrl = typeof flags.url === 'string' && flags.url.trim() !== ''
        ? validateHttpsPublicBaseUrl(flags.url)
        : null
      const effectiveUrl = overrideUrl ?? config.publicBaseUrl ?? null
      const lang = typeof flags.lang === 'string' && flags.lang.trim() !== '' ? flags.lang.trim() : 'en'
      const format = typeof flags.format === 'string' && flags.format.trim() !== ''
        ? flags.format.trim().toLowerCase()
        : 'json'
      const info = buildConnectInfo({ publicBaseUrl: effectiveUrl, userId, lang })
      if (format === 'json') {
        print(JSON.stringify(info, null, 2))
        return
      }
      if (format === 'prompt') {
        print(info.templates.aiPrompt)
        return
      }
      if (format === 'skill') {
        print(info.templates.aiSkill)
        return
      }
      throw new Error(`Invalid --format "${format}" (expected json, prompt, or skill)`)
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
