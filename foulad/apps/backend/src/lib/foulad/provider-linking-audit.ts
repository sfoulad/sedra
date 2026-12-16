import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { APPLE_OWNED_DOMAINS, APPLE_RELAY_DOMAIN } from "./identity-policy"

/**
 * READ-ONLY historical exposure audit for the provider identity linking policy (ADR 0017, foulad/docs/adr/0017-provider-identity-linking-policy.md).
 * Before the policy, a Google or Apple sign-in with a verified but NON-authoritative email (a third-party address) could
 * join an existing account by email, become a new account's email, auto-accept invitations and claim guest orders.
 * This counts what may have happened. It changes nothing: every query runs in a READ ONLY transaction.
 *
 * Output: aggregates, plus sha256(id) truncated to 12 hex characters for the "potentially affected" sets only, so the
 * owner can approve a follow-up per item (hash the candidate id the same way to match). Never emails, names or raw ids.
 *
 * Limits of what the data can tell:
 * - Google Workspace accounts (authoritative when `hd` matches) cannot be told apart from third-party addresses:
 *   `hd` was never stored. Google rows below are "not Gmail", an upper bound.
 * - "Created by" = the identity was made within 60 s of the account and carries the account's email; "linked by email"
 *   = the identity came later, carries the account's email, and has no audited session link (me.identities.link).
 * - Invitations (team and registration) accepted or used by a candidate user for that user's email were most likely
 *   picked up by email (a code redemption looks the same).
 * - Medusa runs a migration script once: if this audit is skipped (a database error), it is not retried by later
 *   deploys; run it again by hand (`npx medusa exec ./src/migration-scripts/provider-linking-audit.ts`). Guest orders counted for a shopper were placed with the method's email before the method existed.
 */

const GMAIL = ["gmail.com", "googlemail.com"]
const APPLE_OK = [APPLE_RELAY_DOMAIN, ...APPLE_OWNED_DOMAINS]
export const hashId = (id: string) => crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12)

const NA_APP = `
  with ident as (
    select i.id, i.provider, i.user_id, i.created_at as linked_at, lower(i.email) as email,
           lower(split_part(i.email, '@', 2)) as domain, i.is_private_relay
      from foulad_app_identity i
     where i.deleted_at is null and i.email is not null and i.provider in ('google', 'apple')
  ), na as (
    select * from ident
     where (provider = 'google' and domain <> all(:gmail))
        or (provider = 'apple' and not is_private_relay and domain <> all(:apple))
  )
  select na.id as identity_id, na.provider, u.id as user_id,
         case when na.linked_at <= u.created_at + interval '60 seconds' then 'created' else 'linked' end as how,
         exists (select 1 from foulad_audit_log a where a.capability = 'me.identities.link' and a.actor_id = u.id
                  and a.result_summary->>'identity_id' = na.id) as session_link,
         exists (select 1 from foulad_platform_admin p where p.user_id = u.id and p.deleted_at is null) as platform_admin,
         exists (select 1 from foulad_tenant_member m where m.actor_type = 'user' and m.actor_id = u.id and m.deleted_at is null) as member,
         exists (select 1 from foulad_tenant_member m where m.actor_type = 'user' and m.actor_id = u.id and m.role = 'owner' and m.deleted_at is null) as owner
    from na join "user" u on u.id = na.user_id and u.deleted_at is null
   where lower(u.email) = na.email`

const INVITES_ACCEPTED = `
  select inv.id, inv.role from foulad_invitation inv
    join "user" u on u.id = inv.accepted_by
   where inv.status = 'accepted' and inv.deleted_at is null and inv.accepted_by = any(:users) and lower(inv.email) = lower(u.email)`

const REGISTRATION_USED = `
  select ri.id from foulad_registration_invitation ri
    join "user" u on u.id = ri.used_by
   where ri.status = 'used' and ri.deleted_at is null and ri.used_by = any(:users) and lower(ri.email) = lower(u.email)`

const INVITES_PENDING = `
  select count(*)::int as n from foulad_invitation inv
   where inv.status = 'pending' and inv.deleted_at is null and inv.expires_at > now() and lower(inv.email) in (
     select lower(i.email) from foulad_app_identity i
      where i.deleted_at is null and i.email is not null and (
        (i.provider = 'google' and lower(split_part(i.email, '@', 2)) <> all(:gmail))
        or (i.provider = 'apple' and not i.is_private_relay and lower(split_part(i.email, '@', 2)) <> all(:apple)))
     union
     select lower(pi.user_metadata->>'email') from provider_identity pi
      where pi.deleted_at is null and pi.provider in ('sedra_google', 'sedra_apple') and pi.user_metadata->>'email' is not null and (
        (pi.provider = 'sedra_google' and lower(split_part(pi.user_metadata->>'email', '@', 2)) <> all(:gmail))
        or (pi.provider = 'sedra_apple' and lower(split_part(pi.user_metadata->>'email', '@', 2)) <> all(:apple))))`

const NA_CUSTOMERS = `
  select pi.provider, cu.id as customer_id, pi.created_at as linked_at,
         case when pi.created_at <= cu.created_at + interval '60 seconds' then 'created' else 'linked' end as how,
         (select count(*)::int from "order" o where o.customer_id = cu.id and o.deleted_at is null
            and lower(o.email) = lower(pi.user_metadata->>'email') and o.created_at < pi.created_at) as guest_orders
    from provider_identity pi
    join auth_identity ai on ai.id = pi.auth_identity_id and ai.deleted_at is null
    join customer cu on cu.id = ai.app_metadata->>'customer_id' and cu.deleted_at is null
   where pi.deleted_at is null and pi.provider in ('sedra_google', 'sedra_apple') and pi.user_metadata->>'email' is not null
     and coalesce((pi.user_metadata->>'email_authoritative')::boolean, false) = false
     and lower(cu.email) = lower(pi.user_metadata->>'email')
     and ((pi.provider = 'sedra_google' and lower(split_part(pi.user_metadata->>'email', '@', 2)) <> all(:gmail))
       or (pi.provider = 'sedra_apple' and lower(split_part(pi.user_metadata->>'email', '@', 2)) <> all(:apple)))`

const count = <T>(rows: T[], f: (r: T) => boolean) => rows.filter(f).length

/** Runs the audit; returns aggregates and hashed ids only. Throws on database errors (the caller logs and moves on). */
export async function auditProviderLinking(container: any) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const p = { gmail: GMAIL, apple: APPLE_OK }
  return pg.transaction(async (trx: any) => {
    await trx.raw("set transaction read only")
    const users = ((await trx.raw(NA_APP, p)).rows as any[]).filter((r) => !r.session_link)
    const userIds = [...new Set(users.map((r) => r.user_id))]
    const accepted = userIds.length ? ((await trx.raw(INVITES_ACCEPTED, { users: userIds })).rows as any[]) : []
    const registrations = userIds.length ? ((await trx.raw(REGISTRATION_USED, { users: userIds })).rows as any[]) : []
    const pending = (await trx.raw(INVITES_PENDING, p)).rows[0]?.n ?? 0
    const customers = (await trx.raw(NA_CUSTOMERS, p)).rows as any[]
    const by = (rows: any[], provider: string, how: string) => count(rows, (r) => r.provider.endsWith(provider) && r.how === how)
    const roles: Record<string, number> = {}
    for (const a of accepted) roles[a.role] = (roles[a.role] ?? 0) + 1
    return {
      note: "read-only; Google counts are 'not Gmail' (Workspace cannot be told apart); hashes are sha256(id)[0:12]",
      merchant_users: {
        created_by_non_authoritative: { google: by(users, "google", "created"), apple: by(users, "apple", "created") },
        linked_by_non_authoritative_email: { google: by(users, "google", "linked"), apple: by(users, "apple", "linked") },
        distinct_users: userIds.length,
        of_which_members: new Set(users.filter((r) => r.member).map((r) => r.user_id)).size,
        of_which_owners: new Set(users.filter((r) => r.owner).map((r) => r.user_id)).size,
        of_which_platform_admins: new Set(users.filter((r) => r.platform_admin).map((r) => r.user_id)).size,
        user_hashes: userIds.map(hashId),
      },
      invitations: {
        accepted_by_such_users_by_role: roles,
        accepted_hashes: accepted.map((a) => hashId(a.id)),
        pending_addressed_to_non_authoritative_emails: pending,
        registration_invitations_used_by_such_users: registrations.length,
        registration_hashes: registrations.map((r) => hashId(r.id)),
      },
      shoppers: {
        created_by_non_authoritative: { google: by(customers, "google", "created"), apple: by(customers, "apple", "created") },
        linked_by_non_authoritative_email: { google: by(customers, "google", "linked"), apple: by(customers, "apple", "linked") },
        guest_orders_possibly_claimed: customers.reduce((s, c) => s + (c.guest_orders ?? 0), 0),
        customer_hashes: [...new Set(customers.map((c) => c.customer_id))].map(hashId),
      },
    }
  })
}
