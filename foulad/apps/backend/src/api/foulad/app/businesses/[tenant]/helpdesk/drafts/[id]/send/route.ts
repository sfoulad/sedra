import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** POST …/helpdesk/drafts/{message id}/send {text?} — send a draft reply as my message (support.reply; Idempotency-Key). */
export const POST = appRoute({ limit: 60 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-draft-send")
  return runCap(req, ctx, "support.drafts.send", { ...input, message_id: req.params.id }, { write: true, key })
})
