import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** POST …/helpdesk/conversations/{id}/triage — ask Maryam to classify the conversation again and suggest a reply (support.reply). */
export const POST = appRoute({ limit: 20 }, async (req: any, b, ctx) => {
  const { key } = appWriteKey(req, b, "support-triage")
  return runCap(req, ctx, "support.conversations.triage", { conversation_id: req.params.id }, { write: true, key })
})
