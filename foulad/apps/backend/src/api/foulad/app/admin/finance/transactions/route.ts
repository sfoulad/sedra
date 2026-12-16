import { appRoute } from "../../../_route"
import { includeCanceledParam, parseFilters, salesTransactions } from "../../../../../../lib/foulad/reporting"

/** GET /sedra/app/admin/finance/transactions — the orders and reservations behind /finance/sales (same filters); limit (1-200), cursor, sort=created_at|-created_at|total|-total; include_canceled=true keeps canceled rows in unpaid filters. */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req) => salesTransactions(req.scope, await parseFilters(req.scope, req.query as any), { includeCanceled: includeCanceledParam((req.query as any).include_canceled) }))
