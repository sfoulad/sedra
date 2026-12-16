import { appRoute } from "../_route"
import { runCap } from "../_cap"
import { FouladError } from "../../../../lib/foulad/errors"
import { activityInput } from "../businesses/[tenant]/activity/route"

/**
 * GET /sedra/app/activity?tenant_id=&limit=&cursor=&lang= — the same timeline as /businesses/{tenant}/activity, for
 * clients that address the business with tenant_id (Sedra Apple). tenant_id is required; membership and role are
 * checked exactly as on the business path (operations.activity, managers and owners).
 */
export const GET = appRoute({}, async (req: any, _b, ctx) => {
  const tenant = typeof req.query?.tenant_id === "string" ? req.query.tenant_id.trim() : ""
  if (!tenant) throw new FouladError("invalid_input", "tenant_id is required", { reason: "business_context_required" })
  return runCap({ scope: req.scope, params: { tenant } }, ctx, "operations.activity", activityInput(req))
})
