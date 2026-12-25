import { CAUSES, buildRecoveryReport, causeOf, fromUnits, maskHandle, tenantClassOf, toUnits, type SlimRow } from "../erp/recovery-classify"

const now = new Date("2026-12-23T12:00:00Z")
const row = (o: Partial<SlimRow>): SlimRow => ({ event_id: "pay_x:captured", tenant_id: "ten_1", type: "payment.captured", status: "failed_permanent", attempts: 30, last_error_reason: null, created_at: "2026-12-10T00:00:00Z", built: true, ...o })

describe("accounting recovery classification", () => {
  it("maps reason codes to causes, retryability and who owns the fix", () => {
    const k = (o: Partial<SlimRow>) => causeOf(row(o), now)?.key
    expect(k({ last_error_reason: "retries_exhausted:erp_not_ready_7d" })).toBe("erp_not_ready_exhausted")
    expect(k({ last_error_reason: "retries_exhausted:http_503" })).toBe("transient_exhausted")
    expect(k({ last_error_reason: "retries_exhausted:erp_site_missing" })).toBe("site_missing_exhausted")
    expect(k({ last_error_reason: "http_422:rejected:period_closed" })).toBe("erp_rejected_422")
    expect(k({ last_error_reason: "http_403:business_binding_mismatch" })).toBe("erp_rejected_4xx")
    expect(k({ last_error_reason: "payload_mismatch" })).toBe("payload_mismatch")
    expect(k({ last_error_reason: "business_mismatch" })).toBe("business_mismatch")
    expect(k({ last_error_reason: "not_in_plan" })).toBe("not_eligible")
    expect(k({ last_error_reason: "unsupported_currency", built: false })).toBe("unbuilt_event")
    expect(k({ status: "held", last_error_reason: "erp_not_deployed" })).toBe("held_erp_not_deployed")
    expect(k({ status: "held", last_error_reason: "erp_booking_unconfirmed" })).toBe("held_booking_unconfirmed")
    expect(k({ status: "skipped", last_error_reason: "closed_period" })).toBe("skipped_closed_period")
    expect(k({ status: "skipped", last_error_reason: "pre_ledger" })).toBe("skipped_pre_ledger")
    expect(k({ status: "pending", attempts: 3, last_error_reason: "erp_not_ready" })).toBe("waiting_erp_not_ready")
    expect(k({ status: "pending", attempts: 0, last_error_reason: null, created_at: "2026-12-23T11:59:00Z" })).toBeUndefined()
    expect(k({ status: "applied" })).toBeUndefined()
    expect(k({ acknowledged: true, last_error_reason: "http_422:rejected:x" })).toBe("acknowledged_unrecoverable")
    expect(k({ posted_at_erp: true, last_error_reason: "retries_exhausted:http_503" })).toBe("already_posted_at_erp")
    // Lack of stock is recoverable under the same event id (ERP records nothing on a 422); every other 422 is not.
    expect(k({ last_error_reason: "http_422:rejected:negative_stock" })).toBe("erp_negative_stock")
    expect(k({ last_error_reason: "http_422:rejected" })).toBe("erp_rejected_422")
    // Superseded originals have their own causes, not plain "failed".
    expect(k({ last_error_reason: "http_422:rejected:period_closed", superseded_by: "ref_x:refunded:corr1", replacement_exists: true })).toBe("superseded_by_correction")
    expect(k({ last_error_reason: "http_422:rejected:period_closed", superseded_by: "ref_x:refunded:corr1", replacement_exists: false })).toBe("superseded_replacement_missing")
    expect(CAUSES.superseded_by_correction.retryable || CAUSES.superseded_replacement_missing.retryable).toBe(false)
    const retryable = Object.values(CAUSES).filter((c) => c.retryable).map((c) => c.key).sort()
    expect(retryable).toEqual(["erp_negative_stock", "erp_not_ready_exhausted", "site_missing_exhausted", "transient_exhausted"])
    // Nothing "by design" or owned by an owner decision may be requeued.
    expect(Object.values(CAUSES).filter((c) => c.retryable && c.nature !== "transient" && c.nature !== "defect")).toEqual([])
  })

  it("exact decimal arithmetic per currency, never across currencies", () => {
    expect(toUnits("5.495", "BHD")).toBe(5495n)
    expect(toUnits(5.495, "bhd")).toBe(5495n)
    expect(toUnits("5.4951", "BHD")).toBeNull()
    expect(toUnits("abc", "BHD")).toBeNull()
    expect(fromUnits(10990n, "BHD")).toBe("10.990")
    expect(fromUnits(-5n, "BHD")).toBe("-0.005")
  })

  it("tenant class follows the production filters; labels are masked", () => {
    expect(tenantClassOf({ id: "1", handle: "qa-shop", settings: {} })).toBe("synthetic_qa")
    expect(tenantClassOf({ id: "1", handle: "x", settings: { test_business: true } })).toBe("synthetic_qa")
    expect(tenantClassOf({ id: "1", handle: "x", settings: JSON.stringify({ demo_data: true }) })).toBe("demo")
    expect(tenantClassOf({ id: "1", handle: "acme", settings: { demo_data: false } })).toBe("real")
    expect(maskHandle({ id: "1", handle: "acme-store" })).toBe("ac***")
    expect(maskHandle({ id: "1", handle: "qa-shop" })).toBe("qa-shop")
  })

  it("builds the breakdown", () => {
    const rep = buildRecoveryReport({
      now, scope: { kind: "platform" },
      tenants: [{ id: "ten_1", handle: "acme", settings: { demo_data: false } }, { id: "ten_2", handle: "qa-shop", settings: {} }],
      rows: [
        row({ event_id: "a", amount: "1.250", last_error_reason: "retries_exhausted:http_503" }),
        row({ event_id: "b", amount: 2.5, last_error_reason: "retries_exhausted:http_503" }),
        row({ event_id: "c", tenant_id: "ten_2", amount: "9.000", currency: "USD", last_error_reason: "http_422:rejected:x" }),
        row({ event_id: "d", tenant_id: "ten_2", status: "held", last_error_reason: "erp_not_deployed", amount: null }),
        row({ event_id: "e", status: "applied" }),
      ],
    })
    expect(rep.totals.failed_or_waiting).toBe(4)
    expect(rep.by_class.real).toMatchObject({ count: 2, amounts: { BHD: "3.750" } })
    expect(rep.by_class.synthetic_qa).toMatchObject({ count: 2, amounts: { USD: "9.00" }, amount_unavailable: 1 })
    expect(rep.by_cause.transient_exhausted).toMatchObject({ count: 2, tenants: 1, by_class: { real: 2 } })
    expect(rep.by_tenant[0].label).toMatch(/\*\*\*$|^qa-/)
    expect(JSON.stringify(rep)).not.toContain("acme")
  })
})
