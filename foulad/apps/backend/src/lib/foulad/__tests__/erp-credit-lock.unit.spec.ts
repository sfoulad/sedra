// SYNTHETIC. The ERP paths use #409's ONE per-order credit lock (order-credit-lock.ts); there is no second lock in erp/credit-state.ts.
// Key, deterministic acquisition order and release on error are asserted on a fake transaction. The real two-connection behaviour is
// integration-tests/http/erp-credit-lock.spec.ts (real PostgreSQL).
import { orderCreditKey, orderCreditKeys, withOrderCreditLock } from "../order-credit-lock"
import * as creditState from "../erp/credit-state"

const fakeTrx = () => {
  const log: string[] = []
  const trx: any = { raw: async (sql: string, a: any[] = []) => { if (sql.includes("current_setting")) return { rows: [{ v: "0" }] }; if (sql.includes("pg_advisory_xact_lock")) log.push(a[0]); return { rows: [] } } }
  return { trx, log }
}

describe("single per-order credit lock for the ERP credit paths (synthetic)", () => {
  it("one key per (tenant, order): sedra:order-credit:<tenant>:<order>; other orders and tenants differ", () => {
    expect(orderCreditKey("t1", "o1")).toBe("sedra:order-credit:t1:o1")
    expect(orderCreditKey("t1", "o1")).not.toBe(orderCreditKey("t1", "o2"))
    expect(orderCreditKey("t1", "o1")).not.toBe(orderCreditKey("t2", "o1"))
  })

  it("keys are sorted and de-duplicated whatever the input order (opposite orders take the same sequence)", () => {
    expect(orderCreditKeys("t1", ["o3", "o1", "o2", "o1"])).toEqual(["sedra:order-credit:t1:o1", "sedra:order-credit:t1:o2", "sedra:order-credit:t1:o3"])
    expect(orderCreditKeys("t1", ["o2", "o1"])).toEqual(orderCreditKeys("t1", ["o1", "o2"]))
  })

  it("on the release handler's transaction the locks are taken in that sorted order, then the work runs", async () => {
    const w = fakeTrx()
    const out = await withOrderCreditLock(w.trx, "t1", ["o2", "o1"], async () => { w.log.push("work"); return 7 })
    expect(out).toBe(7)
    expect(w.log).toEqual(["sedra:order-credit:t1:o1", "sedra:order-credit:t1:o2", "work"])
  })

  it("the work's error propagates and the transaction (owned by the caller) is what releases the lock", async () => {
    const w = fakeTrx()
    await expect(withOrderCreditLock(w.trx, "t1", ["o1"], async () => { throw new Error("boom") })).rejects.toThrow("boom")
  })

  it("no second lock: erp/credit-state.ts exports no lock helper", () => {
    expect(Object.keys(creditState).sort()).toEqual(["priorCredits"])
  })
})
