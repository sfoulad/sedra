import { appRoute } from "../../_route"
import { platformCustomers } from "../../../../../lib/foulad/customers"
import { audit } from "../../../../../lib/foulad/admin-audit"

/**
 * GET /sedra/app/admin/customers — platform customer directory (super admin, audited).
 * Query: q (email, name or phone contains), account=registered (default) | guest | all, limit (1-100), cursor,
 * include_test=1 (also list QA test identities, labelled is_test_identity; totals always exclude them).
 * totals separates unique registered customers from business relationships.
 */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req, _b, ctx) => {
  const r = await platformCustomers(req.scope, req.query as any)
  await audit(req.scope, ctx!.actor, null, "admin.customers.list", "read", { q: (req.query as any).q ?? null }, { count: r.count })
  return r
})
