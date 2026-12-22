import { buildChargebackEvent, erpContractViolation } from "../erp/events"
import { CHARGEBACK_OUTCOMES, buildChargebackResolvedEvent, buildSettledWithDetail, chargebackResolvedDependsOn, chargebackResolvedEventId, isHeldSettlementWire, resolutionDecision } from "../erp/settlement-event"

// Every figure below is SYNTHETIC (sandbox/test only, invented for the arithmetic, never a provider's data, never the production outbox).
const T = { timeZone: "Asia/Bahrain" }
const settle = (x: Record<string, unknown> = {}) => buildSettledWithDetail({ provider: "tap", reference: "SYNTH-PAYOUT-1", amount: 97.5, gross: "100.000", fee_total: "3.000", adjustment: "0.500", settled_at: "2026-01-10T09:00:00Z", ...x }, T)
const resolved = (outcome: string, x: Record<string, unknown> = {}) => buildChargebackResolvedEvent({ id: "SYNTHDISPUTE1", order_id: "order_SYNTH0001", provider: "tap", outcome, amount: 40, fee: 2, resolved_at: "2026-01-12T09:00:00Z", reference: "SYNTH-FILE-1", ...x }, T)

describe("synthetic: payout.settled gross - fee_total + adjustment = amount", () => {
  it("accepts the identity incl. a negative adjustment and keeps the old shape valid", () => {
    const a = settle(); expect(a.ok && erpContractViolation(a.event)).toBeNull()
    const b = settle({ amount: 96.5, adjustment: "-0.500" }); expect(b.ok && erpContractViolation(b.event)).toBeNull()
    const old = { type: "payout.settled", event_id: "psp_tap_SYNTH-PAYOUT-1:settled", date: "2026-01-10", provider: "tap", amount: 5, reference: "SYNTH-PAYOUT-1" }
    expect(erpContractViolation(old)).toBeNull()
  })
  it("refuses a broken identity, lone fields, bad decimals; nothing is defaulted", () => {
    expect(settle({ amount: 97 }).ok).toBe(false)
    expect(settle({ gross: undefined }).ok).toBe(false) // fee_total without gross
    expect(erpContractViolation({ type: "payout.settled", event_id: "psp_tap_SYNTH-PAYOUT-1:settled", date: "2026-01-10", provider: "tap", amount: 97, fee_total: "3.000" })).toMatch(/^gross/)
    expect(settle({ fee_total: "3.0" }).ok).toBe(false)
    expect(settle({ gross: "100.000", fee_total: "-1.000", amount: 101.5 }).ok).toBe(false)
  })
  it("no float drift: 0.1 + 0.2 style sums are exact in fils", () => {
    const r = settle({ amount: 0.3, gross: "0.100", fee_total: "0.000", adjustment: "0.200" }); expect(r.ok).toBe(true)
  })
  it("is held: the extended shape is flagged, the old one is not", () => {
    const a = settle(); expect(a.ok && isHeldSettlementWire(a.event)).toBe(true)
    expect(isHeldSettlementWire({ type: "payout.settled", amount: 1 })).toBe(false)
  })
})

describe("synthetic: chargeback.resolved", () => {
  it("builds won / lost / reversed with id cb_<id>:resolved:<outcome> and depends on cb_<id>:opened", () => {
    for (const o of CHARGEBACK_OUTCOMES) {
      const r = resolved(o); expect(r.ok).toBe(true)
      if (r.ok) { expect(r.event.event_id).toBe(`cb_SYNTHDISPUTE1:resolved:${o}`); expect(erpContractViolation(r.event)).toBeNull(); expect(isHeldSettlementWire(r.event)).toBe(true) }
    }
    const opened = buildChargebackEvent({ id: "SYNTHDISPUTE1", order_id: "order_SYNTH0001", provider: "tap", amount: 40, fee: 2, opened_at: "2026-01-05T09:00:00Z" }, T)
    expect(opened.ok && opened.event.event_id).toBe(chargebackResolvedDependsOn("SYNTHDISPUTE1"))
  })
  it("is idempotent: same dispute and outcome gives the same event id", () => {
    expect(chargebackResolvedEventId("D1", "won")).toBe(chargebackResolvedEventId("D1", "won"))
  })
  it("one resolution per dispute: same outcome is a duplicate, another is a conflict", () => {
    expect(resolutionDecision(null, "lost")).toBe("new")
    expect(resolutionDecision("lost", "lost")).toBe("duplicate")
    expect(resolutionDecision("lost", "won")).toBe("conflict")
    expect(resolutionDecision("won", "reversed")).toBe("conflict")
  })
  it("refuses a bad outcome, id/outcome mismatch, unknown fields, bad amounts", () => {
    expect(resolved("settled").ok).toBe(false)
    const r = resolved("won"); if (!r.ok) throw new Error("x")
    expect(erpContractViolation({ ...r.event, outcome: "lost" })).toMatch(/^event_id/)
    expect(erpContractViolation({ ...r.event, core: 1 })).toMatch(/unknown field/)
    expect(resolved("won", { amount: 0 }).ok).toBe(false)
    expect(resolved("won", { fee: -1 }).ok).toBe(false)
  })
  it("no provider data -> nothing built: no amount means no event", () => {
    expect(resolved("won", { amount: undefined }).ok).toBe(false)
    expect(settle({ amount: undefined }).ok).toBe(false)
  })
})
