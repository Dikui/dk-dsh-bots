#!/usr/bin/env node
/**
 * Isolated Stage 0 live technical probe on local `dsh 0.3.0-rc.1`.
 * Runs inside a fresh temporary `DSH_HOME` directory and removes it on exit,
 * leaving `~/.dsh` and all user profiles untouched.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const tmpHome = mkdtempSync(join(tmpdir(), 'dk-dsh-bots-probe-'))
const env = { ...process.env, DSH_HOME: tmpHome }
const reportPath = join(tmpHome, 'probe-report.json')

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Extract the YAML slice belonging to one top-level `- id: <id>` block from `--dump-config`. */
function sliceConfigBlock(yamlText, entryId) {
  const marker = `- id: ${entryId}\n`
  const start = yamlText.indexOf(marker)
  if (start < 0) return ''
  const after = yamlText.slice(start + marker.length)
  const nextTopLevel = after.search(/\n- id: /m)
  return nextTopLevel < 0 ? yamlText.slice(start) : yamlText.slice(start, start + marker.length + nextTopLevel)
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const deadline = Date.now() + 3000
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    await delay(100)
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
  }
}

async function main() {
  let child
  try {
    console.log(`[1/4] Initializing isolated DSH_HOME=${tmpHome} from shipped 'web' template…`)
    execFileSync('dsh', ['--profile', 'probe', '--from-default-profile', 'web', '--dump-config'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    console.log(`[2/4] Installing workspace bundle ${repoRoot} into isolated 'probe' profile…`)
    const installOut = execFileSync('dsh', ['plugin', '--profile', 'probe', 'add', repoRoot], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    console.log(installOut.trim().split('\n').slice(-6).join('\n'))

    console.log('[3/4] Checking composed --dump-config for preset & steward isolation…')
    const dumped = execFileSync('dsh', ['--profile', 'probe', '--dump-config'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    assert.ok(dumped.includes('id: dk-dsh-bots'), 'dk-dsh-bots host row missing from composed config')
    const dkBotBlock = sliceConfigBlock(dumped, 'preset-dk-bot')
    const standardBlock = sliceConfigBlock(dumped, 'preset-standard')
    assert.ok(dkBotBlock.length > 0, 'preset-dk-bot missing from composed config')
    assert.ok(dkBotBlock.includes('dk-dsh-bots/steward'), 'dk-dsh-bots/steward missing from preset-dk-bot')
    assert.equal(dkBotBlock.includes('@deepseek-ai/dsh-compaction-basic'), false, 'preset-dk-bot must omit dsh-compaction-basic')
    assert.equal(dkBotBlock.includes('@deepseek-ai/dsh-command-compact'), false, 'preset-dk-bot must omit dsh-command-compact')
    assert.ok(standardBlock.includes('@deepseek-ai/dsh-compaction-basic'), 'preset-standard must stay untouched')

    console.log('[4/4] Booting isolated dsh web server and running live Stage 0 self-test…')
    child = spawn('dsh', ['--profile', 'probe', '--no-open', '--port', '0'], {
      env: { ...env, DK_DSH_BOTS_PROBE_SELF_TEST: reportPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let logs = ''
    let webUrl = null
    const collect = (chunk) => {
      const text = chunk.toString('utf8')
      logs += text
      const match = text.match(/https?:\/\/127\.0\.0\.1:\d+[^\s'"]*/)
      if (match && !webUrl) webUrl = match[0]
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)

    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`dsh exited prematurely (${child.exitCode}):\n${logs}`)
      }
      if (webUrl && existsSync(reportPath)) break
      await delay(150)
    }

    if (!existsSync(reportPath)) {
      throw new Error(`Timed out waiting for Stage 0 probe report at ${reportPath}\nLogs:\n${logs}`)
    }
    if (!webUrl) {
      throw new Error(`Timed out waiting for DSH web server URL\nLogs:\n${logs}`)
    }

    const origin = new URL(webUrl).origin
    const httpResp = await fetch(webUrl, { redirect: 'manual' })
    assert.ok(
      httpResp.status === 200 || httpResp.status === 302 || httpResp.status === 303 || httpResp.status === 307,
      `Expected 200 or redirect from ${origin}, got ${httpResp.status}`,
    )

    const setCookie = httpResp.headers.get('set-cookie')
    if (setCookie) {
      const cookiePair = setCookie.split(';')[0]
      const apiResp = await fetch(`${origin}/api/dk-dsh-bots/probe/status`, {
        headers: { cookie: cookiePair },
      })
      assert.equal(apiResp.status, 200, `Expected HTTP 200 from /api/dk-dsh-bots/probe/status, got ${apiResp.status}`)
      const apiJson = await apiResp.json()
      assert.equal(apiJson.ok, true)
      console.log(`Verified live HTTP probe endpoint on ${origin} (cookie auth, dkBotPresetReady=${apiJson.dkBotPresetReady})`)
    } else {
      console.log(`Verified DSH web listener on ${origin} (HTTP ${httpResp.status})`)
    }

    const report = JSON.parse(readFileSync(reportPath, 'utf8'))
    console.log('=== Live Stage 0 Probe Report ===')
    console.log(JSON.stringify(report, null, 2))

    assert.equal(report.ok, true, `Probe self-test failed: ${report.error ?? 'see report'}`)
    assert.equal(report.dkBotPresetReady, true)
    assert.equal(report.dkBotDiagnostic, null)
    assert.equal(report.standardPresetIntact, true)
    assert.ok(report.stewardActivatedCount >= 1)
    assert.equal(report.compactionOwner, 'dk-dsh-bots/steward')
    assert.equal(report.session1.composedPreset, 'dk-bot')
    assert.equal(report.session1.compactionOwner, 'dk-dsh-bots/steward')
    assert.equal(report.handoff.composedPreset, 'dk-bot')
    assert.equal(report.handoff.compactionOwner, 'dk-dsh-bots/steward')
    assert.equal(report.standardControl.composedPreset, 'standard')
    assert.equal(report.standardControl.compactionClass, 'BasicCompactionEngine')
    assert.ok(report.hostObservedEventTypes.includes('user/message'))
    assert.ok(report.observedEventTypes.includes('session/event:user/message'))
    assert.equal(report.session1.flushed, true)
    assert.equal(report.handoff.flushed, true)
    assert.notEqual(report.handoff.toSessionId, report.handoff.fromSessionId)
    assert.ok(
      report.handoff.recalledHits.some(hit => hit.sessionId === report.session1.id),
      'FTS5 trigram recall must retrieve Segment 1 decision from Segment 2 handoff',
    )

    console.log('Stage 0 Probe PASSED: H1 + H2 verified cleanly on dsh 0.3.0-rc.1.')
  } finally {
    await stopChild(child)
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

await main()
