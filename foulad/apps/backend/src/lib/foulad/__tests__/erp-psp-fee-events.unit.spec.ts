import { erpContractViolation, ERP_EVENT_TYPES } from "../erp/events"
import {
  buildFeeCorrected, buildFeeReturned, buildHoldResolved, buildReceiptsSettled, evidenceReference, feeLeft,
  type Ctx, type Held, type Original, type Person, type Ref,
} from "../erp/psp-fee-build"
import { PSP_FEE_EVENT_TYPES, PSP_FEE_EVENTS_ENV, pspFeeContractViolation, pspFeeEventId, pspFeeEventsEnabled } from "../erp/psp-fee-event"
import { classifyResponse, NO_DOCUMENT } from "../erp/client"

const ctx = (over: Partial<Ctx> = {}): Ctx => ({ tenantId: "ten_A", environment: "production", currency: "bhd", decisionId: "dec_0001", decidedAt: "2026-12-28T09:00:00Z", ...over })
const orig = (over: Partial<Original> = {}): Original => ({ event_id: "pay_pay_01:captured", tenant_id: "ten_A", environment: "production", provider: "tap", date: "2026-12-20", booked_fee: "0.300", fee_taken: "0.000", ...over })
const fin = (id: string): Person => ({ user_id: id, kind: "user", finance_authorised: true })
const ev = { kind: "provider_api" as const, id: "evidence_ref_one" }
const people = { proposer: fin("usr_prop"), approver: fin("usr_appr") }

describe("activation flag", () => {
  it("is off by default and fails closed on anything but an explicit on", () => {
    expect(pspFeeEventsEnabled({} as any)).toBe(false)
    for (const v of ["", "0", "off", "false", "maybe", "2"]) expect(pspFeeEventsEnabled({ [PSP_FEE_EVENTS_ENV]: v } as any)).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(pspFeeEventsEnabled({ [PSP_FEE_EVENTS_ENV]: v } as any)).toBe(true)
  })
  it("the four types are known to the Core mirror", () => {
    for (const t of PSP_FEE_EVENT_TYPES) expect(ERP_EVENT_TYPES).toContain(t)
  })
})

describe("event ids", () => {
  it("are deterministic, lower case, at most 96 characters and case-insensitively unique", () => {
    expect(pspFeeEventId("psp_fee.corrected", "DEC_0001")).toBe(pspFeeEventId("psp_fee.corrected", "dec_0001"))
    const long = pspFeeEventId("psp_fee.returned", "x".repeat(300))
    expect(long.length).toBeLessThanOrEqual(96)
    expect(long).toBe(pspFeeEventId("psp_fee.returned", "x".repeat(300)))
    expect(pspFeeEventId("psp_fee.returned", "a@b")).toMatch(/^[a-z0-9_.:-]{8,96}$/)
    expect(pspFeeEventId("psp_fee.returned", "abc12345")).not.toBe(pspFeeEventId("psp_fee.corrected", "abc12345"))
  })
})

describe("psp_fee.returned", () => {
  const base = () => ({ original: orig(), fee_returned: "0.300", fee_return_reference: "RFD_tap_0042", evidence: ev, payout_eligibility: "resolved" as const })
  it("builds the exact ERP shape with string money and the provider's own reference as the idempotency key", () => {
    const b = buildFeeReturned(ctx(), base())
    expect(b.ok && b.event).toEqual({ type: "psp_fee.returned", event_id: pspFeeEventId("psp_fee.returned", "RFD_tap_0042"), date: "2026-12-28", original_event_id: "pay_pay_01:captured", fee_returned: "0.300", fee_return_reference: "RFD_tap_0042" })
    expect(b.ok && erpContractViolation(b.event)).toBeNull()
    expect(b.ok && b.core).toMatchObject({ tenant_id: "ten_A", environment: "production", evidence_kind: "provider_api", amount: "0.300", fee_remaining: "0.000", origin: "human" })
  })
  it("the same business event twice is the same event id (duplicate)", () => {
    const a = buildFeeReturned(ctx(), base()), b = buildFeeReturned(ctx({ decisionId: "dec_other" }), base())
    expect(a.ok && b.ok && a.event.event_id === b.event.event_id).toBe(true)
  })
  it("refuses a fee above what is left, counting what was already returned or corrected, exactly", () => {
    expect(buildFeeReturned(ctx(), { ...base(), original: orig({ fee_taken: "0.100" }), fee_returned: "0.200" }).ok).toBe(true)
    expect(buildFeeReturned(ctx(), { ...base(), original: orig({ fee_taken: "0.100" }), fee_returned: "0.201" })).toEqual({ ok: false, reason: "fee_exceeds_booked" })
    expect(buildFeeReturned(ctx(), { ...base(), original: orig({ fee_taken: "0.300" }) })).toEqual({ ok: false, reason: "fee_exceeds_booked" })
    expect(buildFeeReturned(ctx(), { ...base(), original: orig({ booked_fee: null }) })).toEqual({ ok: false, reason: "fee_not_booked" })
    expect(buildFeeReturned(ctx(), { ...base(), original: orig({ booked_fee: "0.000" }) })).toEqual({ ok: false, reason: "fee_not_booked" })
  })
  it("no float and no rounding: only exact 3-place strings", () => {
    for (const v of [0.3, "0.30", "0.3000", "-0.300", "0.000", "1e-1", " 0.300", "0,300", ""]) expect(buildFeeReturned(ctx(), { ...base(), fee_returned: v })).toEqual({ ok: false, reason: "invalid_amount" })
    // 0.1 + 0.2 style sums stay exact
    const o = orig({ booked_fee: "0.300", fee_taken: "0.100" })
    expect(feeLeft(o)).toBe("0.200")
  })
  it("other currencies are refused", () => {
    for (const currency of ["usd", "SAR", "eur"]) expect(buildFeeReturned(ctx({ currency }), base())).toEqual({ ok: false, reason: "unsupported_currency" })
    expect(buildFeeReturned(ctx({ currency: "BHD" }), base()).ok).toBe(true)
  })
  it("needs the provider's own reference and authoritative evidence", () => {
    for (const fee_return_reference of ["", undefined, "a b", "x".repeat(65), null]) expect(buildFeeReturned(ctx(), { ...base(), fee_return_reference })).toEqual({ ok: false, reason: "evidence_required" })
    for (const evidence of [undefined, { kind: "note", id: "abc" }, { kind: "provider_api", id: "" }, { kind: "settlement_file", id: "has space" }, { kind: "provider_api", id: "x".repeat(60) }] as any[]) expect(buildFeeReturned(ctx(), { ...base(), evidence })).toEqual({ ok: false, reason: "evidence_required" })
    expect(buildFeeReturned(ctx(), { ...base(), evidence: { kind: "settlement_file", id: "stl_2026_12_tap" } }).ok).toBe(true)
    // a confirmed return is provider-sourced: manual evidence is not authoritative for it, but is for a manual decision
    expect(buildFeeReturned(ctx(), { ...base(), evidence: { kind: "manual_with_evidence", id: "doc_0001" } })).toEqual({ ok: false, reason: "evidence_required" })
    expect(buildFeeCorrected(ctx(), { original: orig(), amount: "0.100", reason: "Provider statement attached", evidence: { kind: "manual_with_evidence", id: "doc_0001" }, ...people, payout_eligibility: "resolved" }).ok).toBe(true)
  })
  it("refuses while payout eligibility is unresolved or unknown", () => {
    for (const payout_eligibility of ["unresolved", "unknown", undefined] as any[]) expect(buildFeeReturned(ctx(), { ...base(), payout_eligibility })).toEqual({ ok: false, reason: "payout_eligibility_unresolved" })
  })
  it("another tenant's original reads as not found; sandbox and production never mix", () => {
    expect(buildFeeReturned(ctx(), { ...base(), original: orig({ tenant_id: "ten_B" }) })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildFeeReturned(ctx({ environment: "production" }), { ...base(), original: orig({ environment: "sandbox" }) })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildFeeReturned(ctx({ environment: "sandbox" }), { ...base(), original: orig({ environment: "production" }) })).toEqual({ ok: false, reason: "environment_mismatch" })
    expect(buildFeeReturned(ctx({ environment: "sandbox" }), { ...base(), original: orig({ environment: "sandbox" }) }).ok).toBe(true)
  })
  it("is not dated before the original", () => {
    expect(buildFeeReturned(ctx({ decidedAt: "2026-12-19T09:00:00Z" }), base())).toEqual({ ok: false, reason: "date_before_original" })
  })
})

describe("psp_fee.corrected", () => {
  const base = () => ({ original: orig(), amount: "0.300", reason: "Fee charged twice by the provider", evidence: ev, ...people, payout_eligibility: "resolved" as const })
  it("builds the exact ERP shape with both people as humans", () => {
    const b = buildFeeCorrected(ctx(), base())
    expect(b.ok && b.event).toEqual({
      type: "psp_fee.corrected", event_id: pspFeeEventId("psp_fee.corrected", "dec_0001"), date: "2026-12-28", original_event_id: "pay_pay_01:captured", amount: "0.300",
      reason: "Fee charged twice by the provider", evidence_reference: "provider_api:evidence_ref_one", proposed_by: { user_id: "usr_prop", actor_type: "human" }, approved_by: { user_id: "usr_appr", actor_type: "human" },
    })
    expect(b.ok && erpContractViolation(b.event)).toBeNull()
  })
  it("the proposer and the approver differ, ignoring letter case", () => {
    expect(buildFeeCorrected(ctx(), { ...base(), proposer: fin("usr_X"), approver: fin("USR_x") })).toEqual({ ok: false, reason: "self_approval" })
  })
  it("an AI or system actor neither proposes nor approves on the wire", () => {
    expect(buildFeeCorrected(ctx(), { ...base(), proposer: { user_id: "ai_1", kind: "ai", finance_authorised: true } })).toEqual({ ok: false, reason: "ai_proposer_unsupported" })
    expect(buildFeeCorrected(ctx(), { ...base(), approver: { user_id: "ai_1", kind: "ai", finance_authorised: true } })).toEqual({ ok: false, reason: "approval_invalid" })
    expect(buildFeeCorrected(ctx(), { ...base(), approver: { user_id: "sys", kind: "system", finance_authorised: true } })).toEqual({ ok: false, reason: "approval_invalid" })
    expect(buildFeeCorrected(ctx(), { ...base(), proposer: { user_id: "sys", kind: "system", finance_authorised: true } })).toEqual({ ok: false, reason: "approval_invalid" })
  })
  it("both people must be finance authorised", () => {
    expect(buildFeeCorrected(ctx(), { ...base(), proposer: { ...fin("usr_prop"), finance_authorised: false } })).toEqual({ ok: false, reason: "not_finance_authorised" })
    expect(buildFeeCorrected(ctx(), { ...base(), approver: { ...fin("usr_appr"), finance_authorised: false } })).toEqual({ ok: false, reason: "not_finance_authorised" })
  })
  it("needs a reason and evidence", () => {
    for (const reason of ["", "   ", "x".repeat(141), undefined, "a\nb"] as any[]) expect(buildFeeCorrected(ctx(), { ...base(), reason })).toEqual({ ok: false, reason: "evidence_required" })
    expect(buildFeeCorrected(ctx(), { ...base(), evidence: undefined as any })).toEqual({ ok: false, reason: "evidence_required" })
  })
  it("a fee is corrected once at most: capped by what is left, exact", () => {
    expect(buildFeeCorrected(ctx(), { ...base(), original: orig({ fee_taken: "0.300" }) })).toEqual({ ok: false, reason: "fee_exceeds_booked" })
    expect(buildFeeCorrected(ctx(), { ...base(), original: orig({ fee_taken: "0.299" }), amount: "0.001" }).ok).toBe(true)
    expect(buildFeeCorrected(ctx(), { ...base(), original: orig({ fee_taken: "0.299" }), amount: "0.002" })).toEqual({ ok: false, reason: "fee_exceeds_booked" })
    expect(buildFeeCorrected(ctx(), { ...base(), original: orig({ booked_fee: null }) })).toEqual({ ok: false, reason: "fee_not_booked" })
  })
  it("precision and currency", () => {
    for (const amount of [0.3, "0.30", "0.3001", "-0.300", "0.000"] as any[]) expect(buildFeeCorrected(ctx(), { ...base(), amount })).toEqual({ ok: false, reason: "invalid_amount" })
    expect(buildFeeCorrected(ctx({ currency: "usd" }), base())).toEqual({ ok: false, reason: "unsupported_currency" })
  })
  it("duplicate decision is the same id; a second decision has its own id", () => {
    const a = buildFeeCorrected(ctx(), base()), b = buildFeeCorrected(ctx(), base()), c = buildFeeCorrected(ctx({ decisionId: "dec_0002" }), base())
    expect(a.ok && b.ok && c.ok && a.event.event_id === b.event.event_id && a.event.event_id !== c.event.event_id).toBe(true)
  })
  it("refuses while payout eligibility is unresolved", () => {
    expect(buildFeeCorrected(ctx(), { ...base(), payout_eligibility: "unresolved" })).toEqual({ ok: false, reason: "payout_eligibility_unresolved" })
    expect(buildFeeCorrected(ctx(), { ...base(), payout_eligibility: "unknown" })).toEqual({ ok: false, reason: "payout_eligibility_unresolved" })
  })
  it("cross-tenant and sandbox separation", () => {
    expect(buildFeeCorrected(ctx(), { ...base(), original: orig({ tenant_id: "ten_B" }) })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildFeeCorrected(ctx(), { ...base(), original: orig({ environment: "sandbox" }) })).toEqual({ ok: false, reason: "original_not_found" })
  })
})

describe("psp_fee.hold_resolved", () => {
  const held = (over: Partial<Held> = {}): Held => ({ event_id: "psp_tap_P1:settled", tenant_id: "ten_A", environment: "production", kind: "payout", date: "2026-12-21", provider: "tap", resolved: false, ...over })
  const rcpt = (id: string, over: Partial<Ref> = {}): Ref => ({ event_id: id, tenant_id: "ten_A", environment: "production", ...over })
  const base = () => ({ held: held(), outcome: "post", reason: "Payout verified against the provider file", evidence: { kind: "settlement_file" as const, id: "stl_2026_12_tap" }, ...people, payout_eligibility: "unknown" as const, fee_already_booked: "0.300", receipt_event_ids: ["pay_pay_01:captured"], referenced: [rcpt("pay_pay_01:captured")] })
  it("posts a held payout: the decision on the payout is not blocked by its own hold", () => {
    const b = buildHoldResolved(ctx(), base())
    expect(b.ok && b.event).toMatchObject({ type: "psp_fee.hold_resolved", held_event_id: "psp_tap_P1:settled", outcome: "post", fee_already_booked: "0.300", receipt_event_ids: ["pay_pay_01:captured"] })
    expect(b.ok && erpContractViolation(b.event)).toBeNull()
  })
  it("nothing was booked is stated, never assumed", () => {
    expect(buildHoldResolved(ctx(), { ...base(), fee_already_booked: "0.000", receipt_event_ids: [], referenced: [] }).ok).toBe(true)
    expect(buildHoldResolved(ctx(), { ...base(), fee_already_booked: undefined })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildHoldResolved(ctx(), { ...base(), receipt_event_ids: undefined })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildHoldResolved(ctx(), { ...base(), receipt_event_ids: [], referenced: [] })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildHoldResolved(ctx(), { ...base(), fee_already_booked: 0.3 as any })).toEqual({ ok: false, reason: "invalid_input" })
  })
  it("dismiss posts nothing and takes no fee fields; fee fields are refused for a held fee", () => {
    const d = buildHoldResolved(ctx(), { ...base(), outcome: "dismiss", fee_already_booked: undefined, receipt_event_ids: undefined, referenced: [] })
    expect(d.ok && "fee_already_booked" in d.event).toBe(false)
    expect(buildHoldResolved(ctx(), { ...base(), outcome: "dismiss" })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildHoldResolved(ctx(), { ...base(), held: held({ kind: "receipt_fee", event_id: "pay_pay_02:captured" }), payout_eligibility: "resolved" })).toEqual({ ok: false, reason: "invalid_input" })
  })
  it("a held fee is posted only when payout eligibility is resolved; a dismissal posts nothing so it is not blocked", () => {
    const fee = { ...base(), held: held({ kind: "receipt_fee", event_id: "pay_pay_02:captured" }), fee_already_booked: undefined, receipt_event_ids: undefined, referenced: [] }
    expect(buildHoldResolved(ctx(), { ...fee, payout_eligibility: "unresolved" })).toEqual({ ok: false, reason: "payout_eligibility_unresolved" })
    expect(buildHoldResolved(ctx(), { ...fee, payout_eligibility: "unknown" })).toEqual({ ok: false, reason: "payout_eligibility_unresolved" })
    expect(buildHoldResolved(ctx(), { ...fee, payout_eligibility: "resolved" }).ok).toBe(true)
    expect(buildHoldResolved(ctx(), { ...fee, outcome: "dismiss", payout_eligibility: "unresolved" }).ok).toBe(true)
  })
  it("one resolution per hold", () => {
    expect(buildHoldResolved(ctx(), { ...base(), held: held({ resolved: true }) })).toEqual({ ok: false, reason: "hold_already_resolved" })
  })
  it("every named receipt and distinct payout must be this tenant's own, in the same environment", () => {
    expect(buildHoldResolved(ctx(), { ...base(), referenced: [rcpt("pay_pay_01:captured", { tenant_id: "ten_B" })] })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildHoldResolved(ctx(), { ...base(), referenced: [] })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildHoldResolved(ctx(), { ...base(), referenced: [rcpt("pay_pay_01:captured", { environment: "sandbox" })] })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildHoldResolved(ctx(), { ...base(), distinct_payout_event_ids: ["psp_tap_P2:settled"], referenced: [rcpt("pay_pay_01:captured"), rcpt("psp_tap_P2:settled", { tenant_id: "ten_B" })] })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildHoldResolved(ctx(), { ...base(), distinct_payout_event_ids: ["psp_tap_P2:settled"], referenced: [rcpt("pay_pay_01:captured"), rcpt("psp_tap_P2:settled")] }).ok).toBe(true)
    expect(buildHoldResolved(ctx(), { ...base(), held: held({ tenant_id: "ten_B" }) })).toEqual({ ok: false, reason: "original_not_found" })
  })
  it("names no event twice, in any letter case, and never the held payout as distinct", () => {
    expect(buildHoldResolved(ctx(), { ...base(), receipt_event_ids: ["pay_pay_01:captured", "PAY_PAY_01:CAPTURED"] })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildHoldResolved(ctx(), { ...base(), distinct_payout_event_ids: ["PSP_TAP_P1:SETTLED"] })).toEqual({ ok: false, reason: "invalid_input" })
  })
  it("two different people, evidence and a reason are required", () => {
    expect(buildHoldResolved(ctx(), { ...base(), approver: fin("USR_PROP") })).toEqual({ ok: false, reason: "self_approval" })
    expect(buildHoldResolved(ctx(), { ...base(), evidence: undefined as any })).toEqual({ ok: false, reason: "evidence_required" })
    expect(buildHoldResolved(ctx(), { ...base(), proposer: { user_id: "ai", kind: "ai", finance_authorised: true } })).toEqual({ ok: false, reason: "ai_proposer_unsupported" })
  })
  it("outcome is post or dismiss; the decision id is its own key", () => {
    expect(buildHoldResolved(ctx(), { ...base(), outcome: "approve" })).toEqual({ ok: false, reason: "invalid_input" })
    const a = buildHoldResolved(ctx(), base()), b = buildHoldResolved(ctx(), base())
    expect(a.ok && b.ok && a.event.event_id === b.event.event_id && a.event.event_id !== "psp_tap_P1:settled").toBe(true)
  })
  it("currency and sandbox", () => {
    expect(buildHoldResolved(ctx({ currency: "usd" }), base())).toEqual({ ok: false, reason: "unsupported_currency" })
    expect(buildHoldResolved(ctx(), { ...base(), held: held({ environment: "sandbox" }) })).toEqual({ ok: false, reason: "original_not_found" })
  })
})

describe("psp_fee.receipts_settled", () => {
  const base = () => ({ provider: "tap", receipts: [orig(), orig({ event_id: "pay_pay_02:captured", booked_fee: "0.250" })], reason: "Paid by the November payout", evidence: { kind: "settlement_file" as const, id: "stl_2026_11_tap" }, ...people, payout_eligibility: "resolved" as const })
  it("builds the exact ERP shape and posts no money", () => {
    const b = buildReceiptsSettled(ctx(), base())
    expect(b.ok && b.event).toMatchObject({ type: "psp_fee.receipts_settled", provider: "tap", receipt_event_ids: ["pay_pay_01:captured", "pay_pay_02:captured"], evidence_reference: "settlement_file:stl_2026_11_tap" })
    expect(b.ok && erpContractViolation(b.event)).toBeNull()
    expect(b.ok && b.core.amount).toBe("0.550")
  })
  it("rejects other providers, a receipt of another provider, duplicates, empty and over 1000", () => {
    expect(buildReceiptsSettled(ctx(), { ...base(), provider: "stripe" })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [orig({ provider: "benefit" })] })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [orig(), orig({ event_id: "PAY_PAY_01:CAPTURED" })] })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [] })).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: Array.from({ length: 1001 }, (_, n) => orig({ event_id: `pay_${n}_01:captured` })) })).toEqual({ ok: false, reason: "invalid_input" })
  })
  it("a receipt with no booked fee holds nothing back; an unrecorded provider counts for every provider", () => {
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [orig({ booked_fee: null })] })).toEqual({ ok: false, reason: "fee_not_booked" })
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [orig({ provider: null })] }).ok).toBe(true)
  })
  it("cross-tenant, sandbox, held payouts, people and precision", () => {
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [orig({ tenant_id: "ten_B" })] })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildReceiptsSettled(ctx(), { ...base(), receipts: [orig({ environment: "sandbox" })] })).toEqual({ ok: false, reason: "original_not_found" })
    expect(buildReceiptsSettled(ctx(), { ...base(), payout_eligibility: "unresolved" })).toEqual({ ok: false, reason: "payout_eligibility_unresolved" })
    expect(buildReceiptsSettled(ctx(), { ...base(), proposer: fin("USR_appr") })).toEqual({ ok: false, reason: "self_approval" })
    expect(buildReceiptsSettled(ctx({ currency: "usd" }), base())).toEqual({ ok: false, reason: "unsupported_currency" })
    // sums stay exact
    const r = buildReceiptsSettled(ctx(), { ...base(), receipts: [orig({ booked_fee: "0.100" }), orig({ event_id: "pay_pay_02:captured", booked_fee: "0.200" })] })
    expect(r.ok && r.core.amount).toBe("0.300")
  })
  it("the decision id is the idempotency key", () => {
    const a = buildReceiptsSettled(ctx(), base()), b = buildReceiptsSettled(ctx(), base())
    expect(a.ok && b.ok && a.event.event_id === b.event.event_id).toBe(true)
  })
})

describe("the contract mirror", () => {
  it("evidence references fit the wire alphabet", () => {
    expect(evidenceReference(ev)).toBe("provider_api:evidence_ref_one")
    expect(evidenceReference({ kind: "provider_api", id: "a b" })).toBeNull()
    expect(evidenceReference(null)).toBeNull()
  })
  it("refuses unknown fields, a number for money, and a self-approved decision", () => {
    const good = { type: "psp_fee.returned", event_id: "pfret_abcdef01", date: "2026-12-28", original_event_id: "pay_pay_01:captured", fee_returned: "0.300", fee_return_reference: "RFD1" }
    expect(pspFeeContractViolation(good)).toBeNull()
    expect(erpContractViolation({ ...good, tenant_id: "ten_A" })).toMatch(/^tenant_id: unknown field/)
    expect(erpContractViolation({ ...good, fee_returned: 0.3 })).toMatch(/^fee_return_invalid/)
    expect(erpContractViolation({ ...good, fee_return_reference: undefined })).toMatch(/^fee_return_unconfirmed/)
    const corr = { type: "psp_fee.corrected", event_id: "pfcor_abcdef01", date: "2026-12-28", original_event_id: "pay_pay_01:captured", amount: "0.300", reason: "r", evidence_reference: "provider_api:x", proposed_by: { user_id: "a", actor_type: "human" }, approved_by: { user_id: "A", actor_type: "human" } }
    expect(erpContractViolation(corr)).toMatch(/^fee_self_approval/)
    expect(erpContractViolation({ ...corr, approved_by: { user_id: "b", actor_type: "ai" } })).toMatch(/^fee_approval_invalid/)
    expect(erpContractViolation({ ...corr, approved_by: { user_id: "b", actor_type: "human" } })).toBeNull()
  })
})

describe("ERP answers without a document", () => {
  it("a dismissal and receipts recorded as settled are acknowledged; any other document-less answer is still a retry", () => {
    expect(classifyResponse(200, { message: { ok: true, document: null, doctype: null, result: { held_event_id: "x", outcome: "dismiss", fee_expensed: "0.000" } } })).toMatchObject({ kind: "applied", document: NO_DOCUMENT })
    expect(classifyResponse(200, { message: { ok: true, document: null, doctype: null, result: { provider: "tap", receipts_settled: 2 } } })).toMatchObject({ kind: "applied", document: NO_DOCUMENT })
    expect(classifyResponse(200, { message: { ok: true, document: null } })).toMatchObject({ kind: "retryable", reason: "missing_document_name" })
    expect(classifyResponse(200, { message: { ok: true, document: null, result: { outcome: "post" } } })).toMatchObject({ kind: "retryable", reason: "missing_document_name" })
  })
  it("a payout or fee ERP holds for a person is acknowledged with its result kept, so Core knows it is undecided", () => {
    expect(classifyResponse(200, { message: { ok: true, document: null, result: { settlement: "held", reason: "fee_ambiguous" } } })).toMatchObject({ kind: "applied", document: NO_DOCUMENT, result: { settlement: "held" } })
    expect(classifyResponse(200, { message: { ok: true, document: null, result: { fee: "held", reason: "fee_maybe_in_payout", unresolved_amount: "0.300" } } })).toMatchObject({ kind: "applied", result: { fee: "held" } })
    expect(classifyResponse(200, { message: { ok: true, document: "ACC-JV-1", result: { settlement: "posted" } } })).toMatchObject({ kind: "applied", result: { settlement: "posted" } })
  })
})
