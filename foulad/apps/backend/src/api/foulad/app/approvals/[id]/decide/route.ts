import { z } from "zod"
import "../../../../../../lib/foulad/capabilities"
import { appRoute } from "../../../_route"
import { decideApproval } from "../../../../../../lib/foulad/pipeline"

/** POST /foulad/app/approvals/:id/decide { decision, reason? } — human decision from the app. decision is approve, reject or request_changes (reason = the changes wanted, required; AI and integration proposals only). */
export const POST = appRoute({ body: z.object({ decision: z.enum(["approve", "reject", "request_changes"]), reason: z.string().max(1000).optional() }) }, async (req, b, ctx) => decideApproval(req.scope, ctx!.actor, req.params.id, b.decision, b.reason, "app"))
