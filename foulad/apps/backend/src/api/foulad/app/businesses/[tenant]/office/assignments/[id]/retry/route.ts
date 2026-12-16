import { appRoute } from "../../../../../../_route"
import { runCap } from "../../../../../../_cap"

/** POST /sedra/app/businesses/:tenant/office/assignments/:id/retry { if_version?, note? } — a manager or owner retries failed, disconnected or stalled work (never automatic). */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => runCap(req, ctx, "office.assignments.retry", { id: req.params.id, ...(b ?? {}) }, { write: true }))
