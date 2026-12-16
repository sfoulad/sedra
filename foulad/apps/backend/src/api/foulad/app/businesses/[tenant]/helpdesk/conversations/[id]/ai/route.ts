import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** POST …/helpdesk/conversations/{id}/ai {state: paused | active} — pause or resume Maryam on this conversation (support.reply). */
export const POST = appRoute({ limit: 60 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-ai")
  return runCap(req, ctx, "support.ai.set", { ...input, conversation_id: req.params.id }, { write: true, key })
})
