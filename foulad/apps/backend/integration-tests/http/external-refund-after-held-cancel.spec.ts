import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderInvoiced, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { emitOrderCancelled } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"

jest.setTimeout(240 * 1000)

/**
 * The 6.600 / 4.400 scenario with the second 4.400 refunded outside Sedra (a person confirms it) while #389's amount-aware cancellation
 * for the same 4.400 is HELD: real Postgres, real Medusa payment and order modules, no provider contacted (confirmed, it is recorded
 * without a provider call). The external refund builds its own credit note for 4.400, so the held cancellation must stay unsent.
 * That external credit event is itself held, not sent, while the ERP money-only credit note is faulty (HELD_REFUND_CREDIT_FAULT).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("External refund confirmed after an amount-aware cancellation was held", () => {
      const t: Record<string, any> = {}
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let n = 0
      const who = (tenant: string, role: any, type: any = "user", person = "") => ({ type, id: `user_ext_${role}${person}_${tenant}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const run = (tenant: any, capability: string, input: any, role: any = "owner", key?: string, type: any = "user", person = "") =>
        invoke(c(), who(tenant.tenant.id, role, type, person) as any, { capability, tenant: tenant.tenant.handle, input, idempotency_key: key ?? `it-ext-${++n}-${Date.now()}` } as any, { channel: "test" } as any) as Promise<any>

      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 2, unit_price: 5 }] } as any })
        return result as any
      }
      /** A captured BENEFIT payment (10.000 BHD) through the real payment tables, linked to the order. */
      const captured = async (orderId: string, id: string, providerId = "pp_benefit_sedra", amount = 10, tenant: any = t.A) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, providerId, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, ?::jsonb, ?, ?, now(), now(), now())`, [id, amount, raw, providerId, JSON.stringify({ gateway: "benefit", amount, tenant_id: tenant.tenant.id, reference: `sess_${id}` }), pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refunds = async (paymentId: string) => (await pg().raw(`select id, amount::float as amount, idempotency_key, status from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows
      const body = (orderId: string, o: any = {}) => ({ order_id: orderId, provider: "benefit", provider_refund_reference: "BNF-RF-1001", amount: 4, currency_code: "bhd", confirmation_note: "Seen in the BENEFIT merchant portal", ...o })

      const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const ON = { ...OFF, SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
      const dec = (v: unknown) => Math.round(Number(v) * 1000)
      const refundedOn = async (id: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from refund where payment_id = ? and deleted_at is null`, [id])).rows[0].s)

      beforeAll(async () => {
        t.A = await provisionTenant(c(), { handle: "ext-held-cancel-a", name: "ext-held-cancel-a" })
        // A second owner confirms what the first recorded (independent confirmation).
        for (const person of ["", "2"]) await c().resolve(TENANT_MODULE).createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: `user_ext_owner${person}_${t.A.tenant.id}`, role: "owner" })
        await ensureErpBusiness(c(), t.A.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
      })

      const rows = async (orderId: string) => (await pg().raw(`select type, status, event_id, last_error_reason, payload, md5(payload::text) as md5 from foulad_erp_outbox where tenant_id = ? and (payload->>'order_id' = ? or source_id = any(?)) and deleted_at is null order by event_id`, [t.A.tenant.id, orderId, [orderId, "refu_ehc_1"]])).rows
      const live = (r: any) => !["failed_permanent", "skipped"].includes(r.status) && !r.payload?.held

      it("a confirmed external refund of 4.400 behind a held amount-aware cancellation of 4.400 credits the remainder once: credit 11.000, VAT 1.000, the cancellation stays held and cannot be released", async () => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: t.A.region_id, sales_channel_id: t.A.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        await captured(o.id, "pay_ehc_a", "pp_benefit_sedra", 11)
        await captured(o.id, "pay_ehc_b", "pp_benefit_sedra", 11)
        await emitOrderInvoiced(c(), o.id, null, OFF)
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values ('refu_ehc_1', 6.6, '{"value":"6.6","precision":20}'::jsonb, 'pay_ehc_a', 'user_x', 'succeeded', now(), now())`)
        await emitPaymentRefunded(c(), "pay_ehc_a", null, ON)
        const cancel: any = await emitOrderCancelled(c(), o.id, null, ON)
        expect(cancel.row).toMatchObject({ status: "held", last_error_reason: "erp_amount_cancel_unconfirmed" })
        const previewOf = () => releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: ["erp_amount_cancel_unconfirmed"], env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "erp_amount_cancel_unconfirmed:order.cancelled" } as NodeJS.ProcessEnv, dryRun: true })
        const rec = await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-EHC", amount: 4.4 }))
        const ok = await run(t.A, "payments.refund_external_confirm", { record_id: rec.data.record.id, confirmation_note: "checked portal statement" }, "owner", undefined, "user", "2")
        expect(ok.error).toBeUndefined()
        await emitPaymentRefunded(c(), rec.data.record.medusa.payment_id, null, ON)
        const stored = await rows(o.id)
        const refunds = stored.filter((r) => r.type === "payment.refunded" && live(r))
        const ext = refunds.find((r) => r.payload.external_refund)
        const standalone = refunds.find((r) => !r.payload.external_refund)
        expect(ext).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault" })
        expect(ext.payload.invoice_ref).toBeTruthy()
        expect(standalone).toMatchObject({ status: "pending" })
        const held = stored.find((r) => r.type === "order.cancelled")
        expect(held).toMatchObject({ status: "held", payload: { credit_amount: "4.400" } })
        // CREDIT: the two refunds credit 6.600 + 4.400; the held cancellation (also 4.400) is not sent, so the invoice is credited once.
        expect(refunds.reduce((sum, r) => sum + dec(r.payload.amount), 0)).toBe(11000)
        // Only the standalone 6.600 is sendable now; the external 4.400 waits held and the cancellation adds nothing.
        expect(refunds.filter((r) => r.status === "pending").reduce((sum, r) => sum + dec(r.payload.amount), 0)).toBe(6600)
        // VAT: 0.600 + 0.400, the invoice's VAT.
        expect(refunds.flatMap((r) => r.payload.tax_lines).reduce((sum: number, l: any) => sum + dec(l.tax_amount), 0)).toBe(1000)
        // LEDGER: invoice 11.000 - credit notes 11.000 = 0; each refund pays its own credit note, nothing is left to settle.
        // MONEY: Medusa refunded 6.600 on payment a and 4.400 on payment b.
        expect((await refundedOn("pay_ehc_a")) + (await refundedOn("pay_ehc_b"))).toBe(11000)
        // The held cancellation cannot be released (its reason is outside the release catalogue), and a replay adds no row and rewrites none.
        // Not releasable: while the ERP wire of the amount-aware cancellation is unconfirmed a release names it as blocked; the release
        // revalidation (release-revalidate.ts) would also refuse it once confirmed, because the external refund's credit note already
        // covers the remainder (credit_exceeds_outstanding, unit-tested).
        const preview = await previewOf()
        expect(preview.event_ids).not.toContain(held.event_id)
        expect(preview.blocked).toEqual([expect.objectContaining({ event_id: held.event_id, detail: "cancel_amount_wire_unconfirmed" })])
        const before = Object.fromEntries(stored.map((r) => [r.event_id, r.md5]))
        await Promise.all([emitPaymentRefunded(c(), "pay_ehc_a", null, ON), emitPaymentRefunded(c(), "pay_ehc_b", null, ON), emitOrderCancelled(c(), o.id, null, ON)])
        const after = await rows(o.id)
        expect(Object.fromEntries(after.map((r) => [r.event_id, r.md5]))).toEqual(before)
      })
    })
  },
})
