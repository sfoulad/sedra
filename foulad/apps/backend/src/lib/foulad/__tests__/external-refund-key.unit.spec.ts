import { buildExternalRefundKey, verifyExternalRefundKey } from "../external-refund-key"
import { externalRefundOfMedusaRefund } from "../external-refunds"

const base = { tenantId: "ten_a", provider: "benefit", reference: "BNF-RF-1001", paymentRef: "sess_1" }
const ctx = { tenantId: "ten_a", paymentRef: "sess_1" }

describe("external refund record-only key (HMAC)", () => {
  it("the capability-built key verifies and is deterministic", () => {
    const k = buildExternalRefundKey(base)
    expect(k.startsWith("external_refund:benefit:BNF-RF-1001:")).toBe(true)
    expect(buildExternalRefundKey(base)).toBe(k)
    expect(verifyExternalRefundKey(k, ctx)).toEqual({ provider: "benefit", reference: "BNF-RF-1001" })
  })
  it("a bare, forged or unsigned prefix never verifies", () => {
    for (const k of ["external_refund:", "external_refund:abc", `external_refund:benefit:R1:${"0".repeat(64)}`, "external_refund:benefit:R1:", undefined, null, 5, ""]) {
      expect(verifyExternalRefundKey(k, ctx)).toBeNull()
    }
  })
  it("a signature for another tenant, payment, provider or reference does not verify", () => {
    const k = buildExternalRefundKey(base)
    expect(verifyExternalRefundKey(k, { ...ctx, tenantId: "ten_b" })).toBeNull()
    expect(verifyExternalRefundKey(k, { ...ctx, paymentRef: "sess_2" })).toBeNull()
    expect(verifyExternalRefundKey(k.replace("benefit:", "tap:"), ctx)).toBeNull()
    expect(verifyExternalRefundKey(k.replace("BNF-RF-1001", "BNF-RF-1002"), ctx)).toBeNull()
    expect(verifyExternalRefundKey(k, { tenantId: undefined, paymentRef: "sess_1" })).toBeNull()
    expect(verifyExternalRefundKey(k, { tenantId: "ten_a", paymentRef: "" })).toBeNull()
  })
  it("a tampered signature does not verify", () => {
    const k = buildExternalRefundKey(base)
    const flipped = k.slice(0, -1) + (k.endsWith("0") ? "1" : "0")
    expect(verifyExternalRefundKey(flipped, ctx)).toBeNull()
    expect(verifyExternalRefundKey(k.toUpperCase().replace("EXTERNAL_REFUND:", "external_refund:"), ctx)).toBeNull()
  })
})

describe("gateway provider refundPayment with the external key", () => {
  it("a verified key skips the provider call; a prefixed key that fails verification is refused before any provider call; plain keys refund normally", async () => {
    const calls: string[] = []
    jest.doMock("../gateways", () => ({ ...jest.requireActual("../gateways"), gatewayOf: () => ({ refund: async () => { calls.push("provider"); return { refund_ref: "r1", status: "refunded" } } }) }))
    jest.doMock("../gateway-runtime", () => ({ ...jest.requireActual("../gateway-runtime"), recordEvent: async () => {}, accountById: async () => ({ id: "acc", tenant_id: "ten_a", mode: "sandbox", provider: "benefit" }), credentialsOf: () => ({}) }))
    jest.doMock("../root-container", () => ({ rootContainer: () => ({ resolve: () => ({}) }) }))
    jest.doMock("../live-payments", () => ({ ...jest.requireActual("../live-payments"), auditLiveSession: async () => {} }))
    const mod: any = await import("../../../modules/payment-gateways/service")
    const P = mod.BenefitSandboxProvider
    const p = new P({}, {})
    const data = { gateway: "benefit", amount: 10, tenant_id: "ten_a", reference: "sess_1", provider_ref: "pr", account_id: "acc", currency_code: "BHD" }
    const good = await p.refundPayment({ data, amount: 4, context: { idempotency_key: buildExternalRefundKey(base) } })
    expect(calls).toHaveLength(0)
    expect(good.data.refunds[0].status).toBe("recorded_externally")
    const forged: Record<string, string> = {
      unsigned: "external_refund:deadbeef",
      empty_signature: "external_refund:benefit:BNF-RF-1001:",
      bare_prefix: "external_refund:",
      zero_signature: `external_refund:benefit:BNF-RF-1001:${"0".repeat(64)}`,
      other_tenant: buildExternalRefundKey({ ...base, tenantId: "ten_b" }),
      other_session: buildExternalRefundKey({ ...base, paymentRef: "sess_9" }),
      other_provider: buildExternalRefundKey(base).replace("benefit:", "tap:"),
      other_reference: buildExternalRefundKey(base).replace("BNF-RF-1001", "BNF-RF-1002"),
      tampered_signature: buildExternalRefundKey(base).slice(0, -1) + (buildExternalRefundKey(base).endsWith("0") ? "1" : "0"),
    }
    for (const [name, key] of Object.entries(forged)) {
      calls.length = 0
      const err: any = await p.refundPayment({ data, amount: 4, context: { idempotency_key: key } }).then(() => null, (e: any) => e)
      expect([name, err?.type, err?.code]).toEqual([name, "not_allowed", "invalid_external_refund_marker"])
      expect([name, calls.length]).toEqual([name, 0])
    }
    // Keys without the prefix stay ordinary refunds (the provider is called).
    calls.length = 0
    const plainKey = ["refund", "plain", "1"].join("_")
    await p.refundPayment({ data, amount: 4, context: { idempotency_key: plainKey } })
    expect(calls).toEqual(["provider"])
  })
  it("an unsigned prefix is never read as external by the ERP enrichment", async () => {
    const c: any = { resolve: () => ({ raw: async () => ({ rows: [{ id: "pay", data: { reference: "sess_1" } }] }) }) }
    expect(await externalRefundOfMedusaRefund(c, "ten_a", "pay", { id: "ref_1", idempotency_key: "external_refund:deadbeef" })).toBeNull()
  })
})
