import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { enqueueErpEvent } from "../../src/lib/foulad/erp/outbox"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/** Held refunds: listed, audited when created, recorded as reconciled by a person only; nothing is released or deleted. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Held refund reconciliation", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const eventId = "ref_refu_held_1:refunded"
      let n = 0
      const actor = (tenant: any, role: any = "owner", type: any = "user") => ({ type, id: `${type}_held_${role}_${tenant.tenant.id}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: role } })
      const run = (tenant: any, capability: string, input: any, who: any = actor(tenant)) =>
        invoke(c(), who, { capability, tenant: tenant.tenant.handle, input, idempotency_key: `it-held-${++n}-${Date.now()}` } as any, { channel: "test" } as any) as Promise<any>
      const body = { event_id: eventId, accounting_document_reference: "CN-2026-0001", reconciliation_reason: "Credit note booked by hand" }
      const row = async () => (await pg().raw(`select status, last_error_reason, payload, meta, deleted_at from foulad_erp_outbox where event_id = ?`, [eventId])).rows
      const audits = async (capability: string) => (await pg().raw(`select tenant_id, actor_type from foulad_audit_log where capability = ? and status = 'success'`, [capability])).rows
      const previous = process.env.SEDRA_HELD_REFUND_RECONCILE_ENABLED

      afterAll(() => {
        if (previous === undefined) delete process.env.SEDRA_HELD_REFUND_RECONCILE_ENABLED
        else process.env.SEDRA_HELD_REFUND_RECONCILE_ENABLED = previous
      })

      const enqueueHeld = (tenant: any, id: string, hold: string) => enqueueErpEvent(c(), { tenantId: tenant.tenant.id, type: "payment.refunded", eventId: `ref_${id}:refunded`, sourceId: id, event: null, actor: { type: "system", id: null, correlation_id: null } as any, heldRow: hold }, { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" })

      it.each(["invoice_amended", "invoice_unverified"])("audits a %s refund hold and lets a person record it as reconciled", async (hold) => {
        process.env.SEDRA_HELD_REFUND_RECONCILE_ENABLED = "1"
        const tenant = await provisionTenant(c(), { handle: `held-${hold.replace("_", "-")}`, name: hold })
        await c().resolve(TENANT_MODULE).createTenantMembers({ tenant_id: tenant.tenant.id, actor_type: "user", actor_id: actor(tenant).id, role: "owner" })
        await ensureErpBusiness(c(), tenant.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), tenant.tenant.id, "ready")
        expect((await enqueueHeld(tenant, `refu_${hold}`, hold)).status).toBe("created")
        const audited = await pg().raw(`select result_summary from foulad_audit_log where capability = 'accounting.held_refund.created' and tenant_id = ?`, [tenant.tenant.id])
        expect(audited.rows.map((r: any) => r.result_summary.held)).toEqual([hold])
        const list = await run(tenant, "accounting.held_refunds", {})
        expect(list.meta.untrusted_content).toBe(true)
        expect(list.data.items).toEqual([expect.objectContaining({ reason: hold, reconcilable: true })])
        const done = await run(tenant, "accounting.reconcile_held_refund", { ...body, event_id: `ref_refu_${hold}:refunded` })
        expect(done.status).toBe("success")
        const { rows } = await pg().raw(`select status, last_error_reason, meta from foulad_erp_outbox where event_id = ?`, [`ref_refu_${hold}:refunded`])
        expect(rows).toEqual([expect.objectContaining({ status: "held", last_error_reason: hold })])
        expect(rows[0].meta.accounting_reconciliation).toMatchObject({ accounting_document_reference: "CN-2026-0001" })
      })

      it("audits the hold, lists it for its business only, and records a reconciliation by a person only when enabled", async () => {
        delete process.env.SEDRA_HELD_REFUND_RECONCILE_ENABLED
        t.A = await provisionTenant(c(), { handle: "held-refund-a", name: "held-refund-a" })
        t.B = await provisionTenant(c(), { handle: "held-refund-b", name: "held-refund-b" })
        await c().resolve(TENANT_MODULE).createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: actor(t.A).id, role: "owner" })
        await ensureErpBusiness(c(), t.A.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const event = { event_id: eventId, type: "payment.refunded", order_id: "order_held_1", amount: 4, date: new Date().toISOString().slice(0, 10), invoice_ref: "ord_order_held_1:invoiced", tax_lines: [], external_refund: { provider: "benefit", provider_refund_reference: "BNF-RF-1", confirmed_at: new Date().toISOString(), confirmation_source: "person_confirmed" } }
        const made = await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "payment.refunded", eventId, sourceId: "refu_held_1", event, actor: { type: "system", id: null, correlation_id: null } as any, heldRow: "erp_refund_credit_fault" }, { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" })
        expect(made.status).toBe("created")
        const [before] = await row()
        expect(before).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault" })
        expect(await audits("accounting.held_refund.created")).toEqual([{ tenant_id: t.A.tenant.id, actor_type: "system" }])

        const list = await run(t.A, "accounting.held_refunds", {})
        expect(list.data.items).toEqual([expect.objectContaining({ event_id: eventId, order_id: "order_held_1", amount: "4.000", reconcilable: true, reconciliation: null, age_days: 0 })])
        expect((await run(t.B, "accounting.held_refunds", {})).data.items).toEqual([])

        // Disabled by default: neither a person's call nor an assistant's proposal gets through.
        expect((await run(t.A, "accounting.reconcile_held_refund", body)).error?.details?.reason).toBe("held_refund_reconcile_disabled")
        expect((await run(t.A, "accounting.reconcile_held_refund", body, actor(t.A, "owner", "api_client"))).status).not.toBe("pending_approval")
        expect((await row())[0].meta).toEqual(before.meta)

        process.env.SEDRA_HELD_REFUND_RECONCILE_ENABLED = "1"
        expect((await run(t.B, "accounting.reconcile_held_refund", body)).error?.details?.reason).toBe("held_refund_not_found")
        expect((await run(t.A, "accounting.reconcile_held_refund", body, actor(t.A, "operator"))).status).toBe("error")

        // An assistant only proposes; the record is made when a person approves, under that person.
        const proposed = await run(t.A, "accounting.reconcile_held_refund", body, actor(t.A, "owner", "api_client"))
        expect(proposed.status).toBe("pending_approval")
        expect((await row())[0].meta).toEqual(before.meta)
        await decideApproval(c(), actor(t.A) as any, proposed.approval_id, "approve")
        const [after] = await row()
        expect(after).toMatchObject({ status: "held", last_error_reason: "erp_refund_credit_fault", payload: before.payload, deleted_at: null })
        expect(after.meta.accounting_reconciliation).toMatchObject({ accounting_document_reference: "CN-2026-0001", reconciled_by: actor(t.A).id, approval_id: proposed.approval_id })

        const again = await run(t.A, "accounting.reconcile_held_refund", body)
        expect(again.data.already).toBe(true)
        expect((await run(t.A, "accounting.reconcile_held_refund", { ...body, accounting_document_reference: "CN-OTHER" })).error?.details?.reason).toBe("already_reconciled")
        expect((await run(t.A, "accounting.held_refunds", {})).data.items).toEqual([])
        expect((await run(t.A, "accounting.held_refunds", { state: "reconciled" })).data.counts).toEqual({ outstanding: 0, reconciled: 1 })
        expect(await row()).toHaveLength(1)
        // The guarded write's own audit row, once.
        expect((await pg().raw(`select 1 from foulad_audit_log where capability = 'accounting.reconcile_held_refund' and result_summary->>'outbox_id' is not null`)).rows).toHaveLength(1)
      })
    })
  },
})
