// Only test doubles are allowed to stand in for the private scheduler.
export function privateSchedule(ctx) {
  return {
    mountPrivateSchedule(attach) {
      const current = ctx.get('schedule')
      if (current) return attach(current)
      ctx.inject?.(['schedule'], child => {
        const detach = attach(child.schedule)
        child.effect(() => detach)
      })
    },
  }
}
