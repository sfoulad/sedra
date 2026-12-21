import fs from "node:fs"
import path from "node:path"
import {
  DELIVERY_SKU, buildCancelledEvent, buildCapturedEvent, buildChargebackEvent, buildCustomerEvent, buildDepositEvent, buildInvoicedEvent, buildProductEvent, buildProfile, buildRefundedEvent,
  buildReturnedEvent, buildReversedEvent, buildSettledEvent, captureEventId, capturedEventId, capturesOf, contentHash, erpContractViolation, invoicedEventId, localDate, providerOf, roundMoney,
} from "../erp/events"
import { erpBusinessId } from "../erp/business"
import { ERP_BUSINESS_ID_RE } from "../erp/client"
import { actorFrom, backoffMs, ERP_BACKOFF_BASE_MS, ERP_BACKOFF_MAX_MS, erpSyncEnabled } from "../erp/outbox"
import { sampleEvents, sampleOrder } from "./erp-samples"

const order = sampleOrder

describe("ERP business id", () => {
  it("is stable, matches the gateway rule and differs per tenant", () => {
    const a = erpBusinessId("ten_01KABCDEF"), b = erpBusinessId("ten_01KABCDEG")
    expect(a).toBe(erpBusinessId("ten_01KABCDEF"))
    expect(a).toMatch(ERP_BUSINESS_ID_RE)
    expect(a).toHaveLength(32)
    expect(a).not.toBe(b)
    expect(a).not.toContain("ten_")
  })
})

describe("the ERP contract (sfoulad/sedra-erp PRs #9 to #12)", () => {
  // The fixture holds one event of every type as the builders produce it. It was validated with ERP's own
  // endpoint/sedra_erp/events.py at the head of PR #12 (d7a0ee7), the whole envelope included, so a builder change that
  // would make ERP answer 422 fails here first.
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "erp-contract-events.json"), "utf8"))

  it("every builder still produces exactly the events ERP's validator accepted", () => {
    expect(sampleEvents()).toEqual(fixture)
  })
  it("Core's mirror of the validator accepts all of them", () => {
    for (const [name, ev] of Object.entries(fixture)) expect([name, erpContractViolation(ev)]).toEqual([name, null])
  })
  it("the mirror refuses what ERP refuses: unknown fields, bad ids, duplicate skus, both or no customer key, bad providers", () => {
    const inv = fixture["order.invoiced"]
    expect(erpContractViolation({ ...inv, core: { total: 1 } })).toMatch(/^core: unknown field/)
    expect(erpContractViolation({ ...inv, event_id: "short" })).toMatch(/^event_id/)
    expect(erpContractViolation({ ...inv, walkin_key: "walkin" })).toMatch(/exactly one/)
    expect(erpContractViolation({ ...inv, customer_id: undefined })).toMatch(/exactly one/)
    expect(erpContractViolation({ ...inv, lines: [{ sku: "A", qty: 1, price: 1.0005 }] })).toMatch(/price/)
    expect(erpContractViolation({ ...fixture["order.returned"], lines: [{ sku: "A", qty: 1 }, { sku: "A", qty: 1 }] })).toMatch(/duplicate sku/)
    expect(erpContractViolation({ ...fixture["payment.captured"], provider: "stripe" })).toMatch(/provider/)
    expect(erpContractViolation({ ...fixture["payout.settled"], provider: "cash" })).toMatch(/provider/)
    expect(erpContractViolation({ ...fixture["product.upserted"], tax_class: "reduced" })).toMatch(/tax_class/)
    expect(erpContractViolation({ type: "order.shipped", event_id: "abcdefgh" })).toMatch(/unsupported/)
  })
})

describe("order.invoiced", () => {
  it("uses the deterministic id, net prices in BHD fils and the sku fallback to the variant id", () => {
    const r = buildInvoicedEvent(order(), { timeZone: "Asia/Bahrain", vatRegistered: true })
    expect(r.ok).toBe(true)
    const { event: ev, core } = r as any
    expect(ev.event_id).toBe("ord_order_01ABC:invoiced")
    expect(ev.event_id).toBe(invoicedEventId("order_01ABC"))
    expect(ev.date).toBe("2026-12-04") // 22:30 UTC is the next day in Bahrain
    expect(ev.lines).toEqual([{ sku: "SYN-WIDGET", qty: 2, price: 4.995 }, { sku: "variant_2", qty: 3, price: 0.3, list_price: 0.333 }, { sku: DELIVERY_SKU, qty: 1, price: 0.5 }])
    expect(ev.customer_id).toBe("cus_1")
    expect(ev.walkin_key).toBeUndefined()
  })
  it("sends list_price only where a discount applied, never below the charged price, and the mirror accepts it", () => {
    const o = order()
    const withDiscount = { ...o, items: o.items.map((i: any, n: number) => (n === 0 ? { ...i, discount_subtotal: 2, subtotal: i.subtotal } : { ...i, discount_subtotal: 0 })) }
    const ev = (buildInvoicedEvent(withDiscount, { vatRegistered: true }) as any).event
    const first = ev.lines.filter((l: any) => l.sku === "SYN-WIDGET")
    expect(first.length).toBeGreaterThan(0)
    for (const l of first) { expect(typeof l.list_price).toBe("number"); expect(l.list_price).toBeGreaterThanOrEqual(l.price) }
    for (const l of ev.lines.filter((l: any) => l.sku !== "SYN-WIDGET")) expect(l.list_price).toBeUndefined()
    expect(erpContractViolation(ev)).toBeNull()
    expect(erpContractViolation({ ...ev, lines: [{ ...ev.lines[0], list_price: 0.001 }, ...ev.lines.slice(1)] })).toMatch(/list_price/)
  })
  it("keeps Core's own figures out of the event (ERP refuses unknown fields) and in `core`", () => {
    const { event, core } = buildInvoicedEvent(order(), { vatRegistered: true }) as any
    expect(event.core).toBeUndefined()
    expect(Object.keys(event).sort()).toEqual(["customer_id", "customer_name", "date", "event_id", "lines", "order_id", "type"])
    // Core's tax stays as Core computed it: 0.999 + 0.09 on the items and 0.05 on delivery. Nothing is recomputed.
    expect(core).toMatchObject({ currency: "bhd", vat_registered: true, item_tax_total: 1.089, discount_total: 0.1, shipping_total: 0.5, shipping_tax_total: 0.05 })
    expect(core.expected_invoice_total).toBe(12.529)
  })
  it("sends a walk-in key with a generic name when there is no customer", () => {
    const ev = (buildInvoicedEvent(order({ customer_id: null, customer: null }), { vatRegistered: false }) as any).event
    expect(ev.walkin_key).toBe("walkin")
    expect(ev.customer_id).toBeUndefined()
    expect(ev.customer_name).toBe("Walk-in customer")
  })
  it("never includes contact details", () => {
    const s = JSON.stringify(buildInvoicedEvent(order({ email: "x@example.com", shipping_address: { phone: "+97333334444" } }), { vatRegistered: false }))
    expect(s).not.toContain("example.com")
    expect(s).not.toContain("3333")
  })
  it("refuses currencies other than BHD and empty orders", () => {
    expect(buildInvoicedEvent(order({ currency_code: "usd" }), { vatRegistered: false })).toEqual({ ok: false, reason: "unsupported_currency" })
    expect(buildInvoicedEvent(order({ items: [] }), { vatRegistered: false })).toEqual({ ok: false, reason: "no_lines" })
  })
  it("falls back to the adjustments when discount_subtotal is absent", () => {
    const ev = (buildInvoicedEvent(order({ shipping_methods: [], items: [{ id: "l", quantity: 1, variant_id: "v", subtotal: 2, adjustments: [{ amount: 0.5 }] }] }), { vatRegistered: false }) as any).event
    expect(ev.lines[0].price).toBe(1.5)
  })
  it("lets the last unit carry the rounding difference so the invoice net equals Core's", () => {
    // 10.000 for 3 units: 3.333 x 3 = 9.999, so two units at 3.333 and one at 3.334.
    const ev = (buildInvoicedEvent(order({ shipping_methods: [], items: [{ id: "l", quantity: 3, variant_id: "v", subtotal: 10, discount_subtotal: 0, tax_total: 1 }] }), { vatRegistered: true }) as any).event
    expect(ev.lines).toEqual([{ sku: "v", qty: 2, price: 3.333 }, { sku: "v", qty: 1, price: 3.334 }])
    expect(ev.lines.reduce((s: number, l: any) => s + l.qty * l.price, 0)).toBeCloseTo(10, 6)
  })
  it("posts a delivery charge as a line of the service item, net of its discount", () => {
    const ev = (buildInvoicedEvent(order({ shipping_methods: [{ amount: 1.5, subtotal: 1.5, discount_subtotal: 0.5, tax_total: 0.1 }, { amount: 0.5, tax_total: 0.05 }] }), { vatRegistered: true }) as any).event
    expect(ev.lines.filter((l: any) => l.sku === DELIVERY_SKU)).toEqual([{ sku: DELIVERY_SKU, qty: 1, price: 1.5 }])
  })
})

describe("order.invoiced customer name", () => {
  it("is cut to 140 characters so a long name does not dead-letter the invoice", () => {
    const r = buildInvoicedEvent(order({ customer: { first_name: "A".repeat(100), last_name: "B".repeat(100) } }), { vatRegistered: true }) as any
    expect(r.event.customer_name).toHaveLength(140)
    expect(erpContractViolation(r.event)).toBeNull()
  })
})

describe("payment.captured", () => {
  it("sums the captures for the order and names the provider group", () => {
    const r = buildCapturedEvent({ id: "pay_1", currency_code: "bhd", amount: 10, provider_id: "pp_sedra_sandbox", captures: [{ amount: 5.4945, created_at: "2026-12-04T08:00:00Z" }] }, "order_01ABC", {})
    expect(r).toEqual({ ok: true, event: { type: "payment.captured", event_id: "pay_pay_1:captured", order_id: "order_01ABC", date: "2026-12-04", amount: 5.495, provider: "other" }, core: { currency: "bhd", provider_id: "pp_sedra_sandbox" } })
    expect(capturedEventId("pay_1")).toBe("pay_pay_1:captured")
  })
  it("a later capture of the same payment is its own event with its own id; the first keeps the original id", () => {
    const pay = { id: "pay_1", currency_code: "bhd", amount: 10, provider_id: "pp_x", captures: [{ id: "capt_b", amount: 4, created_at: "2026-12-05T08:00:00Z" }, { id: "capt_a", amount: 6, created_at: "2026-12-04T08:00:00Z" }] }
    const caps = capturesOf(pay)
    expect(caps.map((c: any) => c.id)).toEqual(["capt_a", "capt_b"])
    const evs = caps.map((c: any, i: number) => (buildCapturedEvent(pay, "order_01ABC", { capture: { id: c.id, amount: c.amount, created_at: c.created_at, first: i === 0 } }) as any).event)
    expect(evs.map((e: any) => [e.event_id, e.amount, e.date])).toEqual([["pay_pay_1:captured", 6, "2026-12-04"], ["pay_pay_1:captured:capt_b", 4, "2026-12-05"]])
    expect(erpContractViolation(evs[1])).toBeNull()
    expect(captureEventId("p".repeat(60), "c".repeat(60), false).length).toBeLessThanOrEqual(96)
  })
  it("refuses other currencies and zero amounts", () => {
    expect(buildCapturedEvent({ id: "p", currency_code: "sar", amount: 1 }, "o", {}).ok).toBe(false)
    expect(buildCapturedEvent({ id: "p", currency_code: "bhd", amount: 0 }, "o", {}).ok).toBe(false)
  })
  it("maps providers to ERP's groups: PSPs settle later, everything else lands in the bank", () => {
    expect(providerOf("pp_tap_sedra")).toBe("tap")
    expect(providerOf("pp_benefit")).toBe("benefit")
    expect(providerOf("pp_credimax-sandbox")).toBe("credimax")
    expect(providerOf("pp_offline_sedra", "cash_on_delivery")).toBe("cash")
    expect(providerOf("pp_offline_sedra", "cash_in_store")).toBe("cash")
    expect(providerOf("pp_offline_sedra", "bank_transfer")).toBe("bank_transfer")
    expect(providerOf("pp_offline_sedra", "card_terminal")).toBe("other")
    expect(providerOf("pp_sedra_sandbox")).toBe("other")
  })
})

describe("credit notes, refunds, deposits", () => {
  it("order.cancelled is a dated full credit note", () => {
    expect(buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd", canceled_at: "2026-12-05T21:30:00Z" }, {})).toEqual({ ok: true, event: { type: "order.cancelled", event_id: "ord_order_01ABC:cancelled", order_id: "order_01ABC", date: "2026-12-06" }, core: undefined })
  })
  it("order.returned sums received quantities per sku (ERP refuses a duplicate sku) and ignores lines that came back empty", () => {
    const o = order({ items: [{ id: "a", variant_sku: "S1", quantity: 2 }, { id: "b", variant_sku: "S1", quantity: 1 }, { id: "c", variant_sku: "S2", quantity: 1 }] })
    const r = buildReturnedEvent(o, { id: "return_1", received_at: "2026-12-06T08:00:00Z", items: [{ item_id: "a", received_quantity: 1 }, { item_id: "b", received_quantity: 1 }, { item_id: "c", received_quantity: 0 }] }, {}) as any
    expect(r.event.lines).toEqual([{ sku: "S1", qty: 2 }])
    expect(r.event.event_id).toBe("ret_return_1:returned")
    expect(buildReturnedEvent(o, { id: "r", items: [{ item_id: "c", received_quantity: 0 }] }, {})).toEqual({ ok: false, reason: "no_lines" })
  })
  it("payment.refunded is one event per refund row", () => {
    const a = buildRefundedEvent({ id: "refund_1", amount: "1.0005", created_at: "2026-12-06T09:00:00Z" }, "order_1", "bhd", {}) as any
    const b = buildRefundedEvent({ id: "refund_2", amount: 2, created_at: "2026-12-06T09:00:00Z" }, "order_1", "bhd", {}) as any
    expect(a.event).toMatchObject({ event_id: "ref_refund_1:refunded", amount: 1.001 })
    expect(b.event.event_id).not.toBe(a.event.event_id)
    expect(buildRefundedEvent({ id: "r", amount: 0, created_at: "2026-12-06" }, "o", "bhd", {})).toEqual({ ok: false, reason: "invalid_amount" })
    expect(buildRefundedEvent({ id: "r", amount: 1, created_at: "2026-12-06" }, "o", "usd", {})).toEqual({ ok: false, reason: "unsupported_currency" })
  })
  it("payment.reversed (final contract): one event per reversal record, exact 3-decimal string, never above the receipt, no tenant in the event", () => {
    const ctx = { orderId: "order_01ORD1", paymentRecordId: "payrec_01ORIG", originalEventId: "pay_pay_01PAY1:captured", originalAmount: "10.000", currency: "bhd" }
    const mk = (over: any = {}, c: any = ctx) => buildReversedEvent({ id: "payrec_01REVA", amount: "10", created_at: "2026-12-06T21:30:00Z", reason: "Wrong order", ...over }, c, { timeZone: "Asia/Bahrain" }) as any
    const a = mk()
    expect(a.event).toEqual({
      type: "payment.reversed", event_id: "rev_payrec_01REVA:reversed", order_id: "order_01ORD1", payment_id: "payrec_01ORIG", original_event_id: "pay_pay_01PAY1:captured",
      reversal_reference: "payrec_01REVA", amount: "10.000", currency: "BHD", date: "2026-12-07", reason: "Wrong order", authorized_by_role: "owner",
    })
    expect(a.event.event_id.length).toBeLessThanOrEqual(90)
    expect(erpContractViolation(a.event)).toBeNull()
    expect(mk({ created_at: "2026-12-09T09:00:00Z", reason: "again" }).event.event_id).toBe(a.event.event_id)
    expect(mk({ id: "payrec_01REVB" }).event.event_id).not.toBe(a.event.event_id)
    expect(a.event.event_id.startsWith("ref_")).toBe(false)
    expect(mk({ amount: "0.1" }).event.amount).toBe("0.100")
    expect(mk({ amount: 4.995 }).event.amount).toBe("4.995")
    expect(mk({ amount: "4.9951" })).toEqual({ ok: false, reason: "invalid_amount" })
    expect(mk({ amount: "0.000" })).toEqual({ ok: false, reason: "invalid_amount" })
    expect(mk({ amount: "10.001" })).toEqual({ ok: false, reason: "invalid_amount" }) // above the receipt
    expect(mk({ reason: "  " })).toEqual({ ok: false, reason: "invalid_input" })
    expect(mk({ reason: "x".repeat(300) }).event.reason).toHaveLength(140)
    expect(mk({}, { ...ctx, currency: "usd" })).toEqual({ ok: false, reason: "unsupported_currency" })
    // The contract mirror validates every field.
    const v = a.event
    expect(erpContractViolation({ ...v, amount: 10 })).toBe("amount: invalid")
    expect(erpContractViolation({ ...v, tenant: "tenant_01T1" })).toBe("tenant: unknown field")
    expect(erpContractViolation({ ...v, reason: " " })).toBe("reason: invalid")
    expect(erpContractViolation({ ...v, authorized_by_role: "manager" })).toBe("authorized_by_role: owner")
    expect(erpContractViolation({ ...v, original_event_id: "x" })).toBe("original_event_id: invalid")
    expect(erpContractViolation({ ...v, currency: "USD" })).toBe("currency: BHD only")
    expect(erpContractViolation({ ...v, date: "06/12/2026" })).toBe("date: ISO date expected")
    expect(erpContractViolation({ ...v, event_id: `rev_${"p".repeat(78)}:reversed` })).toBe("event_id: at most 90 characters")
  })
  it("deposit.received carries the booking's customer or a walk-in key, and no order", () => {
    const d = buildDepositEvent({ id: "pay_d", currency_code: "bhd", amount: 3 }, {}, {}) as any
    expect(d.event).toMatchObject({ type: "deposit.received", event_id: "pay_pay_d:deposit", walkin_key: "walkin", customer_name: "Walk-in customer" })
    expect(d.event.order_id).toBeUndefined()
    expect((buildDepositEvent({ id: "pay_d", currency_code: "bhd", amount: 3 }, { customer_id: "cus_9", customer_name: "A B" }, {}) as any).event.customer_id).toBe("cus_9")
  })
})

describe("PSP settlement and chargeback", () => {
  it("payout.settled needs a PSP provider and a reference and is keyed by both", () => {
    const r = buildSettledEvent({ provider: "tap", reference: "stl_1", amount: 10, settled_at: "2026-12-07T05:00:00Z" }, {}) as any
    expect(r.event).toMatchObject({ event_id: "psp_tap_stl_1:settled", provider: "tap", amount: 10, reference: "stl_1" })
    expect(buildSettledEvent({ provider: "cash", reference: "x", amount: 1, settled_at: "2026-12-07" }, {})).toEqual({ ok: false, reason: "invalid_input" })
    expect(buildSettledEvent({ provider: "tap", reference: "has space", amount: 1, settled_at: "2026-12-07" }, {})).toEqual({ ok: false, reason: "invalid_input" })
  })
  it("chargeback.opened carries the amount and the provider fee", () => {
    expect((buildChargebackEvent({ id: "dsp_1", order_id: "order_1", provider: "benefit", amount: 5, fee: 1, opened_at: "2026-12-08" }, {}) as any).event).toMatchObject({ event_id: "cb_dsp_1:opened", provider: "benefit", amount: 5, fee: 1 })
    expect(buildChargebackEvent({ id: "d", order_id: "o", provider: "other", amount: 5, opened_at: "2026-12-08" }, {})).toEqual({ ok: false, reason: "invalid_input" })
  })
})

describe("master data", () => {
  it("product.upserted: one item per variant keyed by its sku, the same rule as the invoice lines", () => {
    const p = { id: "prod_1", title: "Widget", metadata: {}, categories: [] }
    expect((buildProductEvent(p, { id: "variant_1", sku: "W-1", title: "Default variant", manage_inventory: false }, 1) as any).event).toMatchObject({ sku: "W-1", name_en: "Widget", accounting_category: "Products", is_stock_item: false, uom: "Nos", tax_class: "standard", event_id: "prd_variant_1:v1" })
    expect((buildProductEvent(p, { id: "variant_2", sku: null, title: "Red", manage_inventory: true }, 2) as any).event).toMatchObject({ sku: "variant_2", name_en: "Widget - Red", is_stock_item: true, version: 2 })
    expect(buildProductEvent({ id: "p", title: "" }, { id: "v", title: "x" }, 1)).toEqual({ ok: false, reason: "invalid_input" })
  })
  it("customer.upserted sends no email or phone, and a billing address only when there is a default billing one", () => {
    const c = { id: "cus_1", first_name: "A", last_name: "B", email: "a@example.com", phone: "+97333334444", metadata: {}, addresses: [{ is_default_billing: false, address_1: "x", city: "y" }] }
    const ev = (buildCustomerEvent(c, 1) as any).event
    expect(JSON.stringify(ev)).not.toMatch(/example\.com|3333/)
    expect(ev.billing_address).toBeUndefined()
    expect(ev).toMatchObject({ customer_type: "individual", name_en: "A B" })
    expect((buildCustomerEvent({ id: "cus_2", first_name: "", last_name: "", metadata: {}, addresses: [] }, 1) as any).event.name_en).toBe("Customer cus_2")
  })
  it("the content hash ignores the id and the version and the order of keys", () => {
    const a = (buildProductEvent({ id: "p1", title: "W", categories: [] }, { id: "v1", sku: "S", title: "x" }, 1) as any).event
    const b = (buildProductEvent({ id: "p1", title: "W", categories: [] }, { id: "v1", sku: "S", title: "x" }, 7) as any).event
    expect(contentHash(a)).toBe(contentHash(b))
    expect(contentHash(a)).not.toBe(contentHash({ ...a, name_en: "Other" }))
    expect(contentHash({ x: 1, y: { b: 1, a: 2 } })).toBe(contentHash({ y: { a: 2, b: 1 }, x: 1 }))
  })
  it("the profile is built from Core's data, never invented: missing registration or city is reported", () => {
    const input = { tenant: { name: "T" }, vat: { registered: false, number: null }, names: { legal_en: "T WLL" }, cr_number: null, address: { line1: "Road 1", city: null } }
    expect(buildProfile(input, 2)).toEqual({ ok: false, missing: ["cr_number", "address.city"] })
    const withOverride = buildProfile({ ...input, tenant: { name: "T", settings: { erp_profile: { cr_number: "12345-1", city: "Manama" } } } }, 2) as any
    expect(withOverride.ok).toBe(true)
    expect(withOverride.profile).toMatchObject({ cr_number: "12345-1", address: { line1: "Road 1", city: "Manama" }, country: "Bahrain", currency: "BHD", vat: { registered: false, rate: 10 }, version: 2 })
    expect(buildProfile({ ...input, vat: { registered: true, number: "123" }, cr_number: "1234-1", address: { line1: "R", city: "C" } }, 2)).toEqual({ ok: false, missing: ["vat.number"] })
  })
})

describe("helpers", () => {
  it("rounds money to the currency's decimals", () => {
    expect(roundMoney(1.0005, "bhd")).toBe(1.001)
    expect(roundMoney(4.995, "bhd")).toBe(4.995)
    expect(roundMoney(1.005, "usd")).toBe(1.01)
  })
  it("dates in the business timezone, falling back to Bahrain for a bad zone", () => {
    expect(localDate("2026-12-03T21:00:00Z", "Asia/Bahrain")).toBe("2026-12-04")
    expect(localDate("2026-12-03T21:00:00Z", "Not/AZone")).toBe("2026-12-04")
  })
  it("attributes the actor from created_by", () => {
    expect(actorFrom("user:user_1", "c1")).toEqual({ type: "user", id: "user_1", correlation_id: "c1" })
    expect(actorFrom("api_client:apic_1")).toEqual({ type: "ai", id: "apic_1", correlation_id: null })
    expect(actorFrom("user_2")).toEqual({ type: "user", id: "user_2", correlation_id: null })
    expect(actorFrom(undefined)).toEqual({ type: "system", id: null, correlation_id: null })
  })
  it("backs off exponentially with a cap", () => {
    expect(backoffMs(1, () => 0)).toBe(ERP_BACKOFF_BASE_MS)
    expect(backoffMs(2, () => 0)).toBe(2 * ERP_BACKOFF_BASE_MS)
    expect(backoffMs(4, () => 0)).toBe(8 * ERP_BACKOFF_BASE_MS)
    expect(backoffMs(40, () => 0)).toBe(ERP_BACKOFF_MAX_MS)
    expect(backoffMs(1, () => 1)).toBe(1.2 * ERP_BACKOFF_BASE_MS)
  })
  it("is on by default and off only with SEDRA_DISABLE_ERP_SYNC", () => {
    expect(erpSyncEnabled({})).toBe(true)
    expect(erpSyncEnabled({ SEDRA_DISABLE_ERP_SYNC: "0" })).toBe(true)
    expect(erpSyncEnabled({ SEDRA_DISABLE_ERP_SYNC: "1" })).toBe(false)
    expect(erpSyncEnabled({ SEDRA_ERP_SYNC: "0" })).toBe(true)
  })
})
