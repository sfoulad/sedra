import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

/**
 * The account-deletion marker is `sedra_deleted_at` in the user's metadata, written FIRST by deleteMyAccount (profile.ts), in the same
 * transaction as the deletion audit row. From then on every way back into the account refuses: app requests (appActor), refresh,
 * new sessions, invitation acceptance and administrator seating. Read with plain SQL (one indexed lookup), never through the
 * module service, so a stale cache can never hide it.
 */
export async function isAccountDeleted(container: any, userId: string): Promise<boolean> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(`select 1 from "user" where id = ? and deleted_at is null and jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_deleted_at') limit 1`, [userId])
  return rows.length > 0
}

export const accountDeletedError = () => new FouladError("unauthenticated", "This account has been deleted", { reason: "account_deleted" })

export async function assertAccountActive(container: any, userId: string) {
  if (await isAccountDeleted(container, userId)) throw accountDeletedError()
}

/**
 * The subset of `ids` whose account is gone: it carries the deletion marker, or the user row was soft-deleted (a platform
 * administrator removing the user through the Core Admin API leaves the seats behind). Neither ever counts as an owner (one query).
 */
export async function markedAmong(container: any, ids: string[]): Promise<Set<string>> {
  const list = [...new Set(ids.filter(Boolean))]
  if (!list.length) return new Set()
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(`select id from "user" where id = any(?) and (deleted_at is not null or jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_deleted_at'))`, [list])
  return new Set(rows.map((r: any) => r.id as string))
}
