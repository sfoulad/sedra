import { buildChargebackEvent, erpContractViolation } from "../erp/events"
import { SETTLEMENT_CODES, settlementIdentityViolation, CHARGEBACK_OUTCOMES, buildChargebackResolvedEvent, buildSettledWithDetail, chargebackResolvedDependsOn, chargebackResolvedEventId, isHeldSettlementWire, resolutionDecision } from "../erp/settlement-event"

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
    expect(erpContractViolation({ type: "payout.settled", event_id: "psp_tap_SYNTH-PAYOUT-1:settled", date: "2026-01-10", provider: "tap", amount: 97, fee_total: "3.000" })).toMatch(/^settlement_incomplete/)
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

// Ported case by case from sedra-erp tests/settlement_fee_unit_test.py (sedra-erp#123, ACCEPTED contract, comment 7958322728). ERP's amounts are numbers, its detail fields decimal strings.
describe("synthetic: payout.settled detail, ERP's accepted validation (sedra-erp#123), same cases, same order, same codes", () => {
  const BASE = { type: "payout.settled", event_id: "psp_tap_SYNTH-PAYOUT-1:settled", date: "2026-01-10", provider: "tap", amount: 97.5, reference: "SYNTH-PAYOUT-1" }
  const code = (x: Record<string, unknown>) => { const v = erpContractViolation({ ...BASE, ...x }); return v === null ? null : /^(settlement_[a-z_]+):/.exec(v)?.[1] ?? "uncoded" }
  it("no detail fields: the old shape is valid and carries no new key", () => {
    expect(erpContractViolation(BASE)).toBeNull()
  })
  it("the full set is accepted; gross and fee_total without adjustment too; a negative adjustment (hold); zero fee_total", () => {
    expect(code({ gross: "100.000", fee_total: "3.000", adjustment: "0.500" })).toBeNull()
    expect(code({ amount: 97, gross: "100.000", fee_total: "3.000" })).toBeNull()
    expect(code({ amount: 96.5, gross: "100.000", fee_total: "3.000", adjustment: "-0.500" })).toBeNull()
    expect(code({ amount: 100, gross: "100.000", fee_total: "0.000" })).toBeNull()
  })
  it("exact decimals: 0.1 + 0.2 style sums", () => {
    expect(code({ amount: 0.3, gross: "0.100", fee_total: "0.000", adjustment: "0.200" })).toBeNull()
    expect(code({ amount: 0.3, gross: "0.200", fee_total: "0.100", adjustment: "0.200" })).toBeNull()
  })
  it("the amount as a decimal string is not Core's shape (Core sends a number), but twelve integer digits are accepted in the detail like ERP", () => {
    expect(code({ amount: 1e9, gross: "1000000000.000", fee_total: "0.000" })).toBeNull()
    expect(code({ amount: 999999999999, gross: "999999999999.000", fee_total: "0.000" })).toBe("uncoded")   // the amount itself stays within 1,000,000,000 (ERP _money)
    expect(settlementIdentityViolation({ amount: 1e9, gross: "999999999999.999", fee_total: "0.000", adjustment: "-998999999999.999" })).toBeNull()
  })
  it("incomplete: fee_total alone, gross alone, adjustment alone, adjustment with one of them", () => {
    for (const k of [{ fee_total: "3.000" }, { gross: "100.000" }, { adjustment: "0.500" }, { gross: "100.000", adjustment: "0.500" }]) expect(code(k)).toBe("settlement_incomplete")
  })
  it("identity mismatch", () => {
    expect(code({ amount: 97, gross: "100.000", fee_total: "3.000", adjustment: "0.500" })).toBe("settlement_identity_mismatch")
    expect(code({ amount: 97.5, gross: "100.000", fee_total: "3.001" })).toBe("settlement_identity_mismatch")
  })
  it("fee_total not below gross, checked before the identity (so 21.000 of adjustment cannot rescue it)", () => {
    expect(code({ amount: 1, gross: "100.000", fee_total: "100.000", adjustment: "1.000" })).toBe("settlement_fee_exceeds_gross")
    expect(code({ amount: 1, gross: "100.000", fee_total: "120.000", adjustment: "21.000" })).toBe("settlement_fee_exceeds_gross")
  })
  it("zero gross is refused as a fee not below gross", () => {
    expect(code({ amount: 1, gross: "0.000", fee_total: "0.000", adjustment: "1.000" })).toBe("settlement_fee_exceeds_gross")
  })
  it("malformed values are uncoded: float, integer, 2 or 4 decimals, negative gross or fee, junk, boolean", () => {
    for (const k of [
      { gross: 100.0, fee_total: "2.500" }, { gross: "100.000", fee_total: 3 }, { gross: "100.00", fee_total: "3.000" }, { gross: "100.000", fee_total: "3.0000" },
      { gross: "-100.000", fee_total: "3.000" }, { gross: "100.000", fee_total: "-3.000", amount: 103 }, { gross: "100.000", fee_total: "3.000", adjustment: "0.50" },
      { gross: "100.000", fee_total: "3.000", adjustment: 0.5 }, { gross: "abc", fee_total: "3.000" }, { gross: true, fee_total: "3.000" },
    ]) expect(code(k)).toBe("uncoded")
  })
  it("zero net amount is refused (the amount must be positive), before any detail rule", () => {
    expect(code({ amount: 0, gross: "100.000", fee_total: "3.000", adjustment: "-97.000" })).toBe("uncoded")
    expect(code({ amount: 0, fee_total: "3.000" })).toBe("uncoded")
  })
  it("unknown fields stay refused; the detail is not accepted on other types", () => {
    expect(code({ net: "1.000" })).toBe("uncoded")
    expect(code({ captures: [], gross: "100.000", fee_total: "3.000", amount: 97 })).toBe("uncoded")
    expect(erpContractViolation({ type: "deposit.received", event_id: "dep_synth_0001:deposit", date: "2026-01-10", amount: 5, gross: "5.000", walkin_key: "walkin" })).toMatch(/gross: unknown field/)
  })
  it("the builder returns ERP's code as the failure reason (never a generic one) and builds only what ERP accepts", () => {
    expect(settle({ gross: undefined }).ok).toBe(false)
    expect(settle({ gross: undefined })).toEqual({ ok: false, reason: "settlement_incomplete" })
    expect(settle({ amount: 97 })).toEqual({ ok: false, reason: "settlement_identity_mismatch" })
    expect(settle({ amount: 1, gross: "100.000", fee_total: "100.000", adjustment: "1.000" })).toEqual({ ok: false, reason: "settlement_fee_exceeds_gross" })
    expect(settle({ amount: 0, gross: "100.000", fee_total: "3.000", adjustment: "-97.000" })).toEqual({ ok: false, reason: "invalid_amount" })
    expect(SETTLEMENT_CODES).toEqual(["settlement_incomplete", "settlement_identity_mismatch", "settlement_fee_exceeds_gross"])
  })
  it("no float comes into the identity: amounts that float arithmetic gets wrong are exact", () => {
    expect(code({ amount: 1.1, gross: "1.100", fee_total: "0.000" })).toBeNull()
    expect(code({ amount: 0.7, gross: "0.800", fee_total: "0.100" })).toBeNull()
    expect(code({ amount: 8.3, gross: "10.000", fee_total: "1.100", adjustment: "-0.600" })).toBeNull()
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
