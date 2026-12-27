import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * ERP finance reports (finance.erp_report) on real Postgres, no ERP call: a business without an active ERP binding gets
 * the explicit empty state on both app paths; bad requests are 422; viewers and other businesses are refused.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("ERP finance reports route", () => {
      it("empty state without an ERP binding, 422 on a bad request, 403 for a viewer, 403 for another business", async () => {
        const c = getContainer()
        const shop = await provisionTenant(c, { handle: "rep-shop", name: "Report Shop", currency_code: "bhd" } as any)
        await provisionTenant(c, { handle: "rep-other", name: "Other Shop", currency_code: "bhd" } as any)
        const tenants: any = c.resolve(TENANT_MODULE)
        const user = async (email: string) => ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const mgr = await user("rep-manager@example.test"), viewer = await user("rep-viewer@example.test")
        await tenants.createTenantMembers([
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: viewer, role: "viewer" },
        ])
        const H = (t: string) => ({ headers: { authorization: `Bearer ${t}` }, validateStatus: () => true })
        const mt = (await issueSession(c, mgr, "email")).access_token, vt = (await issueSession(c, viewer, "email")).access_token

        for (const root of ["/sedra/app", "/foulad/app"]) {
          const r = await api.get(`${root}/businesses/rep-shop/finance/reports/vat?period=last_quarter`, H(mt))
          expect(r.status).toBe(200)
          expect(r.headers["cache-control"]).toBe("no-store")
          expect(r.data).toMatchObject({ available: false, status: "beta", reason: "erp_not_active", report: "vat", data: null })
        }
        const bad = await api.get(`/sedra/app/businesses/rep-shop/finance/reports/vat?from=2026-03-02&to=2026-03-01`, H(mt))
        expect(bad.status).toBe(422)
        expect(bad.data.error.details.reason).toBe("erp_report_invalid")
        expect((await api.get(`/sedra/app/businesses/rep-shop/finance/reports/nope`, H(mt))).status).toBe(400)
        expect((await api.get(`/sedra/app/businesses/rep-shop/finance/reports/vat`, H(vt))).status).toBe(403)
        expect((await api.get(`/sedra/app/businesses/rep-other/finance/reports/vat`, H(mt))).status).toBe(403)
        // The new VAT reads: managers get the explicit empty state; viewers and operators are refused.
        const op = await user("rep-operator@example.test")
        await tenants.createTenantMembers([{ tenant_id: shop.tenant.id, actor_type: "user", actor_id: op, role: "operator" }])
        const ot = (await issueSession(c, op, "email")).access_token
        for (const report of ["vat_return", "closed_periods"]) {
          const ok = await api.get(`/sedra/app/businesses/rep-shop/finance/reports/${report}?period=last_quarter`, H(mt))
          expect(ok.status).toBe(200)
          expect(ok.data).toMatchObject({ available: false, reason: "erp_not_active", report, data: null })
          for (const t of [vt, ot]) expect((await api.get(`/sedra/app/businesses/rep-shop/finance/reports/${report}?period=last_quarter`, H(t))).status).toBe(403)
        }
        expect((await api.get(`/sedra/app/businesses/rep-shop/finance/reports/vat`, { validateStatus: () => true })).status).toBe(401)
      })

      it("added reports: empty state without a ledger, typed filters (digit strings become numbers), foreign filters are 422, viewers are refused", async () => {
        const c = getContainer()
        const shop = await provisionTenant(c, { handle: "rep-shop2", name: "Report Shop Two", currency_code: "bhd" } as any)
        const tenants: any = c.resolve(TENANT_MODULE)
        const user = async (email: string) => ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const mgr = await user("rep2-manager@example.test"), viewer = await user("rep2-viewer@example.test")
        await tenants.createTenantMembers([
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: viewer, role: "viewer" },
        ])
        const H = (t: string) => ({ headers: { authorization: `Bearer ${t}` }, validateStatus: () => true })
        const mt = (await issueSession(c, mgr, "email")).access_token, vt = (await issueSession(c, viewer, "email")).access_token
        const base = "/sedra/app/businesses/rep-shop2/finance/reports"
        const reads: Array<[string, string]> = [
          ["suppliers", "?q=gulf&limit=20"], ["customers", "?limit=5"], ["expenses", "?from=2026-11-01&to=2026-11-30&category=rent&limit=50"], ["monthly_expenses", "?months=6"],
          ["purchase_orders", "?status=open"], ["warehouses", ""], ["chart_of_accounts", ""], ["inventory_valuation", "?period=today"], ["bank_match_suggestions", "?window_days=5"], ["ageing_by_terms", "?side=payables"],
        ]
        for (const [report, qs] of reads) {
          const r = await api.get(`${base}/${report}${qs}`, H(mt))
          expect(r.status).toBe(200)
          expect(r.data).toMatchObject({ available: false, reason: "erp_not_active", report, data: null })
          expect((await api.get(`${base}/${report}${qs}`, H(vt))).status).toBe(403)
        }
        for (const url of [`${base}/vat?limit=5`, `${base}/suppliers?limit=201`, `${base}/expenses?from=2026-11-01&to=2026-11-30&months=3`, `${base}/expense_duplicates`]) {
          const r = await api.get(url, H(mt))
          expect(r.status).toBe(422)
          expect(r.data.error.details.reason).toBe("erp_report_invalid")
        }
        // A value outside the shared bounds is refused by the capability schema itself (400); the per-report bounds above are 422.
        expect((await api.get(`${base}/monthly_expenses?months=0`, H(mt))).status).toBe(400)
        // readiness and inventory_reconciliation are not offered.
        for (const report of ["readiness", "inventory_reconciliation"]) expect((await api.get(`${base}/${report}`, H(mt))).status).toBe(400)
      })
    })
  },
})
