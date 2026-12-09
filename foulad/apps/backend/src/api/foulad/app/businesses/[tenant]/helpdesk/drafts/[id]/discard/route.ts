import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** POST …/helpdesk/drafts/{message id}/discard — discard a draft reply (support.reply). */
export const POST = appRoute({ limit: 60 }, async (req: any, b, ctx) => {
  const { key } = appWriteKey(req, b, "support-draft-discard")
  return runCap(req, ctx, "support.drafts.discard", { message_id: req.params.id }, { write: true, key })
})
