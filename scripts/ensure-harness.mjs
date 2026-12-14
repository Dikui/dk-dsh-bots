import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
if (!process.env.DSH_HARNESS && !existsSync('dev/harness/node_modules/@deepseek-ai/dsh-agent-loop-testkit/package.json')) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'harness'], { stdio: 'inherit' })
}
