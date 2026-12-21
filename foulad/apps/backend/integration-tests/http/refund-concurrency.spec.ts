import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getCapability } from "../../src/lib/foulad/registry"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/**
 * orders.refund on real Postgres: a refund above what a payment captured (even by the smallest unit, 0.001 BHD, which
 * Medusa's own guard tolerates) is refused with details.reason refund_exceeds_remaining, and two refunds approved at the
 * same moment cannot together pass the captured amount: the check, the refund and the lock on the payment run as one unit.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("orders.refund exactness and concurrency", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let biz: any
      let n = 0

      // An order whose payment captured 5.000 BHD, optionally with an earlier refund.
      const paidOrder = async (alreadyRefunded = 0) => {
        n += 1
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: biz.region_id, sales_channel_id: biz.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 5 }] } as any })
        const order: any = result
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 5 }])
        await link.create({ [Modules.ORDER]: { order_id: order.id }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })
        const id = `pay_rc${n}`
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', 5, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_rc${n}`, raw(5), pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, 5, ?::jsonb, 'bhd', 'pp_system_default', '{}', ?, ?, now(), now(), now())`, [id, raw(5), pc.id, `payses_rc${n}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, 5, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_rc${n}`, raw(5), id])
        if (alreadyRefunded > 0) {
          await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [`refund_rc${n}`, alreadyRefunded, raw(alreadyRefunded), id])
        }
        return { orderId: order.id as string, paymentId: id }
      }

      const refund = (orderId: string, amount: number) => {
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "owner" as const } }
        const ctx: any = { container: c(), actor: owner, tenantId: biz.tenant.id, channel: "app", requestId: `req_rc${++n}`, idempotencyKey: `idem-rc-${n}`, approvedExecution: null }
        return (getCapability("orders.refund") as any).handler(ctx, { order_id: orderId, amount })
      }
      const refundedTotal = async (paymentId: string) => {
        const { rows } = await pg().raw(`select coalesce(sum(amount), 0)::text as total from refund where payment_id = ? and deleted_at is null`, [paymentId])
        return Number(rows[0].total)
      }

      beforeEach(async () => {
        biz = await provisionTenant(c(), { handle: `refund-it-${Date.now()}`, name: "Refund IT" })
      })

      it("a refund 0.001 BHD above the captured amount is refused with refund_exceeds_remaining and nothing is refunded", async () => {
        const { orderId, paymentId } = await paidOrder()
        await expect(refund(orderId, 5.001)).rejects.toMatchObject({ code: "conflict", details: { reason: "refund_exceeds_remaining" } })
        expect(await refundedTotal(paymentId)).toBe(0)
        await refund(orderId, 5)
        expect(await refundedTotal(paymentId)).toBe(5)
      })

      it("two approvals racing past the captured amount by 0.001 BHD: exactly one succeeds, the other is refused", async () => {
        const { orderId, paymentId } = await paidOrder()
        const results = await Promise.allSettled([refund(orderId, 2.501), refund(orderId, 2.5)])
        const ok = results.filter((r) => r.status === "fulfilled")
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
        expect(ok).toHaveLength(1)
        expect(refused).toHaveLength(1)
        expect(refused[0].reason).toMatchObject({ details: { reason: "refund_exceeds_remaining" } })
        expect(await refundedTotal(paymentId)).toBeLessThanOrEqual(5)
      })

      it("two approvals each for exactly what is left: exactly one succeeds and the refunded total equals the captured amount", async () => {
        const { orderId, paymentId } = await paidOrder(2.5)
        const results = await Promise.allSettled([refund(orderId, 2.5), refund(orderId, 2.5)])
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
        expect(refused).toHaveLength(1)
        expect(refused[0].reason).toMatchObject({ details: { reason: "refund_exceeds_remaining" } })
        expect(await refundedTotal(paymentId)).toBe(5)
      })
    })
  },
})
