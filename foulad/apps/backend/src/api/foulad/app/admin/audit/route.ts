import { appRoute } from "../../_route"
import { FouladError } from "../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../lib/foulad/pipeline"
import { auditDecorations, auditIdsByTest } from "../../../../../lib/foulad/approval-decision-audit"
import { AGENT_GOVERNANCE_MODULE } from "../../../../../modules/agent-governance"

const STATUSES = ["success", "denied", "failed", "pending_approval", "dry_run", "replayed"]

/**
 * GET /sedra/app/admin/audit — platform-wide audit log in one call (super admin).
 * Query: status=problems|success|denied|failed|pending_approval|dry_run|replayed, tenant=<handle|id>,
 * capability, actor_type=api_client|user|device, channel, is_test=true|false (only QA/test rows, or only production rows; omitted: both, each row carries is_test), limit (1-100, default 50), cursor (from next_cursor).
 * Newest first. Inputs are already redacted when written.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const q = req.query as Record<string, string | undefined>
  const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100)
  const filters: Record<string, any> = {}
  if (q.status === "problems") filters.status = ["failed", "denied"]
  else if (q.status) {
    if (!STATUSES.includes(q.status)) throw new FouladError("invalid_input", "Unknown status")
    filters.status = q.status
  }
  if (q.tenant) {
    const t = await resolveTenant(req.scope, q.tenant)
    if (!t) throw new FouladError("not_found", "Business not found")
    filters.tenant_id = t.id
  }
  if (q.capability) filters.capability = String(q.capability).slice(0, 80)
  if (q.actor_type) filters.actor_type = String(q.actor_type).slice(0, 20)
  if (q.channel) filters.channel = String(q.channel).slice(0, 20)
  if (q.cursor) {
    const before = new Date(Buffer.from(String(q.cursor), "base64url").toString())
    if (isNaN(before.getTime())) throw new FouladError("invalid_input", "Invalid cursor")
    filters.created_at = { $lt: before }
  }
  const gov = (req.scope as any).resolve(AGENT_GOVERNANCE_MODULE)
  if (q.is_test !== undefined && q.is_test !== "true" && q.is_test !== "false") throw new FouladError("invalid_input", "is_test must be true or false")
  let rows: any[]
  if (q.is_test === undefined) rows = await gov.listAuditLogs(filters, { take: limit + 1, order: { created_at: "DESC" } })
  else {
    const status = Array.isArray(filters.status) ? filters.status : filters.status ? [filters.status] : undefined
    const ids = await auditIdsByTest(req.scope, { isTest: q.is_test === "true", tenantId: filters.tenant_id, status, capability: filters.capability, actorType: filters.actor_type, channel: filters.channel, before: filters.created_at?.$lt, limit: limit + 1 })
    rows = ids.length ? (await gov.listAuditLogs({ id: ids }, { take: ids.length })).sort((x: any, y: any) => ids.indexOf(x.id) - ids.indexOf(y.id)) : []
  }
  // Platform staff view: the decision block names the decision-maker by label and id only (no email, phone, IP or device).
  const extra = await auditDecorations(req.scope, rows, "platform")
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    entries: page.map((a: any, i: number) => ({
      id: a.id, at: a.created_at, actor_type: a.actor_type, actor_id: a.actor_id, tenant_id: a.tenant_id,
      capability: a.capability, action_class: a.action_class, status: a.status, channel: a.channel,
      error: a.error, duration_ms: a.duration_ms, request_id: a.request_id,
      approval_id: a.result_summary?.approval_id ?? null, ...extra[i],
    })),
    next_cursor: rows.length > limit && last ? Buffer.from(new Date(last.created_at).toISOString()).toString("base64url") : null,
  }
})
