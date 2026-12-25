import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/** GET …/website/compare (website.compare; members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const q = (req as any).query ?? {}
  const input = Object.fromEntries(Object.entries(q).filter(([, v]) => typeof v === "string"))
  return runCap(req, ctx, "website.compare", input)
})
