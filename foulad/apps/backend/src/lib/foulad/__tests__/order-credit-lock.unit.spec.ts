import { refundLockKey } from "../refund-lock"
import { orderCreditKey, orderCreditKeys, withOrderCreditLock } from "../order-credit-lock"

/**
 * A fake Postgres that models transaction-scoped advisory locks: a key is held by one transaction until it ends, and a second
 * transaction asking for it waits. Deadlocks are detected (a wait-for cycle) and reported by rejecting, as Postgres would.
 */
const fakeDb = () => {
  const owner = new Map<string, number>()
  const waiting = new Map<number, string>()
  const queue = new Map<string, Array<() => void>>()
  const order: Array<{ tx: number; key: string }> = []
  let seq = 0
  const wouldDeadlock = (tx: number, key: string): boolean => {
    let holder = owner.get(key)
    const seen = new Set<number>()
    while (holder !== undefined && !seen.has(holder)) {
      if (holder === tx) return true
      seen.add(holder)
      const next = waiting.get(holder)
      holder = next === undefined ? undefined : owner.get(next)
    }
    return false
  }
  const lock = async (tx: number, key: string) => {
    while (owner.has(key) && owner.get(key) !== tx) {
      if (wouldDeadlock(tx, key)) throw new Error("deadlock detected")
      waiting.set(tx, key)
      await new Promise<void>((r) => queue.set(key, [...(queue.get(key) ?? []), r]))
      waiting.delete(tx)
    }
    owner.set(key, tx)
    order.push({ tx, key })
  }
  const trx = (tx: number) => ({
    raw: async (sql: string, args: any[] = []) => {
      if (/pg_advisory_xact_lock/.test(sql)) { await lock(tx, args[0]); await new Promise((r) => setImmediate(r)) }
      if (/current_setting/.test(sql)) return { rows: [{ v: "0" }] }
      return { rows: [] }
    },
  })
  const release = (tx: number) => { for (const [k, v] of [...owner]) if (v === tx) { owner.delete(k); for (const r of queue.get(k) ?? []) r(); queue.delete(k) } }
  const pg = {
    transaction: async (fn: (t: any) => Promise<any>) => {
      const tx = ++seq
      try { return await fn(trx(tx)) } finally { release(tx) }
    },
  }
  return { container: { resolve: () => pg }, pg, trx, order, held: () => owner.size, newTx: () => ++seq, release }
}

describe("order credit lock", () => {
  it("builds the key from tenant and order in one place, and the tenant is part of it", () => {
    expect(orderCreditKey("ten_a", "order_1")).toBe("sedra:order-credit:ten_a:order_1")
    expect(orderCreditKey("ten_b", "order_1")).not.toBe(orderCreditKey("ten_a", "order_1"))
    expect(orderCreditKey("ten_a", "order_2")).not.toBe(orderCreditKey("ten_a", "order_1"))
    // Distinct from the per-payment refund key space.
    expect(orderCreditKey("ten_a", "pay_1")).not.toBe(refundLockKey("pay_1"))
  })

  it("refuses a call without a tenant (a key without a tenant would split or merge locks silently)", () => {
    expect(() => orderCreditKeys("", "order_1")).toThrow(/tenant/)
    return expect(withOrderCreditLock(fakeDb().container, undefined as any, "order_1", async () => 1)).rejects.toThrow(/tenant/)
  })

  it("sorts several orders, drops duplicates, and puts the extra (payment, booking) keys after every order key", () => {
    expect(orderCreditKeys("t", ["order_b", "order_a", "order_b"], [refundLockKey("pay_9"), refundLockKey("pay_9")])).toEqual([
      "sedra:order-credit:t:order_a", "sedra:order-credit:t:order_b", "sedra:refund:pay_9",
    ])
    expect(orderCreditKeys("t", [])).toEqual([])
  })

  it("takes the order key and then the payment key on one connection, runs fn inside, and releases after it", async () => {
    const db = fakeDb()
    const r = await withOrderCreditLock(db.container, "ten_a", "order_1", async () => { expect(db.held()).toBe(2); return "done" }, { extraKeys: [refundLockKey("pay_1")] })
    expect(r).toBe("done")
    expect(db.order.map((o) => o.key)).toEqual(["sedra:order-credit:ten_a:order_1", "sedra:refund:pay_1"])
    expect(new Set(db.order.map((o) => o.tx)).size).toBe(1)
    expect(db.held()).toBe(0)
  })

  it("with no order and no extra key it just runs fn", async () => {
    const db = fakeDb()
    expect(await withOrderCreditLock(db.container, "ten_a", [], async () => 7)).toBe(7)
    expect(db.order).toEqual([])
  })

  it("two calls over opposite order pairs take A then B both times, so they never deadlock", async () => {
    const db = fakeDb()
    const done: string[] = []
    const run = (name: string, ids: string[]) => withOrderCreditLock(db.container, "ten_a", ids, async () => { await new Promise((r) => setTimeout(r, 5)); done.push(name) })
    await Promise.all([run("ab", ["order_a", "order_b"]), run("ba", ["order_b", "order_a"]), run("ab2", ["order_a", "order_b"]), run("ba2", ["order_b", "order_a"])])
    expect(done).toHaveLength(4)
    for (const tx of new Set(db.order.map((o) => o.tx))) {
      expect(db.order.filter((o) => o.tx === tx).map((o) => o.key)).toEqual(["sedra:order-credit:ten_a:order_a", "sedra:order-credit:ten_a:order_b"])
    }
    expect(db.held()).toBe(0)
  })

  it("the fake database does detect a deadlock when keys are taken in opposite orders (the sorting is what prevents it)", async () => {
    const db = fakeDb()
    const t1 = db.trx(db.newTx()), t2 = db.trx(db.newTx())
    const one = (async () => { await t1.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", ["a"]); await t1.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", ["b"]) })()
    const two = (async () => { await t2.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", ["b"]); await t2.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", ["a"]) })()
    const res = await Promise.race([Promise.allSettled([one, two]), new Promise((r) => setTimeout(() => r("stuck"), 200))])
    expect(res === "stuck" || (res as PromiseSettledResult<void>[]).some((x) => x.status === "rejected")).toBe(true)
  })

  it("two calls for one order run one after the other; another tenant's same order id runs at the same time", async () => {
    const db = fakeDb()
    let inside = 0, max = 0, otherTenantInside = false
    const run = (tenant: string) => withOrderCreditLock(db.container, tenant, "order_1", async () => {
      inside += tenant === "ten_a" ? 1 : 0
      max = Math.max(max, inside)
      if (tenant === "ten_b") otherTenantInside = inside > 0
      await new Promise((r) => setTimeout(r, 10))
      inside -= tenant === "ten_a" ? 1 : 0
    })
    await Promise.all([run("ten_a"), run("ten_a"), run("ten_a"), run("ten_b")])
    expect(max).toBe(1)
    expect(otherTenantInside).toBe(true)
  })

  it("a call made inside a holder joins it instead of waiting for itself (an inline emitter of a refund path)", async () => {
    const db = fakeDb()
    const r = await withOrderCreditLock(db.container, "ten_a", "order_1", async () =>
      withOrderCreditLock(db.container, "ten_a", "order_1", async () => "inner"), { waitMs: 50 })
    expect(r).toBe("inner")
    expect(db.order).toHaveLength(1)
  })

  it("on a caller's transaction the keys are taken on that transaction, sorted, with a bounded lock_timeout that is restored", async () => {
    const calls: Array<{ sql: string; args: any[] }> = []
    const trx = { raw: async (sql: string, args: any[] = []) => { calls.push({ sql, args }); return { rows: [{ v: "0" }] } } }
    expect(await withOrderCreditLock(trx, "ten_a", ["order_2", "order_1"], async () => "ok")).toBe("ok")
    const locks = calls.filter((c) => /pg_advisory_xact_lock/.test(c.sql)).map((c) => c.args[0])
    expect(locks).toEqual(["sedra:order-credit:ten_a:order_1", "sedra:order-credit:ten_a:order_2"])
    const sets = calls.filter((c) => /set_config/.test(c.sql)).map((c) => c.args[0])
    expect(sets[0]).toMatch(/^\d+ms$/)
    expect(sets[sets.length - 1]).toBe("0")
  })

  it("a lock wait that times out becomes the retryable refund_in_progress, and fn never ran", async () => {
    const trx = { raw: async (sql: string) => { if (/pg_advisory_xact_lock/.test(sql)) { const e: any = new Error("canceling statement due to lock timeout"); e.code = "55P03"; throw e } return { rows: [{ v: "0" }] } } }
    let ran = false
    await expect(withOrderCreditLock(trx, "ten_a", "order_1", async () => { ran = true })).rejects.toMatchObject({ code: "conflict", details: { reason: "refund_in_progress", retryable: true } })
    expect(ran).toBe(false)
  })

  it("errors from fn pass through untouched", async () => {
    const db = fakeDb()
    await expect(withOrderCreditLock(db.container, "ten_a", "order_1", async () => { throw Object.assign(new Error("boom"), { code: "55P03" }) })).rejects.toMatchObject({ message: "boom" })
    expect(db.held()).toBe(0)
  })
})
