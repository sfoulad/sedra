import { z } from "zod"
import { appRoute } from "../../../_route"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { recordChargeback } from "../../../../../../lib/foulad/subscriptions/refunds"

const Body = z.object({ charge_id: z.string().regex(/^chg_[A-Za-z0-9_]{1,76}$/), outcome: z.enum(["lost", "won"]) }).strict()

/**
 * POST /sedra/app/admin/billing/chargebacks { charge_id, outcome } — a platform admin records a dispute outcome Tap reported in its payout
 * file (Dispute / Dispute_Release sheets) or dispute download. Tap sends no dispute webhook and has no dispute charge status.
 * `lost` reverses the charge once (credit note, ledger reversal, the paid period ends); `won` returns the funds (ledger adjustment, credit
 * note voided). Idempotent per charge, audited, no call to Tap.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: Body }, async (req, b, ctx) => {
  const r = await recordChargeback(req.scope, b.charge_id, b.outcome, { actor: `${ctx!.actor.type}:${ctx!.actor.id}` })
  await audit(req.scope, ctx!.actor, r.tenant_id, "admin.billing.chargeback.record", "sensitive", b, { result: (r as any).result })
  return r
})
