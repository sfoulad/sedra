import crypto from "node:crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { applyFeedPage } from "../../src/lib/foulad/erp/feed"
import { getInvoice, invoiceDocument, listInvoices } from "../../src/lib/foulad/erp/invoices"

jest.setTimeout(240 * 1000)

/** Invoices and credit notes list, get and PDF archive against real Postgres; the ledger is a fake (no network). */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP invoices", () => {
      const ENV = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const t: Record<string, any> = {}
      const pdf = Buffer.from("%PDF-1.4 integration")
      const sha = crypto.createHash("sha256").update(pdf).digest("hex")

      const outbox = (tenant: any, type: string, id: string, date: string, status = "applied") =>
        erp().createErpOutboxEvents({ event_id: id, tenant_id: tenant.id, erp_business_id: t.biz[tenant.id], type, source_id: id.split(":")[0], payload: { type, event_id: id, order_id: "order_x", date, lines: [] }, status, next_attempt_at: new Date(), erp_document: status === "applied" ? `DOC-${id.length}` : null, applied_at: status === "applied" ? new Date() : null })
      const rec = (found: Record<string, any>) => async () => ({ kind: "ok" as const, found, missing: [], totals: { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 } })

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        t.biz = {}
        const mk = async (handle: string, flagged: boolean, ready = true) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          if (ready) {
            const b = await ensureErpBusiness(c(), r.tenant.id)
            await setErpProvisioningState(c(), r.tenant.id, "ready")
            t.biz[r.tenant.id] = b.erp_business_id
          }
          return r.tenant
        }
        t.A = await mk("erp-inv-a", true)
        t.B = await mk("erp-inv-b", true)
        t.REAL = await mk("erp-inv-real", false)
        t.NONE = await mk("erp-inv-none", true, false)
      })

      it("lists both indexes newest first, pages by cursor, never crosses businesses, and gives non-ERP businesses the empty state", async () => {
        await outbox(t.A, "order.invoiced", "ord_order_01A:invoiced", "2026-12-01")
        await outbox(t.A, "order.returned", "ret_ret_01A:returned", "2026-12-03")
        await outbox(t.A, "payment.captured", "pay_pay_01A:captured", "2026-12-04") // not an invoice
        await outbox(t.A, "order.invoiced", "ord_order_01P:invoiced", "2026-12-02", "pending")
        await outbox(t.B, "order.invoiced", "ord_order_01B:invoiced", "2026-12-05")
        const biz = await erp().listErpBusinesses({ tenant_id: t.A.id }, { take: 1 })
        await applyFeedPage(c(), biz[0], [
          { event_id: `erp:${biz[0].erp_business_id}:invoice:SINV-9:v1`, type: "invoice.issued", entity_type: "Sales Invoice", entity_id: "SINV-9", entity_version: 1, timestamp: "2026-12-05T08:00:00Z", data: { document: "SINV-9", posting_date: "2026-12-05", total: 5.5, currency: "BHD", customer: "C" } },
          { event_id: `erp:${biz[0].erp_business_id}:invoice:SINV-9:v2`, type: "invoice.cancelled", entity_type: "Sales Invoice", entity_id: "SINV-9", entity_version: 2, timestamp: "2026-12-05T09:00:00Z", data: { document: "SINV-9", posting_date: "2026-12-05", total: 5.5, cancels_event_id: `erp:${biz[0].erp_business_id}:invoice:SINV-9:v1` } },
        ], null)
        const found = { "ord_order_01A:invoiced": { doctype: "Sales Invoice", document: "SINV-1", docstatus: 1, posting_date: "2026-12-01", amount: 10, outstanding: 0, currency: "BHD" } }
        const deps = { env: ENV, config: CFG, reconcile: rec(found) }
        const all: any = await listInvoices(c(), t.A.id, { limit: 50 }, deps)
        expect(all.items.map((i: any) => [i.event_id.split(":").slice(-2).join(":"), i.status, i.kind])).toEqual([
          ["SINV-9:v1", "cancelled", "invoice"], ["ret_ret_01A:returned", "unknown", "credit_note"], ["ord_order_01P:invoiced", "pending", "invoice"], ["ord_order_01A:invoiced", "issued", "invoice"],
        ])
        expect(all.items[3]).toMatchObject({ amount: "10.000", outstanding: "0.000", document: "SINV-1" })
        const p1: any = await listInvoices(c(), t.A.id, { limit: 2 }, deps)
        const p2: any = await listInvoices(c(), t.A.id, { limit: 2, cursor: p1.next_cursor }, deps)
        expect([...p1.items, ...p2.items].map((i: any) => i.id)).toEqual(all.items.map((i: any) => i.id))
        expect(p2.next_cursor).toBeNull()
        expect((await listInvoices(c(), t.A.id, { kind: "credit_note" }, deps) as any).items).toHaveLength(1)
        expect((await listInvoices(c(), t.A.id, { from_date: "2026-12-02", to_date: "2026-12-03" }, deps) as any).items).toHaveLength(2)
        expect((await listInvoices(c(), t.A.id, { status: "pending" }, deps) as any).items).toHaveLength(1)
        const other: any = await listInvoices(c(), t.B.id, {}, deps)
        expect(other.items.map((i: any) => i.event_id)).toEqual(["ord_order_01B:invoiced"])
        await expect(getInvoice(c(), t.B.id, all.items[3].id, deps)).rejects.toMatchObject({ code: "not_found" })
        // A business without a ready ledger gets the empty state; a ledger that exists is always readable, test business or not.
        expect(await listInvoices(c(), t.NONE.id, {}, deps)).toMatchObject({ available: false, reason: "erp_not_active", items: [] })
        expect(await listInvoices(c(), t.REAL.id, {}, deps)).toMatchObject({ available: true, items: [] })
      })

      it("archives an issued PDF once, scoped to the business", async () => {
        const row = await outbox(t.A, "order.invoiced", "ord_order_01D:invoiced", "2026-12-01")
        const calls: any[] = []
        const send = { fetchImpl: (async (_u: string, init: any) => { calls.push(init.body); return { status: 200, text: async () => JSON.stringify({ ok: true, document: "SINV-5", pdf_base64: pdf.toString("base64"), sha256: sha }) } }) as any }
        const deps = { env: ENV, config: CFG, send }
        const a = await invoiceDocument(c(), t.A.id, row.id, "en", "usr_1", deps)
        const b = await invoiceDocument(c(), t.A.id, row.id, "en", "usr_1", deps)
        expect(a.body.equals(pdf) && b.body.equals(pdf)).toBe(true)
        expect(calls).toHaveLength(1)
        const stored = await erp().listErpDocuments({ tenant_id: t.A.id }, { take: 10 })
        expect(stored).toHaveLength(1)
        expect(stored[0]).toMatchObject({ language: "en", kind: "invoice", sha256: sha, size: pdf.length, document: "SINV-5" })
        await expect(invoiceDocument(c(), t.B.id, row.id, "en", "usr_1", deps)).rejects.toMatchObject({ code: "not_found" })
        await expect(erp().createErpDocuments({ ...stored[0], id: undefined })).rejects.toBeDefined() // unique per business, event, kind and language
      })
    })
  },
})
