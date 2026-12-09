import { appRoute } from "../../../../_route"
import { getConversation, helpdeskKey, idempotent, sedraViewer, updateConversation } from "../../../../../../../lib/foulad/helpdesk"

/** GET /sedra/app/admin/helpdesk/conversations/{id}?messages_cursor=&messages_limit= */
export const GET = appRoute({ superAdmin: true }, async (req: any, _b, ctx) =>
  getConversation(req.scope, sedraViewer(ctx!.actor), req.params.id, { cursor: req.query?.messages_cursor, limit: req.query?.messages_limit === undefined ? undefined : Number(req.query.messages_limit) }))

/** POST /sedra/app/admin/helpdesk/conversations/{id} {status?, priority?, category?, assignee?: "me" | null | {type: "person", id}, if_updated_at?} */
export const POST = appRoute({ superAdmin: true, limit: 60 }, async (req: any, b: any, ctx) => {
  const { idempotency_key: _k, ...input } = b ?? {}
  return idempotent(req.scope, ctx!.actor, helpdeskKey(req, b), "conversations.update", { id: req.params.id, input }, () => updateConversation(req.scope, sedraViewer(ctx!.actor), req.params.id, input))
})
