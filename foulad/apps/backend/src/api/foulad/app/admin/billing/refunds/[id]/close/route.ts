import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { closeRefund } from "../../../../../../../../lib/foulad/subscriptions/refunds"

const Body = z.object({ outcome: z.enum(["succeeded", "failed"]), note: z.string().trim().min(3).max(200) }).strict()

/**
 * POST /sedra/app/admin/billing/refunds/:id/close { outcome, note } — a platform admin closes a refund that is stuck in review (pending
 * with a failure_reason) after checking it in Tap's portal. `succeeded` posts the books through the one settle path (credit note, ledger
 * reversal); `failed` releases the held amount. Audited, idempotent (the same outcome again is a replay, a different one is 409
 * refund_not_pending). Makes no call to Tap.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: Body }, async (req, b, ctx) => {
  const r = await closeRefund(req.scope, req.params.id, b, { actor: `${ctx!.actor.type}:${ctx!.actor.id}` })
  await audit(req.scope, ctx!.actor, r.refund.tenant_id, "admin.billing.refund.close", "sensitive", { id: req.params.id, outcome: b.outcome, note: b.note }, { status: r.refund.status, closed: r.closed })
  return r
})
