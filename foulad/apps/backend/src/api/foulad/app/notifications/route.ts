import { appRoute } from "../_route"
import { beforeFrom, limitOf, nextTimeCursor } from "../../../../lib/foulad/paging"
import { inboxItems, listFilters } from "../../../../lib/foulad/notification-inbox"
import { contextLabel, inboxContext, inboxContextFilter, inboxVisibilityFilter } from "../../../../lib/foulad/notification-scope"
import { seesTestBusinesses, testTenantIds } from "../../../../lib/foulad/qa-visibility"
import { APP_ACCESS_MODULE } from "../../../../modules/app-access"

/**
 * GET /sedra/app/notifications?unread=1&requires_action=1&tenant_id=&specialist=&limit=&cursor= — my notification
 * inbox, newest first. tenant_id=account and specialist=general select account-level and Sedra's own notifications.
 * Tenant isolation (notification-scope.ts): membership decides which businesses the caller may open; the ACTIVE
 * business decides what is returned. tenant_id selects it (a business id, or "account"); without it, the only
 * membership is the context, and someone with several gets an empty page with business_context_required (fail
 * closed). A business the caller is not a member of yields an empty page. Platform notifications are never in the
 * merchant inbox: they are at /sedra/app/admin/inbox (platform administration, audited).
 * unread_count follows the list's business and specialist selection (a business's badge counts that business only);
 * unread_count_all counts everything the caller may see.
 */
/** Shared with the platform inbox (/sedra/app/admin/inbox), which runs it in the platform context. */
export const handle = async (req: any, b: any, ctx: any) => {
  const actor = ctx!.actor
  const q = req.query as Record<string, string | undefined>
  const limit = limitOf(q, 30)
  const filters: any = listFilters(actor.id, q)
  const access = (req.scope as any).resolve(APP_ACCESS_MODULE)
  const hide = (await seesTestBusinesses(req.scope, actor)) ? [] : await testTenantIds(req.scope)
  // Every query below carries these conditions: the caller's own rows, visible businesses only, no hidden test rows.
  const guard: any[] = [inboxVisibilityFilter(actor), ...(hide.length ? [{ $or: [{ tenant_id: null }, { tenant_id: { $nin: hide } }] }] : [])]
  const count = async (extra: Record<string, any>) => (await access.listAndCountAppNotifications({ user_id: actor.id, read_at: null, ...extra, $and: guard }, { take: 1 }))[1] as number
  // unread_count_all: on the account-level call (no tenant_id) the caller's unread total over their own memberships
  // (a count, for the app icon); when a business is named it is that business's count, nothing about the others.
  const requested = "tenant_id" in filters ? filters.tenant_id : undefined
  let unreadAll = requested === undefined ? await count({}) : 0
  const active = inboxContext(actor, requested)
  const label = contextLabel(active)
  if (active.kind === "none" || (active.kind === "business" && hide.includes(active.tenantId))) {
    return { notifications: [], unread_count: 0, unread_count_all: unreadAll, next_cursor: null, business_context: label, ...(active.kind === "none" && active.reason === "business_context_required" ? { business_context_required: true } : {}) }
  }
  delete filters.tenant_id
  const where = { ...inboxContextFilter(active) }
  const before = beforeFrom(q)
  if (before) filters.created_at = { $lt: before }
  const rows = await access.listAppNotifications({ ...filters, ...where, $and: guard }, { take: limit + 1, order: { created_at: "DESC" } })
  // The badge counts the active context (and specialist, if selected); unread and requires_action do not narrow it.
  const unread = await count({ ...where, ...("specialist" in filters ? { specialist: filters.specialist } : {}) })
  if (requested !== undefined) unreadAll = "specialist" in filters ? await count(where) : unread
  return {
    notifications: await inboxItems(req.scope as any, rows.slice(0, limit)),
    unread_count: unread,
    unread_count_all: unreadAll,
    business_context: label,
    next_cursor: nextTimeCursor(rows, limit),
  }
}

export const GET = appRoute({}, handle)
