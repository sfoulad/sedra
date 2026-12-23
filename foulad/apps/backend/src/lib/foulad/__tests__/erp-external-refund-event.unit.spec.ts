import { buildRefundedEvent, erpContractViolation } from "../erp/events"
import { STANDALONE_REFUND_ENV, creditWithinInvoice, invoiceBasisTotal, invoiceMatchesOrder, refundTaxLines, returnedValue, standaloneRefundEnabled } from "../erp/external-refund-event"
import { RELEASABLE_HOLDS, isReleasableHold } from "../erp/outbox"

const info = { provider: "benefit", provider_refund_reference: "BNF-RF-1001", confirmed_at: "2026-12-20T09:00:00.000Z", confirmation_source: "person_confirmed" as const }
// Net 10.000 + 10% = 11.000 (widget), net 5.000 + 10% = 5.500 (gadget), delivery net 1.000 + 10% = 1.100: invoice total 17.600 BHD.
const order = () => ({
  id: "order_01ABC",
  items: [
    { id: "i1", quantity: 2, variant_sku: "SYN-WIDGET", subtotal: 10, discount_subtotal: 0, tax_total: 1, tax_lines: [{ rate: 10 }] },
    { id: "i2", quantity: 1, variant_sku: "SYN-GADGET", subtotal: 5, discount_subtotal: 0, tax_total: 0.5, tax_lines: [{ rate: 10 }] },
  ],
  shipping_methods: [{ amount: 1, subtotal: 1, discount_subtotal: 0, tax_total: 0.1, tax_lines: [{ rate: 10 }] }],
})
const sum = (l: any[]) => l.reduce((s, x) => s + Math.round(Number(x.taxable_amount) * 1000) + Math.round(Number(x.tax_amount) * 1000), 0)

describe("payment.refunded for refunds recorded outside Sedra", () => {
  it("is unchanged without the external option (gateway and offline refunds)", () => {
    const r = buildRefundedEvent({ id: "refund_1", amount: "4", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", {}) as any
    expect(Object.keys(r.event).sort()).toEqual(["amount", "date", "event_id", "order_id", "type"])
  })

  it("carries invoice_ref, tax_lines and external_refund, passes Core's contract mirror, and keeps the deterministic id", () => {
    const r = buildRefundedEvent({ id: "refund_1", amount: "17.600", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: order(), info } }) as any
    expect(r.ok).toBe(true)
    expect(r.event).toMatchObject({ event_id: "ref_refund_1:refunded", invoice_ref: "ord_order_01ABC:invoiced", amount: 17.6, external_refund: info })
    expect(r.event.tax_lines).toEqual([
      { sku: "SYN-WIDGET", rate: "10.00", taxable_amount: "10.000", tax_amount: "1.000" },
      { sku: "SYN-GADGET", rate: "10.00", taxable_amount: "5.000", tax_amount: "0.500" },
      { sku: "SEDRA-DELIVERY", rate: "10.00", taxable_amount: "1.000", tax_amount: "0.100" },
    ])
    expect(erpContractViolation(r.event)).toBeNull()
  })

  it("splits a partial refund proportionally with exact decimal strings that add up to the refund", () => {
    const r = refundTaxLines(order(), "4.400", "SEDRA-DELIVERY") as any // a quarter of 17.600
    expect(r.tax_lines).toEqual([
      { sku: "SYN-WIDGET", rate: "10.00", taxable_amount: "2.500", tax_amount: "0.250" },
      { sku: "SYN-GADGET", rate: "10.00", taxable_amount: "1.250", tax_amount: "0.125" },
      { sku: "SEDRA-DELIVERY", rate: "10.00", taxable_amount: "0.250", tax_amount: "0.025" },
    ])
    expect(sum(r.tax_lines)).toBe(4400)
  })

  it("puts the rounding difference of an uneven BHD 3-decimal split on the largest line, never losing a fil", () => {
    for (const amount of ["1.000", "0.001", "5.555", "7.777", "13.337", "17.599"]) {
      const r = refundTaxLines(order(), amount, "SEDRA-DELIVERY") as any
      expect(r.ok).toBe(true)
      expect(sum(r.tax_lines)).toBe(Math.round(Number(amount) * 1000))
      for (const l of r.tax_lines) {
        expect(l.taxable_amount).toMatch(/^\d+\.\d{3}$/)
        expect(l.tax_amount).toMatch(/^\d+\.\d{3}$/)
      }
    }
  })

  it("emits an explicit empty list when the order has no tax data, and refuses a refund above the invoice", () => {
    const none = { id: "o", items: [{ id: "i", quantity: 1, variant_sku: "A", subtotal: 5, discount_subtotal: 0, tax_total: 0 }], shipping_methods: [] }
    expect((refundTaxLines(none, "2.000", "SEDRA-DELIVERY") as any).tax_lines).toEqual([])
    const ev = buildRefundedEvent({ id: "refund_2", amount: "2", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: none, info } }) as any
    expect(ev.event.tax_lines).toEqual([])
    expect(erpContractViolation(ev.event)).toBeNull()
    expect(refundTaxLines(order(), "17.601", "SEDRA-DELIVERY")).toEqual({ ok: false, reason: "invalid_amount" })
    expect(buildRefundedEvent({ id: "refund_3", amount: "20", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: order(), info } })).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("derives the rate when Medusa tax lines are not loaded, and honours discounts", () => {
    const o = { id: "o", items: [{ id: "i", quantity: 1, variant_sku: "A", subtotal: 10, discount_subtotal: 2, tax_total: 0.8 }], shipping_methods: [] }
    expect((refundTaxLines(o, "8.800", "SEDRA-DELIVERY") as any).tax_lines).toEqual([{ sku: "A", rate: "10.00", taxable_amount: "8.000", tax_amount: "0.800" }])
  })

  it("the mirror refuses partial or malformed enrichment", () => {
    const ev: any = (buildRefundedEvent({ id: "refund_1", amount: "4.4", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: order(), info } }) as any).event
    expect(erpContractViolation({ ...ev, invoice_ref: undefined })).toMatch(/come together/)
    expect(erpContractViolation({ ...ev, tax_lines: [{ ...ev.tax_lines[0], tax_amount: 0.25 }] })).toMatch(/tax_amount/)
    expect(erpContractViolation({ ...ev, external_refund: { ...info, confirmation_source: "guess" } })).toMatch(/confirmation_source/)
    expect(erpContractViolation({ ...ev, external_refund: { ...info, provider: "stripe" } })).toMatch(/provider/)
  })
})

describe("payment.refunded for a standalone offline or gateway refund (owner decision, contracts issue 39)", () => {
  const build = (amount: string, standalone: any = { order: order() }, id = "refund_9") =>
    buildRefundedEvent({ id, amount, created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { standalone }) as any

  it("carries invoice_ref and exact tax_lines but no external_refund, with the deterministic id, and passes the mirror", () => {
    const r = build("4.400")
    expect(r.ok).toBe(true)
    expect(Object.keys(r.event).sort()).toEqual(["amount", "date", "event_id", "invoice_ref", "order_id", "tax_lines", "type"])
    expect(r.event).toMatchObject({ type: "payment.refunded", event_id: "ref_refund_9:refunded", invoice_ref: "ord_order_01ABC:invoiced", amount: 4.4 })
    expect(r.event.tax_lines.map((l: any) => l.sku)).toEqual(["SYN-WIDGET", "SYN-GADGET", "SEDRA-DELIVERY"])
    expect(sum(r.event.tax_lines)).toBe(4400)
    for (const l of r.event.tax_lines) for (const k of ["taxable_amount", "tax_amount"]) expect(l[k]).toMatch(/^\d+\.\d{3}$/)
    expect(erpContractViolation(r.event)).toBeNull()
  })

  it("is the same split as the external refund, so only external_refund differs", () => {
    const ext = (buildRefundedEvent({ id: "refund_9", amount: "4.400", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: order(), info } }) as any).event
    const { external_refund, ...rest } = ext
    expect(build("4.400").event).toEqual(rest)
  })

  it("refuses an amount above the invoice and cumulative standalone refunds above it", () => {
    expect(build("17.601")).toEqual({ ok: false, reason: "invalid_amount" })
    expect(build("10.000", { order: order(), priorRefunded: "7.600" }).ok).toBe(true)
    expect(build("10.001", { order: order(), priorRefunded: "7.600" })).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("sends an explicit empty list for an order with no tax data, and refuses non-BHD", () => {
    const none = { id: "o", items: [{ id: "i", quantity: 1, variant_sku: "A", subtotal: 5, discount_subtotal: 0, tax_total: 0 }], shipping_methods: [] }
    expect(build("2.000", { order: none }).event.tax_lines).toEqual([])
    expect(buildRefundedEvent({ id: "r", amount: "2", created_at: "2026-12-06T09:00:00Z" }, "o", "usd", { standalone: { order: none } })).toEqual({ ok: false, reason: "unsupported_currency" })
  })

  it("the mirror still refuses external_refund alone and a lone invoice_ref", () => {
    const ev = build("4.400").event
    expect(erpContractViolation({ ...ev, tax_lines: undefined })).toMatch(/come together/)
    expect(erpContractViolation({ ...ev, invoice_ref: undefined, external_refund: info })).toMatch(/come together/)
    expect(erpContractViolation({ ...ev, external_refund: { ...info, provider: "cash" } })).toMatch(/provider/)
  })

  it("a refund that follows a return or cancellation stays the five base fields", () => {
    const r = buildRefundedEvent({ id: "refund_1", amount: "4", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", {}) as any
    expect(Object.keys(r.event).sort()).toEqual(["amount", "date", "event_id", "order_id", "type"])
  })
})


describe("a return or cancellation after a standalone refund never credits the invoice twice", () => {
  // The order() invoice: widget 11.000 (2 pcs), gadget 5.500, delivery 1.100 = 17.600.
  const check = (c: any) => creditWithinInvoice(order(), "SEDRA-DELIVERY", { standaloneRefunded: "0.000", earlierReturns: [], thisReturn: null, ...c })
  it("values returned lines at the invoice's own prices and never above the ordered quantity", () => {
    expect(returnedValue(order(), [{ sku: "SYN-WIDGET", qty: 1 }], "SEDRA-DELIVERY")).toBe("5.500")
    expect(returnedValue(order(), [{ sku: "SYN-WIDGET", qty: 9 }], "SEDRA-DELIVERY")).toBe("11.000")
    expect(returnedValue(order(), [{ sku: "NOPE", qty: 1 }], "SEDRA-DELIVERY")).toBe("0.000")
  })
  it("a return is allowed while refunds + returns stay within the invoice", () => {
    expect(check({ standaloneRefunded: "5.000", thisReturn: [{ sku: "SYN-WIDGET", qty: 1 }] }).ok).toBe(true)
  })
  it("a return after a refund that already credited those lines is held", () => {
    expect(check({ standaloneRefunded: "17.600", thisReturn: [{ sku: "SYN-GADGET", qty: 1 }] }).ok).toBe(false)
    expect(check({ standaloneRefunded: "12.200", thisReturn: [{ sku: "SYN-GADGET", qty: 1 }] }).ok).toBe(false) // 12.200 + 5.500 > 17.600
    expect(check({ standaloneRefunded: "12.100", thisReturn: [{ sku: "SYN-GADGET", qty: 1 }] }).ok).toBe(true)
  })
  it("earlier returns count, and a cancellation credits only what is left", () => {
    expect(check({ earlierReturns: [[{ sku: "SYN-WIDGET", qty: 2 }]], thisReturn: [{ sku: "SYN-WIDGET", qty: 1 }] }).ok).toBe(true) // 11.000 + 5.500 within 17.600
    expect(check({ earlierReturns: [[{ sku: "SYN-WIDGET", qty: 2 }]] })).toMatchObject({ ok: true, credited: "17.600" })
    expect(check({ standaloneRefunded: "0.001" }).ok).toBe(false) // cancellation of an order already partly refunded
    expect(check({}).ok).toBe(true)
  })
})

describe("standalone refund gate and invoice match (SYNTHETIC data)", () => {
  it("the standalone gate is fail-closed: OFF unless explicitly on, with its own flag", () => {
    expect(STANDALONE_REFUND_ENV).toBe("SEDRA_ERP_STANDALONE_REFUND")
    for (const v of [undefined, "", "0", "false", "off", "no", "maybe"]) expect(standaloneRefundEnabled({ [STANDALONE_REFUND_ENV]: v } as any)).toBe(false)
    expect(standaloneRefundEnabled({} as any)).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(standaloneRefundEnabled({ [STANDALONE_REFUND_ENV]: v } as any)).toBe(true)
    // No other flag turns it on.
    expect(standaloneRefundEnabled({ SEDRA_ERP_EXPENSE_EMITTER: "1", SEDRA_ERP_INVENTORY_EMITTER: "1", SEDRA_ERP_REAL_MERCHANT_ACTIVATION: "1" } as any)).toBe(false)
  })

  it("only a not-deployed hold is releasable; closed-period, amended and unverified holds are not", () => {
    expect(RELEASABLE_HOLDS).toEqual(["erp_not_deployed"])
    expect(isReleasableHold({ status: "held", last_error_reason: "erp_not_deployed" })).toBe(true)
    // The older automatic path (outbox.releaseHeld, run when an emitter re-enqueues the same id) can never release an amount-aware cancellation: only approved release (accounting.release_held) may.
    for (const r of ["invoice_amended", "invoice_unverified", "closed_period", "wire_unconfirmed", "erp_amount_cancel_unconfirmed", "erp_booking_unconfirmed"]) expect(isReleasableHold({ status: "held", last_error_reason: r })).toBe(false)
    expect(isReleasableHold({ status: "pending", last_error_reason: "erp_not_deployed" })).toBe(false)
    expect(isReleasableHold({ status: "sent", last_error_reason: "erp_not_deployed" })).toBe(false)
  })

  it("an order amended after invoicing no longer matches the posted invoice; an untouched one does; an unknown posted total cannot be verified", () => {
    const posted = invoiceBasisTotal(order(), "SEDRA-DELIVERY")
    expect(posted).toBe("17.600")
    expect(invoiceMatchesOrder(order(), "SEDRA-DELIVERY", 17.6)).toBe(true)
    expect(invoiceMatchesOrder(order(), "SEDRA-DELIVERY", "17.600")).toBe(true)
    const amended = { ...order(), items: [{ id: "i1", quantity: 1, variant_sku: "SYN-WIDGET", subtotal: 5, discount_subtotal: 0, tax_total: 0.5, tax_lines: [{ rate: 10 }] }, order().items[1]] }
    expect(invoiceMatchesOrder(amended, "SEDRA-DELIVERY", 17.6)).toBe(false)
    expect(invoiceMatchesOrder(order(), "SEDRA-DELIVERY", undefined)).toBeNull()
    expect(invoiceMatchesOrder(order(), "SEDRA-DELIVERY", null)).toBeNull()
  })

  it("the cumulative cap spans earlier refunds of any payment: the last fil of the invoice is allowed, one more is refused", () => {
    expect(refundTaxLines(order(), "5.000", "SEDRA-DELIVERY", "12.600").ok).toBe(true)
    expect(refundTaxLines(order(), "5.001", "SEDRA-DELIVERY", "12.600")).toEqual({ ok: false, reason: "invalid_amount" })
    const ext = buildRefundedEvent({ id: "refund_x", amount: "5.001", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: order(), info, priorRefunded: "12.600" } }) as any
    expect(ext).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("one refund id is one event id: the same refund built twice, standalone or external, has the same id (no second credit note)", () => {
    const a = (buildRefundedEvent({ id: "refund_7", amount: "2.000", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { standalone: { order: order() } }) as any).event
    const b = (buildRefundedEvent({ id: "refund_7", amount: "2.000", created_at: "2026-12-07T09:00:00Z" }, "order_01ABC", "bhd", { external: { order: order(), info } }) as any).event
    expect(a.event_id).toBe("ref_refund_7:refunded")
    expect(b.event_id).toBe(a.event_id)
  })
})
