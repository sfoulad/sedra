import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/accounting/setup/settings { fiscal_year_start?, books_start_date? } sets the financial year start (MM-DD)
 * and the books start date (YYYY-MM-DD). Idempotency-Key required. 409 accounting_setup_locked once accounting facts exist,
 * 409 accounting_setup_writes_disabled while the platform has not enabled setup writes. AI proposes, a person approves.
 * Over accounting.setup_configure. Contract: docs/contracts/accounting-setup-readiness.md. Beta.
 */
export const POST = appRoute({ limit: 20 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "accounting-setup")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "accounting.setup_configure", input, { write: true, ...(key ? { key } : {}) })
})
