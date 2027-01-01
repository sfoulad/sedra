import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { configManager } from "@medusajs/framework/config"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { Client } from "pg"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { recordPayment } from "../../src/lib/foulad/offline-payments"
import { capturePaymentGuarded, installPaymentCaptureGuard, reconcileOpenCaptures, withCaptureContext } from "../../src/lib/foulad/payment-capture-guard"
import { processWebhookAction } from "../../src/lib/foulad/payment-webhook-lock"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"

jest.setTimeout(480 * 1000)
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * Payment capture on a database pool that really is restricted to four connections (the smallest the application allows), SANDBOX and synthetic
 * records only. The test runner ignores DB_POOL_MAX for a local database, so the driver options are set before the connection is made, and the
 * test checks both the pool's own limit and the number of server connections seen while it works.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  hooks: {
    beforeServerStart: async () => {
      process.env.DB_POOL_MAX = "4"
      ;(configManager.config.projectConfig as any).databaseDriverOptions = { pool: { min: 0, max: 4 } }
    },
  },
  testSuite: ({ getContainer }) => {
    describe("payment capture on a four-connection pool", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let tenant: any
      let n = 0
      const settle = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let i = 0; ; i++) {
          try { return await fn() } catch (e: any) { if (e?.details?.reason === "refund_in_progress" && i < 40) continue; throw e }
        }
      }
      const order = async () => (await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })).result as any
      const authorized = async (orderId: string) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 11 }])
        await c().resolve(ContainerRegistrationKeys.LINK).create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const session = await paymentSvc.createPaymentSession(pc.id, { provider_id: SANDBOX_PROVIDER_ID, currency_code: "bhd", amount: 11, data: { capture: "manual", ref: `pool_${++n}` }, context: {} })
        const p = await paymentSvc.authorizePaymentSession(session.id, {})
        return { id: p.id as string, session: session.id as string }
      }
      const captures = async (id: string) => (await pg().raw(`select amount::text as amount from capture where payment_id = ? and deleted_at is null`, [id])).rows as any[]
      const cap = (id: string, o: any = {}) => capturePaymentGuarded(c(), { paymentId: id, capturedBy: "user_pool", entryPoint: "approval", tenantId: tenant.tenant.id, ...o })
      const expectOnce = async (id: string) => {
        const cs = await captures(id)
        expect(cs).toHaveLength(1)
        expect(Number(cs[0].amount)).toBe(11)
        const { rows } = await pg().raw(`select state from foulad_payment_capture_attempt where payment_id = ? and deleted_at is null`, [id])
        expect(rows.map((r: any) => r.state)).toEqual(["succeeded"])
      }
      /** Server connections of this test database while `fn` runs, seen from a connection of its own. */
      const watched = async (fn: () => Promise<void>) => {
        const name = (await pg().raw(`select current_database() as db`)).rows[0].db
        const probe = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: "postgres" })
        await probe.connect()
        let max = 0
        let done = false
        const sampler = (async () => {
          while (!done) {
            const r = await probe.query(`select count(*)::int as n from pg_stat_activity where datname = $1`, [name])
            max = Math.max(max, r.rows[0].n)
            await new Promise((res) => setTimeout(res, 5))
          }
        })()
        try { await fn() } finally { done = true; await sampler; await probe.end() }
        return max
      }

      beforeAll(async () => {
        setRootContainer(c())
        installPaymentCaptureGuard(c())
        tenant = await provisionTenant(c(), { handle: "capture-pool", name: "capture-pool" })
      })

      it("is restricted to four connections", () => {
        expect(pg().client.pool.max).toBe(4)
        expect(process.env.DB_POOL_MAX).toBe("4")
      })

      it("one payment hit ten times at once and eight payments captured at once: each once, on at most four connections", async () => {
        const one = await authorized((await order()).id)
        const many: Array<{ id: string }> = []
        for (let i = 0; i < 8; i++) many.push(await authorized((await order()).id))
        const max = await watched(async () => {
          const res = await Promise.allSettled([...Array.from({ length: 10 }, () => settle(() => cap(one.id))), ...many.map((p) => settle(() => cap(p.id)))])
          expect(res.filter((r) => r.status === "rejected").map((r: any) => r.reason?.message)).toEqual([])
        })
        await expectOnce(one.id)
        for (const p of many) await expectOnce(p.id)
        expect(max).toBeGreaterThan(1)
        expect(max).toBeLessThanOrEqual(4)
      })

      it("webhook, admin route, staff records, captures inside an order lock and the sweep together finish, with no pool timeout", async () => {
        const runs: Array<{ o: any; p: { id: string; session: string } }> = []
        for (let i = 0; i < 4; i++) { const o = await order(); runs.push({ o, p: await authorized(o.id) }) }
        const stuck = await authorized((await order()).id)
        await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: "capatt_pool_stuck", tenant_id: tenant.tenant.id, payment_id: stuck.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "in_flight", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 3_600_000) })
        const owner = { type: "user" as const, id: "user_pool_owner", scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: "owner" as const } }
        const ctx = (): any => ({ container: c(), actor: owner, tenantId: tenant.tenant.id, channel: "app", requestId: `req_pool${++n}`, idempotencyKey: `idem-pool-${n}`, approvedExecution: null })
        const started = Date.now()
        const max = await watched(async () => {
          const jobs = runs.flatMap(({ o, p }, i) => [
            () => settle(() => withCaptureContext({ entryPoint: "webhook" }, () => processWebhookAction(c(), { action: "captured", data: { session_id: p.session, amount: 11 } }))),
            () => settle(() => withCaptureContext({ entryPoint: "admin_route" }, async () => (c().resolve(Modules.PAYMENT) as any).capturePayment({ payment_id: p.id }))),
            () => settle(() => recordPayment(ctx(), { target: { type: "order", id: o.id }, amount: 11, method: "cash_in_store", idempotency_key: `pool-${i}`, allow_duplicate: true })),
          ])
          const res = await Promise.allSettled([...jobs.map((j) => j()), reconcileOpenCaptures(c()), reconcileOpenCaptures(c())])
          const errors = res.filter((r) => r.status === "rejected").map((r: any) => String(r.reason?.message))
          expect(errors.filter((e) => /timeout|acquire|deadlock|too many clients/i.test(e))).toEqual([])
          expect(errors.filter((e) => !/nothing_outstanding|exceeds|outstanding|already|captur/i.test(e))).toEqual([])
        })
        expect(Date.now() - started).toBeLessThan(120_000)
        for (const { p } of runs) await expectOnce(p.id)
        expect(max).toBeLessThanOrEqual(4)
        const [left] = (await pg().raw(`select state from foulad_payment_capture_attempt where id = 'capatt_pool_stuck'`)).rows
        expect(left.state).toBe("failed")
      })
    })
  },
})
