import { TENANT_MODULE } from "../../modules/tenant"
import type { Actor } from "./authz"

/**
 * Tenant isolation for notifications (P0, 2026-12-05). One place decides who may RECEIVE a notification and who may
 * SEE it afterwards; every sender (push.ts notifyUsers) and every inbox read (list, counts, summary, mark, archive)
 * goes through it. docs/security-standards.md "Tenant authorization".
 *
 * - A business's notification goes only to people holding an active membership in that business. Platform
 *   administrators are NOT recipients of merchant business events because of their platform role.
 * - Platform notifications (PLATFORM_AUDIENCE_TYPES) go to platform administrators only, and are visible to them only
 *   outside Merchant View.
 * - Account-level notifications (no business) belong to the person.
 * - Visibility is evaluated on every read against the CURRENT memberships (loaded per request), so a revoked
 *   membership hides that business's notifications at once, including ones delivered earlier.
 */
type C = any

/** Notifications addressed to the platform team (may name a business), never to its merchants. */
export const PLATFORM_AUDIENCE_TYPES = ["verification_review", "application", "platform_alert", "qa_monitoring", "helpdesk_admin"] as const
/** About the person themself (their sign-in, phone): always theirs, whatever business they were in. */
export const PERSONAL_TYPES = ["account_security", "application_decision"] as const

const isPlatformType = (t: string) => (PLATFORM_AUDIENCE_TYPES as readonly string[]).includes(t)
const isPersonalType = (t: string) => (PERSONAL_TYPES as readonly string[]).includes(t)

/**
 * The recipients among `userIds` who may receive a notification of `type` about `tenantId`. Fails closed: when the
 * membership lookup fails, nobody receives a business notification.
 */
export async function authorizedRecipients(c: C, tenantId: string | null | undefined, userIds: string[], type: string): Promise<string[]> {
  const ids = [...new Set(userIds)].filter(Boolean)
  if (!ids.length) return []
  const tenants = c.resolve(TENANT_MODULE)
  if (isPlatformType(type)) {
    const admins = await tenants.listPlatformAdmins({ user_id: ids }, { take: ids.length })
    const set = new Set<string>(admins.map((a: any) => a.user_id))
    return ids.filter((id) => set.has(id))
  }
  if (!tenantId || isPersonalType(type)) return ids
  const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user", actor_id: ids }, { take: ids.length * 10 + 50 })
  const set = new Set<string>(members.map((m: any) => m.actor_id))
  return ids.filter((id) => set.has(id))
}

/** The businesses whose notifications this actor may see now: current memberships only (vendor seats included). */
export function visibleTenantIds(actor: Actor): string[] {
  return Object.keys(actor.memberships ?? {})
}

/**
 * SQL predicate (no alias; columns tenant_id and type of foulad_app_notification) for the rows this actor may see,
 * with its bindings. Always combined with `user_id = <the caller>`.
 */
export function inboxVisibilitySql(actor: Actor): { sql: string; bindings: any[] } {
  const ids = visibleTenantIds(actor)
  const parts = ["tenant_id is null", `type in (${PERSONAL_TYPES.map(() => "?").join(", ")})`]
  const bindings: any[] = [...PERSONAL_TYPES]
  if (ids.length) (parts.push(`tenant_id in (${ids.map(() => "?").join(", ")})`), bindings.push(...ids))
  if (actor.context === "platform") return { sql: `(type in (${PLATFORM_AUDIENCE_TYPES.map(() => "?").join(", ")}))`, bindings: [...PLATFORM_AUDIENCE_TYPES] }
  // Platform notifications are never part of a merchant view, not even tenant-less ones.
  return { sql: `((${parts.join(" or ")}) and type not in (${PLATFORM_AUDIENCE_TYPES.map(() => "?").join(", ")}))`, bindings: [...bindings, ...PLATFORM_AUDIENCE_TYPES] }
}

/** The same rule as a module-service filter (for listAppNotifications / listAndCountAppNotifications). */
export function inboxVisibilityFilter(actor: Actor): Record<string, any> {
  const ids = visibleTenantIds(actor)
  const or: any[] = [{ tenant_id: null }, { type: [...PERSONAL_TYPES] }]
  if (ids.length) or.push({ tenant_id: ids })
  if (actor.context === "platform") return { type: [...PLATFORM_AUDIENCE_TYPES] }
  return { $and: [{ $or: or }, { type: { $nin: [...PLATFORM_AUDIENCE_TYPES] } }] }
}

/** Whether `tenantId` (a business id, "account" or null) is one this actor may read notifications of. */
export function mayReadTenantInbox(actor: Actor, tenantId: string | null | undefined): boolean {
  if (tenantId === undefined || tenantId === null || tenantId === "account") return true
  return visibleTenantIds(actor).includes(tenantId)
}

/**
 * The ACTIVE context of an inbox request (P0 2026-12-05). Membership decides which businesses a person may open; the
 * active business decides what is returned, so Foulad Store's inbox holds only Foulad Store's notifications even for
 * someone who owns several businesses.
 * - `requested` is the request's tenant_id: a business id, "account"/null (account-level rows), or undefined.
 * - A business the caller is not a member of, or no business when they belong to several, fails closed ("none").
 * - With exactly one membership and no tenant_id, that business is the context (unambiguous); with none, the account.
 * - The platform context (platform administration routes only) holds platform notifications only.
 */
export type InboxContext =
  | { kind: "business"; tenantId: string }
  | { kind: "account" }
  | { kind: "platform" }
  | { kind: "none"; reason: "business_context_required" | "not_a_member" }

export function inboxContext(actor: Actor, requested?: string | null): InboxContext {
  if (actor.context === "platform") return { kind: "platform" }
  if (requested === null || requested === "account") return { kind: "account" }
  const ids = visibleTenantIds(actor)
  if (typeof requested === "string" && requested) return ids.includes(requested) ? { kind: "business", tenantId: requested } : { kind: "none", reason: "not_a_member" }
  if (ids.length === 1) return { kind: "business", tenantId: ids[0] }
  if (!ids.length) return { kind: "account" }
  return { kind: "none", reason: "business_context_required" }
}

/** SQL for the rows of an inbox context, always ANDed with inboxVisibilitySql (membership) and user_id. */
export function inboxContextSql(ctx: InboxContext): { sql: string; bindings: any[] } {
  if (ctx.kind === "business") return { sql: "(tenant_id = ?)", bindings: [ctx.tenantId] }
  if (ctx.kind === "account") return { sql: "(tenant_id is null)", bindings: [] }
  if (ctx.kind === "platform") return { sql: `(type in (${PLATFORM_AUDIENCE_TYPES.map(() => "?").join(", ")}))`, bindings: [...PLATFORM_AUDIENCE_TYPES] }
  return { sql: "(false)", bindings: [] }
}

/** Membership visibility AND the active context, as one SQL predicate. */
export function scopedInboxSql(actor: Actor, ctx: InboxContext): { sql: string; bindings: any[] } {
  const v = inboxVisibilitySql(actor)
  const c = inboxContextSql(ctx)
  return { sql: `(${v.sql} and ${c.sql})`, bindings: [...v.bindings, ...c.bindings] }
}

/** The context as a module-service filter (for listAppNotifications / listAndCountAppNotifications). */
export function inboxContextFilter(ctx: InboxContext): Record<string, any> {
  if (ctx.kind === "business") return { tenant_id: ctx.tenantId }
  if (ctx.kind === "account") return { tenant_id: null }
  if (ctx.kind === "platform") return { type: [...PLATFORM_AUDIENCE_TYPES] }
  return { id: "ntf_no_context" }
}

/** What the response says about its context: the business id, "account", "platform" or null (none). */
export const contextLabel = (ctx: InboxContext) => (ctx.kind === "business" ? ctx.tenantId : ctx.kind === "none" ? null : ctx.kind)

/**
 * Mark and archive: explicit ids act on the caller's own rows in businesses they may access (membership); a filter
 * (all, tenant_id, specialist, before) acts within the active context only.
 */
export function inboxWriteScope(actor: Actor, b: { ids?: string[]; tenant_id?: string | null }) {
  if (b.ids?.length && b.tenant_id === undefined && actor.context !== "platform") return inboxVisibilitySql(actor)
  return scopedInboxSql(actor, inboxContext(actor, b.tenant_id))
}
