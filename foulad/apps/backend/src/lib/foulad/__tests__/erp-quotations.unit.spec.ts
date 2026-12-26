import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { TENANT_MODULE } from "../../../modules/tenant"

jest.mock("../scope", () => ({ TenantScope: { tenantOfProduct: jest.fn(), tenantOfSalesChannel: jest.fn() } }))
import { TenantScope } from "../scope"
import { classifyResponse, erpQuotationDocument, reconcileQuotations, siteStatus } from "../erp/client"
import { erpContractViolation } from "../erp/events"
import { quotationContractViolation } from "../erp/quotation-contract"
import {
  convertQuotation, getQuotation, listQuotations, markQuotationLost, quotationPdf, quotationPdfLink, resetQuoteSupportCache, saveQuotation, sendQuotation, typedMoney, viewOf, type QuoteCtx, type QuoteDeps,
} from "../erp/quotations"
import { getCapability } from "../registry"
import "../capabilities/finance-quotations"

const CFG = { url: "https://erp.test", keyId: "k", secret: "s", timeoutMs: 1000 }
const ENV = {} as NodeJS.ProcessEnv
const T = "ten_1"
const OTHER = "ten_2"
const NOW = new Date("2026-12-05T10:00:00Z")
let seq = 0
const IDS = ["quo_" + "a".repeat(20), "quo_" + "b".repeat(20), "quo_" + "c".repeat(20), "quo_" + "d".repeat(20)]

const supported = async () => ({ kind: "ok" as const, status: { business_id: "sbtest0001", company: "C", currency: "BHD", schema: true, profile_version: 1, capabilities: ["quotations.v1"], event_types: ["quotation.upserted"] } })
const oldErp = async () => ({ kind: "ok" as const, status: { business_id: "sbtest0001", company: "C", currency: "BHD", schema: true, profile_version: 1 } })
const unreadable = async () => ({ kind: "retryable" as const, reason: "network", status: null })

/** A fake container: the ERP module (businesses and outbox), the tenant module, the private document store and the few SQL reads the code makes. */
function world(opts: { state?: string; test?: boolean; customers?: Record<string, string>; rows?: any[] } = {}) {
  const outbox: any[] = opts.rows ?? []
  const atts: any[] = []
  const biz = opts.state === "none" ? [] : [{ tenant_id: T, erp_business_id: "sbtest0001", state: opts.state ?? "ready" }]
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : v && typeof v === "object" ? true : r[k] === v))
  const erp = {
    listErpBusinesses: async () => biz,
    listErpOutboxEvents: async (f: any, o: any = {}) => {
      const rows = outbox.filter((r) => match(r, f))
      return o.order?.created_at === "DESC" ? [...rows].reverse().slice(0, o.take ?? 100) : rows.slice(0, o.take ?? 100)
    },
    createErpOutboxEvents: async (d: any) => {
      if (outbox.some((x) => x.event_id === d.event_id)) throw new Error("unique")
      const row = { id: `erpo_${++seq}`, created_at: new Date(NOW.getTime() + seq * 1000), meta: null, last_error_reason: null, erp_document: null, attempts: 0, ...d }
      outbox.push(row)
      return row
    },
    updateErpOutboxEvents: async (u: any) => { const r = outbox.find((x) => x.id === u.id); Object.assign(r, u); return r },
  }
  const pay = {
    listPaymentAttachments: async (f: any) => atts.filter((a) => Object.entries(f).every(([k, v]) => a[k] === v)),
    createPaymentAttachments: async (a: any) => { const row = { id: `payatt_${atts.length}`, ...a }; atts.push(row); return row },
  }
  const graph = async ({ entity, filters }: any) => {
    if (entity === "product_variant") return { data: filters.id === "var_own" ? [{ id: "var_own", sku: "SKU-1", product_id: "prod_own" }] : filters.id === "var_foreign" ? [{ id: "var_foreign", sku: "SKU-X", product_id: "prod_foreign" }] : [] }
    if (entity === "customer") return { data: [{ id: filters.id, first_name: "Ali", last_name: "K", metadata: {}, addresses: [] }] }
    if (entity === "product") return { data: [{ id: filters.id, title: "Widget", metadata: {}, categories: [], variants: [{ id: "var_own", sku: "SKU-1", title: "Default", manage_inventory: false }] }] }
    if (entity === "order") return { data: filters.id === "ord_own_000001" ? [{ id: filters.id, sales_channel_id: "sc_own", customer_id: "cus_1" }] : filters.id === "ord_other_00001" ? [{ id: filters.id, sales_channel_id: "sc_other", customer_id: "cus_1" }] : filters.id === "ord_cus2_00001" ? [{ id: filters.id, sales_channel_id: "sc_own", customer_id: "cus_2" }] : [] }
    return { data: [] }
  }
  const raw = async (sql: string, args: any[]) => {
    if (sql.includes("foulad_tenant_foulad_tenant_customer_customer")) return { rows: opts.customers?.[args[0]] ? [{ foulad_tenant_id: opts.customers[args[0]] }] : [] }
    if (sql.includes("last_error_reason = 'http_422:invalid'")) return { rows: outbox.filter((r) => r.tenant_id === args[0] && r.status === "failed_permanent" && r.last_error_reason === "http_422:invalid").slice(0, 1) }
    if (sql.includes("group by source_id")) {
      const heads = new Map<string, Date>()
      for (const r of outbox.filter((x) => x.tenant_id === args[0] && String(x.type).startsWith("quotation.") && /^quo_[a-f0-9]{20}$/.test(x.source_id))) heads.set(r.source_id, new Date(Math.max(heads.get(r.source_id)?.getTime() ?? 0, r.created_at.getTime())))
      let list = [...heads].map(([id, at]) => ({ id, at: at.toISOString().replace("Z", "000Z") })).sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1))
      if (sql.includes("having")) { const [at, id] = args.slice(2, 4); list = list.filter((h) => h.at < at || (h.at === at && h.id < id)) }
      return { rows: list.slice(0, args[args.length - 1]) }
    }
    return { rows: [] }
  }
  const c = {
    resolve: (k: string) => {
      if (k === ERP_MODULE) return erp
      if (k === MERCHANT_PAYMENTS_MODULE) return pay
      if (k === TENANT_MODULE) return { listTenants: async () => [{ id: T, timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { test_business: opts.test !== false } }] }
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw }
      if (k === ContainerRegistrationKeys.QUERY) return { graph }
      if (k === "logger") return { info() {}, warn() {} }
      throw new Error("not registered " + k)
    },
  }
  return { c, outbox, atts }
}

const qrows = (w: { outbox: any[] }) => w.outbox.filter((r) => String(r.type).startsWith("quotation."))
const ctx = (w: ReturnType<typeof world>): QuoteCtx => ({ container: w.c, tenantId: T, actor: { type: "user", id: "usr_1" }, requestId: "req_12345678" })
const D = (over: Partial<QuoteDeps> = {}): QuoteDeps => ({ env: ENV, config: CFG, status: supported, now: () => NOW, newId: () => IDS[0], ...over })
const input = (over: any = {}) => ({ customer_name: "Prospect Co", valid_until: "2026-12-19", lines: [{ description: "Installation", qty: 1, price: "20.000", tax_class: "zero" }, { variant_id: "var_own", qty: "2", price: "4.995" }], ...over })
const erpState = (over: any = {}) => ({
  quotation_id: IDS[0], document: "SAL-QTN-2026-00001", version: 1, status: "draft", erp_status: "Draft", docstatus: 0, currency: "BHD", date: "2026-12-05", valid_until: "2026-12-19",
  net_total: "29.990", vat_total: "0.999", grand_total: "30.989", lines: [{ sku: "SKU-1", description: "Widget", qty: "2", price: "4.995", amount: "9.990" }], taxes: [{ description: "Bahrain VAT 10%", amount: "0.999" }], order_id: null, invoice: null, ...over,
})
const apply = (row: any, state?: any) => { row.status = "applied"; row.erp_document = state?.document ?? "SAL-QTN-2026-00001"; if (state) row.meta = { ...(row.meta ?? {}), erp_result: state } }

beforeEach(() => {
  resetQuoteSupportCache()
  ;(TenantScope.tenantOfProduct as jest.Mock).mockImplementation(async (_c: any, p: string) => (p === "prod_own" ? T : p === "prod_foreign" ? OTHER : null))
  ;(TenantScope.tenantOfSalesChannel as jest.Mock).mockImplementation(async (_c: any, s: string) => (s === "sc_own" ? T : s === "sc_other" ? OTHER : null))
})

describe("the event contract mirrored in Core", () => {
  const up = { type: "quotation.upserted", event_id: "quo_aaaa1111:v1", quotation_id: "quo_x", version: 1, customer_id: "cus_1", date: "2026-12-05", valid_until: "2026-12-19", lines: [{ sku: "S", qty: 2, price: 4.995 }, { description: "Setup", qty: 1, price: 5, tax_class: "exempt" }], notes: "Net 14 days\nThanks" }
  it("accepts valid events of all four types, through erpContractViolation too", () => {
    for (const ev of [up, { type: "quotation.sent", event_id: "quo_x:sent:v1", quotation_id: "quo_x", version: 1 }, { type: "quotation.lost", event_id: "quo_x:lost", quotation_id: "quo_x", reason: "Price" }, { type: "quotation.converted", event_id: "quo_x:converted", quotation_id: "quo_x", order_id: "ord_00000001", date: "2026-12-06" }]) {
      expect(quotationContractViolation(ev)).toBeNull()
      expect(erpContractViolation(ev)).toBeNull()
    }
  })
  it.each([
    ["totals are not accepted", { total: 1 }], ["a VAT amount is not accepted", { vat_total: 1 }], ["no version", { version: undefined }], ["both customer and walk-in", { walkin_key: "w1" }], ["valid_until before the date", { valid_until: "2026-12-01" }],
    ["a bad date", { date: "05/12/2026" }], ["no lines", { lines: [] }], ["sku and description together", { lines: [{ sku: "A", description: "b", qty: 1, price: 1 }] }], ["a tax class on a product line", { lines: [{ sku: "A", tax_class: "zero", qty: 1, price: 1 }] }],
    ["4 decimal places", { lines: [{ sku: "A", qty: 1, price: 1.2345 }] }], ["zero quantity", { lines: [{ sku: "A", qty: 0, price: 1 }] }], ["markup in a description", { lines: [{ description: "<b>x</b>", qty: 1, price: 1 }] }], ["markup in notes", { notes: "<script>" }],
  ])("rejects: %s", (_n, patch) => {
    expect(quotationContractViolation({ ...up, ...patch })).not.toBeNull()
    expect(erpContractViolation({ ...up, ...patch })).not.toBeNull()
  })
  it("the new types are valid outbox types only through the migration (the model enum lists them)", () => {
    const m = require("fs").readFileSync(require("path").join(__dirname, "../../../modules/erp/models/erp-outbox-event.ts"), "utf8")
    for (const t of ["quotation.upserted", "quotation.sent", "quotation.lost", "quotation.converted"]) expect(m).toContain(`"${t}"`)
  })
})

describe("the ERP client additions", () => {
  it("carries the quotation block of an applied answer (ERP's totals) and nothing else new", () => {
    const o: any = classifyResponse(200, { message: { ok: true, document: "SAL-QTN-1", duplicate: false, quotation: { grand_total: "30.989", status: "draft" } } })
    expect(o).toMatchObject({ kind: "applied", document: "SAL-QTN-1", result: { grand_total: "30.989" } })
    expect(classifyResponse(200, { ok: true, document: "ACC-SINV-1" })).toEqual({ kind: "applied", document: "ACC-SINV-1", status: 200, duplicate: false })
  })
  it("reads event_types and capabilities from status when ERP reports them", async () => {
    const f = async () => ({ status: 200, text: async () => JSON.stringify({ message: { ok: true, business_id: "sbtest0001", company: "C", currency: "BHD", schema: true, profile_version: 2, capabilities: ["quotations.v1"], event_types: ["quotation.upserted", 5] } }) })
    const s: any = await siteStatus(CFG, "sbtest0001", { fetchImpl: f as any })
    expect(s.status).toMatchObject({ capabilities: ["quotations.v1"], event_types: ["quotation.upserted"] })
    const old: any = await siteStatus(CFG, "sbtest0001", { fetchImpl: (async () => ({ status: 200, text: async () => JSON.stringify({ ok: true, business_id: "sbtest0001", schema: true }) })) as any })
    expect(old.status.capabilities).toBeUndefined()
  })
  it("reconcileQuotations sends only quotation_ids (deduplicated) and parses the states", async () => {
    let body: any = null
    const f = async (_u: string, init: any) => { body = JSON.parse(init.body.toString()); return { status: 200, text: async () => JSON.stringify({ ok: true, found: {}, missing: [], quotations: { [IDS[0]]: erpState() }, missing_quotations: [IDS[1]] }) } }
    const r: any = await reconcileQuotations(CFG, "sbtest0001", [IDS[0], IDS[0], IDS[1]], { fetchImpl: f as any })
    expect(body).toEqual({ quotation_ids: [IDS[0], IDS[1]] })
    expect(r).toMatchObject({ kind: "ok", missing: [IDS[1]] })
    expect(r.quotations[IDS[0]].grand_total).toBe("30.989")
    expect(await reconcileQuotations(CFG, "sbtest0001", [], {})).toEqual({ kind: "ok", quotations: {}, missing: [] })
    const old: any = await reconcileQuotations(CFG, "sbtest0001", [IDS[0]], { fetchImpl: (async () => ({ status: 422, text: async () => '{"ok":false,"error":"invalid"}' })) as any })
    expect(old).toMatchObject({ kind: "permanent", reason: "http_422" })
  })
  it("erpQuotationDocument addresses the quotation by id and kind, never by event id", async () => {
    let body: any = null
    const pdf = Buffer.from("%PDF-1.4 test")
    const sha = require("crypto").createHash("sha256").update(pdf).digest("hex")
    const f = async (_u: string, init: any) => { body = JSON.parse(init.body.toString()); return { status: 200, text: async () => JSON.stringify({ ok: true, document: "SAL-QTN-1", sha256: sha, pdf_base64: pdf.toString("base64") }) } }
    const r: any = await erpQuotationDocument(CFG, "sbtest0001", IDS[0], "ar", { fetchImpl: f as any })
    expect(body).toEqual({ quotation_id: IDS[0], kind: "quotation", language: "ar" })
    expect(r).toMatchObject({ kind: "issued", document: "SAL-QTN-1", sha256: sha })
    expect(await erpQuotationDocument(CFG, "sbtest0001", "bad id", "en", {})).toMatchObject({ kind: "invalid" })
  })
})

describe("typed amounts", () => {
  it("takes decimals with at most 3 places and refuses to round", () => {
    expect(typedMoney("4.995", "p")).toBe(4.995)
    expect(typedMoney(20, "p")).toBe(20)
    expect(typedMoney("0", "p", { zero: true })).toBe(0)
    for (const bad of ["4.9951", "-1", "abc", "", "1e3", NaN, "0"]) expect(() => typedMoney(bad as any, "p")).toThrow(/decimal|more than zero/)
  })
})

describe("availability and the capability check", () => {
  it.each([["none"], ["requested"], ["suspended"]])("ledger state %s: reads are the empty state, writes are 409 erp_not_active", async (state) => {
    const w = world({ state })
    expect(await listQuotations(w.c, T, {}, D())).toMatchObject({ available: false, reason: "erp_not_active", status: "beta", items: [], next_cursor: null, has_more: false })
    expect(await getQuotation(w.c, T, IDS[0], D())).toMatchObject({ available: false, reason: "erp_not_active", quotation: null })
    expect(await quotationPdfLink(w.c, T, IDS[0], "/b", D())).toMatchObject({ available: false, reason: "erp_not_active", pdf: null })
    await expect(saveQuotation(ctx(w), input(), D())).rejects.toMatchObject({ code: "conflict", status: 409, details: { reason: "erp_not_active" } })
    expect(w.outbox).toHaveLength(0)
  })
  it("a ledger is served whether or not it is a test business (never cut off); the kill switch gives the empty state", async () => {
    expect((await listQuotations(world({ test: false }).c, T, {}, D()) as any).reason).not.toBe("erp_not_active")
    expect(await listQuotations(world().c, T, {}, D({ env: { SEDRA_DISABLE_ERP_SYNC: "1" } as any }))).toMatchObject({ available: false, reason: "erp_not_active" })
  })
  it("an ERP that does not list the capability: reads empty with erp_capability_missing, writes 409, nothing is queued", async () => {
    const w = world()
    expect(await listQuotations(w.c, T, {}, D({ status: oldErp }))).toMatchObject({ available: false, reason: "erp_capability_missing", status: "beta", items: [] })
    expect(await getQuotation(w.c, T, IDS[0], D({ status: oldErp }))).toMatchObject({ available: false, reason: "erp_capability_missing" })
    for (const call of [
      () => saveQuotation(ctx(w), input(), D({ status: oldErp })), () => sendQuotation(ctx(w), IDS[0], D({ status: oldErp })), () => markQuotationLost(ctx(w), IDS[0], null, D({ status: oldErp })), () => convertQuotation(ctx(w), IDS[0], "ord_own_000001", D({ status: oldErp })),
    ]) await expect(call()).rejects.toMatchObject({ code: "conflict", status: 409, details: { reason: "erp_capability_missing", status: "beta" } })
    expect(w.outbox).toHaveLength(0)
  })
  it("status unreadable: an unknown-event-type refusal in the outbox marks the business erp_capability_missing; a readable status that reports the capability wins", async () => {
    const w = world({ rows: [{ id: "erpo_x", tenant_id: T, source_id: IDS[0], type: "quotation.upserted", status: "failed_permanent", last_error_reason: "http_422:invalid", payload: { version: 1 }, created_at: NOW, event_id: IDS[0] + ":v1" }] })
    expect(await listQuotations(w.c, T, {}, D({ status: unreadable }))).toMatchObject({ available: false, reason: "erp_capability_missing" })
    resetQuoteSupportCache()
    expect(await listQuotations(w.c, T, {}, D({ status: supported, reconcile: async () => ({ kind: "ok", quotations: {}, missing: [] }) }))).toMatchObject({ available: true })
  })
  it("status unreadable and no refusal on record: support is unknown and a write queues (the outbox settles it)", async () => {
    const w = world()
    const r = await saveQuotation(ctx(w), input({ lines: [{ description: "x", qty: 1, price: 1 }] }), D({ status: unreadable }))
    expect(r.quotation.status).toBe("pending")
    expect(w.outbox).toHaveLength(1)
  })
  it("the answer of the status check is cached for a minute", async () => {
    const w = world()
    const status = jest.fn(supported)
    await listQuotations(w.c, T, {}, D({ status, reconcile: async () => ({ kind: "ok", quotations: {}, missing: [] }) }))
    await listQuotations(w.c, T, {}, D({ status, reconcile: async () => ({ kind: "ok", quotations: {}, missing: [] }) }))
    expect(status).toHaveBeenCalledTimes(1)
  })
})

describe("saving a draft", () => {
  it("queues quotation.upserted with exactly what was typed: no number, no totals, no VAT amounts", async () => {
    const w = world()
    const r = await saveQuotation(ctx(w), input(), D())
    const row = qrows(w)[0]
    expect(row).toMatchObject({ type: "quotation.upserted", event_id: `${IDS[0]}:v1`, source_id: IDS[0], tenant_id: T, status: "pending", actor_type: "user", actor_id: "usr_1" })
    expect(row.payload).toEqual({
      type: "quotation.upserted", event_id: `${IDS[0]}:v1`, quotation_id: IDS[0], version: 1, walkin_key: `walkin_${IDS[0]}`, customer_name: "Prospect Co", date: "2026-12-05", valid_until: "2026-12-19",
      lines: [{ description: "Installation", qty: 1, price: 20, tax_class: "zero" }, { sku: "SKU-1", qty: 2, price: 4.995 }], notes: null,
    })
    expect(row.depends_on).toEqual(["prd_var_own:v1"])
    expect(JSON.stringify(row.payload)).not.toMatch(/total|vat_amount|number|grand/)
    expect(erpContractViolation(row.payload)).toBeNull()
    expect(r).toMatchObject({ available: true, status: "beta", event_id: `${IDS[0]}:v1` })
    expect(r.quotation).toMatchObject({ id: IDS[0], status: "pending", net_total: null, vat_total: null, grand_total: null, amount_source: null, document: null })
    expect(r.quotation.lines.every((l: any) => l.amount === null)).toBe(true)
  })
  it("a business customer is checked against the tenant and its master record is a dependency", async () => {
    const w = world({ customers: { cus_1: T, cus_foreign: OTHER } })
    await saveQuotation(ctx(w), input({ customer_name: undefined, customer_id: "cus_1" }), D())
    const master = w.outbox.find((r) => r.type === "customer.upserted")
    const q = w.outbox.find((r) => r.type === "quotation.upserted")
    expect(master).toMatchObject({ event_id: "cus_cus_1:v1", tenant_id: T })
    expect(q.depends_on).toEqual(expect.arrayContaining(["cus_cus_1:v1", "prd_var_own:v1"]))
    expect(q.payload.customer_id).toBe("cus_1")
    expect(q.payload.walkin_key).toBeUndefined()
    const w2 = world({ customers: { cus_foreign: OTHER } })
    await expect(saveQuotation(ctx(w2), input({ customer_name: undefined, customer_id: "cus_foreign" }), D())).rejects.toMatchObject({ code: "not_found", details: { reason: "customer_not_found" } })
    expect(w2.outbox).toHaveLength(0)
  })
  it("a product of another business is reported as not found and nothing is queued", async () => {
    const w = world()
    await expect(saveQuotation(ctx(w), input({ lines: [{ variant_id: "var_foreign", qty: 1, price: 1 }] }), D())).rejects.toMatchObject({ code: "not_found", details: { reason: "product_not_found" } })
    await expect(saveQuotation(ctx(w), input({ lines: [{ variant_id: "var_missing", qty: 1, price: 1 }] }), D())).rejects.toMatchObject({ code: "not_found" })
    expect(w.outbox).toHaveLength(0)
  })
  it.each([
    ["more than 3 decimals", { lines: [{ description: "x", qty: 1, price: "1.2345" }] }, "invalid_amount"], ["both a variant and a description", { lines: [{ description: "x", variant_id: "var_own", qty: 1, price: 1 }] }, "invalid_lines"],
    ["a tax class on a product line", { lines: [{ variant_id: "var_own", qty: 1, price: 1, tax_class: "zero" }] }, "invalid_lines"], ["valid_until before the date", { valid_until: "2026-12-01" }, "invalid_quotation"],
    ["no customer at all", { customer_name: undefined }, "customer_required"],
  ])("refuses %s with 400 and queues nothing", async (_n, patch, reason) => {
    const w = world()
    await expect(saveQuotation(ctx(w), input(patch), D())).rejects.toMatchObject({ code: "invalid_input", status: 400, details: { reason } })
    expect(w.outbox).toHaveLength(0)
  })
  it("an update is the next version, waits for the previous event, and is refused once the quotation was sent", async () => {
    const w = world()
    await saveQuotation(ctx(w), input(), D())
    const r2 = await saveQuotation(ctx(w), input({ id: IDS[0], notes: "Revised" }), D())
    expect(qrows(w).map((r) => r.event_id)).toEqual([`${IDS[0]}:v1`, `${IDS[0]}:v2`])
    expect(qrows(w)[1]).toMatchObject({ depends_on: ["prd_var_own:v1", `${IDS[0]}:v1`], payload: { version: 2, notes: "Revised" } })
    expect(r2.quotation.notes).toBe("Revised")
    apply(qrows(w)[0]); apply(qrows(w)[1], erpState({ version: 2 }))
    await sendQuotation(ctx(w), IDS[0], D())
    await expect(saveQuotation(ctx(w), input({ id: IDS[0] }), D())).rejects.toMatchObject({ code: "conflict", details: { reason: "quotation_not_editable" } })
  })
  it("an unknown or foreign quotation id is not found", async () => {
    const w = world({ rows: [{ id: "erpo_f", tenant_id: OTHER, source_id: IDS[1], type: "quotation.upserted", status: "applied", payload: { version: 1 }, created_at: NOW, event_id: IDS[1] + ":v1" }] })
    await expect(saveQuotation(ctx(w), input({ id: IDS[1] }), D())).rejects.toMatchObject({ code: "not_found" })
    await expect(saveQuotation(ctx(w), input({ id: "not-an-id" }), D())).rejects.toMatchObject({ code: "not_found" })
    await expect(getQuotation(w.c, T, IDS[1], D())).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("send, lost and convert", () => {
  async function drafted() {
    const w = world({ customers: { cus_1: T } })
    await saveQuotation(ctx(w), input({ customer_name: undefined, customer_id: "cus_1" }), D())
    apply(qrows(w)[0], erpState())
    return w
  }
  it("send queues quotation.sent for the latest version after the draft, and is idempotent", async () => {
    const w = await drafted()
    const r = await sendQuotation(ctx(w), IDS[0], D())
    expect(qrows(w)[1]).toMatchObject({ type: "quotation.sent", event_id: `${IDS[0]}:sent:v1`, depends_on: [`${IDS[0]}:v1`], payload: { type: "quotation.sent", event_id: `${IDS[0]}:sent:v1`, quotation_id: IDS[0], version: 1 } })
    expect(r.idempotent_replay).toBe(false)
    expect(r.quotation.pending).toMatchObject({ type: "quotation.sent" })
    expect((await sendQuotation(ctx(w), IDS[0], D())).idempotent_replay).toBe(true)
    expect(qrows(w)).toHaveLength(2)
  })
  it("an approved send does not send a draft saved after the reviewed one", async () => {
    const w = await drafted()
    await expect(sendQuotation(ctx(w), IDS[0], D(), { event_id: `${IDS[0]}:v0` })).rejects.toMatchObject({ details: { reason: "changed_since_request" } })
    expect(qrows(w)).toHaveLength(1)
    await sendQuotation(ctx(w), IDS[0], D(), { event_id: `${IDS[0]}:v1` })
    expect(qrows(w)).toHaveLength(2)
  })
  it("send is refused when ERP refused the draft, and for a lost quotation", async () => {
    const w = await drafted()
    qrows(w)[0].status = "failed_permanent"
    await expect(sendQuotation(ctx(w), IDS[0], D())).rejects.toMatchObject({ details: { reason: "quotation_failed" } })
    const w2 = await drafted()
    apply(qrows(w2)[0], erpState({ status: "lost" }))
    await expect(sendQuotation(ctx(w2), IDS[0], D())).rejects.toMatchObject({ details: { reason: "quotation_not_sendable" } })
  })
  it("a step id already held, sent or applied with other content is refused, never rewritten (API-driven callers raise idempotency_conflict)", async () => {
    const w = await drafted()
    await sendQuotation(ctx(w), IDS[0], D())
    apply(qrows(w)[1], erpState({ status: "sent", docstatus: 1, erp_status: "Open" }))
    await markQuotationLost(ctx(w), IDS[0], "Price too high", D())
    const lost = qrows(w).find((r: any) => r.type === "quotation.lost")
    lost.status = "sent"
    await expect(markQuotationLost(ctx(w), IDS[0], "A different reason", D())).rejects.toMatchObject({ code: "idempotency_conflict", details: { reason: "event_id_reused_with_different_payload" } })
    expect(lost.payload.reason).toBe("Price too high")
    expect(qrows(w).filter((r: any) => r.type === "quotation.lost")).toHaveLength(1)
  })
  it("lost needs a sent quotation, takes an optional reason, and a converted one cannot be lost", async () => {
    const w = await drafted()
    await expect(markQuotationLost(ctx(w), IDS[0], "Price", D())).rejects.toMatchObject({ details: { reason: "quotation_not_sent" } })
    await sendQuotation(ctx(w), IDS[0], D())
    apply(qrows(w)[1], erpState({ status: "sent", docstatus: 1, erp_status: "Open" }))
    const r = await markQuotationLost(ctx(w), IDS[0], "Price too high", D())
    expect(qrows(w)[2]).toMatchObject({ type: "quotation.lost", event_id: `${IDS[0]}:lost`, depends_on: [`${IDS[0]}:sent:v1`], payload: { reason: "Price too high" } })
    expect(r.event_id).toBe(`${IDS[0]}:lost`)
    const w2 = await drafted()
    await sendQuotation(ctx(w2), IDS[0], D())
    apply(qrows(w2)[1], erpState({ status: "converted", order_id: "ord_own_000001" }))
    await expect(markQuotationLost(ctx(w2), IDS[0], null, D())).rejects.toMatchObject({ details: { reason: "quotation_converted" } })
  })
  it("convert links the order of this business (and customer), never creates an invoice, and cannot move to another order", async () => {
    const w = await drafted()
    await expect(convertQuotation(ctx(w), IDS[0], "ord_own_000001", D())).rejects.toMatchObject({ details: { reason: "quotation_not_sent" } })
    await sendQuotation(ctx(w), IDS[0], D())
    apply(qrows(w)[1], erpState({ status: "sent" }))
    await expect(convertQuotation(ctx(w), IDS[0], "ord_other_00001", D())).rejects.toMatchObject({ code: "not_found", details: { reason: "order_not_found" } })
    await expect(convertQuotation(ctx(w), IDS[0], "ord_missing_0001", D())).rejects.toMatchObject({ code: "not_found" })
    await expect(convertQuotation(ctx(w), IDS[0], "ord_cus2_00001", D())).rejects.toMatchObject({ details: { reason: "customer_mismatch" } })
    const r = await convertQuotation(ctx(w), IDS[0], "ord_own_000001", D())
    expect(qrows(w)[2]).toMatchObject({ type: "quotation.converted", event_id: `${IDS[0]}:converted`, depends_on: [`${IDS[0]}:sent:v1`], payload: { quotation_id: IDS[0], order_id: "ord_own_000001", date: "2026-12-05" } })
    expect(w.outbox.some((x) => x.type === "order.invoiced")).toBe(false)
    expect(r.quotation.order_id).toBe("ord_own_000001")
    expect((await convertQuotation(ctx(w), IDS[0], "ord_own_000001", D())).idempotent_replay).toBe(true)
    await expect(convertQuotation(ctx(w), IDS[0], "ord_cus2_00001", D())).rejects.toMatchObject({ details: { reason: "quotation_converted" } })
  })
})

describe("reading", () => {
  it("shows ERP's numbers as the stored answer, live state overriding it, and never a figure ERP did not return", async () => {
    const w = world()
    await saveQuotation(ctx(w), input(), D())
    let g: any = await getQuotation(w.c, T, IDS[0], D({ reconcile: async () => ({ kind: "ok", quotations: {}, missing: [] }) }))
    expect(g.quotation).toMatchObject({ status: "pending", grand_total: null, document: null, erp_state: "pending" })
    apply(qrows(w)[0], erpState())
    g = await getQuotation(w.c, T, IDS[0], D({ reconcile: async () => ({ kind: "error" } as any), }))
    expect(g.quotation).toMatchObject({ status: "draft", document: "SAL-QTN-2026-00001", net_total: "29.990", vat_total: "0.999", grand_total: "30.989", currency: "BHD", amount_source: "stored_event", erp_state: "stored" })
    g = await getQuotation(w.c, T, IDS[0], D({ reconcile: async () => ({ kind: "ok", quotations: { [IDS[0]]: erpState({ status: "sent", grand_total: "31.000" }) }, missing: [] }) }))
    expect(g.quotation).toMatchObject({ status: "sent", grand_total: "31.000", amount_source: "erp", erp_state: "ok" })
    expect(g.quotation.pdf.downloadable).toBe(true)
    expect(g.events).toEqual([{ event_id: `${IDS[0]}:v1`, type: "quotation.upserted", status: "applied", erp_document: "SAL-QTN-2026-00001", last_error_reason: null }])
  })
  it("a refused event shows as failed with its reason code", async () => {
    const w = world()
    await saveQuotation(ctx(w), input(), D())
    qrows(w)[0].status = "failed_permanent"; qrows(w)[0].last_error_reason = "http_422:rejected"
    const g: any = await getQuotation(w.c, T, IDS[0], D())
    expect(g.quotation).toMatchObject({ status: "failed", sync: { failed: 1, last_error_reason: "http_422:rejected" } })
  })
  it("lists newest activity first, filters by status and customer, pages with a cursor, and never shows another business", async () => {
    const w = world({ customers: { cus_1: T } })
    for (const [i, id] of IDS.slice(0, 3).entries()) {
      await saveQuotation(ctx(w), input(i === 2 ? { customer_name: undefined, customer_id: "cus_1" } : {}), D({ newId: () => id }))
      apply(qrows(w)[qrows(w).length - 1], erpState({ quotation_id: id, status: i === 1 ? "sent" : "draft", document: `SAL-QTN-${i}` }))
    }
    w.outbox.push({ id: "erpo_f", tenant_id: OTHER, source_id: IDS[3], type: "quotation.upserted", status: "applied", payload: { version: 1 }, created_at: new Date(NOW.getTime() + 99_000), event_id: IDS[3] + ":v1", meta: { erp_result: erpState({ quotation_id: IDS[3] }) } })
    const rec = async (_c: any, _b: string, ids: string[]) => ({ kind: "ok" as const, quotations: Object.fromEntries(ids.map((id, i) => [id, w.outbox.find((r) => r.source_id === id)!.meta.erp_result])), missing: [] as string[] })
    const all: any = await listQuotations(w.c, T, {}, D({ reconcile: rec }))
    expect(all.items.map((i: any) => i.id)).toEqual([IDS[2], IDS[1], IDS[0]])
    expect(all.items.map((i: any) => i.id)).not.toContain(IDS[3])
    expect((await listQuotations(w.c, T, { status: "sent" }, D({ reconcile: rec }))).items.map((i: any) => i.id)).toEqual([IDS[1]])
    expect((await listQuotations(w.c, T, { customer_id: "cus_1" }, D({ reconcile: rec }))).items.map((i: any) => i.id)).toEqual([IDS[2]])
    const p1: any = await listQuotations(w.c, T, { limit: 2 }, D({ reconcile: rec }))
    expect(p1.items).toHaveLength(2)
    expect(p1.has_more).toBe(true)
    const p2: any = await listQuotations(w.c, T, { limit: 2, cursor: p1.next_cursor }, D({ reconcile: rec }))
    expect(p2.items.map((i: any) => i.id)).toEqual([IDS[0]])
    expect(p2.has_more).toBe(false)
    await expect(listQuotations(w.c, T, { cursor: "bogus" }, D())).rejects.toMatchObject({ details: { reason: "invalid_cursor" } })
  })
  it("viewOf with ERP unreachable falls back to the stored answer and says so", () => {
    const rows = [{ type: "quotation.upserted", status: "applied", payload: { version: 1, customer_id: "cus_1", lines: [], date: "2026-12-05", valid_until: "2026-12-19" }, meta: { erp_result: erpState() }, created_at: NOW, event_id: "e" }]
    expect(viewOf(IDS[0], rows, undefined, false)).toMatchObject({ erp_state: "stored", grand_total: "30.989" })
    expect(viewOf(IDS[0], rows, undefined, true)).toMatchObject({ erp_state: "not_found" })
  })
})

describe("the PDF", () => {
  const sentWorld = () => {
    const w = world()
    w.outbox.push(
      { id: "erpo_u", tenant_id: T, source_id: IDS[0], type: "quotation.upserted", event_id: `${IDS[0]}:v1`, status: "applied", payload: { version: 1 }, created_at: NOW, meta: { erp_result: erpState({ status: "sent" }) } },
      { id: "erpo_s", tenant_id: T, source_id: IDS[0], type: "quotation.sent", event_id: `${IDS[0]}:sent:v1`, status: "applied", payload: { version: 1 }, created_at: new Date(NOW.getTime() + 1000), erp_document: "SAL-QTN-2026-00001", meta: null },
    )
    return w
  }
  const issued = (calls: { n: number }) => async (_c: any, _b: string, id: string, lang: string) => {
    calls.n++
    const pdf = Buffer.from("%PDF-1.4 " + id + lang)
    return { kind: "issued" as const, document: "SAL-QTN-2026-00001", language: lang as any, sha256: require("crypto").createHash("sha256").update(pdf).digest("hex"), size: pdf.length, pdf }
  }
  it("the first download issues and stores the copy; every later one serves it without asking ERP", async () => {
    const w = sentWorld(); const calls = { n: 0 }
    const a = await quotationPdf(ctx(w), IDS[0], "en", "user:usr_1", D({ document: issued(calls) }))
    expect(calls.n).toBe(1)
    expect((a as any).pdf).toMatchObject({ language: "en", document: "SAL-QTN-2026-00001", content_type: "application/pdf", filename: "quotation-SAL-QTN-2026-00001-en.pdf" })
    expect((a as any).pdf.body.toString()).toContain("%PDF-1.4")
    expect(w.atts).toHaveLength(1)
    expect(w.atts[0]).toMatchObject({ tenant_id: T, content_type: "application/pdf", uploaded_by: "user:usr_1" })
    expect(w.outbox.find((r) => r.type === "quotation.sent").meta.erp_pdf.en).toMatchObject({ attachment_id: "payatt_0", document: "SAL-QTN-2026-00001" })
    const b = await quotationPdf(ctx(w), IDS[0], "en", "user:usr_1", D({ document: issued(calls) }))
    expect(calls.n).toBe(1)
    expect((b as any).pdf.sha256).toBe((a as any).pdf.sha256)
    await quotationPdf(ctx(w), IDS[0], "ar", "user:usr_1", D({ document: issued(calls) }))
    expect(calls.n).toBe(2)
  })
  it("concurrent first downloads ask ERP once (it would answer 409 to the loser)", async () => {
    const w = sentWorld(); const calls = { n: 0 }
    const slow = async (...a: any[]) => { await new Promise((r) => setTimeout(r, 20)); return (issued(calls) as any)(...a) }
    const rs: any[] = await Promise.all([1, 2, 3].map(() => quotationPdf(ctx(w), IDS[0], "en", "user:usr_1", D({ document: slow as any }))))
    expect(calls.n).toBe(1)
    expect(rs.every((r) => r.available)).toBe(true)
    expect(w.atts).toHaveLength(1)
  })
  it("ERP having issued it before with no copy in Core is a clear 409, not a silent failure; a draft has no PDF", async () => {
    const w = sentWorld()
    await expect(quotationPdf(ctx(w), IDS[0], "en", "u", D({ document: async () => ({ kind: "already_issued", document: "X", language: "en", sha256: "a".repeat(64), issued_at: null }) }))).rejects.toMatchObject({ code: "conflict", details: { reason: "erp_document_unavailable" } })
    const w2 = world()
    await saveQuotation(ctx(w2), input(), D())
    await expect(quotationPdf(ctx(w2), IDS[0], "en", "u", D({ document: async () => { throw new Error("must not be called") } }))).rejects.toMatchObject({ details: { reason: "quotation_not_sent" } })
    await expect(quotationPdf(ctx(w), IDS[0], "fr" as any, "u", D())).rejects.toMatchObject({ code: "invalid_input" })
  })
  it("the link carries no file contents and never issues anything", async () => {
    const w = sentWorld()
    const before: any = await quotationPdfLink(w.c, T, IDS[0], "/sedra/app/businesses/ten_1", D())
    expect(before.pdf).toMatchObject({ downloadable: true, languages: { en: { stored: false }, ar: { stored: false } }, download: { method: "GET", path: `/sedra/app/businesses/ten_1/finance/quotations/${IDS[0]}/pdf?language=en` } })
    await quotationPdf(ctx(w), IDS[0], "en", "u", D({ document: issued({ n: 0 }) }))
    const after: any = await quotationPdfLink(w.c, T, IDS[0], "/b", D())
    expect(after.pdf.languages.en).toMatchObject({ stored: true, size: expect.any(Number) })
    expect(JSON.stringify(after)).not.toMatch(/data_base64|PDF-/)
  })
})

describe("capabilities", () => {
  const names = ["save", "send", "lost", "convert", "list", "get", "pdf"].map((n) => `finance.quotations.${n}`)
  it("are all registered, tenant scoped; writes need quotations.manage and a plan feature, reads the operator role", () => {
    for (const n of names) {
      const cap = getCapability(n)!
      expect(cap).toBeDefined()
      expect(cap.tenantScoped).toBe(true)
      expect(cap.feature).toBeUndefined()
    }
    for (const n of ["save", "send", "lost", "convert"]) expect(getCapability(`finance.quotations.${n}`)!.permission).toBe("quotations.manage")
    for (const n of ["list", "get", "pdf"]) expect(getCapability(`finance.quotations.${n}`)!.minRole).toBe("operator")
    for (const n of ["save", "send", "lost", "convert"]) expect(getCapability(`finance.quotations.${n}`)!.planFeature).toBe("quotations")
  })
  it("AI may draft, lose and convert directly, but every AI or integration send is an approval request", async () => {
    const send = getCapability("finance.quotations.send")!
    expect(send.action).toBe("write")
    expect(await send.apiClientApproval!.when({} as any, { id: "q_1" } as any)).toBe(true)
    expect(typeof send.preview).toBe("function")
    for (const n of ["save", "lost", "convert"]) expect(getCapability(`finance.quotations.${n}`)!.action).toBe("write")
    for (const n of ["list", "get", "pdf"]) expect(getCapability(`finance.quotations.${n}`)!.action).toBe("read")
  })
  it("the input takes no totals, VAT amounts or numbers", () => {
    const save = getCapability("finance.quotations.save")!
    expect(save.input.safeParse({ ...input(), grand_total: "1.000" }).success).toBe(false)
    expect(save.input.safeParse({ ...input(), vat_total: "1.000" }).success).toBe(false)
    expect(save.input.safeParse({ customer_name: "A", valid_until: "2026-12-19", lines: [{ description: "x", qty: 1, price: 1, amount: 1 }] }).success).toBe(false)
    expect(save.input.safeParse(input()).success).toBe(true)
  })
})
