import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { audit } from "./admin-audit"
import { PERSONAL_TYPES, PLATFORM_AUDIENCE_TYPES } from "./notification-scope"
import type { Actor } from "./authz"

type C = any

/**
 * P0 2026-12-05 incident evidence: business notifications stored in the inbox of someone who holds no current
 * membership in that business (the platform-administrator fan-out in push.ts recipientsFor, and former members).
 * Read-only and content-free: counts, types, ids and dates only, never a title, body or data field. Rows are kept as
 * evidence (never deleted here); merchant APIs no longer return them (notification-scope.ts).
 */
export async function misdirectedNotificationEvidence(c: C) {
  const k = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const excluded = [...PLATFORM_AUDIENCE_TYPES, ...PERSONAL_TYPES]
  const { rows } = await k.raw(
    `select n.type, n.tenant_id, n.user_id, n.created_at, (n.read_at is not null) as was_read, n.push_status,
            (n.deleted_at is not null) as archived,
            exists (select 1 from foulad_platform_admin pa where pa.user_id = n.user_id and pa.deleted_at is null) as recipient_is_platform_admin,
            exists (select 1 from foulad_tenant_member m where m.tenant_id = n.tenant_id and m.actor_type = 'user' and m.actor_id = n.user_id and m.deleted_at is not null) as recipient_was_member,
            coalesce(t.settings->>'test_business', 'false') = 'true' as test_business
       from foulad_app_notification n
       left join foulad_tenant t on t.id = n.tenant_id
      where n.tenant_id is not null
        and n.type not in (${excluded.map(() => "?").join(", ")})
        and not exists (select 1 from foulad_tenant_member m where m.tenant_id = n.tenant_id and m.actor_type = 'user'
                         and m.actor_id = n.user_id and m.deleted_at is null)`,
    excluded
  )
  const count = (f: (r: any) => boolean) => rows.filter(f).length
  const tally = (key: (r: any) => string) => rows.reduce((a: Record<string, number>, r: any) => ((a[key(r)] = (a[key(r)] ?? 0) + 1), a), {})
  const real = rows.filter((r: any) => !r.test_business)
  const dates = rows.map((r: any) => new Date(r.created_at).getTime()).sort((a: number, b: number) => a - b)
  return {
    generated_at: new Date().toISOString(),
    total_rows: rows.length,
    real_business_rows: real.length,
    test_business_rows: rows.length - real.length,
    recipients: [...new Set(rows.map((r: any) => r.user_id))].length,
    recipients_platform_admins: [...new Set(rows.filter((r: any) => r.recipient_is_platform_admin).map((r: any) => r.user_id))].length,
    rows_to_platform_admins: count((r) => r.recipient_is_platform_admin),
    rows_to_former_members: count((r) => !r.recipient_is_platform_admin && r.recipient_was_member),
    rows_to_never_members: count((r) => !r.recipient_is_platform_admin && !r.recipient_was_member),
    businesses_affected: [...new Set(rows.map((r: any) => r.tenant_id))].length,
    real_businesses_affected: [...new Set(real.map((r: any) => r.tenant_id))].length,
    by_type: tally((r) => r.type),
    real_by_type: real.reduce((a: Record<string, number>, r: any) => ((a[r.type] = (a[r.type] ?? 0) + 1), a), {}),
    read_rows: count((r) => r.was_read),
    archived_rows: count((r) => r.archived),
    push_sent_rows: count((r) => r.push_status === "sent"),
    real_push_sent_rows: real.filter((r: any) => r.push_status === "sent").length,
    first_created_at: dates.length ? new Date(dates[0]).toISOString() : null,
    last_created_at: dates.length ? new Date(dates[dates.length - 1]).toISOString() : null,
    // Ids only (no content), so the incident can be traced without exposing anything further.
    recipient_ids: [...new Set(rows.map((r: any) => r.user_id))].slice(0, 100),
    business_ids: [...new Set(rows.map((r: any) => r.tenant_id))].slice(0, 200),
  }
}

const SYSTEM: Actor = { type: "system", id: "sedra_security:p0_2026_12_05", scopes: [], platformAdmin: false, memberships: {} }

/** Snapshot the evidence into the audit log (security.incident.p0_notifications), once per call. */
export async function recordMisdirectedNotificationEvidence(c: C) {
  const e = await misdirectedNotificationEvidence(c)
  await audit(c, SYSTEM, null, "security.incident.p0_notifications", "read", { incident: "P0-2026-12-05-notification-isolation" }, e)
  return e
}

/**
 * Selection rule for the approved targeted cleanup (owner, 2026-12-05): rows of a business notification type held by
 * a platform administrator who has NO membership of that business, current or earlier (soft-deleted) — the
 * recipients added only by the old platform-administrator fan-out. Rows of legitimate recipients, of people who were
 * members and left, the businesses' own records and every audit log are untouched.
 */
const CLEANUP_SQL = (excluded: readonly string[]) => `
  select n.id, n.tenant_id, n.type from foulad_app_notification n
   where n.deleted_at is null and n.tenant_id is not null
     and n.type not in (${excluded.map(() => "?").join(", ")})
     and exists (select 1 from foulad_platform_admin pa where pa.user_id = n.user_id and pa.deleted_at is null)
     and not exists (select 1 from foulad_tenant_member m where m.tenant_id = n.tenant_id and m.actor_type = 'user' and m.actor_id = n.user_id)`

/**
 * Identify (always) and, with `apply`, soft-delete the selected rows. Idempotent: a second run finds nothing. Writes
 * one audit record (rule, counts per business and type, operator); never returns or logs content.
 */
export async function cleanupMisdirectedNotifications(c: C, o: { apply: boolean; operator: string }) {
  const k = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const excluded = [...PLATFORM_AUDIENCE_TYPES, ...PERSONAL_TYPES]
  const { rows } = await k.raw(CLEANUP_SQL(excluded), excluded)
  const ids = rows.map((r: any) => r.id as string)
  const per = (key: string) => rows.reduce((a: Record<string, number>, r: any) => ((a[r[key]] = (a[r[key]] ?? 0) + 1), a), {})
  let deleted = 0
  if (o.apply && ids.length) {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      const r = await k.raw(`update foulad_app_notification set deleted_at = now() where deleted_at is null and id in (${chunk.map(() => "?").join(", ")})`, chunk)
      deleted += Number(r?.rowCount ?? chunk.length)
    }
  }
  const summary = {
    rule: "business-type rows held by a platform administrator with no membership (current or former) of that business",
    mode: o.apply ? "applied" : "dry_run", operator: o.operator, selected: ids.length, soft_deleted: deleted,
    by_business: per("tenant_id"), by_type: per("type"),
  }
  await audit(c, SYSTEM, null, "security.incident.p0_notifications_cleanup", o.apply ? "write" : "read", { incident: "P0-2026-12-05-notification-isolation", mode: summary.mode, operator: o.operator }, summary)
  return { ...summary, ids }
}
