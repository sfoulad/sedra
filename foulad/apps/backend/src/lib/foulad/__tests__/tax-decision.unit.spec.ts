jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../erp/hooks", () => ({ afterMerchantDetailsChanged: jest.fn(async () => undefined) }))
import { Modules } from "@medusajs/framework/utils"
import { businessDateOf, decideVat, decideVatNow, profileVatOf } from "../tax-decision"
import { chargesVat, registeredLines, vatStatusOn, vatTaxLines } from "../vat"
import SedraVatTaxProvider from "../../../modules/tax-sedra/service"
import { buildInvoicedEvent, buildRefundedEvent, buildReturnedEvent } from "../erp/events"
import { syncTaxDateFlips } from "../tax-date-sync"
import { afterMerchantDetailsChanged } from "../erp/hooks"

/**
 * The one VAT decision (owner decision on finding (d) of #328). Rule for a registration without effective_from:
 * supplies (checkout, orders, ERP) treat it as registered from the beginning (existing behaviour); expenses treat it as
 * UNKNOWN (owner decision 2026-12-05). A future start is scheduled (no VAT); a deregistered business is not charged after
 * its end date. Unknown is never treated as registered or as unregistered.
 */
const T = (vat: any, timezone?: string) => ({ id: "ten_1", ...(timezone ? { timezone } : {}), settings: { vat } })
const NUM = "200000000000003"

describe("decideVat: supply basis", () => {
  it("never registered", () => {
    expect(decideVat(T(undefined), "2026-12-11")).toMatchObject({ registered: false, status: "not_registered", reason: "never_registered" })
    expect(decideVat(T({ registered: false }), "2026-12-11")).toMatchObject({ registered: false, status: "not_registered" })
  })

  it("a plain flag without dates is registered for every date (existing businesses keep their behaviour)", () => {
    for (const d of ["2020-01-01", "2026-12-11", "2030-01-01"]) expect(decideVat(T({ registered: true, number: NUM }), d)).toMatchObject({ registered: true, status: "registered", reason: null })
  })

  it("before, on and after effective_from", () => {
    const t = T({ registered: true, number: NUM, effective_from: "2026-12-15" })
    expect(decideVat(t, "2026-12-14")).toMatchObject({ registered: false, status: "scheduled", reason: "before_effective_from" })
    expect(decideVat(t, "2026-12-15")).toMatchObject({ registered: true, status: "registered" })
    expect(decideVat(t, "2027-06-01")).toMatchObject({ registered: true, status: "registered" })
  })

  it("deregistration: registered up to and including effective_to, deregistered after (not because a flag is set)", () => {
    const t = T({ registered: false, effective_from: "2024-01-01", effective_to: "2026-06-30" })
    expect(decideVat(t, "2026-06-30")).toMatchObject({ registered: true, status: "registered" })
    expect(decideVat(t, "2026-07-01")).toMatchObject({ registered: false, status: "deregistered", reason: "after_effective_to" })
    expect(decideVat(t, "2023-12-31")).toMatchObject({ registered: false, status: "scheduled" })
    // a future deregistration date: still registered until then even though the flag is already off
    expect(decideVat(T({ registered: false, effective_from: "2024-01-01", effective_to: "2027-01-31" }), "2026-12-11")).toMatchObject({ registered: true })
    // deregistered with no recorded start (legacy): registered from the beginning up to effective_to
    const legacy = T({ registered: false, effective_to: "2026-06-30" })
    expect(decideVat(legacy, "2026-06-30").registered).toBe(true)
    expect(decideVat(legacy, "2026-07-01")).toMatchObject({ registered: false, status: "deregistered" })
  })

  it("malformed dates read as not recorded, an invalid as_of is unknown", () => {
    expect(decideVat(T({ registered: true, effective_from: "soon" }), "2026-12-11").registered).toBe(true)
    expect(decideVat(T({ registered: true }), "nope")).toMatchObject({ registered: null, status: "unknown" })
  })
})

describe("decideVat: expense basis keeps the unknown rule", () => {
  it("a registration without a start is unknown (null), never registered and never silently unregistered", () => {
    const d = decideVat(T({ registered: true, number: NUM }), "2026-12-11", { basis: "expense" })
    expect(d).toMatchObject({ registered: null, status: "unknown", reason: "effective_from_unknown" })
    expect(vatStatusOn(T({ registered: true, number: NUM }), "2026-12-11")).toMatchObject({ registered: false, reason: "effective_from_unknown" })
  })
  it("with dates it agrees with the supply basis", () => {
    const t = T({ registered: true, number: NUM, effective_from: "2026-01-01" })
    for (const d of ["2025-12-31", "2026-01-01", "2026-12-11"]) expect(decideVat(t, d, { basis: "expense" }).registered).toBe(decideVat(t, d).registered)
  })
})

describe("accounting timezone", () => {
  const t = T({ registered: true, number: NUM, effective_from: "2026-12-12" })
  it("Bahrain is the default; the date follows the business zone", () => {
    const at = new Date("2026-12-11T21:30:00Z") // 00:30 on the 12th in Bahrain
    expect(businessDateOf({}, at)).toBe("2026-12-12")
    expect(decideVatNow(t, at)).toMatchObject({ registered: true, as_of: "2026-12-12" })
    expect(decideVatNow({ ...t, timezone: "UTC" }, at)).toMatchObject({ registered: false, status: "scheduled", as_of: "2026-12-11" })
    expect(decideVatNow(t, new Date("2026-12-11T20:59:00Z"))).toMatchObject({ registered: false, status: "scheduled" })
  })
})

describe("checkout, carts, orders and manual orders (the Sedra tax provider)", () => {
  const NOW = new Date("2026-12-11T09:00:00Z")
  const rows = [
    { id: "p_reg", settings: { vat: { registered: true, number: NUM, effective_from: "2026-01-01" } } },
    { id: "p_sched", settings: { vat: { registered: true, number: NUM, effective_from: "2027-01-01" } } },
    { id: "p_dereg", settings: { vat: { registered: false, effective_from: "2024-01-01", effective_to: "2026-06-30" } } },
    { id: "p_flag", settings: { vat: { registered: true, number: NUM } } },
    { id: "p_none", settings: {} },
  ]
  it("charges only the businesses registered on the supply date", async () => {
    const pg = { raw: jest.fn(async () => ({ rows })) }
    const r = await registeredLines(pg, rows.map((x) => x.id), [], NOW)
    expect([...r.products].sort()).toEqual(["p_flag", "p_reg"])
    expect((r as any).unknown).toBeUndefined()
    const rate = { id: "txr", rate: 10, name: "VAT", code: "VAT" }
    const lines = vatTaxLines(rows.map((x) => ({ line_item: { id: `li_${x.id}`, product_id: x.id }, rates: [rate] })), [], r, "tp_sedra_vat")
    expect(lines.map((l: any) => l.line_item_id).sort()).toEqual(["li_p_flag", "li_p_reg"])
  })

  it("the provider is the single tax path for cart totals, order creation and manual orders: scheduled and deregistered lines get no VAT", async () => {
    const cradle = { __pg_connection__: {}, logger: { error: jest.fn() } }
    const lookup = async (_pg: any, pids: string[]) => ({ products: new Set(pids.filter((p) => p === "p_reg")), shipping: new Set<string>(), unknown: new Set<string>() })
    const p = new SedraVatTaxProvider(cradle, undefined, lookup as any)
    const rate = { id: "txr", rate: 10, name: "VAT", code: "VAT" }
    const out: any[] = await p.getTaxLines(["p_reg", "p_sched", "p_dereg"].map((id) => ({ line_item: { id, product_id: id }, rates: [rate] })) as any, [], {} as any)
    expect(out.map((l) => l.line_item_id)).toEqual(["p_reg"])
  })

  it("an unknown registration fails the calculation visibly (never VAT, never silently none)", async () => {
    const lookup = async () => ({ products: new Set<string>(), shipping: new Set<string>(), unknown: new Set(["p_x"]) })
    const p = new SedraVatTaxProvider({ __pg_connection__: {}, logger: { error: jest.fn() } }, undefined, lookup as any)
    await expect(p.getTaxLines([{ line_item: { id: "li", product_id: "p_x" }, rates: [] }] as any, [], {} as any)).rejects.toMatchObject({ details: { reason: "tax_registration_unknown" } })
  })

  it("charges_vat on the public tenant read follows the decision", async () => {
    const c = { resolve: () => ({ listTaxRegions: async () => [{ provider_id: "tp_sedra_vat" }] }) }
    expect(await chargesVat(c, T({ registered: true, number: NUM, effective_from: "2999-01-01" }))).toBe(false)
    expect(await chargesVat(c, T({ registered: true, number: NUM }))).toBe(true)
    expect(await chargesVat(c, T({ registered: false, effective_from: "2020-01-01", effective_to: "2021-01-01" }))).toBe(false)
  })
})

describe("what Core sends to the ledger", () => {
  it("the profile carries the decision for today: a scheduled registration is not sent as registered, a started one is", () => {
    const now = new Date("2026-12-11T09:00:00Z")
    expect(profileVatOf(T({ registered: true, number: NUM, effective_from: "2026-12-12" }), now)).toEqual({ registered: false, number: NUM })
    expect(profileVatOf(T({ registered: true, number: NUM, effective_from: "2026-12-11" }), now)).toEqual({ registered: true, number: NUM })
    expect(profileVatOf(T({ registered: true, number: NUM }), now)).toEqual({ registered: true, number: NUM })
    expect(profileVatOf(T({ registered: false, effective_from: "2024-01-01", effective_to: "2026-06-30" }), now).registered).toBe(false)
  })
})

describe("refunds and corrections keep the original treatment", () => {
  const order = (tax: number) => ({
    id: "order_1", currency_code: "bhd", created_at: "2026-03-01T10:00:00Z", total: 110, items: [{ id: "li_1", quantity: 1, subtotal: 100, tax_total: tax, discount_subtotal: 0, variant_sku: "SKU1", title: "A" }], shipping_methods: [],
  })
  it("registered at sale, deregistered before the refund: the sale date decision is registered, the invoice carries the original tax, the refund event has no tax recomputation", () => {
    const t = T({ registered: false, effective_from: "2024-01-01", effective_to: "2026-06-30" })
    expect(decideVat(t, "2026-03-01").registered).toBe(true) // sale date
    expect(decideVatNow(t, new Date("2026-12-11T09:00:00Z")).registered).toBe(false) // refund date
    const inv: any = buildInvoicedEvent(order(10), { timeZone: "Asia/Bahrain", vatRegistered: decideVat(t, "2026-03-01").registered === true })
    expect(inv.core).toMatchObject({ vat_registered: true, item_tax_total: 10, expected_invoice_total: 110 })
    const refund: any = buildRefundedEvent({ id: "ref_1", amount: 110, created_at: "2026-12-11T09:00:00Z" }, "order_1", "bhd", { timeZone: "Asia/Bahrain" })
    expect(refund.event).toMatchObject({ amount: 110 })
    expect(Object.keys(refund.event).sort()).toEqual(["amount", "date", "event_id", "order_id", "type"])
    const ret: any = buildReturnedEvent(order(10), { id: "ret_1", items: [{ item_id: "li_1", quantity: 1 }], received_at: "2026-12-11T09:00:00Z" }, { timeZone: "Asia/Bahrain" })
    expect(JSON.stringify(ret.event)).not.toMatch(/vat|tax/i)
  })
  it("unregistered at sale, registered before the refund: the sale had no VAT and still has none", () => {
    const t = T({ registered: true, number: NUM, effective_from: "2026-09-01" })
    expect(decideVat(t, "2026-03-01")).toMatchObject({ registered: false, status: "scheduled" }) // sale date
    expect(decideVatNow(t, new Date("2026-12-11T09:00:00Z")).registered).toBe(true) // refund date
    const inv: any = buildInvoicedEvent(order(0), { timeZone: "Asia/Bahrain", vatRegistered: decideVat(t, "2026-03-01").registered === true })
    expect(inv.core).toMatchObject({ vat_registered: false, item_tax_total: 0 })
    const refund: any = buildRefundedEvent({ id: "ref_2", amount: 100, created_at: "2026-12-11T09:00:00Z" }, "order_1", "bhd", { timeZone: "Asia/Bahrain" })
    expect(refund.event.amount).toBe(100)
  })
})

describe("the tax-date sync reconciles instead of matching a date", () => {
  const NOW = new Date("2026-12-11T09:00:00Z")
  const run = async (rows: any[], hookFails: string[] = []) => {
    const raws: any[] = []
    const logger = { error: jest.fn(), info: jest.fn() }
    const pg = { raw: jest.fn(async (sql: string, b?: any[]) => (/^\s*select id, timezone/.test(sql) ? { rows } : (raws.push({ sql, b }), { rows: [] }))) }
    const c = { resolve: (k: string) => (k === Modules.TAX ? { listTaxRegions: async () => [] } : k === "__pg_connection__" ? pg : logger) }
    ;(afterMerchantDetailsChanged as jest.Mock).mockReset().mockImplementation(async (_c: any, id: string) => { if (hookFails.includes(id)) throw new Error("boom") })
    const r = await syncTaxDateFlips(c, NOW)
    return { r, raws, logger, hook: (afterMerchantDetailsChanged as jest.Mock).mock.calls.map((x) => x[1]) }
  }
  const row = (id: string, vat: any, extra: any = {}) => ({ id, timezone: null, settings: { vat, ...extra } })

  it("acts on a mismatch between the decision now and the last synced decision, and stores the new synced decision", async () => {
    const started = row("ten_a", { registered: true, number: NUM, effective_from: "2026-12-11" }, { vat_synced: { registered: false } }) // started today, ledger still has false
    const same = row("ten_b", { registered: true, number: NUM, effective_from: "2026-01-01" }, { vat_synced: { registered: true } })
    const { r, hook, raws } = await run([started, same])
    expect(r).toEqual({ businesses: 2, changed: 1, failed: 0 })
    expect(hook).toEqual(["ten_a"])
    expect(raws.map((x) => x.b[1])).toEqual(["ten_a"])
    expect(JSON.parse(raws[0].b[0])).toMatchObject({ registered: true })
  })

  it("recovers a missed run: a registration that started days ago and was never synced is still reconciled", async () => {
    const missed = row("ten_m", { registered: true, number: NUM, effective_from: "2026-12-01" }, { vat_synced: { registered: false } })
    expect((await run([missed])).hook).toEqual(["ten_m"])
  })

  it("a business never synced before: the recorded flag is what the ledger last had; no action when the decision agrees, one baseline write", async () => {
    const legacy = row("ten_l", { registered: true, number: NUM })
    const { r, hook, raws } = await run([legacy])
    expect(r.changed).toBe(0)
    expect(hook).toEqual([])
    expect(raws).toHaveLength(1)
    const scheduled = row("ten_s", { registered: true, number: NUM, effective_from: "2027-01-01" }) // flag true, decision false: the ledger must be told
    expect((await run([scheduled])).hook).toEqual(["ten_s"])
  })

  it("one business failing never stops the later ones; the failure is logged under the alert tag and counted", async () => {
    const a = row("ten_1", { registered: true, number: NUM, effective_from: "2026-12-11" }, { vat_synced: { registered: false } })
    const b = row("ten_2", { registered: true, number: NUM, effective_from: "2026-12-11" }, { vat_synced: { registered: false } })
    const { r, hook, logger } = await run([a, b], ["ten_1"])
    expect(hook).toEqual(["ten_1", "ten_2"])
    expect(r).toMatchObject({ failed: 1, changed: 1 })
    expect(logger.error.mock.calls.some((x: any[]) => String(x[0]).includes("tax_date_sync_failed business=ten_1"))).toBe(true)
  })

  it("uses each business's own timezone", async () => {
    // 2026-12-11T21:30Z is already the 12th in Bahrain but still the 11th in UTC
    const at = new Date("2026-12-11T21:30:00Z")
    const mk = (tz: string | null) => row("ten_z", { registered: true, number: NUM, effective_from: "2026-12-12" }, { vat_synced: { registered: false } })
    const pgRows = [{ ...mk(null), timezone: "UTC" }]
    const calls: string[] = []
    const logger = { error: jest.fn(), info: jest.fn() }
    const pg = { raw: jest.fn(async (sql: string) => (/^\s*select id, timezone/.test(sql) ? { rows: pgRows } : { rows: [] })) }
    const c = { resolve: (k: string) => (k === Modules.TAX ? { listTaxRegions: async () => [] } : k === "__pg_connection__" ? pg : logger) }
    ;(afterMerchantDetailsChanged as jest.Mock).mockReset().mockImplementation(async (_c: any, id: string) => { calls.push(id) })
    await syncTaxDateFlips(c, at)
    expect(calls).toEqual([]) // UTC business: still the 11th, still scheduled, decision equals the synced false
    pgRows[0].timezone = "Asia/Bahrain"
    await syncTaxDateFlips(c, at)
    expect(calls).toEqual(["ten_z"])
  })
})
