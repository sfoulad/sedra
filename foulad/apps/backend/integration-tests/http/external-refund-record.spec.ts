import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"

jest.setTimeout(240 * 1000)

/**
 * payments.refund_record_external / payments.refund_external_confirm at the persistence boundary: real Postgres, real
 * Medusa payment and order modules, the real gateway provider registration. No provider is ever contacted: BENEFIT has no
 * refund lookup, so the record stays pending until a person confirms it; confirmed, it is recorded without a provider call.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("External (provider portal) refund recording", () => {
      const t: Record<string, any> = {}
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let n = 0
      const who = (tenant: string, role: any, type: any = "user") => ({ type, id: `user_ext_${role}_${tenant}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const run = (tenant: any, capability: string, input: any, role: any = "owner", key?: string, type: any = "user") =>
        invoke(c(), who(tenant.tenant.id, role, type) as any, { capability, tenant: tenant.tenant.handle, input, idempotency_key: key ?? `it-ext-${++n}-${Date.now()}` } as any, { channel: "test" } as any) as Promise<any>

      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 2, unit_price: 5 }] } as any })
        return result as any
      }
      /** A captured BENEFIT payment (10.000 BHD) through the real payment tables, linked to the order. */
      const captured = async (orderId: string, id: string, providerId = "pp_benefit_sedra", amount = 10) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, providerId, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, ?::jsonb, ?, ?, now(), now(), now())`, [id, amount, raw, providerId, JSON.stringify({ gateway: "benefit", amount }), pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refunds = async (paymentId: string) => (await pg().raw(`select id, amount::float as amount, idempotency_key, status from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows
      const body = (orderId: string, o: any = {}) => ({ order_id: orderId, provider: "benefit", provider_refund_reference: "BNF-RF-1001", amount: 4, currency_code: "bhd", confirmation_note: "Seen in the BENEFIT merchant portal", ...o })

      beforeAll(async () => {
        t.A = await provisionTenant(c(), { handle: "ext-refund-a", name: "ext-refund-a" })
        t.B = await provisionTenant(c(), { handle: "ext-refund-b", name: "ext-refund-b" })
      })

      it("stays pending reconciliation until a person confirms: no order change, no provider call, listed in reconciliation; then recorded once", async () => {
        const o = await order(t.A)
        await captured(o.id, "pay_ext_1")
        const r = await run(t.A, "payments.refund_record_external", body(o.id))
        expect(r.status).toBe("success")
        expect(r.data.status).toBe("pending_reconciliation")
        expect(r.data.record).toMatchObject({ kind: "refund", source: "external_refund", verification: "pending_reconciliation", status: "pending_reconciliation", amount: 4, provider: "benefit", provider_refund_reference: "BNF-RF-1001" })
        expect(await refunds("pay_ext_1")).toHaveLength(0)
        const rec = await run(t.A, "finance.reconciliation", {})
        expect(rec.data.pending_external_refunds.map((x: any) => x.id)).toEqual([r.data.record.id])
        // The same reference again (same order and amount) is a replay, not a second record.
        const again = await run(t.A, "payments.refund_record_external", body(o.id))
        expect(again.data.replayed).toBe(true)
        expect(again.data.record.id).toBe(r.data.record.id)
        // Confirm needs the owner permission: a manager is refused.
        expect((await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "checked portal" }, "manager")).error?.details?.reason ?? "denied").toMatch(/permission|denied|forbidden/i)
        expect(await refunds("pay_ext_1")).toHaveLength(0)
        const ok = await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "checked portal statement" })
        expect(ok.status).toBe("success")
        expect(ok.data.status).toBe("recorded")
        expect(ok.data.record).toMatchObject({ verification: "person_confirmed", status: "recorded" })
        const rows = await refunds("pay_ext_1")
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ amount: 4, status: "succeeded" })
        expect(rows[0].idempotency_key.startsWith("external_refund:")).toBe(true)
        // Order shows the refund; the payment data records it as recorded externally (the provider was never asked).
        const { rows: p } = await pg().raw(`select data from payment where id = 'pay_ext_1'`)
        expect(p[0].data.refunds[0]).toMatchObject({ status: "recorded_externally", amount: 4 })
        const bal = ok.data.balance
        expect(bal.refunded).toBe(4)
        // Confirming twice records nothing more.
        const twice = await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "checked again" })
        expect(twice.data.already_confirmed).toBe(true)
        expect(await refunds("pay_ext_1")).toHaveLength(1)
        expect((await run(t.A, "finance.reconciliation", {})).data.pending_external_refunds).toHaveLength(0)
        // The audit trail has the record and the actor.
        const [row] = await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ id: r.data.record.id })
        expect(row).toMatchObject({ source: "external_confirmed", confirmed_by: `user_ext_owner_${t.A.tenant.id}`, recorded_by: `user_ext_owner_${t.A.tenant.id}` })
      })

      it("refuses duplicates of a reference, a different order or amount for it, wrong currency, and over-refunds (pending counts)", async () => {
        const o = await order(t.A)
        await captured(o.id, "pay_ext_2")
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-2001", amount: 6 }))).status).toBe("success")
        // Same reference, different amount: refused as a duplicate.
        const dup = await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-2001", amount: 5 }))
        expect(dup.error?.details?.reason).toBe("duplicate_reference")
        // Wrong currency.
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-2002", currency_code: "usd", amount: 1 }))).error?.details?.reason).toBe("currency_mismatch")
        // 6 pending + 5 > 10 captured.
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-2003", amount: 5 }))).error?.details?.reason).toBe("exceeds_refundable")
        // 6 + 4 = 10 is allowed.
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-2004", amount: 4 }))).status).toBe("success")
        // A provider with no captured payment on the order.
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider: "tap", provider_refund_reference: "TAP-RF-1" }))).error?.details?.reason).toBe("no_matching_payment")
        // Over-refund counts refunds already recorded on the payment (gateway or offline), not only pending ones.
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values ('refu_ext_gw', 3, '{"value":"3","precision":20}'::jsonb, 'pay_ext_2', 'user_x', 'succeeded', now(), now())`)
        const o2 = await run(t.A, "payments.refund_external_confirm", { record_id: (await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ reference: "BNF-RF-2001" }))[0].id, confirmation_note: "checked portal" })
        expect(o2.error?.details?.reason).toBe("exceeds_refundable")
        expect((await refunds("pay_ext_2")).filter((x: any) => x.idempotency_key)).toHaveLength(0)
      })

      it("is tenant scoped, people-approved and refuses amounts or decimals it cannot hold", async () => {
        const o = await order(t.A)
        await captured(o.id, "pay_ext_3")
        // Another business cannot record against this order, and its references do not collide with this business's.
        expect((await run(t.B, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-3001" }))).error?.code).toBe("not_found")
        // An operator (viewer-level) is refused; an AI client only proposes (an approval, nothing recorded).
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-3002" }), "viewer")).error).toBeTruthy()
        const ai = await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-3003" }), "owner", undefined, "api_client")
        expect(ai.status).toBe("pending_approval")
        expect(await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ reference: "BNF-RF-3003" })).toHaveLength(0)
        expect((await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-3004", amount: 1.2345 }))).error?.details?.reason).toBe("too_many_decimals")
        // The same reference in the other business is its own record (unique per business).
        const o4 = await order(t.B)
        await captured(o4.id, "pay_ext_4")
        expect((await run(t.B, "payments.refund_record_external", body(o4.id, { provider_refund_reference: "BNF-RF-1001" }))).status).toBe("success")
      })
    })
  },
})
