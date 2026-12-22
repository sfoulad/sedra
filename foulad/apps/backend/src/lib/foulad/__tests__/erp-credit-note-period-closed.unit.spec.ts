jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => ["sloc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, remaining: 99 }) }))   // the tests make many calls as one actor
import { ERP_RELATED_TRANSACTION_HOLD_CODES, ERP_TAX_TREATMENT_PERMANENT_CODES, classifyPermanentRefusal, classifyResponse } from "../erp/client"
import { RELEASE_CATALOGUE, parseReleaseAllowlist } from "../erp/release-allowlist"
import { sameFinancialContent } from "../erp/outbox"
import { correctionEventId } from "../erp/supersede"

describe("credit_note_open: recoverable hold, decided on the code and the event type only", () => {
  const permanent = (code: string, shape: "wrapped" | "flat" = "wrapped") => classifyResponse(422, shape === "wrapped" ? { message: { error: "rejected", code, detail: "free text" } } : { error: "rejected", code }) as any

  it("classifyResponse still reports it as a permanent 422 with the code (the hold is decided afterwards)", () => {
    expect(permanent("credit_note_open")).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422, code: "credit_note_open" })
  })
  it("holds only credit_note_open on order.cancelled", () => {
    for (const shape of ["wrapped", "flat"] as const)
      expect(classifyPermanentRefusal(permanent("credit_note_open", shape), "order.cancelled")).toEqual({ kind: "hold_related_transaction", code: "credit_note_open", hold_reason: "erp_credit_note_open", resolved_by_type: "payment.refunded" })
    for (const type of ["payment.refunded", "order.returned", "order.invoiced", "payment.captured", "inventory.adjusted"]) expect(classifyPermanentRefusal(permanent("credit_note_open"), type)).toEqual({ kind: "dead_letter" })
  })
  it("every other permanent code stays a dead letter, including refund_credit_note_required (its resolution is a new payload)", () => {
    for (const code of ERP_TAX_TREATMENT_PERMANENT_CODES.filter((x) => x !== "credit_note_open")) expect(classifyPermanentRefusal(permanent(code), "order.cancelled")).toEqual({ kind: "dead_letter" })
    expect(classifyPermanentRefusal(permanent("period_closed"), "order.cancelled")).toEqual({ kind: "dead_letter" })
    expect(classifyPermanentRefusal({ status: 422 }, "order.cancelled")).toEqual({ kind: "dead_letter" })
    expect(Object.keys(ERP_RELATED_TRANSACTION_HOLD_CODES)).toEqual(["credit_note_open"])
  })
  it("a transient answer or another status never becomes the hold, whatever the code", () => {
    expect(classifyPermanentRefusal({ status: 503, code: "credit_note_open" }, "order.cancelled")).toEqual({ kind: "dead_letter" })
    expect(classifyPermanentRefusal({ status: 403, code: "credit_note_open" }, "order.cancelled")).toEqual({ kind: "dead_letter" })
    expect(classifyResponse(503, { message: { code: "credit_note_open" } }).kind).toBe("retryable")
  })
  it("the release catalogue names the reason for order.cancelled only, and the env allowlist can only narrow it", () => {
    expect(RELEASE_CATALOGUE.erp_credit_note_open).toEqual(["order.cancelled"])
    expect(parseReleaseAllowlist({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "erp_credit_note_open:order.cancelled|payment.refunded" } as any).allow).toEqual({ erp_credit_note_open: ["order.cancelled"] })
    expect(parseReleaseAllowlist({} as any).allow).toEqual({})
    expect(parseReleaseAllowlist({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "erp_credit_note_open" } as any).allow).toEqual({})
  })
})

describe("event id reuse and corrections", () => {
  const ev = { type: "payment.refunded", event_id: "ref_x:refunded", order_id: "o_1", date: "2026-10-15", amount: 5 }
  it("same financial content ignores key order and the envelope, never a changed date or amount", () => {
    expect(sameFinancialContent(ev, { amount: 5, date: "2026-10-15", order_id: "o_1", event_id: "ref_x:refunded", type: "payment.refunded", actor: { user_id: "u" }, correlation_id: "c" })).toBe(true)
    expect(sameFinancialContent(ev, { ...ev, date: "2026-11-02" })).toBe(false)
    expect(sameFinancialContent(ev, { ...ev, amount: 5.001 })).toBe(false)
  })
  it("the correction event id is deterministic, new, and valid for ERP", () => {
    const a = correctionEventId("ref_x:refunded", "2026-11-02")
    expect(a).toBe(correctionEventId("ref_x:refunded", "2026-11-02"))
    expect(a).not.toBe("ref_x:refunded")
    expect(a).not.toBe(correctionEventId("ref_x:refunded", "2026-11-03"))
    expect(a).toMatch(/^[A-Za-z0-9_.:-]{8,96}$/)
  })
})

describe("accounting.supersede_blocked: who may run it", () => {
  const { getCapability } = require("../capabilities")
  const { permissionFor } = require("../permissions")
  const { invoke } = require("../pipeline")
  it("is people only, manager with vat.manage, tenant-scoped, not offered to AI or MCP, and needs no approval step because no machine can reach it", () => {
    expect(getCapability("accounting.supersede_blocked")).toMatchObject({ humanOnly: true, tenantScoped: true, minRole: "manager", permission: "vat.manage", action: "write", scope: "orders:write" })
    const cap = getCapability("accounting.supersede_blocked")
    expect(cap.machineAccess).toBeFalsy()
    expect(cap.humanApproval).toBeFalsy()
    expect(String(cap.mcpExempt)).toMatch(/person/)
    expect(cap.input.safeParse({ event_id: "ref_x:refunded", new_date: "2026-11-02", reason: "abc", extra: 1 }).success).toBe(false)   // strict
  })
  it("the permission follows the role: a manager has vat.manage, an operator or viewer does not", () => {
    expect(permissionFor("manager", undefined, "vat.manage")).toBe(true)
    expect(permissionFor("operator", undefined, "vat.manage")).toBe(false)
    expect(permissionFor("viewer", undefined, "vat.manage")).toBe(false)
    expect(permissionFor("operator", true, "vat.manage")).toBe(true)   // only an explicit per-person grant widens it
  })
  it("the pipeline refuses every non-person actor before anything runs, whatever its scopes", async () => {
    const audits: any[] = []
    const container: any = { resolve: (k: any) => ({ createAuditLogs: async (r: any) => { audits.push(r); return { id: "aud_1" } }, listIdempotencyRecords: async () => [], createIdempotencyRecords: async (r: any) => r }) }
    for (const type of ["api_client", "system", "device"]) {
      const r = await invoke(container, { type, id: "x_1", scopes: "*", platformAdmin: true, memberships: { ten_a: "owner" } }, { capability: "accounting.supersede_blocked", tenant: "ten_a", input: { event_id: "ref_x:refunded", new_date: "2026-11-02", reason: "abc" }, idempotency_key: "k1" })
      expect(r).toMatchObject({ ok: false, error: { code: "forbidden" } })
    }
    expect(audits.every((a) => a.status === "denied")).toBe(true)
  })
})
