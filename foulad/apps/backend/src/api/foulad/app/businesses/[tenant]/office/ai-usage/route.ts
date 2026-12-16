import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/** GET /sedra/app/businesses/:tenant/office/ai-usage — { period, used, reserved, cap, remaining, unit, available, reason } (managers). */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "office.ai_usage", {}))
