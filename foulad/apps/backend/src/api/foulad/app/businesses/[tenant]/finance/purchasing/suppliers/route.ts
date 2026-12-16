import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * GET /sedra/app/businesses/{tenant}/finance/purchasing/suppliers?q&limit — this business's suppliers (supplier_id = the
 *     party_id of the supplier statement), from its recorded supplier bills. Over finance.purchases.suppliers. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  return runCap(req, ctx, "finance.purchases.suppliers", {
    q: typeof q.q === "string" && q.q ? q.q : undefined,
    limit: q.limit !== undefined ? Number(q.limit) : undefined,
  })
})

/**
 * POST /sedra/app/businesses/{tenant}/finance/purchasing/suppliers { supplier_id, name_en, name_ar?, vat_number?, commercial_registration?,
 *      email?, phone?, billing_address? } — creates or replaces a supplier's details in the ledger (every save is a full replacement).
 *      Idempotency-Key required; 409 erp_not_active; 422 for input ERP would refuse; AI proposes, a person approves.
 *      Over finance.purchases.suppliers.upsert. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "supplier-upsert")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchases.suppliers.upsert", input, { write: true, ...(key ? { key } : {}) })
})
