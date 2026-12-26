import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/** GET …/website/draft/history (website.draft.history; members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const input = {}
  return runCap(req, ctx, "website.draft.history", input)
})
