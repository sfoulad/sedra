import { appRoute } from "../../../../../_route"
import { getConversation, helpdeskKey, idempotent, sedraViewer, sendMessage } from "../../../../../../../../lib/foulad/helpdesk"

/** GET /sedra/app/admin/helpdesk/conversations/{id}/messages?cursor=&limit= */
export const GET = appRoute({ superAdmin: true }, async (req: any, _b, ctx) => {
  const r = await getConversation(req.scope, sedraViewer(ctx!.actor), req.params.id, { cursor: req.query?.cursor, limit: req.query?.limit === undefined ? undefined : Number(req.query.limit) })
  return { messages: r.messages, next_cursor: r.next_cursor }
})

/** POST /sedra/app/admin/helpdesk/conversations/{id}/messages {text, visibility?: public | sedra_internal, attachment_ids?} (Idempotency-Key). */
export const POST = appRoute({ superAdmin: true, limit: 60 }, async (req: any, b: any, ctx) => {
  const key = helpdeskKey(req, b)
  const { idempotency_key: _k, ...input } = b ?? {}
  return idempotent(req.scope, ctx!.actor, key, "messages.send", { id: req.params.id, input }, () => sendMessage(req.scope, sedraViewer(ctx!.actor), req.params.id, { ...input, idempotency_key: key }))
})
