import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/opening-receivables { dry_run?, order_ids?, limit? } sends the opening receivables of orders
 * placed before the books started (what customers still owed then). dry_run lists what would be sent. Idempotency-Key required;
 * 409 erp_not_active or books_not_started; AI proposes, a person approves. Over finance.opening_receivables.import. Beta.
 */
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "opening-receivables")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.opening_receivables.import", input, { write: true, ...(key ? { key } : {}) })
})
