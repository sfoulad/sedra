import { appRoute } from "../../../../_route"
import { invokeForApp } from "../../../../../../../lib/foulad/app-invoke"

/** GET …/calendar/upcoming?from&to&country — upcoming commerce events (calendar.upcoming; members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const q: any = req.query ?? {}
  const input = Object.fromEntries(["from", "to", "country"].filter((k) => typeof q[k] === "string" && q[k]).map((k) => [k, k === "country" ? String(q[k]).toUpperCase() : String(q[k])]))
  return invokeForApp(req, ctx!, "calendar.upcoming", input)
})
