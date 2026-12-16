import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** POST …/helpdesk/conversations/{id}/escalate {reason} — bring Sedra support into a customer conversation (support.manage; Idempotency-Key). */
export const POST = appRoute({ limit: 30 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-escalate")
  return runCap(req, ctx, "support.conversations.escalate", { ...input, conversation_id: req.params.id }, { write: true, key })
})
