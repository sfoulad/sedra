import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"

/** POST …/subscription/cancel (Idempotency-Key header) — owner only. Cancels at the end of the paid period; nothing is deleted. */
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => {
  const { key } = appWriteKey(req, b, "subscription-cancel")
  return runCap(req, ctx, "subscription.cancel", {}, { write: true, key })
})
