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
