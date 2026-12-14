import './ensure-harness.mjs'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

// The source checkout also exercises the desktop app, release scripts and companion
// services. Plugin-only distributions have none of those projects or their dependencies.
const repo = existsSync('../link/src/node.ts') && existsSync('../app/ui/src')
const crossProject = new Set(`phone settings-modal-focus style-debt ui-architecture-guard composer-slot-guard ci-workflows appearance appearance-page frontend-audit-regressions phone-push scan-script cloud-auth release-milestone shared-boundaries settings-redesign chatgpt start-script text-selection telemetry external-api pure-base-sync alpha-version into-transcript bot-command-actions core-state-durability`.split(' '))
const targets = readdirSync('test').filter(file => file.endsWith('.test.js') && (repo || !crossProject.has(file.slice(0, -8)))).map(file => `test/${file}`)
if (!repo) console.log('Standalone plugin: repository-only suites require the full checkout:', [...crossProject].join(', '))
const home = realpathSync(mkdtempSync(join(tmpdir(), 'dk-bots-tests-')))
try {
  const env = { ...process.env, HOME: home, DSH_HOME: join(home, 'dsh'), DSH_PROFILE_DIR: join(home, 'profile') }
  if (process.platform !== 'win32') {
    // Keep developer-installed account CLIs out of integration fixtures.
    symlinkSync(process.execPath, join(home, 'node'))
    env.PATH = `${home}:/usr/bin:/bin:/usr/sbin:/sbin`
  }
  // Real DSH turn admission and Stop use short deadlines. Exercise that
  // suite without the I/O pressure of the concurrent room durability workers.
  const admission = 'test/context-pr1-durability.test.js'
  if (!targets.includes(admission)) throw new Error(`Missing required suite: ${admission}`)
  for (const batch of [[admission], targets.filter(file => file !== admission)]) {
    const run = spawnSync(process.execPath, ['--import', './test/harness-resolve.mjs', '--test', '--test-timeout=120000', '--test-force-exit', ...batch], { env, stdio: 'inherit' })
    if (run.error) throw run.error
    if (run.status !== 0) process.exitCode = run.status ?? 1
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
