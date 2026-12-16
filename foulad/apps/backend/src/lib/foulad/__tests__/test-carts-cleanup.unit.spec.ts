import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

let mockChannels: string[] = ["sc_1"]
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => mockChannels } }))
import {
  MAX_CANDIDATES, describeCart, runTestCartsCleanup, selectApplicable, summaryLine, verifyCart, type CartFacts,
} from "../test-carts-cleanup"
import fouladTestCartsCleanup, { APPROVED_IDS } from "../../../migration-scripts/foulad-test-carts-cleanup-2026-12-02"

const cart = (id: string, o: Partial<CartFacts> = {}): CartFacts => ({
  id, created_at: "2026-12-02T08:00:00.000Z", item_count: 1, product_handles: ["kuster-al-taybeen-capsules"],
  email_ok: true, customer_ok: true, phones_ok: true, has_order: false, completed: false, has_payment_collection: false, ...o,
})

/** Fake container: the pg connection (candidate rows) and the cart module. */
function fakeContainer(rows: any[], opts: { channels?: string[]; failSql?: boolean } = {}) {
  const calls = { softDelete: [] as string[][], sql: [] as { sql: string; params: any[] }[], audits: 0 }
  mockChannels = opts.channels ?? ["sc_1"]
  const pg = {
    raw: async (sql: string, params: any[]) => {
      calls.sql.push({ sql, params })
      if (opts.failSql) throw Object.assign(new Error("boom with person@example.com"), { code: "42P01" })
      return { rows }
    },
    transaction: async (fn: any) => fn({}),
  }
  const carts = { softDeleteCarts: async (ids: string[]) => void calls.softDelete.push([...ids]) }
  const logs: string[] = []
  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) }
  const container = {
    resolve: (k: string) =>
      k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === Modules.CART ? carts : k === "logger" ? logger : undefined,
  }
  return { container, calls, logs }
}
const row = (c: CartFacts) => ({ ...c, product_handles: c.product_handles })
const audit = async () => {}

describe("test carts cleanup: verification", () => {
  it("verifies a cart only when every check is true", () => {
    expect(verifyCart(cart("a"))).toEqual({ verified: true, failed: [] })
    expect(verifyCart(cart("a", { email_ok: false })).failed).toEqual(["email"])
    expect(verifyCart(cart("a", { customer_ok: false })).failed).toEqual(["customer"])
    expect(verifyCart(cart("a", { phones_ok: false })).failed).toEqual(["phone"])
    expect(verifyCart(cart("a", { has_order: true, completed: true })).failed).toEqual(["has_order", "completed"])
  })
  it("selects only verified carts that are in the approved list", () => {
    const facts = [cart("a"), cart("b", { email_ok: false }), cart("c")]
    expect(selectApplicable(facts, [])).toEqual([])
    expect(selectApplicable(facts, ["a", "b"])).toEqual(["a"])
    expect(selectApplicable(facts, ["a", "a", "zzz"])).toEqual(["a"])
  })
  it("ships with an empty approved list (report only)", () => {
    expect(APPROVED_IDS).toEqual([])
  })
})

describe("test carts cleanup: run", () => {
  it("reports and changes nothing with an empty approved list", async () => {
    const { container, calls } = fakeContainer([row(cart("a")), row(cart("b"))])
    const r = await runTestCartsCleanup(container, { approvedIds: [], insertAudit: audit })
    expect(summaryLine(r)).toBe("foulad-test-carts-cleanup: candidates=2 verified=2 approved=0 applied=0")
    expect(calls.softDelete).toEqual([])
  })
  it("soft-deletes only verified and approved carts", async () => {
    const { container, calls } = fakeContainer([row(cart("a")), row(cart("b", { email_ok: false })), row(cart("c"))])
    const r = await runTestCartsCleanup(container, { approvedIds: ["a", "b"], insertAudit: audit })
    expect(calls.softDelete).toEqual([["a"]])
    expect(summaryLine(r)).toBe("foulad-test-carts-cleanup: candidates=3 verified=2 approved=2 applied=1")
    expect(r.approved_not_applicable).toBe(1)
  })
  it("refuses more than the maximum number of candidates", async () => {
    const many = Array.from({ length: MAX_CANDIDATES + 1 }, (_, i) => row(cart(`c${i}`)))
    const { container, calls } = fakeContainer(many)
    const r = await runTestCartsCleanup(container, { approvedIds: ["c0"], insertAudit: audit })
    expect(r.refused).toBe("too_many_candidates")
    expect(r.applied).toBe(0)
    expect(calls.softDelete).toEqual([])
  })
  it("refuses when the business has no sales channel", async () => {
    const { container, calls } = fakeContainer([row(cart("a"))], { channels: [] })
    const r = await runTestCartsCleanup(container, { approvedIds: ["a"], insertAudit: audit })
    expect(r.refused).toBe("no_sales_channel")
    expect(calls.sql).toEqual([])
    expect(calls.softDelete).toEqual([])
  })
  it("scopes the query to the business's channels and the time window, with no email or phone selected", async () => {
    const { container, calls } = fakeContainer([], { channels: ["sc_1", "sc_2"] })
    await runTestCartsCleanup(container, { approvedIds: [], insertAudit: audit })
    const { sql, params } = calls.sql[0]
    expect(params).toEqual(["%@example.com", "+97336000000", "+97336000000", ["sc_1", "sc_2"], "2026-12-02T07:30:00Z", "2026-12-02T09:00:00Z"])
    expect(sql).toMatch(/completed_at is null/)
    expect(sql).toMatch(/not exists \(select 1 from order_cart/)
    expect(sql).not.toMatch(/select\s+c\.email|,\s*c\.email\s*,|sa\.phone\s+as|ba\.phone\s+as/)
  })
  it("fails closed and keeps only the error code", async () => {
    const { container, calls } = fakeContainer([], { failSql: true })
    const r = await runTestCartsCleanup(container, { approvedIds: ["a"], insertAudit: audit })
    expect(r).toMatchObject({ refused: "error", error: "42P01", applied: 0 })
    expect(JSON.stringify(r)).not.toMatch(/example\.com/)
    expect(calls.softDelete).toEqual([])
  })
  it("still reports applied when only the audit row fails", async () => {
    const { container, calls } = fakeContainer([row(cart("a"))])
    const r = await runTestCartsCleanup(container, { approvedIds: ["a"], insertAudit: async () => { throw new Error("x") } })
    expect(r.applied).toBe(1)
    expect(calls.softDelete).toEqual([["a"]])
  })
})

describe("test carts cleanup: logging and script", () => {
  it("logs ids, counts, handles and booleans only", () => {
    const line = describeCart(cart("cart_x"), ["cart_x"])
    expect(line).toBe(
      "foulad-test-carts-cleanup cart=cart_x created_at=2026-12-02T08:00:00.000Z items=1 handles=kuster-al-taybeen-capsules email_ok=true customer_ok=true phones_ok=true payment_collection=false verified=true approved=true"
    )
  })
  it("the migration script reports one summary line and deletes nothing on the first deploy", async () => {
    const { container, calls, logs } = fakeContainer([row(cart("a")), row(cart("b", { customer_ok: false }))])
    await fouladTestCartsCleanup({ container } as any)
    expect(calls.softDelete).toEqual([])
    expect(logs[logs.length - 1]).toBe("foulad-test-carts-cleanup: candidates=2 verified=1 approved=0 applied=0")
    expect(logs.filter((l) => l.includes(" cart=")).length).toBe(2)
  })
})
