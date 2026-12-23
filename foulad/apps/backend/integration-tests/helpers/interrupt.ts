import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * A container that stops one operation at a chosen commit boundary, for crash tests. `at` is a number (stop right after the k-th write
 * statement, raw SQL or module service), "before_commit" or "after_commit". From that point `onStop` decides: by default the operation is dead,
 * so every later call throws, including any clean-up it would attempt (a dead process runs none; an open transaction is rolled back).
 * It only wraps the database and the services, so it does not depend on how the code under test is written.
 */
export function interruptible(real: any, at: number | "before_commit" | "after_commit", onStop?: () => Promise<void>) {
  const state = { writes: 0, dead: false, stopped: false }
  const check = () => { if (state.dead) throw new Error("interrupted") }
  const stop = async () => {
    state.stopped = true
    if (onStop) return onStop()
    state.dead = true
    throw new Error("interrupted")
  }
  const wrote = async () => { if (++state.writes === at) await stop() }
  const db = (on: any): any => ({
    client: on.client,
    raw: async (sql: string, args?: any) => {
      check()
      const out = await on.raw(sql, args)
      if (/^\s*(insert|update|delete)\b/i.test(sql)) await wrote()
      return out
    },
    transaction: async (fn: (trx: any) => Promise<any>) => {
      check()
      const out = await on.transaction(async (trx: any) => {
        const r = await fn(db(trx))
        if (at === "before_commit") await stop()
        return r
      })
      if (at === "after_commit") await stop()
      return out
    },
  })
  const service = (svc: any) => new Proxy(svc, {
    get(target, prop) {
      const v = target[prop]
      if (typeof v !== "function") return v
      return async (...args: any[]) => {
        check()
        const out = await v.apply(target, args)
        if (/^(create|update|delete)/.test(String(prop))) await wrote()
        return out
      }
    },
  })
  const container = {
    resolve: (key: string) => {
      const r = real.resolve(key)
      if (key === ContainerRegistrationKeys.PG_CONNECTION) return db(r)
      if (key === "logger") return r
      return service(r)
    },
  }
  return { container, state }
}
