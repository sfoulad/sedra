import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/accounting/setup — where the business's accounting setup stands, for the Sedra app to show
 * (managers and owners). Over accounting.setup_status: state (not_eligible, waiting_for_details, setting_up, ready, failed,
 * suspended), reason, English and Arabic title and message, the details still missing with where to complete them, the date the
 * books begin and the count of pre-ledger facts skipped. Accounting is set up automatically; there is nothing to request.
 * Contract: docs/contracts/accounting-setup.md.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "accounting.setup_status", {}))
