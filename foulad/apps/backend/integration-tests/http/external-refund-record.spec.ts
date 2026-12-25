import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow, refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { buildExternalRefundKey } from "../../src/lib/foulad/external-refund-key"
import { balanceOf } from "../../src/lib/foulad/offline-payments"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { deliverDue, enqueueErpEvent, retryFailedErpEvents } from "../../src/lib/foulad/erp/outbox"
import { parseReleaseAllowlist } from "../../src/lib/foulad/erp/release-allowlist"
import { reconcileBusiness, sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"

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

      beforeAll(async () => {
        t.A = await provisionTenant(c(), { handle: "ext-refund-a", name: "ext-refund-a" })
        t.B = await provisionTenant(c(), { handle: "ext-refund-b", name: "ext-refund-b" })
        // A second owner of business A confirms what the first recorded (independent confirmation).
        for (const person of ["", "2"]) await c().resolve(TENANT_MODULE).createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: `user_ext_owner${person}_${t.A.tenant.id}`, role: "owner" })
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
        const ok = await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "checked portal statement" }, "owner", undefined, "user", "2")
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
        const twice = await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "checked again" }, "owner", undefined, "user", "2")
        expect(twice.data.already_confirmed).toBe(true)
        expect(await refunds("pay_ext_1")).toHaveLength(1)
        expect((await run(t.A, "finance.reconciliation", {})).data.pending_external_refunds).toHaveLength(0)
        // The audit trail has the record and the actor.
        const [row] = await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ id: r.data.record.id })
        expect(row).toMatchObject({ source: "external_confirmed", confirmed_by: `user_ext_owner2_${t.A.tenant.id}`, recorded_by: `user_ext_owner_${t.A.tenant.id}` })
      })

      it("ERP: the credit-note enrichment is emitted only after the refund is confirmed, once, replay safe, and only for external refunds", async () => {
        // The ERP flag is switched on for these calls only (an explicit env object); the process environment is untouched.
        const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
        const ON = { ...OFF, SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
        const outbox = async (filter: any = {}) => (c().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: t.A.tenant.id, type: "payment.refunded", ...filter }, { take: 50 })
        await ensureErpBusiness(c(), t.A.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const before = (await outbox()).length
        const o = await order(t.A)
        await captured(o.id, "pay_ext_5")
        // An ordinary refund of another payment (no return or cancellation: standalone) carries invoice_ref and tax_lines but never external_refund.
        const o2 = await order(t.A)
        await captured(o2.id, "pay_ext_6")
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values ('refu_plain_6', 2, '{"value":"2","precision":20}'::jsonb, 'pay_ext_6', 'user_x', 'succeeded', now(), now())`)
        // Gate OFF (default): the standalone refund is HELD (inspectable, counted, never delivered); replay adds no row; no second credit note.
        expect((await emitPaymentRefunded(c(), "pay_ext_6", null, OFF)).map((x: any) => x.status)).toEqual(["created"])
        const heldRow = (await outbox({ event_id: "ref_refu_plain_6:refunded" }))[0]
        expect(heldRow).toMatchObject({ status: "held", last_error_reason: "erp_not_deployed" })
        expect((await emitPaymentRefunded(c(), "pay_ext_6", null, OFF)).map((x: any) => x.status)).toEqual(["exists"])
        // Gate ON (ERP deployed): the same row is released in place under the same event id.
        expect((await emitPaymentRefunded(c(), "pay_ext_6", null, ON)).map((x: any) => x.status)).toEqual(["created"])
        expect((await outbox({ event_id: "ref_refu_plain_6:refunded" }))).toHaveLength(1)
        expect((await outbox({ event_id: "ref_refu_plain_6:refunded" }))[0]).toMatchObject({ status: "pending", last_error_reason: null })
        expect(Object.keys((await outbox({ event_id: "ref_refu_plain_6:refunded" }))[0].payload).sort()).toEqual(["amount", "date", "event_id", "invoice_ref", "order_id", "tax_lines", "type"])

        // Pending reconciliation: no Medusa refund exists, so nothing is emitted (by the emitter or by the sweep).
        const r = await run(t.A, "payments.refund_record_external", body(o.id, { provider_refund_reference: "BNF-RF-5001", amount: 4 }))
        expect(r.data.status).toBe("pending_reconciliation")
        expect(await emitPaymentRefunded(c(), "pay_ext_5", null, ON)).toEqual([])
        await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect((await outbox()).filter((x: any) => x.event_id !== "ref_refu_plain_6:refunded").length).toBe(before)

        // Confirmed: the Medusa refund exists. The ledger row can lag the refund by a moment: while it still says pending, nothing is sent.
        const ok = await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "checked portal statement" }, "owner", undefined, "user", "2")
        expect(ok.data.status).toBe("recorded")
        const [rec] = await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ id: r.data.record.id })
        await c().resolve(MERCHANT_PAYMENTS_MODULE).updatePaymentRecords({ id: rec.id, source: "external_pending" })
        expect((await emitPaymentRefunded(c(), "pay_ext_5", null, ON)).map((x: any) => x.reason)).toEqual(["external_refund_pending_reconciliation"])
        await c().resolve(MERCHANT_PAYMENTS_MODULE).updatePaymentRecords({ id: rec.id, source: "external_confirmed" })

        const [refund] = await refunds("pay_ext_5")
        const first = await emitPaymentRefunded(c(), "pay_ext_5", null, ON)
        // The payment.refunded subscriber may already have enqueued it right after the confirm; either way there is one row.
        expect(["created", "exists"]).toContain(first[0].status)
        expect(first).toHaveLength(1)
        const ev = (await outbox({ event_id: `ref_${refund.id}:refunded` }))[0]
        expect(ev.payload).toMatchObject({
          type: "payment.refunded", event_id: `ref_${refund.id}:refunded`, order_id: o.id, amount: 4, invoice_ref: `ord_${o.id}:invoiced`,
          tax_lines: [], // the order carries no tax data: an explicit empty list
          external_refund: { provider: "benefit", provider_refund_reference: "BNF-RF-5001", confirmation_source: "person_confirmed" },
        })
        expect(new Date(ev.payload.external_refund.confirmed_at).getTime()).toBeGreaterThan(0)
        // Containment: the enriched refund is HELD with the event kept; delivery never claims it and no allowlist entry releases it.
        expect(ev).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault" })
        expect(ev.meta).toMatchObject({ held_reason: "erp_refund_credit_fault" })
        expect(parseReleaseAllowlist({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "erp_refund_credit_fault:payment.refunded" } as any).allow).toEqual({})
        // Replay (subscriber redelivery, the sweep, a second confirm): the same single row.
        expect((await emitPaymentRefunded(c(), "pay_ext_5", null, ON)).map((x: any) => x.status)).toEqual(["exists"])
        await run(t.A, "payments.refund_external_confirm", { record_id: r.data.record.id, confirmation_note: "again" }, "owner", undefined, "user", "2")
        await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(await outbox({ event_id: `ref_${refund.id}:refunded` })).toHaveLength(1)
        expect((await outbox({ event_id: `ref_${refund.id}:refunded` }))[0]).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault" })

        // An order placed before the books started takes the send-now path for a refund paid after them: held there too.
        await pg().raw(`update foulad_erp_outbox set deleted_at = now() where event_id = ?`, [`ref_${refund.id}:refunded`])
        const booksStart = (await pg().raw(`select books_start_at from foulad_erp_business where tenant_id = ?`, [t.A.tenant.id])).rows[0].books_start_at
        await pg().raw(`update "order" set created_at = ?::timestamptz - interval '1 day' where id = ?`, [booksStart, o.id])
        await emitPaymentRefunded(c(), "pay_ext_5", null, ON)
        expect((await outbox({ event_id: `ref_${refund.id}:refunded` }))[0]).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault" })

        // An earlier unbuildable dead letter of the same refund is not healed into a pending (sendable) event.
        const eventId = `ref_${refund.id}:refunded`
        await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent', last_error_reason = 'invalid_amount', payload = ?::jsonb where event_id = ? and deleted_at is null`, [JSON.stringify({ source_id: refund.id }), eventId])
        expect((await emitPaymentRefunded(c(), "pay_ext_5", null, ON)).map((x: any) => x.status)).toEqual(["exists"])
        expect((await outbox({ event_id: eventId }))[0]).toMatchObject({ status: "failed_permanent", payload: { source_id: refund.id } })
        await pg().raw(`update foulad_erp_outbox set status = 'held', last_error_reason = 'erp_refund_credit_fault', payload = ?::jsonb where event_id = ? and deleted_at is null`, [JSON.stringify(ev.payload), eventId])

        // Immutable payload: the stored event under an id is never changed. The same id with a DIFFERENT event is "refused" (held row) and the
        // stored payload stays as first written (ERP answers a permanent 422 event_id_reused for a changed payload under an applied id).
        const stored = (await outbox({ event_id: `ref_${refund.id}:refunded` }))[0]
        const changed = { ...stored.payload, amount: 3.999, tax_lines: [{ sku: "X", rate: "10.00", taxable_amount: "1.000", tax_amount: "0.100" }], external_refund: { ...stored.payload.external_refund, confirmation_source: "provider_verified" } }
        const again = await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "payment.refunded", eventId: stored.event_id, sourceId: refund.id, event: changed, actor: { type: "system", id: null, correlation_id: null } }, ON)
        expect(again.status).toBe("refused")
        const after = await outbox({ event_id: stored.event_id })
        expect(after).toHaveLength(1)
        expect(after[0].payload).toEqual(stored.payload)
        // The id is the refund id's, and the enriched event was only ever created after the confirmation (the pending step above sent nothing).
        expect(stored.event_id).toBe(`ref_${refund.id}:refunded`)
        expect(stored.payload.invoice_ref).toBeTruthy()
        expect((await outbox()).filter((x: any) => x.event_id.includes(refund.id))).toHaveLength(1)

        // Delivery guard: a row that is (or becomes) due by any route is held, never sent.
        const sent: string[] = []
        const config = { url: "http://127.0.0.1:1", keyId: "k", secret: "s", timeoutMs: 1 }
        const deliver = () => deliverDue(c(), { env: ON, config, limit: 100, now: new Date(Date.now() + 1000), send: async (_cf, _b, r) => { sent.push(String(r.event.event_id)); return { kind: "applied", document: null, duplicate: false, status: 200 } as any } })
        const set = (sql: string) => pg().raw(`update foulad_erp_outbox set ${sql}, depends_on = '[]'::jsonb, next_attempt_at = now() - interval '1 second' where event_id = ? and deleted_at is null`, [stored.event_id])
        const assertHeld = async () => {
          await deliver()
          expect(sent).not.toContain(stored.event_id)
          expect((await outbox({ event_id: stored.event_id }))[0]).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault", payload: stored.payload })
        }
        await set(`status = 'pending', last_error_reason = null`)   // queued before the hold
        await assertHeld()
        await set(`status = 'failed_permanent', last_error_reason = 'http_422'`)   // accounting.retry_failed
        expect((await retryFailedErpEvents(c(), t.A.tenant.id, [stored.event_id], { env: ON })).requeued).toBe(1)
        await assertHeld()
        await set(`status = 'applied', applied_at = now() - interval '10 minutes', last_error_reason = null, meta = null`)   // sweep reset: ERP reports no document
        expect((await reconcileBusiness(c(), t.A.tenant.id, { env: ON, config, reconcile: async () => ({ kind: "ok", found: {} }) as any })).requeued).toBeGreaterThan(0)
        await assertHeld()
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
        const o2 = await run(t.A, "payments.refund_external_confirm", { record_id: (await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ reference: "BNF-RF-2001" }))[0].id, confirmation_note: "checked portal" }, "owner", undefined, "user", "2")
        expect(o2.error?.details?.reason).toBe("exceeds_refundable")
        expect((await refunds("pay_ext_2")).filter((x: any) => x.idempotency_key)).toHaveLength(0)
      })

      it("a caller-supplied external_refund: key that fails signature verification is rejected before any provider call or record", async () => {
        const o = await order(t.A)
        await captured(o.id, "pay_ext_7")
        const sign = (x: any = {}) => buildExternalRefundKey({ tenantId: t.A.tenant.id, provider: "benefit", reference: "BNF-RF-9001", paymentRef: "sess_pay_ext_7", ...x })
        const good = sign()
        const forged: Record<string, string> = {
          unsigned_prefix: "external_refund:deadbeef",
          empty_signature: "external_refund:benefit:BNF-RF-9001:",
          other_tenant: sign({ tenantId: t.B.tenant.id }),
          other_session: sign({ paymentRef: "sess_other" }),
          other_provider_reference: good.replace("BNF-RF-9001", "BNF-RF-9002"),
          tampered_signature: good.slice(0, -1) + (good.endsWith("0") ? "1" : "0"),
        }
        const ledger = async () => (await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ medusa_payment_id: "pay_ext_7" })).length
        const events = async () => (await (c().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: t.A.tenant.id }, { take: 500 })).length
        const before = JSON.stringify(await balanceOf({ container: c(), tenantId: t.A.tenant.id } as any, { type: "order", id: o.id }))
        const evBefore = await events()
        // What POST /admin/payments/:id/refund runs for a platform admin that sends its own idempotency_key.
        for (const [name, key] of Object.entries(forged)) {
          const err: any = await refundPaymentWorkflow(c()).run({ input: { payment_id: "pay_ext_7", amount: 4, created_by: "user_admin", idempotency_key: key } as any }).then(() => null, (e: any) => e)
          expect([name, err?.type, err?.code]).toEqual([name, "not_allowed", "invalid_external_refund_marker"])
          const { rows: p } = await pg().raw(`select data from payment where id = 'pay_ext_7'`)
          expect([name, p[0].data.refunds ?? []]).toEqual([name, []])
          expect([name, (await refunds("pay_ext_7")).length]).toEqual([name, 0])
          expect([name, await ledger()]).toEqual([name, 0])
        }
        expect(JSON.stringify(await balanceOf({ container: c(), tenantId: t.A.tenant.id } as any, { type: "order", id: o.id }))).toBe(before)
        expect(await events()).toBe(evBefore)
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
        await captured(o4.id, "pay_ext_4", "pp_benefit_sedra", 10, t.B)
        expect((await run(t.B, "payments.refund_record_external", body(o4.id, { provider_refund_reference: "BNF-RF-1001" }))).status).toBe("success")
      })
    })
  },
})
