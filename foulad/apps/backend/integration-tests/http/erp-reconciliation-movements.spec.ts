import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { ERP_MODULE } from "../../src/modules/erp"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)

/**
 * finance.bank.reconciliation_movements on real Postgres: tenant isolation (including a cursor that belongs to another business),
 * role gating, the banking plan feature, exact decimals and totals per currency, only reconciliation_required rows, paging,
 * and no outbound call (the read never reaches the ERP). Fixtures are written as the pre-ledger rule writes them.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Bank reconciliation movements", () => {
      const t: Record<string, any> = {}
      let seq = 0
      let n = 0
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const who = (tenant: string, role: any) => ({ type: "user" as const, id: `user_it_recmov_${seq}_${tenant}_${role}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const run = (tenant: any, input: any, role: any = "manager") =>
        invokeCapability(c(), who(tenant.id, role), { capability: "finance.bank.reconciliation_movements", tenant: tenant.handle, input, idempotency_key: `it-recmov-${++n}-${Date.now()}` }, { channel: "test" } as any) as Promise<any>

      const row = (tenant: any, eventId: string, over: Record<string, any> = {}) => erp().createErpOutboxEvents({
        event_id: eventId, tenant_id: tenant.id, erp_business_id: "erpb_it_hidden", type: over.type ?? "payment.refunded", source_id: over.source_id ?? `src_${eventId}`,
        payload: { event_id: eventId, source_id: over.source_id ?? `src_${eventId}`, skipped: "reconciliation_required" },
        status: over.status ?? "skipped", attempts: 0, next_attempt_at: new Date(), last_error_reason: over.reason ?? "reconciliation_required", depends_on: [],
        meta: over.meta ?? { pre_ledger: true, reconciliation_required: true, movement: { amount: over.amount ?? "1.000", currency: over.currency ?? "BHD", at: over.at ?? "2026-02-01T10:00:00.000Z", direction: over.direction ?? "out" } },
      })

      beforeEach(async () => {
        seq++
        t.A = (await provisionTenant(c(), { handle: `recmov-a-${seq}`, name: "A" })).tenant
        t.B = (await provisionTenant(c(), { handle: `recmov-b-${seq}`, name: "B" })).tenant
      })

      it("lists only this business's reconciliation_required movements, with exact decimals and totals per currency", async () => {
        await row(t.A, `ref_a1_${seq}:refunded`, { amount: "1250.500", direction: "out", at: "2026-02-01T10:00:00.000Z" })
        await row(t.A, `ref_a2_${seq}:refunded`, { amount: "0.001", direction: "out", at: "2026-02-02T10:00:00.000Z" })
        await row(t.A, `cb_a3_${seq}:opened`, { type: "chargeback.opened", amount: "10.250", direction: "in", at: "2026-02-03T10:00:00.000Z" })
        await row(t.A, `ref_a4_${seq}:refunded`, { amount: "5.00", currency: "USD", at: "2026-02-04T10:00:00.000Z" })
        await row(t.A, `ord_a5_${seq}:invoiced`, { type: "order.invoiced", status: "skipped", reason: "pre_ledger", meta: { pre_ledger: true } })
        await row(t.A, `ord_a6_${seq}:invoiced`, { status: "skipped", reason: "closed_period", meta: { closed_period: {} } })
        await row(t.A, `ref_a7_${seq}:refunded`, { status: "pending", reason: null })
        const gone = await row(t.A, `ref_a8_${seq}:refunded`, { amount: "99.000" })
        await erp().softDeleteErpOutboxEvents(gone.id)
        await row(t.B, `ref_b1_${seq}:refunded`, { amount: "777.777" })

        const r: any = await run(t.A, {})
        expect(r.error).toBeUndefined()
        expect(r.data.count).toBe(4)
        expect(r.data.items.map((i: any) => i.event_id)).toEqual([`ref_a4_${seq}:refunded`, `cb_a3_${seq}:opened`, `ref_a2_${seq}:refunded`, `ref_a1_${seq}:refunded`])
        expect(r.data.items[3]).toMatchObject({ amount: "1250.500", currency: "BHD", direction: "out", date: "2026-02-01T10:00:00.000Z", source_id: `src_ref_a1_${seq}:refunded`, reconciliation_status: "outstanding", reconciliation_status_label: { en: expect.any(String), ar: expect.any(String) } })
        expect(r.data.items[1]).toMatchObject({ amount: "10.250", direction: "in", type_label: { en: "Chargeback" } })
        expect(r.data.totals).toEqual([
          { currency: "BHD", count: 3, in: "10.250", out: "1250.501", net: "-1240.251" },
          { currency: "USD", count: 1, in: "0", out: "5", net: "-5" },
        ])
        expect(r.data.outstanding).toMatchObject({ count: 4, amount_unavailable: 0 })
        const text = JSON.stringify(r.data)
        expect(text).not.toContain("erpb_it_hidden")
        expect(text).not.toContain("777.777")
        expect(text).not.toContain("payload")
      })

      it("tenant B sees only its own, and a cursor of another business is refused without leaking", async () => {
        await row(t.A, `ref_ia_${seq}:refunded`)
        await row(t.B, `ref_ib_${seq}:refunded`, { amount: "3.000" })
        const b: any = await run(t.B, {})
        expect(b.data.items.map((i: any) => i.event_id)).toEqual([`ref_ib_${seq}:refunded`])
        const cross: any = await run(t.B, { before: `ref_ia_${seq}:refunded` })
        expect(cross.error).toMatchObject({ details: { reason: "invalid_cursor" } })
        expect(JSON.stringify(cross)).not.toContain("ref_ia_")
      })

      it("pages newest first with before and has_more", async () => {
        for (let i = 1; i <= 5; i++) await row(t.A, `ref_pg${i}_${seq}:refunded`, { amount: `${i}.000` })
        const p1: any = await run(t.A, { limit: 2 })
        expect(p1.data).toMatchObject({ has_more: true, count: 5, next_before: `ref_pg4_${seq}:refunded` })
        expect(p1.data.items.map((i: any) => i.amount)).toEqual(["5.000", "4.000"])
        const p3: any = await run(t.A, { limit: 2, before: `ref_pg2_${seq}:refunded` })
        expect(p3.data.items.map((i: any) => i.amount)).toEqual(["1.000"])
        expect(p3.data).toMatchObject({ has_more: false, next_before: null })
        expect(p3.data.totals[0]).toMatchObject({ count: 5, out: "15.000" })
      })

      it("an empty business gets an empty list; viewers and operators are refused; banking false is not_in_plan", async () => {
        const e: any = await run(t.A, {})
        expect(e.data).toMatchObject({ items: [], totals: [], count: 0, has_more: false })
        for (const role of ["viewer", "operator"]) expect((await run(t.A, {}, role)).error).toBeTruthy()
        expect((await run(t.A, {}, "owner")).error).toBeUndefined()
        await c().resolve(BUSINESS_MODULE).createEntitlementOverrides({ tenant_id: t.A.id, key: "features.banking", value: false, reason: "test", expires_at: null, granted_by: "test" })
        const gated: any = await run(t.A, {})
        expect(gated.error).toMatchObject({ details: { reason: "not_in_plan", feature: "banking" } })
        expect((await run(t.B, {})).error).toBeUndefined()
      })

      it("never calls out (no ERP or other fetch)", async () => {
        await row(t.A, `ref_nf_${seq}:refunded`)
        const spy = jest.spyOn(globalThis, "fetch" as any).mockImplementation((async () => { throw new Error("no outbound call allowed") }) as any)
        try {
          const r: any = await run(t.A, {})
          expect(r.error).toBeUndefined()
          expect(spy).not.toHaveBeenCalled()
        } finally {
          spy.mockRestore()
        }
      })

      it("a malformed stored amount does not fail the read and is not summed", async () => {
        await row(t.A, `ref_bad_${seq}:refunded`, { meta: { movement: { amount: "abc", currency: "BHD", at: null, direction: "out" } } })
        await row(t.A, `ref_ok_${seq}:refunded`, { amount: "2.000" })
        const r: any = await run(t.A, {})
        expect(r.data.outstanding).toMatchObject({ count: 2, amount_unavailable: 1 })
        expect(r.data.totals).toEqual([{ currency: "BHD", count: 1, in: "0.000", out: "2.000", net: "-2.000" }])
        expect(r.data.items.find((i: any) => i.event_id === `ref_bad_${seq}:refunded`)).toMatchObject({ amount: null })
      })
    })
  },
})
