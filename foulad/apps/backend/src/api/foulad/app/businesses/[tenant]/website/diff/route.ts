import "../../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../../_route"
import { invoke } from "../../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/** GET …/website/diff — draft vs published (website.diff). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const r: any = await invoke(req.scope, ctx!.actor, { capability: "website.diff", tenant: req.params.tenant, input: {} }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.data
})
