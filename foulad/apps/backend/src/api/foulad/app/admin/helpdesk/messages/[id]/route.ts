import { appRoute } from "../../../../_route"
import { editMessage, helpdeskKey, idempotent, sedraViewer } from "../../../../../../../lib/foulad/helpdesk"

/** POST /sedra/app/admin/helpdesk/messages/{id} {text} | {delete: true} — within 15 minutes, own messages only. */
export const POST = appRoute({ superAdmin: true, limit: 60 }, async (req: any, b: any, ctx) => {
  const { idempotency_key: _k, ...input } = b ?? {}
  return idempotent(req.scope, ctx!.actor, helpdeskKey(req, b), "messages.update", { id: req.params.id, input }, () => editMessage(req.scope, sedraViewer(ctx!.actor), req.params.id, input))
})
