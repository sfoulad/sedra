import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import crypto from "node:crypto"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, erpSyncStatus, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { buildRefundedEvent } from "../../src/lib/foulad/erp/events"
import { periodBlockedItems } from "../../src/lib/foulad/erp/period-blocked"
import { correctionEventId, supersedeBlockedEvent, type SupersedeFaultPoint } from "../../src/lib/foulad/erp/supersede"
import { supersedeIntegrity, unclaimLostSupersessions } from "../../src/lib/foulad/erp/supersede-recovery"
import { withCreditLock } from "../../src/lib/foulad/erp/credit-lock"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import type { ErpOutcome } from "../../src/lib/foulad/erp/client"

jest.setTimeout(480 * 1000)

/**
 * Crash safety of accounting.supersede_blocked (owner directive 2026-12-23). Real Postgres. The invariant, checked after EVERY injected fault:
 * the original is never left superseded without its replacement, there is never more than one replacement, and a committed supersession always has both audit rows.
 */
const FAULT_POINTS: SupersedeFaultPoint[] = ["after_lock", "after_claim", "after_insert", "after_audit_original", "after_audit_replacement", "before_commit"]

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("supersede_blocked: atomic and durable", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
            // The capability is switched off by #431 (SUPERSEDE_BLOCKED_AVAILABLE); these specs call the library function directly, as the capability would once it is lifted.
      const SUPERSEDE_ON = ON
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const t: Record<string, any> = {}
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const md5 = (v: unknown) => crypto.createHash("md5").update(JSON.stringify(v)).digest("hex")
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 200 })
      const byId = async (eventId: string) => (await rows({ event_id: eventId }))[0]
      const ready = async (tenantId: string) => {
        await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
        await setErpProvisioningState(c(), tenantId, "ready")
      }
      const invoice = (orderId: string) => ({ type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] })
      const enq = (tenantId: string, type: string, event: any, sourceId: string, dependsOn: string[] = [], meta?: any) =>
        enqueueErpEvent(c(), { tenantId, type: type as any, eventId: event.event_id, sourceId, event, actor: SYSTEM, dependsOn, ...(meta ? { meta } : {}) }, ON)
      /** The invoice row carries Core's expected total (the basis of every credit cap). */
      const enqInvoice = (tenantId: string, orderId: string, total = 10) => enq(tenantId, "order.invoiced", invoice(orderId), orderId, [], { core: { expected_invoice_total: total } })
      /** ERP's closed periods, as the closed_periods report would list them. */
      const erpPeriods = (list: { from: string; to: string }[] | null) => async () => list
      const refund = (refundId: string, orderId: string, at: Date = new Date()) => { const b: any = buildRefundedEvent({ id: refundId, amount: 5, created_at: at }, orderId, "bhd", {}); expect(b.ok).toBe(true); return b.event }
      const refuse = (code: string): ErpOutcome => ({ kind: "permanent", reason: "http_422:rejected", status: 422, code })
      /** A fake ERP: `answer` decides per event; every send is recorded. */
      const fake = (answer: (ev: any) => ErpOutcome) => {
        const calls: string[] = []
        const send: Sender = async (_cfg, _b, req) => { calls.push(String(req.event.event_id)); return answer(req.event) }
        return { calls, send }
      }
      const ok = (ev: any): ErpOutcome => ({ kind: "applied", document: `ACC-${String(ev.event_id).length}`, status: 200, duplicate: false })
      const deliver = (send: Sender) => deliverDue(c(), { env: ON, config: CFG, send })
      const drain = async (send: Sender, n = 5) => { for (let i = 0; i < n; i++) await deliver(send) }
      const reasonOf = async (p: Promise<unknown>) => { try { await p; return null } catch (e: any) { return e?.details?.reason ?? e?.reason ?? e?.message } }

      const DATE = "2026-11-02"
      const sup = (originalEventId: string, over: any = {}) => ({ tenantId: t.A.tenant.id, originalEventId, newDate: DATE, reason: "Period reopened by the accountant", by: "user_accountant", env: SUPERSEDE_ON, closedPeriods: erpPeriods([{ from: "2026-10-01", to: "2026-10-31" }]), ...over })
      const rawRows = async (sql: string, args: any[] = []) => (await pg().raw(sql, args)).rows
      let seq = 0
      /** Invoice applied (total 10), one refund of 5 dead-lettered with period_closed. A fresh order per call. */
      const blocked = async (tenantId = t.A.tenant.id) => {
        seq += 1
        const orderId = `order_cs_${seq}`, refundId = `ref_cs_${seq}`
        await enqInvoice(tenantId, orderId, 10)
        const rf = refund(refundId, orderId, new Date("2026-10-15T09:00:00Z"))
        expect((await enq(tenantId, "payment.refunded", rf, refundId, [`ord_${orderId}:invoiced`])).status).toBe("created")
        await drain(fake((ev) => (ev.type === "payment.refunded" ? refuse("period_closed") : ok(ev))).send, 3)
        expect((await byId(rf.event_id)).status).toBe("failed_permanent")
        return { orderId, rf, id: rf.event_id as string, newId: correctionEventId(rf.event_id, DATE) }
      }
      const auditKeys = async (ids: string[]) => (await rawRows(`select idempotency_key from foulad_audit_log where capability = 'accounting.supersede_blocked' and deleted_at is null order by idempotency_key`)).map((r: any) => r.idempotency_key).filter((k: string) => ids.some((i) => k.startsWith(`${i}:`)))
      const replacementsOf = (id: string) => rawRows(`select event_id, status, tenant_id, meta from foulad_erp_outbox where deleted_at is null and meta->>'supersedes' = ?`, [id])
      /** THE INVARIANT. */
      const expectNothing = async (b: { id: string; newId: string }, payloadSum: string) => {
        const o = await byId(b.id)
        expect(o.meta.superseded_by).toBeUndefined()
        expect(o.meta.superseded_at).toBeUndefined()
        expect(o.status).toBe("failed_permanent")
        expect(md5(o.payload)).toBe(payloadSum)
        expect(await replacementsOf(b.id)).toHaveLength(0)
        expect(await rawRows(`select 1 from foulad_erp_outbox where event_id = ?`, [b.newId])).toHaveLength(0)   // not even a skipped row, soft-deleted or otherwise
        expect(await auditKeys([b.id, b.newId])).toEqual([])
      }
      const expectDone = async (b: { id: string; newId: string }, payloadSum: string) => {
        const o = await byId(b.id)
        expect(o.meta).toMatchObject({ superseded_by: b.newId, superseded_by_actor: "user_accountant", supersede_reason: "Period reopened by the accountant" })
        expect(typeof o.meta.superseded_at).toBe("string")
        expect(o.status).toBe("failed_permanent")
        expect(md5(o.payload)).toBe(payloadSum)
        const reps = await replacementsOf(b.id)
        expect(reps).toHaveLength(1)
        expect(reps[0]).toMatchObject({ event_id: b.newId, status: "pending", tenant_id: t.A.tenant.id })
        expect(await auditKeys([b.id, b.newId])).toEqual([`${b.id}:supersede:original`, `${b.newId}:supersede:replacement`].sort())
      }
      const killOwnBackend = async (trx: any) => {
        const pid = (await trx.raw("select pg_backend_pid() as pid")).rows[0].pid
        await pg().raw("select pg_terminate_backend(?)", [pid])
        await new Promise((r) => setTimeout(r, 150))
      }

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = await mk("erp-cs-synthetic-a")
        t.B = await mk("erp-cs-synthetic-b")
        await ready(t.A.tenant.id)
        await ready(t.B.tenant.id)
      })

      /* ---------------------------------------------------------------- fault injection at every step */
      const MODES = {
        throw: async () => { throw new Error("injected: process fault") },
        kill: async (_p: SupersedeFaultPoint, trx: any) => { await killOwnBackend(trx) },   // pg_terminate_backend of the transaction's own connection (the crash/loss of connection)
        sql_error: async (_p: SupersedeFaultPoint, trx: any) => { await trx.raw("select 1/0") },   // a real database error: the transaction is aborted
      } as const
      for (const [mode, inject] of Object.entries(MODES)) {
        for (const point of FAULT_POINTS) {
          it(`${mode} at ${point}: nothing is left, the retry creates exactly one replacement with its audit, a replay is idempotent`, async () => {
            const b = await blocked()
            const sum = md5((await byId(b.id)).payload)
            const err = await supersedeBlockedEvent(c(), sup(b.id, { fault: async (p: SupersedeFaultPoint, trx: any) => { if (p === point) await inject(p, trx) } })).then(() => null, (e: any) => e)
            expect(err).not.toBeNull()
            await expectNothing(b, sum)
            // The original is still retry-visible and counted as needing a correction.
            const item = (await periodBlockedItems(c(), t.A.tenant.id)).items.find((i) => i.event_id === b.id)!
            expect(item).toMatchObject({ correction_required: true, superseded_by: null })
            expect(((await erpSyncStatus(c(), t.A.tenant.id, ON)) as any).outbox.dead_period_closed).toBeGreaterThanOrEqual(1)
            // Retry (the caller never got an answer): completes once. The lock died with the transaction, so it is free at once.
            const started = Date.now()
            const r = await supersedeBlockedEvent(c(), sup(b.id))
            expect(Date.now() - started).toBeLessThan(3500)
            expect(r).toMatchObject({ original_event_id: b.id, new_event_id: b.newId })
            expect((r as any).already).toBeUndefined()
            await expectDone(b, sum)
            // Lost response: the same call again is the same result, nothing is duplicated.
            const again = await supersedeBlockedEvent(c(), sup(b.id))
            expect(again).toMatchObject({ new_event_id: b.newId, already: true })
            await expectDone(b, sum)
          })
        }
      }

      it("commit fails (connection killed on the last statement): rolled back as a whole", async () => {
        const b = await blocked()
        const sum = md5((await byId(b.id)).payload)
        // The kill lands after the last write; the COMMIT then fails.
        await expect(supersedeBlockedEvent(c(), sup(b.id, { fault: async (p: SupersedeFaultPoint, trx: any) => { if (p === "before_commit") await killOwnBackend(trx) } }))).rejects.toBeDefined()
        await expectNothing(b, sum)
      })

      it("a failure while the replacement is inserted rolls the claim back (insert conflict with different content is refused, nothing survives)", async () => {
        const b = await blocked()
        const sum = md5((await byId(b.id)).payload)
        // Someone else's row already sits under the correction's id with different content.
        await enq(t.A.tenant.id, "payment.refunded", { ...refund("ref_cs_squat", "order_cs_squat", new Date("2026-10-15T09:00:00Z")), event_id: b.newId }, "ref_cs_squat")
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(b.id)))).toBe("correction_not_created")
        const o = await byId(b.id)
        expect(o.meta.superseded_by).toBeUndefined()
        expect(md5(o.payload)).toBe(sum)
        expect(await auditKeys([b.id, b.newId])).toEqual([])
      })

      it("a period filed while the correction is being made: refused, and neither the claim nor a skipped row under the new id survives", async () => {
        const b = await blocked()
        const sum = md5((await byId(b.id)).payload)
        const reason = await reasonOf(supersedeBlockedEvent(c(), sup(b.id, { fault: async (p: SupersedeFaultPoint) => {
          if (p === "after_claim") await enq(t.A.tenant.id, "vat.period_closed", { type: "vat.period_closed", event_id: "bnk_vat_cs_nov:cleared", period_start: "2026-11-01", period_end: "2026-11-30", return_reference: "VAT-CS-NOV" }, "vat_cs_nov")
        } })))
        expect(reason).toBe("superseding_date_in_closed_period")
        await expectNothing(b, sum)
      })

      /* ---------------------------------------------------------------- concurrency */
      it("N parallel executions of the same correction (above the pool size): one replacement, one audit pair, every call succeeds idempotently, none times out", async () => {
        const b = await blocked()
        const sum = md5((await byId(b.id)).payload)
        const res = await Promise.allSettled(Array.from({ length: 12 }, () => supersedeBlockedEvent(c(), sup(b.id))))
        expect(res.filter((x) => x.status === "rejected").map((x: any) => x.reason?.details?.reason ?? x.reason?.message)).toEqual([])
        const out = res.map((x: any) => x.value)
        expect(out.filter((r) => !r.already)).toHaveLength(1)
        expect(out.filter((r) => r.already === true)).toHaveLength(11)
        await expectDone(b, sum)
      })

      it("N parallel executions with different dates: exactly one replacement overall, the others are refused already_superseded", async () => {
        const b = await blocked()
        const sum = md5((await byId(b.id)).payload)
        const dates = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"]
        const res = await Promise.allSettled(dates.map((d) => supersedeBlockedEvent(c(), sup(b.id, { newDate: d }))))
        const ok1 = res.filter((x) => x.status === "fulfilled")
        expect(ok1).toHaveLength(1)
        expect(res.filter((x) => x.status === "rejected").map((x: any) => x.reason?.details?.reason)).toEqual(Array(dates.length - 1).fill("already_superseded"))
        const winner = (ok1[0] as any).value.new_event_id
        const reps = await replacementsOf(b.id)
        expect(reps.map((r: any) => r.event_id)).toEqual([winner])
        expect((await byId(b.id)).meta.superseded_by).toBe(winner)
        expect(await auditKeys([b.id, winner])).toHaveLength(2)
        void sum
      })

      it("a refund holding the order credit lock: the correction waits for it and re-reads the cap (no excessive credit); the claim never happens when it no longer fits", async () => {
        const b = await blocked()
        let holding!: () => void
        const held = new Promise<void>((res) => (holding = res))
        const refundPath = withCreditLock(c(), t.A.tenant.id, b.orderId, async () => {
          holding()
          await new Promise((r) => setTimeout(r, 500))
          await enq(t.A.tenant.id, "payment.refunded", refund(`ref_cs_other_${seq}`, b.orderId), `ref_cs_other_${seq}`, [`ord_${b.orderId}:invoiced`])
        })
        await held
        const correction = supersedeBlockedEvent(c(), sup(b.id)).then(() => "ok", (e: any) => e?.details?.reason)
        await refundPath
        // Invoice 10, a live refund of 5 now exists, the replacement of 5 still fits (5 + 5 = 10): allowed. A second 5 would not.
        expect(await correction).toBe("ok")
        const second = await blocked()
        await enq(t.A.tenant.id, "payment.refunded", refund(`ref_cs_big_${seq}`, second.orderId), `ref_cs_big_${seq}`, [`ord_${second.orderId}:invoiced`])
        await enq(t.A.tenant.id, "payment.refunded", { ...refund(`ref_cs_big2_${seq}`, second.orderId), amount: 0.001 }, `ref_cs_big2_${seq}`, [`ord_${second.orderId}:invoiced`])
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(second.id)))).toBe("superseding_amount_exceeds_remaining")
        expect((await byId(second.id)).meta.superseded_by).toBeUndefined()
        expect(await replacementsOf(second.id)).toHaveLength(0)
      })

      /* ---------------------------------------------------------------- unchanged behaviour */
      it("closed period still refused (dry run and execute), tenant isolation unchanged, nothing written", async () => {
        const b = await blocked()
        const sum = md5((await byId(b.id)).payload)
        for (const dryRun of [true, false]) {
          expect(await reasonOf(supersedeBlockedEvent(c(), sup(b.id, { newDate: "2026-10-20", dryRun })))).toBe("superseding_date_in_closed_period")
          expect(await reasonOf(supersedeBlockedEvent(c(), sup(b.id, { tenantId: t.B.tenant.id, dryRun })))).toBe("supersede_original_not_found")
        }
        await expectNothing(b, sum)
        const dry = await supersedeBlockedEvent(c(), sup(b.id, { dryRun: true }))
        expect(dry).toMatchObject({ dry_run: true, new_event_id: b.newId })
        await expectNothing(b, sum)
        // Tenant B's own supersession of its own event is independent.
        const bb = await blocked(t.B.tenant.id)
        expect(await supersedeBlockedEvent(c(), sup(bb.id, { tenantId: t.B.tenant.id }))).toMatchObject({ new_event_id: bb.newId })
        expect((await byId(bb.id)).tenant_id).toBe(t.B.tenant.id)
        expect((await replacementsOf(bb.id))[0].tenant_id).toBe(t.B.tenant.id)
        await expectNothing(b, sum)
      })

      it("the trx-aware enqueue writes exactly the row the module path writes (parity), and writes nothing outside the transaction", async () => {
        await enqInvoice(t.A.tenant.id, "order_par", 10)
        const mk = (id: string) => ({ ...refund("ref_par", "order_par", new Date("2026-10-15T09:00:00Z")), event_id: id })
        const input = (id: string) => ({ tenantId: t.A.tenant.id, type: "payment.refunded" as const, eventId: id, sourceId: "ref_par", event: mk(id), actor: { type: "user", id: "user_p", correlation_id: "corr_1" } as ErpActor, dependsOn: ["ord_order_par:invoiced"], meta: { supersedes: "x", n: 1 }, notBefore: new Date("2026-12-01T00:00:00Z") })
        const viaModule = await enqueueErpEvent(c(), input("par_module_1"), ON)
        const viaTrx: any = await pg().transaction(async (trx: any) => enqueueErpEvent(c(), input("par_trx_1"), ON, { trx }))
        expect(viaModule.status).toBe("created")
        expect(viaTrx.status).toBe("created")
        const norm = (r: any) => { const { id, event_id, created_at, updated_at, payload, ...rest } = r; return { ...rest, payload: { ...payload, event_id: "-" } } }
        const [m, x] = [await byId("par_module_1"), await byId("par_trx_1")]
        expect(norm(x)).toEqual(norm(m))
        expect(x.id).toMatch(/^erpo_/)
        // A rolled-back transaction leaves no row; a replay on the same id reports the stored one.
        await expect(pg().transaction(async (trx: any) => { await enqueueErpEvent(c(), input("par_trx_2"), ON, { trx }); throw new Error("boom") })).rejects.toThrow("boom")
        expect(await rawRows(`select 1 from foulad_erp_outbox where event_id = 'par_trx_2'`)).toHaveLength(0)
        const replay: any = await pg().transaction(async (trx: any) => enqueueErpEvent(c(), input("par_trx_1"), ON, { trx }))
        expect(replay.status).toBe("exists")
        const clash: any = await pg().transaction(async (trx: any) => enqueueErpEvent(c(), { ...input("par_trx_1"), event: { ...mk("par_trx_1"), date: "2026-11-30" } }, ON, { trx }))
        expect(clash.status).toBe("exists")   // a pending row is not payload-locked; supersede itself never accepts an existing row (correction_not_created)
      })

      /* ---------------------------------------------------------------- damage that already exists */
      it("detects and repairs a supersession damaged by the old flow: claimed with no replacement", async () => {
        const b = await blocked()
        const before = await byId(b.id)
        const sum = md5(before.payload)
        // The old flow's crash window: the claim committed, the replacement never was.
        await pg().raw(`update foulad_erp_outbox set meta = meta || ?::jsonb where event_id = ?`, [JSON.stringify({ superseded_by: b.newId, superseded_at: "2026-12-22T10:00:00Z", superseded_by_actor: "user_old", supersede_reason: "old flow" }), b.id])
        expect(((await supersedeIntegrity(c(), t.A.tenant.id)).counts)).toMatchObject({ claimed_without_replacement: 1, replacement_without_metadata: 0 })
        expect((await supersedeIntegrity(c(), t.B.tenant.id)).damaged).toBe(false)   // tenant scoped
        // Counted as needing a correction, not as done.
        expect((await periodBlockedItems(c(), t.A.tenant.id)).items.find((i) => i.event_id === b.id)).toMatchObject({ correction_required: true, superseded_by: null })
        // A retry never reports success on a missing replacement.
        for (const date of [DATE, "2026-11-20"]) expect(await reasonOf(supersedeBlockedEvent(c(), sup(b.id, { newDate: date })))).toBe("supersede_replacement_missing")
        // Dry run lists, changes nothing.
        expect(await unclaimLostSupersessions(c(), { tenantId: t.A.tenant.id, by: "platform_ops" })).toMatchObject({ dry_run: true, candidates: 1, unclaimed: [b.id] })
        expect((await byId(b.id)).meta.superseded_by).toBe(b.newId)
        const done = await unclaimLostSupersessions(c(), { tenantId: t.A.tenant.id, by: "platform_ops", dryRun: false })
        expect(done.unclaimed).toEqual([b.id])
        const after = await byId(b.id)
        expect(after.meta.superseded_by).toBeUndefined()
        expect(after.meta.supersede_unclaimed).toMatchObject({ previous_superseded_by: b.newId, by: "platform_ops" })
        expect(after.event_id).toBe(before.event_id)
        expect(after.status).toBe(before.status)
        expect(md5(after.payload)).toBe(sum)
        expect(await rawRows(`select 1 from foulad_audit_log where idempotency_key = ?`, [`${b.id}:supersede:unclaim:${b.newId}`])).toHaveLength(1)
        expect((await supersedeIntegrity(c(), t.A.tenant.id)).damaged).toBe(false)
        // Then the correction works, atomically.
        expect(await supersedeBlockedEvent(c(), sup(b.id))).toMatchObject({ new_event_id: b.newId })
        expect(await replacementsOf(b.id)).toHaveLength(1)
      })

      it("never creates a second replacement: a live replacement under an original that does not point at it (old-flow damage) refuses the same and any other date", async () => {
        const b = await blocked()
        const o = await byId(b.id)
        // The old flow's other crash shape: replacement committed, the original's claim undone or never written.
        const made = await enq(t.A.tenant.id, "payment.refunded", { ...o.payload, event_id: b.newId, date: DATE }, o.source_id, [], { supersedes: b.id, corrects_event_id: b.id })
        expect(made.status).toBe("created")
        for (const date of [DATE, "2026-11-20"]) for (const dryRun of [true, false]) expect(await reasonOf(supersedeBlockedEvent(c(), sup(b.id, { newDate: date, dryRun })))).toBe("supersede_replacement_exists")
        expect((await replacementsOf(b.id)).map((r: any) => r.event_id)).toEqual([b.newId])
        expect((await byId(b.id)).meta.superseded_by).toBeUndefined()
        expect((await supersedeIntegrity(c(), t.A.tenant.id)).counts.replacement_without_metadata).toBe(1)
      })

      it("never un-claims when the replacement id exists in any form (soft-deleted), nor when it exists live", async () => {
        const b = await blocked()
        await supersedeBlockedEvent(c(), sup(b.id))
        // Live replacement: nothing damaged.
        expect((await supersedeIntegrity(c(), t.A.tenant.id)).damaged).toBe(false)
        // Soft-delete the replacement: reported, never un-claimed.
        await pg().raw(`update foulad_erp_outbox set deleted_at = now() where event_id = ?`, [b.newId])
        const d = await supersedeIntegrity(c(), t.A.tenant.id)
        expect(d.claimed_without_replacement).toEqual([{ event_id: b.id, tenant_id: t.A.tenant.id, superseded_by: b.newId, replacement_soft_deleted: true }])
        const r = await unclaimLostSupersessions(c(), { tenantId: t.A.tenant.id, by: "platform_ops", dryRun: false })
        expect(r.unclaimed).toEqual([])
        expect(r.skipped).toEqual([{ event_id: b.id, reason: "replacement_soft_deleted" }])
        expect((await byId(b.id)).meta.superseded_by).toBe(b.newId)
      })

      it("detects a replacement without the original's metadata and a supersession without its audit rows", async () => {
        const b = await blocked()
        await supersedeBlockedEvent(c(), sup(b.id))
        expect((await supersedeIntegrity(c(), t.A.tenant.id)).damaged).toBe(false)
        await pg().raw(`update foulad_erp_outbox set meta = meta - 'superseded_at' where event_id = ?`, [b.id])
        await pg().raw(`delete from foulad_audit_log where idempotency_key = ?`, [`${b.newId}:supersede:replacement`])
        const d = await supersedeIntegrity(c(), t.A.tenant.id)
        expect(d.counts).toMatchObject({ claimed_without_replacement: 0, replacement_without_metadata: 1, audit_missing: 1 })
        expect(d.audit_missing[0]).toMatchObject({ event_id: b.newId, role: "replacement" })
      })
    })
  },
})
