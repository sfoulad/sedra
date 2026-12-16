import "../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../_route"
import { invoke } from "../../../../../../lib/foulad/pipeline"
import { FouladError } from "../../../../../../lib/foulad/errors"

/**
 * GET  …/profile — the central business profile (business.profile.get): every field with value, status
 *      (verified / unverified / lapsed / missing) and source. Team members.
 * POST …/profile { industry?, trading_name?, legal_name?, legal_entity_type?, cr_number?, cr_branch?,
 *      registered_address?, contact?, opening_hours?, logo?, favicon?, social?, idempotency_key?, dry_run? }
 *      (business.profile.update). Public identity: managers and owners; legal identity and industry: owners.
 *      The earlier body { industry } and its `industry` response field are unchanged.
 * Thin wrappers over the capabilities (same rules, audit and errors).
 */
const run = async (req: any, ctx: any, capability: string, input: any, opts: { key?: string; dry_run?: boolean } = {}) => {
  const r: any = await invoke(req.scope, ctx.actor, { capability, tenant: req.params.tenant, input, idempotency_key: opts.key, dry_run: opts.dry_run }, { channel: "app" })
  if (!r.ok) throw new FouladError(r.error.code, r.error.message, r.error.details, r.error.user_message)
  return r.status === "dry_run" ? r.data : { tenant_id: r.tenant_id, ...r.data }
}
export const GET = appRoute({}, async (req, _b, ctx) => run(req, ctx, "business.profile.get", {}))
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { idempotency_key, dry_run, ...input } = b ?? {}
  return run(req, ctx, "business.profile.update", input, {
    key: typeof idempotency_key === "string" ? idempotency_key : `business-profile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    dry_run: dry_run === true,
  })
})
