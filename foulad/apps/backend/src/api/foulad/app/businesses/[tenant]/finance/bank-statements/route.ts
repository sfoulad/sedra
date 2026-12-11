import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/bank-statements { bank_account_code, lines[1..500] } imports statement lines (unreconciled). Idempotency-Key required; 409 erp_not_active; 422 for input accounting would refuse;
 * AI proposes, a person approves. Over finance.bank_statements.import. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "bank-statement")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.bank_statements.import", input, { write: true, ...(key ? { key } : {}) })
})
