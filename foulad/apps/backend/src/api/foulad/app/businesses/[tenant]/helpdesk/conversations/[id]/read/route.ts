import { appRoute } from "../../../../../../_route"
import { businessViewer, markRead } from "../../../../../../../../../lib/foulad/helpdesk"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"

/** POST …/conversations/{id}/read — marks the conversation (and its inbox notifications) read for me. Per-person state. */
export const POST = appRoute({}, async (req: any, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  return markRead(req.scope, await businessViewer(req.scope, ctx!.actor, t.id), req.params.id)
})
