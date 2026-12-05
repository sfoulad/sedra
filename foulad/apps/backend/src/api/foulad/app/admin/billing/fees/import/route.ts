import { z } from "zod"
import { appRoute } from "../../../../_route"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { importProviderFees } from "../../../../../../../lib/foulad/billing"

const Body = z.object({
  fees: z.array(z.object({ charge_id: z.string().min(3).max(80), fee_amount: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/) }).strict()).min(1).max(500),
}).strict()

/**
 * POST /sedra/app/admin/billing/fees/import { fees: [{ charge_id, fee_amount }] } — Tap's ACTUAL processing fees from the
 * payout report or a manual import (platform admins, audited). Replaces the estimated fee of each paid subscription invoice
 * and ledger entry (fee_source becomes "provider"). Idempotent per charge id.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: Body }, async (req, b, ctx) => {
  const r = await importProviderFees(req.scope, b.fees)
  await audit(req.scope, ctx!.actor, null, "admin.billing.fees.import", "sensitive", { rows: b.fees.length }, { updated: r.updated })
  return r
})
