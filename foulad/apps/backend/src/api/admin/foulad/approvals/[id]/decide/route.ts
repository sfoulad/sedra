import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import "../../../../../../lib/foulad/capabilities"
import { sendError } from "../../../../../../lib/foulad/http"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { decideApproval } from "../../../../../../lib/foulad/pipeline"
import { adminActor } from "../../../_helpers"

/** POST /admin/foulad/approvals/:id/decide { decision: "approve" | "reject" } — human-only. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    const decision = (req.body as any)?.decision
    if (decision !== "approve" && decision !== "reject") throw new FouladError("invalid_input", "decision must be approve or reject")
    res.json(await decideApproval(req.scope, actor, req.params.id, decision, undefined, "web"))
  } catch (e) {
    sendError(res, e)
  }
}
