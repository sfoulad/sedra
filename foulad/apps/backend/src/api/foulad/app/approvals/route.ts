import { appRoute } from "../_route"
import { AGENT_GOVERNANCE_MODULE } from "../../../../modules/agent-governance"
import { hasRole } from "../../../../lib/foulad/authz"
import { approvalPresentation } from "../../../../lib/foulad/approval-kinds"
import { resolveTenant } from "../../../../lib/foulad/pipeline"
import { limitOf, nextOffsetCursor, offsetFrom } from "../../../../lib/foulad/paging"
import { revisionView } from "../../../../lib/foulad/approval-revisions"
import { approvalFeed } from "../../../../lib/foulad/qa-visibility"
import { audienceFor, decisionBlocks, rapidDecisionFlags } from "../../../../lib/foulad/approval-decision-audit"
import { inboxContext } from "../../../../lib/foulad/notification-scope"

/**
 * GET /foulad/app/approvals?status=pending&tenant=<id|handle>&limit=&cursor= — approvals I can decide (managers/owners;
 * vendors see their own), newest first. Test-business approvals are shown to QA sessions only: a platform
 * administrator or a real owner never sees them (qa-visibility.ts). Additive fields: count (total matching),
 * next_cursor, by_business (pending count per business, for a business filter; ignores status and tenant).
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const a = ctx!.actor
  const q = req.query as Record<string, string | undefined>
  const status = q.status || "pending"
  const limit = limitOf(q, 100)
  const offset = offsetFrom(q)
  let requested: string | undefined
  if (q.tenant) {
    const t = await resolveTenant(req.scope as any, String(q.tenant).slice(0, 100))
    // An unknown business reads as an empty list, never a probe of what exists.
    if (!t) return { approvals: [], count: 0, next_cursor: null, by_business: [] }
    requested = t.id
  }
  // P0 2026-12-05: membership decides which businesses; the ACTIVE business (tenant, or the only membership) decides
  // which approvals are listed. Several memberships and no tenant: empty, business_context_required (fail closed).
  const active = inboxContext(a, requested)
  if (active.kind !== "business") {
    const feed0 = await approvalFeed(req.scope, a, { status, limit: 1, offset: 0 })
    return { approvals: [], count: 0, next_cursor: null, by_business: feed0.by_business, business_context: null, ...(active.kind === "none" && active.reason === "business_context_required" ? { business_context_required: true } : {}) }
  }
  const tenantId = active.tenantId
  const feed = await approvalFeed(req.scope, a, { status, tenantId, limit, offset })
  const found = feed.ids.length ? await (req.scope as any).resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: feed.ids }, { take: feed.ids.length }) : []
  const byId = new Map(found.map((r: any) => [r.id, r]))
  const rows = feed.ids.map((id) => byId.get(id)).filter(Boolean) as any[]
  // Who decided, when, in what capacity (approval-decision-audit.ts); owners also see the read-only rapid-decision review.
  const decisions = await decisionBlocks(req.scope, rows, audienceFor(a, tenantId))
  const rapid = hasRole(a, tenantId, "owner") ? rapidDecisionFlags(rows) : null
  return {
    approvals: rows.map((r: any) => ({
      id: r.id, tenant_id: r.tenant_id, vendor_id: r.vendor_id, capability: r.capability, status: r.status, preview: r.preview, reason: r.reason,
      requested_by: `${r.requested_by_type}:${r.requested_by_id}`, created_at: r.created_at, expires_at: r.expires_at, result: r.result,
      can_decide: r.status === "pending" && hasRole(a, r.tenant_id, "manager"),
      // Additive: what to show and where to open it. payment_proposal = an AI proposal; approving records it under your name.
      ...approvalPresentation(r), ...revisionView(r), requested_by_type: r.requested_by_type, requested_by_id: r.requested_by_id,
      decision: decisions.get(r.id), is_test: decisions.get(r.id)?.is_test ?? false, ...(rapid ? { rapid_decision: rapid.get(r.id) } : {}),
    })),
    count: feed.count,
    next_cursor: nextOffsetCursor(offset, rows.length, feed.count),
    // A named business: its own figure only (owner P0 2026-12-05); the per-business list only on the account-level call.
    by_business: q.tenant ? feed.by_business.filter((x) => x.tenant_id === tenantId) : feed.by_business,
    business_context: tenantId,
  }
})
