import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { finishAccountDeletion, soleOwnerSeats } from "./profile"
import { withTenantOwnerLock } from "./tenant-owner-lock"
import { TENANT_MODULE } from "../../modules/tenant"

/**
 * Opt-in switch of the completion job: SEDRA_ACCOUNT_DELETION_JOB_ENABLED. OFF unless it is set to 1, true, on or yes (case-insensitive)
 * (owner decision on #440: nothing is enabled by this change). Read at every run, so it can be switched on or off without a deploy.
 * It governs only this job: the person's own deletion request and its retry always work, and accounts stay marked while it is off.
 */
export function accountDeletionJobEnabled(env: Record<string, string | undefined> = process.env) {
  return ["1", "true", "on", "yes"].includes(String(env.SEDRA_ACCOUNT_DELETION_JOB_ENABLED ?? "").trim().toLowerCase())
}

/** Attempts per account before the job stops retrying it (an operator then looks at it; the marker and the account stay as they are). */
export const MAX_ATTEMPTS = 8
/** Back-off after a failed attempt: 30 minutes doubling per attempt, at most 24 hours. */
/** A sole owner waiting for an operator is retried at this slow interval and never burns attempts toward the cap. */
export const SOLE_OWNER_RETRY_MS = 6 * 3600_000
export const backoffMs = (attempts: number) => Math.min(30 * 60_000 * 2 ** Math.max(0, attempts - 1), 24 * 3600_000)

/** SQL predicate: the marked account still has something to finish. */
const UNFINISHED = `(u.email not like '%@users.sedra.invalid'
  or exists (select 1 from foulad_app_identity i where i.user_id = u.id and i.deleted_at is null)
  or exists (select 1 from foulad_app_session s where s.user_id = u.id and s.revoked_at is null and s.deleted_at is null)
  or exists (select 1 from foulad_push_device d where d.user_id = u.id and d.deleted_at is null)
  or exists (select 1 from foulad_tenant_member m where m.actor_type = 'user' and m.actor_id = u.id and m.deleted_at is null)
  or (coalesce(u.metadata->>'sedra_deleted_qa', 'false') <> 'true'
    and exists (select 1 from foulad_api_client a where a.deleted_at is null and a.kind = 'ai_assistant' and a.status = 'active' and (a.created_by = u.id or a.scopes->'connected'->>'authorized_by' = u.id))))`

const isUnfinished = async (pg: any, id: string) => (await pg.raw(`select 1 from "user" u where u.id = ? and ${UNFINISHED} limit 1`, [id])).rows.length > 0

/** Records the outcome in the account's own metadata (plain SQL, no migration): `sedra_deletion_job` = { attempts, next_at } while failing, removed when finished. */
async function record(pg: any, id: string, state: { attempts: number; next_at: string; reason?: string } | null) {
  if (state) await pg.raw(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deletion_job', ?::jsonb) where id = ?`, [JSON.stringify(state), id])
  else await pg.raw(`update "user" set metadata = metadata - 'sedra_deletion_job' where id = ? and jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_deletion_job')`, [id])
}

/**
 * The job applies the SAME permanent-QA-business rule as the person's own path (owner decision on #440): a deletion that was
 * requested from a QA session carries the marker flag sedra_deleted_qa, and the job then acts as a QA session, so other people's AI
 * connections on a permanent QA business stay active and are audited as skipped. Any other deletion has no restriction.
 */
async function qaActorFor(pg: any, id: string) {
  const { rows } = await pg.raw(`select coalesce((metadata->>'sedra_deleted_qa')::boolean, false) as qa from "user" where id = ?`, [id])
  return rows[0]?.qa ? ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: {}, qaSession: true } as any) : undefined
}

/**
 * Finishes account deletions that started (marker `sedra_deleted_at`) and were never completed, for example after a crash: the person
 * is refused everywhere by then, so nothing else would ever prompt a retry. Bounded (`limit` accounts per run), idempotent (the same
 * steps as the person's retry), and it only touches marked accounts whose marker is older than `graceMs`, so it never races a live call.
 * Per-account back-off (attempts and next time kept in the account's metadata) keeps a permanently failing account from starving the
 * others; after MAX_ATTEMPTS it is left alone. An account that is still unfinished after its attempt counts as failed, never completed.
 * A person who is the only owner of a business or vendor is NOT completed: nothing is deleted, the account stays marked for a person or operator.
 * Logs carry the account id and the error name only, never message text or personal fields.
 */
export async function completeAccountDeletions(container: any, opts: { limit?: number; graceMs?: number; now?: Date } = {}) {
  if (!accountDeletionJobEnabled()) {
    try { container.resolve("logger")?.info?.("[sedra] account deletion completion job is disabled (SEDRA_ACCOUNT_DELETION_JOB_ENABLED is not set to 1); nothing was done") } catch { /* no logger */ }
    return { disabled: true, found: 0, completed: 0, failed: 0, skipped_sole_owner: 0, malformed: 0, backed_off: 0, exhausted: 0, sole_owner_waiting: 0 }
  }
  const limit = opts.limit ?? 25
  const graceMs = opts.graceMs ?? 10 * 60_000
  const now = (opts.now ?? new Date()).getTime()
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const log = (msg: string) => { try { container.resolve("logger")?.warn?.(msg) } catch { /* no logger */ } }
  // Candidates are selected in SQL by the marker's presence and, for rows whose state is well formed, by the grace and the back-off
  // (ISO strings compare in order), so accounts that are backed off or exhausted can never fill the window. Rows with an unreadable
  // marker or state are always selected (last), counted and handled per row in code: one of them cannot stop the run.
  const ISO = `'^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+){0,1}Z$'`
  let rows: any[] = []
  let attention = { exhausted: 0, sole_owner_waiting: 0 }
  try {
    rows = (await pg.raw(`select u.id, u.metadata->>'sedra_deleted_at' as marked_at, u.metadata->'sedra_deletion_job' as job from "user" u
      where u.deleted_at is null and jsonb_exists(coalesce(u.metadata, '{}'::jsonb), 'sedra_deleted_at') and ${UNFINISHED}
        and not (coalesce(u.metadata->>'sedra_deleted_at', '') ~ ${ISO} and u.metadata->>'sedra_deleted_at' > ?)
        and not (coalesce(u.metadata->'sedra_deletion_job'->>'attempts', '') ~ '^[0-9]{1,6}$' and (u.metadata->'sedra_deletion_job'->>'attempts')::int >= ${MAX_ATTEMPTS})
        and not (coalesce(u.metadata->'sedra_deletion_job'->>'next_at', '') ~ ${ISO} and u.metadata->'sedra_deletion_job'->>'next_at' > ?)
      order by (coalesce(u.metadata->>'sedra_deleted_at', '') ~ ${ISO}) desc,
        (case when coalesce(u.metadata->'sedra_deletion_job'->>'attempts', '') ~ '^[0-9]{1,6}$' then (u.metadata->'sedra_deletion_job'->>'attempts')::int else 0 end), u.id limit 500`, [new Date(now - graceMs).toISOString(), new Date(now).toISOString()])).rows
    // Accounts that need a person (exhausted, or a sole owner waiting for an operator): counted every run for the heartbeat.
    const att = (await pg.raw(`select count(*) filter (where coalesce(u.metadata->'sedra_deletion_job'->>'attempts', '') ~ '^[0-9]{1,6}$' and (u.metadata->'sedra_deletion_job'->>'attempts')::int >= ${MAX_ATTEMPTS})::int as exhausted,
        count(*) filter (where u.metadata->'sedra_deletion_job'->>'reason' = 'sole_owner')::int as sole_owner_waiting
      from "user" u where u.deleted_at is null and jsonb_exists(coalesce(u.metadata, '{}'::jsonb), 'sedra_deleted_at') and ${UNFINISHED}`)).rows[0]
    attention = { exhausted: Number(att?.exhausted ?? 0), sole_owner_waiting: Number(att?.sole_owner_waiting ?? 0) }
  } catch (e: any) {
    // Class only: never the database's message text.
    throw new Error(`account deletion completion: candidate query failed (${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""})`)
  }
  const due: string[] = []
  const attemptsById = new Map<string, number>()
  let malformed = 0, backedOff = 0
  for (const r of rows) {
    const marked = Date.parse(String(r.marked_at))
    if (!Number.isFinite(marked)) { malformed++; log(`[sedra] account deletion completion skipped ${r.id}: unreadable marker`); continue }
    if (now - marked < graceMs) continue
    // The job's own note may be unreadable (written by a person): counted, and the account is handled as if it had no history.
    const raw = r.job?.attempts
    const n = raw === undefined || raw === null ? 0 : Number(raw)
    const readable = Number.isFinite(n) && n >= 0 && n < 1_000_000
    if (!readable) { malformed++; log(`[sedra] account deletion completion note of ${r.id} is unreadable; treated as new`) }
    const attempts = readable ? Math.floor(n) : 0
    attemptsById.set(r.id, attempts)
    const next = Date.parse(String(r.job?.next_at ?? ""))
    if (attempts >= MAX_ATTEMPTS || (Number.isFinite(next) && next > now)) { backedOff++; continue }
    due.push(r.id)
  }
  const batch = due.slice(0, limit)
  const tenants = container.resolve(TENANT_MODULE)
  let completed = 0, failed = 0, skipped = 0
  for (const id of batch) {
    const attempts = attemptsById.get(id) ?? 0
    const fail = async (why: string) => {
      failed++
      const n = attempts + 1
      await record(pg, id, { attempts: n, next_at: new Date(now + backoffMs(n)).toISOString() }).catch(() => undefined)
      log(`[sedra] account deletion completion failed for ${id}: ${why} (attempt ${n}/${MAX_ATTEMPTS})`)
    }
    try {
      // Seats: removed under the owner lock, and never when the person is the only owner of a business or vendor.
      const seats = await tenants.listTenantMembers({ actor_type: "user", actor_id: id }, { take: 500 })
      if (seats.length) {
        const refused = await withTenantOwnerLock(container, seats.map((m: any) => m.tenant_id), async () => {
          const current = await tenants.listTenantMembers({ actor_type: "user", actor_id: id }, { take: 500 })
          if ((await soleOwnerSeats(container, tenants, id, current)).tenantIds.length) return true
          await pg.raw(`delete from foulad_tenant_member where actor_type = 'user' and actor_id = ?`, [id])
          return false
        }, { userIds: [id] })
        if (refused) { skipped++; await record(pg, id, { attempts, next_at: new Date(now + SOLE_OWNER_RETRY_MS).toISOString(), reason: "sole_owner" }).catch(() => undefined); log(`[sedra] account deletion completion skipped ${id}: the account is the only owner of a business or vendor, left marked for an operator`); continue }
      }
      await finishAccountDeletion(container, id, await qaActorFor(pg, id))
      if (await isUnfinished(pg, id)) await fail("still unfinished after the attempt")
      else { completed++; await record(pg, id, null) }
    } catch (e: any) {
      await fail(`error ${String(e?.name ?? "Error")}${e?.type ? `/${String(e.type)}` : ""}${e?.details?.reason ? `/${String(e.details.reason)}` : ""}`)
    }
  }
  return { found: rows.length, due: due.length, completed, failed, skipped_sole_owner: skipped, malformed, backed_off: backedOff, exhausted: attention.exhausted, sole_owner_waiting: attention.sole_owner_waiting }
}
