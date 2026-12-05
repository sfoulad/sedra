import "../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../_route"
import { invoke } from "../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../lib/foulad/errors"

/**
 * GET  …/checkout-settings — the checkout sign-in policy (guest checkout is prohibited platform-wide: guest_checkout false and
 *      policy "sign_in_required" once customer authentication v2 is on) and the live customer sign-in methods (team members).
 * POST …/checkout-settings { guest_checkout?: false | null, idempotency_key? } — managers and owners. guest_checkout=true is
 *      refused (403, reason guest_checkout_prohibited, owner decision 2026-12-04); false is accepted for compatibility, null
 *      clears an old stored value, and omitting it changes nothing.
 * Thin wrappers over checkout.settings.get / .set (same rules, audit and errors).
 */
const run = async (req: any, ctx: any, capability: string, input: any, key?: string) => {
  const r: any = await invoke(req.scope, ctx.actor, { capability, tenant: req.params.tenant, input, idempotency_key: key }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.data
}
export const GET = appRoute({}, async (req, _b, ctx) => run(req, ctx, "checkout.settings.get", {}))
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) =>
  run(req, ctx, "checkout.settings.set", { guest_checkout: b?.guest_checkout }, typeof b?.idempotency_key === "string" ? b.idempotency_key : `checkout-settings-${Date.now()}-${Math.random().toString(36).slice(2)}`))
