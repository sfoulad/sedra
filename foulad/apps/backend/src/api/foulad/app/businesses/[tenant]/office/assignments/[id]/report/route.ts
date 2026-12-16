import { appRoute } from "../../../../../../_route"
import { runCap } from "../../../../../../_cap"

/**
 * POST /sedra/app/businesses/:tenant/office/assignments/:id/report { event, progress?, note?, approval_id?, refs?,
 * if_version? } — a person reports real progress on their assignment (assistants use office_assignment_report).
 */
export const POST = appRoute({ limit: 60 }, async (req, b: any, ctx) => runCap(req, ctx, "office.assignment.report", { id: req.params.id, ...(b ?? {}) }, { write: true }))
