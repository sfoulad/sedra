import { classifyResponse, isRegistrationHoldReason, registrationHoldCodeOf } from "../erp/client"
import { ERP_HOLD_BACKOFF_BASE_MS, ERP_HOLD_BACKOFF_MAX_MS, holdBackoffMs } from "../erp/outbox"
import { erpContractViolation } from "../erp/events"
import { registrationEventsOf, taxPointBasisViolation, registrationContractViolation } from "../erp/registration-event"

describe("ERP registration hold classification", () => {
  it.each(["tax_registration_unknown", "tax_registration_required"])("503 %s is a retryable hold, never permanent", (code) => {
    const o = classifyResponse(503, { message: { error: "hold", code } })
    expect(o.kind).toBe("retryable")
    expect(isRegistrationHoldReason((o as any).reason)).toBe(true)
    expect(registrationHoldCodeOf((o as any).reason)).toBe(code)
  })
  it("the 422 refusal of the same codes (older ERP) stays permanent: it is not a hold", () => {
    expect(classifyResponse(422, { error: "rejected", code: "tax_registration_unknown" }).kind).toBe("permanent")
  })
  it("migration_not_ready and unknown 503 codes keep their own handling", () => {
    expect((classifyResponse(503, { code: "migration_not_ready" }) as any).reason).toBe("erp_not_ready")
    expect(isRegistrationHoldReason((classifyResponse(503, { code: "something_else" }) as any).reason)).toBe(false)
    expect(isRegistrationHoldReason((classifyResponse(503, { code: { x: 1 } }) as any).reason)).toBe(false)
  })
})

describe("hold backoff", () => {
  it("is never below the base interval, grows, and is capped", () => {
    for (const r of [0, 0.5, 1]) for (let n = 0; n < 40; n++) {
      const v = holdBackoffMs(n, () => r)
      expect(v).toBeGreaterThanOrEqual(ERP_HOLD_BACKOFF_BASE_MS)
      expect(v).toBeLessThanOrEqual(ERP_HOLD_BACKOFF_MAX_MS)
    }
    expect(holdBackoffMs(3, () => 0.5)).toBeGreaterThan(holdBackoffMs(1, () => 0.5))
    expect(holdBackoffMs(30, () => 0.5)).toBe(ERP_HOLD_BACKOFF_MAX_MS)
  })
})

describe("tax.registration_upserted contract", () => {
  const hist = [
    { jurisdiction: "BH", registered: false, number: null, effective_from: "2026-01-01", effective_to: "2026-05-31" },
    { jurisdiction: "BH", registered: true, number: "200000000000003", effective_from: "2026-06-01", effective_to: null },
    { jurisdiction: "BH", registered: true, number: "200000000000003", effective_from: "2026-06-15", effective_to: null },
  ]
  it("builds dated records with period-scoped ids and per-period versions; a correction raises the version of the same period", () => {
    const evs = registrationEventsOf("tenant_1", hist)
    expect(evs.every((e) => e.ok)).toBe(true)
    const [a, b, c] = evs.map((e) => (e as any).event)
    expect(a).toMatchObject({ status: "not_registered", registration_number: null, version: 1 })
    expect(b.registration_id).not.toBe(a.registration_id)
    expect(c.registration_id).toBe(b.registration_id)
    expect([b.version, c.version]).toEqual([1, 2])
    expect(erpContractViolation(a)).toBeNull()
    expect(erpContractViolation(c)).toBeNull()
    expect(registrationEventsOf("tenant_1", hist)).toEqual(evs)
  })
  it("an entry without a start date is never guessed: it is not built", () => {
    expect(registrationEventsOf("t", [{ jurisdiction: "BH", registered: true, number: "200000000000003", effective_from: null, effective_to: null }])[0]).toEqual({ ok: false, reason: "registration_start_missing" })
  })
  it("refuses malformed records", () => {
    const base = (registrationEventsOf("t", hist)[1] as any).event
    expect(registrationContractViolation({ ...base, registration_number: null })).toMatch(/registration_number/)
    expect(registrationContractViolation({ ...base, effective_to: "2026-01-01" })).toMatch(/effective_to/)
    expect(registrationContractViolation({ ...base, event_id: "other:v9" })).toMatch(/event_id/)
    expect(erpContractViolation({ ...base, extra: 1 })).toMatch(/unknown field/)
  })
})

describe("tax point basis", () => {
  it("only invoice and supply are usable; advance_payment is reserved and refused", () => {
    expect(taxPointBasisViolation("invoice")).toBeNull()
    expect(taxPointBasisViolation("supply")).toBeNull()
    expect(taxPointBasisViolation(undefined)).toBeNull()
    expect(taxPointBasisViolation("advance_payment")).toMatch(/reserved/)
    expect(taxPointBasisViolation("payment")).toMatch(/invoice or supply/)
  })
})
