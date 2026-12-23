// SYNTHETIC. The ERP credit paths use the ONE canonical per-order lock (order-credit-lock.ts): same key, sorted acquisition on the release
// transaction, release on error. The real multi-connection race is integration-tests/http/credit-lock-cross-path.spec.ts (real PostgreSQL).
import { orderCreditKey, withOrderCreditLock } from "../order-credit-lock"
import * as creditState from "../erp/credit-state"

const fakeTrx = () => {
  const log: { op: string; args?: any[] }[] = []
  const trx = {
    raw: async (sql: string, a: any[] = []) => {
      if (sql.includes("current_setting")) return { rows: [{ v: "0" }] }
      log.push({ op: sql.includes("pg_advisory_xact_lock") ? "lock" : sql.includes("set_config") ? "cfg" : "other", args: a })
      return { rows: [] }
    },
  }
  return { trx, log }
}
const locks = (log: { op: string; args?: any[] }[]) => log.filter((l) => l.op === "lock").map((l) => l.args![0])

describe("ERP credit paths use the canonical per-order lock (synthetic)", () => {
  it("one key per (tenant, order): sedra:order-credit:<tenant>:<order>; other orders and tenants differ", () => {
    expect(orderCreditKey("t1", "o1")).toBe("sedra:order-credit:t1:o1")
    expect(orderCreditKey("t1", "o1")).not.toBe(orderCreditKey("t1", "o2"))
    expect(orderCreditKey("t1", "o1")).not.toBe(orderCreditKey("t2", "o1"))
  })

  it("there is no second lock: credit-state exports no lock helper and no second key", () => {
    expect(Object.keys(creditState).sort()).toEqual(["priorCredits"])
  })

  it("on the release transaction the locks are taken in sorted key order, once per order, whatever the input order", async () => {
    const w = fakeTrx()
    await withOrderCreditLock(w.trx, "t1", ["o3", "o1", "o2", "o1"], async () => 1)
    expect(locks(w.log)).toEqual([orderCreditKey("t1", "o1"), orderCreditKey("t1", "o2"), orderCreditKey("t1", "o3")])
    const w2 = fakeTrx()
    await withOrderCreditLock(w2.trx, "t1", ["o2", "o3", "o1"], async () => 1)
    expect(locks(w2.log)).toEqual(locks(w.log))
    const w3 = fakeTrx()
    expect(await withOrderCreditLock(w3.trx, "t1", [], async () => 7)).toBe(7)
    expect(locks(w3.log)).toEqual([])
  })

  it("the lock is taken before the work and the work's error propagates", async () => {
    const w = fakeTrx()
    await expect(withOrderCreditLock(w.trx, "t1", "o1", async () => { w.log.push({ op: "work" }); throw new Error("boom") })).rejects.toThrow("boom")
    expect(w.log.map((l) => l.op).filter((o) => o === "lock" || o === "work")).toEqual(["lock", "work"])
  })
})
