import { appRoute } from "../../../../../_route"
import { deescalateConversation, helpdeskKey, idempotent, sedraViewer } from "../../../../../../../../lib/foulad/helpdesk"

/** POST /sedra/app/admin/helpdesk/conversations/{id}/deescalate {reason} — hand a customer conversation back to the business (Idempotency-Key). */
export const POST = appRoute({ superAdmin: true, limit: 30 }, async (req: any, b: any, ctx) => {
  const { idempotency_key: _k, ...input } = b ?? {}
  return idempotent(req.scope, ctx!.actor, helpdeskKey(req, b), "conversations.deescalate", { id: req.params.id, input }, () => deescalateConversation(req.scope, sedraViewer(ctx!.actor), req.params.id, input))
})
