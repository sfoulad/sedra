import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/invoices?status&kind&from_date&to_date&limit&cursor — sales invoices and credit
 * notes from the business's ERP ledger (Beta; managers and owners). Thin wrapper over finance.invoices.list. A business
 * without an active ledger gets 200 { available: false, reason: "erp_not_active" }.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.invoices.list", {
    status: s(q.status), kind: s(q.kind), from_date: s(q.from_date), to_date: s(q.to_date),
    limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: s(q.cursor),
  })
})
