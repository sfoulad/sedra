import crypto from "node:crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { erpSyncStatus } from "../../src/lib/foulad/erp/outbox"
import { reconcileBusiness } from "../../src/lib/foulad/erp/sweep"
import { closedPeriodsSource } from "../../src/lib/foulad/erp/rounding-resolution"
import { invoke } from "../../src/lib/foulad/pipeline"
import { FouladError } from "../../src/lib/foulad/errors"
import { orderCreditKey } from "../../src/lib/foulad/order-credit-lock"

jest.setTimeout(240 * 1000)

/**
 * accounting.resolve_rounding at the persistence boundary: real Postgres, the real pipeline, synthetic businesses and rows. Nothing is sent
 * to any ledger. A one-fil discrepancy is closed by a person without touching the original document.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("accounting.resolve_rounding (real PostgreSQL)", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const savedFlag = process.env.SEDRA_DISABLE_ERP_SYNC
      const realReader = closedPeriodsSource.read
      let n = 0
      const md5 = (v: unknown) => crypto.createHash("md5").update(JSON.stringify(v)).digest("hex")

      const actor = (role: string, tenant = t.A.tenant.id, type: any = "user") => ({ type, id: `${type}_it_${++n}_${Math.random().toString(36).slice(2, 8)}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } as any })
      const call = (a: any, eventId: string, reason = "Rounding of one fil accepted", o: { dry?: boolean; tenant?: string } = {}) =>
        invoke(c(), a, { capability: "accounting.resolve_rounding", tenant: o.tenant ?? t.A.tenant.id, input: { event_id: eventId, reason }, dry_run: o.dry, idempotency_key: `it-round-${++n}-${Math.random()}` }, { channel: "app" }) as Promise<any>

      /** An applied document with the ledger's figure recorded by reconciliation. */
      const put = async (tenant: string, o: { id: string; type?: string; order?: string; amount?: number; erp?: number | null; status?: string; rstatus?: string; date?: string; fee?: number; invoiceTotal?: number }) => {
        const type = o.type ?? "payment.refunded"
        const biz = await ensureErpBusiness(c(), tenant, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
        const event_id = type === "order.invoiced" ? `ord_${o.id}:invoiced` : type === "payment.captured" ? `pay_${o.id}:captured` : `ref_${o.id}:refunded`
        const order_id = o.order ?? `order_${o.id}`
        const payload: any = { type, event_id, order_id, date: o.date ?? "2026-12-04", amount: o.amount ?? 10 }
        if (o.fee !== undefined) payload.psp_fee = o.fee
        const reconcile = o.erp === null ? undefined : { status: o.rstatus ?? "mismatch", erp_amount: o.erp ?? 10.001, core_amount: o.amount ?? 10, at: new Date().toISOString(), requeues: 0 }
        const meta: any = { ...(reconcile ? { reconcile } : {}), ...(type === "order.invoiced" ? { core: { expected_invoice_total: o.invoiceTotal ?? 10 } } : {}) }
        const [row] = await erp().createErpOutboxEvents([{
          event_id, tenant_id: tenant, erp_business_id: biz.erp_business_id, type, source_id: order_id, payload, depends_on: [], meta,
          status: o.status ?? "applied", attempts: 1, next_attempt_at: new Date(), applied_at: new Date(Date.now() - 3600_000),
        }])
        return row
      }
      const byId = async (eventId: string) => (await pg().raw("select id, event_id, tenant_id, status, payload::text as payload_text, md5(payload::text) as payload_md5, meta, meta::text as meta_text, updated_at from foulad_erp_outbox where event_id = ?", [eventId])).rows[0]
      const auditRows = async (eventId: string) => (await pg().raw("select * from foulad_audit_log where capability = 'accounting.resolve_rounding' and idempotency_key = ?", [`${eventId}:rounding_resolution`])).rows as any[]
      const outboxCount = async () => Number((await pg().raw("select count(*)::int as n from foulad_erp_outbox")).rows[0].n)

      beforeEach(async () => {
        process.env.SEDRA_DISABLE_ERP_SYNC = ""
        closedPeriodsSource.read = async () => []
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
          await setErpProvisioningState(c(), r.tenant.id, "ready")
          return r
        }
        t.A = await mk(`round-a-${++n}`)
        t.B = await mk(`round-b-${++n}`)
      })
      afterEach(() => {
        closedPeriodsSource.read = realReader
        if (savedFlag === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC
        else process.env.SEDRA_DISABLE_ERP_SYNC = savedFlag
      })

      it("resolves 0.001: original payload, event id and status untouched; separate record, audit entry, resolved_rounding in the sync status", async () => {
        const row = await put(t.A.tenant.id, { id: "r1" })
        const before = await byId(row.event_id)
        const rowsBefore = await outboxCount()
        const stBefore: any = await erpSyncStatus(c(), t.A.tenant.id, ON)
        expect(stBefore.reconcile).toMatchObject({ mismatch: 1, resolved_rounding: 0 })
        expect(stBefore.reconcile_discrepancies.items[0]).toMatchObject({ event_id: row.event_id, state: "open_discrepancy", difference: "0.001", resolvable: true })

        const mgr = actor("manager")
        const r = await call(mgr, row.event_id, "Customer paid the 3 decimal figure; one fil rounding")
        expect(r).toMatchObject({ ok: true, status: "success", data: { dry_run: false, state: "resolved_rounding", original_event_id: row.event_id, before: { core_amount: "10.000", erp_amount: "10.001", difference: "0.001", state: "open_discrepancy" }, after: { difference_open: "0.000", accepted_difference: "0.001", state: "resolved_rounding" } } })

        const after = await byId(row.event_id)
        expect(after.payload_md5).toBe(before.payload_md5)
        expect(after.payload_text).toBe(before.payload_text)
        expect(after.event_id).toBe(before.event_id)
        expect(after.status).toBe("applied")
        expect(await outboxCount()).toBe(rowsBefore)   // no new event, nothing queued for the ledger
        expect(after.meta.reconcile).toEqual(before.meta.reconcile)
        expect(after.meta.rounding_resolution).toMatchObject({
          original_event_id: row.event_id, original_outbox_id: row.id, actor_id: mgr.id, actor_role: "manager", reason: "Customer paid the 3 decimal figure; one fil rounding",
          before: { core_amount: "10.000", erp_amount: "10.001", difference: "0.001" }, state: "resolved_rounding", request_id: expect.stringMatching(/^req_/),
        })
        expect(Date.parse(after.meta.rounding_resolution.resolved_at)).not.toBeNaN()
        const audits = await auditRows(row.event_id)
        expect(audits).toHaveLength(1)
        expect(audits[0]).toMatchObject({ actor_id: mgr.id, tenant_id: t.A.tenant.id, status: "success" })

        const st: any = await erpSyncStatus(c(), t.A.tenant.id, ON)
        expect(st.reconcile).toMatchObject({ mismatch: 0, resolved_rounding: 1 })
        expect(st.reconcile_discrepancies.open_count).toBe(0)
        expect(st.reconcile_discrepancies.items[0]).toMatchObject({ event_id: row.event_id, state: "resolved_rounding", resolvable: false, resolution: { resolved_by: mgr.id } })
      })

      it("an invoice one fil off (labelled matched by the invoice tolerance) resolves; invoice totals unchanged; -0.001 also resolves", async () => {
        const inv = await put(t.A.tenant.id, { id: "i1", type: "order.invoiced", erp: 10.001, rstatus: "matched", invoiceTotal: 10 })
        const neg = await put(t.A.tenant.id, { id: "n1", erp: 9.999 })
        const b1 = await byId(inv.event_id)
        const st0: any = await erpSyncStatus(c(), t.A.tenant.id, ON)
        expect(st0.reconcile_discrepancies.items.find((i: any) => i.event_id === inv.event_id)).toMatchObject({ state: "within_tolerance", difference: "0.001", resolvable: true })
        const r = await call(actor("owner"), inv.event_id)
        expect(r.ok).toBe(true)
        const a1 = await byId(inv.event_id)
        expect(a1.payload_md5).toBe(b1.payload_md5)
        expect(a1.meta.core).toEqual(b1.meta.core)
        expect(a1.meta.core.expected_invoice_total).toBe(10)
        expect(a1.meta.rounding_resolution.actor_role).toBe("owner")
        const r2 = await call(actor("manager"), neg.event_id)
        expect(r2).toMatchObject({ ok: true, data: { before: { difference: "-0.001" } } })
      })

      it("the report is bounded: exactly matched documents are not items, at most 50 are returned, and the counts cover all of them", async () => {
        for (let i = 0; i < 5; i++) await put(t.A.tenant.id, { id: `exact${i}`, erp: 10, rstatus: "matched" })
        for (let i = 0; i < 52; i++) await put(t.A.tenant.id, { id: `off${i}`, erp: 10.001 })
        const captured = await put(t.A.tenant.id, { id: "fee", type: "payment.captured", erp: 9.499, amount: 10, fee: 0.5, rstatus: "matched" })
        expect((await call(actor("manager"), captured.event_id)).ok).toBe(true)
        const r = (await erpSyncStatus(c(), t.A.tenant.id, ON) as any).reconcile_discrepancies
        expect([r.items.length, r.count, r.open_count, r.has_more]).toEqual([50, 53, 52, true])
        expect(r.items.some((i: any) => i.event_id.includes("exact"))).toBe(false)
      })

      it("refuses 0.002 and larger (discrepancy_exceeds_one_fil) and zero (nothing_to_resolve); nothing is written", async () => {
        const two = await put(t.A.tenant.id, { id: "two", erp: 10.002 })
        const big = await put(t.A.tenant.id, { id: "big", erp: 10.01 })
        const zero = await put(t.A.tenant.id, { id: "zero", erp: 10, rstatus: "matched" })
        const odd = await put(t.A.tenant.id, { id: "odd", erp: 10.0015 })
        for (const [ev, reason] of [[two, "discrepancy_exceeds_one_fil"], [big, "discrepancy_exceeds_one_fil"], [zero, "nothing_to_resolve"], [odd, "discrepancy_figures_unreadable"]] as const) {
          const before = await byId(ev.event_id)
          const r = await call(actor("manager"), ev.event_id)
          expect(r).toMatchObject({ ok: false, error: { details: { reason } } })
          const after = await byId(ev.event_id)
          expect(after.meta_text).toBe(before.meta_text)
          expect(await auditRows(ev.event_id)).toHaveLength(0)
        }
        const noFigure = await put(t.A.tenant.id, { id: "nofig", erp: null })
        expect(await call(actor("manager"), noFigure.event_id)).toMatchObject({ ok: false, error: { details: { reason: "no_ledger_figure" } } })
      })

      it("one resolution per document: same reason replays the same result, another reason is refused already_resolved", async () => {
        const row = await put(t.A.tenant.id, { id: "dup" })
        const first = await call(actor("manager"), row.event_id, "Accepted rounding")
        const afterFirst = await byId(row.event_id)
        const replay = await call(actor("manager"), row.event_id, "Accepted rounding")
        expect(replay).toMatchObject({ ok: true, data: { already: true, before: first.data.before, after: first.data.after } })
        const other = await call(actor("owner"), row.event_id, "A different reason")
        expect(other).toMatchObject({ ok: false, error: { details: { reason: "already_resolved" } } })
        expect((await byId(row.event_id)).meta_text).toBe(afterFirst.meta_text)
        expect(await auditRows(row.event_id)).toHaveLength(1)
      })

      it("is refused 403 for staff, viewers, API clients, system and devices, before anything runs", async () => {
        const row = await put(t.A.tenant.id, { id: "perm" })
        const before = await byId(row.event_id)
        for (const a of [actor("operator"), actor("viewer"), actor("manager", t.A.tenant.id, "api_client"), actor("owner", t.A.tenant.id, "system"), actor("owner", t.A.tenant.id, "device")]) {
          const r = await call(a, row.event_id)
          expect(r.ok).toBe(false)
          expect(["forbidden", "tenant_forbidden"]).toContain(r.error.code)
          expect(new FouladError(r.error.code, "x").status).toBe(403)
        }
        expect((await byId(row.event_id)).meta_text).toBe(before.meta_text)
        expect(await auditRows(row.event_id)).toHaveLength(0)
        // A per-person grant widens it; the role default does not.
        const dryByOperator = await call(actor("operator"), row.event_id, "abc", { dry: true })
        expect(dryByOperator.ok).toBe(false)
      })

      it("is tenant scoped: another business's document reads as not found, and a member of B cannot act in A", async () => {
        const rowA = await put(t.A.tenant.id, { id: "iso" })
        const before = await byId(rowA.event_id)
        const b = actor("manager", t.B.tenant.id)
        expect(await call(b, rowA.event_id, "abc", { tenant: t.B.tenant.id })).toMatchObject({ ok: false, error: { code: "not_found", details: { reason: "rounding_document_not_found" } } })
        expect(await call(b, rowA.event_id, "abc", { tenant: t.A.tenant.id })).toMatchObject({ ok: false })
        expect((await byId(rowA.event_id)).meta_text).toBe(before.meta_text)
        const st: any = await erpSyncStatus(c(), t.B.tenant.id, ON)
        expect(st.reconcile_discrepancies.count).toBe(0)
      })

      it("refuses a document in a closed period (Core filed or ERP closed) and fails closed when ERP's periods cannot be read; the date is never changed", async () => {
        const filed = await put(t.A.tenant.id, { id: "cp1", date: "2026-11-10" })
        const erpClosed = await put(t.A.tenant.id, { id: "cp2", date: "2026-10-10" })
        const open = await put(t.A.tenant.id, { id: "cp3", date: "2026-12-04" })
        const biz = await ensureErpBusiness(c(), t.A.tenant.id)
        await erp().createErpOutboxEvents([{
          event_id: "vat_period_nov:closed", tenant_id: t.A.tenant.id, erp_business_id: biz.erp_business_id, type: "vat.period_closed", source_id: "vat_nov",
          payload: { type: "vat.period_closed", event_id: "vat_period_nov:closed", period_start: "2026-11-01", period_end: "2026-11-30" }, depends_on: [], meta: {}, status: "applied", attempts: 1, next_attempt_at: new Date(),
        }])
        closedPeriodsSource.read = async () => [{ from: "2026-10-01", to: "2026-10-31" }]
        expect(await call(actor("manager"), filed.event_id)).toMatchObject({ ok: false, error: { details: { reason: "rounding_period_closed", period_start: "2026-11-01" } } })
        expect(await call(actor("manager"), erpClosed.event_id)).toMatchObject({ ok: false, error: { details: { reason: "rounding_period_closed", period_start: "2026-10-01" } } })
        closedPeriodsSource.read = async () => null
        expect(await call(actor("manager"), open.event_id)).toMatchObject({ ok: false, error: { details: { reason: "rounding_period_check_unavailable" } } })
        for (const r of [filed, erpClosed, open]) {
          const row = await byId(r.event_id)
          expect(row.meta.rounding_resolution).toBeUndefined()
          expect(JSON.parse(row.payload_text).date).toBe(r.payload.date)
        }
        closedPeriodsSource.read = async () => [{ from: "2026-10-01", to: "2026-10-31" }]
        expect((await call(actor("manager"), open.event_id)).ok).toBe(true)
      })

      it("refuses a dead-lettered or not yet applied document, and an unsupported type", async () => {
        const dead = await put(t.A.tenant.id, { id: "dead", status: "failed_permanent" })
        const pending = await put(t.A.tenant.id, { id: "pend", status: "pending" })
        const dep = await put(t.A.tenant.id, { id: "typ", type: "payment.captured", fee: 0.3, erp: 9.701 })
        expect(await call(actor("manager"), dead.event_id)).toMatchObject({ ok: false, error: { details: { reason: "document_dead_lettered" } } })
        expect(await call(actor("manager"), pending.event_id)).toMatchObject({ ok: false, error: { details: { reason: "document_not_applied" } } })
        expect(await call(actor("manager"), dep.event_id)).toMatchObject({ ok: true, data: { before: { core_amount: "9.700", erp_amount: "9.701" } } })
        const biz = await ensureErpBusiness(c(), t.A.tenant.id)
        const [dr] = await erp().createErpOutboxEvents([{ event_id: "cus_x_1:v1", tenant_id: t.A.tenant.id, erp_business_id: biz.erp_business_id, type: "customer.upserted", source_id: "cus_x_1", payload: { type: "customer.upserted", event_id: "cus_x_1:v1" }, depends_on: [], meta: {}, status: "applied", attempts: 1, next_attempt_at: new Date() }])
        expect(await call(actor("manager"), dr.event_id)).toMatchObject({ ok: false, error: { details: { reason: "rounding_type_not_supported" } } })
      })

      it("dry run writes nothing: no meta change, no audit entry for the resolution, no new row", async () => {
        const row = await put(t.A.tenant.id, { id: "dry" })
        const before = await byId(row.event_id)
        const rows = await outboxCount()
        const r = await call(actor("manager"), row.event_id, "Looking first", { dry: true })
        expect(r).toMatchObject({ ok: true, status: "dry_run" })
        const via = await invoke(c(), actor("manager"), { capability: "accounting.resolve_rounding", tenant: t.A.tenant.id, input: { event_id: row.event_id, reason: "Looking first", dry_run: true }, idempotency_key: `it-dry-${++n}` }, { channel: "app" }) as any
        expect(via).toMatchObject({ ok: true })
        const after = await byId(row.event_id)
        expect(after.meta_text).toBe(before.meta_text)
        expect(String(after.updated_at)).toBe(String(before.updated_at))
        expect(await outboxCount()).toBe(rows)
        expect(await auditRows(row.event_id)).toHaveLength(0)
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON)).reconcile).toMatchObject({ mismatch: 1, resolved_rounding: 0 })
      })

      it("two concurrent executions produce exactly one record (canonical per-order credit lock)", async () => {
        const row = await put(t.A.tenant.id, { id: "race" })
        expect(orderCreditKey(t.A.tenant.id, row.payload.order_id)).toBe(`sedra:order-credit:${t.A.tenant.id}:${row.payload.order_id}`)
        const res = await Promise.all([call(actor("manager"), row.event_id, "Reason one"), call(actor("owner"), row.event_id, "Reason two")])
        expect(res.filter((r) => r.ok && !r.data.already)).toHaveLength(1)
        expect(res.filter((r) => !r.ok).map((r) => r.error.details.reason)).toEqual(["already_resolved"])
        expect(await auditRows(row.event_id)).toHaveLength(1)
        const stored = (await byId(row.event_id)).meta.rounding_resolution
        expect(["Reason one", "Reason two"]).toContain(stored.reason)
      })

      it("the reconciliation sweep neither re-compares a resolved row nor overwrites a resolution made while ERP was being asked", async () => {
        const a = await put(t.A.tenant.id, { id: "sw1" })
        const b = await put(t.A.tenant.id, { id: "sw2" })
        await call(actor("manager"), a.event_id)
        const resolvedBefore = await byId(a.event_id)
        const asked: string[][] = []
        const found = (ev: string, amount: number) => ({ doctype: "Payment Entry", document: `D-${ev}`, docstatus: 1, posting_date: "2026-12-04", amount, outstanding: 0, order_id: null, is_return: 0, payment_type: "Pay" })
        const out = await reconcileBusiness(c(), t.A.tenant.id, {
          env: ON, config: CFG, now: new Date(Date.now() + 10 * 60_000),
          reconcile: async (_cfg, _biz, ids) => {
            asked.push(ids)
            // A person resolves b AFTER the sweep read it and BEFORE it writes ERP's answer.
            await call(actor("manager"), b.event_id)
            return { kind: "ok", missing: [], totals: { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 }, found: { [b.event_id]: found(b.event_id, 10.001) } } as any
          },
        })
        expect(asked).toEqual([[b.event_id]])   // the resolved row is not asked about
        expect(out.checked).toBe(1)
        expect((await byId(a.event_id)).meta_text).toBe(resolvedBefore.meta_text)
        const bAfter = await byId(b.event_id)
        expect(bAfter.meta.rounding_resolution).toMatchObject({ state: "resolved_rounding" })   // not lost to the stale write
      })
    })
  },
})
