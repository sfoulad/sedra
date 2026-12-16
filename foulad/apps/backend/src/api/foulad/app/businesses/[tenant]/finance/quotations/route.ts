import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"

/**
 * GET  /sedra/app/businesses/{tenant}/finance/quotations?status&customer_id&limit&cursor — quotations from the business's ERP
 *      (Beta; managers and owners). 200 with { available: false, reason: "erp_not_active" | "erp_capability_missing", items: [] }
 *      where ERP is not active or does not support quotations yet. Over finance.quotations.list.
 * POST /sedra/app/businesses/{tenant}/finance/quotations { customer_id | customer_name, valid_until, date?, notes?,
 *      lines: [{ variant_id | description, qty, price, tax_class? }] } — creates a draft; ERP numbers it and computes the totals
 *      (never sent by the client). 409 erp_not_active | erp_capability_missing. Send an Idempotency-Key header (or body
 *      idempotency_key) and reuse it on retry. Over finance.quotations.save.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.quotations.list", { status: s(q.status), customer_id: s(q.customer_id), limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: s(q.cursor) })
})

export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "quotation-save")
  const { id: _ignored, ...rest } = input ?? {}
  return runCap(req, ctx, "finance.quotations.save", rest, { write: true, ...(key ? { key } : {}) })
})
