import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { TENANT_MODULE } from "../../../modules/tenant"
import { decimalString, getInvoice, invoiceDocument, invoiceDocumentLink, itemOf, listInvoices } from "../erp/invoices"

const CFG = { url: "https://erp.test", keyId: "k", secret: "s", timeoutMs: 1000 }
const ENV = {} as NodeJS.ProcessEnv
const T = "ten_1"

function world(opts: { state?: string; test?: boolean; rows?: any[] } = {}) {
  const docs: any[] = []
  const atts: any[] = []
  const rows = opts.rows ?? []
  const biz = opts.state === "none" ? [] : [{ tenant_id: T, erp_business_id: "sbtest0001", state: opts.state ?? "ready" }]
  const erp = {
    listErpBusinesses: async () => biz,
    listErpDocuments: async (f: any) => docs.filter((d) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(d[k]) : d[k] === v))),
    createErpDocuments: async (d: any) => {
      if (docs.some((x) => x.tenant_id === d.tenant_id && x.event_id === d.event_id && x.kind === d.kind && x.language === d.language)) throw new Error("unique")
      const row = { id: `erpd_${docs.length}`, created_at: new Date("2026-12-05T10:00:00Z"), ...d }
      docs.push(row)
      return row
    },
  }
  const pay = {
    listPaymentAttachments: async (f: any) => atts.filter((a) => Object.entries(f).every(([k, v]) => a[k] === v)),
    createPaymentAttachments: async (a: any) => { const row = { id: `payatt_${atts.length}`, ...a }; atts.push(row); return row },
  }
  const raw = async (sql: string, args: any[]) => {
    if (sql.includes("union all")) return { rows }
    const key = args[args.length - 1]
    return { rows: rows.filter((r) => r.id === key || r.event_id === key).slice(0, 1) }
  }
  const c = {
    resolve: (k: string) => {
      if (k === ERP_MODULE) return erp
      if (k === MERCHANT_PAYMENTS_MODULE) return pay
      if (k === TENANT_MODULE) return { listTenants: async () => [{ id: T, settings: { test_business: opts.test !== false } }] }
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw }
      throw new Error("not registered " + k)
    },
  }
  return { c, docs, atts }
}

const outbox = (over: any = {}) => ({ src: "outbox", id: "erpo_1", event_id: "ord_order_01AAAA:invoiced", type: "order.invoiced", kind: "invoice", date: "2026-12-04", ts: new Date("2026-12-04T09:00:00Z"), ob_status: "applied", payload: { order_id: "order_01AAAA", customer_name: "Ali" }, meta: { core: { currency: "bhd", total: 99 } }, applied_at: new Date("2026-12-04T09:01:00Z"), last_error_reason: null, erp_document: "SINV-0001", data: null, feed_cancelled: false, ...over })
const feed = (over: any = {}) => ({ src: "feed", id: "erpi_1", event_id: "erp:sbtest0001:invoice:SINV-0009:v1", type: "invoice.issued", kind: "invoice", date: "2026-12-03", ts: new Date("2026-12-03T09:00:00Z"), ob_status: "applied", payload: null, meta: null, applied_at: null, last_error_reason: null, erp_document: "SINV-0009", data: { document: "SINV-0009", total: 5.5, currency: "BHD", customer: "Cust" }, feed_cancelled: false, ...over })
const found = (o: any = {}) => ({ doctype: "Sales Invoice", document: "SINV-0001", docstatus: 1, posting_date: "2026-12-04", amount: 12.5, outstanding: 2, currency: "BHD", ...o })
const okReconcile = (f: Record<string, any>) => async () => ({ kind: "ok" as const, found: f, missing: [], totals: { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 } })

describe("decimalString", () => {
  it("formats to the currency decimals and never invents a value", () => {
    expect(decimalString(12.5, "BHD")).toBe("12.500")
    expect(decimalString(12.5, "USD")).toBe("12.50")
    expect(decimalString(null, "BHD")).toBeNull()
    expect(decimalString(undefined, "BHD")).toBeNull()
    expect(decimalString(Number.NaN, "BHD")).toBeNull()
  })
})

describe("availability", () => {
  it.each([["none", true], ["requested", true], ["suspended", true], ["ready", false]])("state %s (test business %s)", async (state, empty) => {
    const w = world({ state, rows: [outbox()] })
    const r: any = await listInvoices(w.c, T, {}, { env: ENV, config: CFG, reconcile: okReconcile({}) })
    if (empty) expect(r).toMatchObject({ available: false, reason: "erp_not_active", status: "beta", items: [], next_cursor: null, has_more: false })
    else expect(r.available).toBe(true)
  })
  it("a real (non test) business gets the empty state and no error", async () => {
    const w = world({ test: false, rows: [outbox()] })
    expect(await listInvoices(w.c, T, {}, { env: ENV, config: CFG })).toMatchObject({ available: false, reason: "erp_not_active", provisioning_state: "ready" })
    expect(await getInvoice(w.c, T, "erpo_1", { env: ENV, config: CFG })).toMatchObject({ available: false, reason: "erp_not_active", invoice: null })
    expect(await invoiceDocumentLink(w.c, T, T, "erpo_1", "en", { env: ENV, config: CFG })).toMatchObject({ available: false })
  })
  it("the kill switch gives the empty state", async () => {
    const w = world({ rows: [outbox()] })
    expect(await listInvoices(w.c, T, {}, { env: { SEDRA_DISABLE_ERP_SYNC: "1" } as any, config: CFG })).toMatchObject({ available: false, reason: "erp_not_active" })
  })
})

describe("list and get", () => {
  it("enriches applied rows with the ledger state and keeps pending rows without a number", async () => {
    const w = world({ rows: [outbox(), outbox({ id: "erpo_2", event_id: "ord_order_01BBBB:invoiced", ob_status: "pending", erp_document: null, applied_at: null }), feed()] })
    const asked: string[][] = []
    const r: any = await listInvoices(w.c, T, { limit: 10 }, { env: ENV, config: CFG, reconcile: async (_c, _b, ids) => { asked.push(ids); return okReconcile({ "ord_order_01AAAA:invoiced": found(), "erp:sbtest0001:invoice:SINV-0009:v1": found({ document: "SINV-0009", amount: 5.5, outstanding: 5.5 }) })() } })
    expect(asked).toEqual([["ord_order_01AAAA:invoiced", "erp:sbtest0001:invoice:SINV-0009:v1"]])
    const [a, p, f] = r.items
    expect(a).toMatchObject({ id: "erpo_1", status: "issued", document: "SINV-0001", amount: "12.500", outstanding: "2.000", currency_code: "BHD", amount_source: "erp", erp_state: "ok", source: "core_outbox" })
    expect(a.pdf.downloadable).toBe(true)
    expect(p).toMatchObject({ status: "pending", document: null, amount: null, outstanding: null, amount_source: null })
    expect(p.pdf.downloadable).toBe(false)
    expect(f).toMatchObject({ source: "erp_feed", status: "issued", amount: "5.500", pdf: { downloadable: false } })
    expect(r.status).toBe("beta")
    expect(r.next_cursor).toBeNull()
  })

  it("when the ledger cannot be reached the list still answers, with no ledger figures", async () => {
    const w = world({ rows: [outbox(), feed()] })
    const r: any = await listInvoices(w.c, T, {}, { env: ENV, config: CFG, reconcile: async () => ({ kind: "retryable", reason: "http_503", status: 503 }) })
    expect(r.available).toBe(true)
    expect(r.erp).toEqual({ state: "unavailable", reason: "http_503" })
    expect(r.items[0]).toMatchObject({ status: "unknown", amount: null, erp_state: "unavailable" })
    expect(r.items[1]).toMatchObject({ amount: "5.500", amount_source: "stored_event" }) // the stored feed event's own total
    const none: any = await listInvoices(w.c, T, {}, { env: ENV, config: null })
    expect(none.erp).toEqual({ state: "unavailable", reason: "not_configured" })
  })

  it("pages with a cursor and filters by ledger status", async () => {
    const rows = [outbox({ id: "erpo_a", event_id: "ord_order_01AAAA:invoiced" }), outbox({ id: "erpo_b", event_id: "ord_order_01BBBB:invoiced" }), outbox({ id: "erpo_c", event_id: "ord_order_01CCCC:invoiced" })]
    const w = world({ rows })
    const rec = okReconcile({ "ord_order_01AAAA:invoiced": found({ docstatus: 2 }), "ord_order_01BBBB:invoiced": found(), "ord_order_01CCCC:invoiced": found({ cancelled: true }) })
    const r: any = await listInvoices(w.c, T, { status: "cancelled" }, { env: ENV, config: CFG, reconcile: rec })
    expect(r.items.map((i: any) => i.id)).toEqual(["erpo_a", "erpo_c"])
    const first: any = await listInvoices(w.c, T, { limit: 1, status: "issued" }, { env: ENV, config: CFG, reconcile: rec })
    expect(first.items.map((i: any) => i.id)).toEqual(["erpo_b"])
    expect(first.has_more).toBe(false)
    await expect(listInvoices(w.c, T, { cursor: "garbage" }, { env: ENV, config: CFG })).rejects.toMatchObject({ details: { reason: "invalid_cursor" } })
  })

  it("an amended invoice and a credit note carry their relations", () => {
    const it: any = itemOf(outbox({ type: "order.returned", kind: "credit_note" }), found({ is_return: 1, amended_from: "SINV-0000" }), true, undefined, null)
    expect(it).toMatchObject({ kind: "credit_note", amended_from: "SINV-0000" })
    expect(itemOf(feed({ feed_cancelled: true }), undefined, true, undefined, null).status).toBe("cancelled")
  })

  it("get answers 404 for an id of another business or an unknown id", async () => {
    const w = world({ rows: [] })
    await expect(getInvoice(w.c, T, "erpo_zzz", { env: ENV, config: CFG })).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("issued PDF archive", () => {
  const pdf = Buffer.from("%PDF-1.4 fake invoice")
  const sha = crypto.createHash("sha256").update(pdf).digest("hex")
  const fetchOnce = (calls: any[], answer: (n: number) => { status: number; body: any }) => async (url: string, init: any) => {
    calls.push({ url, body: String(init.body) })
    const a = answer(calls.length)
    return { status: a.status, text: async () => JSON.stringify(a.body) }
  }
  const issued = { status: 200, body: { ok: true, document: "SINV-0001", pdf_base64: pdf.toString("base64"), sha256: sha } }

  it("stores the first issue, then serves the stored copy without asking the ledger again", async () => {
    const w = world({ rows: [outbox()] })
    const calls: any[] = []
    const send = { fetchImpl: fetchOnce(calls, () => issued) as any }
    const a = await invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", { env: ENV, config: CFG, send })
    expect(a.body.equals(pdf)).toBe(true)
    expect(a.sha256).toBe(sha)
    expect(w.docs).toHaveLength(1)
    expect(w.docs[0]).toMatchObject({ tenant_id: T, event_id: "ord_order_01AAAA:invoiced", kind: "invoice", language: "en", sha256: sha, size: pdf.length, document: "SINV-0001" })
    expect(w.atts[0]).toMatchObject({ tenant_id: T, content_type: "application/pdf", sha256: sha })
    const b = await invoiceDocument(w.c, T, "erpo_1", "en", "usr_2", { env: ENV, config: CFG, send })
    expect(b.body.equals(pdf)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].body)).toEqual({ event_id: "ord_order_01AAAA:invoiced", kind: "invoice", language: "en" })
    // The other language is a separate document.
    await invoiceDocument(w.c, T, "erpo_1", "ar", "usr_1", { env: ENV, config: CFG, send })
    expect(calls).toHaveLength(2)
  })

  it("two first requests at once issue once", async () => {
    const w = world({ rows: [outbox()] })
    const calls: any[] = []
    const send = { fetchImpl: fetchOnce(calls, (n) => (n === 1 ? issued : { status: 409, body: { ok: false, error: "already_issued", document: "SINV-0001", language: "en", sha256: sha, issued_at: "2026-12-05T10:00:00Z" } })) as any }
    const [x, y] = await Promise.all([1, 2].map(() => invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", { env: ENV, config: CFG, send })))
    expect(x.sha256).toBe(sha)
    expect(y.sha256).toBe(sha)
    expect(calls).toHaveLength(1)
  })

  it("already issued with no stored copy is a 409 document_issued_elsewhere with the hash", async () => {
    const w = world({ rows: [outbox()] })
    const send = { fetchImpl: fetchOnce([], () => ({ status: 409, body: { ok: false, error: "already_issued", document: "SINV-0001", language: "en", sha256: "ab".repeat(32), issued_at: "2026-12-05T10:00:00Z" } })) as any }
    await expect(invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", { env: ENV, config: CFG, send })).rejects.toMatchObject({ code: "conflict", details: { reason: "document_issued_elsewhere", sha256: "ab".repeat(32), document: "SINV-0001" } })
  })

  it("re-links bytes that are already in the private store by the ledger's hash", async () => {
    const w = world({ rows: [outbox()] })
    w.atts.push({ id: "payatt_x", tenant_id: T, sha256: sha, size: pdf.length, data_base64: pdf.toString("base64") })
    const send = { fetchImpl: fetchOnce([], () => ({ status: 409, body: { ok: false, error: "already_issued", document: "SINV-0001", language: "en", sha256: sha, issued_at: null } })) as any }
    const d = await invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", { env: ENV, config: CFG, send })
    expect(d.body.equals(pdf)).toBe(true)
    expect(w.docs).toHaveLength(1)
  })

  it("never serves a stored copy that fails its hash, and rejects a tampered ledger answer", async () => {
    const w = world({ rows: [outbox()] })
    const bad = { fetchImpl: fetchOnce([], () => ({ status: 200, body: { ...issued.body, sha256: "00".repeat(32) } })) as any }
    await expect(invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", { env: ENV, config: CFG, send: bad })).rejects.toMatchObject({ code: "unavailable" })
    expect(w.docs).toHaveLength(0)
    w.docs.push({ tenant_id: T, event_id: "ord_order_01AAAA:invoiced", kind: "invoice", language: "en", document: "SINV-0001", storage_key: "payatt_y", sha256: sha, size: 3, created_at: new Date() })
    w.atts.push({ id: "payatt_y", tenant_id: T, data_base64: Buffer.from("xyz").toString("base64") })
    await expect(invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", { env: ENV, config: CFG })).rejects.toMatchObject({ details: { reason: "document_integrity" } })
  })

  it("refuses feed documents, unsent invoices and inactive businesses without calling the ledger", async () => {
    const calls: any[] = []
    const send = { fetchImpl: fetchOnce(calls, () => issued) as any }
    const w = world({ rows: [feed(), outbox({ id: "erpo_p", event_id: "ord_order_01PPPP:invoiced", ob_status: "pending" })] })
    await expect(invoiceDocument(w.c, T, "erpi_1", "en", null, { env: ENV, config: CFG, send })).rejects.toMatchObject({ details: { reason: "document_not_available_for_erp_issued" } })
    await expect(invoiceDocument(w.c, T, "erpo_p", "en", null, { env: ENV, config: CFG, send })).rejects.toMatchObject({ details: { reason: "not_issued_yet" } })
    const off = world({ test: false, rows: [outbox()] })
    await expect(invoiceDocument(off.c, T, "erpo_1", "en", null, { env: ENV, config: CFG, send })).rejects.toMatchObject({ code: "not_found", details: { reason: "erp_not_active" } })
    expect(calls).toHaveLength(0)
  })

  it("document_link is read-only and reports whether a copy is stored", async () => {
    const w = world({ rows: [outbox()] })
    const calls: any[] = []
    const deps = { env: ENV, config: CFG, reconcile: okReconcile({ "ord_order_01AAAA:invoiced": found() }), send: { fetchImpl: fetchOnce(calls, () => issued) as any } }
    const before: any = await invoiceDocumentLink(w.c, T, T, "erpo_1", "en", deps)
    expect(before).toMatchObject({ downloadable: true, stored: false, download: { method: "GET", requires_session: true } })
    expect(before.download.path).toBe(`/sedra/app/businesses/${T}/finance/invoices/erpo_1/document?language=en`)
    expect(calls).toHaveLength(0)
    await invoiceDocument(w.c, T, "erpo_1", "en", "usr_1", deps)
    const after: any = await invoiceDocumentLink(w.c, T, T, "erpo_1", "en", deps)
    expect(after).toMatchObject({ stored: true, sha256: sha, size: pdf.length })
  })
})
