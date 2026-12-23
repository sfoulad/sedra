import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { buildRefundedEvent } from "../../src/lib/foulad/erp/events"
import { correctionEventId, supersedeBlockedEvent } from "../../src/lib/foulad/erp/supersede"
import { supersedeIntegrity } from "../../src/lib/foulad/erp/supersede-integrity"
import type { ErpOutcome } from "../../src/lib/foulad/erp/client"

jest.setTimeout(240 * 1000)

/**
 * Read-only detection of supersessions that are not whole (owner directive 2026-12-23: recovery of already-damaged data, detection first).
 * Real PostgreSQL. Damage is seeded the way the earlier two-commit code or an out-of-band edit left it.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("supersede integrity (read-only)", () => {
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

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const r = await provisionTenant(c(), { handle: "erp-sup-synthetic", name: "erp-sup-synthetic" })
        await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        tenant = r.tenant.id
        await ensureErpBusiness(c(), tenant, { booksStartAt: new Date("2026-01-01T00:00:00Z") })
        await setErpProvisioningState(c(), tenant, "ready")
      })

      const snapshot = async () => JSON.stringify(await q(`select event_id, status, meta, payload, supersedes, deleted_at from foulad_erp_outbox order by event_id`)) + JSON.stringify(await q(`select count(*)::int as n from foulad_audit_log`))
      const none = { claim_without_replacement: 0, replacement_without_claim: 0, link_missing: 0, audit_missing: 0 }

      it("a whole supersession is clean, and the detection writes nothing", async () => {
        const { rf } = await blocked("whole")
        await run(rf.event_id)
        const before = await snapshot()
        const d = await supersedeIntegrity(c(), tenant)
        expect(d.counts).toEqual(none)
        expect(d.damaged).toBe(false)
        expect(await snapshot()).toBe(before)
      })

      it("reports a claim without a replacement, and a claim whose replacement is only skipped", async () => {
        const { rf } = await blocked("claim")
        const lost = correctionEventId(rf.event_id, "2026-11-09")
        await q(`update foulad_erp_outbox set meta = jsonb_set(meta, '{superseded_by}', to_jsonb(?::text)) where event_id = ?`, [lost, rf.event_id])
        expect((await supersedeIntegrity(c(), tenant)).claim_without_replacement).toEqual([{ event_id: rf.event_id, tenant_id: tenant, superseded_by: lost }])
        // A skipped row under that id is not a replacement either (it is never sent).
        await q(`insert into foulad_erp_outbox (id, event_id, tenant_id, erp_business_id, type, source_id, payload, status, next_attempt_at) select 'erpo_skip_1', ?, tenant_id, erp_business_id, type, source_id, '{}'::jsonb, 'skipped', now() from foulad_erp_outbox where event_id = ?`, [lost, rf.event_id])
        expect((await supersedeIntegrity(c(), tenant)).counts).toEqual({ ...none, claim_without_replacement: 1 })
      })

      it("reports a replacement whose original does not name it, and a replacement linked in meta only", async () => {
        const { rf } = await blocked("orphan")
        const first = await run(rf.event_id)
        await q(`update foulad_erp_outbox set supersedes = null where event_id = ?`, [first.new_event_id])
        await q(`update foulad_erp_outbox set meta = meta - 'superseded_by' where event_id = ?`, [rf.event_id])
        const d = await supersedeIntegrity(c(), tenant)
        expect(d.counts).toEqual({ ...none, replacement_without_claim: 1, link_missing: 1 })
        expect(d.replacement_without_claim[0]).toEqual({ event_id: first.new_event_id, tenant_id: tenant, supersedes: rf.event_id })
        expect(d.link_missing[0]).toEqual({ event_id: first.new_event_id, tenant_id: tenant, supersedes: rf.event_id })
      })

      it("reports a whole supersession whose audit rows are missing, per role", async () => {
        const { rf } = await blocked("audit")
        const r = await run(rf.event_id)
        await q(`delete from foulad_audit_log where idempotency_key = ?`, [`${r.new_event_id}:supersede:replacement`])
        expect((await supersedeIntegrity(c(), tenant)).audit_missing).toEqual([{ event_id: r.new_event_id, tenant_id: tenant, role: "replacement" }])
        await q(`delete from foulad_audit_log where idempotency_key = ?`, [`${rf.event_id}:supersede:original`])
        expect((await supersedeIntegrity(c(), tenant)).audit_missing.map((x) => x.role).sort()).toEqual(["original", "replacement"])
      })

      it("is tenant-scoped when asked, and global otherwise", async () => {
        const { rf } = await blocked("scope")
        await q(`update foulad_erp_outbox set meta = jsonb_set(meta, '{superseded_by}', to_jsonb('lost_x:corrabcdef'::text)) where event_id = ?`, [rf.event_id])
        expect((await supersedeIntegrity(c(), tenant)).counts.claim_without_replacement).toBe(1)
        expect((await supersedeIntegrity(c(), "ten_other")).damaged).toBe(false)
        expect((await supersedeIntegrity(c())).counts.claim_without_replacement).toBe(1)
      })
    })
  },
})
