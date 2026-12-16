import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/purchasing/status?event_id&type&state&limit&verify=true — what was sent to accounting
 *     for supplier bills, supplier payments and bank clearances (pending, applied, failed with a reason). 200 with
 *     { available: false, reason: "erp_not_active", events: [] } without an active ERP binding. Over finance.purchases.status. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.purchases.status", {
    event_id: s(q.event_id), type: s(q.type), state: s(q.state),
    limit: q.limit !== undefined ? Number(q.limit) : undefined, verify: q.verify === "true" || q.verify === "1" ? true : undefined,
  })
})
