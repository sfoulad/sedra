import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"

/** POST …/helpdesk/messages/{id} {text} | {delete: true} — edit or delete my own message within 15 minutes. */
export const POST = appRoute({ limit: 60 }, async (req: any, b, ctx) => {
  const { key, input } = appWriteKey(req, b, "support-edit")
  return runCap(req, ctx, "support.messages.update", { ...input, message_id: req.params.id }, { write: true, key })
})
