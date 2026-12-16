import { z } from "zod"
import "../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../_route"
import { decideApproval } from "../../../../../../lib/foulad/pipeline"

/** POST /foulad/app/approvals/:id/decide { decision } — human decision from the app. */
export const POST = appRoute({ body: z.object({ decision: z.enum(["approve", "reject"]), reason: z.string().max(500).optional() }) }, async (req, b, ctx) => decideApproval(req.scope, ctx!.actor, req.params.id, b.decision, b.reason))
