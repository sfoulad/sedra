import { FouladError } from "../errors"
import { isLockTimeout, refundInProgress, refundLockKey, withRefundLock } from "../refund-lock"

type Q = { sql: string; args: any[] }
/** A container whose pg connection records statements; `lockError` makes the advisory lock statement fail. */
const fake = (opts: { lockError?: any } = {}) => {
  const calls: Q[] = []
  let open = 0, maxOpen = 0
  const pg = {
    transaction: async (fn: (trx: any) => Promise<any>) => {
      open += 1; maxOpen = Math.max(maxOpen, open)
      try {
        return await fn({ raw: async (sql: string, args: any[] = []) => { calls.push({ sql, args }); if (opts.lockError && /pg_advisory_xact_lock/.test(sql)) throw opts.lockError; return { rows: [] } } })
      } finally { open -= 1 }
    },
  }
  return { container: { resolve: () => pg }, calls, maxOpen: () => maxOpen }
}

describe("refund lock", () => {
  const prev = process.env.DB_POOL_MAX
  afterEach(() => { if (prev === undefined) delete process.env.DB_POOL_MAX; else process.env.DB_POOL_MAX = prev })

  it("keys the lock by payment and sets a bounded lock_timeout before taking it", async () => {
    const f = fake()
    expect(await withRefundLock(f.container, refundLockKey("pay_1"), async () => "ok", 3000)).toBe("ok")
    expect(f.calls[0].sql).toMatch(/set_config\('lock_timeout'/)
    expect(f.calls[0].args[0]).toMatch(/^\d+ms$/)
    expect(Number.parseInt(f.calls[0].args[0], 10)).toBeLessThanOrEqual(3000)
    expect(f.calls[1].args).toEqual(["sedra:refund:pay_1"])
  })

  it("maps a lock_timeout while waiting for the lock to a retryable 409 refund_in_progress", async () => {
    const f = fake({ lockError: Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }) })
    const fn = jest.fn()
    const err: any = await withRefundLock(f.container, "sedra:refund:pay_1", fn).catch((e) => e)
    expect(err).toBeInstanceOf(FouladError)
    expect(err.status).toBe(409)
    expect(err.details).toEqual({ reason: "refund_in_progress", retryable: true })
    expect(fn).not.toHaveBeenCalled()
  })

  it("never maps an error thrown inside fn to refund_in_progress, including a lock timeout (55P03, message or cause chain)", async () => {
    const code = Object.assign(new Error("deadline"), { code: "55P03" })
    const message = new Error("canceling statement due to lock timeout")
    const wrapped = Object.assign(new Error("workflow failed"), { cause: Object.assign(new Error("x"), { code: "55P03" }) })
    for (const e of [code, message, wrapped]) {
      const err: any = await withRefundLock(fake().container, "k", async () => { throw e }).catch((x) => x)
      expect(err).toBe(e)
      expect(err.details?.reason).not.toBe("refund_in_progress")
    }
    const own = new FouladError("conflict", "x", { reason: "refund_exceeds_remaining" })
    expect(await withRefundLock(fake().container, "k", async () => { throw own }).catch((e) => e)).toBe(own)
    const other = new Error("boom")
    expect(await withRefundLock(fake().container, "k", async () => { throw other }).catch((e) => e)).toBe(other)
    expect(isLockTimeout(other)).toBe(false)
    expect(refundInProgress().status).toBe(409)
  })

  it("maps a lock timeout while acquiring the lock (message or cause chain) to refund_in_progress", async () => {
    for (const lockError of [new Error("canceling statement due to lock timeout"), Object.assign(new Error("wrapped"), { cause: { code: "55P03" } })]) {
      const err: any = await withRefundLock(fake({ lockError }).container, "k", jest.fn()).catch((x) => x)
      expect(err.details).toEqual({ reason: "refund_in_progress", retryable: true })
    }
  })

  it("caps concurrent holders below the pool size and times out waiting for a slot", async () => {
    process.env.DB_POOL_MAX = "5" // cap = 2
    const f = fake()
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const holders = [1, 2].map((i) => withRefundLock(f.container, `k${i}`, () => gate))
    await new Promise((r) => setTimeout(r, 20))
    const third: any = await withRefundLock(f.container, "k3", async () => "never", 50).catch((e) => e)
    expect(third.details).toMatchObject({ reason: "refund_in_progress" })
    release()
    await Promise.all(holders)
    expect(f.maxOpen()).toBe(2)
    expect(await withRefundLock(f.container, "k4", async () => "free again")).toBe("free again")
  })
})
