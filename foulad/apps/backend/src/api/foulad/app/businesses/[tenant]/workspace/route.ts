import { appRoute } from "../../../_route"
import { runCap } from "../../../_cap"

/**
 * GET /sedra/app/businesses/:tenant/workspace?sections=a,b&cursor&objective_id&plan_id&q&limit — the Business
 * Workspace brief for the Sedra app (same data and rules as the memory.context capability that assistants use).
 * Every other workspace screen and action uses POST /sedra/app/invoke/{capability} (memory.*).
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q: any = req.query ?? {}
  const focus = Object.fromEntries(Object.entries({ objective_id: q.objective_id, plan_id: q.plan_id, q: q.q }).filter(([, v]) => v))
  return runCap(req, ctx, "memory.context", {
    ...(q.sections ? { sections: String(q.sections).split(",").filter(Boolean) } : {}),
    ...(q.cursor ? { cursor: String(q.cursor) } : {}),
    ...(Object.keys(focus).length ? { focus } : {}),
    ...(q.limit ? { limit: Number(q.limit) } : {}),
  })
})
