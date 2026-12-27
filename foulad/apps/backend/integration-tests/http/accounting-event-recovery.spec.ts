import crypto from "node:crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, previewRetryFailed, retryFailedErpEvents, type Sender } from "../../src/lib/foulad/erp/outbox"
import { recoverEvents, recoveryReport, REQUEUE_MAX_PER_CALL, REQUEUE_MAX_PER_DAY } from "../../src/lib/foulad/erp/recovery"
import type { ReconcileResult } from "../../src/lib/foulad/erp/client"
import { invoke } from "../../src/lib/foulad/pipeline"
import { HELD_BOOKING_UNCONFIRMED } from "../../src/lib/foulad/erp/booking-wire"
import { correctionEventId } from "../../src/lib/foulad/erp/supersede"

jest.setTimeout(240 * 1000)

/**
 * Per-event recovery of failed accounting events (lib/foulad/erp/recovery.ts) on real PostgreSQL with a fake ERP transport
 * (the posting-status lookup and the delivery sender are stubs; no ERP is ever called).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("accounting event recovery", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const t: Record<string, any> = {}
      let n = 0
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any

      const pay = (id: string, orderId: string, date = "2026-12-04") => ({ type: "payment.captured", event_id: `pay_${id}:captured`, order_id: orderId, date, amount: 5.495, provider: "other" })
      const refund = (id: string, orderId: string, amount: number) => ({ type: "payment.refunded", event_id: `ref_${id}:refunded`, order_id: orderId, date: "2026-12-04", amount })
      const seed = async (tenantId: string, ev: any, o: any = {}) => {
        const biz = await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), tenantId, "ready")
        const [row] = await erp().createErpOutboxEvents([{
          event_id: ev.event_id, tenant_id: tenantId, erp_business_id: biz.erp_business_id, type: ev.type, source_id: ev.order_id ?? "src", payload: ev, depends_on: [], meta: null,
          status: "failed_permanent", attempts: 30, next_attempt_at: new Date(Date.now() - 3600_000), last_error_reason: "retries_exhausted:http_503", last_http_status: 503, ...o,
        }])
        return row
      }
      const snap = async () => (await pg().raw("select event_id, tenant_id, status, attempts, last_error_reason, last_http_status, md5(payload::text) as payload_md5, next_attempt_at, created_at, meta from foulad_erp_outbox order by event_id")).rows as any[]
      const one = async (eventId: string) => (await snap()).find((r) => r.event_id === eventId)
      const notPosted = (): ((cfg: any, b: string, ids: string[]) => Promise<ReconcileResult>) => async (_c, _b, ids) => ({ kind: "ok", found: {}, missing: ids, totals: { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 } })
      const posted = (doc = "ACC-PAY-0001"): ((cfg: any, b: string, ids: string[]) => Promise<ReconcileResult>) => async (_c, _b, ids) => ({ kind: "ok", found: Object.fromEntries(ids.map((i) => [i, { doctype: "Payment Entry", document: doc, docstatus: 1, posting_date: "2026-12-04", amount: 5.495, outstanding: null }])), missing: [], totals: { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 } })
      const base = (tenantId: string, ids: string[], o: any = {}) => ({
        tenantId, mode: "requeue" as const, eventIds: ids, reason: "ERP site recovered after the migration window", tenantKind: "real" as const, dryRun: true,
        actor: { id: "user_it_mgr", role: "manager" }, requestId: `req_it_${++n}`, env: ON, config: CFG, lookup: notPosted(), ...o,
      })
      const dry = (tenantId: string, ids: string[], o: any = {}) => recoverEvents(c(), base(tenantId, ids, o))
      const exec = (tenantId: string, ids: string[], digest: string, o: any = {}) => recoverEvents(c(), base(tenantId, ids, { dryRun: false, digest, ...o }))

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.TEST = await mk("rec-test-a", true)
        t.REAL = await mk("rec-real-a", false)
        t.OTHER = await mk("rec-real-b", false)
      })

      it("dry run writes nothing and shows each event, its amount, cause and ERP status", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("d1", "order_d1"))
        const before = JSON.stringify(await snap())
        const out = await dry(r, ["pay_d1:captured"])
        expect(JSON.stringify(await snap())).toBe(before)
        expect(out).toMatchObject({ dry_run: true, executed: 0, tenant_class: "real", actionable: ["pay_d1:captured"], daily_used: 0, daily_cap: REQUEUE_MAX_PER_DAY })
        expect(out.items[0]).toMatchObject({ action: "requeue", cause: "transient_exhausted", amount: "5.495", currency: "BHD", erp_status: "not_posted", attempts: 30 })
        expect(out.digest).toMatch(/^[a-f0-9]{64}$/)
      })

      it("requires a reason, a digest, a typed tenant kind, and at most 25 events per call", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("c1", "order_c1"))
        await expect(dry(r, ["pay_c1:captured"], { reason: "short" })).rejects.toMatchObject({ details: { reason: "recovery_reason_required" } })
        await expect(exec(r, ["pay_c1:captured"], undefined as any)).rejects.toMatchObject({ details: { reason: "recovery_not_bound_to_preview" } })
        const many = Array.from({ length: REQUEUE_MAX_PER_CALL + 1 }, (_, i) => `pay_x${i}:captured`)
        await expect(dry(r, many)).rejects.toMatchObject({ details: { reason: "recovery_cap_per_call" } })
        await expect(dry(r, [])).rejects.toMatchObject({ details: { reason: "recovery_event_ids_required" } })
        // A real business cannot be typed as test, and a test business cannot be recovered as real.
        await expect(dry(r, ["pay_c1:captured"], { tenantKind: "test" })).rejects.toMatchObject({ details: { reason: "tenant_kind_mismatch" } })
        await expect(dry(t.TEST.tenant.id, ["pay_c1:captured"])).rejects.toMatchObject({ details: { reason: "tenant_kind_mismatch" } })
        expect(await dry(t.TEST.tenant.id, ["pay_c1:captured"], { tenantKind: "test" })).toMatchObject({ tenant_class: "synthetic_qa" })
        // Accounting sync off: nothing is recovered.
        await expect(dry(r, ["pay_c1:captured"], { env: OFF })).rejects.toMatchObject({ details: { reason: "erp_sync_off" } })
      })

      it("requeues one event: payload, attempts and last error untouched, history and audit appended, nothing sent", async () => {
        const r = t.REAL.tenant.id
        const row = await seed(r, pay("r1", "order_r1"), { meta: { reconcile: { status: "matched" } } })
        const b = await one("pay_r1:captured")
        const d = await dry(r, ["pay_r1:captured"])
        const out = await exec(r, ["pay_r1:captured"], d.digest, { requestId: "req_it_exec_1" })
        expect(out).toMatchObject({ dry_run: false, executed: 1, daily_used: 1 })
        const a = await one("pay_r1:captured")
        expect(a.status).toBe("pending")
        expect(a.payload_md5).toBe(b.payload_md5)
        expect(a.attempts).toBe(30)
        expect(a.last_error_reason).toBe("retries_exhausted:http_503")
        expect(a.last_http_status).toBe(503)
        expect(new Date(a.created_at).getTime()).toBe(new Date(b.created_at).getTime())
        expect(new Date(a.next_attempt_at).getTime()).toBeGreaterThan(new Date(b.next_attempt_at).getTime())
        expect(a.meta.reconcile).toEqual({ status: "matched" })
        expect(a.meta.recovery.history).toHaveLength(1)
        expect(a.meta.recovery.history[0]).toMatchObject({
          action: "requeue", actor_id: "user_it_mgr", role: "manager", request_id: "req_it_exec_1", digest: d.digest, reason: "ERP site recovered after the migration window",
          before: { status: "failed_permanent", attempts: 30, last_error_reason: "retries_exhausted:http_503", last_http_status: 503 }, after: { status: "pending", attempts: 30 },
        })
        const audit = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "accounting.requeue_event", tenant_id: r }, { take: 10 })
        expect(audit).toHaveLength(1)
        expect(audit[0]).toMatchObject({ actor_id: "user_it_mgr", status: "success", request_id: "req_it_exec_1" })
        expect(audit[0].result_summary).toMatchObject({ before_status: "failed_permanent", after_status: "pending" })
        expect(row.id).toBeTruthy()
        // The delivery job now takes it exactly as before (the cap leaves one supervised attempt) and keeps the history.
        const sent: string[] = []
        const send: Sender = async (_cfg, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "ACC-PAY-0002", status: 200, duplicate: false } }
        await deliverDue(c(), { env: ON, config: CFG, send })
        const done = await one("pay_r1:captured")
        expect(sent).toEqual(["pay_r1:captured"])
        expect(done.status).toBe("applied")
        expect(done.meta.recovery.history).toHaveLength(1)
      })

      it("is idempotent: the same approved call repeated writes nothing more", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("i1", "order_i1"))
        const d = await dry(r, ["pay_i1:captured"])
        await exec(r, ["pay_i1:captured"], d.digest)
        const mid = JSON.stringify(await snap())
        const again = await exec(r, ["pay_i1:captured"], d.digest)
        expect(again).toMatchObject({ replayed: true, executed: 0 })
        expect(JSON.stringify(await snap())).toBe(mid)
        expect(await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "accounting.requeue_event" }, { take: 10 })).toHaveLength(1)
      })

      it("two simultaneous requeues of the same approval have one effect", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("k1", "order_k1"))
        const d = await dry(r, ["pay_k1:captured"])
        const res = await Promise.all([exec(r, ["pay_k1:captured"], d.digest), exec(r, ["pay_k1:captured"], d.digest)])
        expect(res.map((x) => x.executed).sort()).toEqual([0, 1])
        expect(res.filter((x) => x.replayed)).toHaveLength(1)
        const a = await one("pay_k1:captured")
        expect(a.meta.recovery.history).toHaveLength(1)
        expect(await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "accounting.requeue_event" }, { take: 10 })).toHaveLength(1)
      })

      it("lost response: ERP already holds the document, so the event is marked posted and never re-sent", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("p1", "order_p1"))
        const b = await one("pay_p1:captured")
        const d = await dry(r, ["pay_p1:captured"], { lookup: posted("ACC-PAY-0099") })
        expect(d.items[0]).toMatchObject({ action: "mark_posted_at_erp", erp_status: "posted", erp_document: "ACC-PAY-0099" })
        const out = await exec(r, ["pay_p1:captured"], d.digest, { lookup: posted("ACC-PAY-0099") })
        expect(out.executed).toBe(1)
        const a = await one("pay_p1:captured")
        expect(a.status).toBe("failed_permanent")
        expect(a.payload_md5).toBe(b.payload_md5)
        expect(a.last_error_reason).toBe(b.last_error_reason)
        expect(a.meta.recovery.posted_at_erp).toMatchObject({ document: "ACC-PAY-0099", by: "user_it_mgr" })
        const sent: string[] = []
        await deliverDue(c(), { env: ON, config: CFG, send: async (_c, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "X", status: 200, duplicate: false } } })
        expect(sent).toEqual([])
        // Another requeue is refused, and the report counts it apart from failures.
        expect((await dry(r, ["pay_p1:captured"])).items[0]).toMatchObject({ action: "refused", refusal: "already_posted_at_erp" })
        const rep: any = await recoveryReport(c(), { tenantId: r })
        expect(rep.by_cause.already_posted_at_erp.count).toBe(1)
      })

      it("posting status that cannot be established fails closed (lookup error, gateway not configured, type the lookup cannot see)", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("u1", "order_u1"))
        const good = await dry(r, ["pay_u1:captured"])
        const bad = [
          { lookup: async () => ({ kind: "retryable", reason: "http_503", status: 503 }) as ReconcileResult },
          { lookup: async () => { throw new Error("socket hang up") } },
          { config: null },
        ]
        for (const o of bad) {
          const d = await dry(r, ["pay_u1:captured"], o)
          expect(d.items[0]).toMatchObject({ action: "refused", refusal: "posting_status_unknown", erp_status: "unknown" })
          expect(d.actionable).toEqual([])
          // A digest from an earlier good dry run cannot be used once the status is unknown: nothing is written.
          const before = JSON.stringify(await snap())
          await expect(exec(r, ["pay_u1:captured"], good.digest, o)).rejects.toMatchObject({ details: { reason: "recovery_set_changed" } })
          expect(JSON.stringify(await snap())).toBe(before)
        }
        // ERP answers "missing" for an id it was not asked about: unknown, never assumed not posted.
        const d = await dry(r, ["pay_u1:captured"], { lookup: async () => ({ kind: "ok", found: {}, missing: [], totals: {} }) as any })
        expect(d.items[0]).toMatchObject({ refusal: "posting_status_unknown", detail: "not_in_lookup_answer" })
      })

      it("refuses a closed VAT period, non-retryable causes, and rows of another business", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("v1", "order_v1", "2026-12-10"))
        await seed(r, { type: "vat.period_closed", event_id: "vat_it_1:closed", period_start: "2026-12-01", period_end: "2026-12-15" } as any, { status: "pending", attempts: 0, last_error_reason: null })
        expect((await dry(r, ["pay_v1:captured"])).items[0]).toMatchObject({ action: "refused", refusal: "closed_period" })
        await seed(r, pay("n1", "order_n1"), { last_error_reason: "http_422:rejected:period_closed" })
        await seed(r, pay("n2", "order_n2"), { last_error_reason: "not_live_business" })
        await seed(r, pay("n3", "order_n3"), { last_error_reason: "business_mismatch" })
        const out = await dry(r, ["pay_n1:captured", "pay_n2:captured", "pay_n3:captured"])
        expect(out.items.map((i) => [i.refusal, i.cause])).toEqual([["cause_not_retryable", "erp_rejected_422"], ["cause_not_retryable", "not_eligible"], ["cause_not_retryable", "business_mismatch"]])
        // Cross-tenant: an event of OTHER named under REAL is not found, and OTHER's row is untouched.
        await seed(t.OTHER.tenant.id, pay("o1", "order_o1"))
        const x = await dry(r, ["pay_o1:captured"])
        expect(x.items[0]).toMatchObject({ action: "refused", refusal: "not_found" })
        expect(x.actionable).toEqual([])
        const d = await dry(r, ["pay_v1:captured"])
        expect((await one("pay_o1:captured")).status).toBe("failed_permanent")
        expect(d.actionable).toEqual([])
      })

      it("a closed period that appears after the dry run refuses the execution and writes nothing", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("w1", "order_w1", "2026-12-10"))
        const d = await dry(r, ["pay_w1:captured"])
        expect(d.actionable).toHaveLength(1)
        await seed(r, { type: "vat.period_closed", event_id: "vat_it_2:closed", period_start: "2026-12-01", period_end: "2026-12-15" } as any, { status: "pending", attempts: 0, last_error_reason: null })
        const before = JSON.stringify(await snap())
        await expect(exec(r, ["pay_w1:captured"], d.digest)).rejects.toMatchObject({ details: { reason: "recovery_set_changed" } })
        expect(JSON.stringify(await snap())).toBe(before)
      })

      it("revalidates financial eligibility: a refund above its invoice is refused", async () => {
        const r = t.REAL.tenant.id
        await seed(r, { type: "order.invoiced", event_id: "ord_order_f1:invoiced", order_id: "order_f1", date: "2026-12-04", lines: [] } as any, { status: "applied", attempts: 1, last_error_reason: null, meta: { core: { expected_invoice_total: "5.000" } } })
        await seed(r, refund("f1", "order_f1", 3), { status: "applied", attempts: 1, last_error_reason: null })
        await seed(r, refund("f2", "order_f1", 2.5))
        expect((await dry(r, ["ref_f2:refunded"])).items[0]).toMatchObject({ action: "refused", refusal: "financial_eligibility:refund_exceeds_invoice" })
        await seed(r, refund("f3", "order_f1", 2))
        expect((await dry(r, ["ref_f3:refunded"])).items[0]).toMatchObject({ action: "requeue" })
        // A held refund is recorded and still to be sent: it takes its room under the cap.
        await seed(r, refund("f4", "order_f1", 2), { status: "held", attempts: 0, last_error_reason: "erp_refund_fields_unconfirmed" })
        expect((await dry(r, ["ref_f3:refunded"])).items[0]).toMatchObject({ action: "refused", refusal: "financial_eligibility:refund_exceeds_invoice" })
        expect((await retryFailedErpEvents(c(), r, ["ref_f3:refunded"])).excluded).toEqual([{ event_id: "ref_f3:refunded", reason: "refund_exceeds_invoice" }])
      })

      it("daily cap per business", async () => {
        const r = t.REAL.tenant.id
        const history = Array.from({ length: REQUEUE_MAX_PER_DAY }, (_, i) => ({ at: new Date().toISOString(), action: "requeue", mode: "requeue", i }))
        await seed(r, pay("h0", "order_h0"), { status: "applied", meta: { recovery: { history } } })
        await seed(r, pay("h1", "order_h1"))
        const d = await dry(r, ["pay_h1:captured"])
        expect(d.daily_used).toBe(REQUEUE_MAX_PER_DAY)
        await expect(exec(r, ["pay_h1:captured"], d.digest)).rejects.toMatchObject({ details: { reason: "recovery_cap_per_day" } })
        expect((await one("pay_h1:captured")).status).toBe("failed_permanent")
      })

      it("acknowledge_unrecoverable: row untouched, evidence appended, retryable causes refused, repeat is a no-op", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("a1", "order_a1"), { last_error_reason: "http_422:rejected:period_closed", last_http_status: 422, attempts: 1 })
        await seed(r, pay("a2", "order_a2"))
        const b = await one("pay_a1:captured")
        const d = await dry(r, ["pay_a1:captured", "pay_a2:captured"], { mode: "acknowledge_unrecoverable" })
        expect(d.items.map((i) => i.action)).toEqual(["acknowledge_unrecoverable", "refused"])
        expect(d.items[1].refusal).toBe("cause_is_retryable")
        const d1 = await dry(r, ["pay_a1:captured"], { mode: "acknowledge_unrecoverable" })
        const out = await exec(r, ["pay_a1:captured"], d1.digest, { mode: "acknowledge_unrecoverable" })
        expect(out.executed).toBe(1)
        const a = await one("pay_a1:captured")
        expect(a).toMatchObject({ status: "failed_permanent", attempts: 1, last_error_reason: "http_422:rejected:period_closed", payload_md5: b.payload_md5 })
        expect(a.meta.recovery.acknowledged).toMatchObject({ by: "user_it_mgr", role: "manager", cause: "erp_rejected_422" })
        expect((await exec(r, ["pay_a1:captured"], d1.digest, { mode: "acknowledge_unrecoverable" })).replayed).toBe(true)
        expect((await one("pay_a1:captured")).meta.recovery.history).toHaveLength(1)
      })

      it("the report separates synthetic QA from real, exact amounts per currency, causes and owners", async () => {
        await seed(t.REAL.tenant.id, pay("s1", "order_s1"))
        await seed(t.REAL.tenant.id, pay("s2", "order_s2"), { last_error_reason: "http_422:rejected:x", attempts: 1 })
        await seed(t.TEST.tenant.id, pay("s3", "order_s3"))
        await seed(t.TEST.tenant.id, pay("s4", "order_s4"), { status: "held", attempts: 0, last_error_reason: "erp_not_deployed" })
        const rep: any = await recoveryReport(c())
        expect(rep).toMatchObject({ read_only: true, scope: { kind: "platform" }, totals: { failed_or_waiting: 4 } })
        expect(rep.by_class.real).toMatchObject({ count: 2, amounts: { BHD: "10.990" } })
        expect(rep.by_class.synthetic_qa).toMatchObject({ count: 2 })
        expect(rep.by_cause.transient_exhausted).toMatchObject({ count: 2, nature: "transient", retryable: true, owner: "infrastructure" })
        expect(rep.by_cause.held_erp_not_deployed).toMatchObject({ count: 1, nature: "by_design", release_path: true })
        expect(rep.by_cause.erp_rejected_422).toMatchObject({ retryable: false, owner: "erp" })
        expect(JSON.stringify(rep)).not.toMatch(/customer_name|Test Shopper/)
        const one_: any = await recoveryReport(c(), { tenantId: t.TEST.tenant.id })
        expect(one_.scope).toEqual({ kind: "tenant", tenant_id: t.TEST.tenant.id })
        expect(one_.totals.failed_or_waiting).toBe(2)
      })

      it("a period_closed original superseded by a correction is never requeued or acknowledged; a missing replacement is its own class", async () => {
        const r = t.REAL.tenant.id
        const blocked = { last_error_reason: "http_422:rejected:period_closed", last_http_status: 422, attempts: 1, meta: { erp_code: "period_closed" } }
        await seed(r, { type: "order.invoiced", event_id: "ord_order_sp1:invoiced", order_id: "order_sp1", date: "2026-10-01", lines: [] } as any, { status: "applied", attempts: 1, last_error_reason: null, meta: { core: { expected_invoice_total: "10.000" } } })
        await seed(r, refund("sp1", "order_sp1", 3), blocked)
        // supersedeBlockedEvent is switched off by a code constant (#431), so the superseded state is written directly. It mirrors exactly what
        // supersedeBlockedEvent stores: a replacement row enqueued under the correction id, and meta.superseded_by on the original (a jsonb_set).
        const newId = correctionEventId("ref_sp1:refunded", "2026-12-05")
        const enq = await enqueueErpEvent(c(), { tenantId: r, type: "payment.refunded", eventId: newId, sourceId: "order_sp1", event: { ...refund("sp1", "order_sp1", 3), event_id: newId, date: "2026-12-05" }, actor: { type: "user", id: "user_accountant", correlation_id: null } }, ON)
        expect(enq.status).toBe("created")
        await pg().raw(`update foulad_erp_outbox set meta = jsonb_set(coalesce(meta, '{}'::jsonb), '{superseded_by}', to_jsonb(?::text), true) where event_id = ? and tenant_id = ?`, [newId, "ref_sp1:refunded", r])
        await pg().raw(`update foulad_erp_outbox set supersedes = ? where event_id = ? and tenant_id = ?`, ["ref_sp1:refunded", newId, r])
        expect((await one("ref_sp1:refunded")).meta.superseded_by).toBe(newId)
        // Replacement id points to nothing: the crash-lost case.
        await seed(r, refund("sp2", "order_sp1", 2), { ...blocked, meta: { erp_code: "period_closed", superseded_by: "ref_sp2:refunded:corr0000000000" } })
        const fp = async (id: string) => (await pg().raw("select md5(payload::text || status || meta::text || attempts::text || coalesce(last_error_reason, '')) as m from foulad_erp_outbox where event_id = ?", [id])).rows[0].m
        const before = { sp1: await fp("ref_sp1:refunded"), sp2: await fp("ref_sp2:refunded") }
        for (const mode of ["requeue", "acknowledge_unrecoverable"] as const) {
          const d = await dry(r, ["ref_sp1:refunded", "ref_sp2:refunded"], { mode })
          expect(d.items.map((i) => [i.action, i.refusal])).toEqual([["refused", "superseded_by_correction"], ["refused", "superseded_replacement_missing"]])
          expect(d.actionable).toEqual([])
          // Executing (with any digest) is refused and names the refusal; nothing is written.
          const err: any = await exec(r, ["ref_sp1:refunded", "ref_sp2:refunded"], d.digest, { mode }).catch((e) => e)
          expect(err?.details?.reason).toBe("recovery_set_changed")
          expect(err.details.refused.map((x: any) => x.refusal)).toEqual(["superseded_by_correction", "superseded_replacement_missing"])
        }
        expect({ sp1: await fp("ref_sp1:refunded"), sp2: await fp("ref_sp2:refunded") }).toEqual(before)
        const rep: any = await recoveryReport(c(), { tenantId: r })
        expect(rep.by_cause.superseded_by_correction).toMatchObject({ count: 1, nature: "by_design", retryable: false })
        expect(rep.by_cause.superseded_replacement_missing).toMatchObject({ count: 1, nature: "defect", owner: "core", retryable: false })
        expect(rep.by_cause.erp_rejected_422).toBeUndefined()
      })

      it("a live replacement blocks recovery even when the original's claim is lost; a skipped replacement is not live", async () => {
        const r = t.REAL.tenant.id
        const blocked = { last_error_reason: "http_422:rejected:period_closed", last_http_status: 422, attempts: 1 }
        const fp = async (id: string) => (await pg().raw("select md5(payload::text || status || coalesce(meta::text, '') || attempts::text || coalesce(last_error_reason, '')) as m from foulad_erp_outbox where event_id = ?", [id])).rows[0].m
        await seed(r, { type: "order.invoiced", event_id: "ord_order_lc:invoiced", order_id: "order_lc", date: "2026-10-01", lines: [] } as any, { status: "applied", attempts: 1, last_error_reason: null, meta: { core: { expected_invoice_total: "10.000" } } })
        // (a) Lost claim: the original carries no superseded_by, but a live replacement names it through the `supersedes` column.
        await seed(r, refund("lc1", "order_lc", 3), { ...blocked, meta: { erp_code: "period_closed" } })
        await seed(r, { ...refund("lc1", "order_lc", 3), event_id: "ref_lc1:refunded:corrAAAAAAAAAA", date: "2026-12-05" }, { status: "pending", attempts: 0, last_error_reason: null, last_http_status: null, supersedes: "ref_lc1:refunded" })
        // (b) A legacy replacement that carries the link in meta only counts as well.
        await seed(r, refund("lc2", "order_lc", 2), { ...blocked, meta: { erp_code: "period_closed" } })
        await seed(r, { ...refund("lc2", "order_lc", 2), event_id: "ref_lc2:refunded:corrBBBBBBBBBB", date: "2026-12-05" }, { status: "pending", attempts: 0, last_error_reason: null, last_http_status: null, meta: { supersedes: "ref_lc2:refunded" } })
        // (c) A skipped replacement is never sent: with a claim the original is "replacement missing"; without a claim it is an ordinary 422 dead letter.
        await seed(r, refund("lc3", "order_lc", 1), { ...blocked, meta: { erp_code: "period_closed", superseded_by: "ref_lc3:refunded:corrCCCCCCCCCC" } })
        await seed(r, { ...refund("lc3", "order_lc", 1), event_id: "ref_lc3:refunded:corrCCCCCCCCCC", date: "2026-12-05" }, { status: "skipped", attempts: 0, last_error_reason: "closed_period", last_http_status: null, supersedes: "ref_lc3:refunded" })
        await seed(r, refund("lc4", "order_lc", 1), { ...blocked, meta: { erp_code: "period_closed" } })
        await seed(r, { ...refund("lc4", "order_lc", 1), event_id: "ref_lc4:refunded:corrDDDDDDDDDD", date: "2026-12-05" }, { status: "skipped", attempts: 0, last_error_reason: "closed_period", last_http_status: null, supersedes: "ref_lc4:refunded" })
        const ids = ["ref_lc1:refunded", "ref_lc2:refunded", "ref_lc3:refunded"]
        const before = await Promise.all([...ids, "ref_lc4:refunded"].map(fp))
        for (const mode of ["requeue", "acknowledge_unrecoverable"] as const) {
          const d = await dry(r, ids, { mode })
          expect(d.items.map((i) => i.refusal)).toEqual(["superseded_by_correction", "superseded_by_correction", "superseded_replacement_missing"])
          expect(d.items[0].detail).toBe("ref_lc1:refunded:corrAAAAAAAAAA")
          expect(d.items[2].detail).toMatch(/re-run the correction/)
          expect(d.actionable).toEqual([])
          const err: any = await exec(r, ids, d.digest, { mode }).catch((e) => e)
          expect(err?.details?.reason).toBe("recovery_set_changed")
          expect(err.details.refused.map((x: any) => x.refusal)).toEqual(["superseded_by_correction", "superseded_by_correction", "superseded_replacement_missing"])
        }
        // lc4 has only a skipped replacement and no claim: not superseded, an ordinary non-retryable 422.
        expect((await dry(r, ["ref_lc4:refunded"])).items[0]).toMatchObject({ action: "refused", refusal: "cause_not_retryable", cause: "erp_rejected_422" })
        expect(await Promise.all([...ids, "ref_lc4:refunded"].map(fp))).toEqual(before)
        const rep: any = await recoveryReport(c(), { tenantId: r })
        expect(rep.by_cause.superseded_by_correction.count).toBe(2)
        expect(rep.by_cause.superseded_replacement_missing.count).toBe(1)
        expect(rep.by_cause.erp_rejected_422.count).toBe(1)
      })

      it("retry_failed leaves acknowledged, posted, booking, invalid, filed-period and over-cap rows, and records each requeue", async () => {
        const r = t.REAL.tenant.id
        await seed(r, pay("g1", "order_g1"))
        await seed(r, pay("ak", "order_ak"), { meta: { recovery: { acknowledged: { by: "user_it_mgr" } } } })
        await seed(r, pay("pe", "order_pe"), { meta: { recovery: { posted_at_erp: { document: "ACC-PAY-1" } } } })
        await seed(r, pay("bk", "bkg_1"), { meta: { booking_lifecycle: { kind: "receipt" } }, last_error_reason: "contract:amount" })
        await seed(r, pay("bm", "order_bm"), { last_error_reason: "business_mismatch" })
        await seed(r, { ...pay("iv", "order_iv"), amount: -1 })
        await seed(r, pay("vp", "order_vp", "2026-12-10"))
        await seed(r, { type: "vat.period_closed", event_id: "vat_it_rf:closed", period_start: "2026-12-08", period_end: "2026-12-15" } as any, { status: "pending", attempts: 0, last_error_reason: null })
        await seed(r, { type: "order.invoiced", event_id: "ord_order_rf:invoiced", order_id: "order_rf", date: "2026-12-04", lines: [] } as any, { status: "applied", attempts: 1, last_error_reason: null, meta: { core: { expected_invoice_total: "5.000" } } })
        // Each refund fits the invoice alone; together they exceed it, so only one may go.
        await seed(r, refund("rf1", "order_rf", 3))
        await seed(r, refund("rf2", "order_rf", 3))
        const excluded = { "pay_ak:captured": "acknowledged_unrecoverable", "pay_pe:captured": "already_posted_at_erp", "pay_bk:captured": "booking_held", "pay_bm:captured": "business_mismatch", "pay_iv:captured": "payload_invalid", "pay_vp:captured": "closed_period" }
        const pre: any = await previewRetryFailed(c(), r)
        expect(Object.fromEntries(pre.excluded.map((e: any) => [e.event_id, e.reason]))).toEqual(excluded)
        const before = await snap()
        const out: any = await retryFailedErpEvents(c(), r, undefined, { env: ON, by: { id: "user_it_mgr", role: "manager", requestId: "req_rf" } })
        const reasons = Object.fromEntries(out.excluded.map((e: any) => [e.event_id, e.reason]))
        expect(reasons).toMatchObject(excluded)
        const refunds = ["ref_rf1:refunded", "ref_rf2:refunded"]
        expect(out.event_ids.filter((i: string) => refunds.includes(i))).toHaveLength(1)
        expect(Object.values(reasons).filter((x) => x === "refund_exceeds_invoice")).toHaveLength(1)
        expect(out.event_ids.sort()).toEqual(["pay_g1:captured", out.event_ids.find((i: string) => refunds.includes(i))].sort())
        for (const id of Object.keys(reasons)) expect(await one(id)).toEqual(before.find((x) => x.event_id === id))
        const a = await one("pay_g1:captured")
        expect(a).toMatchObject({ status: "pending", attempts: 0 })
        expect(a.meta.recovery.retries).toEqual([expect.objectContaining({ actor_id: "user_it_mgr", role: "manager", request_id: "req_rf", before: expect.objectContaining({ attempts: 30, last_error_reason: "retries_exhausted:http_503" }) })])
        const audit = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "accounting.retry_failed", tenant_id: r }, { take: 10 })
        expect(audit).toHaveLength(2)
      })

      it("a booking row whose event fails the contract stays held: not dead-lettered, not retried, not requeued", async () => {
        const r = t.REAL.tenant.id
        await ensureErpBusiness(c(), r, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), r, "ready")
        const ev = { ...pay("bh", "bkg_2"), amount: -1 }
        await enqueueErpEvent(c(), { tenantId: r, type: "payment.captured", eventId: ev.event_id, sourceId: "rec_bh", event: ev, actor: { type: "system", id: "system", correlation_id: null }, hold: HELD_BOOKING_UNCONFIRMED, meta: { booking_lifecycle: {} } }, ON)
        expect(await one(ev.event_id)).toMatchObject({ status: "held", last_error_reason: HELD_BOOKING_UNCONFIRMED })
        expect((await retryFailedErpEvents(c(), r)).requeued).toBe(0)
        await seed(r, pay("bx", "bkg_3"), { meta: { booking_lifecycle: {} } })
        expect((await dry(r, ["pay_bx:captured"])).items[0]).toMatchObject({ action: "refused", refusal: "booking_held" })
      })

      it("the daily cap holds for two simultaneous calls on different events", async () => {
        const r = t.REAL.tenant.id
        const history = Array.from({ length: REQUEUE_MAX_PER_DAY - 1 }, (_, i) => ({ at: new Date().toISOString(), action: "requeue", mode: "requeue", i }))
        await seed(r, pay("q0", "order_q0"), { status: "applied", meta: { recovery: { history } } })
        await seed(r, pay("q1", "order_q1"))
        await seed(r, pay("q2", "order_q2"))
        const d1 = await dry(r, ["pay_q1:captured"]), d2 = await dry(r, ["pay_q2:captured"])
        const res = await Promise.allSettled([exec(r, ["pay_q1:captured"], d1.digest), exec(r, ["pay_q2:captured"], d2.digest)])
        expect(res.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"])
        expect((await snap()).filter((x) => ["pay_q1:captured", "pay_q2:captured"].includes(x.event_id) && x.status === "pending")).toHaveLength(1)
      })

      describe("who may call it", () => {
        const who = (type: any, id: string, role: any, extra: any = {}) => ({ type, id, scopes: "*" as const, platformAdmin: false, memberships: { [t.REAL.tenant.id]: role }, ...extra })
        const call = (actor: any, capability = "accounting.requeue_event") =>
          invoke(c(), actor, { capability, tenant: t.REAL.tenant.id, input: { event_ids: ["pay_z1:captured"], reason: "ERP site recovered after the migration window", tenant_kind: "real", dry_run: true }, idempotency_key: `it-rec-${++n}-${Math.random()}` } as any, { channel: "rest" } as any)

        it("only a person with the role and the permission; never staff, viewers, machines, devices, system or an acting administrator", async () => {
          await seed(t.REAL.tenant.id, pay("z1", "order_z1"))
          const denied: any[] = [
            who("user", "u_op", "operator"), who("user", "u_view", "viewer"), who("api_client", "ac_1", "owner"), who("device", "dev_1", "owner"), who("system", "sys_1", "owner"),
            { ...who("user", "u_admin", "manager", { platformAdmin: true }), actingAs: { grantId: "aag_1", tenantId: t.REAL.tenant.id } },
          ]
          for (const a of denied) for (const cap of ["accounting.requeue_event", "accounting.acknowledge_unrecoverable"]) {
            const out: any = await call(a, cap).catch((e) => e)
            expect(out?.ok).not.toBe(true)
          }
          // A manager reaches the dry run; with no ERP gateway configured the posting status is unknown, so it fails closed.
          const ok: any = await call(who("user", "u_mgr", "manager"))
          expect(ok.ok).toBe(true)
          expect(ok.data.items[0]).toMatchObject({ action: "refused", refusal: "posting_status_unknown" })
          const rep: any = await invoke(c(), who("user", "u_mgr2", "manager"), { capability: "accounting.recovery_report", tenant: t.REAL.tenant.id, input: {} } as any, { channel: "rest" } as any)
          expect(rep.ok).toBe(true)
        })
      })
    })
  },
})
