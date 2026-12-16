import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * GET /sedra/app/businesses/:tenant/office/feed?cursor&limit — the Living Office: specialists with their real work and
 * the lifecycle events after `cursor` (docs/living-office-contracts.md). Same data and rules as office.feed.
 */
export const GET = appRoute({ limit: 120 }, async (req, _b, ctx) => {
  const q: any = req.query ?? {}
  return runCap(req, ctx, "office.feed", { ...(q.cursor ? { cursor: String(q.cursor) } : {}), ...(q.limit ? { limit: Number(q.limit) } : {}) })
})
