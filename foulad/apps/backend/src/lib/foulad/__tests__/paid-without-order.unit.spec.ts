/**
 * Paid at the provider but no order (cart never completed): reconcile lists it for a person, read-only and tenant-scoped.
 * And a failed approved operation (a declined gateway refund) shows its reason in approvals.list. No database, no network.
 */
const status = jest.fn()
jest.mock("../gateways", () => ({ gatewayOf: () => ({ fetchStatus: (...a: any[]) => status(...a) }), redact: (s: string) => s.replace(/secret\w*/g, "[redacted]") }))
jest.mock("../gateway-runtime", () => ({
  accountById: async (_c: any, id: string) => ({ id, tenant_id: id === "mpa_other" ? "ten_2" : "ten_1", mode: "sandbox" }),
  credentialsOf: () => ({}), lastReturn: async () => undefined, recordEvent: async () => undefined, sessionEvents: async () => [],
}))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { paidWithoutOrder } from "../reconciliation"
import { failureOf } from "../approval-failure"

const NOW = new Date("2026-12-01T12:00:00Z")
const sess = (id: string, over: any = {}) => ({ id, provider_id: "pp_benefit-sandbox_sedra", amount: "5.000", currency_code: "bhd", created_at: "2026-12-01T10:00:00Z", cart_id: `cart_${id}`,
  data: { gateway: "benefit", account_id: "mpa_1", provider_ref: `ref_${id}`, reference: id }, ...over })
const pgWith = (rows: any[]) => { const raw = jest.fn(async () => ({ rows })); return { raw, c: { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw } : {}) } } }
const period = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z"), now: NOW }

describe("paidWithoutOrder", () => {
  beforeEach(() => status.mockReset())

  it("queries only this tenant's gateway sessions with no payment, older than the grace period", async () => {
    const { raw, c } = pgWith([])
    await paidWithoutOrder(c, "ten_1", period)
    const [sql, binds] = raw.mock.calls[0] as any
    expect(sql).toMatch(/ps\.data->>'tenant_id' = \?/)
    expect(sql).toMatch(/not exists \(select 1 from payment p where p\.payment_session_id = ps\.id/)
    expect(binds[0]).toBe("ten_1")
    expect(binds[2]).toBe(new Date(NOW.getTime() - 15 * 60_000).toISOString()) // `to` is capped at now minus the grace period
  })

  it("lists a session the provider says is captured, with the cart and the action; read-only", async () => {
    status.mockResolvedValue({ status: "captured", provider_ref: "ref_payses_a", amount: 5, captured: 5, currency: "bhd", raw_status: "CAPTURED" })
    const { c } = pgWith([sess("payses_a")])
    const out = await paidWithoutOrder(c, "ten_1", period)
    expect(out).toEqual([expect.objectContaining({ result: "paid_without_order", session_id: "payses_a", cart_id: "cart_payses_a", amount_matches: true, action: "complete_cart_or_refund_in_provider_portal" })])
    expect(status).toHaveBeenCalledTimes(1)
  })

  it("flags a captured amount that differs from the session instead of offering to complete it", async () => {
    status.mockResolvedValue({ status: "captured", provider_ref: "ref_payses_a", amount: 5, captured: 4, currency: "bhd" })
    const out = await paidWithoutOrder(pgWith([sess("payses_a")]).c, "ten_1", period)
    expect(out[0]).toMatchObject({ amount_matches: false, action: "review_amount_mismatch_in_provider_portal" })
  })

  it("skips unpaid or failed sessions and accounts of another business", async () => {
    status.mockResolvedValueOnce({ status: "pending", provider_ref: "r" }).mockResolvedValueOnce({ status: "failed", provider_ref: "r" })
    const rows = [sess("payses_p"), sess("payses_f"), sess("payses_o", { data: { gateway: "benefit", account_id: "mpa_other", provider_ref: "x", reference: "payses_o" } })]
    expect(await paidWithoutOrder(pgWith(rows).c, "ten_1", period)).toEqual([])
    expect(status).toHaveBeenCalledTimes(2)
  })

  it("reports an unreachable provider as provider_unavailable, redacted, without failing the report", async () => {
    status.mockRejectedValue(new Error("boom secret123"))
    const out = await paidWithoutOrder(pgWith([sess("payses_a")]).c, "ten_1", period)
    expect(out[0]).toMatchObject({ result: "provider_unavailable", session_id: "payses_a" })
    expect(out[0].error).not.toMatch(/secret123/)
  })
})

describe("failureOf (approvals.list for a failed approval)", () => {
  it("returns only the bounded code and message", () => {
    expect(failureOf({ ok: false, error: { code: "forbidden", message: "The provider did not accept the refund", details: { x: 1 } } })).toEqual({ code: "forbidden", message: "The provider did not accept the refund" })
    expect(failureOf({ error: { message: "m".repeat(1000) } }).message).toHaveLength(300)
  })
  it("is empty for a result without an error", () => {
    expect(failureOf(null)).toEqual({ code: null, message: null })
    expect(failureOf({ ok: true })).toEqual({ code: null, message: null })
  })
})
