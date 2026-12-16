import { appRoute } from "../../../_route"
import { runCap } from "../../../_cap"
import { langOf } from "../../../../../../lib/foulad/business-activity"

/** Query string -> operations.activity input (shared with the account-level /activity?tenant_id= path). */
export function activityInput(req: any) {
  const q = (req.query ?? {}) as Record<string, string | undefined>
  const n = q.limit === undefined ? undefined : Number(q.limit)
  const lang = q.lang === "ar" || q.lang === "en" ? q.lang : langOf(req.headers?.["accept-language"])
  return { ...(n === undefined || !Number.isFinite(n) ? {} : { limit: Math.min(Math.max(Math.trunc(n), 1), 100) }), ...(q.cursor ? { cursor: String(q.cursor) } : {}), lang }
}

/** GET /sedra/app/businesses/{tenant}/activity?limit=&cursor=&lang= — the business activity timeline (docs/contracts/business-activity.md). */
export const GET = appRoute({}, async (req, _b, ctx) => runCap(req, ctx, "operations.activity", activityInput(req)))
