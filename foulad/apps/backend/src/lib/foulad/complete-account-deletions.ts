import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { finishAccountDeletion } from "./profile"

/**
 * Finishes account deletions that started (marker `sedra_deleted_at`) and were never completed, for example after a crash: the person
 * is refused everywhere by then, so nothing else would ever prompt a retry. Bounded (`limit` accounts per run), idempotent (the same
 * steps as the person's retry), and it only touches marked accounts whose marker is older than `graceMs`, so it never races a live call.
 * "Unfinished" = the email is not yet pseudonymous, or a sign-in method, an open session, an active AI connection or a push token is left.
 */
export async function completeAccountDeletions(container: any, opts: { limit?: number; graceMs?: number } = {}) {
  const limit = opts.limit ?? 25
  const graceMs = opts.graceMs ?? 10 * 60_000
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `select u.id from "user" u
      where u.deleted_at is null and jsonb_exists(coalesce(u.metadata, '{}'::jsonb), 'sedra_deleted_at')
        and (u.metadata->>'sedra_deleted_at')::timestamptz < now() - (? || ' milliseconds')::interval
        and (u.email not like '%@users.sedra.invalid'
          or exists (select 1 from foulad_app_identity i where i.user_id = u.id and i.deleted_at is null)
          or exists (select 1 from foulad_app_session s where s.user_id = u.id and s.revoked_at is null and s.deleted_at is null)
          or exists (select 1 from foulad_push_device d where d.user_id = u.id and d.deleted_at is null)
          or exists (select 1 from foulad_tenant_member m where m.actor_type = 'user' and m.actor_id = u.id and m.deleted_at is null)
          or exists (select 1 from foulad_api_client a where a.deleted_at is null and a.kind = 'ai_assistant' and a.status = 'active' and (a.created_by = u.id or a.scopes->'connected'->>'authorized_by' = u.id)))
      order by u.id limit ?`, [String(graceMs), limit])
  const done: string[] = []
  const failed: string[] = []
  for (const r of rows) {
    try {
      await pg.raw(`delete from foulad_tenant_member where actor_type = 'user' and actor_id = ?`, [r.id])
      await finishAccountDeletion(container, r.id)
      done.push(r.id)
    } catch (e: any) {
      failed.push(r.id)
      try { container.resolve("logger")?.warn?.(`[sedra] account deletion completion failed for ${r.id}: ${e?.message ?? e}`) } catch { /* no logger */ }
    }
  }
  return { found: rows.length, completed: done.length, failed: failed.length }
}
