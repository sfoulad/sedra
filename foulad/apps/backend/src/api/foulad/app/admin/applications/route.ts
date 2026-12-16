import { appRoute } from "../../_route"
import { APP_ACCESS_MODULE } from "../../../../../modules/app-access"
import { TENANT_MODULE } from "../../../../../modules/tenant"
import { includeTestParam, qaApplicationIds } from "../../../../../lib/foulad/production-metrics"

/**
 * GET /foulad/app/admin/applications?status=pending[&include_test=1] — the waiting list (super admin). Oldest first =
 * queue order. QA applications (flagged test applicant or test marketplace, production-metrics.ts) are left out unless
 * include_test=1; each row carries is_test and the response says how many were excluded.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const status = (req.query.status as string) || "pending"
  const includeTest = includeTestParam(req.query.include_test)
  const all = await (req.scope as any).resolve(APP_ACCESS_MODULE).listVendorApplications({ status }, { take: 200, order: { created_at: "ASC" } })
  const qa = await qaApplicationIds(req.scope, all.map((r: any) => r.id))
  const rows = includeTest ? all : all.filter((r: any) => !qa.has(r.id))
  const targets = rows.map((r: any) => r.target_tenant_id).filter(Boolean)
  const tenants = targets.length ? await (req.scope as any).resolve(TENANT_MODULE).listTenants({ id: targets }) : []
  return {
    applications: rows.map((r: any, i: number) => ({ ...r, queue_position: status === "pending" ? i + 1 : null, target_marketplace: tenants.find((t: any) => t.id === r.target_tenant_id)?.name ?? null, is_test: qa.has(r.id) })),
    excluded_test_applications: includeTest ? 0 : all.length - rows.length,
  }
})
