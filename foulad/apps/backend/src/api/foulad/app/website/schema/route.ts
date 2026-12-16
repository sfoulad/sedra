import "../../../../../lib/foulad/capabilities"
import { appRoute } from "../../_route"
import { invoke } from "../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../lib/foulad/errors"

/** GET /sedra/app/website/schema?part=all|config|sections|themes — the website configuration schema (website.schema). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const r: any = await invoke(req.scope, ctx!.actor, { capability: "website.schema", input: { part: (req.query as any).part ?? "all" } }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.data
})
