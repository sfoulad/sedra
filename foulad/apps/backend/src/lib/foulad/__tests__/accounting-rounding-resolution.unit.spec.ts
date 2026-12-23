jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => ["sloc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, remaining: 99 }) }))
import { analyseRounding, coreFilsOf, filsToString, toFils, resolutionOf, ROUNDING_RESOLVABLE_TYPES } from "../erp/rounding-resolution"
import { compareWithErp } from "../erp/sweep"
import { actAsBlocksCapability } from "../act-as-audit"

describe("integer-fils math (no floats)", () => {
  it("parses exact decimals of at most 3 places and refuses everything else", () => {
    expect(toFils("10.001")).toBe(10001n)
    expect(toFils(4.995)).toBe(4995n)
    expect(toFils("0.1")).toBe(100n)
    expect(toFils(-0.001)).toBe(-1n)
    expect(toFils("5")).toBe(5000n)
    for (const bad of ["10.0015", 1e-7, "abc", "", null, undefined, NaN, Infinity, "1,5", {}]) expect(toFils(bad as any)).toBeNull()
  })
  it("formats fils back with 3 decimals, signed", () => {
    expect(filsToString(1n)).toBe("0.001")
    expect(filsToString(-1n)).toBe("-0.001")
    expect(filsToString(10001n)).toBe("10.001")
    expect(filsToString(0n)).toBe("0.000")
  })
  it("is exact where floats are not", () => {
    expect(0.1 + 0.2 === 0.3).toBe(false)
    expect(toFils(0.1)! + toFils(0.2)!).toBe(toFils(0.3))
  })
})

const row = (type: string, over: any = {}, rec: any = { status: "mismatch", erp_amount: 10.001 }) => ({
  type, status: "applied",
  payload: type === "payment.captured" ? { amount: 10, psp_fee: 0 } : { amount: 10 },
  meta: { reconcile: rec, ...(type === "order.invoiced" ? { core: { expected_invoice_total: 10 } } : {}) }, ...over,
})

describe("analyseRounding: exactly one fil, in either direction", () => {
  it("accepts +0.001 and -0.001 for every resolvable type", () => {
    for (const type of ROUNDING_RESOLVABLE_TYPES) {
      expect(analyseRounding(row(type))).toMatchObject({ ok: true, fils: 1n, figures: { core_amount: "10.000", erp_amount: "10.001", difference: "0.001" } })
      expect(analyseRounding(row(type, {}, { status: "mismatch", erp_amount: 9.999 }))).toMatchObject({ ok: true, fils: -1n, figures: { difference: "-0.001" } })
    }
  })
  it("refuses 0.002, larger, and zero with stable reasons", () => {
    expect(analyseRounding(row("payment.refunded", {}, { status: "mismatch", erp_amount: 10.002 }))).toMatchObject({ ok: false, reason: "discrepancy_exceeds_one_fil" })
    expect(analyseRounding(row("payment.refunded", {}, { status: "mismatch", erp_amount: 9.998 }))).toMatchObject({ ok: false, reason: "discrepancy_exceeds_one_fil" })
    expect(analyseRounding(row("payment.refunded", {}, { status: "mismatch", erp_amount: 11 }))).toMatchObject({ ok: false, reason: "discrepancy_exceeds_one_fil" })
    expect(analyseRounding(row("payment.refunded", {}, { status: "mismatch", erp_amount: 10 }))).toMatchObject({ ok: false, reason: "nothing_to_resolve" })
  })
  it("decides an invoice on the exact difference even though reconcile labels 1 or 2 fils matched", () => {
    const r = row("order.invoiced", {}, { status: "matched", erp_amount: 10.001 })
    expect(analyseRounding(r)).toMatchObject({ ok: true, fils: 1n })
    expect(analyseRounding(row("order.invoiced", {}, { status: "matched", erp_amount: 10.002 }))).toMatchObject({ ok: false, reason: "discrepancy_exceeds_one_fil" })
  })
  it("uses Core's net figure for a capture (amount less the psp fee), not the stored gross core_amount", () => {
    const r: any = row("payment.captured", { payload: { amount: 10, psp_fee: 0.3 } }, { status: "mismatch", erp_amount: 9.701, core_amount: 10 })
    expect(coreFilsOf(r)).toBe(9700n)
    expect(analyseRounding(r)).toMatchObject({ ok: true, figures: { core_amount: "9.700", erp_amount: "9.701" } })
  })
  it("agrees with compareWithErp's basis for every resolvable type", () => {
    for (const type of ROUNDING_RESOLVABLE_TYPES) {
      const r: any = row(type, type === "payment.captured" ? { payload: { amount: 10, psp_fee: 0.3 } } : {})
      const core = Number(filsToString(coreFilsOf(r)!))
      const found = (amount: number) => ({ doctype: "x", docstatus: 1, amount })
      expect(compareWithErp(r, found(core)).status).toBe("matched")
      expect(compareWithErp(r, found(core + 0.005)).status).toBe("mismatch")
    }
  })
  it("refuses a row with no ledger figure, an unreadable figure, or an unsupported type", () => {
    expect(analyseRounding({ type: "payment.refunded", payload: { amount: 10 }, meta: {} })).toMatchObject({ ok: false, reason: "no_ledger_figure" })
    expect(analyseRounding(row("payment.refunded", {}, { status: "erp_missing" }))).toMatchObject({ ok: false, reason: "no_ledger_figure" })
    expect(analyseRounding(row("payment.refunded", {}, { status: "mismatch", erp_amount: 10.0015 }))).toMatchObject({ ok: false, reason: "discrepancy_figures_unreadable" })
    expect(coreFilsOf({ type: "deposit.received", payload: { amount: 1 } })).toBeNull()
  })
  it("reads a resolution only when it carries the stable state", () => {
    expect(resolutionOf({ meta: { rounding_resolution: { state: "resolved_rounding", reason: "x" } } })).toMatchObject({ reason: "x" })
    expect(resolutionOf({ meta: { rounding_resolution: { state: "other" } } })).toBeNull()
    expect(resolutionOf({ meta: {} })).toBeNull()
  })
})

describe("accounting.resolve_rounding: who may run it", () => {
  const { getCapability } = require("../capabilities")
  const { invoke } = require("../pipeline")
  it("is people only, manager with vat.manage, tenant-scoped, MCP-exempt, strict input", () => {
    const cap = getCapability("accounting.resolve_rounding")
    expect(cap).toMatchObject({ humanOnly: true, tenantScoped: true, minRole: "manager", permission: "vat.manage", action: "write", scope: "orders:write", feature: "erp_sync" })
    expect(cap.machineAccess).toBeFalsy()
    expect(String(cap.mcpExempt)).toMatch(/person/)
    const ok = { event_id: "ref_x:refunded", reason: "abc" }
    expect(cap.input.safeParse(ok).success).toBe(true)
    expect(cap.input.safeParse({ ...ok, amount: "0.001" }).success).toBe(false)
    expect(cap.input.safeParse({ ...ok, reason: "ab" }).success).toBe(false)
    expect(cap.input.safeParse({ ...ok, reason: "x".repeat(301) }).success).toBe(false)
  })
  it("an acting administrator is refused (financial name and vat.manage)", () => {
    const acting: any = { type: "user", id: "u", scopes: "*", memberships: {}, platformAdmin: true, actingAs: { tenantId: "ten_a", grantId: "g1" } }
    expect(actAsBlocksCapability(acting, "ten_a", getCapability("accounting.resolve_rounding"))).toBe(true)
  })
  it("the pipeline refuses every non-person actor before anything runs", async () => {
    const audits: any[] = []
    const container: any = { resolve: () => ({ createAuditLogs: async (r: any) => { audits.push(r); return { id: "aud_1" } }, listIdempotencyRecords: async () => [], createIdempotencyRecords: async (r: any) => r }) }
    for (const type of ["api_client", "system", "device"]) {
      const r = await invoke(container, { type, id: "x_1", scopes: "*", platformAdmin: true, memberships: { ten_a: "owner" } }, { capability: "accounting.resolve_rounding", tenant: "ten_a", input: { event_id: "ref_x:refunded", reason: "abc" }, idempotency_key: "k1" })
      expect(r).toMatchObject({ ok: false, error: { code: "forbidden" } })
    }
    expect(audits.every((a) => a.status === "denied")).toBe(true)
  })
})
