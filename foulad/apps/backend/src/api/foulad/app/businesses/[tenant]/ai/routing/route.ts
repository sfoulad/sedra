import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/** GET …/ai/routing?task&locale&device_model&cloud_requested&trigger — which AI path applies (ai.routing_policy). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const q = req.query as any
  const input: any = { task: q.task, locale: q.locale }
  if (q.device_model !== undefined) input.device_model = q.device_model
  if (q.cloud_requested !== undefined) input.cloud_requested = q.cloud_requested === true || q.cloud_requested === "true"
  if (q.trigger !== undefined) input.trigger = q.trigger
  return runCap(req, ctx, "ai.routing_policy", input)
})
