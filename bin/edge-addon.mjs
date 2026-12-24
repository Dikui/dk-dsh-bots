#!/usr/bin/env node
// Lightweight optional-addon manager shipped with `dk-dsh-bots`.
// Installs, updates, inspects, invokes, and uninstalls `dk-dsh-edge-gateway`
// inside `$DSH_HOME/dk-dsh-gateway/addon/` using a versioned `releases/<sig>/`
// layout + atomic `current.json` pointer (no symlinks), stripping legacy
// feishu / bark / webhook config keys via strict whitelist.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_TARBALL_BASE = 'https://codeload.github.com/Dikui/dk-dsh-bots/tar.gz'
const DEFAULT_REF = 'main'
const REQUIRED_ADDON_API_VERSION = 2
const ADDON_SUBDIR = join('packages', 'dk-dsh-edge-gateway')
const ADDON_FILES = ['package.json', 'index.js', 'src', 'bin', 'README.md']
const REQUIRED_FILES = ['package.json', 'index.js', join('src', 'server.js'), join('src', 'mcp.js'), join('bin', 'edge-cli.mjs')]
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const REF_RE = /^[A-Za-z0-9._/-]+$/
const ALLOWED_CONFIG_KEYS = new Set([
  'enabled',
  'host',
  'port',
  'dbPath',
  'publicBaseUrl',
  'trustedProxy',
  'onlyWhenWritable',
  'accessPasscode',
])

const print = text => process.stdout.write(`${text}\n`)

function resolveDshHome(flagValue) {
  if (typeof flagValue === 'string' && flagValue.trim() !== '') return resolve(flagValue.trim())
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

function parseLeadingArgs(argv) {
  const flags = {}
  let i = 0
  let command = null
  for (; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      command = arg
      i += 1
      break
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
  return { command, flags, rest: argv.slice(i) }
}

function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true
    } else {
      flags[key] = next
      i += 1
    }
  }
  return flags
}

function isAllowedUrl(rawUrl, allowLoopback = false) {
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol === 'https:') return true
    if (allowLoopback && parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function sanitizeSourceLabel(raw) {
  try {
    const parsed = new URL(String(raw))
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return String(raw)
  }
}

function sanitizeConfig(raw) {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const key of ALLOWED_CONFIG_KEYS) {
    if (src[key] === undefined) continue
    out[key] = src[key]
  }
  return out
}

function readConfig(configPath) {
  if (!existsSync(configPath)) return {}
  try {
    return sanitizeConfig(JSON.parse(readFileSync(configPath, 'utf8')))
  } catch {
    return {}
  }
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, content, { mode })
  try { chmodSync(tmpPath, mode) } catch { /* ignore on non-POSIX */ }
  renameSync(tmpPath, filePath)
  try { chmodSync(filePath, mode) } catch { /* ignore on non-POSIX */ }
}

function writeConfig(configPath, patch = {}) {
  const merged = { ...readConfig(configPath), ...sanitizeConfig(patch) }
  writeFileAtomic(configPath, `${JSON.stringify(merged, null, 2)}\n`, 0o600)
  return merged
}

function isValidAddonRoot(dir) {
  return REQUIRED_FILES.every(rel => existsSync(join(dir, rel)))
}

function locateAddonRoot(rootDir) {
  const directCandidates = [
    rootDir,
    join(rootDir, ADDON_SUBDIR),
    join(rootDir, 'package'),
  ]
  for (const candidate of directCandidates) {
    if (isValidAddonRoot(candidate)) return candidate
  }
  const entries = readdirSync(rootDir, { withFileTypes: true }).filter(d => d.isDirectory())
  if (entries.length === 1) {
    const top = join(rootDir, entries[0].name)
    for (const candidate of [top, join(top, ADDON_SUBDIR)]) {
      if (isValidAddonRoot(candidate)) return candidate
    }
  }
  throw new Error(`Could not locate dk-dsh-edge-gateway v2 files inside "${rootDir}"`)
}

function walkFilesSorted(dir, rootDir = dir, out = []) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name === '.installed.json' || entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFilesSorted(full, rootDir, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function computeReleaseSig(version, dir) {
  const safeVersion = String(version || '0.0.0').replace(/[^A-Za-z0-9._-]/g, '_')
  const hash = createHash('sha256')
  for (const file of walkFilesSorted(dir)) {
    const rel = relative(dir, file).split(sep).join('/')
    hash.update(rel, 'utf8')
    hash.update('\0')
    hash.update(readFileSync(file))
    hash.update('\0')
  }
  return `${safeVersion}-${hash.digest('hex').slice(0, 12)}`
}

async function downloadArchive(url, destPath) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    throw new Error(`Failed to download addon archive (HTTP ${res.status}) from ${sanitizeSourceLabel(url)}`)
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length === 0) {
    throw new Error(`Downloaded addon archive is empty: ${sanitizeSourceLabel(url)}`)
  }
  writeFileSync(destPath, bytes, { mode: 0o600 })
}

function extractTarball(archivePath, extractDir) {
  mkdirSync(extractDir, { recursive: true, mode: 0o700 })
  execFileSync('tar', ['-xzf', archivePath, '-C', extractDir], { stdio: 'pipe' })
}

function readCurrentPointer(addonDir) {
  const pointerPath = join(addonDir, 'current.json')
  if (!existsSync(pointerPath)) return null
  try {
    if (lstatSync(pointerPath).isSymbolicLink()) return null
    const parsed = JSON.parse(readFileSync(pointerPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || typeof parsed.release !== 'string' || parsed.release === '') {
      return null
    }
    const releaseDir = join(addonDir, parsed.release)
    if (!existsSync(releaseDir) || lstatSync(releaseDir).isSymbolicLink()) return null
    const realAddon = realpathSync(addonDir)
    const realRelease = realpathSync(releaseDir)
    if (!realRelease.startsWith(realAddon + sep)) return null
    return { ...parsed, releaseDir }
  } catch {
    return null
  }
}

function readInstalledMeta(dir) {
  if (!dir) return null
  const metaPath = join(dir, '.installed.json')
  if (!existsSync(metaPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function resolvePaths(flags) {
  const dshHome = resolveDshHome(flags['dsh-home'])
  const gatewayDir = join(dshHome, 'dk-dsh-gateway')
  const configPath = typeof flags.config === 'string' && flags.config.trim() !== ''
    ? resolve(flags.config.trim())
    : join(gatewayDir, 'config.json')
  const addonDir = typeof flags['addon-dir'] === 'string' && flags['addon-dir'].trim() !== ''
    ? resolve(flags['addon-dir'].trim())
    : (typeof flags.config === 'string' && flags.config.trim() !== ''
        ? join(dirname(configPath), 'addon')
        : join(gatewayDir, 'addon'))
  const current = readCurrentPointer(addonDir)
  const activeDir = current?.releaseDir ?? (existsSync(join(addonDir, 'index.js')) ? addonDir : null)
  return {
    dshHome,
    gatewayDir,
    configPath,
    addonDir,
    releasesDir: join(addonDir, 'releases'),
    currentPath: join(addonDir, 'current.json'),
    current,
    activeDir,
    cliPath: activeDir ? join(activeDir, 'bin', 'edge-cli.mjs') : join(addonDir, 'bin', 'edge-cli.mjs'),
  }
}

function printUsage() {
  print(`Usage: edge-addon [--dsh-home <path>] [--config <path>] [--addon-dir <path>] <command>
Commands:
  install [--source <dir|.tgz|url>] [--ref <main|tag|sha>] [--port <17900>] [--host <127.0.0.1>] [--url <https://...>] [--no-enable] [--allow-loopback]
  uninstall [--keep-config]
  status
  cli <edge-cli args...>`)
}

async function resolveSourceRoot(flags, tempDirs) {
  const allowLoopback = flags['allow-loopback'] === true
  const explicitSource = typeof flags.source === 'string' && flags.source.trim() !== ''
    ? flags.source.trim()
    : null

  if (explicitSource !== null) {
    if (/^https?:\/\//i.test(explicitSource)) {
      if (!isAllowedUrl(explicitSource, allowLoopback)) {
        throw new Error('Addon --source URL must use HTTPS (use --allow-loopback only for local tests)')
      }
      const workDir = mkdtempSync(join(tmpdir(), 'dk-edge-dl-'))
      tempDirs.push(workDir)
      const archivePath = join(workDir, 'addon.tar.gz')
      const extractDir = join(workDir, 'extract')
      await downloadArchive(explicitSource, archivePath)
      extractTarball(archivePath, extractDir)
      return { root: locateAddonRoot(extractDir), sourceLabel: sanitizeSourceLabel(explicitSource) }
    }
    const resolvedPath = resolve(explicitSource)
    if (!existsSync(resolvedPath)) {
      throw new Error(`Addon --source path does not exist: ${resolvedPath}`)
    }
    const st = statSync(resolvedPath)
    if (st.isDirectory()) {
      return { root: locateAddonRoot(resolvedPath), sourceLabel: 'local-dir' }
    }
    if (st.isFile()) {
      const workDir = mkdtempSync(join(tmpdir(), 'dk-edge-tgz-'))
      tempDirs.push(workDir)
      const extractDir = join(workDir, 'extract')
      extractTarball(resolvedPath, extractDir)
      return { root: locateAddonRoot(extractDir), sourceLabel: 'local-archive' }
    }
    throw new Error(`Unsupported addon --source: ${explicitSource}`)
  }

  const envUrl = typeof process.env.DK_EDGE_ADDON_URL === 'string' && process.env.DK_EDGE_ADDON_URL.trim() !== ''
    ? process.env.DK_EDGE_ADDON_URL.trim()
    : null
  if (envUrl !== null) {
    if (!isAllowedUrl(envUrl, allowLoopback)) {
      throw new Error('DK_EDGE_ADDON_URL must use HTTPS (use --allow-loopback only for local tests)')
    }
    const workDir = mkdtempSync(join(tmpdir(), 'dk-edge-env-'))
    tempDirs.push(workDir)
    const archivePath = join(workDir, 'addon.tar.gz')
    const extractDir = join(workDir, 'extract')
    await downloadArchive(envUrl, archivePath)
    extractTarball(archivePath, extractDir)
    return { root: locateAddonRoot(extractDir), sourceLabel: sanitizeSourceLabel(envUrl) }
  }

  const hasExplicitRef = typeof flags.ref === 'string' && flags.ref.trim() !== ''
  if (!hasExplicitRef) {
    const repoAddon = resolve(dirname(fileURLToPath(import.meta.url)), '..', ADDON_SUBDIR)
    if (isValidAddonRoot(repoAddon)) {
      return { root: repoAddon, sourceLabel: 'local-repo' }
    }
  }

  const ref = hasExplicitRef ? flags.ref.trim() : DEFAULT_REF
  if (!REF_RE.test(ref) || ref.includes('..') || ref.startsWith('/')) {
    throw new Error(`Invalid --ref "${ref}"`)
  }
  const url = `${DEFAULT_TARBALL_BASE}/${ref}`
  const workDir = mkdtempSync(join(tmpdir(), 'dk-edge-gh-'))
  tempDirs.push(workDir)
  const archivePath = join(workDir, 'repo.tar.gz')
  const extractDir = join(workDir, 'extract')
  await downloadArchive(url, archivePath)
  extractTarball(archivePath, extractDir)
  return { root: locateAddonRoot(extractDir), sourceLabel: `github:${ref}` }
}

async function main() {
  const { command, flags: leadingFlags, rest } = parseLeadingArgs(process.argv.slice(2))
  if (!command || command === 'help' || leadingFlags.help) {
    printUsage()
    return
  }

  if (command === 'cli') {
    const paths = resolvePaths(leadingFlags)
    if (!paths.activeDir || !existsSync(paths.cliPath)) {
      throw new Error(`Edge gateway addon is not installed at ${paths.addonDir}. Run "install" first.`)
    }
    const forwardedArgs = []
    if (typeof leadingFlags.config === 'string' && leadingFlags.config.trim() !== '' && !rest.includes('--config')) {
      forwardedArgs.push('--config', paths.configPath)
    }
    forwardedArgs.push(...rest)
    const childEnv = leadingFlags['dsh-home']
      ? { ...process.env, DSH_HOME: paths.dshHome }
      : process.env
    try {
      execFileSync(process.execPath, [paths.cliPath, ...forwardedArgs], {
        stdio: 'inherit',
        env: childEnv,
      })
    } catch (err) {
      process.exit(typeof err?.status === 'number' ? err.status : 1)
    }
    return
  }

  const flags = { ...leadingFlags, ...parseFlags(rest) }
  if (flags.help) {
    printUsage()
    return
  }
  const paths = resolvePaths(flags)

  if (command === 'install') {
    const tempDirs = []
    try {
      const { root: sourceRoot, sourceLabel } = await resolveSourceRoot(flags, tempDirs)
      if (!isValidAddonRoot(sourceRoot)) {
        throw new Error(`Invalid dk-dsh-edge-gateway v2 source directory: ${sourceRoot}`)
      }
      const pkg = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'))
      if (pkg?.dsh?.bundle) {
        throw new Error('Refusing to install addon declaring standalone dsh.bundle')
      }
      if (pkg?.dkBotsAddonApiVersion !== REQUIRED_ADDON_API_VERSION) {
        throw new Error(`Refusing to install addon with dkBotsAddonApiVersion=${String(pkg?.dkBotsAddonApiVersion)} (expected ${REQUIRED_ADDON_API_VERSION})`)
      }
      const version = typeof pkg?.version === 'string' ? pkg.version : 'unknown'
      const name = typeof pkg?.name === 'string' ? pkg.name : 'dk-dsh-edge-gateway'

      mkdirSync(paths.releasesDir, { recursive: true, mode: 0o700 })
      const stagingDir = join(paths.releasesDir, `.staging-${process.pid}-${Date.now()}`)
      let sig
      let releaseDir
      let installedMeta
      try {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 })
        for (const entry of ADDON_FILES) {
          const from = join(sourceRoot, entry)
          if (!existsSync(from)) continue
          cpSync(from, join(stagingDir, entry), { recursive: true, dereference: true })
        }
        sig = computeReleaseSig(version, stagingDir)
        releaseDir = join(paths.releasesDir, sig)
        installedMeta = {
          name,
          version,
          dkBotsAddonApiVersion: REQUIRED_ADDON_API_VERSION,
          sig,
          source: sourceLabel,
          installedAt: Date.now(),
        }
        writeFileSync(join(stagingDir, '.installed.json'), `${JSON.stringify(installedMeta, null, 2)}\n`, { mode: 0o600 })
        if (existsSync(releaseDir)) {
          rmSync(stagingDir, { recursive: true, force: true })
          installedMeta = readInstalledMeta(releaseDir) ?? installedMeta
        } else {
          renameSync(stagingDir, releaseDir)
        }
      } catch (err) {
        rmSync(stagingDir, { recursive: true, force: true })
        throw err
      }

      const currentPointer = {
        name,
        version,
        dkBotsAddonApiVersion: REQUIRED_ADDON_API_VERSION,
        sig,
        release: `releases/${sig}`,
        installedAt: installedMeta.installedAt,
      }
      // Atomic pointer swap (no symlinks).
      writeFileAtomic(paths.currentPath, `${JSON.stringify(currentPointer, null, 2)}\n`, 0o600)

      let nextCfg = readConfig(paths.configPath)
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
        if (typeof flags.url === 'string' && flags.url.trim() !== '') {
          const parsed = new URL(flags.url.trim())
          if (parsed.protocol !== 'https:') {
            throw new Error('--url must use HTTPS')
          }
          patch.publicBaseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
        }
        nextCfg = writeConfig(paths.configPath, patch)
      } else if (existsSync(paths.configPath)) {
        // Strip legacy feishu/bark/webhook keys on upgrade even when --no-enable is passed.
        nextCfg = writeConfig(paths.configPath, {})
      }

      print(JSON.stringify({
        ok: true,
        installed: true,
        source: sourceLabel,
        version,
        dkBotsAddonApiVersion: REQUIRED_ADDON_API_VERSION,
        sig,
        release: currentPointer.release,
        releaseDir,
        addonDir: paths.addonDir,
        currentPath: paths.currentPath,
        configPath: paths.configPath,
        cliPath: join(releaseDir, 'bin', 'edge-cli.mjs'),
        ...nextCfg,
      }, null, 2))
    } finally {
      for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    return
  }

  if (command === 'uninstall') {
    const existed = existsSync(paths.addonDir)
    rmSync(paths.addonDir, { recursive: true, force: true })
    if (flags['keep-config'] !== true && existsSync(paths.configPath)) {
      writeConfig(paths.configPath, { enabled: false })
    }
    print(JSON.stringify({
      ok: true,
      installed: false,
      removed: existed,
      addonDir: paths.addonDir,
      configPath: paths.configPath,
    }, null, 2))
    return
  }

  if (command === 'status') {
    const cfg = readConfig(paths.configPath)
    const installed = Boolean(paths.activeDir && existsSync(join(paths.activeDir, 'index.js')))
    print(JSON.stringify({
      installed,
      addonDir: paths.addonDir,
      releaseDir: paths.activeDir,
      currentPath: paths.currentPath,
      current: paths.current ? {
        name: paths.current.name,
        version: paths.current.version,
        dkBotsAddonApiVersion: paths.current.dkBotsAddonApiVersion,
        sig: paths.current.sig,
        release: paths.current.release,
      } : null,
      configPath: paths.configPath,
      cliPath: paths.cliPath,
      enabled: cfg.enabled === true,
      host: cfg.host ?? '127.0.0.1',
      port: cfg.port ?? 17900,
      publicBaseUrl: cfg.publicBaseUrl ?? null,
      trustedProxy: cfg.trustedProxy === true,
      hasAccessPasscode: typeof cfg.accessPasscode === 'string' && cfg.accessPasscode.length > 0,
      installedMeta: installed ? readInstalledMeta(paths.activeDir) : null,
    }, null, 2))
    return
  }

  printUsage()
  process.exitCode = 1
}

main().catch((err) => {
  console.error(`Error: ${err?.message ?? err}`)
  process.exit(1)
})
