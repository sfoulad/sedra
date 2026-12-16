import { route } from "../../../_lib"
import { customerViewer, getConversation } from "../../../../../../lib/foulad/helpdesk"

/** GET /sedra/customer/helpdesk/conversations/{id}?messages_cursor=&messages_limit= — one of my conversations with its public messages. */
export const GET = route({ stepUp: { table: "foulad_helpdesk_conversation", param: "id" } }, async (req: any, _b, id, tenant) =>
  getConversation(req.scope, customerViewer(id!, tenant), req.params.id, { cursor: req.query?.messages_cursor, limit: req.query?.messages_limit === undefined ? undefined : Number(req.query.messages_limit) }))
