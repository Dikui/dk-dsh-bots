// Lint with the oxlint that `npm run harness` installs in dev/harness, or that a
// deepseek-harness checkout installs, so ds-bot needs no copy of its own. The places are
// DSH_HARNESS, else dev/harness, else a checkout beside this checkout, else beside the main
// worktree (a git worktree has no deepseek-harness of its own).
// Usage: npm run lint [-- <oxlint options>]
import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const plugin = resolve(import.meta.dirname, '..')
const candidates = [process.env.DSH_HARNESS, join(plugin, 'dev', 'harness'), join(plugin, '..', 'deepseek-harness')]
try {
  const common = execFileSync('git', ['-C', plugin, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
  candidates.push(join(dirname(common), 'deepseek-harness'))
} catch {}
// Node runs oxlint's own script: on Windows it cannot spawn the .cmd shim in node_modules/.bin
// without a shell.
const bin = candidates.filter(Boolean).map(dir => join(dir, 'node_modules', 'oxlint', 'bin', 'oxlint')).find(existsSync)
if (!bin) {
  console.error('lint: no oxlint found; run npm run harness, or set DSH_HARNESS to a deepseek-harness checkout')
  process.exit(2)
}
// macOS apps can place a Hardened Runtime `node` binary earlier in PATH, which refuses
// to dlopen adhoc-signed native addons such as `oxlint.darwin-arm64.node`.
function lintNodeExecutable() {
  const realOf = (path) => {
    try { return realpathSync(path) } catch { return path }
  }
  const currentReal = realOf(process.execPath)
  if (process.platform !== 'darwin' || (!process.execPath.includes('.app/Contents/') && !currentReal.includes('.app/Contents/'))) {
    return process.execPath
  }
  const candidates = [
    ...(process.env.PATH ?? '').split(':').filter(Boolean).map(dir => join(dir, 'node')),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  ]
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue
      accessSync(candidate, fsConstants.X_OK)
      const real = realOf(candidate)
      if (!candidate.includes('.app/Contents/') && !real.includes('.app/Contents/')) return candidate
    } catch {}
  }
  return process.execPath
}

const result = spawnSync(lintNodeExecutable(), [bin, '-c', '.oxlintrc.json', '--ignore-pattern', '**/node_modules/**', ...process.argv.slice(2), 'plugin.js', 'index.js', 'src', 'dev', 'scripts', 'test'], { cwd: plugin, stdio: 'inherit' })
if (result.error) console.error(`lint: ${result.error.message}`)
process.exit(result.status ?? 1)
