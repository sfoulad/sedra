import { contextLabel, inboxContext, inboxVisibilitySql, scopedInboxSql } from "../../../../../lib/foulad/notification-scope"
import { appRoute } from "../../_route"
import { FouladError } from "../../../../../lib/foulad/errors"
import { seesTestBusinesses } from "../../../../../lib/foulad/qa-visibility"
import { inboxSummary, summaryTenantOf } from "../../../../../lib/foulad/notification-inbox"

/** GET /sedra/app/notifications/summary?group_by=specialist|tenant&tenant_id= — my unread and requires_action counts per group. */
/** Shared with the platform inbox (/sedra/app/admin/inbox), which runs it in the platform context. */
export const handle = async (req: any, b: any, ctx: any) => {
  const g = String((req.query as any).group_by ?? "specialist")
  if (g !== "specialist" && g !== "tenant") throw new FouladError("invalid_input", "group_by must be specialist or tenant")
  const actor = ctx!.actor
  const tenantId = summaryTenantOf(req.query as any)
  // Per-business counts for the business switcher (group_by=tenant, no tenant_id): counts only, of the businesses the
  // caller is a member of. Everything else is limited to the active business context (notification-scope.ts).
  const switcher = g === "tenant" && tenantId === undefined && actor.context !== "platform"
  const active = inboxContext(actor, tenantId)
  const visible = switcher ? inboxVisibilitySql(actor) : scopedInboxSql(actor, active)
  const out = await inboxSummary(req.scope as any, actor.id, g, { hideTest: !(await seesTestBusinesses(req.scope, actor)), tenantId: switcher || active.kind === "platform" ? undefined : tenantId, visible })
  return { ...out, business_context: switcher ? null : contextLabel(active), ...(!switcher && active.kind === "none" ? { business_context_required: true } : {}) }
}

export const GET = appRoute({}, handle)
