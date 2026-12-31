import { defineTool } from '@deepseek-ai/dsh-tools'
import { isChiefBot } from './bot-access-policy.js'
import { output } from './tools.js'
import { createWorkerRuntime } from './worker-runtime.js'
import { createWorkerStore } from './worker-store.js'
import { resolveWorkerDirectory, validateWorkerDirectory } from './worker-directory.js'
import { installWorkerGuard } from './worker-guard.js'
import { executeWorker } from './worker-executor.js'

const refused = () => Object.assign(new Error('Private worker access requires the owning Home or local user.'), { code: 'bot/refused' })
const chiefWorkerWriteRefused = () => Object.assign(new Error('Chief cannot run write-mode private Workers. Delegate file edits, shell commands, and verification to an ordinary Bot with delegate_work or post_to_group.'), { code: 'bot/refused' })

function isLoopbackOrigin(origin) {
  if (origin === 'http://dsh.internal') return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  } catch {
    return false
  }
}

const pickFields = (source, keys) => {
  const out = {}
  if (source && typeof source === 'object') {
    for (const key of keys) {
      if (Object.hasOwn(source, key)) out[key] = source[key]
    }
  }
  return out
}
const ROUTE_COMMAND_FIELDS = ['action', 'workerId', 'itemId', 'title', 'prompt', 'mode', 'cwd', 'isolate', 'model', 'limit', 'requestId', 'runId', 'excerpt']
const TOOL_COMMAND_FIELDS = ['action', 'workerId', 'itemId', 'title', 'prompt', 'mode', 'cwd', 'isolate', 'requestId']

export function workerRoutes(runtime) {
  function local({ remote, meta, body }) {
    if (remote === true || meta?.localDesktop !== true) throw refused()
    if (meta?.requestOrigin !== undefined && !isLoopbackOrigin(meta.requestOrigin)) throw refused()
    return body.botId
  }
  return {
    workerSnapshot: { handler: request => runtime.snapshot(local(request)) },
    workerCommand: { async handler(request) {
      const id = local(request)
      await runtime.command(id, pickFields(request.body, ROUTE_COMMAND_FIELDS))
      return runtime.snapshot(id)
    } },
  }
}

export function privateWorkerTool(rt, runtime) {
  return defineTool({
    name: 'private_worker',
    description: 'Manage your own private project work in your Home only. List before creating: continue the same goal via send; create a separate Worker for unrelated work or an independent review. Never share a Worker ID, its history or private context with other Bots. Return only authorized results via delegate_work. No shell access; run verification commands in your own chat after the Worker reports back. Creation queues work; end your turn rather than polling. Results arrive in Home or wake your delegated work. Pause defers queued work; stop cancels it and interrupts the current run.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'create', 'send', 'pause', 'resume', 'stop', 'close'], description: 'Action in your private workspace.' },
      workerId: { type: 'string', description: 'Your Worker ID for send, pause, resume or stop.' },
      itemId: { type: 'string', description: 'Existing item to close or add a new Worker to.' },
      title: { type: 'string', description: 'Short concrete goal for create.' },
      prompt: { type: 'string', description: 'Self-contained work request for create or send.' },
      mode: { type: 'string', enum: ['read', 'write'], description: 'Default read. Only choose write for explicitly authorized edits.' },
      cwd: { type: 'string', description: 'Approved project directory for creation.' },
      isolate: { type: 'boolean', description: 'Require an isolated worktree for this edit.' },
      requestId: { type: 'string', description: 'Reuse the same request ID when retrying an identical request.' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sid = exec.agent?.session?.id
      const id = rt.selfOf(sid)
      if (!id || !sid || exec.agent.id !== sid || rt.chatOf(id) !== sid || !rt.isBotSession(sid)) throw refused()
      if (args.action === 'list') {
        const { items, workers, runs } = runtime.snapshot(id)
        return JSON.stringify({ items: items.slice(-50), workers: workers.slice(-50), recent: runs.slice(-20).map(({ id, workerId, status }) => ({ id, workerId, status })) })
      }
      if (!['create', 'send', 'pause', 'resume', 'stop', 'close'].includes(args.action)) throw refused()
      if (isChiefBot(rt, id) && ['create', 'send', 'resume'].includes(args.action)) {
        if (args.mode === 'write') throw chiefWorkerWriteRefused()
        if ((args.action === 'send' || args.action === 'resume') && args.workerId) {
          const existing = runtime.snapshot?.(id)?.workers?.find(w => w.id === args.workerId)
          if (existing?.mode === 'write') throw chiefWorkerWriteRefused()
        }
      }
      const activeWork = ['create', 'send', 'resume'].includes(args.action)
        ? rt.resolveWorkForSession?.(sid, { ensureForeground: false })
        : undefined
      const originWorkId = activeWork && activeWork.botId === id && activeWork.kind !== 'foreground'
        && !['done', 'failed', 'stopped'].includes(activeWork.status)
        ? activeWork.workId
        : undefined
      const cleanInput = pickFields(args, TOOL_COMMAND_FIELDS)
      const { worker, item, run } = await runtime.command(id, cleanInput, originWorkId ? { originWorkId } : undefined)
      return JSON.stringify({ workerId: worker?.id, itemId: item?.id, runId: run?.id, status: worker?.status ?? item?.status })
    },
  })
}

export function install(rt) {
  const runtime = createWorkerRuntime(rt, {
    createStore: createWorkerStore, execute: executeWorker,
    validateDirectory: validateWorkerDirectory,
    resolveDirectory(host, bot, input, busy) {
      // Worktree creation itself writes Git metadata, so check owner rights
      // before directory resolution, not just before the model's first tool.
      const home = host.chatOf(bot.id)
      if (input.mode === 'write' && isChiefBot(host, bot.id)) throw chiefWorkerWriteRefused()
      const tool = input.mode === 'write' ? 'write' : 'read'
      if (!host.workerGuard?.ready || !host.canOwnAgents?.() || !home || host.selfOf(home) !== bot.id ||
        host.botToolAllowed?.(home, tool) !== true || host.botAccessPolicy?.evaluateTool(home, tool)?.allow !== true) throw refused()
      return resolveWorkerDirectory(host, bot, input, busy)
    },
    async workerKnowledge(host, worker) {
      if (!host.workerProjectMemory) return ''
      return (await import('./worker-knowledge.js')).workerKnowledge(host, worker)
    },
    async approveWorkerMemory(...args) {
      if (!rt.workerProjectMemory) throw new Error('Project memory requires the embedded Bots memory engine.')
      return (await import('./worker-knowledge.js')).approveWorkerMemory(...args)
    },
  })
  rt.workerOf = runtime.workerOf
  rt.workerContext = runtime.context
  installWorkerGuard(rt)
  rt.registerChannelRoutes('private-workers', workerRoutes(runtime))
  rt.teamTools.push(privateWorkerTool(rt, runtime))
  rt.ctx.effect(() => {
    void rt.load().then(runtime.recover).catch(error => rt.warn('Worker recovery unavailable: %s', error.message))
    const offSettled = rt.onWorkSettled?.(({ outcome, work }) => {
      if ((outcome === 'stopped' || outcome === 'failed') && work?.botId && work?.workId) {
        void runtime.cancelForWork(work.botId, work.workId).catch(error => rt.warn('Worker cancel on work settle failed: %s', error.message))
      }
    })
    return () => {
      offSettled?.()
      runtime.dispose()
    }
  }, 'dk-bots: private workers')
}
