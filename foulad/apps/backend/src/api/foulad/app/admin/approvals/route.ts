import { appRoute } from "../../_route"
import { FouladError } from "../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../lib/foulad/pipeline"
import { beforeFrom, limitOf, nextTimeCursor } from "../../../../../lib/foulad/paging"
import { AGENT_GOVERNANCE_MODULE } from "../../../../../modules/agent-governance"
import { decisionBlocks } from "../../../../../lib/foulad/approval-decision-audit"
import { approvalPage } from "../../../../../lib/foulad/production-metrics"

/**
 * GET /sedra/app/admin/approvals?status=pending|approved|rejected|expired|failed|executed&tenant=&limit=&cursor=
 * — platform-wide, newest first. QA requests (test business, QA/confined requester, flagged requester; see
 * production-metrics.ts) are never listed here, not even with include_test=1 (ignored): QA approvals are reachable
 * through QA sessions only (qa-visibility.ts). excluded_test_approvals says how many were left out.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const q = req.query as Record<string, string | undefined>
  const limit = limitOf(q)
  let tenantId: string | undefined
  if (q.tenant) {
    const t = await resolveTenant(req.scope, q.tenant)
    if (!t) throw new FouladError("not_found", "Business not found")
    tenantId = t.id
  }
  const page = await approvalPage(req.scope, { status: q.status ? String(q.status).slice(0, 20) : undefined, tenantId, before: beforeFrom(q), limit: limit + 1, includeTest: false })
  const gov = (req.scope as any).resolve(AGENT_GOVERNANCE_MODULE)
  const found = page.ids.length ? await gov.listApprovalRequests({ id: page.ids }, { take: page.ids.length }) : []
  const byId = new Map(found.map((r: any) => [r.id, r]))
  const rows = page.ids.map((id) => byId.get(id)).filter(Boolean) as any[]
  const shown = rows.slice(0, limit)
  const decisions = await decisionBlocks(req.scope, shown, "platform")
  return {
    approvals: shown.map((r: any) => ({
      id: r.id, tenant_id: r.tenant_id, vendor_id: r.vendor_id, capability: r.capability, status: r.status, reason: r.reason,
      requested_by: `${r.requested_by_type}:${r.requested_by_id}`, created_at: r.created_at, expires_at: r.expires_at, decided_at: r.decided_at ?? null,
      is_test: page.qaIds.has(r.id), decision: decisions.get(r.id),
    })),
    count: page.count,
    excluded_test_approvals: page.excluded,
    next_cursor: nextTimeCursor(rows, limit),
  }
})
