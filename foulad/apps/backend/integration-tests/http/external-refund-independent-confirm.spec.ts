import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * Independent confirmation of externally recorded provider refunds, at the persistence boundary (real Postgres):
 * the recorder (and the proposer of an AI proposal) can never confirm; refusals are audited and change nothing; an
 * independent owner confirms once; replays and concurrent confirmations apply once; a one-person business is told so.
 * No provider is contacted (BENEFIT has no refund lookup; the record stays pending until a person confirms).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("External refund independent confirmation", () => {
      const t: Record<string, any> = {}
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let n = 0
      const person = (tenant: any, name: string, role: any = "owner", type: any = "user") => ({ type, id: `${type === "user" ? "user" : "apicl"}_xref_${name}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: role } })
      const run = (tenant: any, actor: any, capability: string, input: any) =>
        invoke(c(), actor, { capability, tenant: tenant.tenant.handle, input, idempotency_key: `it-xref-${++n}-${Date.now()}` } as any, { channel: "test" } as any) as Promise<any>
      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 2, unit_price: 5 }] } as any })
        return result as any
      }
      const captured = async (tenant: any, orderId: string, id: string, amount = 10) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, 'pp_benefit_sedra', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', 'pp_benefit_sedra', ?::jsonb, ?, ?, now(), now(), now())`, [id, amount, raw, JSON.stringify({ gateway: "benefit", amount, tenant_id: tenant.tenant.id, reference: `sess_${id}` }), pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refunds = async (paymentId: string) => (await pg().raw(`select id from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows
      const body = (orderId: string, ref: string, o: any = {}) => ({ order_id: orderId, provider: "benefit", provider_refund_reference: ref, amount: 4, currency_code: "bhd", confirmation_note: "Seen in the BENEFIT merchant portal", ...o })
      const row = async (id: string) => (await c().resolve(MERCHANT_PAYMENTS_MODULE).listPaymentRecords({ id }))[0]
      const refusals = async (recordId: string) => (await pg().raw(`select actor_id, tenant_id, status, error, result_summary from foulad_audit_log where capability = 'payments.refund_external_confirm' and status = 'denied' and result_summary->>'record_id' = ?`, [recordId])).rows
      const member = (tenant: any, name: string, role = "owner") => c().resolve(TENANT_MODULE).createTenantMembers({ tenant_id: tenant.tenant.id, actor_type: "user", actor_id: `user_xref_${name}`, role })
      const pending = async (tenant: any, payment: string, ref: string, recorder: any) => {
        const o = await order(tenant)
        await captured(tenant, o.id, payment)
        const r = await run(tenant, recorder, "payments.refund_record_external", body(o.id, ref))
        expect(r.status).toBe("success")
        expect(r.data.status).toBe("pending_reconciliation")
        return { o, record: r.data.record }
      }

      beforeAll(async () => {
        t.A = await provisionTenant(c(), { handle: "xref-a", name: "xref-a" })
        t.S = await provisionTenant(c(), { handle: "xref-solo", name: "xref-solo" })
        for (const name of ["a", "b", "c"]) await member(t.A, name)
        await member(t.A, "mgr", "manager")
        await member(t.S, "solo")
      })

      it("the recorder cannot confirm: refused (403), audited, nothing changes; an independent owner confirms once; replays change nothing", async () => {
        const A = person(t.A, "a"), B = person(t.A, "b")
        const { record } = await pending(t.A, "pay_xref_1", "BNF-X-1", A)
        expect(record).toMatchObject({ recorded_by: { id: A.id }, requested_by: null, independent_confirmation_required: true })

        const self = await run(t.A, A, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })
        expect(self.status).toBe("error")
        expect(self.error).toMatchObject({ code: "forbidden", details: { reason: "cannot_confirm_own_record", record_id: record.id } })
        expect(self.error.user_message.en).toMatch(/another owner/)
        expect(self.error.user_message.ar).toBeTruthy()
        expect(await refunds("pay_xref_1")).toHaveLength(0)
        const after = await row(record.id)
        expect(after).toMatchObject({ source: "external_pending", confirmed_at: null, confirmed_by: null, recorded_by: A.id })
        const audit = await refusals(record.id)
        expect(audit).toHaveLength(1)
        expect(audit[0]).toMatchObject({ actor_id: A.id, tenant_id: t.A.tenant.id, error: "cannot_confirm_own_record" })
        expect(JSON.stringify(audit[0].result_summary)).not.toMatch(/secret|token|password/i)
        // Still listed as pending reconciliation, with recorded_by exposed for clients.
        const rec = await run(t.A, A, "finance.reconciliation", {})
        expect(rec.data.pending_external_refunds.find((x: any) => x.id === record.id)).toMatchObject({ recorded_by: { id: A.id }, independent_confirmation_required: true })

        // A manager does not hold the permission (default owners): refused by permission, nothing changes.
        expect((await run(t.A, person(t.A, "mgr", "manager"), "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })).error?.details?.reason).toBe("missing_permission")

        const ok = await run(t.A, B, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })
        expect(ok.status).toBe("success")
        expect(ok.data.status).toBe("recorded")
        expect(ok.data.record).toMatchObject({ verification: "person_confirmed", recorded_by: { id: A.id }, confirmed: { by: B.id }, independent_confirmation_required: false })
        expect(await refunds("pay_xref_1")).toHaveLength(1)
        const done = await row(record.id)
        expect(done).toMatchObject({ source: "external_confirmed", recorded_by: A.id, confirmed_by: B.id })
        expect(done.note).toContain("| Confirmed: checked portal statement")
        // Replays (by B, and by the recorder) record nothing more and overwrite nothing.
        expect((await run(t.A, B, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "again" })).data.already_confirmed).toBe(true)
        expect((await run(t.A, A, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "again" })).data.already_confirmed).toBe(true)
        expect(await refunds("pay_xref_1")).toHaveLength(1)
        expect(await row(record.id)).toMatchObject({ confirmed_by: B.id, recorded_by: A.id })
        expect(await refusals(record.id)).toHaveLength(1)
      })

      it("an AI proposal is recorded under the approver: the approver and the proposer cannot confirm; an independent owner can; AI can never confirm", async () => {
        const A = person(t.A, "a"), B = person(t.A, "b"), AI = person(t.A, "ai", "owner", "api_client")
        const o = await order(t.A)
        await captured(t.A, o.id, "pay_xref_2")
        const prop = await run(t.A, AI, "payments.refund_record_external", body(o.id, "BNF-X-2"))
        expect(prop.status).toBe("pending_approval")
        const decided: any = await decideApproval(c(), A as any, prop.approval_id, "approve")
        expect(decided.status).toBe("executed")
        const record = decided.result.data.record
        expect(record).toMatchObject({ recorded_by: { id: A.id }, requested_by: { type: "api_client", id: AI.id, approval_id: prop.approval_id }, independent_confirmation_required: true })
        expect(record.note).toBe("Seen in the BENEFIT merchant portal")
        expect((await row(record.id)).note).toContain(`[sedra:requested_by=api_client:${AI.id} approval=${prop.approval_id}]`)

        // The approver of the proposal, executing the AI's confirm proposal, is refused through the same handler: the approval fails, nothing changes.
        const cprop = await run(t.A, AI, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })
        expect(cprop.status).toBe("pending_approval")
        const refused: any = await decideApproval(c(), A as any, cprop.approval_id, "approve")
        expect(refused.status).toBe("failed")
        expect(refused.result.error.details.reason).toBe("cannot_confirm_own_record")
        expect(await refunds("pay_xref_2")).toHaveLength(0)
        expect(await row(record.id)).toMatchObject({ source: "external_pending", confirmed_by: null })
        expect((await refusals(record.id)).some((r: any) => r.actor_id === A.id && r.result_summary.approval_id === cprop.approval_id)).toBe(true)

        // An independent owner approving the same kind of proposal confirms it (runs as that person).
        const cprop2 = await run(t.A, AI, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement 2" })
        const okd: any = await decideApproval(c(), B as any, cprop2.approval_id, "approve")
        expect(okd.status).toBe("executed")
        expect(await row(record.id)).toMatchObject({ source: "external_confirmed", confirmed_by: B.id, recorded_by: A.id })
        expect(await refunds("pay_xref_2")).toHaveLength(1)

        // An AI or API credential never confirms directly (no approval path involved): proposal only, nothing changes.
        const o2 = await order(t.A)
        await captured(t.A, o2.id, "pay_xref_3")
        const p2 = (await run(t.A, A, "payments.refund_record_external", body(o2.id, "BNF-X-3"))).data.record
        const direct = await run(t.A, AI, "payments.refund_external_confirm", { record_id: p2.id, confirmation_note: "checked portal statement" })
        expect(direct.status).toBe("pending_approval")
        expect(await row(p2.id)).toMatchObject({ source: "external_pending" })
      })

      it("a requester who is a person (proposer id) is refused too, even when someone else recorded it", async () => {
        const A = person(t.A, "a"), B = person(t.A, "b"), C = person(t.A, "c")
        const { record } = await pending(t.A, "pay_xref_4", "BNF-X-4", A)
        // Provenance naming person C as the proposer (as written by the server for an act-as or delegated proposal).
        const cur = await row(record.id)
        await c().resolve(MERCHANT_PAYMENTS_MODULE).updatePaymentRecords({ id: record.id, note: `${cur.note} [sedra:requested_by=user.act_as:${C.id} approval=apr_test]` })
        const r = await run(t.A, C, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })
        expect(r.error?.details?.reason).toBe("cannot_confirm_own_record")
        expect((await run(t.A, B, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })).status).toBe("success")
      })

      it("a one-person business gets a clear no_independent_confirmer refusal (409), audited, with no bypass", async () => {
        const S = person(t.S, "solo")
        const { record } = await pending(t.S, "pay_xref_5", "BNF-X-5", S)
        const r = await run(t.S, S, "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })
        expect(r.status).toBe("error")
        expect(r.error).toMatchObject({ code: "conflict", details: { reason: "no_independent_confirmer" } })
        expect(r.error.user_message.en).toMatch(/another owner/i)
        expect(r.error.user_message.ar).toBeTruthy()
        expect(await refunds("pay_xref_5")).toHaveLength(0)
        expect(await row(record.id)).toMatchObject({ source: "external_pending", confirmed_by: null })
        expect((await refusals(record.id))[0]).toMatchObject({ actor_id: S.id, tenant_id: t.S.tenant.id, error: "no_independent_confirmer" })
        // A second owner joining makes confirmation possible.
        await member(t.S, "second")
        expect((await run(t.S, person(t.S, "second"), "payments.refund_external_confirm", { record_id: record.id, confirmation_note: "checked portal statement" })).status).toBe("success")
        expect(await refunds("pay_xref_5")).toHaveLength(1)
      })

      it("two simultaneous confirmations apply once, and a simultaneous self confirmation is refused on the fresh row", async () => {
        const A = person(t.A, "a"), B = person(t.A, "b"), C = person(t.A, "c")
        const { record } = await pending(t.A, "pay_xref_6", "BNF-X-6", A)
        const input = { record_id: record.id, confirmation_note: "checked portal statement" }
        const [rb, rc, ra] = await Promise.all([
          run(t.A, B, "payments.refund_external_confirm", input),
          run(t.A, C, "payments.refund_external_confirm", input),
          run(t.A, A, "payments.refund_external_confirm", input),
        ])
        expect(rb.status).toBe("success")
        expect(rc.status).toBe("success")
        expect([rb, rc].filter((x) => x.data.already_confirmed)).toHaveLength(1)
        expect([rb, rc].filter((x) => x.data.status === "recorded")).toHaveLength(1)
        // The recorder was either refused (ran before the winner finished) or saw the already-confirmed record; never a second refund.
        expect(ra.status === "error" ? ra.error.details.reason : ra.data.already_confirmed).toEqual(ra.status === "error" ? "cannot_confirm_own_record" : true)
        expect(await refunds("pay_xref_6")).toHaveLength(1)
        const done = await row(record.id)
        expect(done.source).toBe("external_confirmed")
        expect([B.id, C.id]).toContain(done.confirmed_by)
        expect(done.recorded_by).toBe(A.id)
      })
    })
  },
})
