import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { businessCustomers } from "../../../../../../lib/foulad/customers"
import { z } from "zod"
import { inputOf, invokeForApp } from "../../../../../../lib/foulad/app-invoke"

/**
 * GET /sedra/app/businesses/{tenant}/customers?q&kind&sort&limit&cursor — this business's customers only (members). kind: all (default) | business (business and both) | retail (retail and both) | business_only | retail_only | both_only; sort: activity (default) | name | created | company. The response carries counts per classification.
 * Contact details are masked below manager (contact_masked). Counts and totals cover this business only.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  return { tenant_id: t.id, ...(await businessCustomers(req.scope, ctx!.actor, t.id, req.query as any)) }
})

/** POST /sedra/app/businesses/{tenant}/customers — creates a business customer without an order (owner or manager; capability customers.business.create). */
export const POST = appRoute({ limit: 30, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "customers.business.create", inputOf(b), b))
