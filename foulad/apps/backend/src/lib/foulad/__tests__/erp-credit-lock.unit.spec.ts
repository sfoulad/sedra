// SYNTHETIC. The per-order credit lock (credit-state.ts): key, deterministic order, scope, release on error. The real two-connection race is
// integration-tests/http/erp-credit-lock.spec.ts (real PostgreSQL).
import { CREDIT_LOCK_TYPES, isCreditBearing, lockOrdersInTrx, orderCreditLockKey, withOrderCreditLock } from "../erp/credit-state"

const fakePg = () => {
  const log: { op: string; args?: any[] }[] = []
  const trx = { raw: async (sql: string, a: any[]) => { log.push({ op: sql.includes("pg_advisory_xact_lock") ? "lock" : "other", args: a }); return { rows: [] } } }
  const c: any = { resolve: () => ({ transaction: async (fn: any) => { log.push({ op: "begin" }); try { const r = await fn(trx); log.push({ op: "commit" }); return r } catch (e) { log.push({ op: "rollback" }); throw e } } }) }
  return { c, trx, log }
}

describe("per-order credit lock (synthetic)", () => {
  it("one key per (tenant, order), the same for every caller; other orders and tenants differ", () => {
    expect(orderCreditLockKey("t1", "o1")).toBe("t1:credit:o1")
    expect(orderCreditLockKey("t1", "o1")).not.toBe(orderCreditLockKey("t1", "o2"))
    expect(orderCreditLockKey("t1", "o1")).not.toBe(orderCreditLockKey("t2", "o1"))
  })

  it("lockOrdersInTrx takes the locks in sorted key order, once per order, whatever the input order", async () => {
    const w = fakePg()
    await lockOrdersInTrx(w.trx, "t1", ["o3", "o1", "o2", "o1"])
    expect(w.log.map((l) => l.args![0])).toEqual(["t1:credit:o1", "t1:credit:o2", "t1:credit:o3"])
    const w2 = fakePg()
    await lockOrdersInTrx(w2.trx, "t1", ["o2", "o3", "o1"])
    expect(w2.log.map((l) => l.args![0])).toEqual(w.log.map((l) => l.args![0]))
    const w3 = fakePg()
    await lockOrdersInTrx(w3.trx, "t1", [])
    expect(w3.log).toEqual([])
  })

  it("withOrderCreditLock: lock first, then the work, then commit; the same key as the release uses", async () => {
    const w = fakePg()
    const out = await withOrderCreditLock(w.c, "t1", "o1", async () => { w.log.push({ op: "work" }); return 42 })
    expect(out).toBe(42)
    expect(w.log.map((l) => l.op)).toEqual(["begin", "lock", "work", "commit"])
    expect(w.log[1].args).toEqual([orderCreditLockKey("t1", "o1")])
  })

  it("the lock transaction ends (lock released) when the work throws, and the error propagates", async () => {
    const w = fakePg()
    await expect(withOrderCreditLock(w.c, "t1", "o1", async () => { throw new Error("boom") })).rejects.toThrow("boom")
    expect(w.log.map((l) => l.op)).toEqual(["begin", "lock", "rollback"])
  })

  it("only credit-bearing rows are locked: returns, cancellations, refunds that name an invoice; never other types or a refund that only pays a credit note", () => {
    expect(CREDIT_LOCK_TYPES.sort()).toEqual(["order.cancelled", "order.returned", "payment.refunded"])
    expect(isCreditBearing("order.returned", { order_id: "o1" })).toBe(true)
    expect(isCreditBearing("order.cancelled", { order_id: "o1" })).toBe(true)
    expect(isCreditBearing("payment.refunded", { order_id: "o1", invoice_ref: "x" })).toBe(true)
    expect(isCreditBearing("payment.refunded", { order_id: "o1" })).toBe(false)
    for (const t of ["order.invoiced", "deposit.received", "payment.captured", "booking.created", "inventory.moved", "vat.period_closed"]) expect(isCreditBearing(t, { order_id: "o1", invoice_ref: "x" })).toBe(false)
    expect(isCreditBearing("order.returned", {})).toBe(false)
  })
})
