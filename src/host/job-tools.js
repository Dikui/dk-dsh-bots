import { defineTool } from '@deepseek-ai/dsh-tools'
import { serviceOf } from './services.js'
import { ownedJob, ownsRuntimeSession } from './job-owner.js'
import { executionBoundaryRefusal } from './execution-boundary.js'

// The inherited job tools accept unowned work. Register private equivalents on
// Bot agents only; the model cannot choose an owner, even when using an MCP bridge.
// Every job tool passes the execution boundary gate, so a revoked, archived or
// non-owner session cannot list, read, wait on or kill a job.
export function installJobTools(rt) {
  if (typeof rt.addTeamTool !== 'function') return
  const output = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }
  const job_id = { required: true, type: 'string', description: 'Background job ID' }
  const cursors = new Map()
  // The private job tools may run even when the command/network seam is not
  // verified; the boundary only checks that the calling session is a live Bot
  // session and (for one job) that the job belongs to it.
  const boundary = async (name, exec, jobId) => {
    exec.signal?.throwIfAborted()
    const refusal = await executionBoundaryRefusal(rt, exec.agent?.id, {
      name,
      agent: exec.agent,
      arguments: jobId === undefined ? {} : { job_id: jobId },
    })
    if (refusal !== undefined) throw new Error(refusal)
  }
  const current = async (name, exec, jobId) => {
    // Ownership is checked before the boundary gate so a foreign, shared or
    // user-terminal job always reports as not found (and never reaches the
    // boundary's more specific message).
    exec.signal?.throwIfAborted()
    const sessionId = exec.agent?.id
    const jobs = serviceOf(rt.ctx, 'jobs')
    if (!ownsRuntimeSession(rt, sessionId) || !ownedJob(rt, jobs, sessionId, jobId)) throw new Error('Job not found')
    await boundary(name, exec, jobId)
    return { sessionId, jobs }
  }
  rt.addTeamTool(defineTool({
    name: 'job_list', description: 'List background jobs of this Bot session.', parameters: {}, output,
    async execute(_args, exec) {
      await boundary('job_list', exec)
      const { jobs } = await rt.jobEndpoint('list', { sessionId: exec.agent?.id })
      return jobs.map(job => `${job.id} [${job.kind}] ${job.status} — ${job.label}`).join('\n') || 'No jobs.'
    },
  }))
  rt.addTeamTool(defineTool({
    name: 'job_kill', description: 'Cancel a background job of this Bot session.', output,
    parameters: { job_id, reason: { type: 'string', description: 'Reason for cancellation' } },
    async execute(args, exec) {
      const { sessionId } = await current('job_kill', exec, args.job_id)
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
      const { sessionId, jobs } = await current('job_output', exec, jobId)
      if (args.wait) await jobs.wait(jobId, Math.max(1, Math.min(args.timeout_ms ?? 30000, 300000)), sessionId, exec.signal)
      await boundary('job_output', exec, jobId)
      const key = JSON.stringify([sessionId, jobId])
      const read = await rt.jobEndpoint('read', { sessionId, jobId, from: cursors.get(key) })
      await boundary('job_output', exec, jobId)
      const registry = serviceOf(rt.ctx, 'jobs') ?? jobs
      // readAt handles secret hold-back; only consume a final result once all
      // output is settled, so an in-flight read cannot swallow a late result.
      const settled = ['completed', 'failed', 'killed'].includes(read.job.status)
      const final = settled ? registry?.read?.(jobId, sessionId)?.result : undefined
      const mask = rt.groupVaultMask?.(sessionId)
      const text = [read.text, final && mask ? mask(final) : final].filter(Boolean).join('\n')
      if (cursors.size >= 1024 && !cursors.has(key)) cursors.delete(cursors.keys().next().value)
      cursors.set(key, Math.max(read.next, cursors.get(key) ?? 0))
      return `${text || read.job.detail || '(no new output)'}\n[status: ${read.job.status}]`
    },
  }))
}
