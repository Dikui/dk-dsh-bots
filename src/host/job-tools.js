import { defineTool } from '@deepseek-ai/dsh-tools'
import { serviceOf } from './services.js'
import { ownedJob } from './job-owner.js'

// The inherited job tools accept unowned work. Register private equivalents on
// Bot agents only; the model cannot choose an owner, even when using an MCP bridge.
export function installJobTools(rt) {
  if (typeof rt.addTeamTool !== 'function') return
  const output = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }
  const job_id = { required: true, type: 'string', description: 'Background job ID' }
  const cursors = new Map()
  const current = (exec, jobId) => {
    exec.signal?.throwIfAborted()
    const sessionId = exec.agent?.id
    const jobs = serviceOf(rt.ctx, 'jobs')
    if (!ownedJob(rt, jobs, sessionId, jobId)) throw new Error('Job not found')
    return { sessionId, jobs }
  }
  rt.addTeamTool(defineTool({
    name: 'job_list', description: 'List background jobs of this Bot session.', parameters: {}, output,
    async execute(_args, exec) {
      const { jobs } = await rt.jobEndpoint('list', { sessionId: exec.agent?.id })
      return jobs.map(job => `${job.id} [${job.kind}] ${job.status} — ${job.label}`).join('\n') || 'No jobs.'
    },
  }))
  rt.addTeamTool(defineTool({
    name: 'job_kill', description: 'Cancel a background job of this Bot session.', output,
    parameters: { job_id, reason: { type: 'string', description: 'Reason for cancellation' } },
    async execute(args, exec) {
      const { sessionId } = current(exec, args.job_id)
      const { outcome } = await rt.jobEndpoint('kill', { sessionId, jobId: args.job_id, reason: args.reason })
      return String(outcome)
    },
  }))
  rt.addTeamTool(defineTool({
    name: 'job_output', description: 'Read new output of a background job in this Bot session.', output,
    parameters: {
      job_id,
      wait: { type: 'boolean', description: 'Wait for completion' },
      timeout_ms: { type: 'number', description: 'Maximum wait, up to 300000 ms' },
    },
    async execute(args, exec) {
      const jobId = args.job_id
      const { sessionId, jobs } = current(exec, jobId)
      if (args.wait) await jobs.wait(jobId, Math.max(1, Math.min(args.timeout_ms ?? 30000, 300000)), sessionId, exec.signal)
      current(exec, jobId)
      const key = JSON.stringify([sessionId, jobId])
      const read = await rt.jobEndpoint('read', { sessionId, jobId, from: cursors.get(key) })
      const { jobs: registry } = current(exec, jobId)
      // readAt handles secret hold-back; only consume a final result once all
      // output is settled, so an in-flight read cannot swallow a late result.
      const settled = ['completed', 'failed', 'killed'].includes(read.job.status)
      const final = settled ? registry.read(jobId, sessionId).result : undefined
      const mask = rt.groupVaultMask?.(sessionId)
      const text = [read.text, final && mask ? mask(final) : final].filter(Boolean).join('\n')
      if (cursors.size >= 1024 && !cursors.has(key)) cursors.delete(cursors.keys().next().value)
      cursors.set(key, Math.max(read.next, cursors.get(key) ?? 0))
      return `${text || read.job.detail || '(no new output)'}\n[status: ${read.job.status}]`
    },
  }))
}
