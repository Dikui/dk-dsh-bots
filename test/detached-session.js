import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createDetachedSession } from '@deepseek-ai/dsh-agent-loop-testkit'

export async function detachedSession(t, id, header) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  return createDetachedSession(ctx, { id, header })
}
