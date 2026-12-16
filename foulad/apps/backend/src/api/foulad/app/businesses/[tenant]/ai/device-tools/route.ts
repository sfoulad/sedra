import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/** GET …/ai/device-tools — read-only tools for the on-device model, for this person (ai.device_tools.list). */
export const GET = appRoute({}, async (req, _b, ctx) => runCap(req, ctx, "ai.device_tools.list", {}))
