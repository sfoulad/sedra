import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { hashId } from "../lib/foulad/qa-metrics-audit"
import { TEST_IDENTITY_FLAG } from "../lib/foulad/production-metrics"
import { isSeedEmail, isTestEmail } from "../lib/foulad/test-accounts"
import { testBusinessSql } from "../lib/foulad/test-business"

/**
 * READ-ONLY report (owner request 2026-11-30) on noqat and arab-backup, which are REAL businesses: who is a genuine
 * person and who is an automated-test identity among their owners, team members, customers, invitations and
 * credentials. NOTHING is changed: every query runs inside one `set transaction read only` transaction that is rolled
 * back at the end, so Postgres itself refuses any write; each statement is limited to 20 seconds. Never fails a
 * deploy. Re-run by hand: `npx medusa exec ./src/scripts/real-business-qa-exposure-report-rerun.ts`.
 *
 * Classification of a person (classifyPerson):
 *  - qa:        reserved test email (or a legacy seeded address) and no Apple/Google sign-in;
 *  - genuine:   no test signal at all (ordinary email, or the private placeholder of an Apple/Google account);
 *  - ambiguous: mixed signals (a test flag or QA session with an ordinary email, a reserved email with Apple/Google
 *               sign-in) or no email to judge by.
 * Output: masked emails (see maskEmail: `j***@f*****.com`) and 12-character sha256 hashes only. No names, no raw ids.
 * Logged as one line per business plus one summary line, each prefixed "[sedra] real-business report".
 */
export const REPORTED_HANDLES = ["noqat", "arab-backup"] as const
export const PREFIX = "[sedra] real-business report"
const MAX_ROWS = 300
const CUST_LINK = "foulad_tenant_foulad_tenant_customer_customer"
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"

export type Klass = "genuine" | "qa" | "ambiguous"

/**
 * Masked email: `john@foulad.com` -> `j***@f*****.com`. The local part keeps its first character only when it has at
 * least 3 characters (a 1-2 character local part is never revealed: `***`). Every domain label except the top-level
 * one keeps its first character followed by a fixed `*****` (the length is not revealed); the TLD is kept.
 */
export function maskEmail(email: string | null | undefined): string | null {
  const e = String(email ?? "").trim().toLowerCase()
  if (!e) return null
  const at = e.lastIndexOf("@")
  if (at < 1 || at === e.length - 1) return "***"
  const local = e.slice(0, at)
  const labels = e.slice(at + 1).split(".")
  const tld = labels.length > 1 ? labels.pop()! : null
  const masked = labels.map((l) => (l.length > 1 ? `${l[0]}*****` : "*****"))
  return `${local.length >= 3 ? local[0] : ""}***@${[...masked, ...(tld ? [tld] : [])].join(".")}`
}

export function classifyPerson(p: { email?: string | null; flagged?: boolean; qa_session?: boolean; apple_or_google?: boolean }): { class: Klass; signals: string[] } {
  const email = String(p.email ?? "").trim().toLowerCase()
  const reserved = isTestEmail(email)
  const seed = !reserved && isSeedEmail(email)
  const signals = [...(reserved ? ["reserved_email"] : []), ...(seed ? ["legacy_seed_email"] : []), ...(p.flagged ? ["sedra_qa_identity"] : []), ...(p.qa_session ? ["qa_session"] : []), ...(p.apple_or_google ? ["apple_or_google_sign_in"] : [])]
  if (!email) return { class: "ambiguous", signals: [...signals, "no_email"] }
  if (reserved || seed) return { class: p.apple_or_google ? "ambiguous" : "qa", signals }
  if (p.flagged || p.qa_session) return { class: "ambiguous", signals }
  return { class: "genuine", signals }
}

/** Combines two classifications: both qa -> qa, both genuine -> genuine, anything else -> ambiguous. */
export const combine = (a: Klass, b: Klass): Klass => (a === b ? a : "ambiguous")
const day = (d: any) => (d ? new Date(d).toISOString().slice(0, 10) : null)
const flaggedSql = (alias: string) => `coalesce(${alias}.metadata->>'${TEST_IDENTITY_FLAG}', 'false') = 'true'`

/** User facts used for classification, by user id. */
export const userFacts = (idCol: string) => `
  (select u.email from "user" u where u.id = ${idCol} and u.deleted_at is null) as email,
  (select ${flaggedSql("u")} from "user" u where u.id = ${idCol}) as flagged,
  (exists (select 1 from foulad_app_session s where s.user_id = ${idCol} and s.provider = 'qa')
    or exists (select 1 from foulad_audit_log a where a.actor_id = ${idCol} and a.capability = 'auth.qa_session.create' and a.deleted_at is null)) as qa_session,
  exists (select 1 from foulad_app_identity ident where ident.user_id = ${idCol} and ident.provider in ('apple', 'google') and ident.deleted_at is null) as apple_or_google`

type Q = (sql: string, b?: any[]) => Promise<any[]>

function personOf(r: any, prefix = "") {
  const p = { email: r[`${prefix}email`], flagged: !!r[`${prefix}flagged`], qa_session: !!r[`${prefix}qa_session`], apple_or_google: !!r[`${prefix}apple_or_google`] }
  return r[`${prefix}account_exists`] === false ? { class: "ambiguous" as Klass, signals: ["account_missing"] } : classifyPerson(p)
}

async function businessReport(q: Q, handle: string) {
  const [t] = await q(`select id, handle, status, created_at from foulad_tenant where handle = ? and deleted_at is null`, [handle])
  if (!t) return { handle, exists: false }
  const id = t.id

  // Owners and team members (people), with how they were added.
  const members = await q(
    `select m.actor_id, m.role, m.vendor_id is not null as vendor_seat, m.created_at,
            (select count(*) from "user" u where u.id = m.actor_id and u.deleted_at is null) > 0 as account_exists,
            ${userFacts("m.actor_id")},
            inv.invited_by as inviter_id, inv.accepted_at,
            ${userFacts("inv.invited_by").replace(/ as (email|flagged|qa_session|apple_or_google)/g, " as inviter_$1")},
            exists (select 1 from foulad_vendor_application va where va.applicant_user_id = m.actor_id and va.status = 'approved'
                     and va.deleted_at is null and va.result->>'tenant_id' = m.tenant_id) as via_seller_application,
            exists (select 1 from foulad_onboarding_application oa where oa.tenant_id = m.tenant_id and oa.user_id = m.actor_id
                     and oa.deleted_at is null) as via_onboarding
       from foulad_tenant_member m
       left join lateral (select i.invited_by, i.accepted_at from foulad_invitation i
                           where i.tenant_id = m.tenant_id and i.accepted_by = m.actor_id and i.status = 'accepted' and i.deleted_at is null
                           order by i.accepted_at desc nulls last limit 1) inv on true
      where m.tenant_id = ? and m.actor_type = 'user' and m.deleted_at is null
      order by m.created_at, m.id limit ${MAX_ROWS}`, [id])
  const people = members.map((r: any) => {
    const c = personOf(r)
    const inviter = r.inviter_id ? classifyPerson({ email: r.inviter_email, flagged: r.inviter_flagged, qa_session: r.inviter_qa_session, apple_or_google: r.inviter_apple_or_google }) : null
    return {
      role: r.role, vendor_seat: !!r.vendor_seat, joined: day(r.created_at),
      added_via: r.inviter_id ? "invitation" : r.via_seller_application ? "seller_application" : r.via_onboarding ? "self_service_onboarding" : "direct",
      ...(inviter ? { invitation_accepted: day(r.accepted_at), inviter_class: inviter.class, inviter_hash: hashId(r.inviter_id) } : {}),
      class: c.class, signals: c.signals, email: maskEmail(r.email), user_hash: hashId(r.actor_id),
    }
  })
  const owners = people.filter((p: any) => p.role === "owner")
  const team = people.filter((p: any) => p.role !== "owner")

  // Customers linked to the business.
  const customers = (await q(
    `select cu.id, cu.email, cu.has_account, cu.created_at, ${flaggedSql("cu")} as flagged,
            (select count(*)::int from "order" o join ${SC_LINK} l2 on l2.sales_channel_id = o.sales_channel_id and l2.deleted_at is null
              where l2.foulad_tenant_id = l.foulad_tenant_id and o.customer_id = cu.id and o.deleted_at is null and o.is_draft_order = false) as orders
       from ${CUST_LINK} l join customer cu on cu.id = l.customer_id and cu.deleted_at is null
      where l.foulad_tenant_id = ? and l.deleted_at is null
      order by cu.created_at, cu.id limit ${MAX_ROWS}`, [id])).map((r: any) => {
    const c = classifyPerson({ email: r.email, flagged: r.flagged })
    return { has_account: !!r.has_account, email: maskEmail(r.email), created: day(r.created_at), orders: Number(r.orders ?? 0), class: c.class, signals: c.signals, customer_hash: hashId(r.id) }
  })

  // Pending and accepted invitations.
  const invitations = (await q(
    `select i.id, i.email as invitee_email, i.status, i.role, i.created_at, i.accepted_at, i.expires_at, i.invited_by, i.accepted_by,
            ${userFacts("i.invited_by")}
       from foulad_invitation i where i.tenant_id = ? and i.deleted_at is null and i.status in ('pending', 'accepted')
      order by i.created_at, i.id limit ${MAX_ROWS}`, [id])).map((r: any) => {
    const inviter = classifyPerson(r)
    const invitee = classifyPerson({ email: r.invitee_email })
    return {
      status: r.status, ...(r.status === "pending" && r.expires_at && new Date(r.expires_at) < new Date() ? { expired: true } : {}),
      role: r.role, created: day(r.created_at), accepted: day(r.accepted_at), inviter_class: inviter.class, inviter_hash: r.invited_by ? hashId(r.invited_by) : null,
      invitee_email: maskEmail(r.invitee_email), invitee_class: r.invitee_email ? invitee.class : "ambiguous", class: r.invitee_email ? combine(inviter.class, invitee.class) : "ambiguous", invitation_hash: hashId(r.id),
    }
  })

  // API clients and AI connections seated on the business.
  const creds = await q(
    `select ac.id, ac.kind, ac.status, ac.created_at, ac.expires_at, ac.test_identity, ac.scopes->'connected' is not null as ai_connection,
            coalesce(ac.scopes->'connected'->>'authorized_by', ac.created_by) as issuer_id,
            ${userFacts("coalesce(ac.scopes->'connected'->>'authorized_by', ac.created_by)")}
       from foulad_api_client ac
      where ac.deleted_at is null and exists (select 1 from foulad_tenant_member m where m.tenant_id = ? and m.actor_type = 'api_client'
                                               and m.actor_id = ac.id and m.deleted_at is null)
      order by ac.created_at, ac.id limit ${MAX_ROWS}`, [id])
  const seats = creds.length
    ? await q(`select m.actor_id, t.id as tenant_id, ${testBusinessSql("t")} as test_business from foulad_tenant_member m join foulad_tenant t on t.id = m.tenant_id
                where m.actor_type = 'api_client' and m.deleted_at is null and t.deleted_at is null and m.actor_id in (${creds.map(() => "?").join(", ")})`, creds.map((c: any) => c.id))
    : []
  const credentials = creds.map((r: any) => {
    const issuer = r.issuer_id ? classifyPerson(r) : { class: "ambiguous" as Klass, signals: ["no_issuer"] }
    const own = seats.filter((s: any) => s.actor_id === r.id).map((s: any) => ({ tenant_hash: hashId(s.tenant_id), test_business: !!s.test_business }))
    const status = r.status !== "active" ? "revoked" : r.expires_at && new Date(r.expires_at) < new Date() ? "expired" : "active"
    return {
      kind: r.kind, ai_connection: !!r.ai_connection, status, created: day(r.created_at), test_identity: !!r.test_identity,
      issuer_class: issuer.class, issuer_hash: r.issuer_id ? hashId(r.issuer_id) : null, seats: own,
      // A test_identity credential is QA unless a genuine person issued it; otherwise the issuer decides.
      class: (r.test_identity ? (issuer.class === "genuine" ? "ambiguous" : "qa") : issuer.class) as Klass, credential_hash: hashId(r.id),
    }
  })

  const count = (xs: any[]) => xs.reduce((m: Record<Klass, number>, x: any) => ((m[x.class as Klass] += 1), m), { genuine: 0, qa: 0, ambiguous: 0 })
  return {
    handle, exists: true, tenant_hash: hashId(id), status: t.status, created: day(t.created_at),
    truncated_at: MAX_ROWS,
    summary: { owners: count(owners), team_members: count(team), customers: count(customers), invitations: count(invitations), credentials: count(credentials) },
    owners, team_members: team, customers, invitations, credentials,
  }
}

/** Runs the report inside a read-only transaction that is always rolled back. `pg` is the knex connection. */
export async function realBusinessReport(pg: any, handles: readonly string[] = REPORTED_HANDLES) {
  const trx = await pg.transaction()
  try {
    await trx.raw("set transaction read only")
    // Bound every statement: a slow query fails (and is reported) instead of holding the deploy.
    await trx.raw("set local statement_timeout = '20s'")
    const q: Q = async (sql, b = []) => (await trx.raw(sql, b)).rows
    const businesses: any[] = []
    for (const h of handles) {
      try {
        businesses.push(await businessReport(q, h))
      } catch (e: any) {
        // A failed statement aborts the transaction: report it and stop (the rest would fail the same way).
        businesses.push({ handle: h, error: String(e?.code ?? e?.name ?? "Error").slice(0, 40) })
        break
      }
    }
    return businesses
  } finally {
    await trx.rollback().catch(() => undefined)
  }
}

export default async function realBusinessQaExposureReport({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const businesses = await realBusinessReport(container.resolve(ContainerRegistrationKeys.PG_CONNECTION))
    for (const b of businesses) log.info(`${PREFIX} ${b.handle} (read only, nothing changed): ${JSON.stringify(b)}`)
    log.info(`${PREFIX} summary (genuine / qa / ambiguous): ${JSON.stringify(businesses.map((b: any) => ({ handle: b.handle, exists: b.exists ?? null, ...(b.error ? { error: b.error } : {}), ...(b.summary ?? {}) })))}`)
  } catch (e: any) {
    log.warn(`${PREFIX} skipped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
