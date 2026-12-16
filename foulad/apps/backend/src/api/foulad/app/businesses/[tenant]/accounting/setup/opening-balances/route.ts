import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * GET  /sedra/app/businesses/{tenant}/accounting/setup/opening-balances lists the captured opening balances with a summary.
 * POST the same path { as_of, lines: [{ kind, reference, amount, side?, order_id? }], send_receivables? } captures one balanced set
 * (amounts are decimal strings with 3 decimals). Idempotency-Key required; 422 opening_balances_unbalanced, 409 opening_balance_conflict.
 * AI proposes, a person approves. Over accounting.opening_balances.list and .capture. Contract: docs/contracts/accounting-setup-readiness.md. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "accounting.opening_balances.list", {}))
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "opening-balances")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "accounting.opening_balances.capture", input, { write: true, ...(key ? { key } : {}) })
})
