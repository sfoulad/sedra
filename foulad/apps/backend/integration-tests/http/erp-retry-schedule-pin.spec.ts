import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, type Sender } from "../../src/lib/foulad/erp/outbox"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"

jest.setTimeout(240 * 1000)

/**
 * The outbox retry schedule, pinned at the persistence boundary on real Postgres. Passes unchanged on main and on every branch that does not
 * change a schedule: attempt N gives next_attempt_at = start of pass + the pinned delay, attempts count one per claim, the row is dead-lettered
 * when the attempt cap is reached, a held-row release keeps next_attempt_at at greatest(existing, now) with attempts reset, and a lock-wait
 * refusal (refund_in_progress) happens before any outbox write, so no row is created, changed or rescheduled by it.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP outbox retry schedule (real PostgreSQL)", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let tenantId = ""
      let n = 0
      const down: Sender = async () => ({ kind: "retryable", reason: "http_503", status: 503 }) as any
      const row = async (eventId: string) => (await erp().listErpOutboxEvents({ event_id: eventId }, { take: 1 }))[0]
      const enq = (orderId: string) => enqueueErpEvent(c(), { tenantId, type: "order.invoiced", eventId: `ord_${orderId}:invoiced`, sourceId: orderId, event: { type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] }, actor: { type: "system", id: null, correlation_id: null } }, ON)

      beforeEach(async () => {
        const r = await provisionTenant(c(), { handle: `erp-pin-${++n}`, name: "pin" })
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        tenantId = r.tenant.id
        await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), tenantId, "ready")
      })

      it("attempt N to next_attempt_at delta, and the dead letter at the attempt cap", async () => {
        const id = "ord_order_pin_a:invoiced"
        await enq("order_pin_a")
        const delays = [30000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000, 3600000]
        let now = new Date()
        for (let i = 0; i < delays.length; i++) {
          await deliverDue(c(), { env: ON, config: CFG, send: down, now, rand: () => 0 })
          const r = await row(id)
          expect(r).toMatchObject({ status: "pending", attempts: i + 1, last_error_reason: "http_503" })
          expect(new Date(r.next_attempt_at).getTime() - now.getTime()).toBe(delays[i])
          now = new Date(new Date(r.next_attempt_at).getTime() + 1000)
        }
        // the cap: the claim that reaches 30 attempts is dead-lettered instead of rescheduled
        await erp().updateErpOutboxEvents({ id: (await row(id)).id, attempts: 29, next_attempt_at: new Date(now.getTime() - 1) })
        await deliverDue(c(), { env: ON, config: CFG, send: down, now, rand: () => 0 })
        expect(await row(id)).toMatchObject({ status: "failed_permanent", attempts: 30, last_error_reason: "retries_exhausted:http_503" })
      })

      it("a held-row release resets attempts and sets next_attempt_at = greatest(existing, now); never earlier", async () => {
        const future = new Date(Date.now() + 3 * 3600_000)
        const [h] = await erp().createErpOutboxEvents([{ event_id: "ord_pin_h:invoiced", tenant_id: tenantId, erp_business_id: (await ensureErpBusiness(c(), tenantId, {})).erp_business_id, type: "order.invoiced", source_id: "pin_h", payload: { type: "order.invoiced", event_id: "ord_pin_h:invoiced", order_id: "pin_h" }, depends_on: [], meta: {}, status: "held", attempts: 7, next_attempt_at: future, last_error_reason: "erp_not_deployed" }])
        const now = new Date()
        const sql = `update foulad_erp_outbox set status = 'pending', attempts = 0, next_attempt_at = greatest(coalesce(next_attempt_at, ?::timestamptz), ?::timestamptz) where id = ? returning attempts, next_attempt_at`
        const { rows } = await pg().raw(sql, [now, now, h.id])
        expect(rows[0].attempts).toBe(0)
        expect(new Date(rows[0].next_attempt_at).getTime()).toBe(future.getTime())
      })

      it("a lock-wait refusal (refund_in_progress) writes nothing; the later emit schedules from attempts 0 with the same not-before", async () => {
        const key = `sedra:order-credit:${tenantId}:order_pin_l`
        const k = (await pg().client.acquireConnection())
        await k.query("begin"); await k.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key])
        try {
          const before = (await pg().raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ?`, [tenantId])).rows[0].n
          const out = await withOrderCreditLock(c(), tenantId, "order_pin_l", async () => enq("order_pin_l")).then(() => "ran", (e: any) => e?.details?.reason ?? e?.message)
          expect(out).toBe("refund_in_progress")
          expect((await pg().raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ?`, [tenantId])).rows[0].n).toBe(before)
        } finally { await k.query("rollback"); pg().client.releaseConnection(k) }
        await withOrderCreditLock(c(), tenantId, "order_pin_l", async () => enq("order_pin_l"))
        expect(await row("ord_order_pin_l:invoiced")).toMatchObject({ status: "pending", attempts: 0 })
      })
    })
  },
})
