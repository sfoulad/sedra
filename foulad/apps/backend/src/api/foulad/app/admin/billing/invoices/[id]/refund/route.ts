import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { FouladError } from "../../../../../../../../lib/foulad/errors"
import { requestRefund } from "../../../../../../../../lib/foulad/subscriptions/refunds"

const Body = z.object({
  amount: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/).optional(),
  reason: z.string().trim().min(3).max(300),
  end_subscription: z.boolean(),
  charge_id: z.string().regex(/^chg_[A-Za-z0-9_]{1,80}$/).optional(),
}).strict()

/**
 * POST /sedra/app/admin/billing/invoices/:id/refund { amount?, reason, end_subscription, charge_id? } (Idempotency-Key header required) —
 * refunds a paid Sedra subscription invoice through Tap (sandbox only; the live path is refused by the charging guard).
 * Platform administrators only, audited. Without `amount` the rest of the invoice is refunded. It can never exceed the paid
 * amount less earlier refunds (409 refund_exceeds_paid). Writes a credit note and a reversing ledger entry when Tap confirms; a
 * full refund of the latest paid period always ends it (fall back to Start), a partial one follows `end_subscription`. No data
 * is deleted. With `charge_id` it returns an OVERPAYMENT instead (a captured duplicate or void-invoice charge of this invoice): the whole
 * charge, a net-zero ledger overpayment receipt and reversal, NO credit note, the invoice unchanged. Contract: docs/contracts/subscriptions.md "Refunds and credit notes".
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: Body }, async (req, b, ctx) => {
  const h = req.headers["idempotency-key"]
  const key = typeof h === "string" ? h.trim() : ""
  if (!key) throw new FouladError("idempotency_key_required", "An Idempotency-Key header is required", { reason: "idempotency_key_required" })
  const r = await requestRefund(req.scope, req.params.id, b, { key, actor: `${ctx!.actor.type}:${ctx!.actor.id}` })
  await audit(req.scope, ctx!.actor, r.refund.tenant_id, "admin.billing.invoice.refund", "sensitive", { id: req.params.id, amount: b.amount ?? "rest", end_subscription: b.end_subscription, ...(b.charge_id ? { charge_id: b.charge_id } : {}) }, { refund_id: r.refund.id, status: r.refund.status, replayed: r.replayed })
  return r
})
