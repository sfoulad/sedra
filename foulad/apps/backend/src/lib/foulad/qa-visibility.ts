import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import type { Actor } from "./authz"
import { isQaCredential } from "./qa-scope"
import { testTenantFlagSql } from "./production-metrics"

/**
 * QA visibility (owner decision, release blocker for the first real order): approvals and activity of TEST businesses
 * (settings.test_business = true: the authoritative flag, as in production-metrics.ts and qa-scope.ts; a qa- handle alone never hides a business) are shown only to QA actors. A platform
 * administrator, a real owner or a real credential never sees them in a list, a count, a notification or a brief;
 * a real business's approval is never hidden. Enforced here in Core, one rule for every surface.
 *
 * A QA actor is a person in a QA session (actor.qaSession), a developer sign-in (actor.devSession / testConfined: simulator and CI only, confined in production)
 * , or an API credential classified as a test credential (qa-scope.ts isQaCredential).
 * Fails closed: if a lookup fails the test business stays hidden.
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/** SQL: ids of the test businesses (a sub-select, never built from user input). */
export const TEST_TENANTS_SQL = `select t.id from foulad_tenant t where t.deleted_at is null and ${testTenantFlagSql("t")}`

/** True for the actors that may see test-business approvals and activity (dedicated QA tooling). */
export async function seesTestBusinesses(c: C, actor: (Actor & { qaCredential?: boolean }) | null | undefined): Promise<boolean> {
  if (!actor) return false
  if (actor.qaSession === true || actor.testConfined === true || actor.devSession === true) return true
  // Living Workforce specialists (server-side system actors, one business each) must read a test business's own approvals to
  // monitor them. They show nothing to anyone: what they tell people goes through notifyUsers, which for a test business
  // keeps only QA identities, and capabilities that expose their findings apply testActivityHiddenFrom to the caller.
  if (actor.type === "system" && typeof actor.id === "string" && actor.id.startsWith("sedra_workforce:")) return true
  if (actor.type === "api_client") {
    if (typeof actor.qaCredential === "boolean") return actor.qaCredential
    try {
      const [client] = await c.resolve(TENANT_MODULE).listApiClients({ id: actor.id }, { take: 1 })
      return isQaCredential(client)
    } catch {
      return false
    }
  }
  return false
}

/** Ids of every test business. */
export async function testTenantIds(c: C): Promise<string[]> {
  const { rows } = await pg(c).raw(TEST_TENANTS_SQL)
  return rows.map((r: any) => r.id as string)
}

/** True when the business is a test business. Fails closed (true) when the check itself fails. */
export async function isTestTenantId(c: C, tenantId: string): Promise<boolean> {
  try {
    const { rows } = await pg(c).raw(`${TEST_TENANTS_SQL} and t.id = ?`, [tenantId])
    return rows.length > 0
  } catch {
    return true
  }
}

/** The approvals (and activity) of this business must not be shown to this actor: a test business, actor not QA. */
export async function testActivityHiddenFrom(c: C, actor: Actor | null | undefined, tenantId: string | null | undefined): Promise<boolean> {
  if (!tenantId) return false
  if (await seesTestBusinesses(c, actor)) return false
  return isTestTenantId(c, tenantId)
}

/**
 * Notification recipients for an item of this business: for a test business only people who are test identities
 * (the authoritative "user".metadata.sedra_qa_identity flag, set when a QA session is issued) keep it. A real
 * person (platform administrator or owner) is dropped. Other businesses: everyone stays.
 */
export async function recipientsAllowedFor(c: C, tenantId: string | null | undefined, userIds: string[]): Promise<string[]> {
  return (await recipientsAllowedWithStats(c, tenantId, userIds)).ids
}

/** Same as recipientsAllowedFor, plus counts for the one-line log (test business only; never ids or addresses). */
export async function recipientsAllowedWithStats(c: C, tenantId: string | null | undefined, userIds: string[]): Promise<{ ids: string[]; isTest: boolean; kept: number; dropped: number; adminsInInput: number }> {
  const none = { ids: userIds, isTest: false, kept: userIds.length, dropped: 0, adminsInInput: 0 }
  if (!tenantId || !userIds.length) return none
  if (!(await isTestTenantId(c, tenantId))) return none
  let adminsInInput = 0
  try {
    const admins = await c.resolve(TENANT_MODULE).listPlatformAdmins({}, { take: 200 })
    const set = new Set<string>(admins.map((a: any) => a.user_id))
    adminsInInput = userIds.filter((id) => set.has(id)).length
  } catch { /* count only */ }
  const { rows } = await pg(c).raw(
    `select u.id from "user" u where u.id in (${userIds.map(() => "?").join(", ")}) and coalesce(u.metadata->>'sedra_qa_identity', 'false') = 'true'`,
    userIds
  )
  const qa = new Set<string>(rows.map((r: any) => r.id))
  const ids = userIds.filter((id) => qa.has(id))
  return { ids, isTest: true, kept: ids.length, dropped: userIds.length - ids.length, adminsInInput }
}

/* ---------------- Approvals feed (GET /sedra/app/approvals, /me badge, admin API) ---------------- */

/**
 * The approvals this actor may see in the merchant feed (GET /sedra/app/approvals, the /me badge), as SQL on
 * foulad_approval_request (alias r): the businesses where the actor holds a membership NOW (a vendor seat only its own
 * vendor's approvals); test businesses only for QA actors. A platform administrator's platform role adds nothing here
 * (tenant isolation, P0 2026-12-05): the platform-wide list is GET /sedra/app/admin/approvals. `none` is true when
 * nothing can match.
 */
export async function approvalScope(c: C, actor: Actor, o: { platformWide?: boolean } = {}): Promise<{ sql: string; bindings: any[]; none: boolean }> {
  const parts: string[] = []
  const bindings: any[] = []
  // Platform-wide only for the platform admin API (an explicit platform context), never for the merchant feed.
  if (!(o.platformWide && actor.platformAdmin)) {
    const ids = Object.keys(actor.memberships ?? {})
    if (!ids.length) return { sql: "false", bindings: [], none: true }
    const whole = ids.filter((id) => !actor.vendorScopes?.[id])
    const ors: string[] = []
    if (whole.length) (ors.push(`r.tenant_id in (${whole.map(() => "?").join(", ")})`), bindings.push(...whole))
    for (const id of ids) {
      const v = actor.vendorScopes?.[id]
      if (v) (ors.push("(r.tenant_id = ? and r.vendor_id = ?)"), bindings.push(id, v))
    }
    parts.push(`(${ors.join(" or ")})`)
  }
  if (!(await seesTestBusinesses(c, actor))) parts.push(`r.tenant_id not in (${TEST_TENANTS_SQL})`)
  return { sql: parts.length ? parts.join(" and ") : "true", bindings, none: false }
}

export type ApprovalFeedOptions = { status?: string; tenantId?: string; limit: number; offset: number; platformWide?: boolean }

/** One page of visible approval ids (newest first), the total, and pending counts per business (ignores status and tenant). */
export async function approvalFeed(c: C, actor: Actor, o: ApprovalFeedOptions) {
  const scope = await approvalScope(c, actor, { platformWide: o.platformWide })
  if (scope.none) return { ids: [] as string[], count: 0, by_business: [] as Array<{ tenant_id: string; handle: string | null; name: string | null; pending: number }> }
  const where = ["r.deleted_at is null", scope.sql]
  const b: any[] = [...scope.bindings]
  if (o.status) (where.push("r.status = ?"), b.push(o.status))
  if (o.tenantId) (where.push("r.tenant_id = ?"), b.push(o.tenantId))
  const w = where.join(" and ")
  const k = pg(c)
  const { rows } = await k.raw(`select r.id from foulad_approval_request r where ${w} order by r.created_at desc, r.id desc limit ? offset ?`, [...b, o.limit, o.offset])
  const { rows: [cnt] } = await k.raw(`select count(*)::int as n from foulad_approval_request r where ${w}`, b)
  const { rows: biz } = await k.raw(
    `select r.tenant_id, t.handle, t.name, count(*)::int as pending
       from foulad_approval_request r left join foulad_tenant t on t.id = r.tenant_id
      where r.deleted_at is null and r.status = 'pending' and ${scope.sql}
      group by r.tenant_id, t.handle, t.name order by pending desc, t.name asc`,
    scope.bindings
  )
  return {
    ids: rows.map((r: any) => r.id as string),
    count: Number(cnt?.n ?? 0),
    by_business: biz.map((r: any) => ({ tenant_id: r.tenant_id as string, handle: (r.handle ?? null) as string | null, name: (r.name ?? null) as string | null, pending: Number(r.pending) })),
  }
}

/** Pending approvals this actor may see in one business (the badge: /me pending_approvals of the active business). */
export async function visiblePendingApprovals(c: C, actor: Actor, tenantId: string): Promise<number> {
  return (await visiblePendingApprovalsByBusiness(c, actor))[tenantId] ?? 0
}

/** Pending approvals this actor may see, per business they are a member of (counts only, for the business switcher). */
export async function visiblePendingApprovalsByBusiness(c: C, actor: Actor): Promise<Record<string, number>> {
  const scope = await approvalScope(c, actor)
  if (scope.none) return {}
  const { rows } = await pg(c).raw(`select r.tenant_id, count(*)::int as n from foulad_approval_request r where r.deleted_at is null and r.status = 'pending' and ${scope.sql} group by r.tenant_id`, scope.bindings)
  return Object.fromEntries(rows.map((r: any) => [r.tenant_id, Number(r.n)]))
}
