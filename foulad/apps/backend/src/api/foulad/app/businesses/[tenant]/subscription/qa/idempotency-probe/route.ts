import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { resolveTenant } from "../../../../../../../../lib/foulad/pipeline"
import { assertQaClockAllowedIn, qaIdempotencyProbe } from "../../../../../../../../lib/foulad/subscriptions/qa-advance"

const Body = z.object({ refund_id: z.string().min(3).max(80).optional() }).strict()

/**
 * POST …/subscription/qa/idempotency-probe { refund_id? } — QA ONLY, same guard as qa/advance (QA test business, sandbox, QA owner or
 * platform admin). Sends the same Tap sandbox request twice with the same `reference.idempotent` and reports whether Tap returned the same
 * charge and (with a succeeded admin refund id) the same refund. Evidence for the acceptance run; not a capability. Contract: docs/contracts/subscriptions.md.
 */
export const POST = appRoute({ limit: 20, body: Body }, async (req, b, ctx) => {
  const t = await resolveTenant(req.scope, req.params.tenant)
  assertQaClockAllowedIn(ctx!.actor, t)
  const out = await qaIdempotencyProbe(req.scope, ctx!.actor, t, b)
  await audit(req.scope, ctx!.actor, t!.id, "subscription.qa.idempotency_probe", "write", b, { charge_same: (out.charge as any)?.same, refund_same: (out.refund as any)?.same })
  return out
})
