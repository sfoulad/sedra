import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"

/** Query string -> support.conversations.list input. */
export function listInput(q: Record<string, any>) {
  const n = q.limit === undefined ? undefined : Number(q.limit)
  return {
    ...(typeof q.status === "string" ? { status: q.status } : {}), ...(typeof q.assigned === "string" ? { assigned: q.assigned } : {}),
    ...(typeof q.kind === "string" ? { kind: q.kind } : {}), ...(typeof q.tag === "string" ? { tag: q.tag } : {}), ...(typeof q.ai_state === "string" ? { ai_state: q.ai_state } : {}),
    ...(q.escalated === "1" || q.escalated === "true" ? { escalated: true } : {}),
    ...(q.unread === "1" || q.unread === "true" ? { unread: true } : {}), ...(typeof q.updated_since === "string" ? { updated_since: q.updated_since } : {}),
    ...(typeof q.cursor === "string" && q.cursor ? { cursor: q.cursor } : {}), ...(n !== undefined && Number.isFinite(n) ? { limit: Math.min(Math.max(Math.trunc(n), 1), 100) } : {}),
  }
}

/** GET …/helpdesk/conversations?kind=&status=&assigned=&tag=&ai_state=&escalated=1&unread=1 — the business's Helpdesk conversations (docs/contracts/helpdesk.md). */
export const GET = appRoute({}, async (req: any, _b, ctx) => runCap(req, ctx, "support.conversations.list", listInput(req.query ?? {})))

/** POST …/helpdesk/conversations {kind?, order_id?, subject, category, priority?, text, attachment_ids?} — contact Sedra support, or write to an order's customer (Idempotency-Key). */
export const POST = appRoute({ limit: 30 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-create")
  return runCap(req, ctx, "support.conversations.create", input, { write: true, key })
})
