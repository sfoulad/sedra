import { z } from "zod"
import { route } from "../../_lib"
import { createConversation, customerViewer, helpdeskKey, idempotent, listConversations } from "../../../../../lib/foulad/helpdesk"

/** GET /sedra/customer/helpdesk/conversations?status=&cursor=&limit= — my conversations with stores (this store only when the request names one). */
export const GET = route({ stepUp: "history" }, async (req: any, _b, id, tenant) => {
  const q = req.query ?? {}
  return listConversations(req.scope, customerViewer(id!, tenant), { status: typeof q.status === "string" ? q.status : undefined, cursor: typeof q.cursor === "string" ? q.cursor : undefined, limit: q.limit === undefined ? undefined : Number(q.limit), updated_since: typeof q.updated_since === "string" ? q.updated_since : undefined, unread: q.unread === "1" || q.unread === "true" })
})

const Body = z.object({ subject: z.string().max(140), category: z.string().max(40), text: z.string().max(4000), order_id: z.string().min(3).max(64).optional(), attachment_ids: z.array(z.string().min(3).max(64)).max(5).optional(), idempotency_key: z.string().max(128).optional() }).strict()

/** POST /sedra/customer/helpdesk/conversations {subject, category, text, order_id?, attachment_ids?} — write to the store (in a store, or about my order; Idempotency-Key). */
export const POST = route({ limit: 20, body: Body, stepUp: (b: any) => (b?.order_id ? { table: "order", body: "order_id" } : "history") }, async (req: any, b, id, tenant) => {
  const { idempotency_key: _k, ...input } = b
  const key = helpdeskKey(req, b)
  const v = customerViewer(id!, tenant)
  return idempotent(req.scope, v.actor, key, "customer.conversations.create", { tenant, input }, () => createConversation(req.scope, v, { ...input, idempotency_key: key }))
})
