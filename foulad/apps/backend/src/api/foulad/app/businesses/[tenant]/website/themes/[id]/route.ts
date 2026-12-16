import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/** GET …/website/themes/:id?version — one Theme Store theme (website.themes.get; members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const v = (req.query as any)?.version
  return runCap(req, ctx, "website.themes.get", { theme_id: String(req.params.id), ...(v ? { version: Number(v) } : {}) })
})
