import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** GET …/conversations/{id}/messages?cursor=&limit= — messages newest first. */
export const GET = appRoute({}, async (req: any, _b, ctx) => {
  const q = req.query ?? {}
  const n = q.limit === undefined ? undefined : Number(q.limit)
  const r: any = await runCap(req, ctx, "support.conversations.get", { conversation_id: req.params.id, ...(typeof q.cursor === "string" && q.cursor ? { messages_cursor: q.cursor } : {}), ...(n !== undefined && Number.isFinite(n) ? { messages_limit: Math.min(Math.max(Math.trunc(n), 1), 100) } : {}) })
  return { messages: r.messages, next_cursor: r.next_cursor }
})

/** POST …/conversations/{id}/messages {text, visibility?, attachment_ids?} — send (Idempotency-Key required). */
export const POST = appRoute({ limit: 60 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-send")
  return runCap(req, ctx, "support.messages.send", { ...input, conversation_id: req.params.id }, { write: true, key })
})
