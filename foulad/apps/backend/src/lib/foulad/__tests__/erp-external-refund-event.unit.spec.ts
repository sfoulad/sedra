import { buildRefundedEvent, erpContractViolation } from "../erp/events"
import { STANDALONE_REFUND_ENV, creditWithinInvoice, returnedValue, standaloneRefundEnabled } from "../erp/external-refund-event"
import { RELEASABLE_HOLDS, isReleasableHold } from "../erp/outbox"
import { REFUND_HOLD_REASONS, invoiceBasis, refundSplit } from "../erp/refund-basis"
import { RELEASE_CATALOGUE } from "../erp/release-allowlist"
import { basisInputOf } from "./erp-mixed-tax-helpers"

const info = { provider: "benefit", provider_refund_reference: "BNF-RF-1001", confirmed_at: "2026-12-20T09:00:00.000Z", confirmation_source: "person_confirmed" as const }
// Net 10.000 + 10% = 11.000 (widget), net 5.000 + 10% = 5.500 (gadget), delivery net 1.000 + 10% = 1.100: invoice total 17.600 BHD.
const order = () => ({
  id: "order_01ABC", currency_code: "bhd", created_at: "2026-12-06T09:00:00Z", total: 17.6,
  items: [
    { id: "i1", quantity: 2, variant_sku: "SYN-WIDGET", subtotal: 10, discount_subtotal: 0, tax_total: 1, tax_lines: [{ rate: 10 }] },
    { id: "i2", quantity: 1, variant_sku: "SYN-GADGET", subtotal: 5, discount_subtotal: 0, tax_total: 0.5, tax_lines: [{ rate: 10 }] },
  ],
  shipping_methods: [{ amount: 1, subtotal: 1, discount_subtotal: 0, tax_total: 0.1, tax_lines: [{ rate: 10 }] }],
})
const bi = (credits: any = {}, o: any = order(), lineTaxClass = false) => basisInputOf(o, { credits, lineTaxClass })!
const sum = (l: any[]) => l.reduce((s, x) => s + Math.round(Number(x.taxable_amount) * 1000) + Math.round(Number(x.tax_amount) * 1000), 0)
const split = (amount: string, credits: any = {}, o: any = order(), lineTaxClass = false) => {
  const input = bi(credits, o, lineTaxClass)
  const b = invoiceBasis(input.invoice, input.live)
  return b.ok ? refundSplit(b, input.credits, Math.round(Number(amount) * 1000)) : b
}

describe("payment.refunded for refunds recorded outside Sedra", () => {
  it("is unchanged without the external option (gateway and offline refunds)", () => {
    const r = buildRefundedEvent({ id: "refund_1", amount: "4", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", {}) as any
    expect(Object.keys(r.event).sort()).toEqual(["amount", "date", "event_id", "order_id", "type"])
  })

  it("carries invoice_ref, tax_lines and external_refund, passes Core's contract mirror, and keeps the deterministic id", () => {
    const r = buildRefundedEvent({ id: "refund_1", amount: "17.600", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi(), info } }) as any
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
    const r = split("4.400") as any // a quarter of 17.600
    expect(r.tax_lines).toEqual([
      { sku: "SYN-WIDGET", rate: "10.00", taxable_amount: "2.500", tax_amount: "0.250" },
      { sku: "SYN-GADGET", rate: "10.00", taxable_amount: "1.250", tax_amount: "0.125" },
      { sku: "SEDRA-DELIVERY", rate: "10.00", taxable_amount: "0.250", tax_amount: "0.025" },
    ])
    expect(sum(r.tax_lines)).toBe(4400)
  })

  it("resolves the rounding of an uneven BHD 3-decimal split deterministically and never loses a fil", () => {
    for (const amount of ["1.000", "0.001", "5.555", "7.777", "13.337", "17.599"]) {
      const r = split(amount) as any
      expect(r.ok).toBe(true)
      expect(sum(r.tax_lines)).toBe(Math.round(Number(amount) * 1000))
      expect(split(amount)).toEqual(r)   // deterministic
      for (const l of r.tax_lines) {
        expect(l.taxable_amount).toMatch(/^\d+\.\d{3}$/)
        expect(l.tax_amount).toMatch(/^\d+\.\d{3}$/)
      }
    }
  })

  it("emits an explicit empty list when the invoice recorded no tax data, and holds a refund above the invoice", () => {
    const none = { id: "o", currency_code: "bhd", created_at: "2026-12-06T09:00:00Z", total: 5, items: [{ id: "i", quantity: 1, variant_sku: "A", subtotal: 5, discount_subtotal: 0, tax_total: 0 }], shipping_methods: [] }
    const ev = buildRefundedEvent({ id: "refund_2", amount: "2", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi({}, none), info } }) as any
    expect(ev.event.tax_lines).toEqual([])
    expect(erpContractViolation(ev.event)).toBeNull()
    expect(split("17.601")).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
    expect(buildRefundedEvent({ id: "refund_3", amount: "20", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi(), info } })).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
  })

  it("never invents a rate: tax with no persisted rate holds the refund; a discount is part of the recorded net", () => {
    const noRate = { id: "o", currency_code: "bhd", created_at: "2026-12-06T09:00:00Z", total: 8.8, items: [{ id: "i", quantity: 1, variant_sku: "A", subtotal: 10, discount_subtotal: 2, tax_total: 0.8 }], shipping_methods: [] }
    expect(split("8.800", {}, noRate)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    const withRate = { ...noRate, items: [{ ...noRate.items[0], tax_lines: [{ rate: 10 }] }] }
    expect((split("8.800", {}, withRate) as any).tax_lines).toEqual([{ sku: "A", rate: "10.00", taxable_amount: "8.000", tax_amount: "0.800" }])
  })

  it("the mirror refuses partial or malformed enrichment", () => {
    const ev: any = (buildRefundedEvent({ id: "refund_1", amount: "4.4", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi(), info } }) as any).event
    expect(erpContractViolation({ ...ev, invoice_ref: undefined })).toMatch(/come together/)
    expect(erpContractViolation({ ...ev, tax_lines: [{ ...ev.tax_lines[0], tax_amount: 0.25 }] })).toMatch(/tax_amount/)
    expect(erpContractViolation({ ...ev, external_refund: { ...info, confirmation_source: "guess" } })).toMatch(/confirmation_source/)
    expect(erpContractViolation({ ...ev, external_refund: { ...info, provider: "stripe" } })).toMatch(/provider/)
  })
})

describe("payment.refunded for a standalone offline or gateway refund (owner decision, contracts issue 39)", () => {
  const build = (amount: string, credits: any = {}, id = "refund_9") =>
    buildRefundedEvent({ id, amount, created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { standalone: { basis: bi(credits) } }) as any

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
    const ext = (buildRefundedEvent({ id: "refund_9", amount: "4.400", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi(), info } }) as any).event
    const { external_refund, ...rest } = ext
    expect(build("4.400").event).toEqual(rest)
  })

  it("holds an amount above the invoice and cumulative refunds above it (earlier refunds are deducted line by line)", () => {
    expect(build("17.601")).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
    const prior = (build("7.600") as any).event.tax_lines.map((l: any) => ({ sku: l.sku, rate: l.rate, net: Math.round(Number(l.taxable_amount) * 1000), tax: Math.round(Number(l.tax_amount) * 1000) }))
    expect(build("10.000", { priors: prior }).ok).toBe(true)
    expect(build("10.001", { priors: prior })).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
  })

  it("sends an explicit empty list for an invoice with no tax data, and refuses non-BHD", () => {
    const none = { id: "o", currency_code: "bhd", created_at: "2026-12-06T09:00:00Z", total: 5, items: [{ id: "i", quantity: 1, variant_sku: "A", subtotal: 5, discount_subtotal: 0, tax_total: 0 }], shipping_methods: [] }
    expect((buildRefundedEvent({ id: "r", amount: "2", created_at: "2026-12-06T09:00:00Z" }, "o", "bhd", { standalone: { basis: bi({}, none) } }) as any).event.tax_lines).toEqual([])
    expect(buildRefundedEvent({ id: "r", amount: "2", created_at: "2026-12-06T09:00:00Z" }, "o", "usd", { standalone: { basis: bi({}, none) } })).toEqual({ ok: false, reason: "unsupported_currency" })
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

describe("standalone refund gate and holds (SYNTHETIC data)", () => {
  it("the standalone gate is fail-closed: OFF unless explicitly on, with its own flag", () => {
    expect(STANDALONE_REFUND_ENV).toBe("SEDRA_ERP_STANDALONE_REFUND")
    for (const v of [undefined, "", "0", "false", "off", "no", "maybe"]) expect(standaloneRefundEnabled({ [STANDALONE_REFUND_ENV]: v } as any)).toBe(false)
    expect(standaloneRefundEnabled({} as any)).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(standaloneRefundEnabled({ [STANDALONE_REFUND_ENV]: v } as any)).toBe(true)
    // No other flag turns it on.
    expect(standaloneRefundEnabled({ SEDRA_ERP_EXPENSE_EMITTER: "1", SEDRA_ERP_INVENTORY_EMITTER: "1", SEDRA_ERP_REAL_MERCHANT_ACTIVATION: "1" } as any)).toBe(false)
  })

  it("only a not-deployed hold is releasable; closed-period, amended, unverified and every refund-basis hold are not (never auto-released)", () => {
    expect(RELEASABLE_HOLDS).toEqual(["erp_not_deployed"])
    expect(isReleasableHold({ status: "held", last_error_reason: "erp_not_deployed" })).toBe(true)
    for (const r of ["invoice_amended", "invoice_unverified", "closed_period", "wire_unconfirmed", ...REFUND_HOLD_REASONS]) expect(isReleasableHold({ status: "held", last_error_reason: r })).toBe(false)
    for (const r of REFUND_HOLD_REASONS) for (const types of Object.values(RELEASE_CATALOGUE)) expect(types).not.toContain(r)
    expect(Object.keys(RELEASE_CATALOGUE).filter((k) => (REFUND_HOLD_REASONS as readonly string[]).includes(k))).toEqual([])
    // The older automatic path (outbox.releaseHeld, run when an emitter re-enqueues the same id) can never release an amount-aware cancellation: only approved release (accounting.release_held) may.
    for (const r of ["invoice_amended", "invoice_unverified", "closed_period", "wire_unconfirmed", "erp_amount_cancel_unconfirmed", "erp_booking_unconfirmed"]) expect(isReleasableHold({ status: "held", last_error_reason: r })).toBe(false)
    expect(isReleasableHold({ status: "pending", last_error_reason: "erp_not_deployed" })).toBe(false)
    expect(isReleasableHold({ status: "sent", last_error_reason: "erp_not_deployed" })).toBe(false)
  })

  it("an order amended after invoicing no longer matches the recorded invoice and is held as invoice_amended; an untouched one does; an unrecorded invoice is held", () => {
    const input = bi()
    const amended = { ...order(), items: [{ ...order().items[0], quantity: 1, subtotal: 5, tax_total: 0.5 }, order().items[1]] }
    const b = invoiceBasis(input.invoice, { ...input.live!, bySku: new Map([...input.live!.bySku]) })
    expect(b.ok).toBe(true)
    const live = basisInputOf(amended)!.live!
    expect(invoiceBasis(input.invoice, live)).toMatchObject({ ok: false, reason: "invoice_amended" })
    expect(invoiceBasis(null)).toMatchObject({ ok: false, reason: "held_refund_basis_unrecorded" })
    expect(invoiceBasis({ lines: input.invoice!.lines })).toMatchObject({ ok: false, reason: "held_refund_basis_unrecorded" })
  })

  it("the cumulative cap spans earlier refunds of any payment: the last fil of the invoice is allowed, one more is held", () => {
    const priors = [{ sku: "SYN-WIDGET", rate: "10.00", net: 10000, tax: 1000 }, { sku: "SYN-GADGET", rate: "10.00", net: 1600, tax: 0 }]   // 12.600 already credited
    expect(split("5.000", { priors })).toMatchObject({ ok: true })
    expect(split("5.001", { priors })).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
    // an earlier refund that is itself held, or credited a line the invoice does not carry, is not guessed around
    expect(split("1.000", { priorUnsplit: true })).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    expect(split("1.000", { priors: [{ sku: "NOPE", rate: "10.00", net: 1, tax: 0 }] })).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    expect(split("1.000", { cancelled: true })).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
  })

  it("a return deducts its value from the lines of its sku, so an external refund after it cannot credit the invoice twice", () => {
    expect(split("12.100", { returns: [[{ sku: "SYN-WIDGET", qty: 1 }]] })).toMatchObject({ ok: true })   // 17.600 - 5.500
    expect(split("12.101", { returns: [[{ sku: "SYN-WIDGET", qty: 1 }]] })).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
  })

  it("one refund id is one event id: the same refund built twice, standalone or external, has the same id (no second credit note)", () => {
    const a = (buildRefundedEvent({ id: "refund_7", amount: "2.000", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { standalone: { basis: bi() } }) as any).event
    const b = (buildRefundedEvent({ id: "refund_7", amount: "2.000", created_at: "2026-12-07T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi(), info } }) as any).event
    expect(a.event_id).toBe("ref_refund_7:refunded")
    expect(b.event_id).toBe(a.event_id)
  })

  describe("untaxed invoice and external refunds after a return or cancellation", () => {
    const untaxed = () => ({
      id: "order_01UNT", currency_code: "bhd", created_at: "2026-12-06T09:00:00Z", total: 10,
      items: [{ id: "i1", quantity: 1, variant_sku: "SYN-PLAIN", subtotal: 10, discount_subtotal: 0, tax_total: 0, tax_lines: [] }],
      shipping_methods: [],
    })
    it("cumulative refunds of an invoice with no tax data are counted by amount: the second refund is built, the one over the cap is held", () => {
      const o = untaxed()
      expect((split("4.000", {}, o) as any)).toMatchObject({ ok: true, tax_lines: [] })
      expect((split("6.000", { amountOnlyFils: 4000 }, o) as any)).toMatchObject({ ok: true, tax_lines: [] })
      expect((split("6.001", { amountOnlyFils: 4000 }, o) as any)).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
      // beside tax data an amount-only earlier refund cannot be placed: a person decides
      expect((split("1.000", { amountOnlyFils: 1000 }) as any)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    })
    it("a confirmed external refund after a cancellation or a return pays the credit note the ERP already holds: invoice_ref and an explicit empty tax_lines, never held", () => {
      for (const credits of [{ cancelled: true }, { returns: [[{ sku: "SYN-WIDGET", qty: 1 }]] }]) {
        const r = buildRefundedEvent({ id: "refund_9", amount: "17.600", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", { external: { basis: bi(credits), info } }) as any
        expect(r.ok).toBe(true)
        expect(r.event).toMatchObject({ invoice_ref: "ord_order_01ABC:invoiced", tax_lines: [], external_refund: info })
        expect(erpContractViolation(r.event)).toBeNull()
      }
    })
  })
})
