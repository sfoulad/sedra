import { z } from "zod"
import { route } from "../../../../_lib"
import { customerViewer, helpdeskKey, idempotent, sendMessage } from "../../../../../../../lib/foulad/helpdesk"

const Body = z.object({ text: z.string().max(4000), attachment_ids: z.array(z.string().min(3).max(64)).max(5).optional(), idempotency_key: z.string().max(128).optional() }).strict()

/** POST /sedra/customer/helpdesk/conversations/{id}/messages {text, attachment_ids?} — reply (Idempotency-Key). */
export const POST = route({ limit: 60, body: Body, stepUp: { table: "foulad_helpdesk_conversation", param: "id" } }, async (req: any, b, id, tenant) => {
  const { idempotency_key: _k, ...input } = b
  const key = helpdeskKey(req, b)
  const v = customerViewer(id!, tenant)
  return idempotent(req.scope, v.actor, key, "customer.messages.send", { id: req.params.id, input }, () => sendMessage(req.scope, v, req.params.id, { ...input, idempotency_key: key }))
})
