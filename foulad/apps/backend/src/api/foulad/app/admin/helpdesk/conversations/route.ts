import { appRoute } from "../../../_route"
import { createConversation, listConversations, sedraViewer } from "../../../../../../lib/foulad/helpdesk"

/** GET /sedra/app/admin/helpdesk/conversations?status=&assigned=me|unassigned|<admin id>&tenant_id=&escalated=1&unread=1&updated_since=&cursor=&limit= — Sedra administration's support queue. */
export const GET = appRoute({ superAdmin: true }, async (req: any, _b, ctx) => {
  const q = req.query ?? {}
  return listConversations(req.scope, sedraViewer(ctx!.actor), {
    status: q.status, assigned: q.assigned, tenant_id: q.tenant_id, escalated: q.escalated === "1" || q.escalated === "true",
    unread: q.unread === "1" || q.unread === "true", updated_since: q.updated_since, cursor: q.cursor, limit: q.limit === undefined ? undefined : Number(q.limit),
  })
})

/** POST /sedra/app/admin/helpdesk/conversations {tenant_id, subject, category, priority?, text, attachment_ids?} — Sedra writes to a business (Idempotency-Key). */
export const POST = appRoute({ superAdmin: true, limit: 30 }, async (req: any, b: any, ctx) => {
  const key = typeof req.headers?.["idempotency-key"] === "string" ? req.headers["idempotency-key"].slice(0, 100) : typeof b?.idempotency_key === "string" ? b.idempotency_key.slice(0, 100) : null
  return createConversation(req.scope, sedraViewer(ctx!.actor), { ...b, idempotency_key: key })
})
