import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MAX_ATTEMPTS } from "./complete-account-deletions"

/**
 * READ-ONLY inspection of account deletions (src/scripts/account-deletion-inspect.ts). Everything runs in one transaction that the
 * database itself makes read-only (`set transaction read only`): no write is possible, none is attempted, no provider is called.
 * The result holds aggregate counts and opaque ids only (user ids), never an email, name, phone or any message text.
 */
export type AccountDeletionReport = {
  marked: number
  malformed_markers: number
  malformed_notes: number
  older_than_grace: number
  eligible_now: number
  backed_off: number
  attempts_exhausted: number
  unfinished: { total: number; memberships_left: number; sessions_live: number; ai_connections_live: number; sign_in_methods_left: number; push_tokens_left: number; personal_fields_left: number }
  skipped_by_sole_owner_guard: number
  opaque_ids: { malformed: string[]; sole_owner: string[]; exhausted: string[] }
  /** Businesses and vendors with NO live owner seat (see docs/account-deletion.md for the operator action). */
  ownerless: { active_tenants: number; active_self_service_tenants: number; suspended_pending_owner_tenants: number; active_vendors: number; suspended_pending_owner_vendors: number; dangling_vendor_seats: number; incomplete_pending_tenants: number; applications_notices_pending: number; suspended_pending_owner_with_seat: number; active_with_rejected_or_withdrawn_application: number; opaque_ids: { tenants: string[]; vendors: string[]; incomplete_tenants: string[]; application_notices_pending: string[]; seated_pending_ids: string[]; active_rejected_or_withdrawn_ids: string[]; pending_tenants: string[]; pending_vendors: string[]; dangling_vendor_seat_ids: string[] } }
  grace_ms: number
  job_enabled: boolean
}

const MARKED = `jsonb_exists(coalesce(u.metadata, '{}'::jsonb), 'sedra_deleted_at')`

export async function inspectAccountDeletions(container: any, opts: { graceMs?: number; now?: Date; jobEnabled?: boolean } = {}): Promise<AccountDeletionReport> {
  const graceMs = opts.graceMs ?? 10 * 60_000
  const now = (opts.now ?? new Date()).getTime()
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  let owners: any = { tenants: [], vendors: [], dangling: [], incomplete: [], notices: [], seated_pending: [], stale_active: [] }
  const rows: any[] = await pg.transaction(async (trx: any) => {
    await trx.raw("set transaction read only")
    await trx.raw("set local statement_timeout = 30000")
    const noSeat = (tenant: string, vendor: string | null) => `not exists (select 1 from foulad_tenant_member m where m.tenant_id = ${tenant} and m.actor_type = 'user' and m.deleted_at is null${vendor ? ` and m.vendor_id = ${vendor}` : ""})`
    owners = {
      tenants: (await trx.raw(`select t.id, t.status, (t.settings->'onboarding'->>'created_by' is not null) as self_service, coalesce((t.settings->>'pending_owner')::boolean, false) as pending from foulad_tenant t
        where t.deleted_at is null and ${noSeat("t.id", null)} and not exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.deleted_at is null and m.actor_type = 'user') order by t.id limit 10000`)).rows,
      vendors: (await trx.raw(`select v.id, v.status from foulad_vendor v where v.deleted_at is null and ${noSeat("v.tenant_id", "v.id")} order by v.id limit 10000`)).rows,
      // Businesses born pending an owner whose infrastructure was never completed, WITH OR WITHOUT a seat (a seat does not make them usable).
      incomplete: (await trx.raw(`select t.id from foulad_tenant t where t.deleted_at is null and t.status = 'suspended' and coalesce((t.settings->>'pending_owner')::boolean, false) and not coalesce((t.settings->>'infra_complete')::boolean, false) order by t.id limit 10000`)).rows,
      // Suspended objects pending an owner that STILL hold a person seat (a transient state during an approval; otherwise left by a refused or failed undo): operator action in docs.
      seated_pending: (await trx.raw(`select 'tenant' as kind, t.id from foulad_tenant t where t.deleted_at is null and t.status = 'suspended' and coalesce((t.settings->>'pending_owner')::boolean, false)
          and exists (select 1 from foulad_tenant_member m where m.tenant_id = t.id and m.actor_type = 'user' and m.deleted_at is null)
        union all select 'vendor' as kind, v.id from foulad_vendor v where v.deleted_at is null and v.status = 'suspended' and coalesce((v.metadata->>'pending_owner')::boolean, false)
          and exists (select 1 from foulad_tenant_member m where m.vendor_id = v.id and m.actor_type = 'user' and m.deleted_at is null) order by 1, 2 limit 10000`)).rows,
      // ACTIVE businesses and vendors created for an application that ended rejected or withdrawn (an undo whose suspension failed): operator action in docs.
      stale_active: (await trx.raw(`select 'tenant' as kind, t.id from foulad_tenant t join foulad_vendor_application a on a.id = t.settings->>'approval_application_id' where t.deleted_at is null and t.status = 'active' and a.status in ('rejected', 'withdrawn')
        union all select 'vendor' as kind, v.id from foulad_vendor v join foulad_vendor_application a on a.id = v.metadata->>'approval_application_id' where v.deleted_at is null and v.status = 'active' and a.status in ('rejected', 'withdrawn') order by 1, 2 limit 10000`)).rows,
      // Approved applications whose audit row or notices could not be written after the decision (a repeated approve completes them).
      notices: (await trx.raw(`select id from foulad_vendor_application where deleted_at is null and status in ('approved', 'rejected') and jsonb_exists(coalesce(result, '{}'::jsonb), 'notices_pending') order by id limit 10000`)).rows,
      // A person seat that names a vendor which no longer exists (opaque seat ids).
      dangling: (await trx.raw(`select m.id from foulad_tenant_member m where m.actor_type = 'user' and m.deleted_at is null and m.vendor_id is not null and not exists (select 1 from foulad_vendor v where v.id = m.vendor_id and v.deleted_at is null) order by m.id limit 10000`)).rows,
    }
    return (await trx.raw(`select u.id, u.metadata->>'sedra_deleted_at' as marked_at, u.metadata->'sedra_deletion_job' as job,
        exists (select 1 from foulad_tenant_member m where m.actor_type = 'user' and m.actor_id = u.id and m.deleted_at is null) as memberships_left,
        exists (select 1 from foulad_app_session s where s.user_id = u.id and s.revoked_at is null and s.deleted_at is null) as sessions_live,
        (coalesce(u.metadata->>'sedra_deleted_qa', 'false') <> 'true' and exists (select 1 from foulad_api_client a where a.deleted_at is null and a.kind = 'ai_assistant' and a.status = 'active' and (a.created_by = u.id or a.scopes->'connected'->>'authorized_by' = u.id))) as ai_live,
        exists (select 1 from foulad_app_identity i where i.user_id = u.id and i.deleted_at is null) as identities_left,
        exists (select 1 from foulad_push_device d where d.user_id = u.id and d.deleted_at is null) as push_left,
        (u.email not like '%@users.sedra.invalid' or u.first_name is not null or u.last_name is not null or u.avatar_url is not null
          or exists (select 1 from jsonb_object_keys(coalesce(u.metadata, '{}'::jsonb)) k where k not in ('sedra_deleted_at', 'sedra_deleted_qa', 'sedra_qa_identity', 'sedra_deletion_job'))) as personal_left,
        exists (select 1 from foulad_tenant_member m where m.actor_type = 'user' and m.actor_id = u.id and m.role = 'owner' and m.deleted_at is null
          and not exists (select 1 from foulad_tenant_member o join "user" ou on ou.id = o.actor_id
            where o.tenant_id = m.tenant_id and o.actor_type = 'user' and o.role = 'owner' and o.id <> m.id and o.deleted_at is null
              and coalesce(o.vendor_id, '') = coalesce(m.vendor_id, '') and not jsonb_exists(coalesce(ou.metadata, '{}'::jsonb), 'sedra_deleted_at'))) as sole_owner
      from "user" u where u.deleted_at is null and ${MARKED} order by u.id limit 20000`)).rows
  })
  const r: AccountDeletionReport = {
    marked: rows.length, malformed_markers: 0, malformed_notes: 0, older_than_grace: 0, eligible_now: 0, backed_off: 0, attempts_exhausted: 0,
    unfinished: { total: 0, memberships_left: 0, sessions_live: 0, ai_connections_live: 0, sign_in_methods_left: 0, push_tokens_left: 0, personal_fields_left: 0 },
    skipped_by_sole_owner_guard: 0, ownerless: { active_tenants: 0, active_self_service_tenants: 0, suspended_pending_owner_tenants: 0, active_vendors: 0, suspended_pending_owner_vendors: 0, dangling_vendor_seats: 0, incomplete_pending_tenants: 0, applications_notices_pending: 0, suspended_pending_owner_with_seat: 0, active_with_rejected_or_withdrawn_application: 0, opaque_ids: { tenants: [], vendors: [], incomplete_tenants: [], application_notices_pending: [], seated_pending_ids: [], active_rejected_or_withdrawn_ids: [], pending_tenants: [], pending_vendors: [], dangling_vendor_seat_ids: [] } }, opaque_ids: { malformed: [], sole_owner: [], exhausted: [] }, grace_ms: graceMs, job_enabled: opts.jobEnabled ?? false,
  }
  for (const t of owners.tenants) {
    if (t.status === "active") { r.ownerless.active_tenants++; if (t.self_service) r.ownerless.active_self_service_tenants++; if (r.ownerless.opaque_ids.tenants.length < 100) r.ownerless.opaque_ids.tenants.push(t.id) }
    else if (t.pending) { r.ownerless.suspended_pending_owner_tenants++; if (r.ownerless.opaque_ids.pending_tenants.length < 100) r.ownerless.opaque_ids.pending_tenants.push(t.id) }
  }
  for (const v of owners.vendors) {
    if (v.status === "active") { r.ownerless.active_vendors++; if (r.ownerless.opaque_ids.vendors.length < 100) r.ownerless.opaque_ids.vendors.push(v.id) }
    else { r.ownerless.suspended_pending_owner_vendors++; if (r.ownerless.opaque_ids.pending_vendors.length < 100) r.ownerless.opaque_ids.pending_vendors.push(v.id) }
  }
  for (const t of owners.incomplete) { r.ownerless.incomplete_pending_tenants++; if (r.ownerless.opaque_ids.incomplete_tenants.length < 100) r.ownerless.opaque_ids.incomplete_tenants.push(t.id) }
  for (const x of owners.stale_active) { r.ownerless.active_with_rejected_or_withdrawn_application++; if (r.ownerless.opaque_ids.active_rejected_or_withdrawn_ids.length < 100) r.ownerless.opaque_ids.active_rejected_or_withdrawn_ids.push(x.id) }
  for (const x of owners.seated_pending) { r.ownerless.suspended_pending_owner_with_seat++; if (r.ownerless.opaque_ids.seated_pending_ids.length < 100) r.ownerless.opaque_ids.seated_pending_ids.push(x.id) }
  for (const n of owners.notices) { r.ownerless.applications_notices_pending++; if (r.ownerless.opaque_ids.application_notices_pending.length < 100) r.ownerless.opaque_ids.application_notices_pending.push(n.id) }
  for (const d of owners.dangling) { r.ownerless.dangling_vendor_seats++; if (r.ownerless.opaque_ids.dangling_vendor_seat_ids.length < 100) r.ownerless.opaque_ids.dangling_vendor_seat_ids.push(d.id) }
  const cap = (list: string[], id: string) => { if (list.length < 100) list.push(id) }
  for (const x of rows) {
    const unfinished = x.memberships_left || x.sessions_live || x.ai_live || x.identities_left || x.push_left || x.personal_left
    if (unfinished) r.unfinished.total++
    if (x.memberships_left) r.unfinished.memberships_left++
    if (x.sessions_live) r.unfinished.sessions_live++
    if (x.ai_live) r.unfinished.ai_connections_live++
    if (x.identities_left) r.unfinished.sign_in_methods_left++
    if (x.push_left) r.unfinished.push_tokens_left++
    if (x.personal_left) r.unfinished.personal_fields_left++
    const marked = Date.parse(String(x.marked_at))
    if (!Number.isFinite(marked)) { r.malformed_markers++; cap(r.opaque_ids.malformed, x.id); continue }
    if (!unfinished) continue
    if (x.sole_owner && x.memberships_left) { r.skipped_by_sole_owner_guard++; cap(r.opaque_ids.sole_owner, x.id) }
    if (now - marked < graceMs) continue
    r.older_than_grace++
    const attempts = Number(x.job?.attempts ?? 0)
    if (x.job && x.job.attempts !== undefined && !(Number.isFinite(attempts) && attempts >= 0)) r.malformed_notes++
    const next = Date.parse(String(x.job?.next_at ?? ""))
    if (attempts >= MAX_ATTEMPTS) { r.attempts_exhausted++; cap(r.opaque_ids.exhausted, x.id); continue }
    if (Number.isFinite(next) && next > now) { r.backed_off++; continue }
    if (x.sole_owner && x.memberships_left) continue
    r.eligible_now++
  }
  return r
}
