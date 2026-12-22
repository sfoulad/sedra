/**
 * Reconciliation (gateway payments vs the provider): exact-decimal comparison and the reason for each mismatch.
 * Fake gateway and fake database; no network, no provider contact, synthetic data only.
 */
const status = jest.fn()
const fetchRefund = jest.fn()
jest.mock("../gateways", () => ({ gatewayOf: () => ({ fetchStatus: (...a: any[]) => status(...a), fetchRefund: (...a: any[]) => fetchRefund(...a) }), redact: (s: string) => s.replace(/secret\w*/g, "[redacted]") }))
jest.mock("../gateway-runtime", () => ({
  accountById: async (_c: any, id: string) => ({ id, tenant_id: id === "mpa_other" ? "ten_2" : "ten_1", mode: "sandbox" }),
  credentialsOf: () => ({}), lastReturn: async () => undefined, recordEvent: async () => undefined, sessionEvents: async () => [],
}))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { reconcile } from "../reconciliation"
import { classifyMismatch, sameAmount, sumAmounts } from "../reconciliation-classify"

const pay = (id: string, over: any = {}) => ({ id, provider_id: "pp_tap-sandbox_sedra", amount: "5.000", currency_code: "bhd", created_at: "2026-12-01T10:00:00Z", canceled_at: null,
  captured: "5.000", refunded: "0", data: { gateway: "tap", account_id: "mpa_1", provider_ref: `chg_${id}`, reference: id, mode: "sandbox" }, ...over })
const containerWith = (rows: any[]) => ({ resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw: jest.fn(async (sql: string) => (/count\(\*\)/.test(sql) ? { rows: [{ n: rows.length }] } : /payment_session/.test(sql) ? { rows: [] } : { rows })) } : {}) })
const period = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z"), limit: 50 }
const run = (rows: any[]) => reconcile(containerWith(rows), "ten_1", period)

describe("classifyMismatch (exact decimals)", () => {
  it("does not let float noise create a mismatch", () => {
    expect(0.1 + 0.2 === 0.3).toBe(false)
    expect(sameAmount(0.1 + 0.2, "0.3")).toBe(true)
    expect(sumAmounts([0.1, 0.2])).toBe("0.3")
    expect(classifyMismatch({ captured: "0.300", refunded: "0" }, { captured: 0.1 + 0.2, refunded: 0 }).matched).toBe(true)
  })
  it("treats a difference of one BHD fils as a mismatch", () => {
    expect(sameAmount("5.000", "5.001")).toBe(false)
    expect(sameAmount("5.000", "5.0004")).toBe(true)
  })
  it("names each difference and the human step that resolves it", () => {
    expect(classifyMismatch({ captured: "5.000", refunded: "0" }, { captured: 0, refunded: 0 })).toMatchObject({ matched: false, kinds: ["provider_reversal"], next_steps: ["review_provider_reversal"] })
    expect(classifyMismatch({ captured: "5.000", refunded: "0" }, { captured: 6, refunded: 0 }).kinds).toEqual(["captured_not_in_sedra"])
    expect(classifyMismatch({ captured: "5.000", refunded: "0" }, { captured: 5, refunded: 2 })).toMatchObject({ kinds: ["refund_not_in_sedra"], next_steps: ["payments.refund_record_external"] })
    expect(classifyMismatch({ captured: "5.000", refunded: "2.000" }, { captured: 5, refunded: 0 }).kinds).toEqual(["refund_not_at_provider"])
    expect(classifyMismatch({ captured: "5.000", refunded: "0" }, { captured: 0, refunded: 5 }).kinds).toEqual(["provider_reversal", "refund_not_in_sedra"])
  })
  it("does not call an unreported refund total a mismatch", () => {
    expect(classifyMismatch({ captured: "5.000", refunded: "2.000" }, { captured: 5, refunded: null }).matched).toBe(true)
  })
})

describe("reconcile", () => {
  beforeEach(() => { status.mockReset(); fetchRefund.mockReset() })

  it("matches a payment the provider confirms and adds no mismatch fields", async () => {
    status.mockResolvedValue({ status: "captured", provider_ref: "x", captured: 5, refunded: 0 })
    const out = await run([pay("a")])
    expect(out.items[0]).toMatchObject({ result: "matched", sedra: { captured: 5, refunded: 0 } })
    expect(out.items[0]).not.toHaveProperty("mismatch_kinds")
    expect(out.summary).toMatchObject({ checked: 1, matched: 1, mismatched: 0 })
  })

  it("reports a reversal at the provider after capture, read only", async () => {
    status.mockResolvedValue({ status: "canceled", provider_ref: "x", captured: 0, refunded: 0 })
    const out = await run([pay("a")])
    expect(out.items[0]).toMatchObject({ result: "mismatch", mismatch_kinds: ["provider_reversal"], next_steps: ["review_provider_reversal"] })
    expect(out.summary.mismatched).toBe(1)
  })

  it("sums the refunds Sedra sent through lookups and flags a refund Sedra has not recorded", async () => {
    status.mockResolvedValue({ status: "captured", provider_ref: "x", captured: 5 })
    fetchRefund.mockResolvedValueOnce({ status: "refunded", amount: 0.1 }).mockResolvedValueOnce({ status: "refunded", amount: 0.2 })
    const row = pay("a", { refunded: "0.100", data: { gateway: "tap", account_id: "mpa_1", provider_ref: "chg_a", reference: "a", mode: "sandbox", refunds: [{ ref: "r1", amount: 0.1 }, { ref: "r2", amount: 0.2 }] } })
    const out = await run([row])
    expect(out.items[0]).toMatchObject({ result: "mismatch", mismatch_kinds: ["refund_not_in_sedra"], provider: { refunded: 0.3, refunds_source: "refund_lookup" } })
  })

  it("never checks an account of another business, and reports an unreachable provider redacted", async () => {
    status.mockRejectedValueOnce(new Error("down secret123"))
    const out = await run([pay("b", { data: { gateway: "tap", account_id: "mpa_other", provider_ref: "x", reference: "b" } }), pay("c")])
    expect(out.items[0]).toMatchObject({ result: "not_checkable" })
    expect(out.items[1]).toMatchObject({ result: "provider_unavailable" })
    expect(out.items[1].error).not.toMatch(/secret123/)
    expect(status).toHaveBeenCalledTimes(1)
  })
})
