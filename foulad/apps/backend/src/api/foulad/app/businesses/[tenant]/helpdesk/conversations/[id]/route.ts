import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"

/** GET …/helpdesk/conversations/{id}?messages_cursor=&messages_limit= — one conversation with history and messages. */
export const GET = appRoute({}, async (req: any, _b, ctx) => {
  const q = req.query ?? {}
  const n = q.messages_limit === undefined ? undefined : Number(q.messages_limit)
  return runCap(req, ctx, "support.conversations.get", { conversation_id: req.params.id, ...(typeof q.messages_cursor === "string" && q.messages_cursor ? { messages_cursor: q.messages_cursor } : {}), ...(n !== undefined && Number.isFinite(n) ? { messages_limit: Math.min(Math.max(Math.trunc(n), 1), 100) } : {}) })
})

/** POST …/helpdesk/conversations/{id} {status?, priority?, category?, assignee?, if_updated_at?} (Idempotency-Key). */
export const POST = appRoute({ limit: 60 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-update")
  return runCap(req, ctx, "support.conversations.update", { ...input, conversation_id: req.params.id }, { write: true, key })
})
