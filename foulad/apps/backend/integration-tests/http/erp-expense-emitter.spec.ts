import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, retryFailedErpEvents, type Sender } from "../../src/lib/foulad/erp/outbox"
import { listExpenses } from "../../src/lib/foulad/expenses"
import { classifyResponse } from "../../src/lib/foulad/erp/client"
import { afterExpenseCreated, afterExpenseDeleted, afterExpenseUpdated, attachErpSync, erpCorrections, reconcileExpenses } from "../../src/lib/foulad/erp/expense-emit"

jest.setTimeout(240 * 1000)

/**
 * Expense emitter at the persistence boundary: real Postgres and the real outbox, a fake ERP. The fake answers with the EXACT reply
 * and error shapes documented in sedra-erp docs/core-contracts/erp-expenses.md (read from origin/main); this is conformance against
 * that documented contract, NOT against the deployed ERP. The real gateway is never called. The emitter flag is on only inside this spec.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP expense emitter", () => {
      const ENV = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_EXPENSE_EMITTER: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const mp = () => c().resolve(MERCHANT_PAYMENTS_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const today = () => new Date().toISOString().slice(0, 10)
      const x = () => ({ tenantId: t.A.tenant.id, actor: { type: "user", id: "usr_it" } })

      const mk = async (over: any = {}) => { const r = await mp().createExpenses({ tenant_id: t.A.tenant.id, expense_date: today(), amount: "110.000", currency_code: "bhd", category: "rent", payment_method: "bank_transfer", revision: 1, created_by: "usr_it", source: "manual", vat_recoverable: true, ...over }); return (await mp().listExpenses({ id: r.id }, { take: 1 }))[0] }
      const outbox = async (expenseId: string) => (await erp().listErpOutboxEvents({ source_id: expenseId }, { take: 50 })).sort((a: any, b: any) => +new Date(a.created_at) - +new Date(b.created_at))
      const status = async (row: any) => ((await attachErpSync(c(), t.A.tenant.id, [row], [{ id: row.id }], ENV)) as any)[0].erp_sync

      /** The documented replies of erp-expenses.md (Frappe wraps a success in {"message": ...}; a refusal is the flat 422 body of apply_event). */
      const ok = (ev: any, extra: any = {}) => ({ status: 200, body: { message: { ok: true, document: "ACC-JV-2026-00091", doctype: "Journal Entry", event_id: ev.event_id, duplicate: false, ...extra } } })
      const refuse = (ev: any, code: string) => ({ status: 422, body: { ok: false, error: "rejected", detail: "refused", event_id: ev.event_id, code } })
      const gateway = (answer: (ev: any, n: number) => { status: number; body: any }) => {
        const calls: string[] = []
        const send: Sender = async (_cfg, _biz, req) => { calls.push(String(req.event.event_id)); const r = answer(req.event, calls.filter((i) => i === req.event.event_id).length); return classifyResponse(r.status, r.body) }
        return { calls, send }
      }
      const deliver = (send: Sender, now?: Date) => deliverDue(c(), { env: ENV, config: CFG, send, ...(now ? { now } : {}) })
      const later = (h: number) => new Date(Date.now() + h * 3600e3)

      beforeEach(async () => {
        const r = await provisionTenant(c(), { handle: "erp-expense-a", name: "erp-expense-a" })
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        t.A = r
        await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), r.tenant.id, "ready")
      })

      it("C: concurrent reconciles and a racing normal enqueue after a failed enqueue leave exactly one outbox row and one ledger-bound event", async () => {
        const e = await mk() // committed in Core, never enqueued: the gap
        expect(await status(e)).toEqual({ status: "not_synced", reason: "never_sent" })
        const runs = await Promise.all([
          reconcileExpenses(c(), { tenantId: t.A.tenant.id, dryRun: false }, ENV),
          reconcileExpenses(c(), { tenantId: t.A.tenant.id, dryRun: false }, ENV),
          afterExpenseCreated(c(), x(), e, ENV),
          afterExpenseCreated(c(), x(), e, ENV),
        ])
        expect(runs.length).toBe(4)
        const rows = await outbox(e.id)
        expect(rows.map((r: any) => r.event_id)).toEqual([`exp_${e.id}:recorded`])
        const g = gateway((ev) => ok(ev))
        await deliver(g.send); await deliver(g.send)
        expect(g.calls).toEqual([`exp_${e.id}:recorded`])
        expect(await status(e)).toEqual({ status: "synced", reason: null })
        // a later reconcile has nothing to do
        expect(await reconcileExpenses(c(), { tenantId: t.A.tenant.id }, ENV)).toMatchObject({ gaps: 0 })
      })

      it("B: the reversal is accepted but the replacement is refused: held with the code, retried after the fix, never a second reversal", async () => {
        const e = await mk()
        await afterExpenseCreated(c(), x(), e, ENV)
        const first = gateway((ev) => ok(ev)); await deliver(first.send)
        await mp().updateExpenses({ id: e.id, amount: "120.000", revision: 2 })
        const e2 = (await mp().listExpenses({ id: e.id }, { take: 1 }))[0]
        await afterExpenseUpdated(c(), x(), e, e2, ENV)
        await afterExpenseUpdated(c(), x(), e, e2, ENV) // a replay of the same edit
        const bad = gateway((ev) => (ev.type === "expense.reversed" ? ok(ev) : refuse(ev, "period_closed")))
        await deliver(bad.send); await deliver(bad.send, later(3))
        expect(bad.calls.filter((i) => i.endsWith(":rev2"))).toHaveLength(1)
        expect(bad.calls.filter((i) => i.endsWith(":rec2"))).toHaveLength(1) // refused once, never retried
        expect(await status(e2)).toEqual({ status: "held", reason: "period_closed", correction: "replacement_held" })
        expect((await erp().listErpOutboxEvents({ event_id: `exp_${e.id}:rec2` }, { take: 1 }))[0]).toMatchObject({ status: "failed_permanent", last_error_reason: "http_422:rejected:period_closed" })
        // the cause is fixed: the dead letter is retried under the same id
        await retryFailedErpEvents(c(), t.A.tenant.id, [`exp_${e.id}:rec2`], { env: ENV })
        const good = gateway((ev) => ok(ev)); await deliver(good.send)
        expect(good.calls).toEqual([`exp_${e.id}:rec2`])
        expect(await status(e2)).toEqual({ status: "synced", reason: null })
        await afterExpenseUpdated(c(), x(), e, e2, ENV)
        const rows = await outbox(e.id)
        expect(rows.filter((r: any) => r.type === "expense.reversed")).toHaveLength(1)
        expect(rows.filter((r: any) => r.type === "expense.recorded").map((r: any) => r.event_id)).toEqual([`exp_${e.id}:recorded`, `exp_${e.id}:rec2`])
      })

      it("E3: a delete whose reversal ERP refuses stays discoverable, held and counted; once accepted it reads removed; a retry is idempotent", async () => {
        const e = await mk()
        await afterExpenseCreated(c(), x(), e, ENV)
        await deliver(gateway((ev) => ok(ev)).send)
        await mp().softDeleteExpenses(e.id)
        const gone = (await mp().listExpenses({ id: e.id }, { take: 1, withDeleted: true }))[0]
        await afterExpenseDeleted(c(), x(), gone, ENV)
        await deliver(gateway((ev) => refuse(ev, "already_reversed")).send)
        const held = { status: "held", reason: "already_reversed", correction: "reversal_held" }
        expect(await status(gone)).toEqual(held)
        expect(((await erpCorrections(c(), t.A.tenant.id, ENV)) as any)?.items.map((i: any) => ({ id: i.row.id, ...i.erp_sync }))).toEqual([{ id: e.id, ...held }])
        expect(await reconcileExpenses(c(), { tenantId: t.A.tenant.id, dryRun: false }, ENV)).toMatchObject({ held: 1, gaps: 0, enqueued: 0, corrections: { reversal_held: 1 } })
        await afterExpenseDeleted(c(), x(), gone, ENV) // replay
        await retryFailedErpEvents(c(), t.A.tenant.id, [`exp_${e.id}:deleted`], { env: ENV })
        await deliver(gateway((ev) => ok(ev)).send)
        expect(await status(gone)).toEqual({ status: "synced", reason: null })
        expect(await erpCorrections(c(), t.A.tenant.id, ENV)).toEqual({ status: "ok", items: [], next_cursor: null })
        expect((await outbox(e.id)).filter((r: any) => r.type === "expense.reversed")).toHaveLength(1)
      })

      describe("D: conformance with the documented ERP replies (erp-expenses.md), not the deployed ERP", () => {
        it("200 with duplicate:true is applied (a replay is as good as applied), and a legacy reply has no result", async () => {
          const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
          await deliver(gateway((ev) => ok(ev, { duplicate: true })).send)
          expect((await outbox(e.id))[0]).toMatchObject({ status: "applied", erp_document: "ACC-JV-2026-00091", meta: { erp_duplicate: true } })
          expect(await status(e)).toEqual({ status: "synced", reason: null })
        })
        for (const code of ["period_closed", "duplicate_reference", "already_reversed", "not_an_expense", "supplier_missing"]) {
          it(`422 rejected ${code} is dead-lettered with the code and never retried`, async () => {
            const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
            const g = gateway((ev) => refuse(ev, code))
            await deliver(g.send); await deliver(g.send, later(2)); await deliver(g.send, later(48))
            expect(g.calls).toHaveLength(1)
            expect((await outbox(e.id))[0]).toMatchObject({ status: "failed_permanent", last_error_reason: `http_422:rejected:${code}`, attempts: 1 })
            expect(await status(e)).toEqual({ status: "held", reason: code })
          })
        }
        it("503 busy, retry is retried with backoff and then applied", async () => {
          const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
          const g = gateway((ev, n) => (n === 1 ? { status: 503, body: { ok: false, error: "busy, retry", event_id: ev.event_id } } : ok(ev)))
          expect(await deliver(g.send)).toMatchObject({ retrying: 1, dead_lettered: 0 })
          expect((await outbox(e.id))[0]).toMatchObject({ status: "pending", last_error_reason: "http_503" })
          expect(await status(e)).toEqual({ status: "pending", reason: "erp_unavailable" })
          await deliver(g.send, later(2))
          expect(g.calls).toHaveLength(2)
          expect((await outbox(e.id))[0].status).toBe("applied")
        })
        it("migration_not_ready is retried with backoff and is never exhausted into the dead letter, unlike a plain 503", async () => {
          const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
          const id = `exp_${e.id}:recorded`
          const notReady = gateway((ev) => ({ status: 503, body: { ok: false, error: "migration not ready", code: "migration_not_ready", event_id: ev.event_id } }))
          await erp().updateErpOutboxEvents({ id: (await outbox(e.id))[0].id, attempts: 30 }) // ERP_MAX_ATTEMPTS
          expect(await deliver(notReady.send)).toMatchObject({ retrying: 1, dead_lettered: 0 })
          expect((await outbox(e.id))[0]).toMatchObject({ status: "pending", last_error_reason: "erp_not_ready" })
          expect(await status(e)).toEqual({ status: "pending", reason: "erp_not_ready" })
          const plain = gateway((ev) => ({ status: 503, body: { ok: false, error: "busy, retry", event_id: ev.event_id } }))
          expect(await deliver(plain.send, later(3))).toMatchObject({ dead_lettered: 1 })
          expect((await outbox(e.id))[0]).toMatchObject({ event_id: id, status: "failed_permanent", last_error_reason: "retries_exhausted:http_503" })
          expect(await status(e)).toEqual({ status: "held", reason: "erp_unavailable" })
        })
        it("erp_not_ready is capped at 7 days: the row is then held and reads erp_unavailable, and the cap never counts a fresh row", async () => {
          const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
          const notReady = gateway((ev) => ({ status: 503, body: { ok: false, error: "migration not ready", code: "migration_not_ready", event_id: ev.event_id } }))
          expect(await deliver(notReady.send)).toMatchObject({ retrying: 1, dead_lettered: 0 })
          const first = (await outbox(e.id))[0]
          expect(typeof first.meta?.erp_not_ready_since).toBe("string") // stamped once, at the first not-ready answer
          expect(await deliver(notReady.send, later(24 * 6))).toMatchObject({ retrying: 1, dead_lettered: 0 }) // day 6: still retrying
          expect((await outbox(e.id))[0].meta.erp_not_ready_since).toBe(first.meta.erp_not_ready_since) // not re-stamped
          expect(await deliver(notReady.send, later(24 * 7 + 1))).toMatchObject({ dead_lettered: 1 })
          expect((await outbox(e.id))[0]).toMatchObject({ status: "failed_permanent", last_error_reason: "retries_exhausted:erp_not_ready_7d" })
          expect(await status(e)).toEqual({ status: "held", reason: "erp_unavailable" })
        })
        it("the not-ready clock restarts: a requeued row is not held again at once, and any other answer clears it", async () => {
          const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
          const notReady = gateway((ev) => ({ status: 503, body: { ok: false, error: "migration not ready", code: "migration_not_ready", event_id: ev.event_id } }))
          await deliver(notReady.send)
          expect(await deliver(notReady.send, later(24 * 8))).toMatchObject({ dead_lettered: 1 }) // held after the 7 days
          await retryFailedErpEvents(c(), t.A.tenant.id, [`exp_${e.id}:recorded`], { env: ENV }) // the runbook requeue
          expect((await outbox(e.id))[0].meta?.erp_not_ready_since ?? null).toBeNull()
          expect(await deliver(notReady.send, later(24 * 8 + 1))).toMatchObject({ retrying: 1, dead_lettered: 0 }) // a fresh clock, not held again
          expect(typeof (await outbox(e.id))[0].meta.erp_not_ready_since).toBe("string")
          // any other answer (a plain 503) clears the clock
          const plain = gateway((ev) => ({ status: 503, body: { ok: false, error: "busy, retry", event_id: ev.event_id } }))
          await deliver(plain.send, later(24 * 8 + 3))
          expect((await outbox(e.id))[0]).toMatchObject({ status: "pending", last_error_reason: "http_503" })
          expect((await outbox(e.id))[0].meta?.erp_not_ready_since ?? null).toBeNull()
        })
      })
      it("a failed corrections lookup omits the erp_corrections array and keeps only the error key", async () => {
        const prev = { f: process.env.SEDRA_ERP_EXPENSE_EMITTER, d: process.env.SEDRA_DISABLE_ERP_SYNC }
        process.env.SEDRA_ERP_EXPENSE_EMITTER = "1"; process.env.SEDRA_DISABLE_ERP_SYNC = ""
        try {
          const e = await mk(); await afterExpenseCreated(c(), x(), e, ENV)
          const container: any = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { ...pg(), raw: (sql: string, a: any) => (String(sql).includes("e.deleted_at is not null") ? Promise.reject(new Error("db down")) : pg().raw(sql, a)), transaction: pg().transaction?.bind(pg()) } : c().resolve(k)) }
          const out: any = await listExpenses({ container, tenantId: t.A.tenant.id, actor: { type: "user", id: "usr_it" } }, {})
          expect(out.erp_corrections_error).toBe("erp_corrections_unavailable")
          expect(out).not.toHaveProperty("erp_corrections")
          const ok: any = await listExpenses({ container: c(), tenantId: t.A.tenant.id, actor: { type: "user", id: "usr_it" } }, {})
          expect(ok.erp_corrections).toEqual([]); expect(ok).not.toHaveProperty("erp_corrections_error")
        } finally {
          if (prev.f === undefined) delete process.env.SEDRA_ERP_EXPENSE_EMITTER; else process.env.SEDRA_ERP_EXPENSE_EMITTER = prev.f
          if (prev.d === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC; else process.env.SEDRA_DISABLE_ERP_SYNC = prev.d
        }
      })
    })
  },
})
