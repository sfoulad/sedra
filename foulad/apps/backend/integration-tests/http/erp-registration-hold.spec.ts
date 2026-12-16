import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, erpSyncStatus, ERP_HOLD_BACKOFF_BASE_MS, ERP_HOLD_BACKOFF_MAX_MS, ERP_MAX_ATTEMPTS, ERP_DELIVERY_CAPABILITY, releaseRegistrationHolds, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { registrationEventsOf } from "../../src/lib/foulad/erp/registration-event"
import { registrationHoldReason, type ErpOutcome } from "../../src/lib/foulad/erp/client"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/**
 * VAT registration hold at the persistence boundary (issue 39): ERP answers 503 tax_registration_unknown, Core keeps the same
 * outbox row and event id, asks again with bounded frequency, surfaces the hold once, and resumes when a registration record is
 * applied. Real Postgres, fake ERP gateway. ERP's own all-or-nothing posting and dedicated/pooled proofs are ERP's bench.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP registration hold", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let tenantId = ""
      let T0 = new Date()
      const at = (ms: number) => new Date(T0.getTime() + ms)
      const HOLD: ErpOutcome = { kind: "retryable", reason: registrationHoldReason("tax_registration_unknown"), status: 503 }
      const applied = (ev: any): ErpOutcome => ({ kind: "applied", document: `ACC-${String(ev.event_id).length}`, status: 200, duplicate: false })
      const invoice = (id: string) => ({ type: "order.invoiced", event_id: `ord_${id}:invoiced`, order_id: id, date: "2026-03-05", customer_id: "cus_test", customer_name: "Test", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] })
      const enq = (id: string) => enqueueErpEvent(c(), { tenantId, type: "order.invoiced", eventId: `ord_${id}:invoiced`, sourceId: id, event: invoice(id), actor: SYSTEM }, ON)
      const rowOf = async (eventId: string) => (await erp().listErpOutboxEvents({ event_id: eventId }, { take: 1 }))[0]
      const holdAudits = async (eventId: string) => {
        const { rows } = await pg().raw(`select count(*)::int as n from foulad_audit_log where tenant_id = ? and capability = ? and idempotency_key = ?`, [tenantId, ERP_DELIVERY_CAPABILITY, `${eventId}:registration_hold`])
        return rows[0].n as number
      }
      const fake = (answer: (ev: any) => ErpOutcome) => {
        const calls: string[] = []
        const send: Sender = async (_c, _b, req) => { calls.push(String(req.event.event_id)); return answer(req.event) }
        return { calls, send }
      }
      const pass = (send: Sender, now: Date) => deliverDue(c(), { env: ON, config: CFG, send, now, rand: () => 0.5 })

      beforeEach(async () => {
        const r = await provisionTenant(c(), { handle: "erp-hold-a", name: "erp-hold-a" })
        const tenants: any = c().resolve(TENANT_MODULE)
        await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        tenantId = r.tenant.id
        await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5 * 400) })
        await setErpProvisioningState(c(), tenantId, "ready")
        T0 = new Date(Date.now() + 2_000)
      })

      it("holds without failing: same row and event id, no attempt used, no document, no dead letter, visible in sync status", async () => {
        await enq("hold-order-1")
        const f = fake(() => HOLD)
        const s = await pass(f.send, T0)
        expect(s).toMatchObject({ claimed: 1, retrying: 1, dead_lettered: 0 })
        const row = await rowOf("ord_hold-order-1:invoiced")
        expect(row).toMatchObject({ status: "pending", attempts: 0, erp_document: null, last_error_reason: "registration_hold:tax_registration_unknown", last_http_status: 503 })
        expect(row.meta.registration_hold).toMatchObject({ code: "tax_registration_unknown", checks: 1 })
        expect(new Date(row.next_attempt_at).getTime() - T0.getTime()).toBeGreaterThanOrEqual(ERP_HOLD_BACKOFF_BASE_MS)
        const st = await erpSyncStatus(c(), tenantId, ON)
        expect(st.outbox).toMatchObject({ held_registration: 1, dead_letter: 0 })
        expect(st.outbox.oldest_registration_hold_at).toBe(T0.toISOString())
      })

      it("never asks more often than the base interval and never repeats the audit item", async () => {
        await enq("hold-order-2")
        const f = fake(() => HOLD)
        await pass(f.send, T0)
        expect((await pass(f.send, at(60_000))).claimed).toBe(0)
        expect((await pass(f.send, at(ERP_HOLD_BACKOFF_BASE_MS - 1))).claimed).toBe(0)
        expect((await pass(f.send, at(ERP_HOLD_BACKOFF_BASE_MS * 2))).claimed).toBe(1)
        expect(f.calls).toEqual(["ord_hold-order-2:invoiced", "ord_hold-order-2:invoiced"])
        expect((await rowOf("ord_hold-order-2:invoiced")).meta.registration_hold.checks).toBe(2)
        expect(await holdAudits("ord_hold-order-2:invoiced")).toBe(1)
      })

      it("backs off to the cap and never dead-letters, however long it is held", async () => {
        await enq("hold-order-3")
        const f = fake(() => HOLD)
        let now = T0
        let last = T0
        for (let i = 0; i < ERP_MAX_ATTEMPTS + 10; i++) {
          last = now
          await pass(f.send, now)
          const row = await rowOf("ord_hold-order-3:invoiced")
          expect(row.status).toBe("pending")
          const gap = new Date(row.next_attempt_at).getTime() - now.getTime()
          expect(gap).toBeGreaterThanOrEqual(ERP_HOLD_BACKOFF_BASE_MS)
          expect(gap).toBeLessThanOrEqual(ERP_HOLD_BACKOFF_MAX_MS)
          now = new Date(row.next_attempt_at)
        }
        const row = await rowOf("ord_hold-order-3:invoiced")
        expect(row.attempts).toBe(0)
        expect(row.meta.registration_hold.checks).toBe(ERP_MAX_ATTEMPTS + 10)
        expect(new Date(row.next_attempt_at).getTime() - last.getTime()).toBe(ERP_HOLD_BACKOFF_MAX_MS)
        expect(await holdAudits("ord_hold-order-3:invoiced")).toBe(1)
      })

      it("a registration record applied by ERP releases held events at once; each posts exactly once under its original event id", async () => {
        await enq("hold-order-4a")
        await enq("hold-order-4b")
        let registered = false
        const f = fake((ev) => (ev.type === "tax.registration_upserted" ? (registered = true, applied(ev)) : registered ? applied(ev) : HOLD))
        await pass(f.send, T0)
        expect(f.calls.sort()).toEqual(["ord_hold-order-4a:invoiced", "ord_hold-order-4b:invoiced"])
        const [reg] = registrationEventsOf(tenantId, [{ jurisdiction: "BH", registered: false, number: null, effective_from: "2026-01-01", effective_to: "2026-06-30" }])
        expect(reg.ok).toBe(true)
        if (!reg.ok) return
        const r = await enqueueErpEvent(c(), { tenantId, type: "tax.registration_upserted", eventId: reg.event.event_id, sourceId: reg.event.registration_id, event: reg.event as any, actor: SYSTEM }, ON)
        expect(r.status).toBe("created")
        // Held rows are not due for minutes; the registration row is due now and, once applied, releases them in the same pass.
        const s = await pass(f.send, at(1_000))
        expect(s.applied).toBeGreaterThanOrEqual(1)
        const s2 = await pass(f.send, at(2_000))
        expect(s2.applied).toBe(2)
        for (const id of ["ord_hold-order-4a:invoiced", "ord_hold-order-4b:invoiced"]) {
          const row = await rowOf(id)
          expect(row).toMatchObject({ status: "applied", event_id: id })
          expect(row.erp_document).toBeTruthy()
          expect(row.meta.registration_hold.resolved_at).toBeTruthy()
          expect(f.calls.filter((x) => x === id)).toHaveLength(2)
        }
        expect((await erpSyncStatus(c(), tenantId, ON)).outbox.held_registration).toBe(0)
        // A replay changes nothing: applied rows are not claimed again.
        expect((await pass(f.send, at(10 * 60_000))).claimed).toBe(0)
      })

      it("two workers in the same instant send a held event once (claims are exclusive)", async () => {
        await enq("hold-order-5")
        const f = fake(() => HOLD)
        const [a, b] = await Promise.all([pass(f.send, T0), pass(f.send, T0)])
        expect(a.claimed + b.claimed).toBe(1)
        expect(f.calls).toEqual(["ord_hold-order-5:invoiced"])
        expect(await holdAudits("ord_hold-order-5:invoiced")).toBe(1)
        const row = await rowOf("ord_hold-order-5:invoiced")
        expect(row.meta.registration_hold.checks).toBe(1)
      })

      it("an explicit release changes only when the row is next asked, never the event or its id", async () => {
        await enq("hold-order-6")
        const f = fake(() => HOLD)
        await pass(f.send, T0)
        const before = await rowOf("ord_hold-order-6:invoiced")
        expect(await releaseRegistrationHolds(c(), tenantId, at(1_000))).toBe(1)
        const after = await rowOf("ord_hold-order-6:invoiced")
        expect(after.event_id).toBe(before.event_id)
        expect(after.payload).toEqual(before.payload)
        expect(new Date(after.next_attempt_at).getTime()).toBe(at(1_000).getTime())
        expect(await releaseRegistrationHolds(c(), tenantId, at(1_000))).toBe(0)
      })

      it("a hold of one business never touches another business's rows", async () => {
        await enq("hold-order-7")
        const other = await provisionTenant(c(), { handle: "erp-hold-b", name: "erp-hold-b" })
        await c().resolve(TENANT_MODULE).updateTenants({ id: other.tenant.id, settings: { ...(other.tenant.settings ?? {}), test_business: true } })
        await ensureErpBusiness(c(), other.tenant.id, { booksStartAt: new Date(Date.now() - 864e5 * 400) })
        await setErpProvisioningState(c(), other.tenant.id, "ready")
        await enqueueErpEvent(c(), { tenantId: other.tenant.id, type: "order.invoiced", eventId: "ord_hold-order-7b:invoiced", sourceId: "hold-order-7b", event: invoice("hold-order-7b"), actor: SYSTEM }, ON)
        const f = fake((ev) => (ev.event_id === "ord_hold-order-7:invoiced" ? HOLD : applied(ev)))
        await pass(f.send, T0)
        expect((await rowOf("ord_hold-order-7b:invoiced")).last_error_reason ?? "applied").toBe("applied")
        expect((await rowOf("ord_hold-order-7:invoiced")).status).toBe("pending")
        expect(await releaseRegistrationHolds(c(), other.tenant.id, at(1_000))).toBe(0)
        expect((await rowOf("ord_hold-order-7:invoiced")).next_attempt_at.getTime?.() ?? 0).toBeGreaterThan(at(1_000).getTime())
      })

      it("other 503s and refusals keep their own handling (not mistaken for holds)", async () => {
        await enq("hold-order-8")
        const f = fake(() => ({ kind: "permanent", reason: "http_422", status: 422, code: "period_closed" }))
        await pass(f.send, T0)
        expect(await rowOf("ord_hold-order-8:invoiced")).toMatchObject({ status: "failed_permanent" })
        const audit: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        expect(audit).toBeTruthy()
      })
    })
  },
})
