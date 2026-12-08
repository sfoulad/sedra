import { z } from "zod"
import { route } from "../../../../_lib"
import { customerViewer, escalateConversation, helpdeskKey, idempotent } from "../../../../../../../lib/foulad/helpdesk"

const Body = z.object({ reason: z.string().max(300), idempotency_key: z.string().max(128).optional() }).strict()

/** POST /sedra/customer/helpdesk/conversations/{id}/escalate {reason} — ask Sedra support to join, 48 hours after my last message without a reply. */
export const POST = route({ limit: 10, body: Body, stepUp: { table: "foulad_helpdesk_conversation", param: "id" } }, async (req: any, b, id, tenant) => {
  const v = customerViewer(id!, tenant)
  return idempotent(req.scope, v.actor, helpdeskKey(req, b), "customer.conversations.escalate", { id: req.params.id, reason: b.reason }, () => escalateConversation(req.scope, v, req.params.id, { reason: b.reason }))
})
