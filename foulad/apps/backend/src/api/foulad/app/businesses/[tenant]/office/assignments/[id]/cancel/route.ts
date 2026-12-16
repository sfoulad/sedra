import { appRoute } from "../../../../../../_route"
import { runCap } from "../../../../../../_cap"

/** POST /sedra/app/businesses/:tenant/office/assignments/:id/cancel { if_version?, reason? } — managers and owners. */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => runCap(req, ctx, "office.assignments.cancel", { id: req.params.id, ...(b ?? {}) }, { write: true }))
