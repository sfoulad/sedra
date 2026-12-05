import { appRoute, } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"

/**
 * POST …/subscription/change { plan_code, cycle, provider?, payer?, return_url? } (Idempotency-Key header) — owner only. Starts a
 * trial or changes the package: a trial, a downgrade and a switch to Start apply as the plan says; a purchase returns a Tap
 * payment page (`change.instruction`), or is charged on the saved method for an upgrade. Contact-sales, unknown and non-public
 * packages are refused. With subscription charging off, a real-money path is refused with 403 subscription_charging_not_enabled
 * and nothing is charged. AI assistants propose it through the capability (approval).
 */
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "subscription-change")
  return runCap(req, ctx, "subscription.change", input, { write: true, key })
})
