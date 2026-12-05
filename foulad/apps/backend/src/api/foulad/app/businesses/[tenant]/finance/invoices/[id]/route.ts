import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/** GET /sedra/app/businesses/{tenant}/finance/invoices/{id} — one invoice or credit note (Beta). Over finance.invoices.get. */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "finance.invoices.get", { id: req.params.id }))
