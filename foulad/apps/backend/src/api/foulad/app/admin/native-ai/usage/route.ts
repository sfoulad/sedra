import { appRoute } from "../../../_route"
import { platformUsage } from "../../../../../../lib/foulad/native-ai/admin"
import { includeTestParam } from "../../../../../../lib/foulad/production-metrics"

/**
 * GET /sedra/app/admin/native-ai/usage?period=YYYY-MM[&include_test=1] — ledger totals by business, specialist, assignment
 * and model. Breakdowns are production only by default (QA under `qa`); budget totals always include QA spend.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const p = String((req.query as any)?.period ?? "")
  return platformUsage(req.scope, /^\d{4}-\d{2}$/.test(p) ? p : undefined, { includeTest: includeTestParam((req.query as any)?.include_test) })
})
