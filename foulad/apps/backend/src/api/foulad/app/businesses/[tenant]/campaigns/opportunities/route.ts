import { appRoute } from "../../../../_route"
import { invokeForApp } from "../../../../../../../lib/foulad/app-invoke"

/** GET …/campaigns/opportunities?status=open,converted&limit — the marketing specialist's proposals (members; default open). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const q: any = req.query ?? {}
  const input: any = {}
  if (typeof q.status === "string" && q.status) input.status = q.status.split(",").map((s: string) => s.trim()).filter(Boolean)
  if (q.limit !== undefined) input.limit = Number(q.limit)
  return invokeForApp(req, ctx!, "campaigns.opportunities.list", input)
})
