import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, cpSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const ADDON_CLI = join(REPO_ROOT, 'bin', 'edge-addon.mjs')
const SRC_ADDON = join(REPO_ROOT, 'packages', 'dk-dsh-edge-gateway')

function copyCleanAddonTo(dest) {
  mkdirSync(dest, { recursive: true })
  for (const entry of ['package.json', 'index.js', 'src', 'bin', 'README.md']) {
    cpSync(join(SRC_ADDON, entry), join(dest, entry), { recursive: true, dereference: true })
  }
}

function makeTarGz(parentDir, folderName, outArchive) {
  execFileSync('tar', ['-czf', outArchive, '-C', parentDir, folderName], { stdio: 'pipe' })
}

test('edge-addon installs from local dir, codeload-layout .tgz, npm package/ .tgz, and loopback HTTP archive; supports status, cli passthrough, and uninstall', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dk-edge-addon-test-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const runAddon = (...args) => JSON.parse(execFileSync(process.execPath, [ADDON_CLI, ...args], { encoding: 'utf8' }))
  const runAddonAsync = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [ADDON_CLI, ...args], { encoding: 'utf8' })
    return JSON.parse(stdout)
  }

  // 1. Install from explicit local dir
  const home1 = join(work, 'home1')
  const inst1 = runAddon('--dsh-home', home1, 'install', '--source', SRC_ADDON, '--port', '17951')
  assert.equal(inst1.ok, true)
  assert.equal(inst1.installed, true)
  assert.equal(inst1.source, 'local-dir')
  assert.equal(inst1.enabled, true)
  assert.equal(inst1.port, 17951)
  assert.equal(existsSync(join(home1, 'dk-dsh-gateway', 'addon', 'index.js')), true)
  assert.equal(existsSync(join(home1, 'dk-dsh-gateway', 'addon', 'cordis.patch.yml')), false)
  assert.equal(lstatSync(join(home1, 'dk-dsh-gateway', 'addon')).isSymbolicLink(), false)
  const meta1 = JSON.parse(readFileSync(join(home1, 'dk-dsh-gateway', 'addon', '.installed.json'), 'utf8'))
  assert.equal(meta1.name, 'dk-dsh-edge-gateway')
  assert.equal(meta1.source, 'local-dir')

  const st1 = runAddon('--dsh-home', home1, 'status')
  assert.equal(st1.installed, true)
  assert.equal(st1.enabled, true)
  assert.equal(st1.port, 17951)
  assert.equal(st1.installedMeta.name, 'dk-dsh-edge-gateway')

  // cli passthrough forwards arguments verbatim
  const cliStatus = runAddon('--dsh-home', home1, 'cli', 'status')
  assert.equal(cliStatus.installed, true)
  assert.equal(cliStatus.enabled, true)

  // uninstall removes addon and turns enabled off
  const uninst1 = runAddon('--dsh-home', home1, 'uninstall')
  assert.equal(uninst1.ok, true)
  assert.equal(uninst1.installed, false)
  assert.equal(uninst1.removed, true)
  assert.equal(existsSync(join(home1, 'dk-dsh-gateway', 'addon')), false)
  const st1After = runAddon('--dsh-home', home1, 'status')
  assert.equal(st1After.installed, false)
  assert.equal(st1After.enabled, false)

  // 2. Install from GitHub codeload-layout .tgz (dk-dsh-bots-main/packages/dk-dsh-edge-gateway/)
  const ghStage = join(work, 'gh-stage')
  const ghTop = join(ghStage, 'dk-dsh-bots-main')
  copyCleanAddonTo(join(ghTop, 'packages', 'dk-dsh-edge-gateway'))
  const ghTgz = join(work, 'gh-main.tar.gz')
  makeTarGz(ghStage, 'dk-dsh-bots-main', ghTgz)

  const home2 = join(work, 'home2')
  const inst2 = runAddon('--dsh-home', home2, 'install', '--source', ghTgz, '--no-enable')
  assert.equal(inst2.ok, true)
  assert.equal(inst2.installed, true)
  assert.equal(inst2.source, 'local-archive')
  assert.equal(existsSync(join(home2, 'dk-dsh-gateway', 'addon', 'src', 'server.js')), true)
  assert.equal(existsSync(join(home2, 'dk-dsh-gateway', 'config.json')), false)

  // 3. Install from npm-pack layout .tgz (package/)
  const npmStage = join(work, 'npm-stage')
  copyCleanAddonTo(join(npmStage, 'package'))
  const npmTgz = join(work, 'npm-pack.tar.gz')
  makeTarGz(npmStage, 'package', npmTgz)

  const home3 = join(work, 'home3')
  const inst3 = runAddon('--dsh-home', home3, 'install', '--source', npmTgz, '--port', '17953')
  assert.equal(inst3.ok, true)
  assert.equal(inst3.installed, true)
  assert.equal(existsSync(join(home3, 'dk-dsh-gateway', 'addon', 'bin', 'edge-cli.mjs')), true)

  // 4. Reject non-HTTPS URL without --allow-loopback; succeed with --allow-loopback
  const archiveBytes = readFileSync(ghTgz)
  const server = createServer((req, res) => {
    if (req.url === '/repo.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': archiveBytes.byteLength })
      res.end(archiveBytes)
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise(resolveClose => server.close(resolveClose)))
  const httpUrl = `http://127.0.0.1:${server.address().port}/repo.tar.gz`

  const home4 = join(work, 'home4')
  assert.throws(() => execFileSync(process.execPath, [ADDON_CLI, '--dsh-home', home4, 'install', '--source', httpUrl], { stdio: 'pipe' }))
  const inst4 = await runAddonAsync('--dsh-home', home4, 'install', '--source', httpUrl, '--allow-loopback', '--port', '17954')
  assert.equal(inst4.ok, true)
  assert.equal(inst4.installed, true)
  assert.equal(inst4.source, httpUrl)
  assert.equal(existsSync(join(home4, 'dk-dsh-gateway', 'addon', '.installed.json')), true)

  // 5. Reject directory declaring standalone dsh.bundle
  const badDir = join(work, 'bad-addon')
  copyCleanAddonTo(badDir)
  const badPkgPath = join(badDir, 'package.json')
  const badPkg = JSON.parse(readFileSync(badPkgPath, 'utf8'))
  badPkg.dsh = { bundle: { patch: './cordis.patch.yml' } }
  writeFileSync(badPkgPath, JSON.stringify(badPkg, null, 2))
  assert.throws(() => execFileSync(process.execPath, [ADDON_CLI, '--dsh-home', join(work, 'home5'), 'install', '--source', badDir], { stdio: 'pipe' }))
})
