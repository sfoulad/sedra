import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * POST /sedra/app/businesses/:tenant/office/assignments { specialist, instruction, title?, kind?, schedule?: { at | rrule,
 * timezone }, priority?, due_at? } — a manager or owner assigns work to a specialist, run by Sedra's own AI (only where
 * native AI is enabled: internal test businesses first). Errors: 403 native_ai_unavailable, 409 ai_budget_exhausted,
 * 409 plan_limit_reached. Send an Idempotency-Key header to make retries safe.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const key = req.headers["idempotency-key"]
  return runCap(req, ctx, "office.assignments.create", b ?? {}, { write: true, ...(typeof key === "string" && key ? { key: `office-assign-${key.slice(0, 100)}` } : {}) })
})
