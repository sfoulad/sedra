import fs from "node:fs"
import path from "node:path"
import {
  DELIVERY_SKU, buildCancelledEvent, buildCapturedEvent, buildCustomerEvent, buildDeliveryItemEvent, buildInvoicedEvent, buildProductEvent, buildRefundedEvent, erpContractViolation, invoicedEventId, roundMoney,
} from "../erp/events"
import { ERP_VAT_ROUNDING_ASSUMPTION, erpModelTotalFils } from "../erp/line-tax-treatment"
import { basisInputOf, fils, lineThroughMedusa, shippingThroughMedusa, type Kind } from "./erp-mixed-tax-helpers"

/**
 * Core-side conformance: Core's REAL emitter functions (buildInvoicedEvent with SEDRA_ERP_LINE_TAX_CLASS on, buildCapturedEvent, buildRefundedEvent,
 * buildCancelledEvent, the master builders) applied to orders whose figures come from Medusa's own totals, recorded as an exchange file for the ERP
 * recorded-exchange bridge (sedra-erp #124, docs/core-contracts/core-exchange-bridge.md): JSON Lines, a header with `synthetic: true`, then rows with exactly
 * event_id, type, depends_on, envelope, payload. The committed fixture must equal what the emitter produces now; regenerate on purpose with
 * SEDRA_WRITE_FIXTURES=1. The companion `.expect.json` names, per row, what the ERP is expected to do and what Core expects the ERP total to be.
 *
 * Provenance, stated plainly: rows come from the builder functions, NOT from a dump of a real Core outbox (no database here). Synthetic ids and amounts only.
 */
const DIR = path.join(__dirname, "..", "erp", "__tests__", "fixtures")
const EXCHANGE = path.join(DIR, "erp-exchange-line-tax.jsonl")
const EXPECT = path.join(DIR, "erp-exchange-line-tax.expect.json")
const WRITE = process.env.SEDRA_WRITE_FIXTURES === "1"

const TZ = "Asia/Bahrain"
const ENVELOPE = { tenant: "tenant_synth_linetax", erp_business: "erpb_synth_linetax", actor: { user_id: "synthetic_actor", role: "user" }, correlation_id: "corr_synth_linetax_01" }
const WHEN = "2026-12-20T09:00:00Z"

type Sc = { key: string; id: string; lines: { sku: string; qty: number; unit: number; kind: Kind; discount?: number }[]; shipping: { amount: number; kind: Kind }[]; inclusive: boolean }
const sc = (key: string, lines: Sc["lines"], shipping: Sc["shipping"], inclusive: boolean): Sc => ({ key, id: `order_synth_${key}`, lines, shipping, inclusive })

const SCENARIOS = {
  mixed_exclusive: sc("mixed_exclusive", [{ sku: "SYN-STD-1", qty: 2, unit: 4, kind: "std" }, { sku: "SYN-ZERO-1", qty: 1, unit: 5, kind: "zero" }, { sku: "SYN-EXEMPT-1", qty: 1, unit: 3, kind: "exempt" }], [{ amount: 1, kind: "std" }], false),
  mixed_inclusive: sc("mixed_inclusive", [{ sku: "SYN-STD-2", qty: 2, unit: 11, kind: "std" }, { sku: "SYN-ZERO-2", qty: 1, unit: 5, kind: "zero" }, { sku: "SYN-EXEMPT-2", qty: 1, unit: 3, kind: "exempt" }], [{ amount: 2.2, kind: "std" }, { amount: 1.1, kind: "std" }], true),
  inclusive_zero_exempt: sc("inclusive_zero_exempt", [{ sku: "SYN-ZERO-3", qty: 3, unit: 2.5, kind: "zero" }, { sku: "SYN-EXEMPT-3", qty: 2, unit: 1.75, kind: "exempt" }], [{ amount: 1.5, kind: "exempt" }], true),
  inclusive_discount: sc("inclusive_discount", [{ sku: "SYN-STD-4", qty: 3, unit: 3.3, kind: "std", discount: 1.1 }, { sku: "SYN-ZERO-4", qty: 1, unit: 4, kind: "zero" }], [], true),
  held_mixed_delivery: sc("held_mixed_delivery", [{ sku: "SYN-STD-5", qty: 1, unit: 4, kind: "std" }], [{ amount: 1, kind: "std" }, { amount: 2, kind: "zero" }], false),
  // Half-fil cases for the ERP engineer's bench run (Guardian #398 B1): a standard net whose 10 percent ends in half a fil. They separate whole-row half-up (Core's model)
  // from half-even, from per-row rounding. Exclusive prices, one fil of precision in the net, so any difference is the ERP's rounding, not Core's.
  half_fil_1005: sc("half_fil_1005", [{ sku: "SYN-HALF-A", qty: 1, unit: 1.005, kind: "std" }], [], false),
  half_fil_1025: sc("half_fil_1025", [{ sku: "SYN-HALF-B", qty: 1, unit: 1.025, kind: "std" }], [], false),
  half_fil_two_0005: sc("half_fil_two_0005", [{ sku: "SYN-HALF-C", qty: 1, unit: 0.005, kind: "std" }, { sku: "SYN-HALF-D", qty: 1, unit: 0.005, kind: "std" }], [], false),
  half_fil_three_0105: sc("half_fil_three_0105", [{ sku: "SYN-HALF-E", qty: 1, unit: 0.105, kind: "std" }, { sku: "SYN-HALF-F", qty: 1, unit: 0.105, kind: "std" }, { sku: "SYN-HALF-G", qty: 1, unit: 0.105, kind: "std" }], [], false),
  held_total_drift: sc("held_total_drift", [{ sku: "SYN-T-1", qty: 1, unit: 0.006, kind: "std" }, { sku: "SYN-T-2", qty: 1, unit: 0.006, kind: "std" }, { sku: "SYN-T-3", qty: 1, unit: 0.006, kind: "std" }], [], true),
}

function medusaOrder(s: Sc) {
  let total = 0
  const items = s.lines.map((l, i) => { const x = lineThroughMedusa(`${s.key}_i${i}`, l.sku, l.qty, l.unit, l.kind, s.inclusive, l.discount ?? 0); total += x.total; return x.item })
  const shipping_methods = s.shipping.map((m, i) => { const x = shippingThroughMedusa(`${s.key}_s${i}`, m.amount, m.kind, s.inclusive); total += x.total; return x.method })
  return { order: { id: s.id, currency_code: "bhd", created_at: WHEN, customer_id: "cus_synth_01", customer: { first_name: "Synthetic", last_name: "Customer" }, total, items, shipping_methods }, chargedFils: fils(roundMoney(total, "bhd")) }
}

// Rounding alternatives for one invoice, all integer fils. Core MODELS the whole VAT row rounded once, half up (ERP_VAT_ROUNDING_ASSUMPTION); the ERP result on a real ledger
// must equal `core_model_grand_total_fils` for the assumption to be proven. Any other figure here is what the ERP would post if it rounds differently (the assumption is then DISPROVEN).
function halfFilBench(lines: any[]) {
  const std = lines.filter((l) => l.tax_class === "standard").map((l) => Math.round(Math.round(l.price * 1000) * l.qty))
  const net = lines.reduce((t: number, l: any) => t + Math.round(Math.round(l.price * 1000) * l.qty), 0)
  const sum = std.reduce((t, x) => t + x, 0)
  const tenth = (x: number) => ({ q: Math.floor(x / 10), r: x % 10 })   // x fils at 10 percent: q whole fils and r tenths of a fil
  const halfUp = (x: number) => { const { q, r } = tenth(x); return q + (r >= 5 ? 1 : 0) }
  const halfEven = (x: number) => { const { q, r } = tenth(x); return r > 5 ? q + 1 : r < 5 ? q : q % 2 === 0 ? q : q + 1 }
  const vat = { whole_row_half_up_core_model: halfUp(sum), whole_row_half_even: halfEven(sum), per_row_half_up: std.reduce((t, x) => t + halfUp(x), 0), per_row_half_even: std.reduce((t, x) => t + halfEven(x), 0) }
  return {
    rounding_assumption: "unproven", assumption: ERP_VAT_ROUNDING_ASSUMPTION, standard_net_fils: sum, net_fils: net, vat_fils_by_method: vat,
    core_model_grand_total_fils: net + vat.whole_row_half_up_core_model,
    grand_total_fils_if_assumption_wrong: [...new Set(Object.values(vat).map((v) => net + v))].filter((t) => t !== net + vat.whole_row_half_up_core_model),
    to_prove: "post this invoice on a real ledger; the ERP grand_total must equal core_model_grand_total_fils",
  }
}

type Row = { event_id: string; type: string; depends_on: string[]; envelope: typeof ENVELOPE; payload: any }
const row = (payload: any, depends_on: string[] = []): Row => ({ event_id: payload.event_id, type: payload.type, depends_on, envelope: ENVELOPE, payload })
const ok = <T,>(b: { ok: boolean } & any): T => { if (!b.ok) throw new Error(`builder refused: ${b.reason}`); return b.event }

function produce() {
  const rows: Row[] = []
  const exp: any = { exchange: "erp-exchange-line-tax", flag: "SEDRA_ERP_LINE_TAX_CLASS on", provenance: "Core builder functions fed with Medusa-computed totals; not a dump of a real outbox", events: {}, held_by_core_never_sent: {}, notes: [] }
  // Master data first: the customer, the delivery item and one product per sku (Core's product master states `standard` for every item; the invoice line carries the class).
  const customer = ok<any>(buildCustomerEvent({ id: "cus_synth_01", first_name: "Synthetic", last_name: "Customer", metadata: {} }, 1))
  rows.push(row(customer))
  rows.push(row(buildDeliveryItemEvent(1)))
  const masterIds: Record<string, string> = {}
  const baseKeep = ["mixed_exclusive", "mixed_inclusive", "inclusive_zero_exempt", "inclusive_discount"] as const
  const HALF = ["half_fil_1005", "half_fil_1025", "half_fil_two_0005", "half_fil_three_0105"] as const
  const halfOk = HALF.filter((k) => (buildInvoicedEvent(medusaOrder(SCENARIOS[k]).order, { timeZone: TZ, vatRegistered: true, lineTaxClass: true }) as any).ok)
  const keep = [...baseKeep, ...halfOk] as const
  for (const k of keep) for (const l of SCENARIOS[k].lines) {
    const ev = ok<any>(buildProductEvent({ id: `prod_${l.sku}`, title: `Synthetic ${l.sku}`, metadata: {} }, { id: `var_${l.sku}`, sku: l.sku, title: "Default", manage_inventory: false }, 1))
    rows.push(row(ev)); masterIds[l.sku] = ev.event_id
  }
  const deps = (s: Sc) => [customer.event_id, "prd_delivery:v1", ...s.lines.map((l) => masterIds[l.sku])]
  const built: Record<string, { order: any; charged: number; ev: any; core: any }> = {}
  for (const k of keep) {
    const s = SCENARIOS[k]
    const { order, chargedFils } = medusaOrder(s)
    const b: any = buildInvoicedEvent(order, { timeZone: TZ, vatRegistered: true, lineTaxClass: true })
    if (!b.ok) throw new Error(`${k}: held ${b.reason}`)
    expect(erpContractViolation(b.event)).toBeNull()
    rows.push(row(b.event, deps(s)))
    built[k] = { order, charged: chargedFils, ev: b.event, core: b.core }
    exp.events[b.event.event_id] = {
      scenario: k, expect_state: "applied", invoice_total_fils_expected_by_core: erpModelTotalFils(b.event.lines), charged_fils: chargedFils,
      line_classes: b.event.lines.map((l: any) => `${l.sku}:${l.tax_class}:${l.rate}`),
      ...((HALF as readonly string[]).includes(k) ? { half_fil_bench: halfFilBench(b.event.lines) } : {}),
    }
  }
  // Money in and out. Full payment of the mixed exclusive invoice, then a partial external refund of it; a full payment of the inclusive invoice, then a refund of all of it.
  const paid = (k: keyof typeof built, id: string, at: string) => {
    const pay = { id, currency_code: "bhd", captured_at: at, provider_id: "pp_system_default", captures: [{ id: `cap_${id}`, amount: built[k].charged / 1000, created_at: at }] }
    return ok<any>(buildCapturedEvent(pay, built[k].order.id, { timeZone: TZ, offlineMethod: "cash" }))
  }
  const cap1 = paid("mixed_exclusive", "pay_synth_01", "2026-12-20T10:00:00Z"); rows.push(row(cap1, [invoicedEventId(built.mixed_exclusive.order.id)]))
  exp.events[cap1.event_id] = { expect_state: "applied", amount_fils: built.mixed_exclusive.charged }
  const cap2 = paid("mixed_inclusive", "pay_synth_02", "2026-12-20T10:05:00Z"); rows.push(row(cap2, [invoicedEventId(built.mixed_inclusive.order.id)]))
  exp.events[cap2.event_id] = { expect_state: "applied", amount_fils: built.mixed_inclusive.charged }
  const info = (ref: string) => ({ provider: "tap", provider_refund_reference: ref, confirmed_at: "2026-12-20T12:00:00Z", confirmation_source: "provider_verified" as const })
  const refund = (k: keyof typeof built, id: string, amount: number) => ok<any>(buildRefundedEvent({ id, amount, created_at: "2026-12-20T12:00:00Z" }, built[k].order.id, "bhd", { timeZone: TZ, external: { basis: basisOf(k), info: info(`tap_ref_${id}`) } }))
  const basisOf = (k: keyof typeof built) => basisInputOf(built[k].order, { lineTaxClass: true })!
  const r1 = refund("mixed_exclusive", "ref_synth_01", 3); rows.push(row(r1, [invoicedEventId(built.mixed_exclusive.order.id), cap1.event_id]))
  exp.events[r1.event_id] = { expect_state: "applied", amount_fils: 3000, tax_lines: r1.tax_lines }
  // The refund basis is the recorded invoice (what the ERP posts under the model), which the drift check forces to equal the charge: a refund of all of it is the charge.
  const fullFils = built.mixed_inclusive.charged
  const r2 = refund("mixed_inclusive", "ref_synth_02", fullFils / 1000); rows.push(row(r2, [invoicedEventId(built.mixed_inclusive.order.id), cap2.event_id]))
  exp.events[r2.event_id] = { expect_state: "applied", amount_fils: fullFils, note: "all of the original invoice (its recorded lines and the ERP model of its VAT), which equals the charge; credited net, VAT and gross reconcile to the invoice. A refund above it would be refund_exceeds_invoice", tax_lines: r2.tax_lines }
  // A plain cancellation of an unpaid invoice (the amount-aware cancel wire is Core #389, not on main, and is not in this file).
  const cancel = ok<any>(buildCancelledEvent({ id: built.inclusive_zero_exempt.order.id, currency_code: "bhd", canceled_at: "2026-12-21T08:00:00Z" }, { timeZone: TZ }))
  rows.push(row(cancel, [invoicedEventId(built.inclusive_zero_exempt.order.id)]))
  exp.events[cancel.event_id] = { expect_state: "applied", note: "plain full cancellation of an unpaid invoice" }
  // Held by Core: no row, because Core never sends them.
  for (const k of ["held_mixed_delivery", "held_total_drift", ...HALF.filter((h) => !(halfOk as readonly string[]).includes(h))] as const) {
    const { order } = medusaOrder(SCENARIOS[k])
    const b: any = buildInvoicedEvent(order, { timeZone: TZ, vatRegistered: true, lineTaxClass: true })
    exp.held_by_core_never_sent[k] = b.ok ? "NOT HELD (unexpected)" : b.reason
  }
  exp.notes.push(
    "Per-invoice `invoice_total_fils_expected_by_core` is Core's model of the ERP total (net prices, VAT = 10.00 percent of the standard-rated nets, rounded half up once). The ERP result's grand total should equal it and equal `charged_fils`.",
    "Core sends prices_include_tax false on these invoices: line prices are net of VAT. Core does not use the ERP gross-price mode; the invoices Core cannot make exact with net prices are held (held_total_drift).",
    "Half-fil cases (`half_fil_bench`): the ERP rounding of the whole VAT row (half up, once) is Core's UNPROVEN model (B1). Post each invoice on a real ledger: the ERP grand total must equal `core_model_grand_total_fils`; if it equals one of `grand_total_fils_if_assumption_wrong`, the assumption is disproven and SEDRA_ERP_LINE_TAX_CLASS must stay OFF. Core's own specs reuse the model and cannot prove it.",
    "The refund of each invoice is split over the ORIGINAL invoice (recorded lines plus the VAT model above): the credited net, VAT and gross of all refunds sum to the invoice's.",
    "Not covered: amount-aware cancellation (Core #389 unmerged), a business without VAT registration, 503 holds.",
  )
  return { rows, exp }
}

const jsonl = (rows: Row[]) => [JSON.stringify({ exchange: 1, synthetic: true, source: "sfoulad/sedra foulad/apps/backend erp-line-tax-conformance.unit.spec.ts: Core builders, flag on, Medusa-computed totals; not an outbox dump; synthetic" }), ...rows.map((r) => JSON.stringify(r))].join("\n") + "\n"

// The harness rules of core-exchange-bridge.md section 1, checked here as well (the ERP checker tools/core-exchange-check.py is the authority).
function harnessProblems(text: string): string[] {
  const out: string[] = []
  const lines = text.split("\n"); if (lines.pop() !== "") out.push("no trailing newline")
  const head = JSON.parse(lines[0])
  if (head.synthetic !== true || head.exchange !== 1) out.push("header")
  const seen = new Set<string>()
  for (const [i, l] of lines.slice(1).entries()) {
    if (!l || Buffer.byteLength(l) > 1_000_000) out.push(`row ${i}: empty or too large`)
    const r = JSON.parse(l)
    if (Object.keys(r).sort().join() !== "depends_on,envelope,event_id,payload,type") out.push(`row ${i}: keys`)
    if (!/^[A-Za-z0-9_.:-]{8,96}$/.test(r.event_id) || r.event_id !== r.payload.event_id || r.type !== r.payload.type) out.push(`row ${i}: ids`)
    if (seen.has(r.event_id)) out.push(`row ${i}: duplicate`)
    for (const d of r.depends_on) if (!seen.has(d)) out.push(`row ${i}: depends_on ${d} not earlier`)
    seen.add(r.event_id)
    if (/secret|password|token|api.?key|private.?key|signing.?key|signature|authorization|credential|bearer/i.test(Object.keys(r.payload).join(" ") + Object.keys(r.envelope).join(" "))) out.push(`row ${i}: credential-looking key`)
  }
  return out
}

describe("Core line-tax conformance exchange for the ERP recorded-exchange bridge", () => {
  const { rows, exp } = produce()
  const text = jsonl(rows)
  const expText = JSON.stringify(exp, null, 2) + "\n"

  it("is well formed under the bridge format and every payload passes Core's own contract mirror", () => {
    expect(harnessProblems(text)).toEqual([])
    for (const r of rows) expect(erpContractViolation(r.payload)).toBeNull()
    expect(rows.filter((r) => r.type === "order.invoiced").length).toBe(4 + Object.keys(exp.events).filter((k) => exp.events[k].half_fil_bench).length)
  })
  it("the held scenarios produce no row, with their reasons", () => {
    for (const [k, why] of Object.entries(exp.held_by_core_never_sent)) { expect(["held_mixed_delivery_tax", "held_total_drift"]).toContain(why); expect(text).not.toContain(`order_synth_${k}`) }
    expect(exp.held_by_core_never_sent.held_mixed_delivery).toBe("held_mixed_delivery_tax")
    expect(exp.held_by_core_never_sent.held_total_drift).toBe("held_total_drift")
  })
  it("every invoice states a class and rate on every line, with ONE delivery line, and the ERP total Core models equals the charge", () => {
    for (const r of rows.filter((x) => x.type === "order.invoiced")) {
      expect(r.payload.prices_include_tax).toBe(false)
      for (const l of r.payload.lines) { expect(["standard", "zero", "exempt"]).toContain(l.tax_class); expect(l.rate).toMatch(/^(10\.00|0\.00)$/) }
      expect(r.payload.lines.filter((l: any) => l.sku === DELIVERY_SKU).length).toBeLessThanOrEqual(1)
      const e = exp.events[r.event_id]
      expect(e.invoice_total_fils_expected_by_core).toBe(e.charged_fils)
    }
  })
  it("matches the committed fixture files (SEDRA_WRITE_FIXTURES=1 regenerates them on purpose)", () => {
    if (WRITE) { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(EXCHANGE, text); fs.writeFileSync(EXPECT, expText) }
    expect(fs.readFileSync(EXCHANGE, "utf8")).toBe(text)
    expect(fs.readFileSync(EXPECT, "utf8")).toBe(expText)
    // The copy ERP fetches by the bridge's path convention (foulad/qa/erp-exchange/<flow>.jsonl) is the same file.
    const COPY = path.resolve(__dirname, "..", "..", "..", "..", "..", "..", "qa", "erp-exchange", "line-tax-mixed.jsonl")
    if (WRITE) { fs.mkdirSync(path.dirname(COPY), { recursive: true }); fs.writeFileSync(COPY, text) }
    expect(fs.readFileSync(COPY, "utf8")).toBe(text)
  })
})
