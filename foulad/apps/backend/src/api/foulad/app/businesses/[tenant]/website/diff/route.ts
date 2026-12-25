import "../../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../../_route"
import { invoke } from "../../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/** GET …/website/diff — draft vs published (website.diff). Optional query: against_version, include_config=true, if_revision. */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const { against_version, include_config, if_revision } = req.query as Record<string, unknown>
  const input = { ...(against_version !== undefined ? { against_version: Number(against_version) } : {}), ...(include_config !== undefined ? { include_config: include_config === "true" } : {}), ...(typeof if_revision === "string" ? { if_revision } : {}) }
  const r: any = await invoke(req.scope, ctx!.actor, { capability: "website.diff", tenant: req.params.tenant, input }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.data
})
