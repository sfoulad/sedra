import { spawn } from "node:child_process"
import path from "node:path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, erpRefusedPeriodClosedCount, retryFailedErpEvents, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { buildRefundedEvent } from "../../src/lib/foulad/erp/events"
import { periodBlockedItems } from "../../src/lib/foulad/erp/period-blocked"
import { correctionEventId, supersedeBlockedEvent } from "../../src/lib/foulad/erp/supersede"
import { orderCreditKey } from "../../src/lib/foulad/order-credit-lock"
import type { ErpOutcome } from "../../src/lib/foulad/erp/client"
import { interruptible } from "../helpers/interrupt"

jest.setTimeout(240 * 1000)

/**
 * Owner directive 2026-12-23: the correction of a period-blocked event survives process interruption, a failed transaction, retries and concurrent
 * calls. Real PostgreSQL; a fake ERP gateway. No live gateway is ever called.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("supersede of a period-blocked event: atomic, durable, one replacement", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      let tenant = ""
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const q = async (sql: string, args: any[] = []) => (await pg().raw(sql, args)).rows
      const byId = async (eventId: string) => (await erp().listErpOutboxEvents({ event_id: eventId }, { take: 1 }))[0]
      const enq = (type: string, event: any, sourceId: string, dependsOn: string[] = [], meta?: any) =>
        enqueueErpEvent(c(), { tenantId: tenant, type: type as any, eventId: event.event_id, sourceId, event, actor: SYSTEM, dependsOn, ...(meta ? { meta } : {}) }, ON)
      const refund = (refundId: string, orderId: string, at = new Date("2026-10-15T09:00:00Z")) => { const b: any = buildRefundedEvent({ id: refundId, amount: 5, created_at: at }, orderId, "bhd", {}); expect(b.ok).toBe(true); return b.event }
      const reasonOf = async (p: Promise<unknown>) => { try { await p; return null } catch (e: any) { return e?.details?.reason ?? e?.message } }

      /** An invoiced order whose refund ERP refused with period_closed. */
      const blocked = async (n: string, total = 10) => {
        const orderId = `order_${n}`
        await enq("order.invoiced", { type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] }, orderId, [], { core: { expected_invoice_total: total } })
        const rf = refund(`ref_${n}`, orderId)
        await enq("payment.refunded", rf, `ref_${n}`, [`ord_${orderId}:invoiced`])
        const send: Sender = async (_cfg, _b, req): Promise<ErpOutcome> => req.event.type === "payment.refunded"
          ? { kind: "permanent", reason: "http_422:rejected", status: 422, code: "period_closed" }
          : { kind: "applied", document: "ACC-1", status: 200, duplicate: false }
        for (let i = 0; i < 3; i++) await deliverDue(c(), { env: ON, config: CFG, send })
        expect((await byId(rf.event_id)).meta.erp_code).toBe("period_closed")
        return { rf, orderId }
      }
      const input = (originalEventId: string, over: any = {}) => ({ tenantId: tenant, originalEventId, newDate: "2026-11-02", reason: "Period reopened by the accountant", by: "user_accountant", env: ON, closedPeriods: async () => [] as { from: string; to: string }[], ...over })
      const run = (originalEventId: string, over: any = {}, container: any = c()) => supersedeBlockedEvent(container, input(originalEventId, over))

      /** What the database holds for one original: its claim, its replacement rows and its audit rows. */
      const state = async (eventId: string) => ({
        claim: (await byId(eventId)).meta.superseded_by ?? null,
        replacements: (await q(`select event_id, status from foulad_erp_outbox where tenant_id = ? and meta->>'supersedes' = ? and deleted_at is null order by event_id`, [tenant, eventId])).map((r: any) => `${r.event_id}:${r.status}`),
        audits: (await q(`select count(*)::int as n from foulad_audit_log where tenant_id = ? and capability = 'accounting.supersede_blocked' and (input_redacted->>'event_id' = ? or input_redacted->>'supersedes' = ?)`, [tenant, eventId, eventId]))[0].n,
      })
      const untouched = { claim: null, replacements: [], audits: 0 }
      const complete = (eventId: string) => { const id = correctionEventId(eventId, "2026-11-02"); return { claim: id, replacements: [`${id}:pending`], audits: 2 } }
      const originalKept = async (rf: any) => { const o = await byId(rf.event_id); expect(o.status).toBe("failed_permanent"); expect(o.payload).toEqual(rf) }

      /** A real database fault on a write of the correction. */
      const withTrigger = async (table: string, when: string, body: string, fn: () => Promise<void>) => {
        await q(`create or replace function sup_fault() returns trigger language plpgsql as $f$ begin ${body} return new; end $f$`)
        await q(`create trigger sup_fault before ${when} on ${table} for each row execute function sup_fault()`)
        try { await fn() } finally { await q(`drop trigger sup_fault on ${table}`) }
      }

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const r = await provisionTenant(c(), { handle: "erp-sup-synthetic", name: "erp-sup-synthetic" })
        await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        tenant = r.tenant.id
        await ensureErpBusiness(c(), tenant, { booksStartAt: new Date("2026-01-01T00:00:00Z") })
        await setErpProvisioningState(c(), tenant, "ready")
      })

      describe.each([1, 2, 3, 4, 5, 6, "before_commit", "after_commit"] as const)("the process stops at boundary %s", (at) => {
        it("nothing or the whole correction is in the database, and running it again ends with exactly one replacement", async () => {
          const { rf } = await blocked(`stop_${at}`)
          const i = interruptible(c(), at)
          await reasonOf(run(rf.event_id, {}, i.container))
          const after = await state(rf.event_id)
          expect([untouched, complete(rf.event_id)]).toContainEqual(after)
          if (at === "before_commit") expect(after).toEqual(untouched)
          if (at === "after_commit") expect(after).toEqual(complete(rf.event_id))
          await originalKept(rf)
          const again: any = await run(rf.event_id)
          expect(!!again.already).toBe(after.claim !== null)
          expect(await state(rf.event_id)).toEqual(complete(rf.event_id))
        })
      })

      describe.each([1, 2, 4, "before_commit", "after_commit"] as const)("the operating system process is killed at boundary %s", (at) => {
        it("SIGKILL leaves nothing or everything, releases the lock and can be run again", async () => {
          const { rf } = await blocked(`kill_${at}`)
          const { connection } = pg().client.config
          const url = connection.connectionString ?? `postgres://${encodeURIComponent(connection.user)}:${encodeURIComponent(connection.password)}@${connection.host}:${connection.port}/${connection.database}`
          const { env: _env, closedPeriods: _closed, ...rest } = input(rf.event_id)
          const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", path.join(__dirname, "../helpers/supersede-child.ts")],
            { cwd: path.join(__dirname, "../.."), env: { ...ON, NODE_OPTIONS: "", SUPERSEDE_CHILD: JSON.stringify({ connection: url, at, input: rest }) } })
          let out = ""
          await new Promise<void>((resolve, reject) => {
            const read = (d: any) => { out += d; if (out.includes("STOPPED\n")) resolve() }
            child.stdout.on("data", read)
            child.stderr.on("data", (d) => { out += d })
            child.on("exit", (code) => reject(new Error(`child ended (${code}) before the boundary: ${out}`)))
          })
          const exited = new Promise((resolve) => child.once("exit", (_c, signal) => resolve(signal)))
          child.kill("SIGKILL")
          expect(await exited).toBe("SIGKILL")
          await originalKept(rf)
          expect(await state(rf.event_id)).toEqual(at === "after_commit" ? complete(rf.event_id) : untouched)
          await run(rf.event_id)
          expect(await state(rf.event_id)).toEqual(complete(rf.event_id))
        })
      })

      describe("the transaction fails", () => {
        it.each([
          ["the claim on the original", "foulad_erp_outbox", "update", "if new.meta->>'superseded_by' is not null then raise exception 'injected'; end if;"],
          ["the insert of the replacement", "foulad_erp_outbox", "insert", "if new.meta->>'supersedes' is not null then raise exception 'injected'; end if;"],
          ["the audit of the original", "foulad_audit_log", "insert", "if new.input_redacted->>'role' = 'original' then raise exception 'injected'; end if;"],
          ["the audit of the replacement", "foulad_audit_log", "insert", "if new.input_redacted->>'role' = 'replacement' then raise exception 'injected'; end if;"],
          ["a lost connection at the replacement", "foulad_erp_outbox", "insert", "if new.meta->>'supersedes' is not null then perform pg_terminate_backend(pg_backend_pid()); end if;"],
        ])("%s: the call fails, nothing is kept and a later run succeeds", async (name, table, when, body) => {
          const { rf } = await blocked(`fault_${name.replace(/\W/g, "_")}`)
          await withTrigger(table, when, body, async () => {
            await expect(run(rf.event_id)).rejects.toBeDefined()
            expect(await state(rf.event_id)).toEqual(untouched)
            await originalKept(rf)
          })
          await run(rf.event_id)
          expect(await state(rf.event_id)).toEqual(complete(rf.event_id))
        })
      })

      it("retries answer already, and only because the replacement exists", async () => {
        const { rf } = await blocked("retry")
        await run(rf.event_id)
        for (let i = 0; i < 3; i++) expect((await run(rf.event_id) as any).already).toBe(true)
        expect(await state(rf.event_id)).toEqual(complete(rf.event_id))
      })

      it("concurrent calls make one replacement, and the database refuses a second one", async () => {
        const { rf } = await blocked("race", 20)
        const dates = ["2026-11-02", "2026-11-02", "2026-11-03", "2026-11-03", "2026-11-04", "2026-11-05"]
        const results = await Promise.allSettled(dates.map((newDate) => run(rf.event_id, { newDate })))
        const made = results.filter((r) => r.status === "fulfilled" && !(r.value as any).already) as PromiseFulfilledResult<any>[]
        expect(made).toHaveLength(1)
        for (const r of results) if (r.status === "rejected") expect(["already_superseded", "refund_in_progress"]).toContain((r.reason as any).details?.reason)
        expect((await state(rf.event_id)).replacements).toEqual([`${made[0].value.new_event_id}:pending`])
        await expect(q(
          `insert into foulad_erp_outbox (id, event_id, supersedes, tenant_id, erp_business_id, type, source_id, payload, next_attempt_at)
           select 'erpo_second', event_id || 'x', supersedes, tenant_id, erp_business_id, type, source_id, payload, now() from foulad_erp_outbox where event_id = ?`, [made[0].value.new_event_id]))
          .rejects.toThrow(/IDX_foulad_erp_outbox_supersedes_unique/)
      })

      it("a claim with no replacement is shown as uncorrected and is recovered by the next correction", async () => {
        const { rf } = await blocked("stranded")
        const lost = correctionEventId(rf.event_id, "2026-11-09")
        await q(`update foulad_erp_outbox set meta = jsonb_set(meta, '{superseded_by}', to_jsonb(?::text)) where event_id = ?`, [lost, rf.event_id])
        expect((await periodBlockedItems(c(), tenant)).items[0]).toMatchObject({ superseded_by: null, correction_required: true })
        expect(await erpRefusedPeriodClosedCount(c(), tenant)).toBe(1)
        const out: any = await run(rf.event_id)
        expect(out.already).toBeUndefined()
        expect(await state(rf.event_id)).toEqual(complete(rf.event_id))
        expect((await byId(out.new_event_id)).meta.correction.recovered_claim).toBe(lost)
        expect(await erpRefusedPeriodClosedCount(c(), tenant)).toBe(0)
      })

      it("a replacement whose claim was lost is never doubled: retry_failed leaves the original, another date is refused, the claim is restored", async () => {
        const { rf } = await blocked("orphan")
        const first = await run(rf.event_id)
        // The shape the earlier code could leave: the replacement exists (linked in meta only) and the original is not claimed.
        await q(`update foulad_erp_outbox set supersedes = null where event_id = ?`, [first.new_event_id])
        await q(`update foulad_erp_outbox set meta = meta - 'superseded_by' where event_id = ?`, [rf.event_id])
        expect((await retryFailedErpEvents(c(), tenant)).event_ids).not.toContain(rf.event_id)
        await originalKept(rf)
        expect(await reasonOf(run(rf.event_id, { newDate: "2026-11-09" }))).toBe("already_superseded")
        expect((await state(rf.event_id)).claim).toBe(first.new_event_id)
        expect((await run(rf.event_id) as any).already).toBe(true)
        expect((await state(rf.event_id)).replacements).toEqual([`${first.new_event_id}:pending`])
        expect((await q(`select supersedes from foulad_erp_outbox where event_id = ?`, [first.new_event_id]))[0].supersedes).toBe(rf.event_id)
      })

      it("retry_failed that read the original before the correction committed does not requeue it", async () => {
        const { rf } = await blocked("requeue")
        let retry!: Promise<any>
        const i = interruptible(c(), "before_commit", async () => {
          retry = retryFailedErpEvents(c(), tenant)
          await new Promise((r) => setTimeout(r, 500))
        })
        await run(rf.event_id, {}, i.container)
        expect((await retry).event_ids).not.toContain(rf.event_id)
        await originalKept(rf)
      })

      it("ERP is asked without the order lock, and what changes meanwhile is revalidated inside the transaction", async () => {
        const { rf, orderId } = await blocked("unlocked", 7)
        let free: boolean | null = null
        const reason = await reasonOf(run(rf.event_id, {
          closedPeriods: async () => {
            free = (await q(`select pg_try_advisory_xact_lock(hashtextextended(?, 0)) as ok`, [orderCreditKey(tenant, orderId)]))[0].ok
            // Another refund takes the rest of the invoice while ERP is being asked.
            await enq("payment.refunded", refund("ref_unlocked_b", orderId, new Date()), "ref_unlocked_b", [`ord_${orderId}:invoiced`])
            return []
          },
        }))
        expect(free).toBe(true)
        expect(reason).toBe("superseding_amount_exceeds_remaining")
        expect(await state(rf.event_id)).toEqual(untouched)
      })
    })
  },
})
