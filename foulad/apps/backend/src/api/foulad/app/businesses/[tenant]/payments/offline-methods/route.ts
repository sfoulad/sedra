import "../../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../../_route"
import { invoke } from "../../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * GET  …/payments/offline-methods — the business's offline payment methods (team members).
 * POST …/payments/offline-methods { methods: { bank_transfer: { enabled, bank: {...} }, … }, idempotency_key? } — owners.
 * Thin wrappers over payments.offline_methods.get / .set (same rules, audit and errors).
 */
const run = async (req: any, ctx: any, capability: string, input: any, key?: string) => {
  const r: any = await invoke(req.scope, ctx.actor, { capability, tenant: req.params.tenant, input, idempotency_key: key }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.data
}
export const GET = appRoute({}, async (req, _b, ctx) => run(req, ctx, "payments.offline_methods.get", {}))
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) =>
  run(req, ctx, "payments.offline_methods.set", { methods: b?.methods ?? {} }, typeof b?.idempotency_key === "string" ? b.idempotency_key : `offline-methods-${Date.now()}-${Math.random().toString(36).slice(2)}`))
