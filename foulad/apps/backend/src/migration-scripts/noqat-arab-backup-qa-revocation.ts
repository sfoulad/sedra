import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { insertMigrationAudit, type AuditInserter } from "../lib/foulad/migration-audit"
import { hashId } from "../lib/foulad/qa-metrics-audit"
import { isPermanentQaBusiness, permanentQaEntry } from "../lib/foulad/onboarding/qa-permanent"
import { TEST_IDENTITY_FLAG } from "../lib/foulad/production-metrics"
import { isSeedEmail, isTestEmail } from "../lib/foulad/test-accounts"
import { testBusinessSql } from "../lib/foulad/test-business"
import { classifyPerson, userFacts, type Klass } from "./real-business-qa-exposure-report"

/**
 * One-time, owner-approved clean-up of noqat and arab-backup (owner decision 2026-11-30: "Noqat and Arab Backup will
 * not migrate to Sedra. Revoke confirmed QA credentials and memberships, then prepare both businesses for archival.
 * Preserve genuine owners, customers and historical records. Do not delete customer accounts.").
 *
 * Per business, in ONE transaction (all changes and their audit rows commit together, or nothing does):
 *  - team and owner seats of CONFIRMED QA identities are removed (soft: deleted_at is set, the row is kept);
 *  - CONFIRMED QA credentials are revoked (status active -> revoked, like the product's revoke; never deleted). A QA
 *    credential that also holds a seat on a PERMANENT QA business (qa-shop, qa-market, qa-sedra-app-1) is NOT revoked,
 *    because its status is global: only its seat on this business is removed (its own cap). A QA credential seated on
 *    any other business is left untouched and reported as ambiguous;
 *  - CONFIRMED QA pending invitations are revoked (pending -> revoked, like team.invitations.revoke).
 * One audit row per change (channel migration.qa), in the same transaction.
 *
 * CONFIRMED QA person (decidePerson): the account exists, its email is a RESERVED test address (isTestEmail; production
 * QA and developer sign-ins accept nothing else), it has no Apple or Google sign-in, and it holds no seat on a real
 * business other than noqat / arab-backup. A legacy seeded address (e.g. the arab-backup demo owner, *.demo) is
 * AMBIGUOUS, never confirmed. A person with no test signal at all is genuine. Ambiguous and genuine people, and
 * everything they hold, are left untouched and only counted (ambiguous ones with hash and reasons).
 * CONFIRMED QA credential (decideCredential): its creator (created_by) and its authorizer (scopes.connected.authorized_by)
 * are confirmed QA people (when both are recorded, BOTH must be), or it is a test credential (test_identity / issued in
 * a QA session) with neither; never one with a seat on foulad-store, midad-store or foulad-market. The revoke UPDATE
 * re-checks that the credential has no live seat outside noqat / arab-backup, so a seat added meanwhile blocks it.
 * OWNER EXCEPTION (OWNER_EXCEPTIONS, owner decision 2026-11-30): the one active, ambiguous noqat credential with hash
 * 74b08dbabff6 (issued by the legacy seeded identity) is revoked too, with audit reason
 * owner_decision_2026-11-30_legacy_seed_credential; it must be seated on noqat alone. Revoke only, never deleted. CONFIRMED QA invitation (decideInvitation): pending, reserved invitee email, confirmed QA inviter.
 *
 * Never changed: customers (genuine or QA, their accounts and links), orders, accepted invitations, user accounts,
 * the business status, domains, settings, sales channels, publishable keys, payment settings, and every other business.
 * If removing the QA owner leaves a business without any owner (noqat), the seat is still removed, `ownerless: true` is
 * logged and nobody is added.
 *
 * Exact plan: the plan computed at apply time must equal EXPECTED_PLAN (the production plan log, plus the owner
 * exception) in every category, or NOTHING is changed for that business (refused: differs_from_plan, with the
 * categories). If any row stopped matching between the read and its update, the whole business is rolled back
 * (refused: changed_during_apply). A business with nothing left to do logs nothing_to_do.
 * Archival readiness: after the changes (the current state in plan mode) a separate read-only transaction reports what
 * remains (owners, members, credentials, customers, open orders, domains, publishable keys) and what an archive step
 * would change. Nothing is archived here.
 *
 * TWO PHASES (Core decision on #93). This run-once script is PLAN ONLY: it computes and logs the planned changes,
 * ambiguous items, plan check and archival readiness inside a READ-ONLY transaction that is rolled back, and writes
 * nothing (log marker "[sedra] PLAN noqat/arab-backup"; it ran in production after #93). Phase 2 is the separate
 * run-once script noqat-arab-backup-qa-apply.ts, which calls runAndLog(container, { apply: true }) (log marker
 * "[sedra] APPLY noqat/arab-backup").
 *
 * Idempotent (a removed seat, revoked credential or revoked invitation is no longer selected). The log is aggregate
 * only: counts, reasons and 12-character hashes; no emails, names, raw ids or tokens. Never fails a deploy. Re-run the plan by hand:
 * `npx medusa exec ./src/scripts/noqat-arab-backup-qa-revocation-rerun.ts` (plan only, like this script).
 */
export const APPROVAL = "owner decision 2026-11-30 (noqat, arab-backup: revoke QA, prepare for archival)"
export const PLAN_PREFIX = "[sedra] PLAN noqat/arab-backup QA revocation"
export const APPLY_PREFIX = "[sedra] APPLY noqat/arab-backup QA revocation"
export const TARGET_HANDLES = ["noqat", "arab-backup"] as const
/** Businesses this script must never touch, whatever the data says. */
export const PROTECTED_HANDLES = ["foulad-store", "midad-store", "foulad-market"] as const
type Target = (typeof TARGET_HANDLES)[number]
/**
 * credentials = revocations (owner exceptions included); credential_seats = seat-only removals (QA credentials also
 * seated on a permanent QA business); exceptions = owner-approved revocations of non-QA credentials (OWNER_EXCEPTIONS).
 */
export type Bound = { owner_seats: number; team_seats: number; invitations: number; credentials: number; credential_seats: number; exceptions: number }
/**
 * The EXACT plan the production plan phase logged ("[sedra] PLAN noqat/arab-backup", after #93), as approved by the
 * owner on 2026-11-30, plus the owner's credential exception on noqat. Applying requires the plan computed at apply
 * time to equal this, category by category; any difference changes nothing for that business (differs_from_plan).
 */
export const EXPECTED_PLAN: Record<Target, Bound> = {
  noqat: { owner_seats: 1, team_seats: 123, invitations: 0, credentials: 1, credential_seats: 0, exceptions: 1 },
  "arab-backup": { owner_seats: 1, team_seats: 0, invitations: 0, credentials: 1, credential_seats: 0, exceptions: 0 },
}
/**
 * Owner decision 2026-11-30 (explicit): revoke the active noqat credential issued by the legacy seeded identity, which
 * the plan reported as ambiguous (issuer_legacy_seed_email). Matched by the same 12-character hash the plan logged
 * (hashId), on noqat only, only while it is active, ambiguous and seated on noqat alone. Revoke only; never deleted.
 */
export const OWNER_EXCEPTIONS: ReadonlyArray<{ handle: Target; credential_hash: string; reason: string }> = [
  { handle: "noqat", credential_hash: "74b08dbabff6", reason: "owner_decision_2026-11-30_legacy_seed_credential" },
]
const ACTOR_ID = "migration:noqat-arab-backup-qa-revocation"
const CHANNEL = "migration.qa"
const MAX_ROWS = 2000
const CUST_LINK = "foulad_tenant_foulad_tenant_customer_customer"
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"
const KEY_LINK = "foulad_tenant_foulad_tenant_api_key_api_key"

export type PersonFacts = {
  account_exists: boolean
  email: string | null
  flagged: boolean
  qa_session: boolean
  apple_or_google: boolean
  other_real_business: boolean
}
export type PersonDecision = { class: Klass; reasons: string[]; evidence: string[] }

/** Strict person classification (exported for tests). Only "qa" is ever acted on. */
export function decidePerson(p: PersonFacts): PersonDecision {
  const email = String(p.email ?? "").trim().toLowerCase()
  const evidence = [...(isTestEmail(email) ? ["reserved_email"] : []), ...(p.flagged ? ["sedra_qa_identity"] : []), ...(p.qa_session ? ["qa_session"] : [])]
  if (!p.account_exists) return { class: "ambiguous", reasons: ["account_missing"], evidence }
  const base = classifyPerson(p)
  if (base.class === "genuine") return { class: "genuine", reasons: [], evidence }
  const reasons: string[] = []
  if (!email) reasons.push("no_email")
  else if (!isTestEmail(email)) reasons.push(isSeedEmail(email) ? "legacy_seed_email" : "email_not_reserved")
  if (p.apple_or_google) reasons.push("apple_or_google_sign_in")
  if (p.other_real_business) reasons.push("member_of_other_real_business")
  return reasons.length ? { class: "ambiguous", reasons, evidence } : { class: "qa", reasons: [], evidence }
}

export type Seat = { tenant_id: string; handle: string | null }
export type CredentialFacts = {
  id: string
  member_id: string
  status: string
  test_identity: boolean
  qa_session_issued: boolean
  /** created_by and scopes.connected.authorized_by, when present (one entry when they are the same person). */
  issuers: { role: "issuer" | "authorizer"; person: PersonFacts }[]
  seats: Seat[]
}
export type CredentialDecision = PersonDecision & { action: "revoke" | "remove_seat" | "none" }

/** Credential decision for the business `tenantId` (exported for tests). */
export function decideCredential(c: CredentialFacts, tenantId: string): CredentialDecision {
  const testCredential = c.test_identity || c.qa_session_issued
  const evidence = [...(c.test_identity ? ["test_identity"] : []), ...(c.qa_session_issued ? ["issued_in_qa_session"] : [])]
  // Issuer rule: when both the creator and the authorizer are recorded, BOTH must be confirmed QA.
  const issuers = c.issuers.map((i) => ({ role: i.role, d: decidePerson(i.person) }))
  let klass: Klass
  const reasons: string[] = []
  if (!issuers.length) {
    klass = testCredential ? "qa" : "ambiguous"
    if (!testCredential) reasons.push("no_issuer")
    else evidence.push("no_issuer")
  } else if (issuers.every((i) => i.d.class === "qa")) {
    klass = "qa"
    for (const i of issuers) evidence.push(`${i.role}_confirmed_qa`)
  } else if (issuers.every((i) => i.d.class === "genuine")) {
    klass = testCredential ? "ambiguous" : "genuine"
    if (testCredential) reasons.push("test_credential_with_genuine_issuer")
  } else {
    klass = "ambiguous"
    for (const i of issuers) {
      if (i.d.class === "genuine") reasons.push(`${i.role}_genuine`)
      else if (i.d.class === "ambiguous") reasons.push(...i.d.reasons.map((r) => `${i.role}_${r}`))
    }
  }
  if (c.seats.some((s) => (PROTECTED_HANDLES as readonly string[]).includes(String(s.handle)))) {
    if (klass !== "genuine") { klass = "ambiguous"; reasons.push("seat_on_protected_business") }
  }
  const elsewhere = c.seats.filter((s) => s.tenant_id !== tenantId && !(TARGET_HANDLES as readonly string[]).includes(String(s.handle)))
  const onPermanentQa = elsewhere.filter((s) => permanentQaEntry({ id: s.tenant_id, handle: s.handle }) !== null)
  // Seated on a business that is neither noqat / arab-backup nor a permanent QA business: not ours to touch.
  if (klass === "qa" && onPermanentQa.length < elsewhere.length) { klass = "ambiguous"; reasons.push("seat_on_non_qa_business") }
  if (klass !== "qa") return { class: klass, reasons, evidence, action: "none" }
  if (c.status !== "active") return { class: "qa", reasons: [], evidence, action: "none" }
  return { class: "qa", reasons: onPermanentQa.length ? ["seated_on_permanent_qa_business"] : [], evidence, action: onPermanentQa.length ? "remove_seat" : "revoke" }
}

export type InvitationFacts = { id: string; invitee_email: string | null; inviter: PersonFacts | null }
/** Pending invitation decision (exported for tests). */
export function decideInvitation(i: InvitationFacts): PersonDecision {
  if (!i.invitee_email) return { class: "ambiguous", reasons: ["no_invitee_email"], evidence: [] }
  const inviteeReserved = isTestEmail(i.invitee_email)
  const inviter = i.inviter ? decidePerson(i.inviter) : null
  const evidence = inviteeReserved ? ["reserved_invitee_email"] : []
  if (!inviter) return { class: "ambiguous", reasons: ["inviter_missing"], evidence }
  if (inviteeReserved && inviter.class === "qa") return { class: "qa", reasons: [], evidence: [...evidence, "inviter_confirmed_qa"] }
  if (!inviteeReserved && !isSeedEmail(i.invitee_email) && inviter.class === "genuine") return { class: "genuine", reasons: [], evidence }
  return {
    class: "ambiguous",
    reasons: [...(inviteeReserved ? [] : [isSeedEmail(i.invitee_email) ? "invitee_legacy_seed_email" : "invitee_email_not_reserved"]), ...(inviter.class === "qa" ? [] : [`inviter_${inviter.class}`, ...inviter.reasons.map((r) => `inviter_${r}`)])],
    evidence,
  }
}

type Q = (sql: string, b?: any[]) => Promise<any[]>

const otherRealSql = (idCol: string) => `
  exists (select 1 from foulad_tenant_member om join foulad_tenant ot on ot.id = om.tenant_id and ot.deleted_at is null
           where om.actor_type = 'user' and om.actor_id = ${idCol} and om.deleted_at is null
             and ot.handle not in (${TARGET_HANDLES.map((h) => `'${h}'`).join(", ")}) and not ${testBusinessSql("ot")}) as other_real_business`
const personSql = (idCol: string) => `
  (select count(*) from "user" u where u.id = ${idCol} and u.deleted_at is null) > 0 as account_exists,
  ${userFacts(idCol)},
  ${otherRealSql(idCol)}`
const person = (r: any, p = ""): PersonFacts => ({ account_exists: !!r[`${p}account_exists`], email: r[`${p}email`] ?? null, flagged: !!r[`${p}flagged`], qa_session: !!r[`${p}qa_session`], apple_or_google: !!r[`${p}apple_or_google`], other_real_business: !!r[`${p}other_real_business`] })
/** personSql with every output column prefixed (two people in one row). */
const personSqlAs = (idCol: string, p: string) => personSql(idCol).replace(/ as (account_exists|email|flagged|qa_session|apple_or_google|other_real_business)\b/g, ` as ${p}$1`)

export async function loadMembers(q: Q, tenantId: string) {
  const rows = await q(
    `select m.id, m.actor_id, m.role, ${personSql("m.actor_id")}
       from foulad_tenant_member m
      where m.tenant_id = ? and m.actor_type = 'user' and m.deleted_at is null
      order by m.created_at, m.id limit ${MAX_ROWS}`, [tenantId])
  return rows.map((r: any) => ({ id: r.id as string, actor_id: r.actor_id as string, role: r.role as string, decision: decidePerson(person(r)) }))
}

export async function loadCredentials(q: Q, tenantId: string) {
  const authorizer = "(ac.scopes->'connected'->>'authorized_by')"
  const rows = await q(
    `select m.id as member_id, ac.id, ac.status, ac.expires_at, ac.test_identity, (ac.scopes->>'issued_in_qa_session') is not null as qa_session_issued,
            ac.created_by as creator_id, ${personSqlAs("ac.created_by", "creator_")},
            ${authorizer} as authorizer_id, ${personSqlAs(authorizer, "authorizer_")}
       from foulad_tenant_member m join foulad_api_client ac on ac.id = m.actor_id and ac.deleted_at is null
      where m.tenant_id = ? and m.actor_type = 'api_client' and m.deleted_at is null
      order by ac.created_at, ac.id limit ${MAX_ROWS}`, [tenantId])
  const seats = rows.length
    ? await q(`select m.actor_id, t.id as tenant_id, t.handle from foulad_tenant_member m join foulad_tenant t on t.id = m.tenant_id and t.deleted_at is null
                where m.actor_type = 'api_client' and m.deleted_at is null and m.actor_id in (${rows.map(() => "?").join(", ")})`, rows.map((r: any) => r.id))
    : []
  return rows.map((r: any) => {
    const facts: CredentialFacts = {
      id: r.id, member_id: r.member_id, status: r.status, test_identity: !!r.test_identity, qa_session_issued: !!r.qa_session_issued,
      issuers: [
        ...(r.creator_id ? [{ role: "issuer" as const, person: person(r, "creator_") }] : []),
        ...(r.authorizer_id && r.authorizer_id !== r.creator_id ? [{ role: "authorizer" as const, person: person(r, "authorizer_") }] : []),
      ],
      seats: seats.filter((s: any) => s.actor_id === r.id).map((s: any) => ({ tenant_id: s.tenant_id, handle: s.handle ?? null })),
    }
    const expired = r.status === "active" && r.expires_at && new Date(r.expires_at) < new Date()
    return { facts, expired: !!expired, decision: decideCredential(facts, tenantId) }
  })
}

export async function loadPendingInvitations(q: Q, tenantId: string) {
  const rows = await q(
    `select i.id, i.email as invitee_email, i.invited_by, ${personSql("i.invited_by")}
       from foulad_invitation i
      where i.tenant_id = ? and i.deleted_at is null and i.status = 'pending'
      order by i.created_at, i.id limit ${MAX_ROWS}`, [tenantId])
  return rows.map((r: any) => {
    const facts: InvitationFacts = { id: r.id, invitee_email: r.invitee_email ?? null, inviter: r.invited_by ? person(r) : null }
    return { id: r.id as string, decision: decideInvitation(facts) }
  })
}

const tally = (xs: { decision: { class: Klass } }[]) => xs.reduce((m: Record<Klass, number>, x) => ((m[x.decision.class] += 1), m), { genuine: 0, qa: 0, ambiguous: 0 })
const ambiguousOf = (xs: { decision: PersonDecision }[], id: (x: any) => string) => xs.filter((x) => x.decision.class === "ambiguous").map((x) => ({ hash: hashId(id(x)), reasons: x.decision.reasons }))

export type BusinessResult = {
  handle: string
  exists: boolean
  tenant_hash?: string
  dry_run: boolean
  refused?: "differs_from_plan" | "changed_during_apply" | "protected_or_qa_business" | "too_many_rows"
  nothing_to_do?: boolean
  differs?: (keyof Bound)[]
  error?: string
  planned?: Bound
  expected?: Bound
  applied?: { owner_seats_removed: number; team_seats_removed: number; credentials_revoked: number; exceptions_revoked: number; credential_seats_removed: number; invitations_revoked: number; audit_rows: number }
  changed_meanwhile?: number
  ownerless?: boolean
  owners_remaining?: Record<Klass, number>
  untouched?: Record<string, unknown>
  ambiguous?: Record<string, { hash: string; reasons: string[] }[]>
  removed_hashes?: Record<string, string[]>
}

/** Plan mode unless `apply: true` is passed explicitly (only a separate, owner-merged follow-up script does that). */
export async function cleanUpBusiness(pg: any, handle: Target, opts: { apply?: boolean; insertAudit?: AuditInserter; expected?: Partial<Record<Target, Bound>>; exceptions?: typeof OWNER_EXCEPTIONS } = {}): Promise<BusinessResult> {
  const dryRun = opts.apply !== true, insertAudit = opts.insertAudit ?? insertMigrationAudit, expected = opts.expected?.[handle] ?? EXPECTED_PLAN[handle]
  const exceptions = (opts.exceptions ?? OWNER_EXCEPTIONS).filter((e) => e.handle === handle)
  if (!(TARGET_HANDLES as readonly string[]).includes(handle)) return { handle, exists: false, dry_run: dryRun, refused: "protected_or_qa_business" }
  const trx = await pg.transaction()
  let committed = false
  try {
    if (dryRun) await trx.raw("set transaction read only")
    await trx.raw("set local statement_timeout = '30s'")
    const q: Q = async (sql, b = []) => (await trx.raw(sql, b)).rows
    const [t] = await q(`select id, handle, settings from foulad_tenant where handle = ? and deleted_at is null`, [handle])
    if (!t) return { handle, exists: false, dry_run: dryRun }
    const out: BusinessResult = { handle, exists: true, tenant_hash: hashId(t.id), dry_run: dryRun, expected }
    // Belt and braces: never a protected or QA business, whatever the handle list says.
    if ((PROTECTED_HANDLES as readonly string[]).includes(t.handle) || isPermanentQaBusiness(t) || /^qa-/.test(t.handle)) return { ...out, refused: "protected_or_qa_business" }

    const members = await loadMembers(q, t.id)
    const creds = await loadCredentials(q, t.id)
    const invites = await loadPendingInvitations(q, t.id)
    if ([members, creds, invites].some((xs) => xs.length >= MAX_ROWS)) return { ...out, refused: "too_many_rows" }
    const acceptedHistory = (await q(`select count(*)::int as n from foulad_invitation where tenant_id = ? and deleted_at is null and status <> 'pending'`, [t.id]))[0]?.n ?? 0

    const qaOwners = members.filter((m) => m.role === "owner" && m.decision.class === "qa")
    const qaTeam = members.filter((m) => m.role !== "owner" && m.decision.class === "qa")
    // Owner-approved exception: a specific ambiguous credential on this business, by its logged hash. Active, and seated
    // on this business only; otherwise it is not taken (and the plan then differs from the expected one).
    const exceptional = creds.filter((c) => {
      const e = exceptions.find((x) => x.credential_hash === hashId(c.facts.id))
      return !!e && c.decision.class === "ambiguous" && c.decision.action === "none" && c.facts.status === "active" && c.facts.seats.every((s) => s.tenant_id === t.id)
    })
    const exceptionReason = (id: string) => exceptions.find((x) => x.credential_hash === hashId(id))!.reason
    const revoke = [...creds.filter((c) => c.decision.action === "revoke"), ...exceptional]
    const seatOnly = creds.filter((c) => c.decision.action === "remove_seat")
    const qaInvites = invites.filter((i) => i.decision.class === "qa")
    out.planned = {
      owner_seats: qaOwners.length, team_seats: qaTeam.length, invitations: qaInvites.length,
      credentials: revoke.length, credential_seats: seatOnly.length, exceptions: exceptional.length,
    }
    const owners = members.filter((m) => m.role === "owner")
    const remainingOwners = owners.filter((m) => m.decision.class !== "qa")
    out.ownerless = remainingOwners.length === 0
    out.owners_remaining = tally(remainingOwners)
    out.untouched = {
      owners: tally(remainingOwners),
      team_members: tally(members.filter((m) => m.role !== "owner" && m.decision.class !== "qa")),
      credentials: {
        ...tally(creds.filter((c) => c.decision.action === "none" && !exceptional.includes(c))),
        qa_already_revoked: creds.filter((c) => c.decision.class === "qa" && c.facts.status !== "active").length,
        genuine_active: creds.filter((c) => c.decision.class === "genuine" && c.facts.status === "active").length,
        genuine_revoked: creds.filter((c) => c.decision.class === "genuine" && c.facts.status !== "active").length,
      },
      pending_invitations: tally(invites.filter((i) => i.decision.class !== "qa")),
      accepted_or_closed_invitations: acceptedHistory,
      customers_and_orders: "not read or written by the clean-up (see archival readiness)",
    }
    out.ambiguous = {
      owners: ambiguousOf(owners, (m) => m.actor_id),
      team_members: ambiguousOf(members.filter((m) => m.role !== "owner"), (m) => m.actor_id),
      credentials: ambiguousOf(creds.filter((c) => !exceptional.includes(c)), (c) => c.facts.id),
      owner_exceptions: exceptional.map((c) => ({ hash: hashId(c.facts.id), reasons: [exceptionReason(c.facts.id), ...c.decision.reasons] })),
      invitations: ambiguousOf(invites, (i) => i.id),
    }
    // Nothing left to do (already applied): not a refusal.
    if ((Object.keys(out.planned) as (keyof Bound)[]).every((k) => out.planned![k] === 0)) return { ...out, nothing_to_do: true }
    // The plan must be EXACTLY the approved one, category by category.
    const differs = (Object.keys(expected) as (keyof Bound)[]).filter((k) => out.planned![k] !== expected[k])
    if (differs.length) return { ...out, refused: "differs_from_plan", differs }
    if (dryRun) return out

    const applied = { owner_seats_removed: 0, team_seats_removed: 0, credentials_revoked: 0, exceptions_revoked: 0, credential_seats_removed: 0, invitations_revoked: 0, audit_rows: 0 }
    const removed: Record<string, string[]> = { owner_seats: [], team_seats: [], credentials_revoked: [], credential_seats: [], invitations: [] }
    let meanwhile = 0
    const audit = async (capability: string, action_class: "write" | "sensitive", input: Record<string, unknown>, result: Record<string, unknown>) => {
      await insertAudit(trx, { actor_id: ACTOR_ID, tenant_id: t.id, capability, action_class, channel: CHANNEL, input_redacted: { ...input, approval: APPROVAL }, result_summary: result })
      applied.audit_rows++
    }
    // Soft removal: the seat row is kept (deleted_at set), conditional on still being live and on THIS business.
    const removeSeat = async (memberId: string) =>
      (await trx.raw(`update foulad_tenant_member set deleted_at = now(), updated_at = now() where id = ? and tenant_id = ? and deleted_at is null`, [memberId, t.id])).rowCount > 0

    for (const m of [...qaOwners, ...qaTeam]) {
      if (!(await removeSeat(m.id))) { meanwhile++; continue }
      await audit("team.members.remove", "write", { member_id: m.id, actor_type: "user", user_id: m.actor_id, role: m.role, evidence: m.decision.evidence }, { removed: true, soft: true, ...(m.role === "owner" && out.ownerless ? { ownerless: true } : {}) })
      if (m.role === "owner") { applied.owner_seats_removed++; removed.owner_seats.push(hashId(m.actor_id)) } else { applied.team_seats_removed++; removed.team_seats.push(hashId(m.actor_id)) }
    }
    for (const c of revoke) {
      const isException = exceptional.includes(c)
      // The product's revoke: status active -> revoked and any pending authorization cleared. Never deleted. Race guard,
      // re-checked inside the UPDATE: no live seat on any business other than noqat / arab-backup (an exception: other
      // than this business), so a seat added since the read blocks the revoke.
      const allowed = isException ? [t.id] : null
      const r = await trx.raw(
        `update foulad_api_client set status = 'revoked', updated_at = now(),
                scopes = case when coalesce(scopes->'pending', 'null'::jsonb) <> 'null'::jsonb then jsonb_set(scopes, '{pending}', 'null'::jsonb) else scopes end
          where id = ? and status = 'active' and deleted_at is null
            and not exists (select 1 from foulad_tenant_member sm join foulad_tenant st on st.id = sm.tenant_id and st.deleted_at is null
                             where sm.actor_type = 'api_client' and sm.actor_id = foulad_api_client.id and sm.deleted_at is null
                               and ${allowed ? "st.id <> ?" : `st.handle not in (${TARGET_HANDLES.map((h) => `'${h}'`).join(", ")})`})`,
        allowed ? [c.facts.id, t.id] : [c.facts.id])
      if (!r.rowCount) { meanwhile++; continue }
      await audit("api_clients.revoke", "sensitive",
        { id: c.facts.id, evidence: c.decision.evidence, seats: c.facts.seats.length, ...(isException ? { reason: exceptionReason(c.facts.id), classification: "ambiguous", classification_reasons: c.decision.reasons } : {}) },
        { status: "revoked", previous_status: "active", ...(isException ? { owner_exception: true } : {}) })
      applied.credentials_revoked++
      if (isException) applied.exceptions_revoked++
      removed.credentials_revoked.push(hashId(c.facts.id))
    }
    for (const c of seatOnly) {
      if (!(await removeSeat(c.facts.member_id))) { meanwhile++; continue }
      await audit("team.members.remove", "write", { member_id: c.facts.member_id, actor_type: "api_client", api_client_id: c.facts.id, evidence: c.decision.evidence }, { removed: true, soft: true, credential_status_unchanged: true, reason: "seated_on_permanent_qa_business" })
      applied.credential_seats_removed++
      removed.credential_seats.push(hashId(c.facts.id))
    }
    for (const i of qaInvites) {
      const r = await trx.raw(`update foulad_invitation set status = 'revoked', updated_at = now() where id = ? and tenant_id = ? and status = 'pending' and deleted_at is null`, [i.id, t.id])
      if (!r.rowCount) { meanwhile++; continue }
      await audit("team.invitations.revoke", "write", { invitation_id: i.id, evidence: i.decision.evidence }, { status: "revoked", previous_status: "pending" })
      applied.invitations_revoked++
      removed.invitations.push(hashId(i.id))
    }
    // All or nothing: if anything changed between the read and the update (a row no longer matched, e.g. a new seat
    // blocked a revoke), the applied result would differ from the approved plan, so the whole business is rolled back.
    if (meanwhile) return { ...out, refused: "changed_during_apply", changed_meanwhile: meanwhile }
    await trx.commit()
    committed = true
    return { ...out, applied, changed_meanwhile: 0, removed_hashes: removed }
  } finally {
    if (!committed) await trx.rollback().catch(() => undefined)
  }
}

/** Runs `fn` inside a savepoint: a failing section is reported as {error} without aborting the others. */
async function section<T>(trx: any, name: string, fn: () => Promise<T>): Promise<T | { error: string }> {
  await trx.raw(`savepoint ${name}`)
  try {
    const v = await fn()
    await trx.raw(`release savepoint ${name}`)
    return v
  } catch (e: any) {
    await trx.raw(`rollback to savepoint ${name}`).catch(() => undefined)
    return { error: String(e?.code ?? e?.name ?? "Error").slice(0, 40) }
  }
}

/** Read-only archival readiness of one business (always rolled back). Nothing is archived. */
export async function archivalReadiness(pg: any, handle: string) {
  const trx = await pg.transaction()
  try {
    await trx.raw("set transaction read only")
    await trx.raw("set local statement_timeout = '20s'")
    const q: Q = async (sql, b = []) => (await trx.raw(sql, b)).rows
    const [t] = await q(`select id, status, mode, settings, domains, created_at from foulad_tenant where handle = ? and deleted_at is null`, [handle])
    if (!t) return { handle, exists: false }
    const settings = typeof t.settings === "string" ? JSON.parse(t.settings || "{}") : t.settings ?? {}
    const people = await section(trx, "sp_people", async () => {
      const members = await loadMembers(q, t.id)
      const owners = members.filter((m) => m.role === "owner")
      return { owners: { total: owners.length, ...tally(owners) }, team_members: { total: members.length - owners.length, ...tally(members.filter((m) => m.role !== "owner")) } }
    })
    const credentials = await section(trx, "sp_creds", async () => {
      const cs = await loadCredentials(q, t.id)
      const active = cs.filter((c) => c.facts.status === "active" && !c.expired)
      return { active: { total: active.length, ...tally(active) }, expired: cs.filter((c) => c.expired).length, revoked: cs.filter((c) => c.facts.status !== "active").length }
    })
    const invitations = await section(trx, "sp_inv", async () => ({ pending: tally(await loadPendingInvitations(q, t.id)) }))
    const customers = await section(trx, "sp_cust", async () => {
      const rows = await q(
        `select cu.email, cu.has_account, coalesce(cu.metadata->>'${TEST_IDENTITY_FLAG}', 'false') = 'true' as flagged
           from ${CUST_LINK} l join customer cu on cu.id = l.customer_id and cu.deleted_at is null
          where l.foulad_tenant_id = ? and l.deleted_at is null`, [t.id])
      const cls = rows.map((r: any) => ({ decision: { class: classifyPerson({ email: r.email, flagged: !!r.flagged }).class } }))
      return { total: rows.length, with_account: rows.filter((r: any) => r.has_account).length, ...tally(cls) }
    })
    const orders = await section(trx, "sp_orders", async () => {
      const [r] = await q(
        `select count(*)::int as total, count(*) filter (where o.status in ('pending', 'requires_action'))::int as open, max(o.created_at) as last
           from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
          where l.foulad_tenant_id = ? and o.deleted_at is null and o.is_draft_order = false`, [t.id])
      return { total: Number(r?.total ?? 0), open: Number(r?.open ?? 0), last_order_day: r?.last ? new Date(r.last).toISOString().slice(0, 10) : null }
    })
    const domains = await section(trx, "sp_domains", async () => {
      const rows = await q(`select hostname, kind, status, is_primary from foulad_domain where tenant_id = ? and deleted_at is null`, [t.id])
      const by = (k: string) => rows.reduce((m: Record<string, number>, r: any) => ((m[r[k]] = (m[r[k]] ?? 0) + 1), m), {})
      const legacy = (typeof t.domains === "string" ? JSON.parse(t.domains || "{}") : t.domains ?? {})?.hosts ?? []
      return { website_domains: rows.length, by_status: by("status"), by_kind: by("kind"), host_hashes: rows.map((r: any) => hashId(`${t.id}|${String(r.hostname).toLowerCase()}`)), legacy_host_hints: legacy.length }
    })
    const channels = await section(trx, "sp_sc", async () => {
      const [r] = await q(`select count(*)::int as n from ${SC_LINK} where foulad_tenant_id = ? and deleted_at is null`, [t.id])
      return { sales_channels: Number(r?.n ?? 0) }
    })
    const keys = await section(trx, "sp_keys", async () => {
      const [ok] = await q(`select to_regclass('${KEY_LINK}') is not null as present`)
      if (!ok?.present) return { publishable_keys_active: null }
      const [r] = await q(
        `select count(*)::int as n from ${KEY_LINK} l join api_key k on k.id = l.api_key_id and k.deleted_at is null
          where l.foulad_tenant_id = ? and l.deleted_at is null and k.type = 'publishable' and k.revoked_at is null`, [t.id])
      return { publishable_keys_active: Number(r?.n ?? 0) }
    })
    const n = (v: any, k: string) => (v && typeof v === "object" && !("error" in v) ? v[k] : null)
    return {
      handle, exists: true, tenant_hash: hashId(t.id), status: t.status, mode: t.mode, test_business_flag: settings?.test_business === true,
      people, credentials, invitations, customers, orders, domains, ...((channels as any).error ? { sales_channels: channels } : channels), ...((keys as any).error ? { publishable_keys: keys } : keys),
      // What a separate, owner-approved archive step WOULD change. Nothing here is done by this script.
      archive_step_would_change: [
        { item: "status", current: t.status, would: "active -> suspended", note: "not done: owner to confirm the external website does not depend on it" },
        { item: "website_domains", current: n(domains, "website_domains"), would: "decide keep or remove each domain", note: "not done: external websites must stay unaffected" },
        { item: "publishable_keys", current: n(keys, "publishable_keys_active"), would: "revoke", note: "not done: would break an external storefront" },
        { item: "genuine_credentials", current: n((credentials as any)?.active, "genuine"), would: "revoke with the genuine owner's agreement", note: "not done" },
        { item: "open_orders", current: n(orders, "open"), would: "must be completed or cancelled by a genuine person first", note: "not done" },
        { item: "ambiguous_people_and_invitations", current: { owners: n((people as any)?.owners, "ambiguous"), team: n((people as any)?.team_members, "ambiguous"), invitations: n((invitations as any)?.pending, "ambiguous") }, would: "owner review", note: "not done" },
        { item: "customers_and_orders_history", current: n(customers, "total"), would: "kept (never deleted)", note: "never changed" },
      ],
    }
  } finally {
    await trx.rollback().catch(() => undefined)
  }
}

export async function noqatArabBackupQaRevocation(container: any, opts: { apply?: boolean; insertAudit?: AuditInserter; handles?: readonly Target[]; expected?: Partial<Record<Target, Bound>>; exceptions?: typeof OWNER_EXCEPTIONS } = {}) {
  const dryRun = opts.apply !== true
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const businesses: BusinessResult[] = []
  const readiness: any[] = []
  for (const h of opts.handles ?? TARGET_HANDLES) {
    try {
      businesses.push(await cleanUpBusiness(pg, h, opts))
    } catch (e: any) {
      businesses.push({ handle: h, exists: true, dry_run: dryRun, error: String(e?.code ?? e?.name ?? "Error").slice(0, 40) })
    }
    try {
      readiness.push({ ...(await archivalReadiness(pg, h)), as_of: dryRun ? "current_state (plan only, nothing changed)" : "after_changes" })
    } catch (e: any) {
      readiness.push({ handle: h, error: String(e?.code ?? e?.name ?? "Error").slice(0, 40) })
    }
  }
  return { approval: APPROVAL, dry_run: dryRun, businesses, readiness }
}

/** Runs and logs. Plan only unless `apply: true` (the follow-up apply script). Never throws. */
export async function runAndLog(container: any, opts: { apply?: boolean } = {}) {
  const prefix = opts.apply === true ? APPLY_PREFIX : PLAN_PREFIX
  let log: any = null
  try {
    log = container.resolve("logger")
    const r = await noqatArabBackupQaRevocation(container, { apply: opts.apply === true })
    for (const b of r.businesses) {
      const line = `${prefix} ${b.handle}${r.dry_run ? " (plan only, nothing changed)" : ""}${b.refused || b.error ? " NOT applicable" : ""}: ${JSON.stringify(b)}`
      if (b.refused || b.error) log.warn(line)
      else log.info(line)
    }
    for (const a of r.readiness) log.info(`${prefix} archival readiness ${a.handle} (read only): ${JSON.stringify(a)}`)
    log.info(`${prefix} summary (${APPROVAL}${r.dry_run ? "; plan only" : ""}): ${JSON.stringify(r.businesses.map((b) => ({ handle: b.handle, exists: b.exists, ...(b.refused ? { refused: b.refused } : {}), ...(b.error ? { error: b.error } : {}), planned: b.planned ?? null, expected: b.expected ?? null, applied: b.applied ?? null, ownerless: b.ownerless ?? null })))}`)
  } catch (e: any) {
    try { log?.warn?.(`${prefix} stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`) } catch {}
  }
}

/** Phase 1 (this run-once script): PLAN ONLY. Never writes. */
export default async function noqatArabBackupQaRevocationPlan({ container }: { container: MedusaContainer }) {
  await runAndLog(container)
}
