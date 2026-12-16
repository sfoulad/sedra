import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * GET …/website/themes?collection&industry&modules=all|any&favourites=true&cursor&limit — the Theme Store catalogue
 * (website.themes.list; members). Paged (limit at most 50, next_cursor).
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const q: any = req.query ?? {}
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "website.themes.list", {
    collection: str(q.collection), industry: str(q.industry), modules: q.modules === "all" || q.modules === "any" ? q.modules : undefined,
    favourites: q.favourites === "true" || q.favourites === "1" ? true : undefined, cursor: str(q.cursor), limit: q.limit ? Number(q.limit) : undefined,
  })
})
