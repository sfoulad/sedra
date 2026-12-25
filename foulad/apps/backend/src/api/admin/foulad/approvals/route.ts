import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../lib/foulad/http"
import { AGENT_GOVERNANCE_MODULE } from "../../../../modules/agent-governance"
import { approvalFeed } from "../../../../lib/foulad/qa-visibility"
import { decisionBlocks } from "../../../../lib/foulad/approval-decision-audit"
import { adminActor } from "../_helpers"

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    const status = (req.query.status as string) || "pending"
    const feed = await approvalFeed(req.scope, actor, { status, limit: 100, offset: 0, platformWide: true })
    const found = feed.ids.length ? await (req.scope as any).resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: feed.ids }, { take: feed.ids.length }) : []
    const byId = new Map(found.map((r: any) => [r.id, r]))
    const rows = feed.ids.map((id) => byId.get(id)).filter(Boolean)
    const decisions = await decisionBlocks(req.scope, rows as any[], "platform")
    res.json({ approvals: (rows as any[]).map((r) => ({ ...r, decision: decisions.get(r.id) })) })
  } catch (e) {
    sendError(res, e)
  }
}
