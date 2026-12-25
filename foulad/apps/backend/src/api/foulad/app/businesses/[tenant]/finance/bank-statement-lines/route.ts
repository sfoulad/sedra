import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/bank-statement-lines?bank_account_code&state=open|partial|allocated&limit&cursor — the lines of the
 *     business's imported bank statements with allocated and remaining amounts (exact decimal strings). 200 with { available: false,
 *     reason: "erp_not_active", lines: [] } without an active ERP binding. Over finance.bank.statement_lines. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.bank.statement_lines", { bank_account_code: s(q.bank_account_code), state: s(q.state), limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: s(q.cursor) })
})
